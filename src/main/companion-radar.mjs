import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clampInt } from "../shared/protocol.mjs";
import { validateConversationId } from "./antigravity-bridge.mjs";
import { estimateTicketCost } from "./cost-router.mjs";

const SECRET_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi
]);

const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_MODIFIED_FILES = 12;
const MAX_RECENT_STEPS = 6;
const FILE_ARG_KEYS = Object.freeze(["Path", "path", "TargetFile", "file", "filePath"]);

export function redactInlineSecrets(text) {
  let out = String(text || "");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function resolveBrainRoot(brainDir = "") {
  if (brainDir) return path.resolve(String(brainDir));
  if (process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR) {
    return path.resolve(process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function readTranscriptText(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size <= MAX_TRANSCRIPT_BYTES) {
      return { text: fs.readFileSync(filePath, "utf8"), stat };
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const start = Math.max(0, stat.size - MAX_TRANSCRIPT_BYTES);
      const length = stat.size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      const raw = buf.toString("utf8");
      const firstNewline = raw.indexOf("\n");
      return { text: firstNewline >= 0 ? raw.slice(firstNewline + 1) : raw, stat };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function collectToolMetadata(calls, modifiedFiles, seenFiles, recentSteps) {
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const name = String(call.name || call.tool_name || "").trim();
    const args = call.arguments && typeof call.arguments === "object"
      ? call.arguments
      : (call.args && typeof call.args === "object" ? call.args : {});
    let targetBase = "";
    for (const key of FILE_ARG_KEYS) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) {
        targetBase = path.basename(val.trim());
        break;
      }
    }
    if (targetBase && /write|edit|patch|create|modify/i.test(name) && !seenFiles.has(targetBase)) {
      seenFiles.add(targetBase);
      if (modifiedFiles.length < MAX_MODIFIED_FILES) {
        modifiedFiles.push(targetBase);
      }
    }
    const summaryRaw = typeof args.toolSummary === "string" && args.toolSummary.trim()
      ? args.toolSummary.trim()
      : (targetBase ? `${name}: ${targetBase}` : name);
    const summary = redactInlineSecrets(summaryRaw).slice(0, 120);
    if (summary) {
      recentSteps.push(summary);
      if (recentSteps.length > MAX_RECENT_STEPS) {
        recentSteps.shift();
      }
    }
  }
}

function parseSessionTranscript(conversationId, filePath, { maxContextTokens, maxContextTurns, now }) {
  const loaded = readTranscriptText(filePath);
  if (!loaded) return null;
  const { text, stat } = loaded;
  const transcriptBytes = Number(stat.size || Buffer.byteLength(text, "utf8"));
  let estimatedTokens = Math.round(transcriptBytes / 3.8);
  let cumulativeTokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let tokenEvents = 0;
  let turnCount = 0;
  let lastMessage = "";
  const modifiedFiles = [];
  const seenFiles = new Set();
  const recentSteps = [];

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type !== "PLANNER_RESPONSE") continue;
    turnCount += 1;
    const inp = Math.max(0, Number(entry.input_tokens || 0));
    const cache = Math.max(0, Number(entry.cache_read_tokens || 0));
    const out = Math.max(0, Number(entry.output_tokens || 0));
    const stepTok = inp + cache + out;
    if (stepTok > 0) {
      tokenEvents += 1;
      estimatedTokens = stepTok;
      cumulativeTokens += stepTok;
      inputTokens += inp;
      cacheReadTokens += cache;
      outputTokens += out;
    }
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    if (calls.length > 0) {
      collectToolMetadata(calls, modifiedFiles, seenFiles, recentSteps);
    }
    if (typeof entry.content === "string" && entry.content.trim()) {
      const cleaned = redactInlineSecrets(
        entry.content.replace(/KITCHEN_DONE\s*:\s*\{[\s\S]*?\}/g, "").trim().replace(/\s+/g, " ")
      ).slice(0, 220);
      if (cleaned) lastMessage = cleaned;
    }
  }

  const totalInputAndCache = inputTokens + cacheReadTokens;
  const cacheHitRate = totalInputAndCache > 0 ? Math.round((cacheReadTokens / totalInputAndCache) * 100) : 0;
  const effectiveCumulative = cumulativeTokens > 0 ? cumulativeTokens : estimatedTokens;
  const cost = estimateTicketCost({
    model: "gemini-2.5-pro",
    inputTokens: tokenEvents > 0 ? inputTokens : 0,
    cacheReadTokens: tokenEvents > 0 ? cacheReadTokens : 0,
    outputTokens: tokenEvents > 0 ? outputTokens : 0,
    cumulativeTokens: effectiveCumulative,
    cacheHitRate
  });

  const mtimeMs = Number(stat.mtimeMs || now);
  const ageMinutes = Math.max(0, Math.round((now - mtimeMs) / 60000));
  const isLive = ageMinutes <= 15;
  const tokenCap = Math.max(1000, Number(maxContextTokens || 140000));
  const turnCap = Math.max(5, Number(maxContextTurns || 35));
  let contextRotRisk = "OK";
  if (estimatedTokens >= tokenCap || turnCount >= turnCap) {
    contextRotRisk = "HIGH";
  } else if (estimatedTokens >= tokenCap * 0.8 || turnCount >= turnCap * 0.8) {
    contextRotRisk = "WARN";
  }

  return {
    conversationId,
    shortId: conversationId.slice(0, 8),
    mtimeMs,
    ageMinutes,
    isLive,
    turnCount,
    estimatedTokens,
    cumulativeTokens: effectiveCumulative,
    cacheHitRate,
    estimatedCostUsd: Number(cost.estimatedCostUsd || 0),
    cacheSavingsUsd: Number(cost.cacheSavingsUsd || 0),
    contextRotRisk,
    modifiedFiles,
    recentSteps,
    lastMessage
  };
}

export function scanExternalBrainSessions({
  brainDir = "",
  limit = 8,
  maxContextTokens = 140000,
  maxContextTurns = 35,
  now = Date.now()
} = {}) {
  const root = resolveBrainRoot(brainDir);
  if (!fs.existsSync(root)) {
    return {
      ok: true,
      available: false,
      sessions: [],
      totalEstimatedCostUsd: 0,
      totalTokens: 0,
      rotWarningCount: 0
    };
  }
  const maxItems = clampInt(limit, 1, 20, 8);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return {
      ok: true,
      available: false,
      sessions: [],
      totalEstimatedCostUsd: 0,
      totalTokens: 0,
      rotWarningCount: 0
    };
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const safeId = validateConversationId(entry.name);
    if (!safeId) continue;
    const transcriptFile = path.join(root, safeId, ".system_generated", "logs", "transcript.jsonl");
    try {
      const stat = fs.statSync(transcriptFile);
      if (stat.isFile()) {
        candidates.push({ conversationId: safeId, transcriptFile, mtimeMs: stat.mtimeMs });
      }
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions = [];
  let totalEstimatedCostUsd = 0;
  let totalTokens = 0;
  let rotWarningCount = 0;
  for (const item of candidates.slice(0, maxItems)) {
    const parsed = parseSessionTranscript(item.conversationId, item.transcriptFile, {
      maxContextTokens,
      maxContextTurns,
      now
    });
    if (!parsed) continue;
    sessions.push(parsed);
    totalEstimatedCostUsd += parsed.estimatedCostUsd;
    totalTokens += parsed.cumulativeTokens;
    if (parsed.contextRotRisk === "WARN" || parsed.contextRotRisk === "HIGH") {
      rotWarningCount += 1;
    }
  }
  return {
    ok: true,
    available: true,
    sessions,
    totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(4)),
    totalTokens,
    rotWarningCount
  };
}

export function buildCompactHandoffBrief(
  conversationId,
  { brainDir = "", diffSummary = null, projectName = "" } = {}
) {
  const safeId = validateConversationId(conversationId);
  if (!safeId) {
    return { ok: false, error: "Valid conversationId is required." };
  }
  const root = resolveBrainRoot(brainDir);
  const transcriptFile = path.join(root, safeId, ".system_generated", "logs", "transcript.jsonl");
  const parsed = parseSessionTranscript(safeId, transcriptFile, {
    maxContextTokens: 140000,
    maxContextTurns: 35,
    now: Date.now()
  });
  if (!parsed) {
    return { ok: false, error: "Transcript not found for conversation." };
  }
  const headerName = String(projectName || "").trim();
  const lines = [
    headerName
      ? `Continue work on ${headerName} from session ${parsed.shortId} (${parsed.turnCount} turns, ~${Math.round(parsed.estimatedTokens / 1000)}k ctx tokens).`
      : `Continue work from session ${parsed.shortId} (${parsed.turnCount} turns, ~${Math.round(parsed.estimatedTokens / 1000)}k ctx tokens).`
  ];
  if (parsed.modifiedFiles.length > 0) {
    lines.push(`Modified files: ${parsed.modifiedFiles.slice(0, MAX_MODIFIED_FILES).join(", ")}`);
  }
  if (diffSummary && !diffSummary.clean) {
    const filesChanged = Number(diffSummary.filesChanged ?? diffSummary.files?.length ?? 0);
    const ins = Number(diffSummary.insertions || 0);
    const del = Number(diffSummary.deletions || 0);
    lines.push(`Current working tree: ${filesChanged} changed file(s) (+${ins}/-${del}).`);
  }
  if (parsed.recentSteps.length > 0) {
    lines.push("Recent actions:");
    for (const step of parsed.recentSteps.slice(-MAX_RECENT_STEPS)) {
      lines.push(`- ${step}`);
    }
  }
  if (parsed.lastMessage) {
    lines.push(`Last status: ${parsed.lastMessage}`);
  }
  lines.push("Resume directly from the modified files above. Do not re-read unchanged files. Run project verification before finishing.");
  let brief = lines.join("\n");
  if (brief.length > 1800) {
    brief = brief.slice(0, 1790).trimEnd() + "...";
  }
  return {
    ok: true,
    conversationId: safeId,
    charCount: brief.length,
    estimatedHandoffTokens: Math.ceil(brief.length / 4),
    brief
  };
}

export function evaluateWorkingTreeRisk({
  diffSummary = null,
  checkpointsCount = 0,
  securityReport = null,
  lastAudit = null
} = {}) {
  const flags = [];
  if (securityReport && (securityReport.blocked || securityReport.ok === false || Number(securityReport.blockingCount || 0) > 0)) {
    flags.push({
      code: "SECRETS_BLOCKED",
      severity: "CRITICAL",
      message: "Pre-push secret scan found blocking credentials."
    });
  }
  const isDirty = Boolean(diffSummary && !diffSummary.clean);
  if (isDirty && Number(checkpointsCount || 0) === 0) {
    flags.push({
      code: "NO_CHECKPOINT",
      severity: "MEDIUM",
      message: "Uncommitted edits have no safety checkpoint yet."
    });
  }
  const filesChanged = Number(diffSummary?.filesChanged ?? diffSummary?.files?.length ?? 0);
  const churn = Number(diffSummary?.insertions || 0) + Number(diffSummary?.deletions || 0);
  if (isDirty && (filesChanged > 10 || churn > 400)) {
    flags.push({
      code: "LARGE_UNCOMMITTED_DIFF",
      severity: "MEDIUM",
      message: "Large uncommitted diff — run Express Gate before editing further."
    });
  }
  if (lastAudit && typeof lastAudit.score === "number" && lastAudit.score < 90) {
    flags.push({
      code: "LOW_AUDIT_SCORE",
      severity: "LOW",
      message: `Latest 6D Self-Audit is ${Math.round(lastAudit.score)}/100.`
    });
  }
  let status = "READY";
  if (flags.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH")) {
    status = "BLOCKED";
  } else if (flags.some((f) => f.severity === "MEDIUM")) {
    status = "CAUTION";
  } else if (!diffSummary || diffSummary.clean) {
    status = "CLEAN";
  }
  return {
    status,
    riskCount: flags.length,
    flags
  };
}

export function buildExpressFixPrompt({ projectName = "Project", gateReport = {} } = {}) {
  const safeName = String(projectName || "Project").trim() || "Project";
  const sections = [];

  const securityFindings = Array.isArray(gateReport?.security?.findings)
    ? gateReport.security.findings.filter((f) => f && (f.severity === "CRITICAL" || f.severity === "HIGH"))
    : [];
  if (securityFindings.length > 0) {
    const rows = securityFindings.slice(0, 8).map((f) => {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "workspace";
      const rule = redactInlineSecrets(f.rule || f.title || f.id || "secret-finding");
      return `- [${f.severity}] ${loc} — ${rule}`;
    });
    sections.push(`Security blockers:\n${rows.join("\n")}`);
  }

  const failedTests = Array.isArray(gateReport?.tests)
    ? gateReport.tests.filter((t) => t && !t.ok)
    : [];
  if (failedTests.length > 0) {
    const rows = failedTests.slice(0, 6).map((t) => {
      const label = redactInlineSecrets(t.label || t.id || t.command || "test");
      const rawOut = String(t.output || "").trim();
      const tail = redactInlineSecrets(rawOut.slice(-350).replace(/\s+/g, " "));
      return `- ${label}: ${tail || "failed"}`;
    });
    sections.push(`Failing tests:\n${rows.join("\n")}`);
  }

  const auditFindings = Array.isArray(gateReport?.audit?.findings)
    ? gateReport.audit.findings.filter((f) => f && (f.severity === "CRITICAL" || f.severity === "HIGH"))
    : [];
  if (auditFindings.length > 0) {
    const rows = auditFindings.slice(0, 6).map((f) => {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
      const title = redactInlineSecrets(f.title || f.detail || "audit-finding");
      return `- [${f.severity}] ${title}${loc}`;
    });
    sections.push(`Audit findings:\n${rows.join("\n")}`);
  }

  if (sections.length === 0) return "";
  return [
    `Express Gate blocked ${safeName}. Resolve these exact issues:`,
    "",
    ...sections,
    "",
    "Fix root causes only (no timer hacks), then re-run verification."
  ].join("\n");
}

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { clampInt, normalizeThinkingLevel } from "../shared/protocol.mjs";
import { ANTIGRAVITY_MODEL_CATALOG } from "./model-catalog.mjs";
import { timingSafeStringEqual } from "./runtime-utils.mjs";

const execFileAsync = promisify(execFile);
const AGENTAPI_TIMEOUT_MS = 25000;
const WATCH_INTERVAL_MS = 600;
const APPROVAL_GRACE_MS = 9000;
const MAX_WATCH_MS = 30 * 60 * 1000;
const ALLOWED_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._() -]{0,63}$/;
const CONVERSATION_ID_RE = /^[0-9a-f-]{8,64}$/i;
const UUID_EXTRACT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const WRITE_TOOL_RE = /^(?:write_file|edit_file|multi_replace_file_content|replace_file_content)$/i;
const ANTIGRAVITY_MODEL_IDS = Object.freeze(ANTIGRAVITY_MODEL_CATALOG.map((m) => m.id));

function runKey(projectId, ticketId) {
  return `${String(projectId)}:${String(ticketId)}`;
}

export { normalizeThinkingLevel };

export function findAgentApiBin() {
  const configured = String(process.env.ANTIGRAVITY_BIN || "").trim();
  if (configured && fs.existsSync(configured)) return configured;
  const binDir = path.join(os.homedir(), ".gemini", "antigravity", "bin");
  const names = process.platform === "win32" ? ["agentapi.exe", "agentapi.cmd", "agentapi"] : ["agentapi"];
  for (const name of names) {
    const candidate = path.join(binDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    for (const name of ["agentapi.exe", "agentapi.cmd"]) {
      const candidate = path.join(process.env.LOCALAPPDATA, "Programs", "Antigravity", "bin", name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function validateModel(rawModel) {
  const s = String(rawModel || "flash").trim();
  return ALLOWED_MODEL_RE.test(s) ? s : "flash";
}

export function extractEmbeddedThinking(rawModel) {
  const s = String(rawModel || "").trim();
  const pm = s.match(/\((Low|Medium|High|XHigh)\)$/i);
  if (pm) return pm[1].toLowerCase();
  const sm = s.match(/-(low|medium|high|xhigh)$/i);
  if (sm) return sm[1].toLowerCase();
  return "";
}

export function applyThinkingToModel(rawModel, rawLevel) {
  const model = validateModel(rawModel);
  const level = normalizeThinkingLevel(rawLevel, "medium");
  const parenMap = { low: "(Low)", medium: "(Medium)", high: "(High)", xhigh: "(XHigh)" };
  if (/\((?:Low|Medium|High|XHigh)\)$/i.test(model)) {
    return model.replace(/\((?:Low|Medium|High|XHigh)\)$/i, parenMap[level]);
  }
  if (/-(?:low|medium|high|xhigh)$/i.test(model)) {
    const clamped = /carbon/i.test(model) && level === "xhigh" ? "high" : level;
    return model.replace(/-(?:low|medium|high|xhigh)$/i, `-${clamped}`);
  }
  return model;
}

export function validateConversationId(rawId) {
  const s = String(rawId || "").trim();
  return CONVERSATION_ID_RE.test(s) ? s : "";
}

export function generateRunToken() {
  return crypto.randomBytes(24).toString("hex");
}

export function extractConversationId(text) {
  const m = String(text || "").match(UUID_EXTRACT_RE);
  return m ? m[0] : "";
}

export function parseKitchenTicketConversationTitle(rawTitle) {
  const title = String(rawTitle || "").trim();
  const m = title.match(/^KD\s+(TKT-[A-Za-z0-9_-]+)(?:\s*\(Pt\s*(\d+)\))?(?:\s*[:|-]|$)/i);
  if (!m) return null;
  return {
    ticketId: m[1].toUpperCase(),
    partNumber: m[2] ? Math.max(1, Number(m[2])) : 1
  };
}

function summarizeCommandText(rawCmd, limit = 68) {
  const clean = String(rawCmd || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > limit ? `${clean.slice(0, limit - 3)}...` : clean;
}

function extractQuestionSummary(args) {
  if (Array.isArray(args?.questions) && args.questions.length > 0) {
    const first = String(args.questions[0]?.question || "").replace(/\s+/g, " ").trim();
    if (first) return first.slice(0, 96);
  }
  const direct = String(args?.question || args?.prompt || "").replace(/\s+/g, " ").trim();
  return direct ? direct.slice(0, 96) : "Agent needs your answer to continue";
}

function classifyToolCall(tc) {
  const name = String(tc?.name || "").toLowerCase();
  const args = tc?.args || {};
  const rawSummary = String(args.toolSummary || args.focus || "").replace(/^"|"$/g, "").trim();
  const rawPath = String(args.Path || args.path || "").replace(/^"|"$/g, "").trim();
  const baseName = rawPath ? path.basename(rawPath) : "";
  const rawCmd = String(args.CommandLine || "").replace(/^"|"$/g, "").trim();
  const cmdShort = summarizeCommandText(rawCmd, 64);
  const bypass = args.BypassSandbox === true || args.BypassSandbox === "true";

  if (WRITE_TOOL_RE.test(name)) {
    const label = baseName
      ? `Edit file "${baseName}" (requests outside-sandbox write access)`
      : "Edit project file (requests outside-sandbox write access)";
    return { stage: "builder", state: "WORKING", message: baseName ? `Editing ${baseName}` : "Writing code changes", bypass, approvalKind: "sandbox", approvalLabel: label };
  }
  if (name === "read_file" || name === "view_file" || name === "find_by_name" || name === "grep_search" || name === "list_dir" || name === "search_web") {
    const target = baseName || rawSummary || name;
    const label = `Inspect "${target}" (requests outside-sandbox access)`;
    return { stage: "researcher", state: "WORKING", message: baseName ? `Reading ${baseName}` : (rawSummary || "Inspecting project files"), bypass, approvalKind: "sandbox", approvalLabel: label };
  }
  if (name === "run_command") {
    if (/callback/i.test(rawCmd) && /curl/i.test(rawCmd)) {
      return { stage: "orchestrator", state: "WORKING", message: "Sending dashboard callback", bypass, approvalKind: "sandbox", approvalLabel: "Send progress update to Kitchen Dashboard (loopback network access)" };
    }
    const detail = rawSummary && cmdShort && !cmdShort.toLowerCase().includes(rawSummary.toLowerCase())
      ? `${rawSummary}: \`${cmdShort}\` (outside sandbox)`
      : (cmdShort ? `Run command \`${cmdShort}\` (outside sandbox)` : (rawSummary || "Run shell command (outside sandbox)"));
    if (/\b(?:npm\s+test|npm\s+run\s+(?:test|lint|verify|check)|node\s+--test|pytest|vitest|jest|mocha)\b/i.test(rawCmd)) {
      return { stage: "reviewer", state: "WORKING", message: rawSummary || `Running ${cmdShort}`, bypass, approvalKind: "sandbox", approvalLabel: detail };
    }
    if (/^\s*(?:ls|cat|head|tail|grep|find|pwd|git\s+status|git\s+diff)\b/i.test(rawCmd)) {
      return { stage: "researcher", state: "WORKING", message: rawSummary || `Inspecting (${summarizeCommandText(rawCmd, 48)})`, bypass, approvalKind: "sandbox", approvalLabel: detail };
    }
    return { stage: "builder", state: "WORKING", message: rawSummary || `Running ${summarizeCommandText(rawCmd, 56)}`, bypass, approvalKind: "sandbox", approvalLabel: detail };
  }
  if (name === "ask_question") {
    const q = extractQuestionSummary(args);
    return { stage: "orchestrator", state: "THINKING", message: `Waiting for answer: ${q}`, bypass: true, approvalKind: "question", approvalLabel: `Agent question: ${q}` };
  }
  if (name === "update_focus" && rawSummary) {
    return { stage: "orchestrator", state: "THINKING", message: rawSummary, bypass: false, approvalKind: "", approvalLabel: "" };
  }
  return { stage: "orchestrator", state: "THINKING", message: rawSummary || `Active (${name || "thinking"})`, bypass, approvalKind: bypass ? "sandbox" : "tool", approvalLabel: rawSummary || name };
}

function recordPlannerToolCalls(calls, modifiedFiles, recentSteps) {
  for (const tc of calls) {
    const p = String(tc?.args?.Path || tc?.args?.path || "").replace(/^"|"$/g, "").trim();
    if (p && WRITE_TOOL_RE.test(String(tc?.name || ""))) {
      const bn = path.basename(p);
      if (!modifiedFiles.includes(bn)) modifiedFiles.push(bn);
    }
  }
  const mapped = calls.map(classifyToolCall);
  const primary = mapped.find((m) => m.stage === "builder" || m.stage === "reviewer" || m.stage === "researcher") || mapped[0];
  if (primary?.message && recentSteps[recentSteps.length - 1] !== primary.message) {
    recentSteps.push(primary.message);
    if (recentSteps.length > 14) recentSteps.shift();
  }
  return { mapped, primary };
}

export function transcriptPathFor(conversationId) {
  const safeId = validateConversationId(conversationId);
  if (!safeId) return "";
  const brainRoot = process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR
    ? path.resolve(process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR)
    : path.join(os.homedir(), ".gemini", "antigravity", "brain");
  return path.join(brainRoot, safeId, ".system_generated", "logs", "transcript.jsonl");
}

export function compactProductionRules(rawRules, maxChars = 1500) {
  const lines = String(rawRules || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const kept = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) || /^[-*]\s/.test(line) || /^\d+\.\s/.test(line)) {
      kept.push(line);
    }
  }
  const joined = (kept.length > 0 ? kept.join("\n") : lines.join("\n")).trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n(Read PRODUCTION_RULES.md for full details.)`;
}

export function summarizeTranscriptFile(conversationId) {
  const file = transcriptPathFor(conversationId);
  if (!file || !fs.existsSync(file)) return null;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (_err) {
    return null;
  }
  const transcriptBytes = Buffer.byteLength(text, "utf8");
  let estimatedTokens = Math.round(transcriptBytes / 3.8);
  let cumulativeTokens = 0;
  let totalCacheReadTokens = 0;
  let totalInputAndCache = 0;
  const modifiedFiles = [];
  const recentSteps = [];
  let turnCount = 0;
  let lastMessage = "";
  for (const line of text.split("\n").filter(Boolean)) {
    let entry;
    try { entry = JSON.parse(line); } catch (_err) { continue; }
    if (entry.type !== "PLANNER_RESPONSE") continue;
    turnCount += 1;
    const inp = Number(entry.input_tokens || 0);
    const cache = Number(entry.cache_read_tokens || 0);
    const out = Number(entry.output_tokens || 0);
    const stepTok = inp + cache + out;
    if (stepTok > 0) {
      estimatedTokens = stepTok;
      cumulativeTokens += stepTok;
      totalCacheReadTokens += cache;
      totalInputAndCache += inp + cache;
    }
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    if (calls.length > 0) {
      const { primary } = recordPlannerToolCalls(calls, modifiedFiles, recentSteps);
      if (primary?.message) lastMessage = primary.message;
    } else if (typeof entry.content === "string" && entry.content.trim()) {
      const cleaned = entry.content.replace(/KITCHEN_DONE\s*:\s*\{[\s\S]*?\}/, "").trim().replace(/\s+/g, " ").slice(0, 240);
      if (cleaned) lastMessage = cleaned;
    }
  }
  const cacheHitRate = totalInputAndCache > 0 ? Math.round((totalCacheReadTokens / totalInputAndCache) * 100) : 0;
  return {
    conversationId: validateConversationId(conversationId),
    transcriptBytes,
    estimatedTokens,
    cumulativeTokens,
    cacheReadTokens: totalCacheReadTokens,
    cacheHitRate,
    turnCount,
    modifiedFiles,
    recentSteps,
    lastMessage
  };
}

function parseKitchenDoneMarker(content) {
  const txt = String(content || "");
  const m = txt.match(/KITCHEN_DONE\s*:\s*(\{[\s\S]*?\})/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return {
      ok: parsed.ok !== false,
      summary: String(parsed.summary || "").trim().slice(0, 600),
      risky: Boolean(parsed.risky),
      riskReason: String(parsed.riskReason || "").trim().slice(0, 240),
      testsPassed: Array.isArray(parsed.testsPassed) ? parsed.testsPassed.map((x) => String(x).slice(0, 60)).slice(0, 12) : []
    };
  } catch (_err) {
    return null;
  }
}

export function buildHandoffSummaryFromRun(rec, ticket = null) {
  const title = ticket?.title || rec?.ticketTitle || rec?.ticketId || "Current task";
  const priorFiles = [
    ...(Array.isArray(rec?.priorModifiedFiles) ? rec.priorModifiedFiles : []),
    ...(Array.isArray(ticket?.handoffHistory) ? ticket.handoffHistory.flatMap((h) => (Array.isArray(h?.modifiedFiles) ? h.modifiedFiles : [])) : [])
  ];
  const mergedFiles = Array.from(new Set([...priorFiles, ...(Array.isArray(rec?.modifiedFiles) ? rec.modifiedFiles : [])].filter(Boolean)));
  const files = mergedFiles.length > 0 ? mergedFiles.slice(-15).join(", ") : "None recorded yet";
  const steps = Array.isArray(rec?.recentSteps) && rec.recentSteps.length > 0
    ? rec.recentSteps.slice(-10).map((s) => `- ${s}`).join("\n")
    : "- Initial planning and inspection";
  const lastMsg = String(rec?.lastMessage || ticket?.liveActivity || "In progress").slice(0, 300);
  const estTok = Number(rec?.estimatedTokens || 0);
  const turns = Number(rec?.turnCount || 0);
  const rotCount = Number(ticket?.chatRotations || rec?.chatRotations || 0);
  const rotLabel = rotCount > 0 ? ` · rotation #${rotCount + 1}` : "";
  return [
    `Rotated from previous conversation (${String(rec?.conversationId || "local").slice(0, 8)} · ~${estTok} est. tokens · ${turns} turns${rotLabel}) to save tokens and keep context crisp.`,
    `Task: ${title}`,
    `Files touched so far: ${files}`,
    `Recent completed steps:\n${steps}`,
    `Latest state: ${lastMsg}`,
    `Continue seamlessly from this exact point without redoing completed work, finish verification tests and a full functional walkthrough, and report completion with KITCHEN_DONE.`
  ].join("\n");
}

function getAntigravityRpcConfig() {
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!lsAddress || !csrfToken || !/^[A-Za-z0-9.[\]:-]+$/.test(lsAddress)) {
    return null;
  }
  return { lsAddress, csrfToken };
}

async function callConversationRpc(method, body, timeoutMs = 4000) {
  const rpc = getAntigravityRpcConfig();
  if (!rpc) return { ok: false, offline: true, error: "Antigravity bridge is offline." };
  let res;
  try {
    res = await fetch(`http://${rpc.lsAddress}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": rpc.csrfToken
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    return {
      ok: false,
      offline: true,
      error: String(err?.message || "Antigravity bridge unreachable").slice(0, 200)
    };
  }
  let payload = {};
  try { payload = await res.json(); } catch (_err) { payload = {}; }
  return { ok: res.ok, offline: false, status: res.status, payload };
}

function buildTicketPrompt({ project, ticket, runToken, skillContext, thinkingLevel, productionRules, designSpec, auditSummary, handoffSummary }) {
  const tests = (project.config.tests || [])
    .filter((t) => t.enabled !== false && (!ticket.tests?.length || ticket.tests.includes(t.id)))
    .map((t) => {
      const strictTag = t.strict === false ? "[ADVISORY]" : "[STRICT — MUST PASS]";
      const fileTag = t.filePath ? ` (file: \`${t.filePath}\`)` : "";
      const crit = Array.isArray(t.criteria) && t.criteria.length > 0
        ? `\n  Acceptance rules:\n${t.criteria.map((c) => `  - ${c}`).join("\n")}`
        : "";
      return `- ${strictTag} ${t.label}: \`${t.command}\`${fileTag}${crit}`;
    })
    .join("\n") || "- Run the project's existing test and lint commands.";
  const comments = (ticket.comments || [])
    .map((c) => `- ${c.author}: ${c.text}`)
    .join("\n") || "- None";
  const skillsBlock = skillContext && skillContext.combinedPrompt
    ? `\n\n## Relevant Skills (Read Only If Needed)\n${skillContext.combinedPrompt.slice(0, 1600)}`
    : "";
  const rulesBlock = productionRules
    ? `\n\n## Production Rules (Compact)\n${compactProductionRules(productionRules, 1500)}`
    : "";
  const auditBlock = auditSummary
    ? `\n\n## Open Self-Audit Findings (Fix or Avoid Regressions)\n${String(auditSummary).slice(0, 900)}`
    : "";
  const handoffBlock = handoffSummary
    ? `\n\n## Continued From Previous Chat Handoff\n${String(handoffSummary).slice(0, 2200)}`
    : "";
  const tokenDisciplineBlock = [
    `## Token & Context Discipline`,
    `- Batch independent reads, searches, and edits in parallel each turn to keep turn count low.`,
    `- Grep first and read bounded line ranges (StartLine/EndLine) instead of loading entire large files.`,
    `- Truncate verbose command output (e.g. tail -n 40) and run full verification once after batching edits.`
  ].join("\n");
  const e2eDirective = project.config?.endToEndBuild !== false
    ? [
      `## End-to-End Autonomous Product Build & Functional Walkthrough`,
      `- Go beyond the bare minimum description: research best practices for this domain, design a polished cohesive UI/UX, handle edge cases & persistence cleanly, and iterate until the product feels genuinely complete.`,
      `- Run all required automated tests AND perform a full end-to-end functional walkthrough exercising every added or changed HTTP route, UI render, client script, and state transition via runnable Node verification tests/scripts (avoid launching \`webview_browser\` on unapproved local ports during headless background runs so execution never stalls on an origin prompt).`
    ].join("\n")
    : "";

  return [
    `Execute ticket **${ticket.id}: ${ticket.title}** in \`${project.repoPath}\`.`,
    `Thinking Mode: **${thinkingLevel}**`,
    `Autonomy Mode: **${project.config.autonomyMode || "balanced"}** (Stay strictly inside \`${project.repoPath}\`, never commit secrets, always run tests.)`,
    `Run Reference: {"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}"}`,
    ``,
    `## Project Goal`,
    project.config.projectIdea || "Build verified features with clean boundaries and automated proofs.",
    ``,
    `## Ticket Description`,
    ticket.description || ticket.title,
    ``,
    `## User Comments`,
    comments,
    ``,
    e2eDirective,
    ``,
    tokenDisciplineBlock,
    ``,
    `## Required Verification Tests`,
    tests,
    `Always create runnable automated test files inside \`${project.repoPath}/test/\` covering every strict check above.`,
    rulesBlock,
    designSpec ? `\n## Locked Design System (DESIGN.md — Anti-Slop)\n${designSpec}\nObey DESIGN.md tokens; zero purple/cyan slop gradients, gradient text, emoji chrome, placeholder copy, or dead buttons.` : "",
    auditBlock,
    skillsBlock,
    handoffBlock,
    ``,
    `## Zero-Prompt Progress & Completion Protocol`,
    `- Do NOT run \`curl\` or HTTP POST requests to Kitchen Dashboard — Kitchen Dashboard watches your live transcript automatically so zero loopback approval popups occur.`,
    `- Keep file edits and tests inside \`${project.repoPath}\` using the default sandbox without \`BypassSandbox: true\` whenever possible.`,
    `- When all automated checks AND your functional walkthrough pass (or if blocked), end your final reply with a single JSON line:`,
    `KITCHEN_DONE: {"ok":true,"summary":"Concise summary of what was built, tested, and verified","risky":false,"riskReason":"","testsPassed":["verify"]}`,
    `Set \`"risky":true\` with \`"riskReason"\` ONLY for high-risk modifications requiring careful human review (auth/security, schema migration, payments, destructive delete, prod deploy).`,
    `Fix root causes directly without workaround timers or hacks. Do not commit secrets.`
  ].filter((line) => line !== undefined).join("\n");
}

export class AntigravityBridge {
  #activeRuns = new Map();
  #watchers = new Map();
  #watcherClearFns = new Map();
  #pingTokens = new Map();
  #rotatingKeys = new Set();
  #lastPing = null;
  #lastDispatchLatencyMs = null;
  #lastPropagationMs = null;

  #stopWatcher(key) {
    const timer = this.#watchers.get(key);
    if (timer) {
      clearInterval(timer);
      this.#watchers.delete(key);
    }
    this.#watcherClearFns.delete(key);
  }

  #startTranscriptWatcher(key, rec, onUpdate) {
    this.#stopWatcher(key);
    if (!rec.conversationId || typeof onUpdate !== "function") return;
    const file = transcriptPathFor(rec.conversationId);
    if (!file) return;

    let seenLines = 0;
    let pendingCall = null;
    let approvalNotified = false;
    let lastEmittedKey = "";

    this.#watcherClearFns.set(key, () => {
      pendingCall = null;
      approvalNotified = false;
    });

    const timer = setInterval(() => {
      const live = this.#activeRuns.get(key);
      if (!live || live.status !== "RUNNING") {
        this.#stopWatcher(key);
        return;
      }
      if (Date.now() - live.startedAt > MAX_WATCH_MS) {
        this.#stopWatcher(key);
        return;
      }
      let text = "";
      try {
        if (!fs.existsSync(file)) return;
        text = fs.readFileSync(file, "utf8");
      } catch (_err) {
        return;
      }
      live.transcriptBytes = Buffer.byteLength(text, "utf8");
      if (!live.realTokensSeen) live.estimatedTokens = Math.round(live.transcriptBytes / 3.8);
      const lines = text.split("\n").filter(Boolean);
      if (lines.length > seenLines) {
        for (let i = seenLines; i < lines.length; i++) {
          let entry;
          try { entry = JSON.parse(lines[i]); } catch (_err) { continue; }
          if (live.pendingSentAt > 0) {
            const propMs = Math.max(1, Date.now() - live.pendingSentAt);
            live.lastPropagationMs = propMs;
            this.#lastPropagationMs = propMs;
            live.pendingSentAt = 0;
          }
          if (entry.type === "GENERIC" && pendingCall) {
            pendingCall.resolvedCount += 1;
            if (pendingCall.resolvedCount >= pendingCall.expectedCount) {
              pendingCall = null;
              approvalNotified = false;
              live.needsApproval = false;
              live.approvalDetail = "";
              live.approvalKind = "";
            }
            continue;
          }
          if (entry.type === "PLANNER_RESPONSE") {
            live.liveActivitySeen = true;
            live.turnCount = Number(live.turnCount || 0) + 1;
            const inp = Number(entry.input_tokens || 0);
            const cache = Number(entry.cache_read_tokens || 0);
            const out = Number(entry.output_tokens || 0);
            const stepTokens = inp + cache + out;
            if (stepTokens > 0) {
              live.realTokensSeen = true;
              live.estimatedTokens = stepTokens;
              live.cumulativeTokens = Number(live.cumulativeTokens || 0) + stepTokens;
              live.cacheReadTokens = Number(live.cacheReadTokens || 0) + cache;
              live.totalInputAndCache = Number(live.totalInputAndCache || 0) + inp + cache;
              live.cacheHitRate = live.totalInputAndCache > 0
                ? Math.round((live.cacheReadTokens / live.totalInputAndCache) * 100)
                : 0;
            }
            const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
            if (calls.length > 0) {
              live.hadToolCall = true;
              const { mapped, primary } = recordPlannerToolCalls(calls, live.modifiedFiles, live.recentSteps);
              live.stage = primary.stage;
              live.lastMessage = primary.message;
              live.lastUpdateAt = Date.now();
              const needsBypass = mapped.filter((m) => m.bypass);
              if (needsBypass.length > 0) {
                pendingCall = {
                  at: Date.now(),
                  expectedCount: calls.length,
                  resolvedCount: 0,
                  kind: needsBypass[0].approvalKind || "sandbox",
                  label: needsBypass.map((m) => m.approvalLabel).filter(Boolean).slice(0, 2).join("; ") || primary.message
                };
              } else {
                pendingCall = null;
                approvalNotified = false;
                live.needsApproval = false;
                live.approvalDetail = "";
                live.approvalKind = "";
              }
              const emitKey = `${primary.stage}:${primary.state}:${primary.message}`;
              if (emitKey !== lastEmittedKey) {
                lastEmittedKey = emitKey;
                onUpdate({
                  projectId: live.projectId,
                  ticketId: live.ticketId,
                  stage: primary.stage,
                  state: primary.state,
                  message: primary.message,
                  needsApproval: false,
                  conversationId: live.conversationId,
                  estimatedTokens: live.estimatedTokens,
                  cumulativeTokens: Number(live.cumulativeTokens || 0),
                  cacheHitRate: Number(live.cacheHitRate || 0),
                  turnCount: live.turnCount,
                  modifiedFiles: live.modifiedFiles.slice(),
                  source: "transcript"
                });
              }
            } else if (typeof entry.content === "string" && entry.content.trim()) {
              const doneMeta = parseKitchenDoneMarker(entry.content);
              const cleanedPreview = entry.content.replace(/KITCHEN_DONE\s*:\s*\{[\s\S]*?\}/, "").trim().replace(/\s+/g, " ").slice(0, 240);
              const looksInterim = /\b(?:waiting for|still running|in progress|standing by|will continue|running .* now)\b/i.test(cleanedPreview);
              if (!doneMeta && (!live.hadToolCall || looksInterim)) {
                live.lastMessage = cleanedPreview || "Working in Antigravity";
                live.lastUpdateAt = Date.now();
                onUpdate({
                  projectId: live.projectId,
                  ticketId: live.ticketId,
                  stage: live.stage || "orchestrator",
                  state: "THINKING",
                  message: cleanedPreview || "Working in Antigravity",
                  needsApproval: false,
                  estimatedTokens: live.estimatedTokens,
                  cumulativeTokens: Number(live.cumulativeTokens || 0),
                  cacheHitRate: Number(live.cacheHitRate || 0),
                  turnCount: live.turnCount,
                  conversationId: live.conversationId,
                  source: "transcript"
                });
                continue;
              }
              const summary = (doneMeta && doneMeta.summary) || cleanedPreview || "Completed in Antigravity";
              const ok = doneMeta ? doneMeta.ok : !/\b(?:blocked|failed|cannot complete|unable to complete)\b/i.test(cleanedPreview.slice(0, 120));
              live.lastMessage = summary;
              live.lastUpdateAt = Date.now();
              live.status = ok ? "DONE" : "ERROR";
              this.#stopWatcher(key);
              this.#activeRuns.delete(key);
              onUpdate({
                projectId: live.projectId,
                ticketId: live.ticketId,
                stage: "reviewer",
                state: ok ? "DONE" : "ERROR",
                message: summary,
                summary,
                done: true,
                ok,
                risky: Boolean(doneMeta && doneMeta.risky),
                riskReason: (doneMeta && doneMeta.riskReason) || "",
                testsPassed: (doneMeta && doneMeta.testsPassed) || [],
                modifiedFiles: live.modifiedFiles.slice(),
                estimatedTokens: live.estimatedTokens,
                turnCount: live.turnCount,
                needsApproval: false,
                conversationId: live.conversationId,
                source: "transcript"
              });
              return;
            }
          }
        }
        seenLines = lines.length;
      }

      if (live.autoRotateContext && !live.rotating && !pendingCall && (live.estimatedTokens >= live.maxContextTokens || live.turnCount >= live.maxContextTurns)) {
        live.rotating = true;
        const handoffSummary = buildHandoffSummaryFromRun(live);
        onUpdate({
          projectId: live.projectId,
          ticketId: live.ticketId,
          stage: "orchestrator",
          state: "THINKING",
          message: `Context budget reached (~${live.estimatedTokens} tokens, ${live.turnCount} turns) — rotating to fresh chat`,
          rotateRequested: true,
          handoffSummary,
          modifiedFiles: live.modifiedFiles.slice(),
          recentSteps: live.recentSteps.slice(),
          estimatedTokens: live.estimatedTokens,
          turnCount: live.turnCount,
          conversationId: live.conversationId,
          source: "transcript"
        });
        return;
      }

      if (pendingCall && !approvalNotified && Date.now() - pendingCall.at >= APPROVAL_GRACE_MS) {
        approvalNotified = true;
        live.needsApproval = true;
        live.approvalDetail = pendingCall.label;
        live.approvalKind = pendingCall.kind || "sandbox";
        live.lastUpdateAt = Date.now();
        onUpdate({
          projectId: live.projectId,
          ticketId: live.ticketId,
          stage: live.stage || "orchestrator",
          state: "THINKING",
          message: `Waiting for approval: ${pendingCall.label}`,
          needsApproval: true,
          approvalDetail: pendingCall.label,
          approvalKind: pendingCall.kind || "sandbox",
          estimatedTokens: live.estimatedTokens,
          turnCount: live.turnCount,
          conversationId: live.conversationId,
          source: "transcript"
        });
      }
    }, WATCH_INTERVAL_MS);
    if (typeof timer.unref === "function") timer.unref();
    this.#watchers.set(key, timer);
  }

  recordPingStatus(patch) {
    this.#lastPing = { ...(this.#lastPing || {}), ...patch, updatedAt: Date.now() };
    return this.#lastPing;
  }

  getStatus() {
    const binPath = findAgentApiBin();
    const binFound = Boolean(binPath);
    const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
    const hasToken = Boolean(String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim());
    const envConnected = Boolean(lsAddress && hasToken);
    const runs = Array.from(this.#activeRuns.values()).map((r) => ({
      projectId: r.projectId,
      ticketId: r.ticketId,
      conversationId: r.conversationId,
      model: r.model,
      status: r.status,
      stage: r.stage || "orchestrator",
      liveActivitySeen: Boolean(r.liveActivitySeen),
      needsApproval: Boolean(r.needsApproval),
      approvalDetail: r.approvalDetail || "",
      approvalKind: r.approvalKind || "",
      turnCount: Number(r.turnCount || 0),
      estimatedTokens: Number(r.estimatedTokens || 0),
      cumulativeTokens: Number(r.cumulativeTokens || 0),
      cacheHitRate: Number(r.cacheHitRate || 0),
      maxContextTokens: Number(r.maxContextTokens || 140000),
      maxContextTurns: Number(r.maxContextTurns || 35),
      autoRotateContext: r.autoRotateContext !== false,
      chatRotations: Number(r.chatRotations || 0),
      modifiedFiles: Array.isArray(r.modifiedFiles) ? r.modifiedFiles.slice() : [],
      lastDispatchLatencyMs: r.lastDispatchLatencyMs || null,
      lastPropagationMs: r.lastPropagationMs || null,
      startedAt: r.startedAt,
      lastUpdateAt: r.lastUpdateAt,
      lastMessage: r.lastMessage
    }));
    return {
      binFound,
      envConnected,
      connected: binFound && envConnected,
      lsAddress: envConnected ? lsAddress : "",
      lastDispatchLatencyMs: this.#lastDispatchLatencyMs,
      lastPropagationMs: this.#lastPropagationMs,
      models: ANTIGRAVITY_MODEL_IDS.slice(),
      activeRunCount: runs.length,
      activeRuns: runs,
      lastPing: this.#lastPing
    };
  }

  hasActiveRun(projectId, ticketId) {
    const rec = this.#activeRuns.get(runKey(projectId, ticketId));
    return Boolean(rec && rec.status === "RUNNING");
  }

  getActiveRunRecord(projectId, ticketId) {
    return this.#activeRuns.get(runKey(projectId, ticketId)) || null;
  }

  stopActiveRun(projectId, ticketId) {
    const key = runKey(projectId, ticketId);
    this.#stopWatcher(key);
    const had = this.#activeRuns.has(key);
    this.#activeRuns.delete(key);
    return had;
  }

  acknowledgeActiveRunApproval(projectId, ticketId) {
    const key = runKey(projectId, ticketId);
    const clearFn = this.#watcherClearFns.get(key);
    if (typeof clearFn === "function") clearFn();
    const rec = this.#activeRuns.get(key);
    if (!rec) return false;
    rec.needsApproval = false;
    rec.approvalDetail = "";
    rec.approvalKind = "";
    rec.lastUpdateAt = Date.now();
    return true;
  }

  stopAllActiveRuns() {
    const count = this.#activeRuns.size;
    for (const key of Array.from(this.#watchers.keys())) this.#stopWatcher(key);
    this.#activeRuns.clear();
    return count;
  }

  verifyCallbackToken({ projectId, ticketId, runToken, isPing }) {
    if (isPing) {
      const entry = this.#pingTokens.get(String(runToken || ""));
      if (!entry) return { ok: false, kind: "none" };
      if (Date.now() - entry.createdAt > 15 * 60 * 1000) {
        this.#pingTokens.delete(String(runToken || ""));
        return { ok: false, kind: "expired" };
      }
      this.#pingTokens.delete(String(runToken || ""));
      return { ok: true, kind: "ping", entry };
    }
    const rec = this.#activeRuns.get(runKey(projectId, ticketId));
    if (!rec) return { ok: false, kind: "none" };
    if (!timingSafeStringEqual(rec.runToken, runToken)) return { ok: false, kind: "invalid" };
    return { ok: true, kind: "ticket", run: rec };
  }

  updateActiveRun(projectId, ticketId, patch = {}) {
    const key = runKey(projectId, ticketId);
    const rec = this.#activeRuns.get(key);
    if (!rec) return null;
    Object.assign(rec, patch, { lastUpdateAt: Date.now(), liveActivitySeen: true });
    if (patch.done) {
      this.#stopWatcher(key);
      this.#activeRuns.delete(key);
    }
    return rec;
  }

  updateActiveRunBudgets(projectId, budgets = {}) {
    const pid = String(projectId || "").trim();
    if (!pid || !budgets || typeof budgets !== "object") return 0;
    let updated = 0;
    for (const rec of this.#activeRuns.values()) {
      if (rec.projectId !== pid || rec.status !== "RUNNING") continue;
      let changed = false;
      if (budgets.maxContextTokens !== undefined) {
        const tok = Number(budgets.maxContextTokens);
        if (Number.isFinite(tok)) {
          rec.maxContextTokens = clampInt(tok, 10000, 500000, 140000);
          changed = true;
        }
      }
      if (budgets.maxContextTurns !== undefined) {
        const turns = Number(budgets.maxContextTurns);
        if (Number.isFinite(turns)) {
          rec.maxContextTurns = clampInt(turns, 10, 200, 35);
          changed = true;
        }
      }
      if (budgets.autoRotateContext !== undefined) {
        rec.autoRotateContext = Boolean(budgets.autoRotateContext);
        changed = true;
      }
      if (changed) {
        rec.lastUpdateAt = Date.now();
        updated += 1;
      }
    }
    return updated;
  }

  async listConversations({ maxPages = 10, pageSize = 100 } = {}) {
    const conversations = [];
    const seenTokens = new Set();
    const limit = clampInt(pageSize, 1, 100, 100);
    const pageCap = clampInt(maxPages, 1, 20, 10);
    let pageToken = "";

    for (let page = 0; page < pageCap; page++) {
      const body = { pageSize: limit, includeArchived: false };
      if (pageToken) body.pageToken = pageToken;
      const rpcRes = await callConversationRpc("ListConversations", body, 4000);
      if (rpcRes.offline) {
        return { ok: false, offline: true, conversations, error: rpcRes.error };
      }
      if (!rpcRes.ok) {
        return {
          ok: false,
          offline: false,
          status: rpcRes.status,
          conversations,
          error: `ListConversations failed (HTTP ${rpcRes.status})`
        };
      }
      const batch = Array.isArray(rpcRes.payload?.conversations) ? rpcRes.payload.conversations : [];
      conversations.push(...batch);
      const nextToken = String(rpcRes.payload?.nextPageToken || "").trim();
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return { ok: true, offline: false, conversations };
  }

  async archiveConversation(conversationId) {
    const safeId = validateConversationId(conversationId);
    if (!safeId) return { ok: false, skipped: true, error: "Invalid conversation ID." };
    const rpcRes = await callConversationRpc("UpdateConversation", {
      conversationId: safeId,
      annotations: { archived: true }
    }, 2000);
    if (rpcRes.offline) return { ok: false, skipped: true, conversationId: safeId, error: rpcRes.error };
    return { ok: rpcRes.ok, status: rpcRes.status, conversationId: safeId };
  }

  async archiveSupersededConversations({ dryRun = false, protectedConversationIds = [] } = {}) {
    const isDryRun = Boolean(dryRun);
    const protectedSet = new Set(
      (Array.isArray(protectedConversationIds) ? protectedConversationIds : [])
        .map((id) => validateConversationId(id))
        .filter(Boolean)
    );
    for (const rec of this.#activeRuns.values()) {
      const activeId = validateConversationId(rec?.conversationId);
      if (activeId) protectedSet.add(activeId);
    }

    const listRes = await this.listConversations();
    if (listRes.offline) {
      return {
        ok: true,
        dryRun: isDryRun,
        offline: true,
        archivedCount: 0,
        keptCount: 0,
        candidates: [],
        archived: [],
        kept: [],
        skipped: 0,
        message: "Antigravity bridge is offline (ANTIGRAVITY_LS_ADDRESS not connected) — no conversations inspected."
      };
    }
    if (!listRes.ok) {
      return {
        ok: false,
        dryRun: isDryRun,
        offline: false,
        archivedCount: 0,
        keptCount: 0,
        candidates: [],
        archived: [],
        kept: [],
        skipped: 0,
        error: listRes.error || "Unable to list Antigravity conversations.",
        message: listRes.error || "Unable to list Antigravity conversations."
      };
    }

    const groups = new Map();
    let skipped = 0;

    for (let i = 0; i < listRes.conversations.length; i++) {
      const c = listRes.conversations[i];
      if (c?.annotations?.archived === true) { skipped += 1; continue; }
      const id = validateConversationId(c?.id || c?.conversationId);
      if (!id) { skipped += 1; continue; }
      const title = String(c?.annotations?.title || c?.title || c?.state?.summary || "").trim();
      const parsed = parseKitchenTicketConversationTitle(title);
      if (!parsed) { skipped += 1; continue; }
      const updateTime = String(c?.state?.updateTime || c?.metadata?.createTime || c?.updateTime || c?.createTime || "");
      const timestampMs = Date.parse(updateTime) || 0;
      const runState = String(c?.state?.runState || "");
      const isRunning = runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING";
      const isPinnedOrStarred = Boolean(c?.annotations?.pinned || c?.annotations?.starred);
      const isLinkedCurrent = protectedSet.has(id);
      const groupKey = `${String(c?.metadata?.projectId || "local")}::${parsed.ticketId}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push({
        id,
        ticketId: parsed.ticketId,
        partNumber: parsed.partNumber,
        title,
        updateTime,
        timestampMs,
        isRunning,
        isPinnedOrStarred,
        isLinkedCurrent,
        listIndex: i
      });
    }

    const candidates = [];
    const kept = [];

    for (const members of groups.values()) {
      members.sort((a, b) => {
        if (a.isLinkedCurrent !== b.isLinkedCurrent) return a.isLinkedCurrent ? -1 : 1;
        const closeTimestamps = !a.timestampMs || !b.timestampMs || Math.abs(a.timestampMs - b.timestampMs) < 60000;
        if (a.partNumber !== b.partNumber && closeTimestamps) return b.partNumber - a.partNumber;
        if (a.timestampMs !== b.timestampMs) return b.timestampMs - a.timestampMs;
        if (a.partNumber !== b.partNumber) return b.partNumber - a.partNumber;
        return a.listIndex - b.listIndex;
      });

      const primary = members[0];
      kept.push({
        id: primary.id,
        ticketId: primary.ticketId,
        title: primary.title,
        partNumber: primary.partNumber,
        updateTime: primary.updateTime,
        reason: primary.isLinkedCurrent ? "active-ticket-link" : "newest-for-ticket"
      });

      for (let i = 1; i < members.length; i++) {
        const item = members[i];
        if (item.isLinkedCurrent || item.isRunning || item.isPinnedOrStarred) {
          kept.push({
            id: item.id,
            ticketId: item.ticketId,
            title: item.title,
            partNumber: item.partNumber,
            updateTime: item.updateTime,
            reason: item.isRunning ? "running" : (item.isLinkedCurrent ? "active-ticket-link" : "pinned-or-starred")
          });
          skipped += 1;
          continue;
        }
        candidates.push({
          id: item.id,
          ticketId: item.ticketId,
          title: item.title,
          partNumber: item.partNumber,
          updateTime: item.updateTime,
          supersededBy: primary.id
        });
      }
    }

    if (isDryRun) {
      return {
        ok: true,
        dryRun: true,
        offline: false,
        archivedCount: 0,
        keptCount: kept.length,
        candidates,
        archived: [],
        kept,
        skipped,
        message: candidates.length > 0
          ? `Preview: ${candidates.length} superseded KD ticket chat(s) ready to archive while preserving ${kept.length} newest/active chat(s).`
          : `All clean: 0 superseded KD ticket chats found (${kept.length} preserved).`
      };
    }

    const archived = [];
    const failed = [];
    for (const cand of candidates) {
      const res = await this.archiveConversation(cand.id);
      if (res.ok) archived.push(cand.id);
      else {
        skipped += 1;
        failed.push({ id: cand.id, error: res.error || "Archive failed" });
      }
    }

    return {
      ok: true,
      dryRun: false,
      offline: false,
      archivedCount: archived.length,
      keptCount: kept.length,
      candidates,
      archived,
      kept,
      failed,
      skipped,
      message: archived.length > 0
        ? `Archived ${archived.length} superseded KD ticket chat(s); preserved ${kept.length} newest/active chat(s).`
        : `No superseded KD ticket chats archived (${kept.length} preserved).`
    };
  }

  async dispatchTicket({ project, ticket, model, thinkingLevel, dashboardUrl, skillContext, productionRules, designSpec, auditSummary, handoffSummary, previousConversationId, onUpdate }) {
    const status = this.getStatus();
    if (!status.binFound) {
      return { ok: false, error: "agentapi binary not found. Install Google Antigravity or set ANTIGRAVITY_BIN." };
    }
    if (!status.envConnected) {
      return { ok: false, error: "Antigravity bridge is offline. Start Kitchen Dashboard from an Antigravity session so ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are connected." };
    }
    const bin = findAgentApiBin();
    const baseModel = validateModel(model || project.config?.llm?.agentModels?.orchestrator || project.config?.llm?.model || "Gemini Helium (XHigh)");
    const embedded = extractEmbeddedThinking(baseModel);
    const hasTicketOverride = Boolean(ticket.thinkingLevel);
    const safeThinking = hasTicketOverride
      ? normalizeThinkingLevel(ticket.thinkingLevel, embedded || "high")
      : (embedded || normalizeThinkingLevel(thinkingLevel || project.config?.llm?.thinkingLevel, "high"));
    const safeModel = hasTicketOverride ? applyThinkingToModel(baseModel, safeThinking) : baseModel;
    const rotationNum = Number(ticket?.chatRotations || 0);
    const partTag = rotationNum > 0 ? ` (Pt ${rotationNum + 1})` : "";
    const safeTitle = `KD ${ticket.id}${partTag}: ${String(ticket.title || "Task").replace(/[\r\n]+/g, " ").slice(0, 52)}`;
    const runToken = generateRunToken();
    const rawPrompt = buildTicketPrompt({ project, ticket, dashboardUrl, runToken, skillContext, thinkingLevel: safeThinking, productionRules, designSpec, auditSummary, handoffSummary });
    const safePrompt = rawPrompt.startsWith("-") ? `Task:\n${rawPrompt}` : rawPrompt;
    const spawnCwd = project?.repoPath && fs.existsSync(project.repoPath) ? project.repoPath : process.cwd();

    try {
      const { stdout, stderr } = await execFileAsync(
        bin,
        ["new-conversation", `--model=${safeModel}`, `--title=${safeTitle}`, safePrompt],
        { cwd: spawnCwd, timeout: AGENTAPI_TIMEOUT_MS, env: process.env }
      );
      const combined = `${stdout || ""}\n${stderr || ""}`.trim();
      const conversationId = extractConversationId(combined);
      const key = runKey(project.id, ticket.id);
      const rec = {
        projectId: project.id,
        ticketId: ticket.id,
        ticketTitle: ticket.title || "",
        runToken,
        conversationId,
        model: safeModel,
        thinkingLevel: safeThinking,
        status: "RUNNING",
        stage: "orchestrator",
        liveActivitySeen: false,
        hadToolCall: false,
        needsApproval: false,
        approvalDetail: "",
        approvalKind: "",
        turnCount: 0,
        transcriptBytes: 0,
        estimatedTokens: 0,
        cumulativeTokens: 0,
        cacheReadTokens: 0,
        totalInputAndCache: 0,
        cacheHitRate: 0,
        maxContextTokens: clampInt(project?.config?.maxContextTokens, 10000, 500000, 140000),
        maxContextTurns: clampInt(project?.config?.maxContextTurns, 10, 200, 35),
        autoRotateContext: project?.config?.autoRotateContext !== false,
        rotating: false,
        chatRotations: Number(ticket?.chatRotations || 0),
        priorModifiedFiles: Array.isArray(ticket?.handoffHistory)
          ? Array.from(new Set(ticket.handoffHistory.flatMap((h) => (Array.isArray(h?.modifiedFiles) ? h.modifiedFiles : [])).filter(Boolean)))
          : [],
        modifiedFiles: [],
        recentSteps: [],
        lastDispatchLatencyMs: null,
        lastPropagationMs: null,
        pendingSentAt: 0,
        startedAt: Date.now(),
        lastUpdateAt: Date.now(),
        lastMessage: `Waiting for Antigravity to start (${safeModel})`
      };
      this.#activeRuns.set(key, rec);
      this.#startTranscriptWatcher(key, rec, onUpdate);
      const supersededId = validateConversationId(previousConversationId || ticket?.antigravityConversationId);
      let archivedPrevious = false;
      if (supersededId && conversationId && supersededId !== conversationId) {
        const archiveRes = await this.archiveConversation(supersededId);
        archivedPrevious = Boolean(archiveRes?.ok);
      }
      return { ok: true, model: safeModel, thinkingLevel: safeThinking, conversationId, archivedPrevious, runToken, raw: combined.slice(0, 400) };
    } catch (err) {
      return { ok: false, error: String(err.stderr || err.message || "agentapi failed").slice(0, 280) };
    }
  }

  async rotateTicketConversation({ project, ticket, model, thinkingLevel, dashboardUrl, skillContext, productionRules, auditSummary, customSummary, onUpdate }) {
    const key = runKey(project.id, ticket.id);
    if (this.#rotatingKeys.has(key)) {
      return { ok: false, error: "Context rotation already in progress." };
    }
    this.#rotatingKeys.add(key);
    try {
      const prevRec = this.getActiveRunRecord(project.id, ticket.id);
      const diskRec = !prevRec && ticket.antigravityConversationId
        ? summarizeTranscriptFile(ticket.antigravityConversationId)
        : null;
      const sourceRec = prevRec || {
        conversationId: ticket.antigravityConversationId || "",
        ticketId: ticket.id,
        ticketTitle: ticket.title,
        estimatedTokens: Number(diskRec?.estimatedTokens || ticket.estimatedTokens || 0),
        turnCount: Number(diskRec?.turnCount || ticket.turnCount || 0),
        modifiedFiles: Array.isArray(diskRec?.modifiedFiles) ? diskRec.modifiedFiles : [],
        recentSteps: Array.isArray(diskRec?.recentSteps) ? diskRec.recentSteps : [],
        lastMessage: diskRec?.lastMessage || ticket.liveActivity || ticket.outputs?.builder || ticket.outputs?.orchestrator || ""
      };
      const summary = String(customSummary || "").trim() || buildHandoffSummaryFromRun(sourceRec, ticket);
      this.stopActiveRun(project.id, ticket.id);
      const status = this.getStatus();
      if (!status.connected) {
        return {
          ok: true,
          rotatedOffline: true,
          summary,
          conversationId: "",
          modifiedFiles: Array.isArray(sourceRec.modifiedFiles) ? sourceRec.modifiedFiles.slice() : []
        };
      }
      if (sourceRec.conversationId) {
        await this.sendFollowup({
          conversationId: sourceRec.conversationId,
          message: "STOP IMMEDIATELY. Kitchen Dashboard is rotating this ticket to a fresh low-token conversation. Do NOT edit any more files or invoke any more tools. End your turn immediately."
        }).catch(() => {});
      }
      const nextTicket = { ...ticket, chatRotations: Number(ticket.chatRotations || 0) + 1 };
      const dispatched = await this.dispatchTicket({
        project,
        ticket: nextTicket,
        model,
        thinkingLevel,
        dashboardUrl,
        skillContext,
        productionRules,
        auditSummary,
        handoffSummary: summary,
        previousConversationId: sourceRec.conversationId || ticket.antigravityConversationId || "",
        onUpdate
      });
      if (!dispatched.ok) {
        return {
          ok: false,
          error: dispatched.error,
          summary,
          modifiedFiles: Array.isArray(sourceRec.modifiedFiles) ? sourceRec.modifiedFiles.slice() : []
        };
      }
      return {
        ok: true,
        rotatedOffline: false,
        summary,
        conversationId: dispatched.conversationId,
        archivedPrevious: Boolean(dispatched.archivedPrevious),
        model: dispatched.model,
        modifiedFiles: Array.isArray(sourceRec.modifiedFiles) ? sourceRec.modifiedFiles.slice() : []
      };
    } finally {
      this.#rotatingKeys.delete(key);
    }
  }

  async sendFollowup({ conversationId, message, model }) {
    const status = this.getStatus();
    if (!status.connected) {
      return { ok: false, error: "Antigravity bridge is offline." };
    }
    const safeId = validateConversationId(conversationId);
    if (!safeId) {
      return { ok: false, error: "Invalid Antigravity conversation ID." };
    }
    const text = String(message || "").trim().slice(0, 2000);
    if (!text) {
      return { ok: false, error: "Follow-up message cannot be empty." };
    }
    const bin = findAgentApiBin();
    const safeModel = validateModel(model || "flash");
    const safeText = text.startsWith("-") ? `Note: ${text}` : text;
    const startedAt = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync(
        bin,
        ["send-message", safeId, safeText],
        { timeout: AGENTAPI_TIMEOUT_MS, env: process.env }
      );
      const dispatchLatencyMs = Math.max(1, Date.now() - startedAt);
      this.#lastDispatchLatencyMs = dispatchLatencyMs;
      for (const rec of this.#activeRuns.values()) {
        if (rec.conversationId === safeId) {
          rec.lastDispatchLatencyMs = dispatchLatencyMs;
          rec.pendingSentAt = Date.now();
        }
      }
      return { ok: true, conversationId: safeId, model: safeModel, dispatchLatencyMs, raw: `${stdout || ""}${stderr || ""}`.trim().slice(0, 240) };
    } catch (err) {
      return { ok: false, error: String(err.stderr || err.message || "send-message failed").slice(0, 240) };
    }
  }

  async sendConnectionPing({ dashboardUrl, model }) {
    const status = this.getStatus();
    if (!status.connected) {
      return { ok: false, error: "Antigravity bridge is offline. Start Kitchen Dashboard from Antigravity." };
    }
    const bin = findAgentApiBin();
    const safeModel = validateModel(model || "flash_lite");
    const token = generateRunToken();
    this.#pingTokens.set(token, { createdAt: Date.now(), model: safeModel });
    const callbackUrl = `${dashboardUrl}/api/antigravity/callback`;
    const prompt = [
      `Kitchen Dashboard connection test (no code edits).`,
      `Run this exact curl command to send a live callback ping, then reply with READY:`,
      `curl -sS -X POST "${callbackUrl}" -H "Content-Type: application/json" -d '{"isPing":true,"runToken":"${token}","stage":"orchestrator","state":"DONE","message":"Antigravity round-trip ping verified"}'`
    ].join("\n");
    try {
      const { stdout, stderr } = await execFileAsync(
        bin,
        ["new-conversation", `--model=${safeModel}`, `--title=Kitchen Dashboard Ping`, prompt],
        { timeout: AGENTAPI_TIMEOUT_MS, env: process.env }
      );
      const conversationId = extractConversationId(`${stdout || ""}\n${stderr || ""}`);
      this.#pingTokens.set(token, { createdAt: Date.now(), model: safeModel, conversationId });
      const lastPing = this.recordPingStatus({ state: "PENDING", conversationId, model: safeModel, message: "Waiting for live callback from Antigravity..." });
      return { ok: true, conversationId, model: safeModel, lastPing };
    } catch (err) {
      this.#pingTokens.delete(token);
      this.recordPingStatus({ state: "ERROR", message: String(err.stderr || err.message || "Ping failed").slice(0, 240) });
      return { ok: false, error: String(err.stderr || err.message || "Ping failed").slice(0, 240) };
    }
  }
}

const defaultBridge = new AntigravityBridge();

export function recordPingStatus(patch) {
  return defaultBridge.recordPingStatus(patch);
}

export function getAntigravityStatus() {
  return defaultBridge.getStatus();
}

export function hasActiveRun(projectId, ticketId) {
  return defaultBridge.hasActiveRun(projectId, ticketId);
}

export function getActiveRunRecord(projectId, ticketId) {
  return defaultBridge.getActiveRunRecord(projectId, ticketId);
}

export function stopActiveRun(projectId, ticketId) {
  return defaultBridge.stopActiveRun(projectId, ticketId);
}

export function acknowledgeActiveRunApproval(projectId, ticketId) {
  return defaultBridge.acknowledgeActiveRunApproval(projectId, ticketId);
}

export function stopAllActiveRuns() {
  return defaultBridge.stopAllActiveRuns();
}

export function verifyCallbackToken(params) {
  return defaultBridge.verifyCallbackToken(params);
}

export function updateActiveRun(projectId, ticketId, patch = {}) {
  return defaultBridge.updateActiveRun(projectId, ticketId, patch);
}

export function updateActiveRunBudgets(projectId, budgets = {}) {
  return defaultBridge.updateActiveRunBudgets(projectId, budgets);
}

export function listAntigravityConversations(options = {}) {
  return defaultBridge.listConversations(options);
}

export function archiveAntigravityConversation(conversationId) {
  return defaultBridge.archiveConversation(conversationId);
}

export function archiveSupersededConversations(options = {}) {
  return defaultBridge.archiveSupersededConversations(options);
}

export function dispatchTicketToAntigravity(options) {
  return defaultBridge.dispatchTicket(options);
}

export function rotateTicketConversation(options) {
  return defaultBridge.rotateTicketConversation(options);
}

export function sendFollowupToAntigravity(options) {
  return defaultBridge.sendFollowup(options);
}

export function sendConnectionPing(options) {
  return defaultBridge.sendConnectionPing(options);
}

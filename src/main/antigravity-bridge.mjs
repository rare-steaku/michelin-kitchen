import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const AGENTAPI_TIMEOUT_MS = 25000;
const WATCH_INTERVAL_MS = 600;
const APPROVAL_GRACE_MS = 2200;
const MAX_WATCH_MS = 30 * 60 * 1000;
const ALLOWED_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._() -]{0,63}$/;
const CONVERSATION_ID_RE = /^[0-9a-f-]{8,64}$/i;
const UUID_EXTRACT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const activeRuns = new Map();
const watchers = new Map();
const pingTokens = new Map();
let lastPing = null;

function runKey(projectId, ticketId) {
  return `${String(projectId)}:${String(ticketId)}`;
}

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

export function normalizeThinkingLevel(rawLevel, fallback = "medium") {
  const s = String(rawLevel || "").trim().toLowerCase();
  if (s === "low" || s === "medium" || s === "high" || s === "xhigh") return s;
  return fallback;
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

export function recordPingStatus(patch) {
  lastPing = { ...(lastPing || {}), ...patch, updatedAt: Date.now() };
  return lastPing;
}

export function validateConversationId(rawId) {
  const s = String(rawId || "").trim();
  return CONVERSATION_ID_RE.test(s) ? s : "";
}

export function generateRunToken() {
  return crypto.randomBytes(24).toString("hex");
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function stopWatcher(key) {
  const timer = watchers.get(key);
  if (timer) {
    clearInterval(timer);
    watchers.delete(key);
  }
}

function classifyToolCall(tc) {
  const name = String(tc?.name || "").toLowerCase();
  const args = tc?.args || {};
  const rawSummary = String(args.toolSummary || args.focus || "").replace(/^"|"$/g, "").trim();
  const rawPath = String(args.Path || args.path || "").replace(/^"|"$/g, "").trim();
  const baseName = rawPath ? path.basename(rawPath) : "";
  const rawCmd = String(args.CommandLine || "").replace(/^"|"$/g, "").trim();
  const bypass = args.BypassSandbox === true || args.BypassSandbox === "true";

  if (name === "write_file" || name === "edit_file" || name === "multi_replace_file_content" || name === "replace_file_content") {
    return { stage: "builder", state: "WORKING", message: baseName ? `Editing ${baseName}` : "Writing code changes", bypass, approvalLabel: baseName || "file edit" };
  }
  if (name === "read_file" || name === "view_file" || name === "find_by_name" || name === "grep_search" || name === "list_dir" || name === "search_web") {
    return { stage: "researcher", state: "WORKING", message: baseName ? `Reading ${baseName}` : (rawSummary || "Inspecting project files"), bypass, approvalLabel: baseName || rawSummary || name };
  }
  if (name === "run_command") {
    if (/callback/i.test(rawCmd) && /curl/i.test(rawCmd)) {
      return { stage: "orchestrator", state: "WORKING", message: "Sending dashboard callback", bypass, approvalLabel: rawSummary || "dashboard callback" };
    }
    if (/\b(?:npm\s+test|npm\s+run\s+(?:test|lint|verify|check)|node\s+--test|pytest|vitest|jest|mocha)\b/i.test(rawCmd)) {
      return { stage: "reviewer", state: "WORKING", message: rawSummary || `Running ${rawCmd.slice(0, 64)}`, bypass, approvalLabel: rawSummary || rawCmd.slice(0, 80) };
    }
    if (/^\s*(?:ls|cat|head|tail|grep|find|pwd|git\s+status|git\s+diff)\b/i.test(rawCmd)) {
      return { stage: "researcher", state: "WORKING", message: rawSummary || `Inspecting (${rawCmd.slice(0, 48)})`, bypass, approvalLabel: rawSummary || rawCmd.slice(0, 80) };
    }
    return { stage: "builder", state: "WORKING", message: rawSummary || `Running ${rawCmd.slice(0, 56)}`, bypass, approvalLabel: rawSummary || rawCmd.slice(0, 80) };
  }
  if (name === "ask_question") {
    return { stage: "orchestrator", state: "THINKING", message: "Waiting for your answer in Antigravity", bypass: true, approvalLabel: "User question in Antigravity" };
  }
  if (name === "update_focus" && rawSummary) {
    return { stage: "orchestrator", state: "THINKING", message: rawSummary, bypass: false, approvalLabel: "" };
  }
  return { stage: "orchestrator", state: "THINKING", message: rawSummary || `Active (${name || "thinking"})`, bypass, approvalLabel: rawSummary || name };
}

function transcriptPathFor(conversationId) {
  const safeId = validateConversationId(conversationId);
  if (!safeId) return "";
  return path.join(os.homedir(), ".gemini", "antigravity", "brain", safeId, ".system_generated", "logs", "transcript.jsonl");
}

function startTranscriptWatcher(key, rec, onUpdate) {
  stopWatcher(key);
  if (!rec.conversationId || typeof onUpdate !== "function") return;
  const file = transcriptPathFor(rec.conversationId);
  if (!file) return;

  let seenLines = 0;
  let pendingCall = null;
  let approvalNotified = false;
  let lastEmittedKey = "";

  const timer = setInterval(() => {
    const live = activeRuns.get(key);
    if (!live || live.status !== "RUNNING") {
      stopWatcher(key);
      return;
    }
    if (Date.now() - live.startedAt > MAX_WATCH_MS) {
      stopWatcher(key);
      return;
    }
    let text = "";
    try {
      if (!fs.existsSync(file)) return;
      text = fs.readFileSync(file, "utf8");
    } catch (_err) {
      return;
    }
    const lines = text.split("\n").filter(Boolean);
    if (lines.length > seenLines) {
      for (let i = seenLines; i < lines.length; i++) {
        let entry;
        try { entry = JSON.parse(lines[i]); } catch (_err) { continue; }
        if (entry.type === "GENERIC" && pendingCall) {
          pendingCall.resolvedCount += 1;
          if (pendingCall.resolvedCount >= pendingCall.expectedCount) {
            pendingCall = null;
            approvalNotified = false;
            live.needsApproval = false;
            live.approvalDetail = "";
          }
          continue;
        }
        if (entry.type === "PLANNER_RESPONSE") {
          live.liveActivitySeen = true;
          const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
          if (calls.length > 0) {
            const mapped = calls.map(classifyToolCall);
            const primary = mapped.find((m) => m.stage === "builder" || m.stage === "reviewer" || m.stage === "researcher") || mapped[0];
            live.stage = primary.stage;
            live.lastMessage = primary.message;
            live.lastUpdateAt = Date.now();
            const needsBypass = mapped.filter((m) => m.bypass);
            if (needsBypass.length > 0) {
              pendingCall = {
                at: Date.now(),
                expectedCount: calls.length,
                resolvedCount: 0,
                label: needsBypass.map((m) => m.approvalLabel).filter(Boolean).slice(0, 2).join(", ") || primary.message
              };
            } else {
              pendingCall = null;
              approvalNotified = false;
              live.needsApproval = false;
              live.approvalDetail = "";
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
                source: "transcript"
              });
            }
          } else if (typeof entry.content === "string" && entry.content.trim()) {
            const preview = entry.content.trim().replace(/\s+/g, " ").slice(0, 140);
            live.lastMessage = preview;
            live.lastUpdateAt = Date.now();
            onUpdate({
              projectId: live.projectId,
              ticketId: live.ticketId,
              stage: "orchestrator",
              state: "DONE",
              message: `Antigravity replied: ${preview}`,
              needsApproval: false,
              conversationId: live.conversationId,
              source: "transcript"
            });
          }
        }
      }
      seenLines = lines.length;
    }

    if (pendingCall && !approvalNotified && Date.now() - pendingCall.at >= APPROVAL_GRACE_MS) {
      approvalNotified = true;
      live.needsApproval = true;
      live.approvalDetail = pendingCall.label;
      live.lastUpdateAt = Date.now();
      onUpdate({
        projectId: live.projectId,
        ticketId: live.ticketId,
        stage: live.stage || "orchestrator",
        state: "THINKING",
        message: `Waiting for approval in Antigravity: ${pendingCall.label}`,
        needsApproval: true,
        approvalDetail: pendingCall.label,
        conversationId: live.conversationId,
        source: "transcript"
      });
    }
  }, WATCH_INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();
  watchers.set(key, timer);
}

export function getAntigravityStatus() {
  const binPath = findAgentApiBin();
  const binFound = Boolean(binPath);
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const hasToken = Boolean(String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim());
  const envConnected = Boolean(lsAddress && hasToken);
  const runs = Array.from(activeRuns.values()).map((r) => ({
    projectId: r.projectId,
    ticketId: r.ticketId,
    conversationId: r.conversationId,
    model: r.model,
    status: r.status,
    stage: r.stage || "orchestrator",
    liveActivitySeen: Boolean(r.liveActivitySeen),
    needsApproval: Boolean(r.needsApproval),
    approvalDetail: r.approvalDetail || "",
    startedAt: r.startedAt,
    lastUpdateAt: r.lastUpdateAt,
    lastMessage: r.lastMessage
  }));
  return {
    binFound,
    envConnected,
    connected: binFound && envConnected,
    lsAddress: envConnected ? lsAddress : "",
    models: [
      "Gemini Helium (XHigh)",
      "Gemini Helium (High)",
      "Gemini Helium (Medium)",
      "Gemini Helium (Low)",
      "Gemini Hydrogen (XHigh)",
      "Gemini Hydrogen (High)",
      "Gemini Hydrogen (Medium)",
      "Gemini Hydrogen (Low)",
      "flash",
      "pro",
      "flash_lite",
      "gemini-4-carbon-high",
      "gemini-4-neon-high",
      "claude-opus-5-5",
      "claude-sonnet-5-5"
    ],
    activeRunCount: runs.length,
    activeRuns: runs,
    lastPing
  };
}

export function hasActiveRun(projectId, ticketId) {
  const rec = activeRuns.get(runKey(projectId, ticketId));
  return Boolean(rec && rec.status === "RUNNING");
}

export function stopActiveRun(projectId, ticketId) {
  const key = runKey(projectId, ticketId);
  stopWatcher(key);
  const had = activeRuns.has(key);
  activeRuns.delete(key);
  return had;
}

export function stopAllActiveRuns() {
  const count = activeRuns.size;
  for (const key of Array.from(watchers.keys())) stopWatcher(key);
  activeRuns.clear();
  return count;
}

export function verifyCallbackToken({ projectId, ticketId, runToken, isPing }) {
  if (isPing) {
    const entry = pingTokens.get(String(runToken || ""));
    if (!entry) return { ok: false, kind: "none" };
    if (Date.now() - entry.createdAt > 15 * 60 * 1000) {
      pingTokens.delete(String(runToken || ""));
      return { ok: false, kind: "expired" };
    }
    pingTokens.delete(String(runToken || ""));
    return { ok: true, kind: "ping", entry };
  }
  const rec = activeRuns.get(runKey(projectId, ticketId));
  if (!rec) return { ok: false, kind: "none" };
  if (!safeEqual(rec.runToken, runToken)) return { ok: false, kind: "invalid" };
  return { ok: true, kind: "ticket", run: rec };
}

export function updateActiveRun(projectId, ticketId, patch = {}) {
  const key = runKey(projectId, ticketId);
  const rec = activeRuns.get(key);
  if (!rec) return null;
  Object.assign(rec, patch, { lastUpdateAt: Date.now(), liveActivitySeen: true });
  if (patch.done) {
    stopWatcher(key);
    activeRuns.delete(key);
  }
  return rec;
}

export function extractConversationId(text) {
  const m = String(text || "").match(UUID_EXTRACT_RE);
  return m ? m[0] : "";
}

function buildTicketPrompt({ project, ticket, dashboardUrl, runToken, skillContext, thinkingLevel }) {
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
    ? `\n\n## Assigned Skills\n${skillContext.combinedPrompt.slice(0, 3500)}`
    : "";
  const callbackUrl = `${dashboardUrl}/api/antigravity/callback`;

  return [
    `Execute ticket **${ticket.id}: ${ticket.title}** in \`${project.repoPath}\`.`,
    `Thinking Mode: **${thinkingLevel}**`,
    `Autonomy Mode: **${project.config.autonomyMode || "balanced"}** (Stay strictly inside \`${project.repoPath}\`, never commit secrets, always run tests.)`,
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
    `## Required Verification Tests`,
    tests,
    `Always create runnable automated test files inside \`${project.repoPath}/test/\` covering every strict check above.`,
    skillsBlock,
    ``,
    `## Live Dashboard Callback Protocol (REQUIRED)`,
    `Send real-time progress updates to Kitchen Dashboard by running curl POST requests to \`${callbackUrl}\` with this exact \`runToken\`: \`${runToken}\`.`,
    `Note: if loopback or \`${project.repoPath}\` is outside this conversation's sandbox, request \`BypassSandbox: true\` once cleanly.`,
    `1. Planning: \`{"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}","stage":"orchestrator","state":"THINKING","message":"Planning approach"}\``,
    `2. Research: \`{"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}","stage":"researcher","state":"WORKING","message":"Reading relevant files"}\``,
    `3. Build: \`{"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}","stage":"builder","state":"WORKING","message":"Implementing root-cause fix"}\``,
    `4. Verify: \`{"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}","stage":"reviewer","state":"WORKING","message":"Running verification tests"}\``,
    `5. Finish (required at end): \`{"projectId":"${project.id}","ticketId":"${ticket.id}","runToken":"${runToken}","stage":"reviewer","state":"DONE","message":"Short summary of what changed and test results","output":"Summary","testResults":[{"id":"verify","label":"Verification","ok":true,"output":"Passed"}],"done":true,"ok":true}\``,
    `If tests fail or you are blocked, send \`"state":"ERROR","done":true,"ok":false\` with the exact reason.`,
    `Fix root causes directly without workaround timers or hacks. Do not commit secrets.`
  ].join("\n");
}

export async function dispatchTicketToAntigravity({ project, ticket, model, thinkingLevel, dashboardUrl, skillContext, onUpdate }) {
  const status = getAntigravityStatus();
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
  const safeTitle = `KD ${ticket.id}: ${String(ticket.title || "Task").replace(/[\r\n]+/g, " ").slice(0, 60)}`;
  const runToken = generateRunToken();
  const rawPrompt = buildTicketPrompt({ project, ticket, dashboardUrl, runToken, skillContext, thinkingLevel: safeThinking });
  const safePrompt = rawPrompt.startsWith("-") ? `Task:\n${rawPrompt}` : rawPrompt;

  try {
    const { stdout, stderr } = await execFileAsync(
      bin,
      ["new-conversation", `--model=${safeModel}`, `--title=${safeTitle}`, safePrompt],
      { timeout: AGENTAPI_TIMEOUT_MS, env: process.env }
    );
    const combined = `${stdout || ""}\n${stderr || ""}`.trim();
    const conversationId = extractConversationId(combined);
    const key = runKey(project.id, ticket.id);
    const rec = {
      projectId: project.id,
      ticketId: ticket.id,
      runToken,
      conversationId,
      model: safeModel,
      thinkingLevel: safeThinking,
      status: "RUNNING",
      stage: "orchestrator",
      liveActivitySeen: false,
      needsApproval: false,
      approvalDetail: "",
      startedAt: Date.now(),
      lastUpdateAt: Date.now(),
      lastMessage: `Waiting for Antigravity to start (${safeModel})`
    };
    activeRuns.set(key, rec);
    startTranscriptWatcher(key, rec, onUpdate);
    return { ok: true, model: safeModel, thinkingLevel: safeThinking, conversationId, runToken, raw: combined.slice(0, 400) };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message || "agentapi failed").slice(0, 280) };
  }
}

export async function sendFollowupToAntigravity({ conversationId, message, model }) {
  const status = getAntigravityStatus();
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
  try {
    const { stdout, stderr } = await execFileAsync(
      bin,
      ["send-message", "--as-user", `--model=${safeModel}`, safeId, safeText],
      { timeout: AGENTAPI_TIMEOUT_MS, env: process.env }
    );
    return { ok: true, conversationId: safeId, model: safeModel, raw: `${stdout || ""}${stderr || ""}`.trim().slice(0, 240) };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message || "send-message failed").slice(0, 240) };
  }
}

export async function sendConnectionPing({ dashboardUrl, model }) {
  const status = getAntigravityStatus();
  if (!status.connected) {
    return { ok: false, error: "Antigravity bridge is offline. Start Kitchen Dashboard from Antigravity." };
  }
  const bin = findAgentApiBin();
  const safeModel = validateModel(model || "flash_lite");
  const token = generateRunToken();
  pingTokens.set(token, { createdAt: Date.now(), model: safeModel });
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
    pingTokens.set(token, { createdAt: Date.now(), model: safeModel, conversationId });
    recordPingStatus({ state: "PENDING", conversationId, model: safeModel, message: "Waiting for live callback from Antigravity..." });
    return { ok: true, conversationId, model: safeModel, lastPing };
  } catch (err) {
    pingTokens.delete(token);
    recordPingStatus({ state: "ERROR", message: String(err.stderr || err.message || "Ping failed").slice(0, 240) });
    return { ok: false, error: String(err.stderr || err.message || "Ping failed").slice(0, 240) };
  }
}

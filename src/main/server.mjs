import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createEventPayload, DEFAULT_TESTS, LLM_PROVIDERS } from "../shared/protocol.mjs";
import { dispatchTicketToAntigravity, getAntigravityStatus, hasActiveRun, recordPingStatus, sendConnectionPing, sendFollowupToAntigravity, updateActiveRun, verifyCallbackToken } from "./antigravity-bridge.mjs";
import { getEvaluatorStatus, runSkillEvaluator } from "./evaluator-bridge.mjs";
import { bootstrapFrameworkIntoRepo, inspectPyramidStatus } from "./framework-bootstrap.mjs";
import { configureRemote, createGitHubRepo, getGitHubEnv, getGitStatus, initGitRepo, normalizeGitRemoteUrl, pushToRemote, testRemoteConnection, validateGitRef } from "./git-adapter.mjs";
import { runAgentPrompt } from "./llm-adapter.mjs";
import { discoverModels } from "./model-catalog.mjs";
import { rephraseForAgent } from "./prompt-rephraser.mjs";
import { scanRepoSecurity } from "./security-scanner.mjs";
import { FRAMEWORK_TEMPLATES, importSkillLibrary } from "./skill-importer.mjs";
import { assignSkillAgents, getAgentSkillConnections, getAssignedSkillContext, getSkillDetail, listInstalledSkills, recordSkillUsage, toggleSkillEnabled } from "./skill-manager.mjs";
import { createProjectRecord, getActiveProject, loadStore, saveStore } from "./store.mjs";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT !== undefined ? process.env.PORT : 4173);
let activePort = PORT;
const ROOT = process.cwd();
const clients = new Set();
const runningTickets = new Set();
const ALLOWED_REVIEW_POLICIES = new Set(["flagged", "always", "never"]);
const ALLOWED_PRIORITIES = new Set(["LOW", "NORMAL", "HIGH", "URGENT", "CRITICAL"]);
const ALLOWED_THINKING = new Set(["low", "medium", "high", "xhigh"]);

const SECURITY_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin"
});

const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const nightShift = {
  running: false,
  projectId: null,
  maxTickets: 5,
  processed: 0,
  shipped: 0,
  pausedForReview: 0,
  failed: 0,
  startedAt: 0,
  lastTicketId: ""
};

function broadcast(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    res.write(frame);
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

const MAX_BODY_BYTES = 1048576;
const ALLOWED_CONFIG_KEYS = new Set(["kitchenName", "projectName", "projectIdea", "theme", "humanReviewPolicy", "framework", "llm", "git", "tests", "customTestCommand"]);

function isSafeHost(req) {
  const host = String(req.headers.host || "").trim();
  if (!host) return true;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

function isSafeOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return /^http:[/][/](127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(origin));
}

function isAllowedTestCommand(cmd) {
  const parts = String(cmd || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: "Empty command." };
  if (parts[0] === "npm" && parts[1] === "test" && parts.length === 2) return { ok: true, parts };
  if (parts[0] === "npm" && parts[1] === "run" && parts.length === 3 && /^[A-Za-z0-9:_-]+$/.test(parts[2])) return { ok: true, parts };
  if (parts[0] === "node" && parts[1] === "--test" && parts.length >= 2) {
    const argsOk = parts.slice(2).every((a) => !a.startsWith("-") && !a.includes(".."));
    if (argsOk) return { ok: true, parts };
  }
  return { ok: false, error: "Only npm test, npm run <script>, or node --test <file> commands are allowed." };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large (max 1MB)"));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function expandTilde(raw) {
  const s = String(raw || "").trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function isSafeParentDir(resolvedDir) {
  const norm = path.resolve(resolvedDir);
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const n = fold(norm);
  const h = fold(home);
  const t = fold(tmp);
  const sep = path.sep;
  const underHome = n === h || n.startsWith(h + sep);
  const underTmp = n === t || n.startsWith(t + sep);
  return underHome || underTmp;
}

function slugifyFolderName(raw) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/kitchen$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return /^[a-z0-9][a-z0-9._-]{0,47}$/.test(cleaned) ? cleaned : "";
}

function getDefaultFsLocations() {
  const home = os.homedir();
  const candidates = [
    { id: "desktop", label: "Desktop", path: path.join(home, "Desktop") },
    { id: "onedrive-desktop", label: "OneDrive Desktop", path: path.join(home, "OneDrive", "Desktop") },
    { id: "documents", label: "Documents", path: path.join(home, "Documents") },
    { id: "onedrive-documents", label: "OneDrive Documents", path: path.join(home, "OneDrive", "Documents") },
    { id: "home", label: "Home", path: home }
  ].filter((loc) => {
    try { return fs.existsSync(loc.path) && fs.statSync(loc.path).isDirectory(); } catch (_err) { return false; }
  });
  const defaultParent = candidates[0] ? candidates[0].path : home;
  return { ok: true, platform: process.platform, home, defaultParent, locations: candidates };
}

async function execTestParts(parts, cwd) {
  if (parts[0] === "npm") {
    const npmCli = process.env.npm_execpath;
    if (npmCli && fs.existsSync(npmCli)) {
      return execFileAsync(process.execPath, [npmCli, ...parts.slice(1)], { cwd, timeout: 60000 });
    }
    const bin = process.platform === "win32" ? "npm.cmd" : "npm";
    return execFileAsync(bin, parts.slice(1), { cwd, timeout: 60000, shell: process.platform === "win32" });
  }
  const bin = parts[0] === "node" ? process.execPath : parts[0];
  return execFileAsync(bin, parts.slice(1), { cwd, timeout: 60000 });
}

function summarizeProjects(store) {
  return store.projects.map((p) => ({
    id: p.id,
    name: p.config.projectName,
    kitchenName: p.config.kitchenName,
    repoPath: p.repoPath,
    theme: p.config.theme,
    model: p.config.llm.model,
    provider: p.config.llm.provider,
    lastPhase: p.lastPhase || "STANDBY",
    queuedCount: p.tickets.filter((t) => t.status === "QUEUED" || t.status === "CHANGES_REQUESTED").length,
    reviewCount: p.tickets.filter((t) => t.status === "HUMAN_REVIEW").length,
    shippedCount: p.shipped.length,
    ticketCount: p.tickets.length,
    updatedAt: p.updatedAt || Date.now()
  }));
}

function broadcastActiveState(store) {
  const active = getActiveProject(store);
  broadcast("state", {
    activeProjectId: active.id,
    projects: summarizeProjects(store),
    repoPath: active.repoPath,
    config: active.config,
    tickets: active.tickets,
    shipped: active.shipped,
    nextTicketSeq: active.nextTicketSeq,
    nightShift: { ...nightShift },
    antigravity: getAntigravityStatus()
  });
}

function inspectRepoPackage(repoPath) {
  const pkgPath = path.join(repoPath, "package.json");
  if (!fs.existsSync(pkgPath)) return { tests: DEFAULT_TESTS.map((t) => ({ ...t })), idea: "" };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const scripts = pkg.scripts || {};
    const detected = [];
    for (const key of Object.keys(scripts)) {
      if (key === "test" || key.startsWith("test:") || key.startsWith("lint")) {
        detected.push({ id: key.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), label: key, command: `npm run ${key}`, enabled: true });
      }
    }
    return {
      tests: detected.length > 0 ? detected : DEFAULT_TESTS.map((t) => ({ ...t })),
      idea: typeof pkg.description === "string" ? pkg.description : ""
    };
  } catch (_err) {
    return { tests: DEFAULT_TESTS.map((t) => ({ ...t })), idea: "" };
  }
}

function shipTicket(store, project, ticket, gitStatusLabel) {
  ticket.status = "SHIPPED";
  const nextTable = project.shipped.length + 1;
  const feature = {
    id: ticket.id,
    table: nextTable,
    title: ticket.title,
    summary: ticket.outputs?.builder || ticket.description || "Verified and shipped.",
    model: project.config.llm.model || "simulation-v1",
    testsPassed: ticket.testsPassed || ticket.tests || [],
    gitStatus: gitStatusLabel || "Ready to push",
    shippedAt: Date.now(),
    commentsCount: (ticket.comments || []).length
  };
  const existingIdx = project.shipped.findIndex((f) => f.id === ticket.id);
  if (existingIdx >= 0) project.shipped[existingIdx] = feature;
  else project.shipped.push(feature);
  project.lastPhase = "COMPLETE";
  project.updatedAt = Date.now();
  saveStore(store);
  broadcastActiveState(store);
  return feature;
}

async function runConfiguredTests(project, ticket) {
  const allowed = new Set(ticket.tests || []);
  const testsToRun = (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled && (allowed.size === 0 || allowed.has(t.id)));
  const results = [];
  for (const test of testsToRun) {
    const check = isAllowedTestCommand(test.command);
    if (!check.ok) {
      results.push({ id: test.id, label: test.label, ok: false, output: check.error });
      continue;
    }
    try {
      const { stdout } = await execTestParts(check.parts, project.repoPath || ROOT);
      results.push({ id: test.id, label: test.label, ok: true, output: stdout.trim().slice(-240) });
    } catch (err) {
      results.push({ id: test.id, label: test.label, ok: false, output: String(err.stderr || err.stdout || err.message).slice(-240) });
    }
  }
  return results;
}

async function executeTicketPipeline(projectId, ticketId) {
  const runKey = `${projectId}:${ticketId}`;
  if (runningTickets.has(runKey)) return { ok: false, status: "ALREADY_RUNNING" };
  runningTickets.add(runKey);
  const store = loadStore();
  const project = getActiveProject(store, projectId);
  const ticket = project.tickets.find((t) => t.id === ticketId);
  if (!ticket) {
    runningTickets.delete(runKey);
    return { ok: false, status: "MISSING" };
  }

  const model = project.config.llm.model || "simulation-v1";
  ticket.status = "PLANNING";
  ticket.outputs = ticket.outputs || {};
  project.lastPhase = "PROMPT_THINKING";
  project.updatedAt = Date.now();
  saveStore(store);
  broadcastActiveState(store);

  const emitAgent = (agentId, state, message, layer) => {
    broadcast("agent", createEventPayload(agentId, state, message, { layer, model, ticketId: ticket.id }));
  };

  try {
    if (project.config.llm?.provider === "antigravity") {
      if (hasActiveRun(project.id, ticket.id)) {
        return { ok: false, status: "ALREADY_RUNNING" };
      }
      const orchSkills = getAssignedSkillContext("orchestrator");
      const resSkills = getAssignedSkillContext("researcher");
      const bldSkills = getAssignedSkillContext("builder");
      const revSkills = getAssignedSkillContext("reviewer");
      const allIds = Array.from(new Set([...orchSkills.ids, ...resSkills.ids, ...bldSkills.ids, ...revSkills.ids]));
      const combinedPrompt = [orchSkills.combinedPrompt, resSkills.combinedPrompt, bldSkills.combinedPrompt, revSkills.combinedPrompt].filter(Boolean).join("\n\n");
      ticket.skillsUsed = {
        orchestrator: orchSkills.ids,
        researcher: resSkills.ids,
        builder: bldSkills.ids,
        reviewer: revSkills.ids
      };
      const dispatched = await dispatchTicketToAntigravity({
        project,
        ticket,
        model: project.config.llm.agentModels?.orchestrator || model,
        thinkingLevel: ticket.thinkingLevel || project.config.llm?.thinkingLevel || "medium",
        dashboardUrl: `http://127.0.0.1:${activePort}`,
        skillContext: { ids: allIds, combinedPrompt }
      });
      if (!dispatched.ok) {
        ticket.status = "CHANGES_REQUESTED";
        ticket.antigravityRunActive = false;
        ticket.comments.push({ author: "System", text: dispatched.error, ts: Date.now() });
        project.updatedAt = Date.now();
        saveStore(store);
        emitAgent("orchestrator", "ERROR", dispatched.error, "PROSE");
        broadcastActiveState(store);
        return { ok: false, status: "DISCONNECTED", error: dispatched.error };
      }
      ticket.antigravityConversationId = dispatched.conversationId || ticket.antigravityConversationId || "";
      ticket.antigravityRunActive = true;
      ticket.outputs.orchestrator = `Dispatched to Google Antigravity (${dispatched.model})${dispatched.conversationId ? ` [${dispatched.conversationId.slice(0, 8)}]` : ""}. Waiting for live callbacks.`;
      project.updatedAt = Date.now();
      saveStore(store);
      emitAgent("orchestrator", "THINKING", `Dispatched ${ticket.id} to Antigravity (${dispatched.model})`, "PROSE");
      broadcastActiveState(store);
      return { ok: true, status: "DISPATCHED", conversationId: dispatched.conversationId };
    }

    ticket.skillsUsed = {};
    const orchSkills = getAssignedSkillContext("orchestrator");
    ticket.skillsUsed.orchestrator = orchSkills.ids;
    emitAgent("orchestrator", "THINKING", `Planning ${ticket.id}: ${ticket.title}${orchSkills.ids.length ? ` [skills: ${orchSkills.ids.join(", ")}]` : ""}`, "PROSE");
    const plan = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "orchestrator", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea, skillContext: orchSkills });
    ticket.outputs.orchestrator = plan.output;
    await delay(150);

    emitAgent("orchestrator", "WALKING", `Assigning ${ticket.id} to Researcher`, "CODEBASE");
    ticket.status = "RESEARCHING";
    project.lastPhase = "RESEARCH_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    const resSkills = getAssignedSkillContext("researcher");
    ticket.skillsUsed.researcher = resSkills.ids;
    const resOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "researcher", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea, skillContext: resSkills });
    ticket.outputs.researcher = resOut.output;
    emitAgent("researcher", "WORKING", resOut.output, "CODEBASE");
    await delay(180);

    ticket.status = "BUILDING";
    project.lastPhase = "BUILD_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    const bldSkills = getAssignedSkillContext("builder");
    ticket.skillsUsed.builder = bldSkills.ids;
    const bldOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "builder", ticket, priorOutputs: ticket.outputs, projectIdea: project.config.projectIdea, skillContext: bldSkills });
    ticket.outputs.builder = bldOut.output;
    emitAgent("builder", "WORKING", bldOut.output, "STATIC_ANALYSIS");
    await delay(180);

    ticket.status = "VERIFYING";
    project.lastPhase = "REVIEW_WORKING";
    saveStore(store);
    broadcastActiveState(store);
    const revSkills = getAssignedSkillContext("reviewer");
    ticket.skillsUsed.reviewer = revSkills.ids;
    emitAgent("reviewer", "WORKING", `Running ${ticket.id} tests in ${path.basename(project.repoPath)}${revSkills.ids.length ? ` [skills: ${revSkills.ids.join(", ")}]` : ""}`, "VERIFICATION");
    const testResults = await runConfiguredTests(project, ticket);
    ticket.testResults = testResults;
    ticket.testsPassed = testResults.filter((r) => r.ok).map((r) => r.id);
    const revOut = await runAgentPrompt({ llmConfig: project.config.llm, agentId: "reviewer", ticket, priorOutputs: { ...ticket.outputs, testResults }, projectIdea: project.config.projectIdea, skillContext: revSkills });
    ticket.outputs.reviewer = revOut.output;

    const usedSkillSet = new Set([...orchSkills.ids, ...resSkills.ids, ...bldSkills.ids, ...revSkills.ids]);
    const allOk = !testResults.some((r) => !r.ok);
    recordSkillUsage(Array.from(usedSkillSet), allOk);

    if (!allOk) {
      ticket.status = "CHANGES_REQUESTED";
      project.lastPhase = "BUILD_WORKING";
      project.updatedAt = Date.now();
      saveStore(store);
      const firstFail = testResults.find((r) => !r.ok);
      emitAgent("reviewer", "ERROR", `Test failed (${firstFail.label}): ${firstFail.output.replace(/\s+/g, " ").slice(0, 120)}`, "VERIFICATION");
      broadcastActiveState(store);
      return { ok: false, status: "CHANGES_REQUESTED" };
    }

    const mustStop = project.config.humanReviewPolicy === "always"
      || (project.config.humanReviewPolicy === "flagged" && ticket.requireHumanReview);

    if (mustStop) {
      ticket.status = "HUMAN_REVIEW";
      project.lastPhase = "HUMAN_REVIEW";
      project.updatedAt = Date.now();
      saveStore(store);
      emitAgent("reviewer", "THINKING", `${ticket.id} passed tests — awaiting human review`, "HUMAN_REVIEW");
      broadcastActiveState(store);
      return { ok: true, status: "HUMAN_REVIEW" };
    }

    emitAgent("reviewer", "DONE", `All ${testResults.length} test(s) passed for ${ticket.id}`, "VERIFICATION");
    await delay(150);
    shipTicket(store, project, ticket, "Ready to push");
    emitAgent("orchestrator", "DONE", `${ticket.id} shipped to Seating area`, "HUMAN_REVIEW");
    return { ok: true, status: "SHIPPED" };
  } catch (err) {
    ticket.status = "CHANGES_REQUESTED";
    ticket.comments.push({ author: "System", text: `Execution error: ${err.message}`, ts: Date.now() });
    project.updatedAt = Date.now();
    saveStore(store);
    emitAgent("reviewer", "ERROR", err.message, "VERIFICATION");
    broadcastActiveState(store);
    return { ok: false, status: "ERROR", error: err.message };
  } finally {
    runningTickets.delete(runKey);
  }
}

async function runNightShiftLoop(projectId, maxTickets) {
  nightShift.running = true;
  nightShift.projectId = projectId;
  nightShift.maxTickets = Math.max(1, Math.min(50, Number(maxTickets || 5)));
  nightShift.processed = 0;
  nightShift.shipped = 0;
  nightShift.pausedForReview = 0;
  nightShift.failed = 0;
  nightShift.startedAt = Date.now();
  nightShift.lastTicketId = "";
  broadcastActiveState(loadStore());

  while (nightShift.running && nightShift.processed < nightShift.maxTickets) {
    const store = loadStore();
    const project = getActiveProject(store, projectId);
    const nextTicket = project.tickets.find((t) => t.status === "QUEUED");
    if (!nextTicket) break;
    nightShift.lastTicketId = nextTicket.id;
    nightShift.processed += 1;
    const outcome = await executeTicketPipeline(project.id, nextTicket.id);
    if (outcome.status === "SHIPPED") nightShift.shipped += 1;
    else if (outcome.status === "HUMAN_REVIEW") nightShift.pausedForReview += 1;
    else nightShift.failed += 1;
    await delay(80);
  }

  nightShift.running = false;
  broadcastActiveState(loadStore());
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (!isSafeHost(req)) {
    sendJson(res, 403, { ok: false, error: "Forbidden host header." });
    return;
  }

  if (req.method === "POST" && !isSafeOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "Cross-origin POST blocked." });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const body = fs.readFileSync(path.join(ROOT, "index.html"));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_CSP, ...SECURITY_HEADERS });
    res.end(body);
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/assets/fonts/")) {
    const fontsRoot = path.resolve(ROOT, "assets", "fonts");
    const rel = url.pathname.slice("/assets/fonts/".length);
    const full = path.resolve(fontsRoot, rel);
    if (!full.startsWith(fontsRoot + path.sep) || !full.endsWith(".ttf") || !fs.existsSync(full)) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Font not found");
      return;
    }
    res.writeHead(200, { "content-type": "font/ttf", "cache-control": "public, max-age=86400", ...SECURITY_HEADERS });
    res.end(fs.readFileSync(full));
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...SECURITY_HEADERS });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const store = loadStore();
    const active = getActiveProject(store, url.searchParams.get("projectId"));
    const git = await getGitStatus(active.repoPath);
    sendJson(res, 200, {
      activeProjectId: active.id,
      projects: summarizeProjects(store),
      repoPath: active.repoPath,
      config: active.config,
      tickets: active.tickets,
      shipped: active.shipped,
      nextTicketSeq: active.nextTicketSeq,
      nightShift: { ...nightShift },
      antigravity: getAntigravityStatus(),
      providers: LLM_PROVIDERS,
      git
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/antigravity/status") {
    sendJson(res, 200, { ok: true, ...getAntigravityStatus() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/providers/status") {
    const agy = getAntigravityStatus();
    let ollamaOnline = false;
    try {
      const oRes = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(900) });
      ollamaOnline = oRes.ok;
    } catch (_err) {
      ollamaOnline = false;
    }
    sendJson(res, 200, {
      ok: true,
      platform: process.platform,
      dataMode: process.env.KITCHEN_DATA_DIR ? "app-local" : "workspace-local",
      providers: {
        demo: { id: "demo", ready: true, status: "READY", detail: "Built-in simulator works offline with no login or API key." },
        antigravity: {
          id: "antigravity",
          ready: agy.connected,
          binFound: agy.binFound,
          status: agy.connected ? "CONNECTED" : (agy.binFound ? "NOT LINKED" : "MISSING"),
          detail: agy.connected
            ? "Connected to your signed-in local Antigravity account."
            : (agy.binFound ? "agentapi installed — launch Kitchen Dashboard from an Antigravity session to link your account." : "Install Google Antigravity to enable local agent dispatch.")
        },
        gemini: {
          id: "gemini",
          ready: Boolean(process.env.GEMINI_API_KEY),
          envKey: "GEMINI_API_KEY",
          status: process.env.GEMINI_API_KEY ? "KEY SET" : "NO KEY",
          detail: process.env.GEMINI_API_KEY ? "GEMINI_API_KEY detected in environment." : (process.platform === "win32" ? "Set GEMINI_API_KEY in PowerShell before starting Kitchen Dashboard." : "Export GEMINI_API_KEY in Terminal before starting Kitchen Dashboard.")
        },
        openai: {
          id: "openai",
          ready: Boolean(process.env.OPENAI_API_KEY),
          envKey: "OPENAI_API_KEY",
          status: process.env.OPENAI_API_KEY ? "KEY SET" : "NO KEY",
          detail: process.env.OPENAI_API_KEY ? "OPENAI_API_KEY detected in environment." : (process.platform === "win32" ? "Set OPENAI_API_KEY in PowerShell before starting Kitchen Dashboard." : "Export OPENAI_API_KEY in Terminal before starting Kitchen Dashboard.")
        },
        anthropic: {
          id: "anthropic",
          ready: Boolean(process.env.ANTHROPIC_API_KEY),
          envKey: "ANTHROPIC_API_KEY",
          status: process.env.ANTHROPIC_API_KEY ? "KEY SET" : "NO KEY",
          detail: process.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY detected in environment." : (process.platform === "win32" ? "Set ANTHROPIC_API_KEY in PowerShell before starting Kitchen Dashboard." : "Export ANTHROPIC_API_KEY in Terminal before starting Kitchen Dashboard.")
        },
        ollama: {
          id: "ollama",
          ready: ollamaOnline,
          status: ollamaOnline ? "RUNNING" : "OFFLINE",
          detail: ollamaOnline ? "Local Ollama server detected on 127.0.0.1:11434." : "Start Ollama locally if you want private offline models."
        }
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/models") {
    try {
      const provider = url.searchParams.get("provider") || "demo";
      const apiKeyEnv = url.searchParams.get("apiKeyEnv") || "";
      const catalog = await discoverModels({ provider, apiKeyEnv });
      sendJson(res, 200, catalog);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/antigravity/test") {
    try {
      const body = await readJsonBody(req);
      const result = await sendConnectionPing({ dashboardUrl: `http://127.0.0.1:${activePort}`, model: body.model || "flash_lite" });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/antigravity/followup") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === body.ticketId);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      const convId = body.conversationId || ticket.antigravityConversationId;
      if (!convId) { sendJson(res, 400, { ok: false, error: "Ticket is not linked to an Antigravity conversation yet." }); return; }
      const text = String(body.message || "").trim().slice(0, 2000);
      if (!text) { sendJson(res, 400, { ok: false, error: "Follow-up message cannot be empty." }); return; }
      const sent = await sendFollowupToAntigravity({
        conversationId: convId,
        message: `[Kitchen Dashboard · ${ticket.id}] ${text}`,
        model: project.config.llm?.model || "flash"
      });
      if (!sent.ok) { sendJson(res, 400, sent); return; }
      ticket.comments.push({ author: "User -> AGY", text, ts: Date.now() });
      project.updatedAt = Date.now();
      saveStore(store);
      broadcast("agent", createEventPayload("orchestrator", "THINKING", `Sent follow-up on ${ticket.id} to Antigravity`, { layer: "PROSE", model: sent.model, ticketId: ticket.id }));
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, ...sent });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/antigravity/callback") {
    try {
      const body = await readJsonBody(req);
      const auth = verifyCallbackToken({
        projectId: body.projectId,
        ticketId: body.ticketId,
        runToken: body.runToken,
        isPing: Boolean(body.isPing)
      });
      if (!auth.ok) {
        sendJson(res, 403, { ok: false, error: "Invalid or expired Antigravity callback token." });
        return;
      }
      const allowedStages = new Set(["orchestrator", "researcher", "builder", "reviewer"]);
      const stage = allowedStages.has(String(body.stage || "").toLowerCase()) ? String(body.stage).toLowerCase() : "orchestrator";
      const allowedStates = new Set(["IDLE", "WORKING", "THINKING", "WALKING", "DONE", "ERROR"]);
      const state = allowedStates.has(String(body.state || "").toUpperCase()) ? String(body.state).toUpperCase() : "WORKING";
      const msg = String(body.message || "Antigravity update").trim().slice(0, 400);

      if (auth.kind === "ping") {
        const lastPing = recordPingStatus({
          state: "VERIFIED",
          conversationId: auth.entry.conversationId || "",
          model: auth.entry.model || "flash_lite",
          message: msg
        });
        broadcast("agent", createEventPayload("orchestrator", "DONE", msg, { layer: "PROSE", model: auth.entry.model || "flash_lite", ticketId: "PING" }));
        broadcastActiveState(loadStore());
        sendJson(res, 200, { ok: true, kind: "ping", message: msg, lastPing });
        return;
      }

      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === body.ticketId);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }

      const stagePhase = {
        orchestrator: ["PLANNING", "PROMPT_THINKING", "PROSE"],
        researcher: ["RESEARCHING", "RESEARCH_WORKING", "CODEBASE"],
        builder: ["BUILDING", "BUILD_WORKING", "STATIC_ANALYSIS"],
        reviewer: ["VERIFYING", "REVIEW_WORKING", "VERIFICATION"]
      }[stage];

      ticket.outputs = ticket.outputs || {};
      if (body.output) ticket.outputs[stage] = String(body.output).slice(0, 2000);
      else if (msg) ticket.outputs[stage] = msg;
      if (body.conversationId && !ticket.antigravityConversationId) {
        ticket.antigravityConversationId = String(body.conversationId).slice(0, 64);
      }
      if (Array.isArray(body.testResults)) {
        ticket.testResults = body.testResults.slice(0, 20).map((r) => ({
          id: String(r?.id || "check").slice(0, 48),
          label: String(r?.label || "Check").slice(0, 80),
          ok: Boolean(r?.ok),
          output: String(r?.output || "").slice(0, 400)
        }));
        ticket.testsPassed = ticket.testResults.filter((r) => r.ok).map((r) => r.id);
      }

      if (body.done) {
        ticket.antigravityRunActive = false;
        updateActiveRun(project.id, ticket.id, { status: body.ok ? "DONE" : "ERROR", lastMessage: msg, done: true });
        if (body.ok === false || state === "ERROR") {
          ticket.status = "CHANGES_REQUESTED";
          project.lastPhase = "BUILD_WORKING";
          project.updatedAt = Date.now();
          saveStore(store);
          broadcast("agent", createEventPayload(stage, "ERROR", msg, { layer: stagePhase[2], model: auth.run.model, ticketId: ticket.id }));
          broadcastActiveState(store);
          sendJson(res, 200, { ok: true, status: ticket.status });
          return;
        }
        const usedSkillIds = Object.values(ticket.skillsUsed || {}).flat();
        if (usedSkillIds.length > 0) recordSkillUsage(Array.from(new Set(usedSkillIds)), true);
        const mustStop = project.config.humanReviewPolicy === "always"
          || (project.config.humanReviewPolicy === "flagged" && ticket.requireHumanReview);
        if (mustStop) {
          ticket.status = "HUMAN_REVIEW";
          project.lastPhase = "HUMAN_REVIEW";
          project.updatedAt = Date.now();
          saveStore(store);
          broadcast("agent", createEventPayload("reviewer", "THINKING", `${ticket.id} finished in Antigravity — awaiting human review`, { layer: "HUMAN_REVIEW", model: auth.run.model, ticketId: ticket.id }));
          broadcastActiveState(store);
          sendJson(res, 200, { ok: true, status: ticket.status });
          return;
        }
        shipTicket(store, project, ticket, "Built by Antigravity");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `${ticket.id} shipped by Antigravity`, { layer: "HUMAN_REVIEW", model: auth.run.model, ticketId: ticket.id }));
        sendJson(res, 200, { ok: true, status: "SHIPPED" });
        return;
      }

      ticket.status = stagePhase[0];
      project.lastPhase = stagePhase[1];
      project.updatedAt = Date.now();
      saveStore(store);
      updateActiveRun(project.id, ticket.id, { lastMessage: msg, conversationId: ticket.antigravityConversationId });
      broadcast("agent", createEventPayload(stage, state, msg, { layer: stagePhase[2], model: auth.run.model, ticketId: ticket.id }));
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, status: ticket.status });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/skills") {
    sendJson(res, 200, { ok: true, skills: listInstalledSkills() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/skills/connections") {
    sendJson(res, 200, { ok: true, connections: getAgentSkillConnections() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/pyramid/status") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    sendJson(res, 200, inspectPyramidStatus(project.repoPath, project.config.humanReviewPolicy));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/frameworks") {
    sendJson(res, 200, { ok: true, frameworks: FRAMEWORK_TEMPLATES });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skills/import") {
    try {
      const body = await readJsonBody(req);
      const result = await importSkillLibrary({ source: body.source, overwrite: Boolean(body.overwrite) });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/prompt/rephrase") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const result = await rephraseForAgent({
        text: body.text,
        mode: body.mode,
        context: {
          projectIdea: project.config.projectIdea,
          tests: (project.config.tests || []).filter((t) => t.enabled !== false).map((t) => t.command),
          requireHumanReview: Boolean(body.requireHumanReview)
        },
        llmConfig: project.config.llm
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const skillDetailMatch = url.pathname.match(/^\/api\/skills\/([^/]+)$/);
  if (req.method === "GET" && skillDetailMatch) {
    const detail = getSkillDetail(skillDetailMatch[1]);
    if (!detail) { sendJson(res, 404, { ok: false, error: "Skill not found" }); return; }
    sendJson(res, 200, { ok: true, skill: detail });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skills/toggle") {
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, toggleSkillEnabled(body.id, Boolean(body.enabled)));
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/skills/assign") {
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, assignSkillAgents(body.id, body.agents));
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/evaluator/status") {
    sendJson(res, 200, { ok: true, ...getEvaluatorStatus() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/evaluator/run") {
    try {
      const body = await readJsonBody(req);
      const result = await runSkillEvaluator(body.skillId, body.mode);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/security/scan") {
    try {
      const body = await readJsonBody(req);
      let scanPath = "";
      if (body.repoPath) {
        scanPath = path.resolve(String(body.repoPath).trim());
        if (!fs.existsSync(scanPath) || !fs.statSync(scanPath).isDirectory()) {
          sendJson(res, 400, { ok: false, error: `Repository folder not found: ${scanPath}` });
          return;
        }
      } else {
        const store = loadStore();
        const project = getActiveProject(store, body.projectId);
        scanPath = project.repoPath;
      }
      const report = await scanRepoSecurity(scanPath);
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/nightshift/status") {
    sendJson(res, 200, { ok: true, nightShift: { ...nightShift } });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/nightshift/start") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      if (nightShift.running) { sendJson(res, 409, { ok: false, error: "Night shift already running" }); return; }
      runNightShiftLoop(project.id, body.maxTickets || 5);
      sendJson(res, 202, { ok: true, nightShift: { ...nightShift } });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/nightshift/stop") {
    nightShift.running = false;
    broadcastActiveState(loadStore());
    sendJson(res, 200, { ok: true, nightShift: { ...nightShift } });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/projects") {
    const store = loadStore();
    sendJson(res, 200, { ok: true, activeProjectId: store.activeProjectId, projects: summarizeProjects(store) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/fs/defaults") {
    sendJson(res, 200, getDefaultFsLocations());
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/projects/create-new") {
    try {
      const body = await readJsonBody(req);
      const rawName = String(body.name || "").trim().slice(0, 60);
      if (!rawName) {
        sendJson(res, 400, { ok: false, error: "Enter a project name first." });
        return;
      }
      const rawFolder = body.folderName ? String(body.folderName).trim() : rawName;
      if (rawFolder.includes("..") || rawFolder.includes("/") || rawFolder.includes("\\")) {
        sendJson(res, 400, { ok: false, error: "Folder name cannot contain path separators or '..'." });
        return;
      }
      const safeFolder = slugifyFolderName(rawFolder);
      if (!safeFolder) {
        sendJson(res, 400, { ok: false, error: "Use letters, numbers, dashes, or dots for the project folder name." });
        return;
      }
      const incomingGit = body.git && typeof body.git === "object" ? body.git : {};
      const gitLocalOnly = Boolean(incomingGit.localOnly);
      const gitRemote = incomingGit.remote ? validateGitRef(incomingGit.remote, "remote") : "origin";
      const gitBranch = incomingGit.branch ? validateGitRef(incomingGit.branch, "branch") : "main";
      const gitRemoteUrl = (!gitLocalOnly && String(incomingGit.remoteUrl || "").trim()) ? normalizeGitRemoteUrl(incomingGit.remoteUrl) : "";
      const gitCommitPrefix = String(incomingGit.commitPrefix || "feat:").trim().slice(0, 24) || "feat:";
      const defaults = getDefaultFsLocations();
      const rawParent = body.parentDir ? expandTilde(String(body.parentDir)) : defaults.defaultParent;
      const safeParent = path.resolve(rawParent);
      if (!isSafeParentDir(safeParent)) {
        sendJson(res, 400, { ok: false, error: "Choose a parent folder inside your Home directory (e.g., Desktop or Documents)." });
        return;
      }
      if (!fs.existsSync(safeParent) || !fs.statSync(safeParent).isDirectory()) {
        sendJson(res, 400, { ok: false, error: `Parent folder not found: ${safeParent}` });
        return;
      }
      const targetDir = path.resolve(safeParent, safeFolder);
      if (!targetDir.startsWith(safeParent + path.sep)) {
        sendJson(res, 400, { ok: false, error: "Invalid target folder path." });
        return;
      }
      if (fs.existsSync(targetDir)) {
        const entries = fs.readdirSync(targetDir);
        if (entries.length > 0) {
          sendJson(res, 409, { ok: false, error: `Folder already exists and is not empty: ${targetDir}. Use Import existing instead.` });
          return;
        }
      } else {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(targetDir, "test"), { recursive: true });
      const pkg = {
        name: safeFolder,
        version: "1.0.0",
        description: String(body.projectIdea || `${rawName} starter project`).slice(0, 240),
        type: "module",
        scripts: { test: "node --test test/smoke.test.mjs" }
      };
      fs.writeFileSync(path.join(targetDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8");
      fs.writeFileSync(path.join(targetDir, ".gitignore"), "node_modules/\n.DS_Store\n.env\n", "utf8");
      fs.writeFileSync(path.join(targetDir, "README.md"), `# ${rawName}\n\n${body.projectIdea ? String(body.projectIdea).trim() : "Starter project created by Kitchen Dashboard."}\n\n## Test\n\n\`\`\`bash\nnpm test\n\`\`\`\n`, "utf8");
      fs.writeFileSync(path.join(targetDir, "test", "smoke.test.mjs"), 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n\ntest("starter smoke check", () => {\n  assert.equal(true, true);\n});\n', "utf8");
      try {
        await execFileAsync("git", ["init", "-b", "main"], { cwd: targetDir, timeout: 15000 });
      } catch (_err) {
        try { await execFileAsync("git", ["init"], { cwd: targetDir, timeout: 15000 }); } catch (_e) { }
      }
      const bootstrap = body.bootstrap !== false ? bootstrapFrameworkIntoRepo(targetDir, rawName) : { ok: true, created: [], skipped: [] };
      let gitWarning = "";
      if (!gitLocalOnly && gitRemoteUrl) {
        const cfgRes = await configureRemote({ repoPath: targetDir, remote: gitRemote, remoteUrl: gitRemoteUrl });
        if (!cfgRes.ok) gitWarning = cfgRes.error;
      }
      try {
        const gn = await execFileAsync("git", ["config", "--get", "user.name"], { cwd: targetDir, timeout: 5000 });
        const ge = await execFileAsync("git", ["config", "--get", "user.email"], { cwd: targetDir, timeout: 5000 });
        if (String(gn.stdout || "").trim() && String(ge.stdout || "").trim()) {
          await execFileAsync("git", ["add", "-A"], { cwd: targetDir, timeout: 10000 });
          await execFileAsync("git", ["commit", "-m", "chore: initial project scaffold"], { cwd: targetDir, timeout: 10000 });
        }
      } catch (_err) { }
      const detected = inspectRepoPackage(targetDir);
      const store = loadStore();
      const project = createProjectRecord({
        kitchenName: rawName,
        repoPath: targetDir,
        theme: body.theme || "eleven-madison-park",
        projectIdea: body.projectIdea || detected.idea || `New project created at ${targetDir}`,
        tests: detected.tests,
        tickets: [],
        shipped: [],
        nextTicketSeq: 1
      });
      project.config.git = {
        localOnly: gitLocalOnly,
        remote: gitRemote,
        branch: gitBranch,
        remoteUrl: gitRemoteUrl,
        commitPrefix: gitCommitPrefix
      };
      if (body.framework) project.config.framework = String(body.framework);
      if (body.humanReviewPolicy && ALLOWED_REVIEW_POLICIES.has(String(body.humanReviewPolicy))) {
        project.config.humanReviewPolicy = String(body.humanReviewPolicy);
      }
      if (body.llm && typeof body.llm === "object") project.config.llm = body.llm;
      store.projects.push(project);
      if (body.select !== false) store.activeProjectId = project.id;
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, gitRemote);
      sendJson(res, 201, { ok: true, repoPath: targetDir, project: summarizeProjects(store).find((p) => p.id === project.id), git, gitWarning, tests: project.config.tests, bootstrap });
    } catch (err) {
      const code = err && err.code ? String(err.code) : "";
      if (code === "EACCES" || code === "EPERM") {
        const hint = process.platform === "darwin"
          ? "Permission denied creating folder. Check macOS System Settings -> Privacy & Security -> Files and Folders, or choose Documents/Home."
          : "Permission denied creating folder. Choose Documents, Home, or a writable folder.";
        sendJson(res, 403, { ok: false, error: hint, detail: err.message });
        return;
      }
      if (code === "ENOSPC" || code === "EROFS") {
        sendJson(res, 400, { ok: false, error: `Disk is full or read-only (${code}). Choose another location.`, detail: err.message });
        return;
      }
      sendJson(res, 400, { ok: false, error: err.message, detail: code ? `${code}: ${err.message}` : err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/projects") {
    try {
      const body = await readJsonBody(req);
      const repoPath = body.repoPath ? path.resolve(String(body.repoPath).trim()) : ROOT;
      if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
        sendJson(res, 400, { ok: false, error: `Repository folder not found: ${repoPath}` });
        return;
      }
      const incomingGit = body.git && typeof body.git === "object" ? body.git : {};
      const gitLocalOnly = Boolean(incomingGit.localOnly);
      const gitRemote = incomingGit.remote ? validateGitRef(incomingGit.remote, "remote") : "origin";
      const gitBranch = incomingGit.branch ? validateGitRef(incomingGit.branch, "branch") : "main";
      let gitRemoteUrl = (!gitLocalOnly && String(incomingGit.remoteUrl || "").trim()) ? normalizeGitRemoteUrl(incomingGit.remoteUrl) : "";
      const gitCommitPrefix = String(incomingGit.commitPrefix || "feat:").trim().slice(0, 24) || "feat:";
      const preGit = await getGitStatus(repoPath, gitRemote);
      let gitWarning = "";
      if (!gitLocalOnly && gitRemoteUrl) {
        const cfgRes = await configureRemote({ repoPath, remote: gitRemote, remoteUrl: gitRemoteUrl });
        if (!cfgRes.ok) gitWarning = cfgRes.error;
      } else if (!gitLocalOnly && !gitRemoteUrl && preGit.ok && preGit.originUrl) {
        gitRemoteUrl = preGit.originUrl;
      }
      const detected = inspectRepoPackage(repoPath);
      const store = loadStore();
      const project = createProjectRecord({
        kitchenName: body.name || path.basename(repoPath),
        repoPath,
        theme: body.theme || "the-french-laundry",
        projectIdea: body.projectIdea || detected.idea || `Imported repo from ${repoPath}`,
        tests: Array.isArray(body.tests) && body.tests.length > 0 ? body.tests : detected.tests,
        tickets: [],
        shipped: [],
        nextTicketSeq: 1
      });
      project.config.git = {
        localOnly: gitLocalOnly,
        remote: gitRemote,
        branch: preGit.ok && !incomingGit.branch ? (preGit.branch || gitBranch) : gitBranch,
        remoteUrl: gitRemoteUrl,
        commitPrefix: gitCommitPrefix
      };
      store.projects.push(project);
      if (body.select !== false) store.activeProjectId = project.id;
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, gitRemote);
      sendJson(res, 201, { ok: true, project: summarizeProjects(store).find((p) => p.id === project.id), git, gitWarning, tests: project.config.tests });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const bootstrapMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/bootstrap$/);
  if (req.method === "POST" && bootstrapMatch) {
    const store = loadStore();
    const target = store.projects.find((p) => p.id === bootstrapMatch[1]);
    if (!target) { sendJson(res, 404, { ok: false, error: "Project not found" }); return; }
    const report = bootstrapFrameworkIntoRepo(target.repoPath, target.config.projectName);
    sendJson(res, report.ok ? 200 : 400, report);
    return;
  }

  const selectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/select$/);
  if (req.method === "POST" && selectMatch) {
    const store = loadStore();
    const target = store.projects.find((p) => p.id === selectMatch[1]);
    if (!target) { sendJson(res, 404, { ok: false, error: "Project not found" }); return; }
    store.activeProjectId = target.id;
    saveStore(store);
    broadcastActiveState(store);
    const git = await getGitStatus(target.repoPath);
    sendJson(res, 200, { ok: true, activeProjectId: target.id, config: target.config, tickets: target.tickets, shipped: target.shipped, git });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const next = { ...project.config };
      let gitSyncWarning = "";
      for (const [k, v] of Object.entries(body)) {
        if (!ALLOWED_CONFIG_KEYS.has(k)) continue;
        if (k === "humanReviewPolicy" && !ALLOWED_REVIEW_POLICIES.has(String(v))) {
          sendJson(res, 400, { ok: false, error: "Invalid humanReviewPolicy." });
          return;
        }
        if (k === "git") {
          if (!v || typeof v !== "object") {
            sendJson(res, 400, { ok: false, error: "git must be an object." });
            return;
          }
          const localOnly = Boolean(v.localOnly);
          const remote = v.remote ? validateGitRef(v.remote, "remote") : (project.config.git?.remote || "origin");
          const branch = v.branch ? validateGitRef(v.branch, "branch") : (project.config.git?.branch || "main");
          const rawUrl = String(v.remoteUrl || "").trim();
          const remoteUrl = rawUrl ? normalizeGitRemoteUrl(rawUrl) : "";
          const commitPrefix = String(v.commitPrefix || "feat:").trim().slice(0, 24) || "feat:";
          next.git = { localOnly, remote, branch, remoteUrl, commitPrefix };
          if (!localOnly && remoteUrl) {
            const cfgRes = await configureRemote({ repoPath: project.repoPath, remote, remoteUrl });
            if (!cfgRes.ok) gitSyncWarning = cfgRes.error;
          }
          continue;
        }
        if (k === "tests") {
          if (!Array.isArray(v)) {
            sendJson(res, 400, { ok: false, error: "tests must be an array." });
            return;
          }
          next.tests = v.slice(0, 40).map((t) => ({
            id: String(t?.id || "test").slice(0, 48),
            label: String(t?.label || "Test").slice(0, 80),
            command: String(t?.command || "").slice(0, 200),
            enabled: t?.enabled !== false
          }));
          continue;
        }
        next[k] = v;
      }
      project.config = next;
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, project.config.git?.remote || "origin");
      sendJson(res, 200, { ok: true, config: project.config, git, gitSyncWarning });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tickets") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const title = String(body.title || "Untitled Task").trim().slice(0, 140);
      if (!title) {
        sendJson(res, 400, { ok: false, error: "Ticket title cannot be empty." });
        return;
      }
      const rawPriority = String(body.priority || "NORMAL").toUpperCase();
      const priority = ALLOWED_PRIORITIES.has(rawPriority) ? rawPriority : "NORMAL";
      const rawThinking = String(body.thinkingLevel || "").trim().toLowerCase();
      const thinkingLevel = ALLOWED_THINKING.has(rawThinking) ? rawThinking : "";
      const id = `TKT-${String(project.nextTicketSeq).padStart(3, "0")}`;
      project.nextTicketSeq += 1;
      const ticket = {
        id,
        title,
        description: String(body.description || "").trim().slice(0, 4000),
        priority,
        thinkingLevel,
        requireHumanReview: Boolean(body.requireHumanReview),
        status: "QUEUED",
        tests: Array.isArray(body.tests) && body.tests.length > 0 ? body.tests : project.config.tests.filter((t) => t.enabled).map((t) => t.id),
        comments: body.comment ? [{ author: "User", text: String(body.comment).trim().slice(0, 2000), ts: Date.now() }] : [],
        outputs: {}
      };
      project.tickets.unshift(ticket);
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 201, { ok: true, projectId: project.id, ticket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const deleteTicketMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)$/);
  if (req.method === "DELETE" && deleteTicketMatch) {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    const targetId = decodeURIComponent(deleteTicketMatch[1]);
    const idx = project.tickets.findIndex((t) => t.id === targetId);
    if (idx < 0) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    const runKey = `${project.id}:${targetId}`;
    if (runningTickets.has(runKey) || hasActiveRun(project.id, targetId)) {
      sendJson(res, 409, { ok: false, error: "Cannot delete a ticket while agents are actively running it. Wait for it to finish or pause first." });
      return;
    }
    const [removed] = project.tickets.splice(idx, 1);
    project.updatedAt = Date.now();
    saveStore(store);
    broadcastActiveState(store);
    sendJson(res, 200, { ok: true, deletedId: removed.id, remaining: project.tickets.length });
    return;
  }

  const commentMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/comments$/);
  if (req.method === "POST" && commentMatch) {
    try {
      const body = await readJsonBody(req);
      const text = String(body.text || "").trim().slice(0, 2000);
      if (!text) { sendJson(res, 400, { ok: false, error: "Comment text cannot be empty." }); return; }
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === commentMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      ticket.comments.push({ author: String(body.author || "User").slice(0, 60), text, ts: Date.now() });
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, ticket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const executeMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/execute$/);
  if (req.method === "POST" && executeMatch) {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    const ticket = project.tickets.find((t) => t.id === executeMatch[1]);
    if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    const runKey = `${project.id}:${ticket.id}`;
    if (runningTickets.has(runKey) || hasActiveRun(project.id, ticket.id)) { sendJson(res, 409, { ok: false, error: "Ticket is already running." }); return; }
    if (project.config.llm?.provider === "antigravity" && !getAntigravityStatus().connected) {
      sendJson(res, 400, {
        ok: false,
        disconnected: true,
        error: "Google Antigravity is offline. Launch Kitchen Dashboard from an Antigravity session (AGY: ON) or switch provider to Practice Mode in Tools -> Setup."
      });
      return;
    }
    executeTicketPipeline(project.id, ticket.id);
    sendJson(res, 202, { ok: true, projectId: project.id, ticketId: ticket.id });
    return;
  }

  const reviewMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/review$/);
  if (req.method === "POST" && reviewMatch) {
    try {
      const body = await readJsonBody(req);
      if (body.decision !== "approve" && body.decision !== "reject") {
        sendJson(res, 400, { ok: false, error: "decision must be 'approve' or 'reject'." });
        return;
      }
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const ticket = project.tickets.find((t) => t.id === reviewMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (body.comment) {
        ticket.comments.push({ author: "Human Reviewer", text: String(body.comment).trim().slice(0, 2000), ts: Date.now() });
      }
      if (body.decision === "approve") {
        const feature = shipTicket(store, project, ticket, "Approved (ready to push)");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Approved ${ticket.id} — shipped to Seating area`, { layer: "HUMAN_REVIEW", model: project.config.llm.model, ticketId: ticket.id }));
        sendJson(res, 200, { ok: true, ticket, feature });
      } else {
        ticket.status = "CHANGES_REQUESTED";
        project.lastPhase = "BUILD_WORKING";
        project.updatedAt = Date.now();
        saveStore(store);
        let agyForwarded = false;
        if (ticket.antigravityConversationId && body.sendToAntigravity !== false && getAntigravityStatus().connected) {
          const fw = await sendFollowupToAntigravity({
            conversationId: ticket.antigravityConversationId,
            message: `[Human Review · Changes Requested on ${ticket.id}] ${String(body.comment || "Please check the review notes and re-verify.").trim().slice(0, 1800)}`,
            model: project.config.llm?.model || "flash"
          });
          agyForwarded = fw.ok;
        }
        broadcast("agent", createEventPayload("builder", "WORKING", `Changes requested on ${ticket.id}${agyForwarded ? " (sent to Antigravity)" : ""}: ${body.comment || "See review notes"}`, { layer: "STATIC_ANALYSIS", model: project.config.llm.model, ticketId: ticket.id }));
        broadcastActiveState(store);
        sendJson(res, 200, { ok: true, ticket, agyForwarded });
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/init") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const result = await initGitRepo(project.repoPath);
      const git = await getGitStatus(project.repoPath, project.config.git?.remote || "origin");
      sendJson(res, result.ok ? 200 : 400, { ...result, git });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/create-github-repo") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const result = await createGitHubRepo({
        repoPath: project.repoPath,
        repoName: body.repoName || slugifyFolderName(project.config.kitchenName || path.basename(project.repoPath)) || "my-project",
        visibility: body.visibility === "public" ? "public" : "private",
        remote: body.remote || project.config.git?.remote || "origin",
        branch: body.branch || project.config.git?.branch || "main"
      });
      if (result.ok && result.remoteUrl) {
        project.config.git = {
          localOnly: false,
          remote: result.remote,
          branch: result.branch,
          remoteUrl: result.remoteUrl,
          commitPrefix: project.config.git?.commitPrefix || "feat:"
        };
        project.updatedAt = Date.now();
        saveStore(store);
        broadcastActiveState(store);
      }
      const git = await getGitStatus(project.repoPath, project.config.git?.remote || "origin");
      sendJson(res, result.ok ? 200 : 400, { ...result, git, gitConfig: project.config.git });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/env") {
    sendJson(res, 200, await getGitHubEnv());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/status") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    sendJson(res, 200, await getGitStatus(project.repoPath, project.config.git?.remote || "origin"));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/remote") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const localOnly = Boolean(body.localOnly);
      const remote = body.remote ? validateGitRef(body.remote, "remote") : (project.config.git?.remote || "origin");
      const branch = body.branch ? validateGitRef(body.branch, "branch") : (project.config.git?.branch || "main");
      const rawUrl = String(body.remoteUrl || "").trim();
      const remoteUrl = rawUrl ? normalizeGitRemoteUrl(rawUrl) : "";
      const commitPrefix = String(body.commitPrefix || project.config.git?.commitPrefix || "feat:").trim().slice(0, 24) || "feat:";
      let gitWarning = "";
      if (!localOnly && remoteUrl) {
        const cfgRes = await configureRemote({ repoPath: project.repoPath, remote, remoteUrl });
        if (!cfgRes.ok) gitWarning = cfgRes.error;
      }
      project.config.git = { localOnly, remote, branch, remoteUrl, commitPrefix };
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, remote);
      sendJson(res, 200, { ok: true, gitConfig: project.config.git, git, gitWarning });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/test") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const result = await testRemoteConnection({
        repoPath: project.repoPath,
        remote: body.remote || project.config.git?.remote || "origin",
        remoteUrl: body.remoteUrl !== undefined ? body.remoteUrl : (project.config.git?.remoteUrl || "")
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tests/run") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const tests = Array.isArray(project.config.tests) ? project.config.tests : DEFAULT_TESTS;
      const selected = body.testId ? tests.filter((t) => t.id === body.testId) : tests.filter((t) => t.enabled !== false);
      const results = [];
      for (const test of selected) {
        const check = isAllowedTestCommand(test.command);
        if (!check.ok) {
          results.push({ id: test.id, label: test.label, command: test.command, ok: false, output: check.error });
          continue;
        }
        try {
          const { stdout, stderr } = await execTestParts(check.parts, project.repoPath || ROOT);
          results.push({ id: test.id, label: test.label, command: test.command, ok: true, output: String(stdout || stderr || "Passed").trim().slice(-600) });
        } catch (err) {
          results.push({ id: test.id, label: test.label, command: test.command, ok: false, output: String(err.stderr || err.stdout || err.message).trim().slice(-600) });
        }
      }
      sendJson(res, 200, { ok: true, repoPath: project.repoPath, results });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/push") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const localOnly = body.localOnly !== undefined ? Boolean(body.localOnly) : Boolean(project.config.git?.localOnly);
      if (localOnly) {
        sendJson(res, 400, {
          ok: false,
          localOnly: true,
          error: "This project is set to Local only. Turn off 'Keep local only' in Setup -> GitHub & Git remote to push."
        });
        return;
      }
      const sec = await scanRepoSecurity(project.repoPath);
      if (!sec.ok) {
        sendJson(res, 400, {
          ok: false,
          blockedBySecurity: true,
          error: `Push blocked by security scan (${sec.blockingCount} critical/high finding(s)).`,
          security: sec
        });
        return;
      }
      const result = await pushToRemote({
        repoPath: project.repoPath,
        remote: body.remote || project.config.git.remote,
        branch: body.branch || project.config.git.branch,
        remoteUrl: body.remoteUrl !== undefined ? body.remoteUrl : project.config.git.remoteUrl,
        message: body.message || `${project.config.git.commitPrefix || "feat:"} update workspace`,
        localOnly: false
      });
      if (result.ok && result.pushed) {
        project.shipped.forEach((f) => { f.gitStatus = `Pushed (${result.remote}/${result.branch})`; });
        saveStore(store);
        broadcastActiveState(store);
      }
      sendJson(res, result.ok ? 200 : 400, { ...result, security: sec });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/emit") {
    try {
      const body = await readJsonBody(req);
      const payload = createEventPayload(body.agentId, body.state, body.message, body);
      broadcast("agent", payload);
      sendJson(res, 200, { ok: true, clients: clients.size, payload });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  res.writeHead(404, SECURITY_HEADERS);
  res.end("Not found");
});

server.on("clientError", (_err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

function shutdown() {
  nightShift.running = false;
  for (const res of clients) {
    try { res.end(); } catch (_err) { }
  }
  clients.clear();
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

server.listen(PORT, "127.0.0.1", () => {
  const addr = server.address();
  activePort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`Kitchen Dashboard listening at http://127.0.0.1:${activePort}/`);
});

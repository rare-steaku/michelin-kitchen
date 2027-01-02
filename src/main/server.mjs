import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AGENT_IDS, AGENT_STATES, clampInt, clearTicketApprovalFields, createDefaultConfig, createEventPayload, DEFAULT_TESTS, deriveAutonomyModeFromPolicy, derivePolicyFromAutonomyMode, LLM_PROVIDERS, normalizeThinkingLevel, slugifyIdentifier } from "../shared/protocol.mjs";
import { detectLocalAgentClis, resolveAutoConnection } from "./agent-auto-connect.mjs";
import { buildDesignMdContent, compactDesignSpec, DESIGN_PRESETS, ensureDesignSpecFile, isFoundationTicket, isUiRelatedTicket, readDesignSpec, saveDesignSpec, scanRepoAntiSlop } from "./anti-slop.mjs";
import { acknowledgeActiveRunApproval, archiveSupersededConversations, dispatchTicketToAntigravity, getAntigravityStatus, hasActiveRun, recordPingStatus, rotateTicketConversation, sendConnectionPing, sendFollowupToAntigravity, stopActiveRun, stopAllActiveRuns, updateActiveRun, updateActiveRunBudgets, verifyCallbackToken } from "./antigravity-bridge.mjs";
import { canExecuteAutonomousPush, isProtectedBranchName, resolveAutopilotBranch, runAutonomousShipPipeline, runSelfHealingTicketLoop, validateAutopilotPolicy } from "./autonomous-ship.mjs";
import { AutopilotDaemon } from "./autopilot-daemon.mjs";
import { appendAutopilotRunEntry, buildMorningShiftDigest, compute24hSpendUsd, loadAutopilotRuntimeState, runAutopilotPreflight, saveAutopilotRuntimeState } from "./autopilot-ledger.mjs";
import { generateBranchProtectionGuide, generateLaunchdPlist, generateSystemdUnit } from "./autopilot-service.mjs";
import { buildCompactHandoffBrief, buildExpressFixPrompt, evaluateWorkingTreeRisk, scanExternalBrainSessions } from "./companion-radar.mjs";
import { checkBudgetStatus, estimateTicketCost, recommendModelForTicket, summarizeProjectEconomics } from "./cost-router.mjs";
import { getEvaluatorStatus, runSkillEvaluator } from "./evaluator-bridge.mjs";
import { bootstrapFrameworkIntoRepo, inspectPyramidStatus } from "./framework-bootstrap.mjs";
import { configureRemote, createGitHubRepo, getGitHubEnv, getGitStatus, initGitRepo, normalizeGitRemoteUrl, pushToRemote, testRemoteConnection, validateGitRef } from "./git-adapter.mjs";
import { createPullRequestForTicket, createRunCheckpoint, createTicketWorktree, getFileDiff, getRepoDiffSummary, listCheckpoints, listGitHubIssues, listTicketWorktrees, mergeTicketWorktree, removeTicketWorktree, rollbackToCheckpoint } from "./git-ops.mjs";
import { runAgentPrompt } from "./llm-adapter.mjs";
import { disableMobileCompanion, enableMobileCompanion, getMobileStatus, startRemoteTunnel, stopRemoteTunnel } from "./mobile-server.mjs";
import { discoverModels } from "./model-catalog.mjs";
import { buildOvernightPrompt, getOvernightConfig, scaffoldOvernightHarness } from "./overnight-harness.mjs";
import { buildWallboardSnapshot, createWallboardToken, deleteCustomPlaybook, instantiatePlaybook, listPlaybooks, listWallboardTokens, normalizeNotificationConfig, revokeWallboardToken, saveCustomPlaybook, sendDesktopNotification, validateWallboardToken } from "./playbooks-notifier.mjs";
import { formatAuditSummaryForPrompt, getLatestAudit, runProductSelfAudit } from "./product-auditor.mjs";
import { appendLearnedRule, assessModificationRisk, ensureProductionRulesFile, readProductionRules, resetProductionRules, resolveRulesPath, saveProductionRules } from "./production-rules.mjs";
import { rephraseForAgent } from "./prompt-rephraser.mjs";
import { isOllamaOnline, safeReadJson } from "./runtime-utils.mjs";
import { scanRepoSecurity } from "./security-scanner.mjs";
import { FRAMEWORK_TEMPLATES, importSkillLibrary } from "./skill-importer.mjs";
import { assignSkillAgents, collectCombinedSkillContext, getAgentSkillConnections, getRelevantSkillContext, getSkillDetail, listInstalledSkills, recordSkillUsage, toggleSkillEnabled } from "./skill-manager.mjs";
import { buildProjectSnapshotExport, createProjectRecord, discoverPackageVerificationTests, getActiveProject, getProjectAuditHistory, humanizeFolderName, inferProjectName, isDefaultProjectName, loadStore, reconcileStartupStore, recordAuditSnapshot, saveStore, syncProjectPackageTests } from "./store.mjs";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT !== undefined ? process.env.PORT : 4173);
const lastExpressGates = new Map();
let activePort = PORT;
const ROOT = process.cwd();
const ALLOWED_REVIEW_POLICIES = new Set(["flagged", "always", "never"]);
const ALLOWED_AUTONOMY_MODES = new Set(["supervised", "balanced", "autonomous"]);
const ALLOWED_PRIORITIES = new Set(["LOW", "NORMAL", "HIGH", "URGENT", "CRITICAL"]);
const ALLOWED_AGENT_IDS = new Set(AGENT_IDS);
const ALLOWED_AGENT_STATES = new Set(AGENT_STATES);
const STAGE_PHASE_MAP = Object.freeze({
  orchestrator: ["PLANNING", "PROMPT_THINKING", "PROSE"],
  researcher: ["RESEARCHING", "RESEARCH_WORKING", "CODEBASE"],
  builder: ["BUILDING", "BUILD_WORKING", "STATIC_ANALYSIS"],
  reviewer: ["VERIFYING", "REVIEW_WORKING", "VERIFICATION"]
});

const SECURITY_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin"
});

const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

class KitchenRuntime {
  #clients = new Set();
  #runningTickets = new Set();
  #initializingProjects = new Set();
  #consecutiveAutoErrors = new Map();
  #autoRunSessionCount = new Map();
  #autoRunHaltedProjects = new Set();
  #nightShift = {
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

  get clientCount() { return this.#clients.size; }
  get nightShift() { return this.#nightShift; }

  addClient(res) { this.#clients.add(res); }
  removeClient(res) { this.#clients.delete(res); }

  broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.#clients) {
      res.write(frame);
    }
  }

  closeAllClients() {
    for (const res of this.#clients) {
      try { res.end(); } catch (_err) { }
    }
    this.#clients.clear();
  }

  ticketKey(projectId, ticketId) { return `${projectId}:${ticketId}`; }
  isTicketRunning(projectId, ticketId) { return this.#runningTickets.has(this.ticketKey(projectId, ticketId)); }
  beginTicketRun(projectId, ticketId) {
    const key = this.ticketKey(projectId, ticketId);
    if (this.#runningTickets.has(key)) return false;
    this.#runningTickets.add(key);
    this.#autoRunHaltedProjects.delete(projectId);
    return true;
  }
  endTicketRun(projectId, ticketId) { this.#runningTickets.delete(this.ticketKey(projectId, ticketId)); }
  clearRunningTickets() { this.#runningTickets.clear(); }

  hasActiveProjectRun(projectId) {
    for (const key of this.#runningTickets) {
      if (key.startsWith(`${projectId}:`)) return true;
    }
    return getAntigravityStatus().activeRuns.some((r) => r.projectId === projectId && r.status === "RUNNING");
  }

  isInitializing(projectId) { return this.#initializingProjects.has(projectId); }
  setInitializing(projectId, active) {
    if (active) this.#initializingProjects.add(projectId);
    else this.#initializingProjects.delete(projectId);
  }

  incrementAutoErrors(projectId) {
    const next = (this.#consecutiveAutoErrors.get(projectId) || 0) + 1;
    this.#consecutiveAutoErrors.set(projectId, next);
    return next;
  }
  resetAutoErrors(projectId) { this.#consecutiveAutoErrors.set(projectId, 0); }
  getAutoErrors(projectId) { return this.#consecutiveAutoErrors.get(projectId) || 0; }

  haltProjectAutoRun(projectId) {
    if (projectId) {
      this.#autoRunHaltedProjects.add(projectId);
      this.#autoRunSessionCount.set(projectId, 0);
    } else {
      this.#autoRunSessionCount.clear();
    }
  }
  resetAutoRunSession(projectId) {
    this.#autoRunSessionCount.set(projectId, 0);
    this.#autoRunHaltedProjects.delete(projectId);
  }
  isAutoRunBlocked(projectId) {
    return !projectId || this.#nightShift.running || this.#initializingProjects.has(projectId) || this.#autoRunHaltedProjects.has(projectId);
  }
  consumeAutoRunSlot(projectId, maxRuns) {
    const count = this.#autoRunSessionCount.get(projectId) || 0;
    if (count >= maxRuns) return false;
    this.#autoRunSessionCount.set(projectId, count + 1);
    return true;
  }
  clearAutoRunSlotCount(projectId) { this.#autoRunSessionCount.set(projectId, 0); }

  getNightShiftSnapshot() { return { ...this.#nightShift }; }
  stopNightShift() { this.#nightShift.running = false; }
}

const runtime = new KitchenRuntime();

function broadcast(eventName, payload) {
  runtime.broadcast(eventName, payload);
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

async function runJsonRoute(req, res, handler) {
  try {
    const body = await readJsonBody(req);
    await handler(body);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}

function parseGitConfigInput(rawGit, defaults = {}) {
  const input = rawGit && typeof rawGit === "object" ? rawGit : {};
  const localOnly = Boolean(input.localOnly);
  const remote = input.remote ? validateGitRef(input.remote, "remote") : (defaults.remote || "origin");
  const branch = input.branch ? validateGitRef(input.branch, "branch") : (defaults.branch || "main");
  const rawUrl = String(input.remoteUrl || "").trim();
  const remoteUrl = (!localOnly || defaults.preserveUrlWhenLocal) && rawUrl ? normalizeGitRemoteUrl(rawUrl) : "";
  const commitPrefix = String(input.commitPrefix || defaults.commitPrefix || "feat:").trim().slice(0, 24) || "feat:";
  return { localOnly, remote, branch, remoteUrl, commitPrefix };
}

function allocateNextTicketId(project) {
  const existingIds = new Set((project.tickets || []).map((t) => t.id));
  let seq = Math.max(1, Number(project.nextTicketSeq || (project.tickets ? project.tickets.length + 1 : 1)));
  let id = `TKT-${String(seq).padStart(3, "0")}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `TKT-${String(seq).padStart(3, "0")}`;
  }
  project.nextTicketSeq = seq + 1;
  return id;
}

function applyTicketRotationOutcome(ticket, rotRes, prevConv, fallbackModifiedFiles, isAuto) {
  ticket.chatRotations = Number(ticket.chatRotations || 0) + 1;
  ticket.handoffHistory = Array.isArray(ticket.handoffHistory) ? ticket.handoffHistory : [];
  ticket.handoffHistory.push({
    ts: Date.now(),
    fromConv: prevConv || "",
    toConv: rotRes.conversationId || "",
    summary: rotRes.summary,
    modifiedFiles: Array.isArray(rotRes.modifiedFiles) ? rotRes.modifiedFiles : (Array.isArray(fallbackModifiedFiles) ? fallbackModifiedFiles : [])
  });
  if (rotRes.conversationId && !rotRes.rotatedOffline) {
    ticket.antigravityConversationId = rotRes.conversationId;
    ticket.antigravityRunActive = true;
    ticket.status = "WAITING_ANTIGRAVITY";
    clearTicketApprovalFields(ticket);
  } else {
    ticket.antigravityRunActive = false;
  }
  ticket.estimatedTokens = 0;
  ticket.turnCount = 0;
  const archivedNote = rotRes.archivedPrevious ? " (previous chat archived)" : "";
  ticket.liveActivity = isAuto
    ? `Rotated to fresh chat #${ticket.chatRotations} to save tokens${archivedNote}`
    : `Rotated to fresh chat #${ticket.chatRotations} with summarized context${archivedNote}`;
  ticket.comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  ticket.comments.push({
    author: "Context Handoff",
    text: `${isAuto ? "Auto-rotated" : "Rotated"} to fresh chat #${ticket.chatRotations}:\n${String(rotRes.summary || "").slice(0, 600)}`,
    ts: Date.now()
  });
}

const MAX_BODY_BYTES = 1048576;
const ALLOWED_CONFIG_KEYS = new Set(["kitchenName", "projectName", "projectIdea", "theme", "humanReviewPolicy", "autonomyMode", "maxAutoTickets", "autoRunQueue", "endToEndBuild", "autoRotateContext", "maxContextTokens", "maxContextTurns", "autoMatchSkills", "maxTicketBudgetUsd", "maxSessionBudgetUsd", "autoCheckpoint", "autoRightSizeModel", "notifications", "ambientSound", "autopilot", "framework", "llm", "git", "tests", "customTestCommand"]);
const ALLOWED_AMBIENT_SOUNDS = new Set(["off", "chimes", "greenhouse", "hearth", "rain"]);

function maybeNotify(project, eventType, title, message) {
  if (process.env.NODE_ENV === "test" || process.env.KITCHEN_DISABLE_NOTIFICATIONS === "1") return;
  const cfg = normalizeNotificationConfig(project?.config?.notifications);
  Promise.resolve(sendDesktopNotification({ eventType, title, message, config: cfg })).catch(() => {});
}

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
  return slugifyIdentifier(raw, { stripSuffixRe: /kitchen$/i, maxLength: 48, allowDot: true });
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
  return store.projects.map((p) => {
    const auditHistory = getProjectAuditHistory(p);
    const latestAudit = p.lastAudit || auditHistory[auditHistory.length - 1] || null;
    return {
      id: p.id,
      name: p.config.projectName,
      kitchenName: p.config.kitchenName,
      repoPath: p.repoPath,
      theme: p.config.theme,
      model: p.config.llm.model,
      provider: p.config.llm.provider,
      lastPhase: p.lastPhase || "STANDBY",
      queuedCount: p.tickets.filter((t) => t.status === "QUEUED" || t.status === "CHANGES_REQUESTED").length,
      reviewCount: p.tickets.filter((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED").length,
      shippedCount: p.shipped.length,
      ticketCount: p.tickets.length,
      lastAudit: latestAudit,
      auditHistory,
      rulesExists: fs.existsSync(resolveRulesPath(p.repoPath)),
      updatedAt: p.updatedAt || Date.now()
    };
  });
}

function isSafeRelFile(repoPath, rawRel, allowedExts) {
  const s = String(rawRel || "").trim().replace(/\\/g, "/");
  if (!s || s.startsWith("/") || s.startsWith("-") || s.includes("..") || s.includes("\0")) return { ok: false, error: "Invalid relative file path." };
  if (!allowedExts.some((ext) => s.endsWith(ext))) return { ok: false, error: `Only ${allowedExts.join(", ")} files are allowed.` };
  const root = path.resolve(repoPath || ROOT);
  const full = path.resolve(root, s);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return { ok: false, error: `File not found in project: ${s}` };
  }
  return { ok: true, rel: s, full };
}

function collectTestFiles(repoPath, dirRel = "test", depth = 0) {
  if (depth > 3) return [];
  const base = path.resolve(repoPath || ROOT, dirRel);
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return [];
  const out = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const rel = `${dirRel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...collectTestFiles(repoPath, rel, depth + 1));
    else if (/\.(?:test|spec)\.(?:mjs|js)$/i.test(entry.name)) out.push(rel);
  }
  return out;
}

function discoverProjectRunnables(repoPath) {
  const root = path.resolve(repoPath || ROOT);
  const scripts = [];
  const pkg = safeReadJson(path.join(root, "package.json"), null);
  if (pkg && typeof pkg === "object") {
    for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
      if (/^[A-Za-z0-9:_-]+$/.test(name)) scripts.push({ name, command: String(cmd || "").slice(0, 140) });
    }
  }
  const testFiles = collectTestFiles(root, "test", 0).slice(0, 60);
  const entryFiles = [];
  for (const rel of ["index.mjs", "index.js", "app.mjs", "app.js", "main.mjs", "main.js"]) {
    if (fs.existsSync(path.join(root, rel))) entryFiles.push(rel);
  }
  const srcDir = path.join(root, "src");
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name) && !entry.name.startsWith(".")) {
        entryFiles.push(`src/${entry.name}`);
      }
    }
  }
  return { ok: true, repoPath: root, scripts, testFiles, entryFiles: entryFiles.slice(0, 30) };
}

function createStrictTestFile({ repoPath, label, fileName, strict, criteria, overwrite }) {
  const root = path.resolve(repoPath || ROOT);
  const testDir = path.join(root, "test");
  fs.mkdirSync(testDir, { recursive: true });
  const slug = slugifyFolderName(label) || "custom-check";
  let cleanedName = String(fileName || `${slug}.test.mjs`).trim().replace(/\\/g, "/");
  if (cleanedName.startsWith("test/")) cleanedName = cleanedName.slice(5);
  if (!cleanedName || cleanedName.startsWith("-") || cleanedName.includes("..") || cleanedName.includes("/")) {
    throw new Error("Test file name must be a simple filename inside test/ (no '/' or '..').");
  }
  if (!/\.test\.(?:mjs|js)$/i.test(cleanedName)) {
    cleanedName = `${cleanedName.replace(/\.(?:mjs|js)$/i, "")}.test.mjs`;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,64}\.test\.(?:mjs|js)$/i.test(cleanedName)) {
    throw new Error("Use letters, numbers, dashes, or dots for the test file name.");
  }
  const fullPath = path.resolve(testDir, cleanedName);
  if (!fullPath.startsWith(testDir + path.sep)) throw new Error("Invalid test file path.");
  const relPath = `test/${cleanedName}`;
  const rules = Array.isArray(criteria) ? criteria.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 12) : [];
  if (!fs.existsSync(fullPath) || overwrite) {
    const lines = [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      ""
    ];
    if (rules.length > 0) {
      rules.forEach((rule) => {
        const safeRule = JSON.stringify(rule);
        if (strict) {
          lines.push(`test(${safeRule}, () => {`);
          lines.push(`  assert.fail("Strict criterion not implemented yet: " + ${safeRule});`);
          lines.push("});");
          lines.push("");
        } else {
          lines.push(`test(${safeRule}, () => {`);
          lines.push(`  assert.ok(true, ${safeRule});`);
          lines.push("});");
          lines.push("");
        }
      });
    } else {
      lines.push(`test(${JSON.stringify(label || slug)}, () => {`);
      if (strict) lines.push(`  assert.fail("Replace with strict assertions for: " + ${JSON.stringify(label || slug)});`);
      else lines.push("  assert.equal(true, true);");
      lines.push("});");
      lines.push("");
    }
    fs.writeFileSync(fullPath, lines.join("\n"), "utf8");
  }
  return { relPath, fullPath, rules };
}

function createEmptyConfig() {
  return { ...createDefaultConfig(), kitchenName: "", projectName: "Kitchen Dashboard" };
}

function createEmptyGitStatus() {
  return { ok: false, branch: "", hasRemote: false, dirty: false, remoteUrl: "", originUrl: "", empty: true };
}

function requireProject(res, store, projectId) {
  const project = getActiveProject(store, projectId);
  if (!project) {
    sendJson(res, 400, { ok: false, emptyWorkspace: true, error: "No kitchen project loaded yet. Create or import a project first." });
    return null;
  }
  return project;
}

function buildTicketApprovalSummary(ticket) {
  if (!ticket) return "";
  if (ticket.status === "APPROVAL_NEEDED") {
    const detail = String(ticket.approvalDetail || ticket.liveActivity || "").replace(/^Waiting for approval(?: in Antigravity)?:/i, "").trim();
    if (detail) return detail.slice(0, 180);
    return "Agent paused for permission to continue this step.";
  }
  if (ticket.status === "HUMAN_REVIEW") {
    const parts = [];
    if (Array.isArray(ticket.riskReasons) && ticket.riskReasons.length > 0) {
      parts.push(`Careful consideration (${ticket.riskReasons.join(", ")})`);
    }
    const tests = Array.isArray(ticket.testResults) ? ticket.testResults : [];
    if (tests.length > 0) {
      const passed = tests.filter((r) => r.ok).length;
      parts.push(`Tests ${passed}/${tests.length} passed`);
    }
    const rawOut = String(ticket.outputs?.builder || ticket.outputs?.reviewer || ticket.description || "").replace(/\s+/g, " ").trim();
    if (rawOut) {
      parts.push(rawOut.length > 110 ? `${rawOut.slice(0, 107)}...` : rawOut);
    }
    if (parts.length === 0) return "Verification passed — ready to approve and ship.";
    return `${parts.join(" · ")} — ready to ship.`;
  }
  return "";
}

function enrichTicketsForClient(tickets) {
  return (Array.isArray(tickets) ? tickets : []).map((t) => {
    if (t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED") {
      return { ...t, approvalSummary: t.approvalSummary || buildTicketApprovalSummary(t) };
    }
    return t;
  });
}

function buildProjectStatePayload(store, active, extra = {}) {
  if (!active) {
    return {
      activeProjectId: "",
      projects: [],
      repoPath: "",
      config: createEmptyConfig(),
      tickets: [],
      shipped: [],
      lastAudit: null,
      auditHistory: [],
      economics: null,
      rulesExists: false,
      nextTicketSeq: 1,
      initializing: false,
      nightShift: runtime.getNightShiftSnapshot(),
      autopilot: autopilotDaemon.getStatus(),
      antigravity: getAntigravityStatus(),
      mobile: getMobileStatus(),
      ...extra
    };
  }
  const auditHistory = getProjectAuditHistory(active);
  const lastAudit = active.lastAudit || auditHistory[auditHistory.length - 1] || null;
  return {
    activeProjectId: active.id,
    projects: summarizeProjects(store),
    repoPath: active.repoPath,
    config: active.config,
    tickets: enrichTicketsForClient(active.tickets),
    shipped: active.shipped,
    lastAudit,
    auditHistory,
    economics: summarizeProjectEconomics(active),
    rulesExists: fs.existsSync(resolveRulesPath(active.repoPath)),
    nextTicketSeq: active.nextTicketSeq,
    initializing: runtime.isInitializing(active.id),
    nightShift: runtime.getNightShiftSnapshot(),
    autopilot: autopilotDaemon.getStatus(),
    antigravity: getAntigravityStatus(),
    mobile: getMobileStatus(),
    ...extra
  };
}

function broadcastActiveState(store) {
  broadcast("state", buildProjectStatePayload(store, getActiveProject(store)));
}

function inspectRepoPackage(repoPath) {
  const detected = discoverPackageVerificationTests(repoPath);
  const pkg = safeReadJson(path.join(repoPath, "package.json"), null);
  const idea = pkg && typeof pkg.description === "string" ? pkg.description : "";
  return {
    tests: detected.length > 0 ? detected : DEFAULT_TESTS.map((t) => ({ ...t })),
    idea
  };
}

async function runAutoAuditFeedback(projectId, ticketId = "") {
  const preStore = loadStore();
  const preProject = getActiveProject(preStore, projectId);
  if (!preProject || !preProject.repoPath || !fs.existsSync(preProject.repoPath)) return null;
  const report = await runProductSelfAudit(preProject.repoPath, { humanReviewPolicy: preProject.config?.humanReviewPolicy });
  if (!report || !report.ok) return null;
  const nextStore = loadStore();
  const nextProject = getActiveProject(nextStore, projectId);
  if (!nextProject) return report;
  recordAuditSnapshot(nextProject, report);
  if (ticketId) {
    const targetTicket = nextProject.tickets.find((t) => t.id === ticketId);
    if (targetTicket) {
      targetTicket.auditScore = report.score;
      targetTicket.auditGrade = report.grade;
      if (report.highCount > 0) {
        const topIssues = (report.findings || [])
          .filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH")
          .slice(0, 3)
          .map((f) => `- [${f.dimension}] ${f.title}`)
          .join("\n");
        targetTicket.comments = Array.isArray(targetTicket.comments) ? targetTicket.comments : [];
        targetTicket.comments.push({
          author: "Self-Audit Feedback",
          text: `Post-run Self-Audit scored ${report.score}/100 (Grade ${report.grade}) with ${report.highCount} high-priority finding(s) auto-fed into the next ticket:\n${topIssues}`,
          ts: Date.now()
        });
      }
    }
  }
  nextProject.updatedAt = Date.now();
  saveStore(nextStore);
  broadcast("agent", createEventPayload("reviewer", report.highCount > 0 ? "THINKING" : "DONE", report.summary, { layer: "VERIFICATION", ticketId }));
  broadcastActiveState(nextStore);
  return report;
}

function shipTicket(store, project, ticket, gitStatusLabel) {
  ticket.status = "SHIPPED";
  clearTicketApprovalFields(ticket);
  ticket.antigravityRunActive = false;
  stopActiveRun(project.id, ticket.id);
  const nextTable = project.shipped.length + 1;
  const feature = {
    id: ticket.id,
    table: nextTable,
    title: ticket.title,
    summary: ticket.outputs?.reviewer || ticket.liveActivity || ticket.outputs?.builder || ticket.description || "Verified and shipped.",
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
  maybeNotify(project, "shipped", `Shipped ${ticket.id}`, ticket.title);
  return feature;
}

async function runConfiguredTests(project, ticket) {
  const allowed = new Set(ticket.tests || []);
  const testsToRun = (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled && (allowed.size === 0 || allowed.has(t.id)));
  const results = [];
  for (const test of testsToRun) {
    const isStrict = test.strict !== false;
    const check = isAllowedTestCommand(test.command);
    if (!check.ok) {
      results.push({ id: test.id, label: test.label, strict: isStrict, ok: false, output: check.error });
      continue;
    }
    try {
      const { stdout } = await execTestParts(check.parts, project.repoPath || ROOT);
      results.push({ id: test.id, label: test.label, strict: isStrict, ok: true, output: stdout.trim().slice(-240) });
    } catch (err) {
      results.push({ id: test.id, label: test.label, strict: isStrict, ok: false, output: String(err.stderr || err.stdout || err.message).slice(-240) });
    }
  }
  return results;
}

function shouldPauseForHumanReview(project, ticket, riskMeta = {}) {
  const autonomy = project.config.autonomyMode || deriveAutonomyModeFromPolicy(project.config.humanReviewPolicy);
  if (autonomy === "supervised" || project.config.humanReviewPolicy === "always") {
    return { mustStop: true, reasons: ["Manual review policy active"] };
  }
  if (autonomy === "autonomous" || project.config.humanReviewPolicy === "never") {
    return { mustStop: false, reasons: [] };
  }
  const risk = assessModificationRisk(ticket, riskMeta);
  if (ticket.requireHumanReview) {
    return { mustStop: true, reasons: risk.reasons.length > 0 ? risk.reasons : ["Marked for manual review"] };
  }
  if (risk.requiresReview) {
    return { mustStop: true, reasons: risk.reasons };
  }
  return { mustStop: false, reasons: [] };
}

function scheduleAutoRunNext(projectId) {
  if (runtime.isAutoRunBlocked(projectId)) return false;
  const store = loadStore();
  const project = getActiveProject(store, projectId);
  if (!project || project.config.autoRunQueue === false) return false;
  if (runtime.hasActiveProjectRun(project.id)) return false;
  if (runtime.getAutoErrors(project.id) >= 2) return false;
  const maxRuns = clampInt(project.config.maxAutoTickets, 1, 20, 5);
  let nextTicket = null;
  for (let i = project.tickets.length - 1; i >= 0; i--) {
    if (project.tickets[i].status === "QUEUED") {
      nextTicket = project.tickets[i];
      break;
    }
  }
  if (!nextTicket) {
    runtime.clearAutoRunSlotCount(project.id);
    return false;
  }
  if (!runtime.consumeAutoRunSlot(project.id, maxRuns)) return false;
  broadcast("agent", createEventPayload("orchestrator", "THINKING", `Auto-running next queued ticket ${nextTicket.id}: ${nextTicket.title}`, { layer: "PROSE", ticketId: nextTicket.id }));
  executeTicketPipeline(project.id, nextTicket.id);
  return true;
}

async function resolveEffectiveLlmConfig(project) {
  const cfg = project?.config?.llm || { provider: "demo", model: "simulation-v1" };
  if (cfg.provider !== "auto") return { effectiveLlm: cfg, autoResolved: null };
  const ollamaOnline = await isOllamaOnline(700);
  const autoRes = resolveAutoConnection({ antigravityStatus: getAntigravityStatus(), ollamaOnline });
  const m = autoRes.resolvedModel;
  return {
    autoResolved: autoRes,
    effectiveLlm: {
      ...cfg,
      provider: autoRes.resolvedProvider,
      model: m,
      agentModels: { orchestrator: m, researcher: m, builder: m, reviewer: m }
    }
  };
}

function createAntigravityTranscriptHandler({ model, allIds = [] }) {
  const handleTranscriptUpdate = async (ev) => {
    const liveStore = loadStore();
    const lp = getActiveProject(liveStore, ev.projectId);
    const lt = lp ? lp.tickets.find((t) => t.id === ev.ticketId) : null;
    if (!lt || lt.status === "SHIPPED" || lt.status === "CHANGES_REQUESTED") {
      return;
    }
    if (lt.antigravityConversationId && ev.conversationId && lt.antigravityConversationId !== ev.conversationId && !ev.rotateRequested) {
      return;
    }
    if (ev.estimatedTokens !== undefined) lt.estimatedTokens = Number(ev.estimatedTokens || 0);
    if (ev.cumulativeTokens !== undefined) lt.cumulativeTokens = Number(ev.cumulativeTokens || 0);
    if (ev.cacheHitRate !== undefined) lt.cacheHitRate = Number(ev.cacheHitRate || 0);
    if (ev.turnCount !== undefined) lt.turnCount = Number(ev.turnCount || 0);
    const liveCost = estimateTicketCost({
      model: model || lp.config?.llm?.model,
      cumulativeTokens: Number(lt.cumulativeTokens || lt.estimatedTokens || 0),
      cacheHitRate: Number(lt.cacheHitRate || 0),
      turnCount: Number(lt.turnCount || 0)
    });
    lt.estimatedCostUsd = liveCost.estimatedCostUsd;
    lt.cacheSavingsUsd = liveCost.cacheSavingsUsd;
    const budgetCheck = checkBudgetStatus({
      ticketCostUsd: lt.estimatedCostUsd,
      sessionCostUsd: summarizeProjectEconomics(lp).totalEstimatedCostUsd,
      maxTicketBudgetUsd: Number(lp.config?.maxTicketBudgetUsd ?? 5),
      maxSessionBudgetUsd: Number(lp.config?.maxSessionBudgetUsd ?? 25)
    });
    if (budgetCheck.exceeded && !lt.budgetAlertSent) {
      lt.budgetAlertSent = true;
      maybeNotify(lp, "budget_exceeded", `Budget alert (${lt.id})`, budgetCheck.reason);
    }
    if (ev.rotateRequested) {
      const rotRes = await rotateTicketConversation({
        project: lp,
        ticket: lt,
        model,
        thinkingLevel: lt.thinkingLevel || lp.config?.llm?.thinkingLevel || "medium",
        dashboardUrl: `http://127.0.0.1:${activePort}`,
        skillContext: ev.skillContext || null,
        productionRules: readProductionRules(lp.repoPath).content,
        customSummary: ev.handoffSummary,
        onUpdate: handleTranscriptUpdate
      });
      const freshStore = loadStore();
      const fp = getActiveProject(freshStore, ev.projectId);
      const ft = fp ? fp.tickets.find((t) => t.id === ev.ticketId) : null;
      if (!ft) return;
      if (rotRes.ok) {
        applyTicketRotationOutcome(ft, rotRes, ev.conversationId, ev.modifiedFiles, true);
        fp.updatedAt = Date.now();
        saveStore(freshStore);
        broadcast("agent", createEventPayload("orchestrator", "THINKING", `Summarized long chat and rotated ${ft.id} to fresh conversation (${String(rotRes.conversationId || "").slice(0, 8)})`, { layer: "PROSE", model, ticketId: ft.id }));
        broadcastActiveState(freshStore);
      } else {
        ft.antigravityRunActive = false;
        clearTicketApprovalFields(ft);
        ft.status = "CHANGES_REQUESTED";
        ft.liveActivity = `Chat rotation failed: ${rotRes.error || "Unable to start fresh conversation"}`;
        ft.comments = Array.isArray(ft.comments) ? ft.comments : [];
        ft.comments.push({ author: "System", text: `Context rotation failed: ${rotRes.error || "Unable to start fresh conversation"}`, ts: Date.now() });
        fp.updatedAt = Date.now();
        saveStore(freshStore);
        broadcast("agent", createEventPayload("orchestrator", "ERROR", ft.liveActivity, { layer: "PROSE", model, ticketId: ft.id }));
        broadcastActiveState(freshStore);
      }
      return;
    }
    if (ev.done) {
      clearTicketApprovalFields(lt);
      lt.antigravityRunActive = false;
      lt.liveActivity = ev.summary || ev.message || "Completed";
      lt.outputs = lt.outputs || {};
      lt.outputs.reviewer = ev.summary || ev.message || "Completed in Antigravity";
      if (!ev.ok) {
        runtime.incrementAutoErrors(lp.id);
        lt.status = "CHANGES_REQUESTED";
        lp.lastPhase = "BUILD_WORKING";
        lp.updatedAt = Date.now();
        saveStore(liveStore);
        broadcast("agent", createEventPayload("reviewer", "ERROR", ev.summary || ev.message || "Blocked in Antigravity", { layer: "VERIFICATION", model, ticketId: lt.id }));
        maybeNotify(lp, "test_failure", `Failed ${lt.id}`, ev.summary || ev.message || "Blocked in Antigravity");
        broadcastActiveState(liveStore);
        return;
      }
      runtime.resetAutoErrors(lp.id);
      if (allIds.length > 0) recordSkillUsage(allIds, true);
      const reviewDecision = shouldPauseForHumanReview(lp, lt, { risky: ev.risky, riskReason: ev.riskReason, modifiedFiles: ev.modifiedFiles });
      lt.riskReasons = reviewDecision.reasons;
      if (reviewDecision.mustStop) {
        lt.status = "HUMAN_REVIEW";
        lt.approvalSummary = buildTicketApprovalSummary(lt);
        lp.lastPhase = "HUMAN_REVIEW";
        lp.updatedAt = Date.now();
        saveStore(liveStore);
        broadcast("agent", createEventPayload("reviewer", "THINKING", `${lt.id} finished — awaiting careful review (${reviewDecision.reasons.join(", ")})`, { layer: "HUMAN_REVIEW", model, ticketId: lt.id }));
        maybeNotify(lp, "human_review", `Review ${lt.id}`, lt.approvalSummary || lt.title);
        broadcastActiveState(liveStore);
        return;
      }
      shipTicket(liveStore, lp, lt, "Built by Antigravity");
      broadcast("agent", createEventPayload("orchestrator", "DONE", `${lt.id} auto-approved & shipped by Antigravity`, { layer: "HUMAN_REVIEW", model, ticketId: lt.id }));
      await runAutoAuditFeedback(lp.id, lt.id).catch(() => {});
      scheduleAutoRunNext(lp.id);
      return;
    }
    lt.needsApproval = Boolean(ev.needsApproval);
    lt.approvalDetail = ev.approvalDetail || "";
    lt.approvalKind = ev.approvalKind || "";
    lt.liveActivity = ev.message || "";
    if (ev.needsApproval) {
      lt.status = "APPROVAL_NEEDED";
      lt.approvalSummary = buildTicketApprovalSummary(lt);
    } else {
      lt.approvalSummary = "";
      if (ev.stage === "researcher") {
        lt.status = "RESEARCHING";
        lp.lastPhase = "RESEARCH_WORKING";
      } else if (ev.stage === "builder") {
        lt.status = "BUILDING";
        lp.lastPhase = "BUILD_WORKING";
      } else if (ev.stage === "reviewer") {
        lt.status = "VERIFYING";
        lp.lastPhase = "REVIEW_WORKING";
      } else if (lt.status === "WAITING_ANTIGRAVITY" || lt.status === "APPROVAL_NEEDED") {
        lt.status = "PLANNING";
        lp.lastPhase = "PROMPT_THINKING";
      }
    }
    lp.updatedAt = Date.now();
    saveStore(liveStore);
    broadcast("agent", createEventPayload(ev.stage || "orchestrator", ev.state || "WORKING", ev.message || "Working", {
      layer: ev.stage === "researcher" ? "CODEBASE" : (ev.stage === "builder" ? "STATIC_ANALYSIS" : (ev.stage === "reviewer" ? "VERIFICATION" : "PROSE")),
      model,
      ticketId: ev.ticketId
    }));
    broadcastActiveState(liveStore);
  };
  return handleTranscriptUpdate;
}

function commitPipelineState(projectId, ticketId, mutateFn) {
  const freshStore = loadStore();
  const freshProject = getActiveProject(freshStore, projectId);
  const freshTicket = freshProject ? freshProject.tickets.find((t) => t.id === ticketId) : null;
  if (!freshProject || !freshTicket) return null;
  mutateFn(freshStore, freshProject, freshTicket);
  freshProject.updatedAt = Date.now();
  saveStore(freshStore);
  broadcastActiveState(freshStore);
  return { store: freshStore, project: freshProject, ticket: freshTicket };
}

async function executeTicketPipeline(projectId, ticketId) {
  if (!runtime.beginTicketRun(projectId, ticketId)) return { ok: false, status: "ALREADY_RUNNING" };
  const initStore = loadStore();
  const project = getActiveProject(initStore, projectId);
  const ticket = project ? project.tickets.find((t) => t.id === ticketId) : null;
  if (!project || !ticket) {
    runtime.endTicketRun(projectId, ticketId);
    return { ok: false, status: "MISSING" };
  }

  const { effectiveLlm, autoResolved } = await resolveEffectiveLlmConfig(project);
  let model = effectiveLlm.model || "simulation-v1";
  let effectiveThinking = ticket.thinkingLevel || effectiveLlm.thinkingLevel || "medium";
  let rightSizedInfo = null;
  const foundation = isFoundationTicket(ticket, project);
  if (project.config?.autoRightSizeModel === true && !ticket.thinkingLevel) {
    rightSizedInfo = recommendModelForTicket({
      ticket,
      provider: effectiveLlm.provider,
      currentModel: model,
      isFoundation: foundation
    });
    if (rightSizedInfo?.recommendedModel) {
      model = rightSizedInfo.recommendedModel;
      effectiveThinking = rightSizedInfo.thinkingLevel || effectiveThinking;
    }
  }
  const productionRulesDoc = readProductionRules(project.repoPath);
  const productionRules = productionRulesDoc.content || "";
  const shouldLoadDesign = foundation || isUiRelatedTicket(ticket);
  const designDoc = shouldLoadDesign ? readDesignSpec(project.repoPath) : { exists: false, content: "" };
  const designSpec = designDoc.exists ? compactDesignSpec(designDoc.content) : "";
  const outputs = { ...(ticket.outputs || {}) };
  let skillsUsed = {};
  let checkpointId = "";
  if (project.config?.autoCheckpoint !== false && project.repoPath && fs.existsSync(path.join(project.repoPath, ".git"))) {
    try {
      const cp = await createRunCheckpoint(project.repoPath, { ticketId: ticket.id, label: `Pre-run ${ticket.id}: ${ticket.title}` });
      if (cp.ok && cp.checkpoint?.id) checkpointId = cp.checkpoint.id;
    } catch (_err) { }
  }
  commitPipelineState(project.id, ticket.id, (_s, p, t) => {
    t.status = "PLANNING";
    t.outputs = { ...(t.outputs || {}) };
    if (checkpointId) t.lastCheckpointId = checkpointId;
    if (rightSizedInfo) t.modelRecommendation = rightSizedInfo;
    p.lastPhase = "PROMPT_THINKING";
  });

  const emitAgent = (agentId, state, message, layer) => {
    broadcast("agent", createEventPayload(agentId, state, message, { layer, model, ticketId: ticket.id }));
  };

  if (rightSizedInfo) {
    emitAgent("orchestrator", "THINKING", `Right-sized ${ticket.id} (${rightSizedInfo.complexity}) -> ${model}${rightSizedInfo.estimatedSavingsPct > 0 ? ` (~${rightSizedInfo.estimatedSavingsPct}% savings)` : ""}`, "PROSE");
  }

  if (autoResolved) {
    emitAgent("orchestrator", "THINKING", `Auto-connected to ${autoResolved.resolvedLabel} (${autoResolved.reason})`, "PROSE");
  }

  try {
    if (effectiveLlm.provider === "antigravity") {
      if (hasActiveRun(project.id, ticket.id)) {
        return { ok: false, status: "ALREADY_RUNNING" };
      }
      const skillCap = !foundation && rightSizedInfo?.complexity === "trivial" ? 2 : 4;
      const combined = collectCombinedSkillContext(ticket, project, undefined, { compactPointers: true, maxSkills: skillCap });
      const allIds = combined.ids;
      const combinedPrompt = combined.combinedPrompt;
      skillsUsed = combined.byRole;
      ticket.skillsUsed = skillsUsed;

      const orchModel = rightSizedInfo ? model : (effectiveLlm.agentModels?.orchestrator || model);
      const handleTranscriptUpdate = createAntigravityTranscriptHandler({ model: orchModel, allIds });
      const freshAudit = getLatestAudit(project.repoPath) || await runProductSelfAudit(project.repoPath, { humanReviewPolicy: project.config?.humanReviewPolicy });

      const dispatched = await dispatchTicketToAntigravity({
        project,
        ticket,
        model: orchModel,
        thinkingLevel: effectiveThinking,
        dashboardUrl: `http://127.0.0.1:${activePort}`,
        skillContext: { ids: allIds, combinedPrompt },
        productionRules,
        designSpec,
        auditSummary: formatAuditSummaryForPrompt(freshAudit),
        onUpdate: (ev) => handleTranscriptUpdate({ ...ev, skillContext: { ids: allIds, combinedPrompt } })
      });
      if (!dispatched.ok) {
        commitPipelineState(project.id, ticket.id, (_s, _p, t) => {
          t.skillsUsed = skillsUsed;
          t.status = "CHANGES_REQUESTED";
          t.antigravityRunActive = false;
          t.comments = Array.isArray(t.comments) ? t.comments : [];
          t.comments.push({ author: "System", text: dispatched.error, ts: Date.now() });
        });
        emitAgent("orchestrator", "ERROR", dispatched.error, "PROSE");
        return { ok: false, status: "DISCONNECTED", error: dispatched.error };
      }
      commitPipelineState(project.id, ticket.id, (_s, _p, t) => {
        t.skillsUsed = skillsUsed;
        t.status = "WAITING_ANTIGRAVITY";
        t.needsApproval = false;
        t.approvalDetail = "";
        t.liveActivity = `Sent to Antigravity (${dispatched.model}) — watching transcript directly (zero curl prompts)`;
        t.antigravityConversationId = dispatched.conversationId || t.antigravityConversationId || "";
        t.antigravityRunActive = true;
        t.outputs = t.outputs || {};
        t.outputs.orchestrator = `Sent to Google Antigravity (${dispatched.model})${dispatched.conversationId ? ` [${dispatched.conversationId.slice(0, 8)}]` : ""} with ${allIds.length} matched skill(s) & PRODUCTION_RULES.md.`;
      });
      emitAgent("orchestrator", "THINKING", `Waiting for Antigravity to start ${ticket.id} (${dispatched.model})`, "PROSE");
      return { ok: true, status: "DISPATCHED", conversationId: dispatched.conversationId };
    }

    const orchSkills = getRelevantSkillContext("orchestrator", ticket, project);
    skillsUsed.orchestrator = orchSkills.ids;
    emitAgent("orchestrator", "THINKING", `Planning ${ticket.id}: ${ticket.title}${orchSkills.ids.length ? ` [skills: ${orchSkills.ids.join(", ")}]` : ""}`, "PROSE");
    const plan = await runAgentPrompt({ llmConfig: effectiveLlm, agentId: "orchestrator", ticket, priorOutputs: outputs, projectIdea: project.config.projectIdea, skillContext: orchSkills, productionRules, designSpec, repoPath: project.repoPath });
    outputs.orchestrator = plan.output;
    await delay(150);

    emitAgent("orchestrator", "WALKING", `Assigning ${ticket.id} to Researcher`, "CODEBASE");
    commitPipelineState(project.id, ticket.id, (_s, p, t) => {
      t.status = "RESEARCHING";
      t.outputs = { ...(t.outputs || {}), ...outputs };
      t.skillsUsed = { ...skillsUsed };
      p.lastPhase = "RESEARCH_WORKING";
    });
    const resSkills = getRelevantSkillContext("researcher", ticket, project);
    skillsUsed.researcher = resSkills.ids;
    const resOut = await runAgentPrompt({ llmConfig: effectiveLlm, agentId: "researcher", ticket, priorOutputs: outputs, projectIdea: project.config.projectIdea, skillContext: resSkills, productionRules, designSpec, repoPath: project.repoPath });
    outputs.researcher = resOut.output;
    emitAgent("researcher", "WORKING", resOut.output, "CODEBASE");
    await delay(180);

    commitPipelineState(project.id, ticket.id, (_s, p, t) => {
      t.status = "BUILDING";
      t.outputs = { ...(t.outputs || {}), ...outputs };
      t.skillsUsed = { ...skillsUsed };
      p.lastPhase = "BUILD_WORKING";
    });
    const bldSkills = getRelevantSkillContext("builder", ticket, project);
    skillsUsed.builder = bldSkills.ids;
    const bldOut = await runAgentPrompt({ llmConfig: effectiveLlm, agentId: "builder", ticket, priorOutputs: outputs, projectIdea: project.config.projectIdea, skillContext: bldSkills, productionRules, designSpec, repoPath: project.repoPath });
    outputs.builder = bldOut.output;
    emitAgent("builder", "WORKING", bldOut.output, "STATIC_ANALYSIS");
    await delay(180);

    commitPipelineState(project.id, ticket.id, (_s, p, t) => {
      t.status = "VERIFYING";
      t.outputs = { ...(t.outputs || {}), ...outputs };
      t.skillsUsed = { ...skillsUsed };
      p.lastPhase = "REVIEW_WORKING";
    });
    const revSkills = getRelevantSkillContext("reviewer", ticket, project);
    skillsUsed.reviewer = revSkills.ids;
    emitAgent("reviewer", "WORKING", `Running ${ticket.id} tests in ${path.basename(project.repoPath)}${revSkills.ids.length ? ` [skills: ${revSkills.ids.join(", ")}]` : ""}`, "VERIFICATION");
    const testResults = await runConfiguredTests(project, ticket);
    const testsPassed = testResults.filter((r) => r.ok).map((r) => r.id);
    const revOut = await runAgentPrompt({ llmConfig: effectiveLlm, agentId: "reviewer", ticket, priorOutputs: { ...outputs, testResults }, projectIdea: project.config.projectIdea, skillContext: revSkills, productionRules, designSpec, repoPath: project.repoPath });
    outputs.reviewer = revOut.output;

    const usedSkillSet = new Set([...orchSkills.ids, ...resSkills.ids, ...bldSkills.ids, ...revSkills.ids]);
    const strictFailed = testResults.filter((r) => !r.ok && r.strict !== false);
    const advisoryFailed = testResults.filter((r) => !r.ok && r.strict === false);
    const allOk = strictFailed.length === 0;
    recordSkillUsage(Array.from(usedSkillSet), allOk);

    if (!allOk) {
      runtime.incrementAutoErrors(project.id);
      commitPipelineState(project.id, ticket.id, (_s, p, t) => {
        t.status = "CHANGES_REQUESTED";
        t.outputs = { ...(t.outputs || {}), ...outputs };
        t.skillsUsed = { ...skillsUsed };
        t.testResults = testResults;
        t.testsPassed = testsPassed;
        p.lastPhase = "BUILD_WORKING";
      });
      const firstFail = strictFailed[0];
      emitAgent("reviewer", "ERROR", `Strict test failed (${firstFail.label}): ${firstFail.output.replace(/\s+/g, " ").slice(0, 140)}`, "VERIFICATION");
      maybeNotify(project, "test_failure", `Test failed (${ticket.id})`, `${firstFail.label}`);
      return { ok: false, status: "CHANGES_REQUESTED" };
    }
    runtime.resetAutoErrors(project.id);
    if (advisoryFailed.length > 0) {
      emitAgent("reviewer", "THINKING", `Advisory warning (${advisoryFailed.length}): ${advisoryFailed[0].label}`, "VERIFICATION");
    }

    const latestStore = loadStore();
    const latestProject = getActiveProject(latestStore, project.id) || project;
    const latestTicket = latestProject.tickets.find((t) => t.id === ticket.id) || ticket;
    latestTicket.outputs = { ...(latestTicket.outputs || {}), ...outputs };
    latestTicket.skillsUsed = { ...skillsUsed };
    latestTicket.testResults = testResults;
    latestTicket.testsPassed = testsPassed;
    const reviewDecision = shouldPauseForHumanReview(latestProject, latestTicket);
    latestTicket.riskReasons = reviewDecision.reasons;

    if (reviewDecision.mustStop) {
      latestTicket.status = "HUMAN_REVIEW";
      latestTicket.approvalSummary = buildTicketApprovalSummary(latestTicket);
      latestProject.lastPhase = "HUMAN_REVIEW";
      latestProject.updatedAt = Date.now();
      saveStore(latestStore);
      emitAgent("reviewer", "THINKING", `${ticket.id} passed tests — awaiting human review (${reviewDecision.reasons.join(", ")})`, "HUMAN_REVIEW");
      maybeNotify(latestProject, "human_review", `Review ${ticket.id}`, latestTicket.approvalSummary || latestTicket.title);
      broadcastActiveState(latestStore);
      return { ok: true, status: "HUMAN_REVIEW" };
    }

    emitAgent("reviewer", "DONE", `All ${testResults.length} test(s) passed for ${ticket.id}`, "VERIFICATION");
    await delay(150);
    const shipStore = loadStore();
    const shipProject = getActiveProject(shipStore, project.id);
    const shipTarget = shipProject ? shipProject.tickets.find((t) => t.id === ticket.id) : null;
    if (shipProject && shipTarget) {
      shipTarget.outputs = { ...(shipTarget.outputs || {}), ...outputs };
      shipTarget.skillsUsed = { ...skillsUsed };
      shipTarget.testResults = testResults;
      shipTarget.testsPassed = testsPassed;
      shipTarget.riskReasons = reviewDecision.reasons;
      shipTicket(shipStore, shipProject, shipTarget, "Ready to push");
    }
    emitAgent("orchestrator", "DONE", `${ticket.id} auto-approved & shipped to Seating area`, "HUMAN_REVIEW");
    runtime.endTicketRun(project.id, ticket.id);
    scheduleAutoRunNext(project.id);
    return { ok: true, status: "SHIPPED" };
  } catch (err) {
    commitPipelineState(project.id, ticket.id, (_s, _p, t) => {
      t.status = "CHANGES_REQUESTED";
      t.comments = Array.isArray(t.comments) ? t.comments : [];
      t.comments.push({ author: "System", text: `Execution error: ${err.message}`, ts: Date.now() });
    });
    emitAgent("reviewer", "ERROR", err.message, "VERIFICATION");
    return { ok: false, status: "ERROR", error: err.message };
  } finally {
    runtime.endTicketRun(projectId, ticketId);
  }
}

async function runNightShiftLoop(projectId, maxTickets) {
  const ns = runtime.nightShift;
  ns.running = true;
  ns.projectId = projectId;
  ns.maxTickets = clampInt(maxTickets, 1, 50, 5);
  ns.processed = 0;
  ns.shipped = 0;
  ns.pausedForReview = 0;
  ns.failed = 0;
  ns.startedAt = Date.now();
  ns.lastTicketId = "";
  broadcastActiveState(loadStore());

  while (ns.running && ns.processed < ns.maxTickets) {
    const store = loadStore();
    const project = getActiveProject(store, projectId);
    if (!project) break;
    const nextTicket = project.tickets.find((t) => t.status === "QUEUED");
    if (!nextTicket) break;
    ns.lastTicketId = nextTicket.id;
    ns.processed += 1;
    const outcome = await executeTicketPipeline(project.id, nextTicket.id);
    if (outcome.status === "SHIPPED") ns.shipped += 1;
    else if (outcome.status === "HUMAN_REVIEW") ns.pausedForReview += 1;
    else {
      ns.failed += 1;
      if (runtime.getAutoErrors(project.id) >= 2 || outcome.status === "CHANGES_REQUESTED") {
        broadcast("agent", createEventPayload("reviewer", "ERROR", "Circuit breaker tripped — paused autonomous run for human review.", { layer: "HUMAN_REVIEW", ticketId: nextTicket.id }));
        break;
      }
    }
    await delay(80);
  }

  ns.running = false;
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

  if (req.method === "GET" && url.pathname === "/favicon.ico") {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#181421"/><rect x="4" y="4" width="24" height="24" rx="4" fill="#2a2236" stroke="#f0a830" stroke-width="2"/><path d="M10 14a6 6 0 0 1 12 0v3H10z" fill="#f7f1e3"/><rect x="9" y="18" width="14" height="5" rx="1" fill="#f0a830"/></svg>';
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400", ...SECURITY_HEADERS });
    res.end(svg);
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
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write(": connected\n\n");
    runtime.addClient(res);
    const ping = setInterval(() => {
      try { res.write(": ping\n\n"); } catch (_err) { clearInterval(ping); }
    }, 15000);
    if (typeof ping.unref === "function") ping.unref();
    req.on("close", () => { clearInterval(ping); runtime.removeClient(res); });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const store = loadStore();
    const active = getActiveProject(store);
    const agy = getAntigravityStatus();
    const pkg = safeReadJson(path.join(ROOT, "package.json"), null);
    sendJson(res, 200, {
      ok: true,
      service: "kitchen-dashboard",
      version: String(pkg?.version || "1.0.0"),
      uptimeSec: Math.floor(process.uptime()),
      port: activePort,
      loopbackOnly: true,
      dataMode: process.env.KITCHEN_DATA_DIR ? "app-local" : "workspace-local",
      projectsCount: store.projects.length,
      activeProjectId: active ? active.id : null,
      activeRunsCount: Array.isArray(agy.activeRuns) ? agy.activeRuns.length : 0,
      antigravityReady: Boolean(agy.configured || agy.cliAvailable)
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const store = loadStore();
    const active = getActiveProject(store, url.searchParams.get("projectId"));
    if (!active) {
      sendJson(res, 200, buildProjectStatePayload(store, null, {
        emptyWorkspace: true,
        providers: LLM_PROVIDERS,
        git: createEmptyGitStatus()
      }));
      return;
    }
    const git = await getGitStatus(active.repoPath);
    sendJson(res, 200, buildProjectStatePayload(store, active, { providers: LLM_PROVIDERS, git }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/mobile/status") {
    sendJson(res, 200, getMobileStatus());
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/mobile/toggle") {
    try {
      const body = await readJsonBody(req);
      if (body.enabled) {
        const status = await enableMobileCompanion({ mainPort: activePort, requestedPort: body.port || 0, regenerateToken: Boolean(body.regenerateToken) });
        broadcastActiveState(loadStore());
        sendJson(res, 200, status);
      } else {
        const status = disableMobileCompanion();
        broadcastActiveState(loadStore());
        sendJson(res, 200, status);
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/mobile/remote") {
    try {
      const body = await readJsonBody(req);
      const action = String(body.action || "start").trim().toLowerCase();
      if (action === "stop") {
        const status = stopRemoteTunnel();
        broadcastActiveState(loadStore());
        sendJson(res, 200, { ok: true, status });
        return;
      }
      const resTunnel = await startRemoteTunnel({ provider: body.provider === "ngrok" ? "ngrok" : "cloudflared" });
      broadcastActiveState(loadStore());
      sendJson(res, resTunnel.ok ? 200 : 400, resTunnel);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/overnight/config") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    if (!project) {
      sendJson(res, 200, { ok: true, emptyWorkspace: true, repoPath: "", branch: "overnight/dashboard-and-mobile", files: {}, tasks: [] });
      return;
    }
    sendJson(res, 200, await getOvernightConfig(project));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/overnight/scaffold") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const result = scaffoldOvernightHarness(project, { allowSelf: Boolean(body.allowSelf) });
      if (result.ok) {
        broadcastActiveState(store);
      }
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/overnight/prompt") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const prompt = buildOvernightPrompt({
        project,
        mode: body.mode === "orchestrator" ? "orchestrator" : "swarm",
        environment: body.environment === "local" ? "local" : "remote",
        maxRetries: body.maxRetries || 3,
        branchName: body.branchName || "",
        continuousLoop: body.continuousLoop !== false
      });
      sendJson(res, 200, { ok: true, prompt, mode: body.mode === "orchestrator" ? "orchestrator" : "swarm" });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/approvals/action") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const action = String(body.decision || "").trim().toLowerCase();
      const note = String(body.comment || "").trim().slice(0, 2000);
      if (action === "approve-all") {
        const ready = project.tickets.filter((t) => t.status === "HUMAN_REVIEW");
        const shippedIds = [];
        for (const t of ready) {
          if (note) t.comments.push({ author: "Human Reviewer", text: note, ts: Date.now() });
          shipTicket(store, project, t, "Approved (ready to push)");
          shippedIds.push(t.id);
        }
        broadcast("agent", createEventPayload("orchestrator", "DONE", shippedIds.length > 0 ? `Approved ${shippedIds.length} ready ticket(s) — shipped to Seating` : "No tickets waiting for review", { layer: "HUMAN_REVIEW", model: project.config.llm.model }));
        sendJson(res, 200, { ok: true, action: "approved-all", count: shippedIds.length, ticketIds: shippedIds });
        return;
      }
      const ticket = project.tickets.find((t) => t.id === body.ticketId);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (action === "approve") {
        const wasHumanReview = ticket.status === "HUMAN_REVIEW";
        if (note) ticket.comments.push({ author: "Human Reviewer", text: note, ts: Date.now() });
        const feature = shipTicket(store, project, ticket, "Approved (ready to push)");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Approved ${ticket.id} in dashboard — shipped to Seating`, { layer: "HUMAN_REVIEW", model: project.config.llm.model, ticketId: ticket.id }));
        if (wasHumanReview) scheduleAutoRunNext(project.id);
        sendJson(res, 200, { ok: true, action: "approved", message: `Approved and shipped ${ticket.id} to Seating.`, ticket, feature });
        return;
      }
      if (action === "send-approve" || action === "send-note") {
        const msg = note || "Approved from Kitchen Dashboard — please proceed.";
        const wasSandbox = ticket.approvalKind === "sandbox";
        const now = Date.now();
        const prevCmt = ticket.comments[ticket.comments.length - 1];
        const isDuplicateRecent = prevCmt && prevCmt.author === "Dashboard Approval" && prevCmt.text === msg && (now - Number(prevCmt.ts || 0)) < 15000;
        if (!isDuplicateRecent) {
          ticket.comments.push({ author: "Dashboard Approval", text: msg, ts: now });
        }
        acknowledgeActiveRunApproval(project.id, ticket.id);
        clearTicketApprovalFields(ticket);
        if (ticket.status === "APPROVAL_NEEDED") {
          ticket.status = ticket.antigravityRunActive ? "BUILDING" : "QUEUED";
          ticket.liveActivity = "Approved in dashboard — continuing";
        }
        let forwarded = false;
        let fwdErr = "";
        if (ticket.antigravityConversationId && getAntigravityStatus().connected) {
          const fw = await sendFollowupToAntigravity({
            conversationId: ticket.antigravityConversationId,
            message: `[Dashboard Approval for ${ticket.id}] ${msg}`,
            model: project.config.llm?.model || "flash"
          });
          forwarded = fw.ok;
          if (fw.dispatchLatencyMs) ticket.lastDispatchLatencyMs = fw.dispatchLatencyMs;
          if (!fw.ok) fwdErr = fw.error || "";
        }
        project.updatedAt = Date.now();
        saveStore(store);
        const latencyLabel = ticket.lastDispatchLatencyMs ? ` (${ticket.lastDispatchLatencyMs}ms dispatch)` : "";
        const statusMsg = forwarded
          ? (wasSandbox
            ? `Approved ${ticket.id} in dashboard${latencyLabel} and sent go-ahead to Antigravity (if an OS sandbox Allow dialog is open in Antigravity, click Allow there too).`
            : `Approved ${ticket.id}${latencyLabel} and sent go-ahead to Antigravity.`)
          : `Cleared approval banner for ${ticket.id}${fwdErr ? ` (${fwdErr})` : ""}.`;
        broadcast("agent", createEventPayload("orchestrator", forwarded ? "WORKING" : "THINKING", statusMsg, { layer: "HUMAN_REVIEW", ticketId: ticket.id }));
        broadcastActiveState(store);
        sendJson(res, 200, { ok: true, action, forwarded, cleared: true, sandboxNotice: wasSandbox, dispatchLatencyMs: ticket.lastDispatchLatencyMs || null, message: statusMsg, error: fwdErr, ticket });
        return;
      }
      if (action === "reject") {
        if (note) ticket.comments.push({ author: "Human Reviewer", text: note, ts: Date.now() });
        acknowledgeActiveRunApproval(project.id, ticket.id);
        ticket.status = "CHANGES_REQUESTED";
        clearTicketApprovalFields(ticket);
        project.lastPhase = "BUILD_WORKING";
        project.updatedAt = Date.now();
        saveStore(store);
        let forwarded = false;
        if (ticket.antigravityConversationId && getAntigravityStatus().connected) {
          const fw = await sendFollowupToAntigravity({
            conversationId: ticket.antigravityConversationId,
            message: `[Changes Requested on ${ticket.id}] ${note || "Please revise and re-verify."}`,
            model: project.config.llm?.model || "flash"
          });
          forwarded = fw.ok;
        }
        broadcast("agent", createEventPayload("builder", "WORKING", `Changes requested on ${ticket.id}${forwarded ? " (sent to Antigravity)" : ""}`, { layer: "STATIC_ANALYSIS", ticketId: ticket.id }));
        broadcastActiveState(store);
        sendJson(res, 200, { ok: true, action: "rejected", forwarded, message: `Requested changes on ${ticket.id}.`, ticket });
        return;
      }
      sendJson(res, 400, { ok: false, error: "decision must be approve, approve-all, reject, send-approve, or send-note." });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/antigravity/status") {
    sendJson(res, 200, { ok: true, ...getAntigravityStatus() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/providers/status") {
    const agy = getAntigravityStatus();
    const localClis = detectLocalAgentClis();
    const ollamaOnline = await isOllamaOnline(900);
    const autoConnect = resolveAutoConnection({ antigravityStatus: agy, ollamaOnline, localClis });
    sendJson(res, 200, {
      ok: true,
      platform: process.platform,
      dataMode: process.env.KITCHEN_DATA_DIR ? "app-local" : "workspace-local",
      autoConnect,
      providers: {
        auto: {
          id: "auto",
          ready: true,
          status: `AUTO -> ${autoConnect.resolvedLabel.toUpperCase()}`,
          resolvedProvider: autoConnect.resolvedProvider,
          resolvedModel: autoConnect.resolvedModel,
          detail: `Auto-connects to the best available agent on startup/terminal (${autoConnect.resolvedLabel}: ${autoConnect.reason}).`
        },
        demo: { id: "demo", ready: true, status: "READY", detail: "Built-in simulator works offline with no login or API key." },
        antigravity: {
          id: "antigravity",
          ready: agy.connected,
          binFound: agy.binFound,
          status: agy.connected ? "CONNECTED" : (agy.binFound ? "NOT LINKED" : "MISSING"),
          detail: agy.connected
            ? "Connected to your signed-in local Antigravity account."
            : (agy.binFound ? "agentapi installed — launch Kitchen Dashboard from an Antigravity session to link your account, or use Auto-Connect." : "Install Google Antigravity to enable local agent dispatch.")
        },
        "claude-cli": {
          id: "claude-cli",
          ready: Boolean(localClis.claude && localClis.claude.installed),
          status: localClis.claude && localClis.claude.installed ? "CLI READY" : "NOT INSTALLED",
          detail: localClis.claude && localClis.claude.installed
            ? "Local Claude Code CLI detected — works even when launched from a regular terminal."
            : "Install Claude Code CLI (`claude`) to auto-connect from any terminal."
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

  if (req.method === "GET" && url.pathname === "/api/rules") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    const repoPath = project ? project.repoPath : ROOT;
    sendJson(res, 200, readProductionRules(repoPath));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/rules") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const repoPath = project ? project.repoPath : ROOT;
      const result = body.reset
        ? resetProductionRules(repoPath)
        : saveProductionRules(repoPath, body.content);
      if (result.ok) {
        broadcast("agent", createEventPayload("orchestrator", "DONE", body.reset ? "Reset PRODUCTION_RULES.md to default production rules" : "Updated PRODUCTION_RULES.md — active on all future agent runs", { layer: "PROSE" }));
        broadcastActiveState(store);
      }
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/audit/history") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    if (!project) {
      sendJson(res, 200, { ok: true, emptyWorkspace: true, history: [], latest: null });
      return;
    }
    const history = getProjectAuditHistory(project);
    const latest = project.lastAudit || history[history.length - 1] || null;
    sendJson(res, 200, { ok: true, projectId: project.id, history, latest });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/audit/latest") {
    try {
      const store = loadStore();
      const project = getActiveProject(store, url.searchParams.get("projectId"));
      const repoPath = project ? project.repoPath : ROOT;
      const cached = getLatestAudit(repoPath);
      const report = cached || await runProductSelfAudit(repoPath, { humanReviewPolicy: project?.config?.humanReviewPolicy });
      sendJson(res, report.ok ? 200 : 400, report);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/audit/run") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const repoPath = project ? project.repoPath : ROOT;
      const report = await runProductSelfAudit(repoPath, { humanReviewPolicy: project?.config?.humanReviewPolicy });
      if (report.ok) {
        if (project) {
          recordAuditSnapshot(project, report);
          project.updatedAt = Date.now();
          saveStore(store);
          broadcastActiveState(store);
        }
        broadcast("agent", createEventPayload("reviewer", report.highCount > 0 ? "THINKING" : "DONE", report.summary, { layer: "VERIFICATION" }));
      }
      sendJson(res, report.ok ? 200 : 400, {
        ...report,
        auditHistory: project ? getProjectAuditHistory(project) : []
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/audit/learn") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const repoPath = project ? project.repoPath : ROOT;
      const learned = appendLearnedRule(repoPath, body.rule, body.category || "Quality");
      if (!learned.ok) {
        sendJson(res, 400, learned);
        return;
      }
      let createdTicket = null;
      if (body.createTicket && project) {
        const title = String(body.ticketTitle || body.rule || "Fix self-audit finding").trim().slice(0, 110);
        const desc = String(body.ticketDescription || `Resolve and prevent recurrence of: ${body.rule}`).trim().slice(0, 2000);
        const id = allocateNextTicketId(project);
        createdTicket = {
          id,
          title,
          description: desc,
          priority: body.priority === "HIGH" || body.priority === "CRITICAL" ? body.priority : "NORMAL",
          thinkingLevel: "",
          requireHumanReview: false,
          status: "QUEUED",
          tests: (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled !== false).map((t) => t.id),
          comments: [{ author: "Self-Audit Harness", text: `Added permanent rule to PRODUCTION_RULES.md: ${learned.entry}`, ts: Date.now() }],
          outputs: {}
        };
        project.tickets.unshift(createdTicket);
        project.updatedAt = Date.now();
        saveStore(store);
        broadcastActiveState(store);
        if (body.autoRun) {
          executeTicketPipeline(project.id, createdTicket.id);
        }
      }
      broadcast("agent", createEventPayload("orchestrator", "DONE", `Learned guardrail saved to PRODUCTION_RULES.md${createdTicket ? ` & queued ${createdTicket.id}` : ""}`, { layer: "PROSE" }));
      sendJson(res, 200, { ok: true, learned, ticket: createdTicket });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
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

  if (req.method === "POST" && url.pathname === "/api/antigravity/archive-superseded") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const protectedIds = [];
      for (const p of store.projects || []) {
        for (const t of p.tickets || []) {
          if (t && t.antigravityConversationId) {
            protectedIds.push(String(t.antigravityConversationId));
          }
        }
      }
      const result = await archiveSupersededConversations({
        dryRun: Boolean(body.dryRun),
        protectedConversationIds: protectedIds
      });
      if (result.ok && !result.dryRun && result.archivedCount > 0) {
        broadcast("agent", createEventPayload("orchestrator", "DONE", result.message, { layer: "PROSE" }));
      }
      sendJson(res, result.ok ? 200 : 400, result);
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
      const stage = ALLOWED_AGENT_IDS.has(String(body.stage || "").toLowerCase()) ? String(body.stage).toLowerCase() : "orchestrator";
      const state = ALLOWED_AGENT_STATES.has(String(body.state || "").toUpperCase()) ? String(body.state).toUpperCase() : "WORKING";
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const ticket = project.tickets.find((t) => t.id === body.ticketId);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }

      const stagePhase = STAGE_PHASE_MAP[stage];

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

      ticket.needsApproval = false;
      ticket.approvalDetail = "";
      ticket.liveActivity = msg;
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
        const reviewDecision = shouldPauseForHumanReview(project, ticket, { risky: Boolean(body.risky), riskReason: body.riskReason || "" });
        ticket.riskReasons = reviewDecision.reasons;
        if (reviewDecision.mustStop) {
          ticket.status = "HUMAN_REVIEW";
          ticket.approvalSummary = buildTicketApprovalSummary(ticket);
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
        scheduleAutoRunNext(project.id);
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
    if (!project) {
      sendJson(res, 200, { ok: true, emptyWorkspace: true, score: 0, checks: [], humanReviewPolicy: "flagged" });
      return;
    }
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
      const cfg = project ? project.config : createEmptyConfig();
      const result = await rephraseForAgent({
        text: body.text,
        mode: body.mode,
        context: {
          projectIdea: cfg.projectIdea,
          tests: (cfg.tests || []).filter((t) => t.enabled !== false).map((t) => t.command),
          requireHumanReview: Boolean(body.requireHumanReview)
        },
        llmConfig: cfg.llm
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
        const project = requireProject(res, store, body.projectId);
        if (!project) return;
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
    sendJson(res, 200, { ok: true, nightShift: runtime.getNightShiftSnapshot() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/nightshift/start") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      if (runtime.nightShift.running) { sendJson(res, 409, { ok: false, error: "Night shift already running" }); return; }
      runNightShiftLoop(project.id, body.maxTickets || 5);
      sendJson(res, 202, { ok: true, nightShift: runtime.getNightShiftSnapshot() });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/nightshift/stop") {
    runtime.stopNightShift();
    broadcastActiveState(loadStore());
    sendJson(res, 200, { ok: true, nightShift: runtime.getNightShiftSnapshot() });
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
      const rawInputName = String(body.name || "").trim().slice(0, 60);
      const rawFolderInput = body.folderName ? String(body.folderName).trim() : "";
      if (rawFolderInput.includes("..") || rawFolderInput.includes("/") || rawFolderInput.includes("\\")) {
        sendJson(res, 400, { ok: false, error: "Folder name cannot contain path separators or '..'." });
        return;
      }
      if (!rawInputName && !rawFolderInput) {
        sendJson(res, 400, { ok: false, error: "Enter a project name first." });
        return;
      }
      const rawName = (!rawInputName || isDefaultProjectName(rawInputName)) && rawFolderInput
        ? (humanizeFolderName(rawFolderInput) || rawInputName)
        : rawInputName;
      const rawFolder = rawFolderInput || rawName;
      if (rawFolder.includes("..") || rawFolder.includes("/") || rawFolder.includes("\\")) {
        sendJson(res, 400, { ok: false, error: "Folder name cannot contain path separators or '..'." });
        return;
      }
      const safeFolder = slugifyFolderName(rawFolder);
      if (!safeFolder) {
        sendJson(res, 400, { ok: false, error: "Use letters, numbers, dashes, or dots for the project folder name." });
        return;
      }
      const gitCfg = parseGitConfigInput(body.git);
      const { localOnly: gitLocalOnly, remote: gitRemote, branch: gitBranch, remoteUrl: gitRemoteUrl, commitPrefix: gitCommitPrefix } = gitCfg;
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
      const rulesSync = ensureProductionRulesFile(targetDir);
      ensureDesignSpecFile(targetDir, { projectName: rawName, presetId: body.designPreset || "precision-studio", projectIdea: body.projectIdea || "" });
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
        const pol = String(body.humanReviewPolicy);
        project.config.humanReviewPolicy = pol;
        project.config.autonomyMode = deriveAutonomyModeFromPolicy(pol);
      }
      if (body.autoRunQueue !== undefined) project.config.autoRunQueue = Boolean(body.autoRunQueue);
      if (body.endToEndBuild !== undefined) project.config.endToEndBuild = Boolean(body.endToEndBuild);
      if (body.autoRotateContext !== undefined) project.config.autoRotateContext = Boolean(body.autoRotateContext);
      if (body.maxContextTokens !== undefined) project.config.maxContextTokens = clampInt(body.maxContextTokens, 10000, 500000, 140000);
      if (body.maxContextTurns !== undefined) project.config.maxContextTurns = clampInt(body.maxContextTurns, 10, 200, 35);
      if (body.autoMatchSkills !== undefined) project.config.autoMatchSkills = Boolean(body.autoMatchSkills);
      if (body.llm && typeof body.llm === "object") project.config.llm = body.llm;
      store.projects.push(project);
      if (body.select !== false) store.activeProjectId = project.id;
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, gitRemote);
      sendJson(res, 201, { ok: true, repoPath: targetDir, project: summarizeProjects(store).find((p) => p.id === project.id), git, gitWarning, tests: project.config.tests, bootstrap, rulesExists: Boolean(rulesSync.rulesExists), rulesCreated: Boolean(rulesSync.created) });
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

  if (req.method === "POST" && (url.pathname === "/api/projects" || url.pathname === "/api/projects/import")) {
    try {
      const body = await readJsonBody(req);
      const repoPath = body.repoPath ? path.resolve(String(body.repoPath).trim()) : ROOT;
      if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
        sendJson(res, 400, { ok: false, error: `Repository folder not found: ${repoPath}` });
        return;
      }
      const incomingGit = body.git && typeof body.git === "object" ? body.git : {};
      const parsedGit = parseGitConfigInput(incomingGit);
      const gitLocalOnly = parsedGit.localOnly;
      const gitRemote = parsedGit.remote;
      const gitBranch = parsedGit.branch;
      let gitRemoteUrl = parsedGit.remoteUrl;
      const gitCommitPrefix = parsedGit.commitPrefix;
      const preGit = await getGitStatus(repoPath, gitRemote);
      let gitWarning = "";
      if (!gitLocalOnly && gitRemoteUrl) {
        const cfgRes = await configureRemote({ repoPath, remote: gitRemote, remoteUrl: gitRemoteUrl });
        if (!cfgRes.ok) gitWarning = cfgRes.error;
      } else if (!gitLocalOnly && !gitRemoteUrl && preGit.ok && preGit.originUrl) {
        gitRemoteUrl = preGit.originUrl;
      }
      const rulesSync = body.syncRules === false
        ? { ok: true, created: false, rulesExists: fs.existsSync(resolveRulesPath(repoPath)) }
        : ensureProductionRulesFile(repoPath);
      const detected = inspectRepoPackage(repoPath);
      const store = loadStore();
      const smartName = inferProjectName(body.name || body.kitchenName, repoPath);
      const project = createProjectRecord({
        kitchenName: smartName,
        repoPath,
        theme: body.theme || "the-french-laundry",
        projectIdea: body.projectIdea || detected.idea || `Imported repo from ${repoPath}`,
        tests: Array.isArray(body.tests) && body.tests.length > 0 ? body.tests : detected.tests,
        tickets: [],
        shipped: [],
        nextTicketSeq: 1
      });
      syncProjectPackageTests(project);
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
      sendJson(res, 201, {
        ok: true,
        project: summarizeProjects(store).find((p) => p.id === project.id),
        git,
        gitWarning,
        tests: project.config.tests,
        rulesExists: Boolean(rulesSync.rulesExists),
        rulesCreated: Boolean(rulesSync.created)
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const exportProjMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/export$/);
  if (req.method === "GET" && exportProjMatch) {
    const store = loadStore();
    const rawTargetId = decodeURIComponent(exportProjMatch[1]);
    const target = rawTargetId === "active"
      ? getActiveProject(store)
      : store.projects.find((p) => p.id === rawTargetId);
    if (!target) {
      sendJson(res, 404, { ok: false, error: "Project not found" });
      return;
    }
    const rulesDoc = readProductionRules(target.repoPath);
    const snapshot = buildProjectSnapshotExport(target, rulesDoc);
    const fileSlug = slugifyFolderName(target.config?.kitchenName || target.config?.projectName || target.id) || "project";
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="kitchen-snapshot-${fileSlug}.json"`,
      ...SECURITY_HEADERS
    });
    res.end(JSON.stringify(snapshot, null, 2));
    return;
  }

  const bootstrapMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/bootstrap$/);
  if (req.method === "POST" && bootstrapMatch) {
    const store = loadStore();
    const target = store.projects.find((p) => p.id === bootstrapMatch[1]);
    if (!target) { sendJson(res, 404, { ok: false, error: "Project not found" }); return; }
    const report = bootstrapFrameworkIntoRepo(target.repoPath, target.config.projectName);
    const rulesSync = ensureProductionRulesFile(target.repoPath);
    sendJson(res, report.ok ? 200 : 400, { ...report, rulesExists: Boolean(rulesSync.rulesExists) });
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
    const auditHistory = getProjectAuditHistory(target);
    const lastAudit = target.lastAudit || auditHistory[auditHistory.length - 1] || null;
    sendJson(res, 200, {
      ok: true,
      activeProjectId: target.id,
      config: target.config,
      tickets: enrichTicketsForClient(target.tickets),
      shipped: target.shipped,
      lastAudit,
      auditHistory,
      rulesExists: fs.existsSync(resolveRulesPath(target.repoPath)),
      git
    });
    return;
  }

  const deleteProjMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (req.method === "DELETE" && deleteProjMatch) {
    const store = loadStore();
    const idx = store.projects.findIndex((p) => p.id === deleteProjMatch[1]);
    if (idx < 0) { sendJson(res, 404, { ok: false, error: "Project not found" }); return; }
    const [removed] = store.projects.splice(idx, 1);
    runtime.setInitializing(removed.id, false);
    if (store.activeProjectId === removed.id) {
      store.activeProjectId = store.projects[0] ? store.projects[0].id : "";
    }
    saveStore(store);
    broadcastActiveState(store);
    sendJson(res, 200, { ok: true, removedId: removed.id, activeProjectId: store.activeProjectId, projects: summarizeProjects(store) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const next = { ...project.config };
      let gitSyncWarning = "";
      for (const [k, v] of Object.entries(body)) {
        if (!ALLOWED_CONFIG_KEYS.has(k)) continue;
        if (k === "humanReviewPolicy") {
          const pol = String(v);
          if (!ALLOWED_REVIEW_POLICIES.has(pol)) {
            sendJson(res, 400, { ok: false, error: "Invalid humanReviewPolicy." });
            return;
          }
          next.humanReviewPolicy = pol;
          if (!body.autonomyMode) {
            next.autonomyMode = deriveAutonomyModeFromPolicy(pol);
          }
          continue;
        }
        if (k === "autonomyMode") {
          const am = String(v || "").trim().toLowerCase();
          if (!ALLOWED_AUTONOMY_MODES.has(am)) {
            sendJson(res, 400, { ok: false, error: "autonomyMode must be supervised, balanced, or autonomous." });
            return;
          }
          next.autonomyMode = am;
          next.humanReviewPolicy = derivePolicyFromAutonomyMode(am);
          continue;
        }
        if (k === "maxAutoTickets") {
          next.maxAutoTickets = clampInt(v, 1, 20, 5);
          continue;
        }
        if (k === "maxContextTokens") {
          next.maxContextTokens = clampInt(v, 10000, 500000, 140000);
          continue;
        }
        if (k === "maxContextTurns") {
          next.maxContextTurns = clampInt(v, 10, 200, 35);
          continue;
        }
        if (k === "autoRunQueue" || k === "endToEndBuild" || k === "autoRotateContext" || k === "autoMatchSkills" || k === "autoCheckpoint" || k === "autoRightSizeModel") {
          next[k] = Boolean(v);
          continue;
        }
        if (k === "maxTicketBudgetUsd") {
          const n = Number(v);
          next.maxTicketBudgetUsd = Number.isFinite(n) ? Math.max(0, Math.min(500, n)) : 5;
          continue;
        }
        if (k === "maxSessionBudgetUsd") {
          const n = Number(v);
          next.maxSessionBudgetUsd = Number.isFinite(n) ? Math.max(0, Math.min(2000, n)) : 25;
          continue;
        }
        if (k === "ambientSound") {
          const s = String(v || "off").toLowerCase();
          next.ambientSound = ALLOWED_AMBIENT_SOUNDS.has(s) ? s : "off";
          continue;
        }
        if (k === "notifications") {
          next.notifications = normalizeNotificationConfig(v);
          continue;
        }
        if (k === "autopilot") {
          next.autopilot = validateAutopilotPolicy(v);
          continue;
        }
        if (k === "git") {
          if (!v || typeof v !== "object") {
            sendJson(res, 400, { ok: false, error: "git must be an object." });
            return;
          }
          next.git = parseGitConfigInput(v, {
            remote: project.config.git?.remote || "origin",
            branch: project.config.git?.branch || "main",
            commitPrefix: "feat:",
            preserveUrlWhenLocal: true
          });
          if (!next.git.localOnly && next.git.remoteUrl) {
            const cfgRes = await configureRemote({ repoPath: project.repoPath, remote: next.git.remote, remoteUrl: next.git.remoteUrl });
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
            enabled: t?.enabled !== false,
            strict: t?.strict !== false,
            filePath: t?.filePath ? String(t.filePath).slice(0, 120) : "",
            criteria: Array.isArray(t?.criteria) ? t.criteria.slice(0, 12).map((c) => String(c || "").slice(0, 200)) : []
          }));
          continue;
        }
        if (k === "llm") {
          if (!v || typeof v !== "object") {
            sendJson(res, 400, { ok: false, error: "llm must be an object." });
            return;
          }
          const validProviders = new Set(LLM_PROVIDERS.map((p) => p.id));
          if (v.provider !== undefined && !validProviders.has(String(v.provider))) {
            sendJson(res, 400, { ok: false, error: `Invalid llm.provider. Allowed: ${Array.from(validProviders).join(", ")}` });
            return;
          }
          next.llm = { ...(project.config.llm || {}), ...v };
          continue;
        }
        next[k] = v;
      }
      project.config = next;
      project.updatedAt = Date.now();
      const budgetPatch = {};
      if (body.maxContextTokens !== undefined) budgetPatch.maxContextTokens = next.maxContextTokens;
      if (body.maxContextTurns !== undefined) budgetPatch.maxContextTurns = next.maxContextTurns;
      if (body.autoRotateContext !== undefined) budgetPatch.autoRotateContext = next.autoRotateContext;
      const updatedActiveRuns = Object.keys(budgetPatch).length > 0
        ? updateActiveRunBudgets(project.id, budgetPatch)
        : 0;
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, project.config.git?.remote || "origin");
      sendJson(res, 200, { ok: true, config: project.config, git, gitSyncWarning, updatedActiveRuns });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  const initLockMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/initializing$/);
  if (req.method === "POST" && initLockMatch) {
    const body = await readJsonBody(req);
    const pid = decodeURIComponent(initLockMatch[1]);
    runtime.setInitializing(pid, Boolean(body.initializing));
    broadcastActiveState(loadStore());
    sendJson(res, 200, { ok: true, projectId: pid, initializing: runtime.isInitializing(pid) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/run/stop") {
    const body = await readJsonBody(req).catch(() => ({}));
    runtime.stopNightShift();
    let stopped = 0;
    runtime.haltProjectAutoRun(body.projectId);
    if (body.projectId && body.ticketId) {
      if (stopActiveRun(body.projectId, body.ticketId)) stopped = 1;
      runtime.endTicketRun(body.projectId, body.ticketId);
    } else {
      stopped = stopAllActiveRuns();
      runtime.clearRunningTickets();
    }
    const store = loadStore();
    const project = getActiveProject(store, body.projectId);
    if (project) {
      project.tickets.forEach((t) => {
        if (["PLANNING", "RESEARCHING", "BUILDING", "VERIFYING", "WAITING_ANTIGRAVITY", "APPROVAL_NEEDED"].includes(t.status)) {
          if (!body.ticketId || t.id === body.ticketId) {
            t.status = "CHANGES_REQUESTED";
            t.antigravityRunActive = false;
            clearTicketApprovalFields(t);
          }
        }
      });
      project.updatedAt = Date.now();
      saveStore(store);
    }
    broadcast("agent", createEventPayload("orchestrator", "IDLE", "Stopped by user (emergency stop / guardrail).", { layer: "HUMAN_REVIEW", ticketId: body.ticketId || "" }));
    broadcastActiveState(store);
    sendJson(res, 200, { ok: true, stopped });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tests") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    if (!project) {
      sendJson(res, 200, { ok: true, emptyWorkspace: true, added: [], addedCount: 0, tests: [] });
      return;
    }
    const synced = syncProjectPackageTests(project);
    if (synced.added.length > 0) {
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
    }
    sendJson(res, 200, { ok: true, projectId: project.id, added: synced.added, addedCount: synced.added.length, tests: synced.tests });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tests/sync") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId || url.searchParams.get("projectId"));
      if (!project) return;
      const synced = syncProjectPackageTests(project);
      if (synced.added.length > 0) {
        project.updatedAt = Date.now();
        saveStore(store);
        broadcastActiveState(store);
      }
      sendJson(res, 200, { ok: true, projectId: project.id, added: synced.added, addedCount: synced.added.length, tests: synced.tests });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tests/add") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const label = String(body.label || "").trim().slice(0, 80);
      if (!label) { sendJson(res, 400, { ok: false, error: "Enter a test name first." }); return; }
      const strict = body.strict !== false;
      const rawCriteria = Array.isArray(body.criteria)
        ? body.criteria
        : String(body.criteria || "").split("\n");
      const created = createStrictTestFile({
        repoPath: project.repoPath,
        label,
        fileName: body.fileName || "",
        strict,
        criteria: rawCriteria,
        overwrite: Boolean(body.overwrite)
      });
      const defaultCmd = `node --test ${created.relPath}`;
      const cmd = String(body.command || defaultCmd).trim() || defaultCmd;
      const cmdCheck = isAllowedTestCommand(cmd);
      if (!cmdCheck.ok) { sendJson(res, 400, { ok: false, error: cmdCheck.error }); return; }
      const id = slugifyFolderName(label) || `test-${Date.now().toString(36)}`;
      const entry = { id, label, command: cmd, enabled: true, strict, filePath: created.relPath, criteria: created.rules };
      const existingIdx = project.config.tests.findIndex((t) => t.id === id);
      if (existingIdx >= 0) project.config.tests[existingIdx] = entry;
      else project.config.tests.push(entry);
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 201, { ok: true, test: entry, filePath: created.relPath, fullPath: created.fullPath });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/project/runnables") {
    const store = loadStore();
    const project = getActiveProject(store, url.searchParams.get("projectId"));
    if (!project) {
      sendJson(res, 200, { ok: true, emptyWorkspace: true, scripts: [], testFiles: [], entries: [] });
      return;
    }
    sendJson(res, 200, discoverProjectRunnables(project.repoPath));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/project/run") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const kind = String(body.kind || "script").trim();
      const target = String(body.target || "").trim();
      const repoPath = project.repoPath || ROOT;
      let parts = [];
      let label = "";
      let stage = "reviewer";

      if (kind === "all-tests") {
        const files = collectTestFiles(repoPath, "test", 0);
        if (files.length === 0) {
          sendJson(res, 400, { ok: false, error: "No test files found under test/. Add a test first or let the agent create one." });
          return;
        }
        parts = ["node", "--test", ...files];
        label = `node --test (${files.length} file(s))`;
      } else if (kind === "test-file") {
        const chk = isSafeRelFile(repoPath, target, [".mjs", ".js"]);
        if (!chk.ok) { sendJson(res, 400, chk); return; }
        parts = ["node", "--test", chk.rel];
        label = `node --test ${chk.rel}`;
      } else if (kind === "entry") {
        const chk = isSafeRelFile(repoPath, target, [".mjs", ".js"]);
        if (!chk.ok) { sendJson(res, 400, chk); return; }
        parts = ["node", chk.rel];
        label = `node ${chk.rel}`;
        stage = "builder";
      } else {
        if (!/^[A-Za-z0-9:_-]+$/.test(target)) { sendJson(res, 400, { ok: false, error: "Invalid script name." }); return; }
        const runnables = discoverProjectRunnables(repoPath);
        if (!runnables.scripts.some((s) => s.name === target)) {
          sendJson(res, 400, { ok: false, error: `Script '${target}' not found in package.json.` });
          return;
        }
        parts = ["npm", "run", target];
        label = `npm run ${target}`;
        stage = /test|lint|verify|check/i.test(target) ? "reviewer" : "builder";
      }

      broadcast("agent", createEventPayload(stage, "WORKING", `Running ${label}...`, { layer: stage === "reviewer" ? "VERIFICATION" : "STATIC_ANALYSIS" }));
      const started = Date.now();
      try {
        const { stdout, stderr } = await execTestParts(parts, repoPath);
        const durationMs = Date.now() - started;
        broadcast("agent", createEventPayload(stage, "DONE", `${label} passed (${durationMs}ms)`, { layer: stage === "reviewer" ? "VERIFICATION" : "STATIC_ANALYSIS" }));
        sendJson(res, 200, { ok: true, command: label, exitCode: 0, durationMs, stdout: String(stdout || "").slice(-4000), stderr: String(stderr || "").slice(-2000) });
      } catch (err) {
        const durationMs = Date.now() - started;
        broadcast("agent", createEventPayload(stage, "ERROR", `${label} failed (${durationMs}ms)`, { layer: stage === "reviewer" ? "VERIFICATION" : "STATIC_ANALYSIS" }));
        sendJson(res, 200, { ok: false, command: label, exitCode: typeof err.code === "number" ? err.code : 1, durationMs, stdout: String(err.stdout || "").slice(-4000), stderr: String(err.stderr || err.message || "").slice(-2000) });
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tickets") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      if (runtime.isInitializing(project.id) && !body.allowDuringInit) {
        sendJson(res, 409, { ok: false, initializing: true, error: "Project is still initializing. Wait a moment until setup finishes." });
        return;
      }
      const title = String(body.title || "Untitled Task").trim().slice(0, 140);
      if (!title) {
        sendJson(res, 400, { ok: false, error: "Ticket title cannot be empty." });
        return;
      }
      const rawPriority = String(body.priority || "NORMAL").toUpperCase();
      const priority = ALLOWED_PRIORITIES.has(rawPriority) ? rawPriority : "NORMAL";
      const thinkingLevel = normalizeThinkingLevel(body.thinkingLevel, "");
      const id = allocateNextTicketId(project);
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
    });
    return;
  }

  const deleteTicketMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)$/);
  if (req.method === "DELETE" && deleteTicketMatch) {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    if (runtime.isInitializing(project.id)) {
      sendJson(res, 409, { ok: false, initializing: true, error: "Project is still initializing. Wait a moment until setup finishes." });
      return;
    }
    const targetId = decodeURIComponent(deleteTicketMatch[1]);
    const idx = project.tickets.findIndex((t) => t.id === targetId);
    if (idx < 0) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    if (runtime.isTicketRunning(project.id, targetId) || hasActiveRun(project.id, targetId)) {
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

  const cloneTicketMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/clone$/);
  if (req.method === "POST" && cloneTicketMatch) {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId || url.searchParams.get("projectId"));
      if (!project) return;
      if (runtime.isInitializing(project.id)) {
        sendJson(res, 409, { ok: false, initializing: true, error: "Project is still initializing. Wait a moment until setup finishes." });
        return;
      }
      const sourceId = decodeURIComponent(cloneTicketMatch[1]);
      const source = project.tickets.find((t) => t.id === sourceId);
      if (!source) {
        sendJson(res, 404, { ok: false, error: "Ticket not found" });
        return;
      }
      const id = allocateNextTicketId(project);
      const rawTitle = String(body.title !== undefined ? body.title : (source.title || "Untitled Task")).trim().slice(0, 140);
      const rawPriority = String(source.priority || "NORMAL").toUpperCase();
      const cloned = {
        id,
        title: rawTitle || "Untitled Task",
        description: String(source.description || "").trim().slice(0, 4000),
        priority: ALLOWED_PRIORITIES.has(rawPriority) ? rawPriority : "NORMAL",
        thinkingLevel: normalizeThinkingLevel(source.thinkingLevel, ""),
        requireHumanReview: Boolean(source.requireHumanReview),
        status: "QUEUED",
        tests: Array.isArray(source.tests) && source.tests.length > 0
          ? source.tests.slice()
          : (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled !== false).map((t) => t.id),
        comments: [],
        outputs: {},
        clonedFrom: source.id,
        needsApproval: false,
        approvalDetail: "",
        approvalKind: "",
        approvalSummary: "",
        antigravityConversationId: "",
        antigravityRunActive: false,
        liveActivity: "",
        estimatedTokens: 0,
        turnCount: 0,
        chatRotations: 0,
        handoffHistory: [],
        testResults: [],
        testsPassed: [],
        riskReasons: []
      };
      project.tickets.unshift(cloned);
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, 201, { ok: true, projectId: project.id, clonedFrom: source.id, ticket: cloned });
    });
    return;
  }

  const commentMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/comments$/);
  if (req.method === "POST" && commentMatch) {
    try {
      const body = await readJsonBody(req);
      const text = String(body.text || "").trim().slice(0, 2000);
      if (!text) { sendJson(res, 400, { ok: false, error: "Comment text cannot be empty." }); return; }
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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

  const rotateMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/rotate-chat$/);
  if (req.method === "POST" && rotateMatch) {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId || url.searchParams.get("projectId"));
      if (!project) return;
      const ticket = project.tickets.find((t) => t.id === decodeURIComponent(rotateMatch[1]));
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (ticket.status === "SHIPPED") { sendJson(res, 400, { ok: false, error: "Cannot rotate a shipped ticket" }); return; }
      const prevConv = ticket.antigravityConversationId || "";
      const combined = collectCombinedSkillContext(ticket, project, ["orchestrator", "builder", "reviewer"], { compactPointers: true });
      const rotModel = project.config.llm?.agentModels?.orchestrator || project.config.llm?.model || "Gemini Helium (XHigh)";
      const handleRotatedTranscript = createAntigravityTranscriptHandler({ model: rotModel, allIds: combined.ids });
      const rotRes = await rotateTicketConversation({
        project,
        ticket,
        model: rotModel,
        thinkingLevel: ticket.thinkingLevel || project.config.llm?.thinkingLevel || "medium",
        dashboardUrl: `http://127.0.0.1:${activePort}`,
        skillContext: { ids: combined.ids, combinedPrompt: combined.combinedPrompt },
        productionRules: readProductionRules(project.repoPath).content,
        customSummary: body.summary,
        onUpdate: (ev) => handleRotatedTranscript({ ...ev, skillContext: { ids: combined.ids, combinedPrompt: combined.combinedPrompt } })
      });
      if (!rotRes.ok) {
        sendJson(res, 400, { ok: false, error: rotRes.error || "Chat rotation failed" });
        return;
      }
      const freshStore = loadStore();
      const freshProject = requireProject(res, freshStore, project.id);
      if (!freshProject) return;
      const freshTicket = freshProject.tickets.find((t) => t.id === ticket.id);
      if (!freshTicket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      applyTicketRotationOutcome(freshTicket, rotRes, prevConv, [], false);
      freshProject.updatedAt = Date.now();
      saveStore(freshStore);
      broadcast("agent", createEventPayload("orchestrator", "DONE", `Rotated ${freshTicket.id} to fresh chat #${freshTicket.chatRotations} to save tokens`, { layer: "PROSE", ticketId: freshTicket.id }));
      broadcastActiveState(freshStore);
      sendJson(res, 200, { ok: true, ticket: freshTicket, chatRotations: freshTicket.chatRotations, conversationId: rotRes.conversationId || "", archivedPrevious: Boolean(rotRes.archivedPrevious), rotatedOffline: Boolean(rotRes.rotatedOffline), summary: rotRes.summary });
    });
    return;
  }

  const executeMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/execute$/);
  if (req.method === "POST" && executeMatch) {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    if (runtime.isInitializing(project.id)) {
      sendJson(res, 409, { ok: false, initializing: true, error: "Project is still initializing. Wait a moment until setup finishes." });
      return;
    }
    const ticket = project.tickets.find((t) => t.id === executeMatch[1]);
    if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
    if (runtime.isTicketRunning(project.id, ticket.id) || hasActiveRun(project.id, ticket.id)) { sendJson(res, 409, { ok: false, error: "Ticket is already running." }); return; }
    if (project.config.llm?.provider === "antigravity" && !getAntigravityStatus().connected) {
      sendJson(res, 400, {
        ok: false,
        disconnected: true,
        error: "Google Antigravity is offline. Launch Kitchen Dashboard from an Antigravity session (AGY: ON) or switch provider to Practice Mode in Tools -> Setup."
      });
      return;
    }
    runtime.resetAutoRunSession(project.id);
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const ticket = project.tickets.find((t) => t.id === reviewMatch[1]);
      if (!ticket) { sendJson(res, 404, { ok: false, error: "Ticket not found" }); return; }
      if (body.comment) {
        ticket.comments.push({ author: "Human Reviewer", text: String(body.comment).trim().slice(0, 2000), ts: Date.now() });
      }
      if (body.decision === "approve") {
        const wasHumanReview = ticket.status === "HUMAN_REVIEW";
        const feature = shipTicket(store, project, ticket, "Approved (ready to push)");
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Approved ${ticket.id} — shipped to Seating area`, { layer: "HUMAN_REVIEW", model: project.config.llm.model, ticketId: ticket.id }));
        if (wasHumanReview) scheduleAutoRunNext(project.id);
        sendJson(res, 200, { ok: true, ticket, feature });
      } else {
        acknowledgeActiveRunApproval(project.id, ticket.id);
        ticket.status = "CHANGES_REQUESTED";
        clearTicketApprovalFields(ticket);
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
    if (!project) {
      sendJson(res, 200, createEmptyGitStatus());
      return;
    }
    sendJson(res, 200, await getGitStatus(project.repoPath, project.config.git?.remote || "origin"));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/remote") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const gitCfg = parseGitConfigInput(body, {
        remote: project.config.git?.remote || "origin",
        branch: project.config.git?.branch || "main",
        commitPrefix: project.config.git?.commitPrefix || "feat:",
        preserveUrlWhenLocal: true
      });
      let gitWarning = "";
      if (!gitCfg.localOnly && gitCfg.remoteUrl) {
        const cfgRes = await configureRemote({ repoPath: project.repoPath, remote: gitCfg.remote, remoteUrl: gitCfg.remoteUrl });
        if (!cfgRes.ok) gitWarning = cfgRes.error;
      }
      project.config.git = gitCfg;
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      const git = await getGitStatus(project.repoPath, gitCfg.remote);
      sendJson(res, 200, { ok: true, gitConfig: project.config.git, git, gitWarning });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/test") {
    try {
      const body = await readJsonBody(req);
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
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
      const rawCommitMessage = String(body.message || body.commitMessage || "").trim();
      const result = await pushToRemote({
        repoPath: project.repoPath,
        remote: body.remote || project.config.git.remote,
        branch: body.branch || project.config.git.branch,
        remoteUrl: body.remoteUrl !== undefined ? body.remoteUrl : project.config.git.remoteUrl,
        message: rawCommitMessage || `${project.config.git.commitPrefix || "feat:"} update workspace`,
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

  if (req.method === "GET" && url.pathname === "/api/git/diff") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const file = url.searchParams.get("file") || "";
    const summary = await getRepoDiffSummary(project.repoPath);
    const diff = file || !summary.clean ? await getFileDiff(project.repoPath, file) : { ok: true, filePath: file, diff: "", truncated: false, hunksCount: 0 };
    if (!diff.ok && file) {
      sendJson(res, 400, diff);
      return;
    }
    sendJson(res, summary.ok ? 200 : 400, { ok: summary.ok, summary, diff: diff.ok ? diff.diff : "", filePath: file, truncated: Boolean(diff.truncated), hunksCount: Number(diff.hunksCount || 0) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/checkpoints") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const result = await listCheckpoints(project.repoPath);
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/checkpoints") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const result = await createRunCheckpoint(project.repoPath, { ticketId: body.ticketId || "", label: body.label || "" });
      sendJson(res, result.ok ? 201 : 400, result);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/rollback") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const result = await rollbackToCheckpoint(project.repoPath, body.checkpointId || "", { confirm: Boolean(body.confirm) });
      if (result.ok) {
        broadcast("agent", createEventPayload("orchestrator", "DONE", `Rolled back to checkpoint ${result.restoredId}`, { layer: "CODEBASE" }));
        broadcastActiveState(store);
      }
      sendJson(res, result.ok ? 200 : 400, result);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/git/worktrees") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const result = await listTicketWorktrees(project.repoPath);
    sendJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/worktrees") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const result = await createTicketWorktree(project.repoPath, body.ticketId || "", { baseBranch: body.baseBranch || "" });
      sendJson(res, result.ok ? 201 : 400, result);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/worktrees/merge") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const result = await mergeTicketWorktree(project.repoPath, body.ticketId || "", { commitMessage: body.commitMessage || "" });
      sendJson(res, result.ok ? 200 : 400, result);
    });
    return;
  }

  const wtDelMatch = url.pathname.match(/^\/api\/git\/worktrees\/([^/]+)$/);
  if (req.method === "DELETE" && wtDelMatch) {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const deleteBranch = url.searchParams.get("deleteBranch") !== "false";
    const result = await removeTicketWorktree(project.repoPath, decodeURIComponent(wtDelMatch[1]), { deleteBranch });
    sendJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/github/issues") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const label = url.searchParams.get("label") || "";
    const state = url.searchParams.get("state") || "open";
    const limit = clampInt(url.searchParams.get("limit"), 1, 50, 20);
    const result = await listGitHubIssues(project.repoPath, { label, state, limit });
    sendJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/github/issues/import") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      let issues = Array.isArray(body.issues) ? body.issues : null;
      if (!issues) {
        const fetched = await listGitHubIssues(project.repoPath, { label: body.label || "", state: "open", limit: clampInt(body.limit, 1, 30, 15) });
        if (!fetched.ok) {
          sendJson(res, 400, fetched);
          return;
        }
        issues = fetched.issues;
      }
      const existingTitles = new Set(project.tickets.map((t) => String(t.title || "").trim().toLowerCase()));
      const imported = [];
      for (const issue of issues) {
        const title = String(issue?.title || "").trim().slice(0, 140);
        if (!title || existingTitles.has(title.toLowerCase())) continue;
        existingTitles.add(title.toLowerCase());
        const id = allocateNextTicketId(project);
        const desc = [
          String(issue?.body || "").trim().slice(0, 3200),
          issue?.url ? `Source issue: ${String(issue.url)}` : ""
        ].filter(Boolean).join("\n\n");
        const ticket = {
          id,
          title,
          description: desc || title,
          priority: "NORMAL",
          thinkingLevel: "",
          requireHumanReview: false,
          status: "QUEUED",
          tests: (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled !== false).map((t) => t.id),
          comments: issue?.number ? [{ author: "GitHub Sync", text: `Imported from issue #${issue.number}`, ts: Date.now() }] : [],
          outputs: {},
          githubIssueNumber: issue?.number || null,
          githubIssueUrl: issue?.url || ""
        };
        project.tickets.unshift(ticket);
        imported.push(ticket);
      }
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
      sendJson(res, imported.length > 0 ? 201 : 200, { ok: true, importedCount: imported.length, imported });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/github/pr") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const ticket = project.tickets.find((t) => t.id === body.ticketId) || { id: body.ticketId || "WORKSPACE", title: body.title || "Shipped update", outputs: {}, testsPassed: [] };
      const diffSummary = await getRepoDiffSummary(project.repoPath);
      const result = await createPullRequestForTicket(project.repoPath, {
        ticket,
        branch: body.branch || "",
        base: body.base || project.config.git?.branch || "main",
        draft: body.draft !== false,
        diffSummary: diffSummary.ok ? diffSummary : null
      });
      sendJson(res, result.ok ? 201 : 400, result);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/economics") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const econ = summarizeProjectEconomics(project);
    sendJson(res, 200, { ok: true, projectId: project.id, economics: econ });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/economics/recommend") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const provider = String(body.provider || project.config?.llm?.provider || "antigravity");
      const currentModel = String(body.currentModel || project.config?.llm?.model || "");
      const targetTicket = body.ticket || body;
      const foundation = body.isFoundation !== undefined ? Boolean(body.isFoundation) : isFoundationTicket(targetTicket, project);
      const rec = recommendModelForTicket({ ticket: targetTicket, provider, currentModel, isFoundation: foundation });
      sendJson(res, 200, { ok: true, recommendation: rec });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/playbooks") {
    sendJson(res, 200, { ok: true, playbooks: listPlaybooks() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/playbooks") {
    await runJsonRoute(req, res, async (body) => {
      if (body.action === "instantiate" || body.playbookId) {
        const resInst = instantiatePlaybook(body.playbookId || body.id, { subject: body.subject || "", extraNotes: body.extraNotes || "" });
        sendJson(res, resInst.ok ? 200 : 404, resInst);
        return;
      }
      const saved = saveCustomPlaybook(body);
      sendJson(res, saved.ok ? 201 : 400, saved);
    });
    return;
  }

  const pbDelMatch = url.pathname.match(/^\/api\/playbooks\/([^/]+)$/);
  if (req.method === "DELETE" && pbDelMatch) {
    const resDel = deleteCustomPlaybook(decodeURIComponent(pbDelMatch[1]));
    sendJson(res, resDel.ok ? 200 : (resDel.notFound ? 404 : 400), resDel);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/notifications/test") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const cfg = normalizeNotificationConfig(body.config || project?.config?.notifications);
      const result = await sendDesktopNotification({
        eventType: body.eventType || "shipped",
        title: String(body.title || "Kitchen Dashboard"),
        message: String(body.message || "Desktop notifications are ready."),
        config: cfg,
        dryRun: body.dryRun !== false && (process.env.NODE_ENV === "test" || process.env.KITCHEN_DISABLE_NOTIFICATIONS === "1")
      });
      sendJson(res, result.ok ? 200 : 400, result);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/wallboard/tokens") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    sendJson(res, 200, listWallboardTokens(project.id));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/wallboard/token") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const created = createWallboardToken(project.id, {
        label: body.label || "Team Wallboard",
        ttlHours: clampInt(body.ttlHours, 1, 24 * 30, 168)
      });
      if (!created.ok) {
        sendJson(res, 400, created);
        return;
      }
      const shareUrl = `http://127.0.0.1:${activePort}/?view=wallboard&token=${encodeURIComponent(created.token)}`;
      sendJson(res, 201, { ...created, shareUrl });
    });
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/api/wallboard/token") {
    const tokenOrId = url.searchParams.get("id") || url.searchParams.get("token") || "";
    const revoked = revokeWallboardToken(tokenOrId);
    sendJson(res, revoked.ok ? 200 : 404, revoked);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/wallboard/state") {
    const rawToken = url.searchParams.get("token") || "";
    const check = validateWallboardToken(rawToken);
    if (!check.ok) {
      sendJson(res, 401, { ok: false, error: check.error || "Valid wallboard token required." });
      return;
    }
    const store = loadStore();
    const project = store.projects.find((p) => p.id === check.projectId);
    if (!project) {
      sendJson(res, 404, { ok: false, error: "Project not found." });
      return;
    }
    const activeRuns = getAntigravityStatus().activeRuns.filter((r) => r.projectId === project.id);
    const snapshot = buildWallboardSnapshot(project, { activeRuns });
    sendJson(res, 200, { ok: true, wallboard: snapshot });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/companion/radar") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const diff = await getRepoDiffSummary(project.repoPath);
    const cpRes = await listCheckpoints(project.repoPath);
    const sessions = scanExternalBrainSessions({
      limit: 8,
      maxContextTokens: Number(project.config?.llm?.maxContextTokens || 140000),
      maxContextTurns: Number(project.config?.llm?.maxContextTurns || 35)
    });
    const lastGate = lastExpressGates.get(project.id) || null;
    const risk = evaluateWorkingTreeRisk({
      diffSummary: diff.ok ? diff : null,
      checkpointsCount: cpRes.ok ? cpRes.checkpoints.length : 0,
      securityReport: lastGate?.security || null,
      lastAudit: project.lastAudit || null
    });
    sendJson(res, 200, {
      ok: true,
      projectId: project.id,
      diff,
      checkpointsCount: cpRes.ok ? cpRes.checkpoints.length : 0,
      sessions,
      risk,
      lastGate
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/companion/handoff") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = getActiveProject(store, body.projectId);
      const diffSummary = project ? await getRepoDiffSummary(project.repoPath) : null;
      const result = buildCompactHandoffBrief(body.conversationId || "", {
        diffSummary: diffSummary?.ok ? diffSummary : null,
        projectName: project?.config?.kitchenName || project?.config?.projectName || ""
      });
      sendJson(res, result.ok ? 200 : 400, result);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/companion/express-gate") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      broadcast("agent", createEventPayload("reviewer", "WORKING", "Express Ship Gate running on live workspace edits...", { layer: "VERIFICATION" }));
      const diff = await getRepoDiffSummary(project.repoPath);
      let checkpoint = null;
      if (body.autoCheckpoint !== false && diff.ok && !diff.clean) {
        const cpRes = await createRunCheckpoint(project.repoPath, { ticketId: "EXPRESS", label: "Pre-Express-Gate checkpoint" });
        if (cpRes.ok) checkpoint = cpRes.checkpoint;
      }
      const rawSecurity = await scanRepoSecurity(project.repoPath);
      const security = { ...rawSecurity, blocked: rawSecurity.ok === false || Number(rawSecurity.blockingCount || 0) > 0 };
      const tests = [];
      if (body.runTests !== false) {
        const configured = Array.isArray(project.config.tests) ? project.config.tests : DEFAULT_TESTS;
        for (const test of configured.filter((t) => t.enabled !== false)) {
          const check = isAllowedTestCommand(test.command);
          if (!check.ok) {
            tests.push({ id: test.id, label: test.label, command: test.command, ok: false, output: check.error });
            continue;
          }
          try {
            const { stdout, stderr } = await execTestParts(check.parts, project.repoPath || ROOT);
            tests.push({ id: test.id, label: test.label, command: test.command, ok: true, output: String(stdout || stderr || "Passed").trim().slice(-600) });
          } catch (err) {
            tests.push({ id: test.id, label: test.label, command: test.command, ok: false, output: String(err.stderr || err.stdout || err.message).trim().slice(-600) });
          }
        }
      }
      let audit = null;
      if (body.runAudit !== false) {
        const report = await runProductSelfAudit(project.repoPath, { humanReviewPolicy: project.config?.humanReviewPolicy });
        if (report.ok) {
          audit = report;
          recordAuditSnapshot(project, report);
          project.updatedAt = Date.now();
          saveStore(store);
        }
      }
      const blockers = [];
      if (security && security.blocked) blockers.push("security");
      if (tests.some((t) => !t.ok)) blockers.push("tests");
      if (audit && Array.isArray(audit.findings) && audit.findings.some((f) => f && (f.severity === "CRITICAL" || f.severity === "HIGH"))) {
        blockers.push("audit");
      }
      const verdict = blockers.length === 0 ? "READY_TO_SHIP" : "BLOCKED";
      const fixPrompt = buildExpressFixPrompt({
        projectName: project.config.kitchenName || project.config.projectName || "Project",
        gateReport: { security, tests, audit }
      });
      const gateReport = {
        ranAt: Date.now(),
        verdict,
        blockers,
        checkpoint,
        diff,
        security,
        tests,
        audit: audit ? { score: audit.score, grade: audit.grade, highCount: audit.highCount, totalFindings: audit.totalFindings, findings: audit.findings } : null,
        fixPrompt
      };
      lastExpressGates.set(project.id, gateReport);
      broadcast(
        "agent",
        createEventPayload(
          "reviewer",
          verdict === "READY_TO_SHIP" ? "DONE" : "THINKING",
          verdict === "READY_TO_SHIP" ? "Express Gate passed — ready to ship!" : `Express Gate blocked (${blockers.length} issue(s))`,
          { layer: "VERIFICATION" }
        )
      );
      broadcastActiveState(store);
      maybeNotify(
        project,
        verdict === "READY_TO_SHIP" ? "shipped" : "test_failure",
        "Kitchen Express Gate",
        verdict === "READY_TO_SHIP" ? "Express Gate passed — ready to ship." : `Express Gate blocked on: ${blockers.join(", ")}.`
      );
      sendJson(res, 200, { ok: true, ...gateReport });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/autopilot/status") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const payload = await buildAutopilotPayload(project);
    sendJson(res, 200, { ok: true, projectId: project.id, ...payload });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/autopilot/digest") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    const hours = clampInt(url.searchParams.get("hours"), 1, 168, 24);
    const digest = buildMorningShiftDigest(project.id, { windowHours: hours, daemonStatus: autopilotDaemon.getStatus() });
    sendJson(res, 200, { ok: true, digest });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/policy") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const merged = validateAutopilotPolicy({ ...(project.config.autopilot || {}), ...(body.policy || body) });
      project.config.autopilot = merged;
      project.updatedAt = Date.now();
      saveStore(store);
      if (autopilotDaemon.getStatus().projectId === project.id) {
        autopilotDaemon.policy = merged;
        autopilotDaemon.persist();
      }
      broadcastActiveState(store);
      sendJson(res, 200, { ok: true, policy: merged });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/reset-breaker") {
    await runJsonRoute(req, res, async (body) => {
      const resetRes = autopilotDaemon.resetCircuitBreaker(String(body.reason || "manual_reset"));
      let resumed = false;
      if (body.resume === true && resetRes.status?.projectId) {
        const startRes = autopilotDaemon.start(resetRes.status.projectId, resetRes.status.policy);
        resumed = Boolean(startRes.ok);
      }
      broadcastActiveState(loadStore());
      sendJson(res, 200, { ok: true, resumed, status: autopilotDaemon.getStatus() });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/start") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const merged = validateAutopilotPolicy({ ...(project.config.autopilot || {}), ...(body.policy || body) });
      project.config.autopilot = merged;
      project.updatedAt = Date.now();
      saveStore(store);
      const started = autopilotDaemon.start(project.id, merged);
      sendJson(res, started.ok ? 200 : 400, { ...started, policy: merged });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/stop") {
    await runJsonRoute(req, res, async (body) => {
      const stopped = autopilotDaemon.stop(String(body.reason || "manual"));
      sendJson(res, 200, { ...stopped });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/tick") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      if (!autopilotDaemon.getStatus().projectId) {
        autopilotDaemon.projectId = project.id;
        autopilotDaemon.policy = validateAutopilotPolicy({ ...(project.config.autopilot || {}), ...(body.policy || {}) });
      }
      const tickRes = await autopilotDaemon.runSingleTick(Date.now());
      sendJson(res, 200, { ...tickRes, status: autopilotDaemon.getStatus() });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/autopilot/ship-branch") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const ticket = project.tickets.find((t) => t.id === body.ticketId) || {
        id: String(body.ticketId || "TKT-AUTO"),
        title: String(body.title || "Autonomous update")
      };
      const policy = validateAutopilotPolicy({
        ...(project.config.autopilot || {}),
        ...(body.policy || {}),
        autoCommitAndPush: body.autoCommitAndPush !== false
      });
      if (isProtectedBranchName(body.branch || "")) {
        sendJson(res, 400, { ok: false, blocked: true, reasons: ["Protected branch push is forbidden."] });
        return;
      }
      const branchCheck = resolveAutopilotBranch(ticket.id, { prefix: policy.branchPrefix });
      const rawSec = await scanRepoSecurity(project.repoPath);
      const securityReport = { ...rawSec, blocked: rawSec.ok === false || Number(rawSec.blockingCount || 0) > 0 };
      const econ = summarizeProjectEconomics(project);
      const gateCheck = canExecuteAutonomousPush({
        branch: branchCheck,
        securityReport,
        testsPassed: body.testsPassed === true,
        pushesLastHour: autopilotDaemon.getPushesLastHour(),
        maxPushesPerHour: policy.maxPushesPerHour,
        dailySpendUsd: Number(econ.totalEstimatedCostUsd || 0),
        maxDailyBudgetUsd: policy.maxDailyBudgetUsd
      });
      if (!gateCheck.allowed) {
        sendJson(res, 400, { ok: false, blocked: true, branch: branchCheck, reasons: gateCheck.reasons });
        return;
      }
      const shipRes = await runAutonomousShipPipeline({
        repoPath: project.repoPath,
        ticket,
        policy,
        securityReport,
        testsPassed: true,
        remote: body.remote || project.config?.git?.remote || "origin",
        baseBranch: body.baseBranch || project.config?.git?.branch || "main",
        commitPrefix: String(project.config?.git?.commitPrefix || "feat").replace(/:$/, ""),
        pushesLastHour: autopilotDaemon.getPushesLastHour(),
        dailySpendUsd: Number(econ.totalEstimatedCostUsd || 0)
      });
      if (shipRes.ok && shipRes.pushed) autopilotDaemon.recordPush();
      appendAutopilotRunEntry({
        projectId: project.id,
        ticketId: ticket.id,
        title: ticket.title,
        outcome: shipRes.ok ? "SHIPPED" : "BLOCKED",
        attempts: 1,
        healedOnRetry: false,
        branch: shipRes.branch || "",
        commitSha: shipRes.commitSha || "",
        pushed: Boolean(shipRes.pushed),
        prUrl: shipRes.prUrl || "",
        error: shipRes.ok ? "" : (shipRes.reasons || []).join("; ")
      });
      sendJson(res, shipRes.ok ? 200 : 400, { ...shipRes });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/design") {
    const store = loadStore();
    const project = requireProject(res, store, url.searchParams.get("projectId"));
    if (!project) return;
    sendJson(res, 200, { ...readDesignSpec(project.repoPath), presets: DESIGN_PRESETS });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/design") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const content = body.presetId && !body.content
        ? buildDesignMdContent({
          projectName: project.config?.kitchenName || project.config?.projectName || "Project",
          presetId: body.presetId,
          projectIdea: project.config?.projectIdea || "",
          customDirection: body.customDirection || ""
        })
        : String(body.content || "");
      const saved = saveDesignSpec(project.repoPath, content);
      if (saved.ok) {
        broadcast("agent", createEventPayload("orchestrator", "DONE", "Updated DESIGN.md anti-slop tokens", { layer: "PROSE" }));
      }
      sendJson(res, saved.ok ? 200 : 400, { ...saved, presets: DESIGN_PRESETS });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/antislop/scan") {
    await runJsonRoute(req, res, async (body) => {
      const store = loadStore();
      const project = requireProject(res, store, body.projectId);
      if (!project) return;
      const report = scanRepoAntiSlop(project.repoPath);
      sendJson(res, 200, report);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/emit") {
    await runJsonRoute(req, res, async (body) => {
      const payload = createEventPayload(body.agentId, body.state, body.message, body);
      broadcast("agent", payload);
      sendJson(res, 200, { ok: true, clients: runtime.clientCount, payload });
    });
    return;
  }

  res.writeHead(404, SECURITY_HEADERS);
  res.end("Not found");
});

server.on("clientError", (_err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

function deriveRepoSlugFromRemote(remoteUrl) {
  const raw = String(remoteUrl || "").trim();
  const match = raw.match(/github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/i);
  return match ? match[1] : "owner/repo";
}

async function buildAutopilotPayload(project) {
  const policy = validateAutopilotPolicy(project?.config?.autopilot);
  const status = autopilotDaemon.getStatus();
  const repoPath = project?.repoPath || ROOT;
  const repoSlug = deriveRepoSlugFromRemote(project?.config?.git?.remoteUrl || "");
  const baseBranch = project?.config?.git?.branch || "main";
  const branchProtection = generateBranchProtectionGuide({ repoSlug, baseBranch, requiredCheck: "verify" });
  const svcCfg = { repoPath, nodePath: process.execPath, port: activePort || PORT, dataDir: process.env.KITCHEN_DATA_DIR || "" };
  let launchdPlist = "";
  let systemdUnit = "";
  try { launchdPlist = generateLaunchdPlist(svcCfg); } catch { launchdPlist = ""; }
  try { systemdUnit = generateSystemdUnit(svcCfg); } catch { systemdUnit = ""; }
  const [gitStatus, ghEnv] = await Promise.all([
    getGitStatus(repoPath, project?.config?.git?.remote || "origin").catch(() => null),
    getGitHubEnv().catch(() => null)
  ]);
  const preflight = runAutopilotPreflight(project, { gitStatus, ghEnv, repoPath });
  const digest = buildMorningShiftDigest(project?.id || "", { windowHours: 24, daemonStatus: status });
  return {
    status,
    policy,
    preflight,
    digest,
    branchProtection,
    services: { launchdPlist, systemdUnit }
  };
}

const autopilotDaemon = new AutopilotDaemon({
  loadProject: (projectId) => {
    const store = loadStore();
    return store.projects.find((p) => p.id === projectId) || null;
  },
  getDailySpendUsd: (projectId) => compute24hSpendUsd(projectId),
  onPersist: (status) => {
    saveAutopilotRuntimeState(status);
  },
  queueIssues: async (projectId, policy) => {
    const store = loadStore();
    const project = store.projects.find((p) => p.id === projectId);
    if (!project) return { importedCount: 0 };
    const fetched = await listGitHubIssues(project.repoPath, { label: policy.issueLabel || "agent-ready", state: "open", limit: 10 });
    if (!fetched.ok || !Array.isArray(fetched.issues) || fetched.issues.length === 0) return { importedCount: 0 };
    const existing = new Set(project.tickets.map((t) => String(t.title || "").trim().toLowerCase()));
    let importedCount = 0;
    for (const issue of fetched.issues) {
      const title = String(issue?.title || "").trim().slice(0, 140);
      if (!title || existing.has(title.toLowerCase())) continue;
      existing.add(title.toLowerCase());
      const id = allocateNextTicketId(project);
      project.tickets.unshift({
        id,
        title,
        description: [String(issue?.body || "").trim().slice(0, 3200), issue?.url ? `Source issue: ${issue.url}` : ""].filter(Boolean).join("\n\n") || title,
        priority: "NORMAL",
        thinkingLevel: "",
        requireHumanReview: false,
        status: "QUEUED",
        tests: (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled !== false).map((t) => t.id),
        comments: issue?.number ? [{ author: "Autopilot", text: `Polled issue #${issue.number}`, ts: Date.now() }] : [],
        outputs: {},
        githubIssueNumber: issue?.number || null,
        githubIssueUrl: issue?.url || ""
      });
      importedCount += 1;
    }
    if (importedCount > 0) {
      project.updatedAt = Date.now();
      saveStore(store);
      broadcastActiveState(store);
    }
    return { importedCount };
  },
  queueAuditFixes: async (projectId) => {
    const store = loadStore();
    const project = store.projects.find((p) => p.id === projectId);
    if (!project) return { queued: 0 };
    const report = await runProductSelfAudit(project.repoPath, { humanReviewPolicy: project.config?.humanReviewPolicy });
    if (!report.ok) return { queued: 0 };
    const topFinding = (report.findings || []).find((f) => f && (f.severity === "CRITICAL" || f.severity === "HIGH"));
    if (!topFinding) return { queued: 0 };
    const title = `Audit fix: ${String(topFinding.title || "Finding").slice(0, 100)}`;
    if (project.tickets.some((t) => t.title.toLowerCase() === title.toLowerCase())) return { queued: 0 };
    const id = allocateNextTicketId(project);
    project.tickets.unshift({
      id,
      title,
      description: String(topFinding.detail || topFinding.title || "").slice(0, 2000),
      priority: "HIGH",
      thinkingLevel: "",
      requireHumanReview: false,
      status: "QUEUED",
      tests: (project.config.tests || DEFAULT_TESTS).filter((t) => t.enabled !== false).map((t) => t.id),
      comments: [{ author: "Autopilot", text: "Auto-queued from 6D Self-Audit.", ts: Date.now() }],
      outputs: {}
    });
    project.updatedAt = Date.now();
    saveStore(store);
    broadcastActiveState(store);
    return { queued: 1 };
  },
  executeNextTicket: async (projectId, { policy, pushesLastHour, dailySpendUsd }) => {
    const store = loadStore();
    const project = store.projects.find((p) => p.id === projectId);
    if (!project) return { idle: true };
    const ticket = project.tickets.find((t) => t.status === "QUEUED" || t.status === "CHANGES_REQUESTED");
    if (!ticket) return { idle: true };
    const preCp = await createRunCheckpoint(project.repoPath, { ticketId: ticket.id, label: "Autopilot pre-run checkpoint" });
    let rolledBack = false;
    const loopRes = await runSelfHealingTicketLoop({
      maxRetries: policy.maxRetries || 3,
      runAttempt: async ({ attempt, fixPrompt }) => {
        if (attempt > 1 && fixPrompt) {
          const retryStore = loadStore();
          const retryProj = retryStore.projects.find((p) => p.id === projectId);
          const retryTicket = retryProj?.tickets.find((t) => t.id === ticket.id);
          if (retryTicket) {
            retryTicket.status = "QUEUED";
            if (!Array.isArray(retryTicket.comments)) retryTicket.comments = [];
            retryTicket.comments.push({
              author: "Autopilot Retry",
              text: `Autopilot Retry #${attempt}: ${String(fixPrompt).slice(0, 600)}`,
              ts: Date.now()
            });
            saveStore(retryStore);
          }
        }
        return executeTicketPipeline(project.id, ticket.id);
      },
      verifyAttempt: async ({ attemptResult }) => {
        const baseOk = attemptResult?.status === "SHIPPED" || attemptResult?.status === "HUMAN_REVIEW";
        if (!baseOk) {
          return { ok: false, status: attemptResult?.status, error: attemptResult?.error || attemptResult?.status || "failed" };
        }
        const slopReport = scanRepoAntiSlop(project.repoPath);
        if (!slopReport.ok) {
          const detail = slopReport.findings
            .filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH")
            .slice(0, 4)
            .map((f) => `${f.file}:${f.line} ${f.rule}`)
            .join(", ");
          return { ok: false, status: "SLOP_BLOCKED", error: `Anti-slop check blocked: ${detail}` };
        }
        return { ok: true, status: attemptResult?.status, error: "" };
      },
      buildFixPrompt: async ({ verifyResult }) => String(verifyResult?.error || "Verification failed."),
      rollbackCheckpoint: async () => {
        if (preCp.ok && preCp.checkpoint?.id) {
          const rb = await rollbackToCheckpoint(project.repoPath, preCp.checkpoint.id, { confirm: true });
          rolledBack = Boolean(rb.ok);
        }
      }
    });
    const refreshedStore = loadStore();
    const refreshedProject = refreshedStore.projects.find((p) => p.id === projectId);
    const refreshedTicket = refreshedProject?.tickets.find((t) => t.id === ticket.id) || ticket;
    const estCost = Number(refreshedTicket?.estimatedCostUsd || 0);
    if (!loopRes.ok) {
      appendAutopilotRunEntry({
        projectId,
        ticketId: ticket.id,
        title: ticket.title,
        outcome: rolledBack ? "ROLLED_BACK" : "BLOCKED",
        attempts: loopRes.attempts,
        healedOnRetry: false,
        estimatedCostUsd: estCost,
        error: loopRes.lastError || "retries_exhausted"
      });
      return {
        ok: false,
        ticketId: ticket.id,
        status: rolledBack ? "ROLLED_BACK" : "BLOCKED",
        attempts: loopRes.attempts,
        healedOnRetry: false,
        pushed: false,
        error: loopRes.lastError || "retries_exhausted"
      };
    }
    const status = loopRes.outcome?.status || "SHIPPED";
    const healedOnRetry = loopRes.attempts > 1 && status === "SHIPPED";
    if (status === "SHIPPED" && policy.autoCommitAndPush) {
      const rawSec = await scanRepoSecurity(project.repoPath);
      const securityReport = { ...rawSec, blocked: rawSec.ok === false || Number(rawSec.blockingCount || 0) > 0 };
      const shipRes = await runAutonomousShipPipeline({
        repoPath: project.repoPath,
        ticket,
        policy,
        securityReport,
        testsPassed: true,
        remote: project.config?.git?.remote || "origin",
        baseBranch: project.config?.git?.branch || "main",
        commitPrefix: String(project.config?.git?.commitPrefix || "feat").replace(/:$/, ""),
        pushesLastHour,
        dailySpendUsd
      });
      appendAutopilotRunEntry({
        projectId,
        ticketId: ticket.id,
        title: ticket.title,
        outcome: shipRes.ok ? status : "BLOCKED",
        attempts: loopRes.attempts,
        healedOnRetry,
        branch: shipRes.branch || "",
        commitSha: shipRes.commitSha || "",
        pushed: Boolean(shipRes.pushed),
        prUrl: shipRes.prUrl || "",
        estimatedCostUsd: estCost,
        error: shipRes.ok ? "" : (shipRes.reasons || []).join("; ")
      });
      return {
        ok: shipRes.ok,
        ticketId: ticket.id,
        status,
        attempts: loopRes.attempts,
        healedOnRetry,
        pushed: Boolean(shipRes.pushed),
        branch: shipRes.branch || "",
        prUrl: shipRes.prUrl || "",
        error: shipRes.ok ? "" : (shipRes.reasons || []).join("; ")
      };
    }
    appendAutopilotRunEntry({
      projectId,
      ticketId: ticket.id,
      title: ticket.title,
      outcome: status,
      attempts: loopRes.attempts,
      healedOnRetry,
      estimatedCostUsd: estCost
    });
    return { ok: status === "SHIPPED", ticketId: ticket.id, status, attempts: loopRes.attempts, healedOnRetry, pushed: false };
  },
  onEvent: (ev) => {
    broadcast("agent", createEventPayload("orchestrator", ev?.type === "error" ? "ERROR" : "THINKING", `[Autopilot] ${ev?.message || ev?.type || "tick"}`, { layer: "VERIFICATION" }));
  }
});

function shutdown() {
  autopilotDaemon.stop("shutdown");
  runtime.stopNightShift();
  disableMobileCompanion();
  stopAllActiveRuns();
  runtime.closeAllClients();
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

reconcileStartupStore();

if (process.env.NODE_ENV !== "test") {
  const savedAp = loadAutopilotRuntimeState();
  if (savedAp) {
    autopilotDaemon.hydrate(savedAp);
    if (savedAp.running && !savedAp.circuitBroken && savedAp.policy?.autoResumeOnBoot && savedAp.projectId) {
      autopilotDaemon.start(savedAp.projectId, savedAp.policy);
    }
  }
}

server.listen(PORT, "127.0.0.1", () => {
  const addr = server.address();
  activePort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`Kitchen Dashboard listening at http://127.0.0.1:${activePort}/`);
});

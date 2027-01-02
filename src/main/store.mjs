import fs from "node:fs";
import path from "node:path";
import { clampInt, clearTicketApprovalFields, createDefaultConfig } from "../shared/protocol.mjs";
import { atomicWriteJson, resolveKitchenDataDir, safeReadJson } from "./runtime-utils.mjs";

const DATA_DIR = resolveKitchenDataDir();
const STATE_FILE = path.join(DATA_DIR, "workspace-state.json");
const START_EMPTY = /^(?:1|true|yes)$/i.test(String(process.env.KITCHEN_START_EMPTY || "").trim());
const EPHEMERAL_RUN_STATUSES = new Set(["APPROVAL_NEEDED", "WAITING_ANTIGRAVITY", "PLANNING", "RESEARCHING", "BUILDING", "VERIFYING"]);
export const MAX_AUDIT_HISTORY = 20;

const GENERIC_PROJECT_NAMES = new Set([
  "",
  "my project",
  "my project kitchen",
  "untitled",
  "untitled project",
  "new project",
  "project",
  "kitchen",
  "kitchen dashboard"
]);

const KNOWN_VERIFICATION_SCRIPTS = Object.freeze([
  { script: "verify", id: "verify", label: "Full Verification Suite (verify)", command: "npm run verify" },
  { script: "lint:boundaries", id: "boundaries", label: "Import Boundaries & Lint", command: "npm run lint:boundaries" },
  { script: "test:statechart", id: "statechart", label: "State-Chart & Fuzz Tests", command: "npm run test:statechart" },
  { script: "test:runtime", id: "runtime", label: "Runtime UI Verification", command: "npm run test:runtime" },
  { script: "test:e2e", id: "test-e2e", label: "End-to-End Production Tests", command: "npm run test:e2e" },
  { script: "test", id: "test", label: "Unit & Integration Tests (test)", command: "npm test" }
]);

const SECRET_KEY_RE = /(?:^|[_-])(?:api[_-]?key|secret|token|password|passwd|credential|csrf|auth[_-]?token|private[_-]?key|access[_-]?key|refresh[_-]?token|client[_-]?secret|session[_-]?key|bearer|cookie|webhook[_-]?secret)(?:$|[_-])/i;
const CAMEL_SECRET_KEY_RE = /(?:apiKey|secret|token|password|passwd|credential|privateKey|accessKey|secretKey|authKey)$/i;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SECRET_VALUE_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi
]);

export function humanizeFolderName(folderOrPath) {
  const base = path.basename(String(folderOrPath || "").trim());
  if (!base || base === "." || base === path.sep) return "";
  const words = base
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (words.length === 0) return "";
  return words
    .map((w) => (/^[A-Z0-9]{2,5}$/.test(w) ? w : (w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())))
    .join(" ")
    .slice(0, 60);
}

export function isDefaultProjectName(name) {
  const norm = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  return GENERIC_PROJECT_NAMES.has(norm);
}

export function inferProjectName(rawName, repoPath) {
  const trimmed = String(rawName || "").trim().slice(0, 60);
  if (trimmed && !isDefaultProjectName(trimmed)) return trimmed;
  const inferred = humanizeFolderName(repoPath);
  if (inferred) return inferred;
  return isDefaultProjectName(trimmed) ? "" : trimmed;
}

function normalizeTestCommand(cmd) {
  const clean = String(cmd || "").trim().replace(/\s+/g, " ").toLowerCase();
  if (clean === "npm run test") return "npm test";
  return clean;
}

export function discoverPackageVerificationTests(repoPath) {
  const root = path.resolve(repoPath || process.cwd());
  const pkg = safeReadJson(path.join(root, "package.json"), null);
  if (!pkg) return [];
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  const discovered = [];
  const seenScripts = new Set();

  for (const spec of KNOWN_VERIFICATION_SCRIPTS) {
    const body = scripts[spec.script];
    if (typeof body !== "string" || !body.trim()) continue;
    if (/no test specified/i.test(body)) continue;
    seenScripts.add(spec.script);
    discovered.push({
      id: spec.id,
      label: spec.label,
      command: spec.command,
      enabled: true,
      strict: true
    });
  }

  for (const [key, rawBody] of Object.entries(scripts)) {
    if (seenScripts.has(key)) continue;
    if (typeof rawBody !== "string" || !rawBody.trim()) continue;
    if (!/^[A-Za-z0-9:_-]+$/.test(key)) continue;
    if (/watch|dev/i.test(key) || key === "test:all") continue;
    if (/no test specified/i.test(rawBody)) continue;
    if (key.startsWith("test:") || key.startsWith("lint") || key.startsWith("verify:") || key === "typecheck") {
      seenScripts.add(key);
      discovered.push({
        id: key.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 48),
        label: key,
        command: `npm run ${key}`,
        enabled: true,
        strict: true
      });
    }
  }

  return discovered;
}

export function syncProjectPackageTests(project) {
  if (!project) return { added: [], tests: [] };
  if (!project.config || typeof project.config !== "object") {
    project.config = createDefaultConfig();
  }
  const existing = Array.isArray(project.config.tests) ? project.config.tests.slice() : [];
  const discovered = discoverPackageVerificationTests(project.repoPath);
  const existingIds = new Set(existing.map((t) => String(t?.id || "").trim().toLowerCase()).filter(Boolean));
  const existingCmds = new Set(existing.map((t) => normalizeTestCommand(t?.command)).filter(Boolean));
  const added = [];

  for (const item of discovered) {
    const idKey = item.id.toLowerCase();
    const cmdKey = normalizeTestCommand(item.command);
    if (existingIds.has(idKey) || existingCmds.has(cmdKey)) continue;
    const entry = { ...item };
    existing.push(entry);
    existingIds.add(idKey);
    existingCmds.add(cmdKey);
    added.push(entry);
  }

  project.config.tests = existing;
  return { added, tests: existing };
}

export function createAuditSnapshot(report) {
  if (!report || typeof report !== "object") return null;
  const score = Number(report.score);
  if (!Number.isFinite(score)) return null;
  return {
    score: clampInt(score, 0, 100, 0),
    grade: String(report.grade || ""),
    highCount: Math.max(0, Number(report.highCount || 0)),
    totalFindings: Math.max(0, Number(report.totalFindings || 0)),
    dimensions: Array.isArray(report.dimensions)
      ? report.dimensions.map((d) => ({
        id: String(d?.id || ""),
        label: String(d?.label || ""),
        score: clampInt(d?.score, 0, 100, 0)
      }))
      : [],
    auditedAt: Number(report.auditedAt || Date.now())
  };
}

export function recordAuditSnapshot(project, report, maxEntries = MAX_AUDIT_HISTORY) {
  if (!project) return null;
  const snapshot = createAuditSnapshot(report);
  if (!snapshot) return null;
  project.lastAudit = snapshot;
  const history = Array.isArray(project.auditHistory) ? project.auditHistory.slice() : [];
  history.push(snapshot);
  const cap = clampInt(maxEntries, 1, 100, MAX_AUDIT_HISTORY);
  project.auditHistory = history.slice(-cap);
  return snapshot;
}

export function getProjectAuditHistory(project) {
  if (!project) return [];
  if (Array.isArray(project.auditHistory) && project.auditHistory.length > 0) {
    return project.auditHistory.slice(-MAX_AUDIT_HISTORY);
  }
  if (project.lastAudit && typeof project.lastAudit.score === "number") {
    return [project.lastAudit];
  }
  return [];
}

function redactInlineSecrets(rawText) {
  let out = String(rawText);
  out = out.replace(/(https?:[/][/])([^/\s@:]+:[^/\s@]+@)/gi, "$1[REDACTED]@");
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function sanitizeExportValue(value, keyHint = "") {
  const key = String(keyHint || "");
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (key === "apiKeyEnv") {
      const trimmed = value.trim();
      if (!trimmed || ENV_VAR_NAME_RE.test(trimmed)) return trimmed;
      return "[REDACTED]";
    }
    if (key && (SECRET_KEY_RE.test(key) || CAMEL_SECRET_KEY_RE.test(key))) {
      return value.trim() ? "[REDACTED]" : "";
    }
    return redactInlineSecrets(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    if (key && (SECRET_KEY_RE.test(key) || CAMEL_SECRET_KEY_RE.test(key))) {
      return "[REDACTED]";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeExportValue(item, ""));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = sanitizeExportValue(v, k);
    }
    return out;
  }
  return value;
}

export function buildProjectSnapshotExport(project, rulesDoc = null) {
  const auditHistory = getProjectAuditHistory(project);
  const latestAudit = project?.lastAudit || auditHistory[auditHistory.length - 1] || null;
  return {
    ok: true,
    schemaVersion: 1,
    exportedAt: Date.now(),
    sanitized: true,
    project: {
      id: String(project?.id || ""),
      name: String(project?.config?.projectName || "Kitchen Dashboard"),
      kitchenName: String(project?.config?.kitchenName || ""),
      repoPath: String(project?.repoPath || ""),
      lastPhase: String(project?.lastPhase || "STANDBY"),
      nextTicketSeq: Number(project?.nextTicketSeq || 1),
      updatedAt: Number(project?.updatedAt || Date.now()),
      rulesExists: Boolean(rulesDoc?.exists)
    },
    config: sanitizeExportValue(project?.config || {}),
    tickets: sanitizeExportValue(Array.isArray(project?.tickets) ? project.tickets : []),
    shipped: sanitizeExportValue(Array.isArray(project?.shipped) ? project.shipped : []),
    lastAudit: latestAudit ? sanitizeExportValue(latestAudit) : null,
    auditHistory: sanitizeExportValue(auditHistory),
    productionRules: {
      fileName: String(rulesDoc?.fileName || "PRODUCTION_RULES.md"),
      exists: Boolean(rulesDoc?.exists),
      isDefault: Boolean(rulesDoc?.isDefault),
      updatedAt: Number(rulesDoc?.updatedAt || 0),
      content: sanitizeExportValue(String(rulesDoc?.content || ""))
    }
  };
}

function createEmptyStore() {
  return { activeProjectId: "", projects: [] };
}

function createSeedTickets() {
  return [
    {
      id: "TKT-001",
      title: "Fix root-cause timer flicker",
      description: "Synchronize state transitions through shared/protocol.mjs instead of delayed timers.",
      priority: "HIGH",
      requireHumanReview: false,
      status: "QUEUED",
      tests: ["boundaries", "statechart", "runtime"],
      comments: [
        { author: "User", text: "Do not add zero-delay timers; fix the shared transition contract.", ts: Date.now() - 120000 }
      ],
      outputs: {}
    },
    {
      id: "TKT-002",
      title: "Verify human review approval gate",
      description: "Pause flagged tickets at Reviewer / QA until a human approves shipping or requests changes.",
      priority: "HIGH",
      requireHumanReview: true,
      status: "QUEUED",
      tests: ["statechart", "runtime"],
      comments: [
        { author: "User", text: "Route change requests back to Builder with notes.", ts: Date.now() - 60000 }
      ],
      outputs: {}
    }
  ];
}

function createSeedShipped() {
  return [
    {
      id: "TKT-000",
      table: 1,
      title: "Core Pixel Kitchen Visualizer",
      summary: "Crisp 320x180 pixel art scaled 3x with high-DPI Soul Knight style UI and six unique kitchens.",
      model: "simulation-v1",
      testsPassed: ["boundaries", "statechart", "runtime"],
      gitStatus: "Local v5.0",
      shippedAt: Date.now() - 3600000,
      commentsCount: 1
    }
  ];
}

export function createProjectRecord(input = {}) {
  const cfg = createDefaultConfig();
  const id = input.id || `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const resolvedRepoPath = input.repoPath ? path.resolve(String(input.repoPath)) : process.cwd();
  const explicitName = String(input.kitchenName || input.name || "").trim();
  const rawName = input.repoPath
    ? inferProjectName(explicitName, resolvedRepoPath)
    : (isDefaultProjectName(explicitName) ? "" : explicitName);
  const displayName = rawName ? (/kitchen$/i.test(rawName) ? rawName : `${rawName} Kitchen`) : "Kitchen Dashboard";
  const initialHistory = Array.isArray(input.auditHistory)
    ? input.auditHistory.slice(-MAX_AUDIT_HISTORY)
    : (input.lastAudit && typeof input.lastAudit.score === "number" ? [input.lastAudit] : []);
  return {
    id,
    repoPath: resolvedRepoPath,
    config: {
      ...cfg,
      ...(input.config || {}),
      kitchenName: rawName,
      projectName: displayName,
      theme: input.theme || input.config?.theme || cfg.theme,
      projectIdea: input.projectIdea || input.config?.projectIdea || cfg.projectIdea,
      tests: Array.isArray(input.tests) ? input.tests : (input.config?.tests || cfg.tests)
    },
    tickets: Array.isArray(input.tickets) ? input.tickets : [],
    shipped: Array.isArray(input.shipped) ? input.shipped : [],
    lastAudit: input.lastAudit || initialHistory[initialHistory.length - 1] || null,
    auditHistory: initialHistory,
    nextTicketSeq: Number(input.nextTicketSeq || 1),
    lastPhase: "STANDBY",
    updatedAt: Date.now()
  };
}

function createSeedStore() {
  const mainProject = createProjectRecord({
    id: "proj-default",
    kitchenName: "Flagship",
    theme: "eleven-madison-park",
    repoPath: process.cwd(),
    tickets: [],
    shipped: [],
    nextTicketSeq: 1
  });
  return { activeProjectId: mainProject.id, projects: [mainProject] };
}

export function loadStore() {
  if (!fs.existsSync(STATE_FILE)) {
    const initial = START_EMPTY ? createEmptyStore() : createSeedStore();
    saveStore(initial);
    return initial;
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (_err) {
    const backupFile = `${STATE_FILE}.corrupt.${Date.now()}`;
    try { fs.renameSync(STATE_FILE, backupFile); } catch (_e) { }
    const recovered = START_EMPTY ? createEmptyStore() : createSeedStore();
    saveStore(recovered);
    return recovered;
  }

  if (Array.isArray(raw.projects)) {
    if (raw.projects.length === 0) {
      return createEmptyStore();
    }
    const activeId = raw.projects.some((p) => p.id === raw.activeProjectId) ? raw.activeProjectId : raw.projects[0].id;
    return { activeProjectId: activeId, projects: raw.projects };
  }

  const migrated = createProjectRecord({
    id: "proj-default",
    kitchenName: raw.config?.kitchenName || "Flagship",
    repoPath: process.cwd(),
    config: raw.config || createDefaultConfig(),
    tickets: Array.isArray(raw.tickets) ? raw.tickets : createSeedTickets(),
    shipped: Array.isArray(raw.shipped) ? raw.shipped : createSeedShipped(),
    nextTicketSeq: Number(raw.nextTicketSeq || 3)
  });
  const upgraded = { activeProjectId: migrated.id, projects: [migrated] };
  saveStore(upgraded);
  return upgraded;
}

export function getActiveProject(store, projectId) {
  if (!store || !Array.isArray(store.projects) || store.projects.length === 0) return null;
  const id = projectId || store.activeProjectId;
  return store.projects.find((p) => p.id === id) || store.projects[0] || null;
}

export function saveStore(state) {
  atomicWriteJson(STATE_FILE, state);
}

export function reconcileStartupStore() {
  const store = loadStore();
  let cleaned = false;
  for (const project of store.projects || []) {
    const shippedIds = new Set((project.shipped || []).map((f) => f && f.id).filter(Boolean));
    for (const t of project.tickets || []) {
      if (shippedIds.has(t.id) && (t.status !== "SHIPPED" || t.needsApproval || t.antigravityRunActive || t.approvalDetail || t.approvalSummary)) {
        t.status = "SHIPPED";
        clearTicketApprovalFields(t);
        t.antigravityRunActive = false;
        t.liveActivity = "";
        cleaned = true;
        continue;
      }
      if (EPHEMERAL_RUN_STATUSES.has(t.status) || t.needsApproval || t.antigravityRunActive) {
        if (EPHEMERAL_RUN_STATUSES.has(t.status)) t.status = "QUEUED";
        clearTicketApprovalFields(t);
        t.antigravityRunActive = false;
        t.liveActivity = "";
        cleaned = true;
      }
    }
    const hasHumanReview = (project.tickets || []).some((t) => t.status === "HUMAN_REVIEW");
    if (project.lastPhase && project.lastPhase !== "STANDBY" && project.lastPhase !== "COMPLETE") {
      if (project.lastPhase !== "HUMAN_REVIEW" || !hasHumanReview) {
        project.lastPhase = "STANDBY";
        cleaned = true;
      }
    }
  }
  if (cleaned) saveStore(store);
  return { store, cleaned };
}

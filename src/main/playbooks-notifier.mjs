import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { AGENT_IDS, clampInt, normalizeThinkingLevel, slugifyIdentifier } from "../shared/protocol.mjs";
import { atomicWriteJson, resolveKitchenDataDir, safeReadJson, timingSafeStringEqual } from "./runtime-utils.mjs";

const ALLOWED_PRIORITIES = new Set(["LOW", "MEDIUM", "HIGH"]);
const SOUND_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const EVENT_CONFIG_KEYS = Object.freeze({
  human_review: "onHumanReview",
  test_failure: "onTestFailure",
  shipped: "onShipped",
  budget_exceeded: "onBudgetExceeded"
});
const REVIEW_STATUSES = new Set(["HUMAN_REVIEW", "APPROVAL_NEEDED"]);
const TERMINAL_SKIP_STATUSES = new Set(["SHIPPED", "DONE", "CANCELLED"]);
const PUBLIC_SECRET_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi
]);

const OSASCRIPT_NOTIFY_SOURCE = [
  "on run argv",
  "display notification (item 2 of argv) with title (item 1 of argv) sound name (item 3 of argv)",
  "end run"
].join("\n");

const DEFAULT_NOTIFICATION_CONFIG = Object.freeze({
  enabled: true,
  onHumanReview: true,
  onTestFailure: true,
  onShipped: true,
  onBudgetExceeded: true,
  soundName: "Glass",
  minIntervalMs: 3000
});

const notificationCooldowns = new Map();

export const BUILTIN_PLAYBOOKS = Object.freeze([
  Object.freeze({
    id: "bug-fix-tdd",
    name: "Bug Fix (TDD)",
    category: "Reliability",
    description: "Reproduce a defect with a failing test first, fix the root cause without timing band-aids, and verify cleanly.",
    defaultTitlePrefix: "Fix",
    promptTemplate: "Diagnose and fix the root cause of {{subject}}. Write a focused failing test that reproduces the defect before applying the minimal fix. Avoid workarounds or zero-delay timers, then run verification.",
    thinkingLevel: "high",
    priority: "HIGH",
    requireHumanReview: false,
    recommendedSkills: Object.freeze(["diagnosing-bugs", "tdd", "michelin-verify"]),
    builtIn: true
  }),
  Object.freeze({
    id: "new-api-endpoint",
    name: "New API Endpoint",
    category: "Backend",
    description: "Design, implement, validate, and test a new HTTP endpoint respecting strict module boundaries.",
    defaultTitlePrefix: "Add API",
    promptTemplate: "Implement the API endpoint for {{subject}} using shared protocol contracts. Validate inputs, return structured error codes, respect Dune import boundaries, and add unit tests covering happy and invalid paths.",
    thinkingLevel: "medium",
    priority: "MEDIUM",
    requireHumanReview: false,
    recommendedSkills: Object.freeze(["codebase-design", "tdd", "michelin-verify"]),
    builtIn: true
  }),
  Object.freeze({
    id: "ui-unslop-polish",
    name: "UI Unslop & Polish",
    category: "Design",
    description: "Tighten visual hierarchy, spacing, typography, contrast, and responsive overflow without changing core behavior.",
    defaultTitlePrefix: "Polish UI",
    promptTemplate: "Review and polish {{subject}} to remove generic AI styling tells. Tighten spacing, typography, color contrast, and mobile responsiveness while keeping existing interactions working and verified.",
    thinkingLevel: "medium",
    priority: "MEDIUM",
    requireHumanReview: false,
    recommendedSkills: Object.freeze(["unslop", "frontend-design", "color-expert"]),
    builtIn: true
  }),
  Object.freeze({
    id: "security-hardening",
    name: "Security Hardening",
    category: "Security",
    description: "Audit trust boundaries, input validation, secret handling, and injection risks with mandatory human sign-off.",
    defaultTitlePrefix: "Harden",
    promptTemplate: "Harden {{subject}} against injection, auth bypass, path traversal, and secret leakage. Add regression tests for malicious inputs and document residual risk for human review before shipping.",
    thinkingLevel: "high",
    priority: "HIGH",
    requireHumanReview: true,
    recommendedSkills: Object.freeze(["code-review", "tdd", "michelin-verify"]),
    builtIn: true
  }),
  Object.freeze({
    id: "test-coverage-boost",
    name: "Test Coverage Boost",
    category: "Quality",
    description: "Add deterministic unit and boundary tests for under-tested paths and edge cases.",
    defaultTitlePrefix: "Test",
    promptTemplate: "Expand deterministic test coverage for {{subject}}, covering boundary values, error paths, and state transitions. Keep tests isolated with temp directories and verify all checks pass.",
    thinkingLevel: "medium",
    priority: "LOW",
    requireHumanReview: false,
    recommendedSkills: Object.freeze(["tdd", "michelin-verify"]),
    builtIn: true
  }),
  Object.freeze({
    id: "refactor-deep-module",
    name: "Refactor Deep Module",
    category: "Architecture",
    description: "Simplify interfaces and deepen cohesive modules while preserving public behavior and boundary rules.",
    defaultTitlePrefix: "Refactor",
    promptTemplate: "Refactor {{subject}} into cohesive deep modules with a smaller, clearer public interface. Preserve existing behavior, keep zero comments and strict Dune boundaries, and prove parity with tests.",
    thinkingLevel: "high",
    priority: "MEDIUM",
    requireHumanReview: false,
    recommendedSkills: Object.freeze(["codebase-design", "code-review", "michelin-verify"]),
    builtIn: true
  })
]);

const BUILTIN_PLAYBOOK_IDS = new Set(BUILTIN_PLAYBOOKS.map((pb) => pb.id));

function resolvePlaybooksFile(dataDir) {
  const dir = dataDir ? path.resolve(String(dataDir)) : resolveKitchenDataDir();
  return path.join(dir, "playbooks.json");
}

function normalizePriority(raw, fallback = "MEDIUM") {
  const upper = String(raw || "").trim().toUpperCase();
  return ALLOWED_PRIORITIES.has(upper) ? upper : fallback;
}

function normalizeSkills(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean.slice(0, 64));
  }
  return out;
}

function readCustomPlaybooks(dataDir) {
  const raw = safeReadJson(resolvePlaybooksFile(dataDir), []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const id = String(item.id || "").trim();
    if (!id || BUILTIN_PLAYBOOK_IDS.has(id)) return false;
    return typeof item.name === "string" && item.name.trim().length > 0;
  }).map((item) => ({
    id: String(item.id).trim(),
    name: String(item.name).trim(),
    category: String(item.category || "Custom").trim() || "Custom",
    description: String(item.description || "").trim(),
    defaultTitlePrefix: String(item.defaultTitlePrefix || "Task").trim() || "Task",
    promptTemplate: String(item.promptTemplate || "").trim(),
    thinkingLevel: normalizeThinkingLevel(item.thinkingLevel, "medium"),
    priority: normalizePriority(item.priority, "MEDIUM"),
    requireHumanReview: Boolean(item.requireHumanReview),
    recommendedSkills: normalizeSkills(item.recommendedSkills),
    builtIn: false
  }));
}

export function listPlaybooks(dataDir) {
  const builtins = BUILTIN_PLAYBOOKS.map((pb) => ({
    ...pb,
    recommendedSkills: [...pb.recommendedSkills]
  }));
  const custom = readCustomPlaybooks(dataDir);
  return [...builtins, ...custom];
}

export function saveCustomPlaybook(input, dataDir) {
  const src = input && typeof input === "object" ? input : {};
  const name = String(src.name || "").trim();
  const promptTemplate = String(src.promptTemplate || "").trim();
  if (!name) {
    return { ok: false, error: "Playbook name is required." };
  }
  if (!promptTemplate) {
    return { ok: false, error: "Playbook promptTemplate is required." };
  }

  const existing = readCustomPlaybooks(dataDir);
  const existingIds = new Set(existing.map((pb) => pb.id));
  const explicitId = typeof src.id === "string" && src.id.trim()
    ? slugifyIdentifier(src.id, { maxLength: 48 })
    : "";
  let id = explicitId || slugifyIdentifier(name, { maxLength: 48 }) || "custom-playbook";

  if (BUILTIN_PLAYBOOK_IDS.has(id)) {
    const base = `${id.slice(0, 40)}-custom`;
    id = base;
    let suffix = 2;
    while (BUILTIN_PLAYBOOK_IDS.has(id) || existingIds.has(id)) {
      id = `${base.slice(0, 36)}-${suffix}`;
      suffix += 1;
    }
  } else if (!explicitId && existingIds.has(id)) {
    const base = id.slice(0, 42);
    let suffix = 2;
    while (existingIds.has(`${base}-${suffix}`) || BUILTIN_PLAYBOOK_IDS.has(`${base}-${suffix}`)) {
      suffix += 1;
    }
    id = `${base}-${suffix}`;
  }

  const playbook = {
    id,
    name: name.slice(0, 80),
    category: String(src.category || "Custom").trim().slice(0, 40) || "Custom",
    description: String(src.description || "").trim().slice(0, 300),
    defaultTitlePrefix: String(src.defaultTitlePrefix || "Task").trim().slice(0, 40) || "Task",
    promptTemplate,
    thinkingLevel: normalizeThinkingLevel(src.thinkingLevel, "medium"),
    priority: normalizePriority(src.priority, "MEDIUM"),
    requireHumanReview: Boolean(src.requireHumanReview),
    recommendedSkills: normalizeSkills(src.recommendedSkills),
    builtIn: false
  };

  const next = existing.filter((pb) => pb.id !== id);
  next.push(playbook);
  atomicWriteJson(resolvePlaybooksFile(dataDir), next);
  return { ok: true, playbook };
}

export function deleteCustomPlaybook(id, dataDir) {
  const targetId = String(id || "").trim();
  if (!targetId) {
    return { ok: false, error: "Playbook ID is required." };
  }
  if (BUILTIN_PLAYBOOK_IDS.has(targetId)) {
    return { ok: false, error: "Cannot delete built-in playbook." };
  }
  const existing = readCustomPlaybooks(dataDir);
  const next = existing.filter((pb) => pb.id !== targetId);
  if (next.length === existing.length) {
    return { ok: false, notFound: true, error: `Custom playbook "${targetId}" not found.` };
  }
  atomicWriteJson(resolvePlaybooksFile(dataDir), next);
  return { ok: true, deleted: targetId };
}

export function instantiatePlaybook(playbookId, { subject = "", extraNotes = "" } = {}, dataDir) {
  const targetId = String(playbookId || "").trim();
  const playbook = listPlaybooks(dataDir).find((pb) => pb.id === targetId);
  if (!playbook) {
    return { ok: false, error: `Playbook "${targetId}" not found.` };
  }
  const cleanSubject = String(subject || "").trim();
  const cleanExtraNotes = String(extraNotes || "").trim();
  const prefix = String(playbook.defaultTitlePrefix || playbook.name).trim().replace(/:+\s*$/, "");
  const title = cleanSubject ? `${prefix}: ${cleanSubject}` : `${prefix}: ${playbook.name}`;
  const renderedBody = playbook.promptTemplate.replace(/\{\{\s*subject\s*\}\}/g, cleanSubject || "the requested scope");
  const description = cleanExtraNotes
    ? `${renderedBody}\n\nAdditional notes:\n${cleanExtraNotes}`
    : renderedBody;

  return {
    ok: true,
    ticket: {
      title,
      description,
      thinkingLevel: playbook.thinkingLevel,
      priority: playbook.priority,
      requireHumanReview: playbook.requireHumanReview,
      recommendedSkills: [...playbook.recommendedSkills],
      playbookId: playbook.id
    }
  };
}

function sanitizeNotificationText(raw, maxLength) {
  return String(raw || "")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function normalizeNotificationConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const candidateSound = String(src.soundName || "").trim();
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_NOTIFICATION_CONFIG.enabled,
    onHumanReview: typeof src.onHumanReview === "boolean" ? src.onHumanReview : DEFAULT_NOTIFICATION_CONFIG.onHumanReview,
    onTestFailure: typeof src.onTestFailure === "boolean" ? src.onTestFailure : DEFAULT_NOTIFICATION_CONFIG.onTestFailure,
    onShipped: typeof src.onShipped === "boolean" ? src.onShipped : DEFAULT_NOTIFICATION_CONFIG.onShipped,
    onBudgetExceeded: typeof src.onBudgetExceeded === "boolean" ? src.onBudgetExceeded : DEFAULT_NOTIFICATION_CONFIG.onBudgetExceeded,
    soundName: SOUND_NAME_RE.test(candidateSound) ? candidateSound : DEFAULT_NOTIFICATION_CONFIG.soundName,
    minIntervalMs: clampInt(src.minIntervalMs, 0, 60000, DEFAULT_NOTIFICATION_CONFIG.minIntervalMs)
  };
}

export function resetNotificationCooldowns() {
  notificationCooldowns.clear();
}

export function sendDesktopNotification({
  eventType = "",
  title = "",
  message = "",
  config = null,
  dryRun = false,
  platform = process.platform,
  execFileFn = execFile,
  now = Date.now()
} = {}) {
  const cfg = normalizeNotificationConfig(config);
  const safeEvent = String(eventType || "").trim();
  const safeTitle = sanitizeNotificationText(title, 140);
  const safeMsg = sanitizeNotificationText(message, 400);
  const safeSound = cfg.soundName;

  if (!cfg.enabled) {
    return { ok: true, sent: false, skipped: true, reason: "disabled", eventType: safeEvent, platform };
  }

  const eventKey = EVENT_CONFIG_KEYS[safeEvent];
  if (!eventKey) {
    return { ok: true, sent: false, skipped: true, reason: "unknown_event", eventType: safeEvent, platform };
  }
  if (!cfg[eventKey]) {
    return { ok: true, sent: false, skipped: true, reason: "event_filtered", eventType: safeEvent, platform };
  }

  if (cfg.minIntervalMs > 0 && notificationCooldowns.has(safeEvent)) {
    const lastSentAt = notificationCooldowns.get(safeEvent);
    if (now >= lastSentAt && now - lastSentAt < cfg.minIntervalMs) {
      return { ok: true, sent: false, skipped: true, reason: "cooldown", eventType: safeEvent, platform };
    }
  }

  if (dryRun === true) {
    return {
      ok: true,
      sent: false,
      skipped: false,
      dryRun: true,
      title: safeTitle,
      message: safeMsg,
      eventType: safeEvent,
      platform
    };
  }

  let command = "";
  let args = [];
  if (platform === "darwin") {
    command = "osascript";
    args = ["-e", OSASCRIPT_NOTIFY_SOURCE, safeTitle, safeMsg, safeSound];
  } else if (platform === "linux") {
    command = "notify-send";
    args = [safeTitle, safeMsg];
  } else {
    return { ok: true, sent: false, skipped: true, reason: "unsupported_platform", platform };
  }

  const runner = typeof execFileFn === "function" ? execFileFn : execFile;
  let syncError = null;
  try {
    runner(command, args, { timeout: 4000 }, (err) => {
      if (err) syncError = err;
    });
  } catch (err) {
    return {
      ok: false,
      sent: false,
      skipped: false,
      error: err?.message || String(err),
      platform
    };
  }

  if (syncError) {
    return {
      ok: false,
      sent: false,
      skipped: false,
      error: syncError?.message || String(syncError),
      platform
    };
  }

  notificationCooldowns.set(safeEvent, now);
  return { ok: true, sent: true, skipped: false, eventType: safeEvent, platform };
}

function hashWallboardToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken || ""), "utf8").digest("hex");
}

function maskTokenEntry(record) {
  return {
    id: String(record.id || ""),
    projectId: String(record.projectId || ""),
    label: String(record.label || "Team Wallboard"),
    preview: String(record.preview || ""),
    createdAt: Number(record.createdAt || 0),
    expiresAt: Number(record.expiresAt || 0)
  };
}

export class WallboardTokenManager {
  constructor({ dataDir } = {}) {
    this.dataDir = dataDir ? path.resolve(String(dataDir)) : resolveKitchenDataDir();
    this.filePath = path.join(this.dataDir, "wallboard-tokens.json");
  }

  readRecords() {
    const raw = safeReadJson(this.filePath, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => item && typeof item === "object" && typeof item.tokenHash === "string" && item.tokenHash.length > 0);
  }

  writeRecords(records) {
    atomicWriteJson(this.filePath, records);
  }

  createToken(projectId, { label = "Team Wallboard", ttlHours = 168, now = Date.now() } = {}) {
    const cleanProjectId = String(projectId || "").trim();
    if (!cleanProjectId) {
      return { ok: false, error: "projectId is required." };
    }
    const cleanLabel = String(label || "Team Wallboard").trim().slice(0, 80) || "Team Wallboard";
    const hours = clampInt(ttlHours, 1, 24 * 365, 168);
    const token = crypto.randomBytes(24).toString("hex");
    const tokenHash = hashWallboardToken(token);
    const record = {
      id: `wb-${crypto.randomBytes(6).toString("hex")}`,
      projectId: cleanProjectId,
      label: cleanLabel,
      tokenHash,
      preview: `${token.slice(0, 6)}...${token.slice(-4)}`,
      createdAt: Number(now),
      expiresAt: Number(now) + hours * 3600 * 1000
    };
    const records = this.readRecords();
    records.push(record);
    this.writeRecords(records);
    return {
      ok: true,
      token,
      entry: maskTokenEntry(record)
    };
  }

  validateToken(rawToken, now = Date.now()) {
    const candidate = String(rawToken || "").trim();
    if (!candidate) {
      return { ok: false, error: "Wallboard token is required." };
    }
    const candidateHash = hashWallboardToken(candidate);
    const records = this.readRecords();
    let matched = null;
    for (const record of records) {
      if (timingSafeStringEqual(record.tokenHash, candidateHash)) {
        matched = record;
      }
    }
    if (!matched) {
      return { ok: false, error: "Invalid wallboard token." };
    }
    if (Number(now) >= Number(matched.expiresAt || 0)) {
      return { ok: false, error: "Wallboard token has expired." };
    }
    return {
      ok: true,
      projectId: String(matched.projectId || ""),
      entry: maskTokenEntry(matched)
    };
  }

  revokeToken(idOrToken) {
    const target = String(idOrToken || "").trim();
    if (!target) {
      return { ok: false, error: "Token ID or token is required." };
    }
    const targetHash = hashWallboardToken(target);
    const records = this.readRecords();
    const next = records.filter((record) => {
      if (record.id === target) return false;
      if (timingSafeStringEqual(record.tokenHash, targetHash)) return false;
      return true;
    });
    if (next.length === records.length) {
      return { ok: false, error: "Wallboard token not found." };
    }
    this.writeRecords(next);
    return { ok: true, revoked: true };
  }

  listTokens(projectId) {
    const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
    const records = this.readRecords();
    const filtered = cleanProjectId
      ? records.filter((record) => record.projectId === cleanProjectId)
      : records;
    return {
      ok: true,
      tokens: filtered.map(maskTokenEntry)
    };
  }
}

function getDefaultWallboardManager() {
  return new WallboardTokenManager({ dataDir: resolveKitchenDataDir() });
}

export function createWallboardToken(projectId, options) {
  return getDefaultWallboardManager().createToken(projectId, options);
}

export function validateWallboardToken(rawToken, now) {
  return getDefaultWallboardManager().validateToken(rawToken, now);
}

export function revokeWallboardToken(idOrToken) {
  return getDefaultWallboardManager().revokeToken(idOrToken);
}

export function listWallboardTokens(projectId) {
  return getDefaultWallboardManager().listTokens(projectId);
}

function sanitizePublicText(raw) {
  let text = String(raw || "");
  for (const pattern of PUBLIC_SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  return text;
}

function sanitizeAgentStates(rawStates) {
  if (!rawStates || typeof rawStates !== "object" || Array.isArray(rawStates)) {
    return null;
  }
  const out = {};
  for (const agentId of AGENT_IDS) {
    if (!Object.prototype.hasOwnProperty.call(rawStates, agentId)) continue;
    const value = rawStates[agentId];
    if (typeof value === "string") {
      out[agentId] = sanitizePublicText(value);
    } else if (value && typeof value === "object") {
      out[agentId] = {
        state: sanitizePublicText(value.state || "IDLE")
      };
    }
  }
  return out;
}

export function buildWallboardSnapshot(project, { activeRuns = [], agentStates = null } = {}) {
  const tickets = Array.isArray(project?.tickets) ? project.tickets : [];
  const shipped = Array.isArray(project?.shipped) ? project.shipped : [];
  let queued = 0;
  let inProgress = 0;
  let review = 0;
  const shippedIds = new Set();

  for (const item of shipped) {
    if (item && item.id) shippedIds.add(String(item.id));
  }

  let anonymousShippedCount = 0;
  for (const ticket of tickets) {
    const status = String(ticket?.status || "QUEUED").trim().toUpperCase();
    if (status === "QUEUED") {
      queued += 1;
    } else if (REVIEW_STATUSES.has(status)) {
      review += 1;
    } else if (status === "SHIPPED") {
      if (ticket?.id) shippedIds.add(String(ticket.id));
      else anonymousShippedCount += 1;
    } else if (!TERMINAL_SKIP_STATUSES.has(status)) {
      inProgress += 1;
    }
  }

  const shippedCount = Math.max(shipped.length, shippedIds.size + anonymousShippedCount);
  const lastAuditScore = project?.lastAudit && Number.isFinite(Number(project.lastAudit.score))
    ? {
      score: clampInt(project.lastAudit.score, 0, 100, 0),
      grade: sanitizePublicText(project.lastAudit.grade || "")
    }
    : null;

  return {
    projectName: sanitizePublicText(project?.config?.projectName || project?.projectName || "Kitchen Dashboard"),
    kitchenName: sanitizePublicText(project?.config?.kitchenName || project?.kitchenName || ""),
    theme: sanitizePublicText(project?.config?.theme || project?.theme || "eleven-madison-park"),
    lastPhase: sanitizePublicText(project?.lastPhase || "STANDBY"),
    updatedAt: Number(project?.updatedAt || 0),
    stats: {
      total: tickets.length,
      queued,
      inProgress,
      review,
      shipped: shippedCount
    },
    tickets: tickets.map((ticket) => ({
      id: sanitizePublicText(ticket?.id || ""),
      title: sanitizePublicText(ticket?.title || ""),
      status: sanitizePublicText(ticket?.status || "QUEUED"),
      priority: sanitizePublicText(ticket?.priority || "MEDIUM"),
      turnCount: Math.max(0, Number(ticket?.turnCount || 0)),
      estimatedTokens: Math.max(0, Number(ticket?.estimatedTokens || 0))
    })),
    shipped: shipped.map((item, idx) => ({
      table: Number.isFinite(Number(item?.table)) ? Number(item.table) : idx + 1,
      id: sanitizePublicText(item?.id || ""),
      title: sanitizePublicText(item?.title || ""),
      shippedAt: Number(item?.shippedAt || 0)
    })),
    lastAudit: lastAuditScore,
    activeRunCount: Array.isArray(activeRuns) ? activeRuns.length : Math.max(0, Number(activeRuns || 0)),
    agentStates: sanitizeAgentStates(agentStates)
  };
}

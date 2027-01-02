import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clampInt } from "../shared/protocol.mjs";
import { redactInlineSecrets } from "./companion-radar.mjs";
import { atomicWriteJson, resolveKitchenDataDir, safeReadJson } from "./runtime-utils.mjs";

const LEDGER_FILENAME = "autopilot-ledger.jsonl";
const STATE_FILENAME = "autopilot-state.json";
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const HTTP_URL_RE = /^https?:[/][/]/i;
const YAML_FILE_RE = /\.ya?ml$/i;

function resolveDir(dataDir = "") {
  return dataDir ? path.resolve(String(dataDir)) : resolveKitchenDataDir();
}

function cleanText(value, maxLen) {
  return String(value ?? "").trim().slice(0, maxLen);
}

function cleanRedactedText(value, maxLen) {
  return redactInlineSecrets(String(value ?? "")).trim().slice(0, maxLen);
}

function cleanUrl(value, maxLen = 240) {
  const raw = String(value ?? "").trim();
  if (!raw || !HTTP_URL_RE.test(raw)) return "";
  return raw.slice(0, maxLen);
}

function cleanCost(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Number(num.toFixed(4));
}

function hasYamlWorkflow(targetRepo) {
  if (!targetRepo) return false;
  const workflowsDir = path.join(targetRepo, ".github", "workflows");
  try {
    if (!fs.existsSync(workflowsDir) || !fs.statSync(workflowsDir).isDirectory()) return false;
    return fs.readdirSync(workflowsDir).some((name) => YAML_FILE_RE.test(name));
  } catch {
    return false;
  }
}

export function appendAutopilotRunEntry(entry = {}, dataDir = "") {
  const src = entry && typeof entry === "object" ? entry : {};
  const dir = resolveDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, LEDGER_FILENAME);
  const rawTs = src.ts;
  const ts = rawTs !== undefined && rawTs !== null && rawTs !== "" && Number.isFinite(Number(rawTs))
    ? Number(rawTs)
    : Date.now();
  const attempts = clampInt(src.attempts, 1, 10, 1);
  const outcome = cleanText(src.outcome, 40).toUpperCase() || "UNKNOWN";
  const record = {
    id: cleanText(src.id, 120) || `apr-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    ts,
    projectId: cleanText(src.projectId, 80),
    ticketId: cleanText(src.ticketId, 64),
    title: cleanRedactedText(src.title, 160),
    outcome,
    attempts,
    healedOnRetry: Boolean(src.healedOnRetry || (attempts > 1 && outcome === "SHIPPED")),
    branch: cleanText(src.branch, 100),
    commitSha: cleanText(src.commitSha, 64),
    pushed: Boolean(src.pushed),
    prUrl: cleanUrl(src.prUrl, 240),
    estimatedCostUsd: cleanCost(src.estimatedCostUsd),
    error: cleanRedactedText(src.error, 300)
  };
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return { ok: true, entry: record };
}

export function readAutopilotLedger({ projectId = "", sinceMs = 0, limit = 100, dataDir = "" } = {}) {
  const filePath = path.join(resolveDir(dataDir), LEDGER_FILENAME);
  if (!fs.existsSync(filePath)) return [];
  const targetProjectId = String(projectId || "").trim();
  const minTs = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0;
  const maxItems = clampInt(limit, 1, 500, 100);
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const items = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    if (targetProjectId && String(rec.projectId || "") !== targetProjectId) continue;
    if (Number(rec.ts || 0) < minTs) continue;
    items.push(rec);
  }
  items.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  return items.slice(0, maxItems);
}

export function compute24hSpendUsd(projectId = "", { now = Date.now(), dataDir = "" } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const runs = readAutopilotLedger({
    projectId,
    sinceMs: nowMs - DAY_MS,
    limit: 500,
    dataDir
  });
  let sum = 0;
  for (const run of runs) {
    sum += cleanCost(run.estimatedCostUsd);
  }
  return Number(sum.toFixed(4));
}

export function buildMorningShiftDigest(
  projectId = "",
  { now = Date.now(), windowHours = 24, daemonStatus = null, dataDir = "" } = {}
) {
  const hours = clampInt(windowHours, 1, 168, 24);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const sinceMs = nowMs - hours * HOUR_MS;
  const runs = readAutopilotLedger({ projectId, sinceMs, limit: 500, dataDir });
  let shippedCount = 0;
  let healedCount = 0;
  let blockedCount = 0;
  let rolledBackCount = 0;
  let pushedCount = 0;
  let prsOpened = 0;
  let spendSum = 0;
  for (const run of runs) {
    if (run.outcome === "SHIPPED") shippedCount += 1;
    if (run.healedOnRetry) healedCount += 1;
    if (run.outcome === "BLOCKED" || run.outcome === "FAILED") blockedCount += 1;
    if (run.outcome === "ROLLED_BACK") rolledBackCount += 1;
    if (run.pushed) pushedCount += 1;
    if (run.prUrl) prsOpened += 1;
    spendSum += cleanCost(run.estimatedCostUsd);
  }
  const spendWindowUsd = Number(spendSum.toFixed(4));
  const circuitBroken = Boolean(daemonStatus?.circuitBroken);
  const circuitBreakReason = String(daemonStatus?.circuitBreakReason || "");
  const running = Boolean(daemonStatus?.running);
  const nextPollAt = daemonStatus?.nextPollAt ?? null;
  const summaryText = `${hours}h digest: ${shippedCount} shipped (${healedCount} self-healed), ${pushedCount} pushed, ${prsOpened} PR(s), ${blockedCount} blocked, $${spendWindowUsd.toFixed(2)} est.`;
  return {
    ok: true,
    projectId: String(projectId || "").trim(),
    windowHours: hours,
    generatedAt: nowMs,
    totalRuns: runs.length,
    shippedCount,
    healedCount,
    blockedCount,
    rolledBackCount,
    pushedCount,
    prsOpened,
    spendWindowUsd,
    circuitBroken,
    circuitBreakReason,
    running,
    nextPollAt,
    recentRuns: runs.slice(0, 25),
    summaryText
  };
}

export function saveAutopilotRuntimeState(snapshot, dataDir = "") {
  const src = snapshot && typeof snapshot === "object" ? snapshot : {};
  const filePath = path.join(resolveDir(dataDir), STATE_FILENAME);
  const sanitized = {
    running: Boolean(src.running),
    projectId: cleanText(src.projectId, 80),
    policy: src.policy && typeof src.policy === "object" ? { ...src.policy } : null,
    startedAt: src.startedAt ?? null,
    lastTickAt: src.lastTickAt ?? null,
    nextPollAt: src.nextPollAt ?? null,
    ticksCount: clampInt(src.ticksCount, 0, 10000000, 0),
    issuesImported: clampInt(src.issuesImported, 0, 10000000, 0),
    auditFixesQueued: clampInt(src.auditFixesQueued, 0, 10000000, 0),
    ticketsProcessed: clampInt(src.ticketsProcessed, 0, 10000000, 0),
    ticketsShipped: clampInt(src.ticketsShipped, 0, 10000000, 0),
    ticketsFailed: clampInt(src.ticketsFailed, 0, 10000000, 0),
    consecutiveFailures: clampInt(src.consecutiveFailures, 0, 100000, 0),
    circuitBroken: Boolean(src.circuitBroken),
    circuitBreakReason: cleanRedactedText(src.circuitBreakReason, 300),
    lastError: cleanRedactedText(src.lastError, 300),
    pushTimestamps: Array.isArray(src.pushTimestamps)
      ? src.pushTimestamps.filter((n) => Number.isFinite(Number(n))).map((n) => Number(n)).slice(-200)
      : [],
    history: Array.isArray(src.history) ? src.history.slice(-40) : [],
    savedAt: Date.now()
  };
  atomicWriteJson(filePath, sanitized);
  return { ok: true, path: filePath };
}

export function loadAutopilotRuntimeState(dataDir = "") {
  const filePath = path.join(resolveDir(dataDir), STATE_FILENAME);
  return safeReadJson(filePath, null);
}

export function runAutopilotPreflight(project = null, { gitStatus = null, ghEnv = null, repoPath = "" } = {}) {
  const targetRepo = String(repoPath || project?.repoPath || "").trim();
  const gitRepoOk = gitStatus
    ? Boolean(gitStatus.ok && !gitStatus.empty)
    : Boolean(targetRepo && fs.existsSync(path.join(targetRepo, ".git")));
  const remoteUrl = String(gitStatus?.originUrl || project?.config?.git?.remoteUrl || "").trim();
  const remoteOk = Boolean(gitStatus?.hasRemote || remoteUrl);
  const ghOk = Boolean(
    ghEnv?.ghAuthenticated
    || ghEnv?.authenticated
    || ghEnv?.loggedIn
    || (ghEnv?.ok && ghEnv?.authStatus === "authenticated")
  );
  const enabledTests = Array.isArray(project?.config?.tests)
    ? project.config.tests.filter((t) => t && t.enabled !== false)
    : [];
  const testsOk = enabledTests.length > 0;
  const ciOk = hasYamlWorkflow(targetRepo);
  const branchSafetyOk = project?.config?.autopilot?.allowMainPush !== true;

  const checks = [
    {
      id: "git_repo",
      label: "Git repository",
      ok: gitRepoOk,
      severity: "REQUIRED",
      detail: gitRepoOk
        ? "Repository is initialized and ready for branch isolation."
        : "Initialize Git in the target folder before enabling autopilot."
    },
    {
      id: "remote_configured",
      label: "Git remote configured",
      ok: remoteOk,
      severity: "REQUIRED",
      detail: remoteOk
        ? `Remote configured${remoteUrl ? ` (${remoteUrl})` : ""}.`
        : "Configure an origin remote URL to push branches and open PRs."
    },
    {
      id: "gh_authenticated",
      label: "GitHub CLI authenticated",
      ok: ghOk,
      severity: "RECOMMENDED",
      detail: ghOk
        ? "GitHub CLI is signed in for draft PRs and issue imports."
        : "Run gh auth login to enable draft PR creation and issue syncing."
    },
    {
      id: "tests_enabled",
      label: "Verification checks enabled",
      ok: testsOk,
      severity: "REQUIRED",
      detail: testsOk
        ? `${enabledTests.length} verification check(s) enabled.`
        : "Enable at least one verification test command in project config."
    },
    {
      id: "ci_workflow",
      label: "GitHub Actions workflow",
      ok: ciOk,
      severity: "RECOMMENDED",
      detail: ciOk
        ? "Found YAML workflow under .github/workflows."
        : "Add a .github/workflows/*.yml check for remote CI verification."
    },
    {
      id: "branch_safety",
      label: "Protected main branch",
      ok: branchSafetyOk,
      severity: "REQUIRED",
      detail: branchSafetyOk
        ? "Direct pushes to main are blocked by policy."
        : "Disable allowMainPush so autopilot ships via feature branches."
    }
  ];

  const passedCount = checks.filter((c) => c.ok).length;
  const scorePct = Math.round((passedCount / checks.length) * 100);
  const ready = checks.every((c) => c.ok || c.severity !== "REQUIRED");
  return {
    ok: true,
    ready,
    scorePct,
    passedCount,
    totalChecks: checks.length,
    checks
  };
}

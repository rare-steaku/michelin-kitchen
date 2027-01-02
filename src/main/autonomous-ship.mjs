import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { clampInt } from "../shared/protocol.mjs";
import { createPullRequestForTicket } from "./git-ops.mjs";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_BRANCH_PREFIX = "kitchen";
const DEFAULT_TICKET_SLUG = "task";
const DEFAULT_ISSUE_LABEL = "agent-ready";
const SAFE_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const PROTECTED_BRANCHES = Object.freeze([
  "main",
  "master",
  "production",
  "release"
]);

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never"
  };
}

async function defaultRunGit(args, cwd) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    env: gitEnv(),
    maxBuffer: MAX_BUFFER_BYTES
  });
  return {
    stdout: String(stdout || "").trim(),
    stderr: String(stderr || "").trim()
  };
}

function sanitizeSlug(raw, fallback, maxLen = 48) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

function clampBudget(value, min, max, fallback) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return Math.round(clamped * 100) / 100;
}

function normalizeOptionalInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === "" || typeof value === "boolean") {
    return fallback;
  }
  return clampInt(value, min, max, fallback);
}

function sanitizeBranchPrefix(raw) {
  const prefix = sanitizeSlug(raw, DEFAULT_BRANCH_PREFIX, 24);
  if (PROTECTED_BRANCHES.includes(prefix)) {
    return DEFAULT_BRANCH_PREFIX;
  }
  return prefix;
}

export function isProtectedBranchName(branch) {
  if (typeof branch !== "string") return false;
  const normalized = branch.trim().toLowerCase();
  if (!normalized) return false;
  if (PROTECTED_BRANCHES.includes(normalized)) return true;
  if (normalized.startsWith("release/")) return true;
  return false;
}

export function resolveAutopilotBranch(ticketId, { prefix = DEFAULT_BRANCH_PREFIX } = {}) {
  const safePrefix = sanitizeBranchPrefix(prefix);
  const safeTicket = sanitizeSlug(ticketId, DEFAULT_TICKET_SLUG, 48);
  const candidate = `${safePrefix}/${safeTicket}`;
  if (isProtectedBranchName(candidate)) {
    return `${DEFAULT_BRANCH_PREFIX}/${safeTicket}`;
  }
  return candidate;
}

export function validateAutopilotPolicy(raw = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const rawLabel = typeof input.issueLabel === "string"
    ? input.issueLabel.trim().slice(0, 48)
    : "";
  return {
    enabled: Boolean(input.enabled),
    autoCommitAndPush: Boolean(input.autoCommitAndPush),
    autoOpenDraftPr: input.autoOpenDraftPr === undefined ? true : Boolean(input.autoOpenDraftPr),
    allowMainPush: false,
    maxRetries: normalizeOptionalInt(input.maxRetries, 1, 5, 3),
    maxPushesPerHour: normalizeOptionalInt(input.maxPushesPerHour, 1, 30, 6),
    maxDailyBudgetUsd: clampBudget(input.maxDailyBudgetUsd, 0, 500, 15),
    pollIntervalSec: normalizeOptionalInt(input.pollIntervalSec, 30, 3600, 300),
    issueLabel: rawLabel || DEFAULT_ISSUE_LABEL,
    autoQueueAuditFixes: Boolean(input.autoQueueAuditFixes),
    autoResumeOnBoot: Boolean(input.autoResumeOnBoot),
    returnToOriginalBranch: input.returnToOriginalBranch === undefined ? true : Boolean(input.returnToOriginalBranch),
    branchPrefix: sanitizeBranchPrefix(input.branchPrefix),
    quietHoursStart: normalizeOptionalInt(input.quietHoursStart, -1, 23, -1),
    quietHoursEnd: normalizeOptionalInt(input.quietHoursEnd, -1, 23, -1)
  };
}

export function canExecuteAutonomousPush({
  branch,
  securityReport,
  testsPassed,
  pushesLastHour = 0,
  maxPushesPerHour = 6,
  dailySpendUsd = 0,
  maxDailyBudgetUsd = 15
} = {}) {
  const reasons = [];
  if (!branch || isProtectedBranchName(branch)) {
    reasons.push("Target branch is missing or protected.");
  }
  if (
    securityReport &&
    (securityReport.blocked || securityReport.ok === false || Number(securityReport.blockingCount || 0) > 0)
  ) {
    reasons.push("Security scan blocked autonomous push.");
  }
  if (testsPassed !== true) {
    reasons.push("Verification tests did not pass.");
  }
  const pushLimit = Number(maxPushesPerHour ?? 6);
  if (Number.isFinite(pushLimit) && pushLimit > 0 && Number(pushesLastHour || 0) >= pushLimit) {
    reasons.push(`Hourly push limit reached (${Number(pushesLastHour || 0)}/${pushLimit}).`);
  }
  const budgetLimit = Number(maxDailyBudgetUsd ?? 15);
  if (Number.isFinite(budgetLimit) && budgetLimit > 0 && Number(dailySpendUsd || 0) >= budgetLimit) {
    reasons.push(`Daily budget limit reached ($${Number(dailySpendUsd || 0)}/$${budgetLimit}).`);
  }
  return {
    allowed: reasons.length === 0,
    reasons
  };
}

export async function runAutonomousShipPipeline({
  repoPath,
  ticket,
  policy,
  securityReport,
  testsPassed,
  remote = "origin",
  baseBranch = "main",
  commitPrefix = "feat",
  pushesLastHour = 0,
  dailySpendUsd = 0,
  gitDeps
} = {}) {
  const cwd = repoPath || process.cwd();
  const normalizedPolicy = validateAutopilotPolicy(policy);
  const ticketId = String(ticket?.id || DEFAULT_TICKET_SLUG).trim() || DEFAULT_TICKET_SLUG;
  const ticketTitle = String(ticket?.title || "Autonomous update").trim().slice(0, 80) || "Autonomous update";
  const branch = resolveAutopilotBranch(ticketId, { prefix: normalizedPolicy.branchPrefix });
  const gate = canExecuteAutonomousPush({
    branch,
    securityReport,
    testsPassed,
    pushesLastHour,
    maxPushesPerHour: normalizedPolicy.maxPushesPerHour,
    dailySpendUsd,
    maxDailyBudgetUsd: normalizedPolicy.maxDailyBudgetUsd
  });
  if (!gate.allowed) {
    return {
      ok: false,
      blocked: true,
      branch,
      reasons: gate.reasons
    };
  }
  const safeRemote = String(remote || "origin").trim();
  if (!SAFE_REMOTE_RE.test(safeRemote)) {
    return {
      ok: false,
      blocked: true,
      branch,
      reasons: [`Invalid git remote name: ${safeRemote}`]
    };
  }
  const runGit = typeof gitDeps?.runGit === "function"
    ? (args, dir) => gitDeps.runGit(args, dir)
    : defaultRunGit;

  let committed = false;
  let commitSha = "";
  try {
    const current = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    const originalBranch = String(current.stdout || "").trim();
    const maybeRestoreBranch = async () => {
      if (
        !normalizedPolicy.returnToOriginalBranch ||
        !originalBranch ||
        originalBranch === "HEAD" ||
        originalBranch === branch
      ) {
        return "";
      }
      const postStatus = await runGit(["status", "--porcelain"], cwd);
      if (postStatus.stdout.trim()) {
        return "";
      }
      await runGit(["checkout", originalBranch], cwd);
      return originalBranch;
    };
    if (originalBranch !== branch) {
      let exists = false;
      try {
        await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], cwd);
        exists = true;
      } catch (_err) {
        exists = false;
      }
      if (exists) {
        await runGit(["checkout", branch], cwd);
      } else {
        await runGit(["checkout", "-b", branch], cwd);
      }
    }
    const status = await runGit(["status", "--porcelain"], cwd);
    if (status.stdout.length > 0) {
      await runGit(["add", "-A"], cwd);
      const cleanPrefix = String(commitPrefix || "feat").trim().replace(/:$/, "") || "feat";
      const commitMessage = `${cleanPrefix}(${ticketId}): ${ticketTitle}`;
      await runGit(["commit", "-m", commitMessage], cwd);
      committed = true;
    }
    const head = await runGit(["rev-parse", "HEAD"], cwd);
    commitSha = String(head.stdout || "").trim();

    if (normalizedPolicy.autoCommitAndPush === false && gitDeps?.forcePush !== true) {
      const restoredBranch = await maybeRestoreBranch();
      return {
        ok: true,
        committed,
        pushed: false,
        branch,
        restoredBranch,
        commitSha,
        prUrl: "",
        prError: "",
        skippedReason: "autoCommitAndPush disabled"
      };
    }

    if (isProtectedBranchName(branch)) {
      return {
        ok: false,
        blocked: true,
        branch,
        reasons: ["Target branch is protected."]
      };
    }

    await runGit(["push", "-u", safeRemote, branch], cwd);

    let prRes = null;
    if (normalizedPolicy.autoOpenDraftPr !== false) {
      try {
        prRes = typeof gitDeps?.createPr === "function"
          ? await gitDeps.createPr({ repoPath: cwd, ticket, branch, base: baseBranch, draft: true })
          : await createPullRequestForTicket(cwd, { ticket, branch, base: baseBranch, draft: true });
      } catch (err) {
        prRes = { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    const restoredBranch = await maybeRestoreBranch();

    return {
      ok: true,
      committed,
      pushed: true,
      branch,
      restoredBranch,
      commitSha,
      prUrl: prRes && typeof prRes.url === "string" ? prRes.url : "",
      prError: prRes && prRes.ok === false ? String(prRes.error || "") : "",
      skippedReason: ""
    };
  } catch (err) {
    return {
      ok: false,
      blocked: false,
      committed,
      pushed: false,
      branch,
      commitSha,
      prUrl: "",
      prError: "",
      error: String((err && (err.stderr || err.message)) || err)
    };
  }
}

export async function runSelfHealingTicketLoop({
  maxRetries = 3,
  runAttempt,
  verifyAttempt,
  buildFixPrompt,
  rollbackCheckpoint
} = {}) {
  if (typeof runAttempt !== "function") {
    throw new TypeError("runAttempt must be a function");
  }
  if (typeof verifyAttempt !== "function") {
    throw new TypeError("verifyAttempt must be a function");
  }
  const limit = clampInt(maxRetries, 1, 5, 3);
  let fixPrompt = "";
  let lastError = "";
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    const attemptResult = await runAttempt({ attempt, fixPrompt });
    const verifyResult = await verifyAttempt({ attempt, attemptResult });
    if (verifyResult && verifyResult.ok) {
      return {
        ok: true,
        attempts: attempt,
        outcome: verifyResult,
        attemptResult,
        rolledBack: false
      };
    }
    lastError = String((verifyResult && (verifyResult.error || verifyResult.message)) || "Verification failed");
    fixPrompt = typeof buildFixPrompt === "function"
      ? String((await buildFixPrompt({ attempt, attemptResult, verifyResult })) || "")
      : lastError;
  }
  const hasRollback = typeof rollbackCheckpoint === "function";
  if (hasRollback) {
    await rollbackCheckpoint({ attempts: limit, lastError });
  }
  return {
    ok: false,
    exhausted: true,
    attempts: limit,
    rolledBack: hasRollback,
    lastFixPrompt: fixPrompt,
    lastError
  };
}

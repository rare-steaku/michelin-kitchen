import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  PROTECTED_BRANCHES,
  canExecuteAutonomousPush,
  isProtectedBranchName,
  resolveAutopilotBranch,
  runAutonomousShipPipeline,
  runSelfHealingTicketLoop,
  validateAutopilotPolicy
} from "../src/main/autonomous-ship.mjs";

const execFileAsync = promisify(execFile);

async function git(args, cwd) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return String(stdout || "").trim();
}

async function createTempRepoWithBareRemote() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-ship-test-"));
  const bareDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "work");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  await git(["init", "--bare", "-b", "main"], bareDir);
  await git(["init", "-b", "main"], repoDir);
  await git(["config", "user.email", "test@kitchen.local"], repoDir);
  await git(["config", "user.name", "Kitchen Tester"], repoDir);
  await git(["remote", "add", "origin", bareDir], repoDir);

  fs.writeFileSync(path.join(repoDir, "README.md"), "initial\n", "utf8");
  await git(["add", "README.md"], repoDir);
  await git(["commit", "-m", "chore: initial commit"], repoDir);
  await git(["push", "-u", "origin", "main"], repoDir);

  return {
    root,
    bareDir,
    repoDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test("PROTECTED_BRANCHES and isProtectedBranchName enforce branch safety", () => {
  assert.ok(Object.isFrozen(PROTECTED_BRANCHES));
  assert.deepEqual(PROTECTED_BRANCHES, ["main", "master", "production", "release"]);
  assert.equal(isProtectedBranchName("main"), true);
  assert.equal(isProtectedBranchName("MAIN"), true);
  assert.equal(isProtectedBranchName("master"), true);
  assert.equal(isProtectedBranchName("production"), true);
  assert.equal(isProtectedBranchName("release"), true);
  assert.equal(isProtectedBranchName("release/1.0"), true);
  assert.equal(isProtectedBranchName("RELEASE/2027.1"), true);
  assert.equal(isProtectedBranchName("kitchen/tkt-001"), false);
  assert.equal(isProtectedBranchName(""), false);
  assert.equal(isProtectedBranchName("   "), false);
  assert.equal(isProtectedBranchName(null), false);
});

test("resolveAutopilotBranch sanitizes slugs and prevents protected names", () => {
  assert.equal(resolveAutopilotBranch("TKT-001"), "kitchen/tkt-001");
  assert.equal(resolveAutopilotBranch("---Weird_ID!!---"), "kitchen/weird-id");
  assert.equal(resolveAutopilotBranch(""), "kitchen/task");
  assert.equal(resolveAutopilotBranch("TKT-42", { prefix: "  My_Bot!  " }), "my-bot/tkt-42");
  const fromRelease = resolveAutopilotBranch("TKT-99", { prefix: "release" });
  assert.equal(fromRelease, "kitchen/tkt-99");
  assert.equal(isProtectedBranchName(fromRelease), false);
  const fromMain = resolveAutopilotBranch("TKT-100", { prefix: "MAIN" });
  assert.equal(fromMain, "kitchen/tkt-100");
  assert.equal(isProtectedBranchName(fromMain), false);
});

test("validateAutopilotPolicy clamps ranges and hardcodes allowMainPush false", () => {
  const defaults = validateAutopilotPolicy();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.autoCommitAndPush, false);
  assert.equal(defaults.autoOpenDraftPr, true);
  assert.equal(defaults.allowMainPush, false);
  assert.equal(defaults.maxRetries, 3);
  assert.equal(defaults.maxPushesPerHour, 6);
  assert.equal(defaults.maxDailyBudgetUsd, 15);
  assert.equal(defaults.pollIntervalSec, 300);
  assert.equal(defaults.issueLabel, "agent-ready");
  assert.equal(defaults.autoQueueAuditFixes, false);
  assert.equal(defaults.autoResumeOnBoot, false);
  assert.equal(defaults.returnToOriginalBranch, true);
  assert.equal(defaults.branchPrefix, "kitchen");
  assert.equal(defaults.quietHoursStart, -1);
  assert.equal(defaults.quietHoursEnd, -1);

  const clamped = validateAutopilotPolicy({
    enabled: true,
    autoCommitAndPush: true,
    autoOpenDraftPr: false,
    allowMainPush: true,
    maxRetries: 99,
    maxPushesPerHour: 0,
    maxDailyBudgetUsd: 999.999,
    pollIntervalSec: 5,
    issueLabel: "  " + "a".repeat(80),
    autoQueueAuditFixes: true,
    autoResumeOnBoot: true,
    returnToOriginalBranch: false,
    branchPrefix: "RELEASE",
    quietHoursStart: -10,
    quietHoursEnd: 42
  });
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.autoCommitAndPush, true);
  assert.equal(clamped.autoOpenDraftPr, false);
  assert.equal(clamped.allowMainPush, false);
  assert.equal(clamped.maxRetries, 5);
  assert.equal(clamped.maxPushesPerHour, 1);
  assert.equal(clamped.maxDailyBudgetUsd, 500);
  assert.equal(clamped.pollIntervalSec, 30);
  assert.equal(clamped.issueLabel.length, 48);
  assert.equal(clamped.autoQueueAuditFixes, true);
  assert.equal(clamped.autoResumeOnBoot, true);
  assert.equal(clamped.returnToOriginalBranch, false);
  assert.equal(clamped.branchPrefix, "kitchen");
  assert.equal(clamped.quietHoursStart, -1);
  assert.equal(clamped.quietHoursEnd, 23);

  const negBudget = validateAutopilotPolicy({ maxDailyBudgetUsd: -12, quietHoursStart: null, quietHoursEnd: "" });
  assert.equal(negBudget.maxDailyBudgetUsd, 0);
  assert.equal(negBudget.quietHoursStart, -1);
  assert.equal(negBudget.quietHoursEnd, -1);

  const roundedBudget = validateAutopilotPolicy({ maxDailyBudgetUsd: 12.345 });
  assert.equal(roundedBudget.maxDailyBudgetUsd, 12.35);
});

test("canExecuteAutonomousPush blocks every policy violation", () => {
  const ok = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    securityReport: { ok: true, blocked: false, blockingCount: 0 },
    testsPassed: true,
    pushesLastHour: 1,
    maxPushesPerHour: 6,
    dailySpendUsd: 2,
    maxDailyBudgetUsd: 15
  });
  assert.equal(ok.allowed, true);
  assert.deepEqual(ok.reasons, []);

  const missingBranch = canExecuteAutonomousPush({ branch: "", testsPassed: true });
  assert.equal(missingBranch.allowed, false);
  assert.ok(missingBranch.reasons.some((r) => /branch/i.test(r)));

  const protectedBranch = canExecuteAutonomousPush({ branch: "main", testsPassed: true });
  assert.equal(protectedBranch.allowed, false);
  assert.ok(protectedBranch.reasons.some((r) => /protected/i.test(r)));

  const secBlocked = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    securityReport: { blocked: true },
    testsPassed: true
  });
  assert.equal(secBlocked.allowed, false);
  assert.ok(secBlocked.reasons.some((r) => /security/i.test(r)));

  const secNotOk = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    securityReport: { ok: false },
    testsPassed: true
  });
  assert.equal(secNotOk.allowed, false);

  const secCount = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    securityReport: { ok: true, blockingCount: 2 },
    testsPassed: true
  });
  assert.equal(secCount.allowed, false);

  const testsFailed = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    testsPassed: false
  });
  assert.equal(testsFailed.allowed, false);
  assert.ok(testsFailed.reasons.some((r) => /test/i.test(r)));

  const rateLimited = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    testsPassed: true,
    pushesLastHour: 6,
    maxPushesPerHour: 6
  });
  assert.equal(rateLimited.allowed, false);
  assert.ok(rateLimited.reasons.some((r) => /push limit/i.test(r)));

  const rateBypassWhenZero = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    testsPassed: true,
    pushesLastHour: 100,
    maxPushesPerHour: 0
  });
  assert.equal(rateBypassWhenZero.allowed, true);

  const overBudget = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    testsPassed: true,
    dailySpendUsd: 15,
    maxDailyBudgetUsd: 15
  });
  assert.equal(overBudget.allowed, false);
  assert.ok(overBudget.reasons.some((r) => /budget/i.test(r)));

  const budgetZeroDisabled = canExecuteAutonomousPush({
    branch: "kitchen/tkt-001",
    testsPassed: true,
    dailySpendUsd: 50,
    maxDailyBudgetUsd: 0
  });
  assert.equal(budgetZeroDisabled.allowed, true);
});

test("runAutonomousShipPipeline commits and pushes to ticket branch leaving main untouched", async () => {
  const env = await createTempRepoWithBareRemote();
  try {
    const initialMainSha = await git(["rev-parse", "refs/heads/main"], env.bareDir);
    fs.writeFileSync(path.join(env.repoDir, "feature.txt"), "ship me\n", "utf8");
    const mockPrUrl = ["https:", "", "github.com", "example", "kitchen", "pull", "42"].join("/");
    let prCall = null;

    const result = await runAutonomousShipPipeline({
      repoPath: env.repoDir,
      ticket: { id: "TKT-001", title: "Add feature file" },
      policy: {
        enabled: true,
        autoCommitAndPush: true,
        autoOpenDraftPr: true,
        allowMainPush: true
      },
      securityReport: { ok: true, blocked: false, blockingCount: 0 },
      testsPassed: true,
      gitDeps: {
        async createPr(args) {
          prCall = args;
          return { ok: true, url: mockPrUrl };
        }
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.committed, true);
    assert.equal(result.pushed, true);
    assert.equal(result.branch, "kitchen/tkt-001");
    assert.equal(result.restoredBranch, "main");
    assert.match(result.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(result.prUrl, mockPrUrl);
    assert.equal(result.prError, "");
    assert.equal(prCall.branch, "kitchen/tkt-001");
    assert.equal(prCall.base, "main");
    assert.equal(prCall.draft, true);

    const currentBranch = await git(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir);
    assert.equal(currentBranch, "main");

    const remoteMainSha = await git(["rev-parse", "refs/heads/main"], env.bareDir);
    const remoteFeatureSha = await git(["rev-parse", "refs/heads/kitchen/tkt-001"], env.bareDir);
    assert.equal(remoteMainSha, initialMainSha);
    assert.equal(remoteFeatureSha, result.commitSha);
  } finally {
    env.cleanup();
  }
});

test("runAutonomousShipPipeline stays on ticket branch when returnToOriginalBranch is false", async () => {
  const env = await createTempRepoWithBareRemote();
  try {
    fs.writeFileSync(path.join(env.repoDir, "stay.txt"), "keep branch\n", "utf8");
    const result = await runAutonomousShipPipeline({
      repoPath: env.repoDir,
      ticket: { id: "TKT-004", title: "Stay on branch" },
      policy: {
        enabled: true,
        autoCommitAndPush: true,
        autoOpenDraftPr: false,
        returnToOriginalBranch: false
      },
      securityReport: { ok: true, blocked: false, blockingCount: 0 },
      testsPassed: true
    });

    assert.equal(result.ok, true);
    assert.equal(result.committed, true);
    assert.equal(result.pushed, true);
    assert.equal(result.branch, "kitchen/tkt-004");
    assert.equal(result.restoredBranch, "");

    const currentBranch = await git(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir);
    assert.equal(currentBranch, "kitchen/tkt-004");
  } finally {
    env.cleanup();
  }
});

test("runAutonomousShipPipeline skips push when autoCommitAndPush is false", async () => {
  const env = await createTempRepoWithBareRemote();
  try {
    fs.writeFileSync(path.join(env.repoDir, "local-only.txt"), "wait for approval\n", "utf8");
    let prCalled = false;

    const result = await runAutonomousShipPipeline({
      repoPath: env.repoDir,
      ticket: { id: "TKT-002", title: "Local commit only" },
      policy: {
        enabled: true,
        autoCommitAndPush: false,
        autoOpenDraftPr: true
      },
      securityReport: { ok: true, blocked: false, blockingCount: 0 },
      testsPassed: true,
      gitDeps: {
        async createPr() {
          prCalled = true;
          return { ok: true, url: "" };
        }
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.committed, true);
    assert.equal(result.pushed, false);
    assert.equal(result.branch, "kitchen/tkt-002");
    assert.equal(result.restoredBranch, "main");
    assert.match(result.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(result.prUrl, "");
    assert.equal(result.skippedReason, "autoCommitAndPush disabled");
    assert.equal(prCalled, false);

    const currentBranch = await git(["rev-parse", "--abbrev-ref", "HEAD"], env.repoDir);
    assert.equal(currentBranch, "main");

    const refs = await git(["show-ref"], env.bareDir);
    assert.equal(refs.includes("kitchen/tkt-002"), false);
  } finally {
    env.cleanup();
  }
});

test("runAutonomousShipPipeline blocks push when gate fails", async () => {
  const result = await runAutonomousShipPipeline({
    repoPath: os.tmpdir(),
    ticket: { id: "TKT-003", title: "Should block" },
    policy: { autoCommitAndPush: true },
    securityReport: { ok: false, blockingCount: 1 },
    testsPassed: false
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(result.branch, "kitchen/tkt-003");
  assert.ok(result.reasons.length >= 2);
});

test("runSelfHealingTicketLoop succeeds on attempt 2 with prior fixPrompt and no rollback", async () => {
  const seenPrompts = [];
  let rolledBack = false;
  const result = await runSelfHealingTicketLoop({
    maxRetries: 3,
    async runAttempt({ attempt, fixPrompt }) {
      seenPrompts.push({ attempt, fixPrompt });
      return { patch: `attempt-${attempt}` };
    },
    async verifyAttempt({ attempt }) {
      if (attempt === 1) return { ok: false, error: "lint failed on line 10" };
      return { ok: true, summary: "all green" };
    },
    async buildFixPrompt({ attempt, verifyResult }) {
      return `Fix attempt ${attempt}: ${verifyResult.error}`;
    },
    async rollbackCheckpoint() {
      rolledBack = true;
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.rolledBack, false);
  assert.equal(rolledBack, false);
  assert.deepEqual(seenPrompts, [
    { attempt: 1, fixPrompt: "" },
    { attempt: 2, fixPrompt: "Fix attempt 1: lint failed on line 10" }
  ]);
});

test("runSelfHealingTicketLoop exhausts retries at attempt 3 and triggers rollback", async () => {
  let rollbackArgs = null;
  let count = 0;
  const result = await runSelfHealingTicketLoop({
    maxRetries: 3,
    async runAttempt({ attempt }) {
      count += 1;
      return { attempt };
    },
    async verifyAttempt({ attempt }) {
      return { ok: false, error: `failure-${attempt}` };
    },
    async buildFixPrompt({ attempt, verifyResult }) {
      return `retry-after-${attempt}:${verifyResult.error}`;
    },
    async rollbackCheckpoint(info) {
      rollbackArgs = info;
    }
  });

  assert.equal(count, 3);
  assert.equal(result.ok, false);
  assert.equal(result.exhausted, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.rolledBack, true);
  assert.equal(result.lastError, "failure-3");
  assert.equal(result.lastFixPrompt, "retry-after-3:failure-3");
  assert.deepEqual(rollbackArgs, { attempts: 3, lastError: "failure-3" });
});

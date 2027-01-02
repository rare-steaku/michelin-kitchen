import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  appendAutopilotRunEntry,
  buildMorningShiftDigest,
  compute24hSpendUsd,
  loadAutopilotRuntimeState,
  readAutopilotLedger,
  runAutopilotPreflight,
  saveAutopilotRuntimeState
} from "../src/main/autopilot-ledger.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("appendAutopilotRunEntry and readAutopilotLedger filter, sort, redact, and tolerate corrupt lines", (t) => {
  const dataDir = makeTempDir(t, "kitchen-autopilot-ledger-");
  const syntheticOpenAi = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
  const syntheticGh = ["ghp", "1234567890abcdefghij1234567890"].join("_");

  const empty = readAutopilotLedger({ dataDir });
  assert.deepEqual(empty, []);

  const first = appendAutopilotRunEntry({
    id: "apr-1",
    ts: 1000,
    projectId: "alpha",
    ticketId: "T-1",
    title: `Ship auth with ${syntheticOpenAi}`,
    outcome: "shipped",
    attempts: 2,
    branch: "kitchen/t-1",
    commitSha: "abc123",
    pushed: true,
    prUrl: "https://github.com/org/repo/pull/1",
    estimatedCostUsd: 1.23456,
    error: `token leaked ${syntheticGh}`
  }, dataDir);
  assert.equal(first.ok, true);
  assert.equal(first.entry.outcome, "SHIPPED");
  assert.equal(first.entry.attempts, 2);
  assert.equal(first.entry.healedOnRetry, true);
  assert.equal(first.entry.estimatedCostUsd, 1.2346);
  assert.equal(first.entry.title.includes(syntheticOpenAi), false);
  assert.match(first.entry.title, /\[REDACTED\]/);
  assert.equal(first.entry.error.includes(syntheticGh), false);
  assert.match(first.entry.error, /\[REDACTED\]/);

  const badUrl = appendAutopilotRunEntry({
    ts: 2000,
    projectId: "alpha",
    ticketId: "T-2",
    title: "Unsafe URL test",
    outcome: "blocked",
    attempts: 99,
    prUrl: "javascript:alert(1)",
    estimatedCostUsd: -5
  }, dataDir);
  assert.equal(badUrl.entry.prUrl, "");
  assert.equal(badUrl.entry.attempts, 10);
  assert.equal(badUrl.entry.estimatedCostUsd, 0);

  appendAutopilotRunEntry({
    ts: 3000,
    projectId: "beta",
    ticketId: "T-3",
    title: "Other project",
    outcome: "shipped",
    estimatedCostUsd: 2.5
  }, dataDir);

  fs.appendFileSync(path.join(dataDir, "autopilot-ledger.jsonl"), "{corrupt-json\n\n[]\n", "utf8");

  const all = readAutopilotLedger({ dataDir });
  assert.equal(all.length, 3);
  assert.equal(all[0].ticketId, "T-3");
  assert.equal(all[1].ticketId, "T-2");
  assert.equal(all[2].ticketId, "T-1");

  const alphaOnly = readAutopilotLedger({ projectId: "alpha", dataDir });
  assert.equal(alphaOnly.length, 2);
  assert.ok(alphaOnly.every((r) => r.projectId === "alpha"));

  const sinceFiltered = readAutopilotLedger({ projectId: "alpha", sinceMs: 1500, dataDir });
  assert.equal(sinceFiltered.length, 1);
  assert.equal(sinceFiltered[0].ticketId, "T-2");

  const limited = readAutopilotLedger({ limit: 1, dataDir });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].ticketId, "T-3");
});

test("compute24hSpendUsd excludes entries older than 24h", (t) => {
  const dataDir = makeTempDir(t, "kitchen-autopilot-spend-");
  const now = 1798900000000;
  const hour = 3600 * 1000;

  appendAutopilotRunEntry({ ts: now - 25 * hour, projectId: "p1", outcome: "SHIPPED", estimatedCostUsd: 9.5 }, dataDir);
  appendAutopilotRunEntry({ ts: now - 2 * hour, projectId: "p1", outcome: "SHIPPED", estimatedCostUsd: 1.25 }, dataDir);
  appendAutopilotRunEntry({ ts: now - 1 * hour, projectId: "p1", outcome: "BLOCKED", estimatedCostUsd: 0.7525 }, dataDir);
  appendAutopilotRunEntry({ ts: now - 1 * hour, projectId: "p2", outcome: "SHIPPED", estimatedCostUsd: 4.0 }, dataDir);

  assert.equal(compute24hSpendUsd("p1", { now, dataDir }), 2.0025);
  assert.equal(compute24hSpendUsd("", { now, dataDir }), 6.0025);
});

test("buildMorningShiftDigest aggregates outcomes, spend, daemon status, and summaryText", (t) => {
  const dataDir = makeTempDir(t, "kitchen-autopilot-digest-");
  const now = 1798900000000;
  const hour = 3600 * 1000;

  appendAutopilotRunEntry({
    ts: now - 1 * hour,
    projectId: "proj-a",
    ticketId: "A-1",
    outcome: "SHIPPED",
    attempts: 1,
    pushed: true,
    prUrl: "https://github.com/org/repo/pull/10",
    estimatedCostUsd: 1.1
  }, dataDir);
  appendAutopilotRunEntry({
    ts: now - 2 * hour,
    projectId: "proj-a",
    ticketId: "A-2",
    outcome: "SHIPPED",
    attempts: 2,
    pushed: true,
    estimatedCostUsd: 0.9
  }, dataDir);
  appendAutopilotRunEntry({
    ts: now - 3 * hour,
    projectId: "proj-a",
    ticketId: "A-3",
    outcome: "BLOCKED",
    estimatedCostUsd: 0.5
  }, dataDir);
  appendAutopilotRunEntry({
    ts: now - 4 * hour,
    projectId: "proj-a",
    ticketId: "A-4",
    outcome: "FAILED",
    estimatedCostUsd: 0.25
  }, dataDir);
  appendAutopilotRunEntry({
    ts: now - 5 * hour,
    projectId: "proj-a",
    ticketId: "A-5",
    outcome: "ROLLED_BACK",
    estimatedCostUsd: 0.35
  }, dataDir);
  appendAutopilotRunEntry({
    ts: now - 30 * hour,
    projectId: "proj-a",
    ticketId: "A-OLD",
    outcome: "SHIPPED",
    estimatedCostUsd: 5.0
  }, dataDir);

  const digest = buildMorningShiftDigest("proj-a", {
    now,
    windowHours: 24,
    dataDir,
    daemonStatus: {
      running: true,
      circuitBroken: true,
      circuitBreakReason: "Max retries hit",
      nextPollAt: now + 300000
    }
  });

  assert.equal(digest.ok, true);
  assert.equal(digest.projectId, "proj-a");
  assert.equal(digest.windowHours, 24);
  assert.equal(digest.totalRuns, 5);
  assert.equal(digest.shippedCount, 2);
  assert.equal(digest.healedCount, 1);
  assert.equal(digest.blockedCount, 2);
  assert.equal(digest.rolledBackCount, 1);
  assert.equal(digest.pushedCount, 2);
  assert.equal(digest.prsOpened, 1);
  assert.equal(digest.spendWindowUsd, 3.1);
  assert.equal(digest.running, true);
  assert.equal(digest.circuitBroken, true);
  assert.equal(digest.circuitBreakReason, "Max retries hit");
  assert.equal(digest.nextPollAt, now + 300000);
  assert.equal(digest.recentRuns.length, 5);
  assert.equal(
    digest.summaryText,
    "24h digest: 2 shipped (1 self-healed), 2 pushed, 1 PR(s), 2 blocked, $3.10 est."
  );
});

test("saveAutopilotRuntimeState and loadAutopilotRuntimeState round-trip and cap history", (t) => {
  const dataDir = makeTempDir(t, "kitchen-autopilot-state-");
  const syntheticKey = ["sk", "ant", "1234567890abcdefghij1234"].join("-");

  assert.equal(loadAutopilotRuntimeState(dataDir), null);

  const history = Array.from({ length: 50 }, (_, idx) => ({ id: idx + 1 }));
  const saved = saveAutopilotRuntimeState({
    running: true,
    projectId: "demo-proj",
    policy: { maxRetries: 3 },
    startedAt: 100,
    lastTickAt: 200,
    nextPollAt: 300,
    ticksCount: 7,
    issuesImported: 3,
    auditFixesQueued: 2,
    ticketsProcessed: 5,
    ticketsShipped: 4,
    ticketsFailed: 1,
    consecutiveFailures: 1,
    circuitBroken: false,
    circuitBreakReason: "",
    lastError: `auth failed with ${syntheticKey}`,
    pushTimestamps: [100, 200, "bad", 300],
    history
  }, dataDir);
  assert.equal(saved.ok, true);
  assert.ok(fs.existsSync(saved.path));

  const loaded = loadAutopilotRuntimeState(dataDir);
  assert.equal(loaded.running, true);
  assert.equal(loaded.projectId, "demo-proj");
  assert.deepEqual(loaded.policy, { maxRetries: 3 });
  assert.equal(loaded.ticksCount, 7);
  assert.equal(loaded.ticketsShipped, 4);
  assert.equal(loaded.ticketsFailed, 1);
  assert.deepEqual(loaded.pushTimestamps, [100, 200, 300]);
  assert.equal(loaded.history.length, 40);
  assert.equal(loaded.history[0].id, 11);
  assert.equal(loaded.lastError.includes(syntheticKey), false);
  assert.match(loaded.lastError, /\[REDACTED\]/);
  assert.equal(typeof loaded.savedAt, "number");
});

test("runAutopilotPreflight checks full ready repo and reports missing pieces", (t) => {
  const readyRepo = makeTempDir(t, "kitchen-autopilot-preflight-ready-");
  fs.mkdirSync(path.join(readyRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(readyRepo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(readyRepo, ".github", "workflows", "verify.yml"), "name: verify\n", "utf8");

  const readyProject = {
    repoPath: readyRepo,
    config: {
      git: { remoteUrl: "https://github.com/org/repo.git" },
      tests: [{ id: "unit", label: "Unit", command: "npm test", enabled: true }],
      autopilot: { allowMainPush: false }
    }
  };
  const readyRes = runAutopilotPreflight(readyProject, {
    ghEnv: { ok: true, ghAuthenticated: true }
  });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.ready, true);
  assert.equal(readyRes.passedCount, 6);
  assert.equal(readyRes.totalChecks, 6);
  assert.equal(readyRes.scorePct, 100);

  const emptyRepo = makeTempDir(t, "kitchen-autopilot-preflight-empty-");
  const missingRes = runAutopilotPreflight(
    {
      repoPath: emptyRepo,
      config: {
        git: { remoteUrl: "" },
        tests: [{ id: "unit", label: "Unit", command: "npm test", enabled: false }],
        autopilot: { allowMainPush: true }
      }
    },
    {
      gitStatus: { ok: false, empty: true, hasRemote: false, originUrl: "" },
      ghEnv: { ok: true, ghAuthenticated: false }
    }
  );
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.ready, false);
  assert.equal(missingRes.passedCount, 0);
  assert.equal(missingRes.scorePct, 0);
  assert.equal(missingRes.checks.length, 6);

  const recommendedOnly = runAutopilotPreflight(
    {
      repoPath: emptyRepo,
      config: {
        git: { remoteUrl: "https://github.com/org/repo.git" },
        tests: [{ id: "unit", label: "Unit", command: "npm test", enabled: true }],
        autopilot: {}
      }
    },
    {
      gitStatus: { ok: true, empty: false, hasRemote: true, originUrl: "https://github.com/org/repo.git" },
      ghEnv: { ok: true, ghAuthenticated: false }
    }
  );
  assert.equal(recommendedOnly.ready, true);
  assert.equal(recommendedOnly.passedCount, 4);
  assert.equal(recommendedOnly.scorePct, 67);
});

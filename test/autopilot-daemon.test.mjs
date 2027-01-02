import assert from "node:assert/strict";
import { test } from "node:test";
import { AutopilotDaemon, isWithinQuietHours } from "../src/main/autopilot-daemon.mjs";

test("isWithinQuietHours handles disabled, daytime, overnight wrap, equal bounds, and invalid inputs", () => {
  assert.equal(isWithinQuietHours(2, -1, 6), false);
  assert.equal(isWithinQuietHours(2, 23, -1), false);
  assert.equal(isWithinQuietHours(2, -1, -1), false);

  assert.equal(isWithinQuietHours(8, 9, 17), false);
  assert.equal(isWithinQuietHours(9, 9, 17), true);
  assert.equal(isWithinQuietHours(16, 9, 17), true);
  assert.equal(isWithinQuietHours(17, 9, 17), false);

  assert.equal(isWithinQuietHours(22, 23, 6), false);
  assert.equal(isWithinQuietHours(23, 23, 6), true);
  assert.equal(isWithinQuietHours(0, 23, 6), true);
  assert.equal(isWithinQuietHours(5, 23, 6), true);
  assert.equal(isWithinQuietHours(6, 23, 6), false);

  assert.equal(isWithinQuietHours(10, 10, 10), false);
  assert.equal(isWithinQuietHours(Number.NaN, 9, 17), false);
  assert.equal(isWithinQuietHours(10, Number.NaN, 17), false);
  assert.equal(isWithinQuietHours(10, 9, 24), false);
  assert.equal(isWithinQuietHours(-1, 23, 6), true);
  assert.equal(isWithinQuietHours(25, 0, 3), true);
});

test("recordPush and getPushesLastHour enforce a sliding 60-minute window", () => {
  const daemon = new AutopilotDaemon();
  const base = 1798900000000;
  const hourMs = 60 * 60 * 1000;

  assert.equal(daemon.getPushesLastHour(base), 0);
  daemon.recordPush(base);
  daemon.recordPush(base + 15 * 60 * 1000);
  daemon.recordPush(base + 45 * 60 * 1000);
  assert.equal(daemon.getPushesLastHour(base + 45 * 60 * 1000), 3);

  assert.equal(daemon.getPushesLastHour(base + hourMs), 3);
  assert.equal(daemon.getPushesLastHour(base + hourMs + 1), 2);
  assert.equal(daemon.getPushesLastHour(base + hourMs + 15 * 60 * 1000 + 1), 1);
  assert.equal(daemon.getPushesLastHour(base + hourMs + 45 * 60 * 1000 + 1), 0);
});

test("runSingleTick polls issues, queues audit fixes when empty, executes ticket, and tracks shipped pushes", async () => {
  let auditCalls = 0;
  let capturedPolicy = null;
  let capturedExecCtx = null;
  const events = [];

  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-1", tickets: [] }),
    queueIssues: async (_projectId, policy) => {
      capturedPolicy = policy;
      return { importedCount: 2 };
    },
    queueAuditFixes: async () => {
      auditCalls += 1;
      return { queuedCount: 1 };
    },
    executeNextTicket: async (_projectId, ctx) => {
      capturedExecCtx = ctx;
      return { ok: true, status: "SHIPPED", pushed: true, ticketId: "t-101" };
    },
    getDailySpendUsd: async () => 3.5,
    onEvent: (evt) => events.push(evt)
  });

  const startRes = daemon.start("proj-1", {
    pollIntervalSec: 120,
    maxDailyBudgetUsd: 10,
    autoQueueAuditFixes: true,
    issueLabel: "autopilot"
  });
  assert.equal(startRes.ok, true);

  const now = new Date(2027, 0, 2, 12, 0, 0).getTime();
  const res = await daemon.runSingleTick(now);
  daemon.stop("test_done");

  assert.equal(res.ok, true);
  assert.equal(auditCalls, 1);
  assert.equal(capturedPolicy.issueLabel, "autopilot");
  assert.equal(capturedExecCtx.dailySpendUsd, 3.5);
  assert.equal(capturedExecCtx.pushesLastHour, 0);

  const status = daemon.getStatus(now);
  assert.equal(status.ticksCount, 1);
  assert.equal(status.issuesImported, 2);
  assert.equal(status.auditFixesQueued, 1);
  assert.equal(status.ticketsProcessed, 1);
  assert.equal(status.ticketsShipped, 1);
  assert.equal(status.ticketsFailed, 0);
  assert.equal(status.consecutiveFailures, 0);
  assert.equal(status.pushesLastHour, 1);
  assert.ok(events.length >= 3);
});

test("runSingleTick skips audit-fix fallback when queued tickets exist", async () => {
  let auditCalls = 0;
  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-q", tickets: [{ id: "t-1", status: "QUEUED" }] }),
    queueAuditFixes: async () => {
      auditCalls += 1;
      return { queuedCount: 1 };
    },
    executeNextTicket: async () => ({ idle: true })
  });

  daemon.start("proj-q", { autoQueueAuditFixes: true });
  const res = await daemon.runSingleTick(new Date(2027, 0, 2, 14, 0, 0).getTime());
  daemon.stop("test_done");

  assert.equal(res.ok, true);
  assert.equal(res.idle, true);
  assert.equal(auditCalls, 0);
  assert.equal(daemon.getStatus().auditFixesQueued, 0);
  assert.equal(daemon.getStatus().ticketsProcessed, 0);
});

test("daily budget kill switch trips circuit breaker and stops daemon cleanly", async () => {
  let issueCalls = 0;
  let execCalls = 0;
  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-budget", tickets: [] }),
    getDailySpendUsd: async () => 15.25,
    queueIssues: async () => {
      issueCalls += 1;
      return { importedCount: 1 };
    },
    executeNextTicket: async () => {
      execCalls += 1;
      return { ok: true, status: "SHIPPED" };
    }
  });

  daemon.start("proj-budget", { maxDailyBudgetUsd: 15 });
  const res = await daemon.runSingleTick(new Date(2027, 0, 2, 10, 0, 0).getTime());

  assert.equal(res.ok, false);
  assert.equal(res.circuitBroken, true);
  assert.equal(res.reason, "daily_budget_exceeded");
  assert.equal(res.dailySpendUsd, 15.25);
  assert.equal(issueCalls, 0);
  assert.equal(execCalls, 0);

  const status = daemon.getStatus();
  assert.equal(status.running, false);
  assert.equal(status.nextPollAt, null);
  assert.equal(status.timer, undefined);
  assert.equal(daemon.timer, null);
  assert.equal(status.circuitBroken, true);
  assert.equal(status.circuitBreakReason, "daily_budget_exceeded");
});

test("three consecutive failures trip circuit breaker while SHIPPED and HUMAN_REVIEW reset counter", async () => {
  const sequence = [
    { ok: false, status: "FAILED", error: "err-1" },
    { ok: false, status: "FAILED", error: "err-2" },
    { ok: true, status: "SHIPPED", pushed: false },
    { ok: false, status: "FAILED", error: "err-3" },
    { ok: false, status: "HUMAN_REVIEW" },
    { ok: false, status: "FAILED", error: "err-4" },
    { ok: false, status: "FAILED", error: "err-5" },
    { ok: false, status: "FAILED", error: "err-6" }
  ];
  let idx = 0;

  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-fail", tickets: [{ id: "x", status: "QUEUED" }] }),
    executeNextTicket: async () => sequence[idx++]
  });

  daemon.start("proj-fail");
  const base = new Date(2027, 0, 2, 11, 0, 0).getTime();

  await daemon.runSingleTick(base + 1000);
  assert.equal(daemon.getStatus().consecutiveFailures, 1);
  assert.equal(daemon.getStatus().circuitBroken, false);

  await daemon.runSingleTick(base + 2000);
  assert.equal(daemon.getStatus().consecutiveFailures, 2);

  await daemon.runSingleTick(base + 3000);
  assert.equal(daemon.getStatus().consecutiveFailures, 0);
  assert.equal(daemon.getStatus().ticketsShipped, 1);

  await daemon.runSingleTick(base + 4000);
  assert.equal(daemon.getStatus().consecutiveFailures, 1);

  await daemon.runSingleTick(base + 5000);
  assert.equal(daemon.getStatus().consecutiveFailures, 0);
  assert.equal(daemon.getStatus().ticketsFailed, 3);

  await daemon.runSingleTick(base + 6000);
  await daemon.runSingleTick(base + 7000);
  assert.equal(daemon.getStatus().circuitBroken, false);
  assert.equal(daemon.getStatus().running, true);

  await daemon.runSingleTick(base + 8000);
  const status = daemon.getStatus();
  assert.equal(status.circuitBroken, true);
  assert.equal(status.circuitBreakReason, "consecutive_failures");
  assert.equal(status.running, false);
  assert.equal(status.lastError, "err-6");
  assert.equal(status.consecutiveFailures, 3);
  assert.equal(status.ticketsFailed, 6);
  assert.equal(status.ticketsProcessed, 8);
});

test("tick_in_flight guard prevents overlapping tick execution", async () => {
  let releaseTick;
  const blocker = new Promise((resolve) => {
    releaseTick = resolve;
  });
  let execCalls = 0;

  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-lock", tickets: [{ id: "t-1", status: "QUEUED" }] }),
    executeNextTicket: async () => {
      execCalls += 1;
      await blocker;
      return { ok: true, status: "SHIPPED" };
    }
  });

  daemon.start("proj-lock");
  const now = new Date(2027, 0, 2, 13, 0, 0).getTime();

  const firstPromise = daemon.runSingleTick(now);
  await Promise.resolve();
  const secondRes = await daemon.runSingleTick(now + 1000);
  assert.equal(secondRes.ok, true);
  assert.equal(secondRes.skipped, true);
  assert.equal(secondRes.reason, "tick_in_flight");

  releaseTick();
  const firstRes = await firstPromise;
  daemon.stop("test_done");

  assert.equal(firstRes.ok, true);
  assert.equal(execCalls, 1);
  assert.equal(daemon.getStatus().ticksCount, 1);
  assert.equal(daemon.tickInFlight, false);
});

test("start and stop lifecycle validates projectId, clamps policy, respects quiet hours, and caps history", async () => {
  const daemon = new AutopilotDaemon({
    loadProject: async (id) => (id === "missing" ? null : { id, tickets: [] }),
    executeNextTicket: async () => ({ idle: true })
  });

  const noProjectTick = await daemon.runSingleTick();
  assert.equal(noProjectTick.ok, false);
  assert.equal(noProjectTick.reason, "no_project");

  const badStart = daemon.start("   ");
  assert.equal(badStart.ok, false);

  const started = daemon.start("proj-life", {
    pollIntervalSec: 5,
    maxDailyBudgetUsd: 999,
    maxPushesPerHour: 100,
    maxRetries: 0,
    quietHoursStart: 23,
    quietHoursEnd: 6
  });
  assert.equal(started.ok, true);
  assert.equal(started.status.running, true);
  assert.equal(started.status.policy.pollIntervalSec, 30);
  assert.equal(started.status.policy.maxDailyBudgetUsd, 500);
  assert.equal(started.status.policy.maxPushesPerHour, 30);
  assert.equal(started.status.policy.maxRetries, 1);
  assert.equal(started.status.policy.quietHoursStart, 23);
  assert.equal(started.status.policy.quietHoursEnd, 6);
  assert.ok(daemon.timer !== null);

  const quietRes = await daemon.runSingleTick(new Date(2027, 0, 2, 1, 0, 0).getTime());
  assert.equal(quietRes.ok, true);
  assert.equal(quietRes.skipped, true);
  assert.equal(quietRes.reason, "quiet_hours");

  const stopped = daemon.stop("operator_pause");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.equal(stopped.status.nextPollAt, null);
  assert.equal(daemon.timer, null);
  assert.equal(stopped.status.history.at(-1).reason, "operator_pause");

  daemon.start("missing");
  const missingRes = await daemon.runSingleTick(new Date(2027, 0, 2, 12, 0, 0).getTime());
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.reason, "project_missing");
  assert.equal(daemon.getStatus().running, false);

  daemon.start("proj-life", { quietHoursStart: -1, quietHoursEnd: -1 });
  const base = new Date(2027, 0, 2, 12, 0, 0).getTime();
  for (let i = 0; i < 45; i += 1) {
    await daemon.runSingleTick(base + i * 1000);
  }
  daemon.stop("done");
  assert.equal(daemon.getStatus().history.length, 40);
});

test("unexpected error inside tick callback is caught and does not wedge tickInFlight", async () => {
  const daemon = new AutopilotDaemon({
    loadProject: async () => {
      throw new Error("disk_unavailable");
    }
  });

  daemon.start("proj-err");
  const res = await daemon.runSingleTick(new Date(2027, 0, 2, 12, 0, 0).getTime());
  daemon.stop("test_done");

  assert.equal(res.ok, false);
  assert.equal(res.error, "disk_unavailable");
  assert.equal(daemon.tickInFlight, false);
  assert.equal(daemon.getStatus().ticketsFailed, 1);
  assert.equal(daemon.getStatus().consecutiveFailures, 1);
  assert.equal(daemon.getStatus().lastError, "disk_unavailable");
});

test("start and runSingleTick preserve full validated autopilot policy fields", async () => {
  let seenQueuePolicy = null;
  let seenExecPolicy = null;
  const mockPrUrl = ["https:", "", "github.com", "example", "kitchen", "pull", "99"].join("/");

  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-pol", tickets: [{ id: "t-1", status: "QUEUED" }] }),
    queueIssues: async (_id, policy) => {
      seenQueuePolicy = policy;
      return { importedCount: 0 };
    },
    executeNextTicket: async (_id, ctx) => {
      seenExecPolicy = ctx.policy;
      return {
        ok: true,
        status: "SHIPPED",
        pushed: true,
        ticketId: "t-1",
        branch: "bot/t-1",
        prUrl: mockPrUrl,
        attempts: 2,
        healedOnRetry: true
      };
    }
  });

  const started = daemon.start("proj-pol", {
    autoCommitAndPush: true,
    autoOpenDraftPr: false,
    branchPrefix: "Bot",
    allowMainPush: true,
    autoResumeOnBoot: true,
    returnToOriginalBranch: false,
    issueLabel: "ship-it"
  });
  assert.equal(started.ok, true);
  assert.equal(started.status.policy.autoCommitAndPush, true);
  assert.equal(started.status.policy.autoOpenDraftPr, false);
  assert.equal(started.status.policy.branchPrefix, "bot");
  assert.equal(started.status.policy.allowMainPush, false);
  assert.equal(started.status.policy.autoResumeOnBoot, true);
  assert.equal(started.status.policy.returnToOriginalBranch, false);

  const now = new Date(2027, 0, 2, 15, 0, 0).getTime();
  await daemon.runSingleTick(now);
  daemon.stop("done");

  for (const policy of [seenQueuePolicy, seenExecPolicy]) {
    assert.equal(policy.autoCommitAndPush, true);
    assert.equal(policy.autoOpenDraftPr, false);
    assert.equal(policy.branchPrefix, "bot");
    assert.equal(policy.allowMainPush, false);
    assert.equal(policy.autoResumeOnBoot, true);
    assert.equal(policy.returnToOriginalBranch, false);
    assert.equal(policy.issueLabel, "ship-it");
  }

  const ticketEntry = daemon.getStatus(now).history.find((entry) => entry.type === "ticket");
  assert.equal(ticketEntry.branch, "bot/t-1");
  assert.equal(ticketEntry.prUrl, mockPrUrl);
  assert.equal(ticketEntry.attempts, 2);
  assert.equal(ticketEntry.healedOnRetry, true);
});

test("resetCircuitBreaker clears tripped breaker, resets consecutiveFailures, and records history", async () => {
  const snapshots = [];
  const events = [];
  const daemon = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-brk", tickets: [{ id: "t-1", status: "QUEUED" }] }),
    executeNextTicket: async () => ({ ok: false, status: "FAILED", error: "boom" }),
    onPersist: (snap) => snapshots.push(snap),
    onEvent: (evt) => events.push(evt)
  });

  daemon.start("proj-brk");
  const base = new Date(2027, 0, 2, 16, 0, 0).getTime();
  await daemon.runSingleTick(base);
  await daemon.runSingleTick(base + 1000);
  await daemon.runSingleTick(base + 2000);

  assert.equal(daemon.getStatus().circuitBroken, true);
  assert.equal(daemon.getStatus().consecutiveFailures, 3);
  assert.equal(daemon.getStatus().lastError, "boom");

  const reset = daemon.resetCircuitBreaker("operator_verified");
  assert.equal(reset.ok, true);
  assert.equal(reset.status.circuitBroken, false);
  assert.equal(reset.status.circuitBreakReason, "");
  assert.equal(reset.status.consecutiveFailures, 0);
  assert.equal(reset.status.lastError, "");

  const lastEntry = reset.status.history.at(-1);
  assert.equal(lastEntry.type, "breaker_reset");
  assert.equal(lastEntry.reason, "operator_verified");
  assert.equal(lastEntry.projectId, "proj-brk");
  assert.equal(events.at(-1).type, "breaker_reset");
  assert.equal(snapshots.at(-1).circuitBroken, false);
  assert.equal(snapshots.at(-1).history.at(-1).type, "breaker_reset");
});

test("hydrate and onPersist round-trip counters, breaker state, push timestamps, and history without starting timer", async () => {
  let latestPersisted = null;
  let persistThrows = false;
  const now = Date.now();

  const source = new AutopilotDaemon({
    loadProject: async () => ({ id: "proj-persist", tickets: [] }),
    queueIssues: async () => ({ importedCount: 3 }),
    queueAuditFixes: async () => ({ queuedCount: 2 }),
    executeNextTicket: async () => ({
      ok: true,
      status: "SHIPPED",
      pushed: true,
      ticketId: "t-77",
      branch: "kitchen/t-77",
      attempts: 1,
      healedOnRetry: false
    }),
    onPersist: (snap) => {
      if (persistThrows) {
        throw new Error("persist_io_error");
      }
      latestPersisted = snap;
    }
  });

  source.start("proj-persist", {
    autoCommitAndPush: true,
    autoOpenDraftPr: true,
    branchPrefix: "auto",
    autoResumeOnBoot: true,
    returnToOriginalBranch: false,
    autoQueueAuditFixes: true
  });
  await source.runSingleTick(now);
  source.recordPush(now - 2 * 60 * 60 * 1000);
  persistThrows = true;
  source.stop("shutdown");

  assert.ok(latestPersisted !== null);

  const restored = new AutopilotDaemon();
  const status = restored.hydrate({
    ...latestPersisted,
    circuitBroken: true,
    circuitBreakReason: "manual_hold",
    consecutiveFailures: 2,
    lastError: "temp_error",
    pushTimestamps: [now - 1000, now - 2 * 60 * 60 * 1000, "bad"],
    history: Array.from({ length: 45 }, (_v, i) => ({ type: "tick", index: i }))
  });

  assert.equal(status.running, false);
  assert.equal(restored.timer, null);
  assert.equal(status.projectId, "proj-persist");
  assert.equal(status.policy.autoCommitAndPush, true);
  assert.equal(status.policy.autoOpenDraftPr, true);
  assert.equal(status.policy.branchPrefix, "auto");
  assert.equal(status.policy.allowMainPush, false);
  assert.equal(status.policy.autoResumeOnBoot, true);
  assert.equal(status.policy.returnToOriginalBranch, false);
  assert.equal(status.ticksCount, 1);
  assert.equal(status.issuesImported, 3);
  assert.equal(status.auditFixesQueued, 2);
  assert.equal(status.ticketsProcessed, 1);
  assert.equal(status.ticketsShipped, 1);
  assert.equal(status.ticketsFailed, 0);
  assert.equal(status.consecutiveFailures, 2);
  assert.equal(status.circuitBroken, true);
  assert.equal(status.circuitBreakReason, "manual_hold");
  assert.equal(status.lastError, "temp_error");
  assert.equal(status.pushesLastHour, 1);
  assert.equal(status.history.length, 40);
  assert.equal(status.history[0].index, 5);
  assert.equal(status.history.at(-1).index, 44);
  assert.equal(restored.hydrate(null).projectId, "proj-persist");
});

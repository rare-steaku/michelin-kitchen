import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  BUILTIN_PLAYBOOKS,
  WallboardTokenManager,
  buildWallboardSnapshot,
  createWallboardToken,
  deleteCustomPlaybook,
  instantiatePlaybook,
  listPlaybooks,
  listWallboardTokens,
  normalizeNotificationConfig,
  resetNotificationCooldowns,
  revokeWallboardToken,
  saveCustomPlaybook,
  sendDesktopNotification,
  validateWallboardToken
} from "../src/main/playbooks-notifier.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("BUILTIN_PLAYBOOKS exposes 6 frozen templates with security-hardening requiring human review", () => {
  assert.equal(BUILTIN_PLAYBOOKS.length, 6);
  assert.equal(Object.isFrozen(BUILTIN_PLAYBOOKS), true);

  const expectedIds = [
    "bug-fix-tdd",
    "new-api-endpoint",
    "ui-unslop-polish",
    "security-hardening",
    "test-coverage-boost",
    "refactor-deep-module"
  ];
  assert.deepEqual(BUILTIN_PLAYBOOKS.map((p) => p.id), expectedIds);

  for (const pb of BUILTIN_PLAYBOOKS) {
    assert.equal(Object.isFrozen(pb), true);
    assert.equal(pb.builtIn, true);
    assert.ok(pb.name.length > 0);
    assert.ok(pb.promptTemplate.includes("{{subject}}"));
    assert.ok(Array.isArray(pb.recommendedSkills));
    assert.equal(Object.isFrozen(pb.recommendedSkills), true);
  }

  const security = BUILTIN_PLAYBOOKS.find((p) => p.id === "security-hardening");
  assert.equal(security.requireHumanReview, true);
  assert.equal(security.priority, "HIGH");
  assert.equal(security.thinkingLevel, "high");
});

test("custom playbooks support save, collision avoidance, list, instantiate, delete, and built-in delete block", (t) => {
  const dataDir = makeTempDir(t, "kd-playbooks-");

  const initial = listPlaybooks(dataDir);
  assert.equal(initial.length, 6);

  const invalid = saveCustomPlaybook({ name: "  ", promptTemplate: "" }, dataDir);
  assert.equal(invalid.ok, false);

  const collision = saveCustomPlaybook({
    id: "bug-fix-tdd",
    name: "Team Bug Fix",
    category: "Ops",
    description: "Custom bug fix variant",
    defaultTitlePrefix: "Patch",
    promptTemplate: "Investigate {{subject}} with logs and fix cleanly.",
    thinkingLevel: "xhigh",
    priority: "HIGH",
    requireHumanReview: true,
    recommendedSkills: ["diagnosing-bugs", "tdd", "tdd"]
  }, dataDir);
  assert.equal(collision.ok, true);
  assert.notEqual(collision.playbook.id, "bug-fix-tdd");
  assert.equal(collision.playbook.builtIn, false);
  assert.deepEqual(collision.playbook.recommendedSkills, ["diagnosing-bugs", "tdd"]);

  const afterSave = listPlaybooks(dataDir);
  assert.equal(afterSave.length, 7);

  const instantiated = instantiatePlaybook(
    collision.playbook.id,
    { subject: "webhook timeout", extraNotes: "Check retry cap." },
    dataDir
  );
  assert.equal(instantiated.ok, true);
  assert.equal(instantiated.ticket.title, "Patch: webhook timeout");
  assert.equal(instantiated.ticket.description.includes("webhook timeout"), true);
  assert.equal(instantiated.ticket.description.includes("{{subject}}"), false);
  assert.equal(instantiated.ticket.description.includes("Check retry cap."), true);
  assert.equal(instantiated.ticket.thinkingLevel, "xhigh");
  assert.equal(instantiated.ticket.priority, "HIGH");
  assert.equal(instantiated.ticket.requireHumanReview, true);
  assert.equal(instantiated.ticket.playbookId, collision.playbook.id);

  const missingInst = instantiatePlaybook("does-not-exist", { subject: "x" }, dataDir);
  assert.equal(missingInst.ok, false);

  const blockedDelete = deleteCustomPlaybook("security-hardening", dataDir);
  assert.equal(blockedDelete.ok, false);
  assert.equal(blockedDelete.error, "Cannot delete built-in playbook.");

  const notFoundDelete = deleteCustomPlaybook("missing-custom", dataDir);
  assert.equal(notFoundDelete.ok, false);
  assert.equal(notFoundDelete.notFound, true);

  const deleted = deleteCustomPlaybook(collision.playbook.id, dataDir);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, collision.playbook.id);
  assert.equal(listPlaybooks(dataDir).length, 6);
});

test("normalizeNotificationConfig clamps minIntervalMs and sanitizes soundName", () => {
  const defaults = normalizeNotificationConfig(null);
  assert.deepEqual(defaults, {
    enabled: true,
    onHumanReview: true,
    onTestFailure: true,
    onShipped: true,
    onBudgetExceeded: true,
    soundName: "Glass",
    minIntervalMs: 3000
  });

  const clampedHigh = normalizeNotificationConfig({
    minIntervalMs: 999999,
    soundName: "bad sound; rm -rf",
    onShipped: false
  });
  assert.equal(clampedHigh.minIntervalMs, 60000);
  assert.equal(clampedHigh.soundName, "Glass");
  assert.equal(clampedHigh.onShipped, false);

  const clampedLow = normalizeNotificationConfig({ minIntervalMs: -50, soundName: "Ping_1" });
  assert.equal(clampedLow.minIntervalMs, 0);
  assert.equal(clampedLow.soundName, "Ping_1");
});

test("sendDesktopNotification filters events, enforces cooldowns, supports dryRun, and prevents osascript injection", () => {
  resetNotificationCooldowns();
  const calls = [];
  const fakeExec = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    if (typeof cb === "function") cb(null, "", "");
  };

  const disabled = sendDesktopNotification({
    eventType: "shipped",
    title: "Done",
    message: "Shipped",
    config: { enabled: false },
    platform: "darwin",
    execFileFn: fakeExec,
    now: 1000
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.skipped, true);
  assert.equal(calls.length, 0);

  const filtered = sendDesktopNotification({
    eventType: "test_failure",
    title: "Fail",
    message: "Oops",
    config: { onTestFailure: false },
    platform: "darwin",
    execFileFn: fakeExec,
    now: 1000
  });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.skipped, true);
  assert.equal(filtered.reason, "event_filtered");
  assert.equal(calls.length, 0);

  const dry = sendDesktopNotification({
    eventType: "human_review",
    title: "Review needed",
    message: "Please approve",
    dryRun: true,
    platform: "darwin",
    execFileFn: fakeExec,
    now: 1000
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.sent, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.eventType, "human_review");
  assert.equal(calls.length, 0);

  const evilTitle = "Build \"ok\" `whoami`\n$(id)";
  const evilMsg = "Line1\nLine2 \"quoted\" `echo pwned`";
  const sent = sendDesktopNotification({
    eventType: "human_review",
    title: evilTitle,
    message: evilMsg,
    config: { soundName: "Hero", minIntervalMs: 5000 },
    platform: "darwin",
    execFileFn: fakeExec,
    now: 2000
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "osascript");
  assert.equal(calls[0].args[0], "-e");
  assert.equal(calls[0].args[1].includes("item 1 of argv"), true);
  assert.equal(calls[0].args[1].includes("item 2 of argv"), true);
  assert.equal(calls[0].args[1].includes("item 3 of argv"), true);
  assert.equal(calls[0].args[1].includes("whoami"), false);
  assert.equal(calls[0].args[1].includes("echo pwned"), false);
  assert.equal(calls[0].args[2].includes("\n"), false);
  assert.equal(calls[0].args[3].includes("\n"), false);
  assert.equal(calls[0].args[4], "Hero");
  assert.equal(calls[0].opts.timeout, 4000);

  const throttled = sendDesktopNotification({
    eventType: "human_review",
    title: "Second",
    message: "Too soon",
    config: { minIntervalMs: 5000 },
    platform: "darwin",
    execFileFn: fakeExec,
    now: 4000
  });
  assert.equal(throttled.ok, true);
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, "cooldown");
  assert.equal(calls.length, 1);

  const linuxSent = sendDesktopNotification({
    eventType: "budget_exceeded",
    title: "Budget",
    message: "Limit hit",
    config: { minIntervalMs: 5000 },
    platform: "linux",
    execFileFn: fakeExec,
    now: 4500
  });
  assert.equal(linuxSent.ok, true);
  assert.equal(linuxSent.sent, true);
  assert.equal(calls[1].file, "notify-send");
  assert.deepEqual(calls[1].args, ["Budget", "Limit hit"]);

  const unsupported = sendDesktopNotification({
    eventType: "shipped",
    title: "Win",
    message: "Shipped",
    platform: "win32",
    execFileFn: fakeExec,
    now: 5000
  });
  assert.equal(unsupported.ok, true);
  assert.equal(unsupported.skipped, true);
  assert.equal(unsupported.reason, "unsupported_platform");

  const failingExec = (_file, _args, _opts, cb) => {
    cb(new Error("osascript unavailable"));
  };
  const failed = sendDesktopNotification({
    eventType: "shipped",
    title: "Win",
    message: "Shipped",
    config: { minIntervalMs: 0 },
    platform: "darwin",
    execFileFn: failingExec,
    now: 6000
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.sent, false);
  assert.equal(failed.error, "osascript unavailable");
});

test("WallboardTokenManager creates, validates, masks, expires, and revokes tokens", (t) => {
  const dataDir = makeTempDir(t, "kd-wallboard-");
  const manager = new WallboardTokenManager({ dataDir });
  const baseNow = 1700000000000;

  const created = manager.createToken("proj-alpha", { label: "Lobby TV", ttlHours: 2, now: baseNow });
  assert.equal(created.ok, true);
  assert.match(created.token, /^[0-9a-f]{48}$/);
  assert.equal(created.entry.projectId, "proj-alpha");
  assert.equal(created.entry.label, "Lobby TV");
  assert.equal(created.entry.preview, `${created.token.slice(0, 6)}...${created.token.slice(-4)}`);
  assert.equal("tokenHash" in created.entry, false);
  assert.equal(created.entry.expiresAt, baseNow + 2 * 3600 * 1000);

  const storedRaw = fs.readFileSync(path.join(dataDir, "wallboard-tokens.json"), "utf8");
  assert.equal(storedRaw.includes(created.token), false);

  const valid = manager.validateToken(created.token, baseNow + 1000);
  assert.equal(valid.ok, true);
  assert.equal(valid.projectId, "proj-alpha");
  assert.equal("tokenHash" in valid.entry, false);

  const invalid = manager.validateToken("0".repeat(48), baseNow + 1000);
  assert.equal(invalid.ok, false);

  const listed = manager.listTokens("proj-alpha");
  assert.equal(listed.ok, true);
  assert.equal(listed.tokens.length, 1);
  assert.equal(listed.tokens[0].preview, created.entry.preview);
  assert.equal("tokenHash" in listed.tokens[0], false);
  assert.equal("token" in listed.tokens[0], false);

  const otherProject = manager.listTokens("proj-beta");
  assert.equal(otherProject.tokens.length, 0);

  const expired = manager.validateToken(created.token, baseNow + 3 * 3600 * 1000);
  assert.equal(expired.ok, false);
  assert.match(expired.error, /expired/i);

  const revokedById = manager.revokeToken(created.entry.id);
  assert.equal(revokedById.ok, true);
  assert.equal(revokedById.revoked, true);
  assert.equal(manager.listTokens("proj-alpha").tokens.length, 0);

  const second = manager.createToken("proj-alpha", { label: "Ops Screen", ttlHours: 24, now: baseNow });
  const revokedByRaw = manager.revokeToken(second.token);
  assert.equal(revokedByRaw.ok, true);
  assert.equal(manager.validateToken(second.token, baseNow + 1000).ok, false);

  const prevEnv = process.env.KITCHEN_DATA_DIR;
  process.env.KITCHEN_DATA_DIR = dataDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.KITCHEN_DATA_DIR;
    else process.env.KITCHEN_DATA_DIR = prevEnv;
  });

  const wrapped = createWallboardToken("proj-wrap", { label: "Wrap TV", ttlHours: 12, now: baseNow });
  assert.equal(wrapped.ok, true);
  assert.equal(validateWallboardToken(wrapped.token, baseNow + 500).ok, true);
  assert.equal(listWallboardTokens("proj-wrap").tokens.length, 1);
  assert.equal(revokeWallboardToken(wrapped.entry.id).ok, true);
});

test("buildWallboardSnapshot strictly redacts sensitive fields and inline secrets", () => {
  const secretToken = ["sk", "proj", "1234567890abcdef1234567890abcdef"].join("-");
  const project = {
    repoPath: "/Users/secret/private-repo",
    lastPhase: "BUILD_WORKING",
    updatedAt: 1700000010000,
    config: {
      projectName: "Michelin Ops",
      kitchenName: "Flagship",
      theme: "noma",
      llm: {
        apiKeyEnv: "OPENAI_API_KEY",
        baseUrl: "https://internal.example.com/v1"
      },
      git: {
        remoteUrl: "https://user:pass@github.com/org/private.git"
      }
    },
    tickets: [
      {
        id: "TKT-1",
        title: `Rotate key ${secretToken}`,
        status: "QUEUED",
        priority: "HIGH",
        turnCount: 2,
        estimatedTokens: 1200,
        comments: [{ author: "Alice", text: "super secret comment" }],
        outputs: { builder: "raw internal diff output" },
        antigravityConversationId: "conv-secret-123",
        handoffHistory: [{ note: "private handoff" }]
      },
      {
        id: "TKT-2",
        title: "Build dashboard",
        status: "BUILDING",
        priority: "MEDIUM",
        turnCount: 4,
        estimatedTokens: 3400
      },
      {
        id: "TKT-3",
        title: "Approve release",
        status: "HUMAN_REVIEW",
        priority: "HIGH",
        turnCount: 5,
        estimatedTokens: 5600
      },
      {
        id: "TKT-4",
        title: "Already shipped",
        status: "SHIPPED",
        priority: "LOW",
        turnCount: 3,
        estimatedTokens: 900
      }
    ],
    shipped: [
      {
        table: 1,
        id: "TKT-4",
        title: "Already shipped",
        shippedAt: 1700000009000,
        comments: ["do not expose"],
        outputs: { secret: true }
      }
    ],
    lastAudit: {
      score: 94,
      grade: "A",
      findings: [{ title: "internal audit detail" }]
    }
  };

  const snapshot = buildWallboardSnapshot(project, {
    activeRuns: [{ id: "run-1" }],
    agentStates: {
      orchestrator: "WORKING",
      builder: { state: "THINKING", conversationId: "conv-hidden-999" },
      extraSecret: "should-not-appear"
    }
  });

  assert.deepEqual(snapshot.stats, {
    total: 4,
    queued: 1,
    inProgress: 1,
    review: 1,
    shipped: 1
  });
  assert.equal(snapshot.activeRunCount, 1);
  assert.deepEqual(snapshot.lastAudit, { score: 94, grade: "A" });
  assert.deepEqual(snapshot.agentStates, {
    orchestrator: "WORKING",
    builder: { state: "THINKING" }
  });

  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("/Users/secret/private-repo"), false);
  assert.equal(serialized.includes("OPENAI_API_KEY"), false);
  assert.equal(serialized.includes("apiKeyEnv"), false);
  assert.equal(serialized.includes("baseUrl"), false);
  assert.equal(serialized.includes("internal.example.com"), false);
  assert.equal(serialized.includes("remoteUrl"), false);
  assert.equal(serialized.includes("user:pass"), false);
  assert.equal(serialized.includes(secretToken), false);
  assert.equal(serialized.includes("super secret comment"), false);
  assert.equal(serialized.includes("raw internal diff output"), false);
  assert.equal(serialized.includes("antigravityConversationId"), false);
  assert.equal(serialized.includes("conv-secret-123"), false);
  assert.equal(serialized.includes("handoffHistory"), false);
  assert.equal(serialized.includes("private handoff"), false);
  assert.equal(serialized.includes("conv-hidden-999"), false);
  assert.equal(serialized.includes("extraSecret"), false);
  assert.equal(serialized.includes("internal audit detail"), false);
  assert.equal(snapshot.tickets[0].title, "Rotate key [REDACTED]");
});

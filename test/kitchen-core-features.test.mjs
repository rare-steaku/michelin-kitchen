import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  archiveSupersededConversations,
  dispatchTicketToAntigravity,
  getActiveRunRecord,
  getAntigravityStatus,
  parseKitchenTicketConversationTitle,
  stopActiveRun,
  transcriptPathFor,
  updateActiveRunBudgets
} from "../src/main/antigravity-bridge.mjs";
import { ensureProductionRulesFile, readProductionRules } from "../src/main/production-rules.mjs";
import { getRelevantSkillContext, listInstalledSkills } from "../src/main/skill-manager.mjs";
import {
  buildProjectSnapshotExport,
  createProjectRecord,
  discoverPackageVerificationTests,
  getProjectAuditHistory,
  humanizeFolderName,
  inferProjectName,
  isDefaultProjectName,
  MAX_AUDIT_HISTORY,
  recordAuditSnapshot,
  sanitizeExportValue,
  syncProjectPackageTests
} from "../src/main/store.mjs";

function makeTempEnv(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-core-unit-"));
  const prevBrain = process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR;
  const prevBin = process.env.ANTIGRAVITY_BIN;
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR = path.join(tmpRoot, "brain");
  t.after(() => {
    if (prevBrain === undefined) delete process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR;
    else process.env.KITCHEN_ANTIGRAVITY_BRAIN_DIR = prevBrain;
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_BIN;
    else process.env.ANTIGRAVITY_BIN = prevBin;
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  return tmpRoot;
}

test("KD-02: humanizeFolderName and inferProjectName replace blank/default names with clean folder names", () => {
  assert.equal(humanizeFolderName("/Users/dev/Desktop/internship_lastboard"), "Internship Lastboard");
  assert.equal(humanizeFolderName("michelin-kitchen"), "Michelin Kitchen");
  assert.equal(humanizeFolderName("myCamelCaseApp"), "My Camel Case App");
  assert.equal(humanizeFolderName("AI_agent_hub"), "AI Agent Hub");
  assert.equal(isDefaultProjectName(""), true);
  assert.equal(isDefaultProjectName("My Project"), true);
  assert.equal(isDefaultProjectName("My Project Kitchen"), true);
  assert.equal(isDefaultProjectName("Custom Studio"), false);

  assert.equal(inferProjectName("", "/tmp/internship_lastboard"), "Internship Lastboard");
  assert.equal(inferProjectName("My Project", "/tmp/internship_lastboard"), "Internship Lastboard");
  assert.equal(inferProjectName("My Project Kitchen", "/tmp/internship_lastboard"), "Internship Lastboard");
  assert.equal(inferProjectName("Custom Studio", "/tmp/internship_lastboard"), "Custom Studio");

  const inferredProj = createProjectRecord({ name: "My Project Kitchen", repoPath: "/tmp/internship_lastboard" });
  assert.equal(inferredProj.config.kitchenName, "Internship Lastboard");
  assert.equal(inferredProj.config.projectName, "Internship Lastboard Kitchen");

  const kitchenNamed = createProjectRecord({ name: "", repoPath: "/tmp/michelin-kitchen" });
  assert.equal(kitchenNamed.config.kitchenName, "Michelin Kitchen");
  assert.equal(kitchenNamed.config.projectName, "Michelin Kitchen");
});

test("KD-06: discoverPackageVerificationTests and syncProjectPackageTests discover verification scripts without duplicating", (t) => {
  const tmpRoot = makeTempEnv(t);
  const pkgPath = path.join(tmpRoot, "package.json");
  fs.writeFileSync(pkgPath, JSON.stringify({
    name: "sample-app",
    scripts: {
      start: "node src/server.mjs",
      dev: "node --watch src/server.mjs",
      "test:watch": "node --test --watch",
      verify: "npm run lint:boundaries && npm test",
      "lint:boundaries": "node scripts/verify-boundaries.mjs",
      "test:statechart": "node scripts/verify-statechart.mjs",
      "test:runtime": "node scripts/verify-runtime.mjs",
      "test:e2e": "node scripts/test-e2e.mjs",
      test: "node --test test/*.test.mjs",
      "test:unit": "node --test test/unit.test.mjs",
      typecheck: "tsc --noEmit"
    }
  }, null, 2));

  const discovered = discoverPackageVerificationTests(tmpRoot);
  const discoveredIds = discovered.map((d) => d.id);
  assert.deepEqual(discoveredIds.slice(0, 6), ["verify", "boundaries", "statechart", "runtime", "test-e2e", "test"]);
  assert.ok(discoveredIds.includes("test-unit"));
  assert.ok(discoveredIds.includes("typecheck"));
  assert.equal(discoveredIds.includes("start"), false);
  assert.equal(discoveredIds.includes("dev"), false);
  assert.equal(discoveredIds.includes("test-watch"), false);

  const project = createProjectRecord({
    name: "Sample",
    repoPath: tmpRoot,
    tests: [
      { id: "boundaries", label: "Import Boundaries & Lint", command: "npm run lint:boundaries", enabled: true },
      { id: "legacy-test", label: "Legacy Test", command: "npm run test", enabled: true },
      { id: "custom-check", label: "Custom Check", command: "node --test test/custom.test.mjs", enabled: true }
    ]
  });

  const firstSync = syncProjectPackageTests(project);
  const addedIds = firstSync.added.map((a) => a.id);
  assert.ok(addedIds.includes("verify"));
  assert.ok(addedIds.includes("statechart"));
  assert.ok(addedIds.includes("runtime"));
  assert.ok(addedIds.includes("test-e2e"));
  assert.ok(addedIds.includes("test-unit"));
  assert.ok(addedIds.includes("typecheck"));
  assert.equal(addedIds.includes("boundaries"), false);
  assert.equal(addedIds.includes("test"), false);
  assert.ok(firstSync.tests.some((x) => x.id === "custom-check"));

  const secondSync = syncProjectPackageTests(project);
  assert.equal(secondSync.added.length, 0);

  const pkgUpdated = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkgUpdated.scripts["lint:css"] = "node scripts/lint-css.mjs";
  fs.writeFileSync(pkgPath, JSON.stringify(pkgUpdated, null, 2));

  const thirdSync = syncProjectPackageTests(project);
  assert.deepEqual(thirdSync.added.map((a) => a.id), ["lint-css"]);
});

test("KD-07: ensureProductionRulesFile and readProductionRules expose rulesExists and recover empty files", (t) => {
  const tmpRoot = makeTempEnv(t);
  const before = readProductionRules(tmpRoot);
  assert.equal(before.exists, false);
  assert.equal(before.rulesExists, false);

  const ensured1 = ensureProductionRulesFile(tmpRoot);
  assert.equal(ensured1.ok, true);
  assert.equal(ensured1.created, true);
  assert.equal(ensured1.rulesExists, true);

  const after1 = readProductionRules(tmpRoot);
  assert.equal(after1.exists, true);
  assert.equal(after1.rulesExists, true);

  const ensured2 = ensureProductionRulesFile(tmpRoot);
  assert.equal(ensured2.ok, true);
  assert.equal(ensured2.created, false);
  assert.equal(ensured2.rulesExists, true);

  fs.writeFileSync(path.join(tmpRoot, "PRODUCTION_RULES.md"), "   \n", "utf8");
  const ensured3 = ensureProductionRulesFile(tmpRoot);
  assert.equal(ensured3.ok, true);
  assert.equal(ensured3.created, true);
  assert.ok(readProductionRules(tmpRoot).content.includes("Mandatory 6-Stage Agent Workflow Harness"));
});

test("KD-24: updateActiveRunBudgets live-updates running transcript watcher budgets and triggers rotation immediately", async (t) => {
  const tmpRoot = makeTempEnv(t);
  const binPath = path.join(tmpRoot, "agentapi");
  const convId = "44444444-5555-4666-8777-888888888888";
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ conversationId: ${JSON.stringify(convId)} }));\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(binPath, 0o755);

  process.env.ANTIGRAVITY_BIN = binPath;
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:59999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "live-budget-csrf";

  const project = {
    id: "proj-live-budget",
    repoPath: tmpRoot,
    config: {
      maxContextTokens: 240000,
      maxContextTurns: 60,
      autoRotateContext: false,
      llm: { provider: "antigravity", model: "flash", thinkingLevel: "medium", agentModels: {} },
      tests: []
    }
  };
  const ticket = { id: "TKT-240", title: "Live watcher budget update", description: "Check live updates", comments: [], tests: [] };
  const events = [];

  const dispatched = await dispatchTicketToAntigravity({
    project,
    ticket,
    model: "flash",
    thinkingLevel: "medium",
    dashboardUrl: "http://127.0.0.1:4173",
    onUpdate: (ev) => events.push(ev)
  });
  t.after(() => stopActiveRun(project.id, ticket.id));
  assert.equal(dispatched.ok, true);

  const file = transcriptPathFor(convId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [];
  for (let i = 0; i < 14; i++) {
    lines.push(JSON.stringify({
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "edit_file", args: { Path: `/repo/src/item-${i}.mjs` } }]
    }));
  }
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");

  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = setInterval(() => {
      const rec = getActiveRunRecord(project.id, ticket.id);
      if (rec && rec.turnCount >= 14) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error("Watcher did not ingest initial turns"));
      }
    }, 50);
  });

  assert.equal(events.some((e) => e.rotateRequested), false);
  assert.equal(updateActiveRunBudgets("proj-other", { maxContextTurns: 12 }), 0);

  const updatedCount = updateActiveRunBudgets(project.id, {
    maxContextTokens: 15000,
    maxContextTurns: 12,
    autoRotateContext: true
  });
  assert.equal(updatedCount, 1);

  const liveRec = getActiveRunRecord(project.id, ticket.id);
  assert.equal(liveRec.maxContextTokens, 15000);
  assert.equal(liveRec.maxContextTurns, 12);
  assert.equal(liveRec.autoRotateContext, true);

  const statusEntry = getAntigravityStatus().activeRuns.find((r) => r.projectId === project.id && r.ticketId === ticket.id);
  assert.equal(statusEntry.maxContextTokens, 15000);
  assert.equal(statusEntry.maxContextTurns, 12);
  assert.equal(statusEntry.autoRotateContext, true);

  const rotateEvent = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = setInterval(() => {
      const found = events.find((e) => e.rotateRequested);
      if (found) {
        clearInterval(poll);
        resolve(found);
      } else if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error("Watcher did not rotate after live budget decrease"));
      }
    }, 50);
  });
  assert.equal(rotateEvent.rotateRequested, true);
  assert.ok(rotateEvent.turnCount >= 12);

  updateActiveRunBudgets(project.id, { maxContextTokens: 100, maxContextTurns: 999 });
  assert.equal(getActiveRunRecord(project.id, ticket.id).maxContextTokens, 10000);
  assert.equal(getActiveRunRecord(project.id, ticket.id).maxContextTurns, 200);
});

test("Feature A: recordAuditSnapshot persists auditHistory capped at 20 snapshots and falls back for legacy projects", () => {
  const project = createProjectRecord({ name: "Audit History", repoPath: process.cwd() });
  for (let i = 1; i <= 25; i++) {
    recordAuditSnapshot(project, {
      score: 70 + i,
      grade: i >= 22 ? "A" : "B",
      highCount: Math.max(0, 5 - i),
      totalFindings: Math.max(0, 8 - i),
      dimensions: [{ id: "graphics-hierarchy", label: "Graphics & Visual Calm", score: 100 }],
      auditedAt: 1000 + i
    });
  }
  const history = getProjectAuditHistory(project);
  assert.equal(history.length, MAX_AUDIT_HISTORY);
  assert.equal(history[0].score, 76);
  assert.equal(history[history.length - 1].score, 95);
  assert.equal(project.lastAudit.score, 95);
  assert.equal(project.lastAudit.auditedAt, 1025);

  const legacyProject = { id: "legacy", lastAudit: { score: 88, grade: "B", highCount: 1, totalFindings: 2, auditedAt: 500 } };
  const legacyHistory = getProjectAuditHistory(legacyProject);
  assert.equal(legacyHistory.length, 1);
  assert.equal(legacyHistory[0].score, 88);
});

test("Feature B2: archiveSupersededConversations handles offline mode gracefully and archives only old KD TKT duplicates", async (t) => {
  makeTempEnv(t);
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  const offlineRes = await archiveSupersededConversations({ dryRun: true });
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.offline, true);
  assert.equal(offlineRes.dryRun, true);
  assert.equal(offlineRes.archivedCount, 0);
  assert.equal(offlineRes.keptCount, 0);
  assert.deepEqual(offlineRes.candidates, []);

  assert.deepEqual(parseKitchenTicketConversationTitle("KD TKT-005 (Pt 2): Build UI"), { ticketId: "TKT-005", partNumber: 2 });
  assert.deepEqual(parseKitchenTicketConversationTitle("KD TKT-012: Single run"), { ticketId: "TKT-012", partNumber: 1 });
  assert.equal(parseKitchenTicketConversationTitle("Kitchen Dashboard Ping"), null);
  assert.equal(parseKitchenTicketConversationTitle("Random user conversation"), null);

  const archivedCalls = [];
  const listPagesRequested = [];
  const page1 = [
    {
      id: "10000000-0000-4000-8000-000000000003",
      annotations: { title: "KD TKT-005 (Pt 3): Build auth" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T12:00:00Z" }
    },
    {
      id: "10000000-0000-4000-8000-000000000002",
      annotations: { title: "KD TKT-005 (Pt 2): Build auth" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T11:00:00Z" }
    },
    {
      id: "10000000-0000-4000-8000-000000000001",
      annotations: { title: "KD TKT-005: Build auth" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T10:00:00Z" }
    },
    {
      id: "20000000-0000-4000-8000-000000000001",
      annotations: { title: "Personal notes chat" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T09:00:00Z" }
    }
  ];
  const page2 = [
    {
      id: "30000000-0000-4000-8000-000000000002",
      annotations: { title: "KD TKT-008 (Pt 2): Long task" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T12:30:00Z" }
    },
    {
      id: "30000000-0000-4000-8000-000000000001",
      annotations: { title: "KD TKT-008: Long task", pinned: true },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T08:00:00Z" }
    },
    {
      id: "40000000-0000-4000-8000-000000000002",
      annotations: { title: "KD TKT-009 (Pt 2): Protected check" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T12:15:00Z" }
    },
    {
      id: "40000000-0000-4000-8000-000000000001",
      annotations: { title: "KD TKT-009: Protected check" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T11:15:00Z" }
    },
    {
      id: "50000000-0000-4000-8000-000000000001",
      annotations: { title: "KD TKT-010: Solo ticket" },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T12:45:00Z" }
    },
    {
      id: "10000000-0000-4000-8000-000000000099",
      annotations: { title: "KD TKT-005: Already archived", archived: true },
      state: { runState: "RUN_STATE_IDLE", updateTime: "2027-01-01T07:00:00Z" }
    }
  ];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/product.v1.ConversationService/ListConversations") {
        listPagesRequested.push(body.pageToken || "first");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (!body.pageToken) {
          res.end(JSON.stringify({ conversations: page1, nextPageToken: "page-2" }));
        } else {
          res.end(JSON.stringify({ conversations: page2, nextPageToken: "" }));
        }
        return;
      }
      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        archivedCalls.push({ csrf: req.headers["x-antigravity-csrf-token"], body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = "cleanup-test-csrf";

  const dryRes = await archiveSupersededConversations({
    dryRun: true,
    protectedConversationIds: ["40000000-0000-4000-8000-000000000001"]
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.offline, false);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.archivedCount, 0);
  assert.equal(archivedCalls.length, 0);
  assert.deepEqual(listPagesRequested, ["first", "page-2"]);
  const dryIds = dryRes.candidates.map((c) => c.id).sort();
  assert.deepEqual(dryIds, [
    "10000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000002",
    "40000000-0000-4000-8000-000000000002"
  ]);

  const realRes = await archiveSupersededConversations({
    dryRun: false,
    protectedConversationIds: ["40000000-0000-4000-8000-000000000001"]
  });
  assert.equal(realRes.ok, true);
  assert.equal(realRes.dryRun, false);
  assert.equal(realRes.archivedCount, 3);
  assert.equal(realRes.keptCount, 5);
  assert.equal(archivedCalls.length, 3);
  for (const call of archivedCalls) {
    assert.equal(call.csrf, "cleanup-test-csrf");
    assert.deepEqual(call.body.annotations, { archived: true });
  }
  const archivedIds = archivedCalls.map((c) => c.body.conversationId).sort();
  assert.deepEqual(archivedIds, dryIds);
  assert.equal(archivedIds.includes("10000000-0000-4000-8000-000000000003"), false);
  assert.equal(archivedIds.includes("30000000-0000-4000-8000-000000000001"), false);
  assert.equal(archivedIds.includes("40000000-0000-4000-8000-000000000001"), false);
  assert.equal(archivedIds.includes("50000000-0000-4000-8000-000000000001"), false);
  assert.equal(archivedIds.includes("20000000-0000-4000-8000-000000000001"), false);
});

test("Feature C: buildProjectSnapshotExport redacts secrets while preserving safe config, tickets, and audit history", () => {
  const fakeOpenAiKey = "sk-" + "proj-SECRETVALUE1234567890abcdef";
  const fakeGhToken = "ghp_" + "1234567890abcdefghij1234567890";
  const project = createProjectRecord({
    id: "proj-export-test",
    name: "Export Studio",
    repoPath: "/tmp/export-studio",
    config: {
      maxContextTokens: 180000,
      maxContextTurns: 45,
      llm: {
        provider: "openai",
        model: "gpt-4.1",
        apiKeyEnv: "OPENAI_API_KEY",
        apiKey: fakeOpenAiKey,
        authToken: "secret-auth-token-xyz"
      },
      git: {
        localOnly: false,
        remote: "origin",
        branch: "main",
        remoteUrl: "https://octocat:supersecretpass@github.com/octocat/repo.git",
        commitPrefix: "feat:"
      }
    },
    tickets: [
      {
        id: "TKT-001",
        title: "Sanitize export",
        description: `Never leak ${fakeOpenAiKey} or ${fakeGhToken}`,
        estimatedTokens: 4200,
        runToken: "internal-run-token-999",
        status: "QUEUED"
      }
    ],
    shipped: [{ id: "TKT-000", title: "Shipped item" }],
    auditHistory: [{ score: 98, grade: "A", highCount: 0, totalFindings: 1, dimensions: [], auditedAt: 12345 }]
  });

  const snapshot = buildProjectSnapshotExport(project, {
    fileName: "PRODUCTION_RULES.md",
    exists: true,
    isDefault: false,
    updatedAt: 555,
    content: `Rules with accidental Bearer abcdef1234567890xyz`
  });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sanitized, true);
  assert.equal(snapshot.project.id, "proj-export-test");
  assert.equal(snapshot.config.maxContextTokens, 180000);
  assert.equal(snapshot.config.maxContextTurns, 45);
  assert.equal(snapshot.config.llm.apiKeyEnv, "OPENAI_API_KEY");
  assert.equal(snapshot.config.llm.apiKey, "[REDACTED]");
  assert.equal(snapshot.config.llm.authToken, "[REDACTED]");
  assert.equal(snapshot.config.git.remoteUrl, "https://[REDACTED]@github.com/octocat/repo.git");
  assert.equal(snapshot.tickets[0].estimatedTokens, 4200);
  assert.equal(snapshot.tickets[0].runToken, "[REDACTED]");
  assert.equal(snapshot.auditHistory.length, 1);

  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(fakeOpenAiKey), false);
  assert.equal(serialized.includes(fakeGhToken), false);
  assert.equal(serialized.includes("supersecretpass"), false);
  assert.equal(serialized.includes("secret-auth-token-xyz"), false);
  assert.equal(serialized.includes("internal-run-token-999"), false);
  assert.equal(serialized.includes("abcdef1234567890xyz"), false);

  assert.equal(sanitizeExportValue(fakeOpenAiKey, "apiKeyEnv"), "[REDACTED]");
  assert.equal(sanitizeExportValue("ANTHROPIC_API_KEY", "apiKeyEnv"), "ANTHROPIC_API_KEY");
});

test("skill-manager boosts unslop and frontend-design automatically for UI, graphics, canvas, CSS, layout, and dashboard tickets", () => {
  const installedIds = new Set(listInstalledSkills().map((s) => s.id));
  const ctx = getRelevantSkillContext(
    "builder",
    { title: "Refine canvas graphics and CSS dashboard layout", description: "Polish UI theme hierarchy" },
    { config: { autoMatchSkills: true } }
  );
  if (installedIds.has("unslop")) {
    assert.ok(ctx.ids.includes("unslop"), `Expected unslop in ${JSON.stringify(ctx.ids)}`);
  }
  if (installedIds.has("frontend-design")) {
    assert.ok(ctx.ids.includes("frontend-design"), `Expected frontend-design in ${JSON.stringify(ctx.ids)}`);
  }
});

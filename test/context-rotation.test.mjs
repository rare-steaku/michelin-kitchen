import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  archiveAntigravityConversation,
  buildHandoffSummaryFromRun,
  dispatchTicketToAntigravity,
  getActiveRunRecord,
  rotateTicketConversation,
  stopActiveRun,
  summarizeTranscriptFile,
  transcriptPathFor
} from "../src/main/antigravity-bridge.mjs";

function makeTempBrain(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-rot-test-"));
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

function writeTranscriptLines(convId, entries) {
  const file = transcriptPathFor(convId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return file;
}

function createMockAgentApi(tmpRoot, { fail = false } = {}) {
  const logFile = path.join(tmpRoot, "agentapi-calls.jsonl");
  const binPath = path.join(tmpRoot, "agentapi");
  const nextId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (${fail ? "true" : "false"}) {
  process.stderr.write("simulated dispatch failure\\n");
  process.exit(1);
}
console.log(JSON.stringify({ conversationId: ${JSON.stringify(nextId)} }));
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return { binPath, logFile, nextId };
}

test("buildHandoffSummaryFromRun aggregates prior rotation files and rotation count", () => {
  const ticket = {
    id: "TKT-005",
    title: "Long context rotation check",
    chatRotations: 1,
    handoffHistory: [
      { ts: 1, modifiedFiles: ["store.mjs", "server.mjs"], summary: "First rotation" }
    ]
  };
  const summary = buildHandoffSummaryFromRun({
    conversationId: "12345678-1111-2222-3333-444444444444",
    estimatedTokens: 82400,
    turnCount: 36,
    modifiedFiles: ["antigravity-bridge.mjs", "server.mjs"],
    recentSteps: ["Reading server.mjs", "Editing antigravity-bridge.mjs"],
    lastMessage: "Verifying rotation"
  }, ticket);
  assert.match(summary, /rotation #2/);
  assert.match(summary, /~82400 est\. tokens · 36 turns/);
  assert.match(summary, /store\.mjs, server\.mjs, antigravity-bridge\.mjs/);
  assert.match(summary, /KITCHEN_DONE/);
});

test("summarizeTranscriptFile parses modified files, steps, turns, and tokens from disk", (t) => {
  makeTempBrain(t);
  const convId = "11111111-2222-4333-8444-555555555555";
  writeTranscriptLines(convId, [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/repo/src/main/server.mjs" } }] },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: "/repo/src/main/antigravity-bridge.mjs" } }] },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "npm run verify", toolSummary: "Running verification" } }] }
  ]);
  const stats = summarizeTranscriptFile(convId);
  assert.ok(stats);
  assert.equal(stats.turnCount, 3);
  assert.ok(stats.estimatedTokens > 0);
  assert.deepEqual(stats.modifiedFiles, ["antigravity-bridge.mjs"]);
  assert.deepEqual(stats.recentSteps, ["Reading server.mjs", "Editing antigravity-bridge.mjs", "Running verification"]);
});

test("rotateTicketConversation offline uses transcript file on disk when no active run exists", async (t) => {
  makeTempBrain(t);
  delete process.env.ANTIGRAVITY_BIN;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  const convId = "22222222-3333-4444-8555-666666666666";
  writeTranscriptLines(convId, [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "write_file", args: { Path: "/repo/test/context-rotation.test.mjs" } }] }
  ]);
  const res = await rotateTicketConversation({
    project: { id: "proj-test", repoPath: process.cwd(), config: {} },
    ticket: { id: "TKT-005", title: "Long context rotation check", antigravityConversationId: convId, comments: [] }
  });
  assert.equal(res.ok, true);
  assert.equal(res.rotatedOffline, true);
  assert.deepEqual(res.modifiedFiles, ["context-rotation.test.mjs"]);
  assert.match(res.summary, /context-rotation\.test\.mjs/);
});

test("startTranscriptWatcher triggers auto-rotation at context budget and passes handoff into fresh chat", async (t) => {
  const tmpRoot = makeTempBrain(t);
  const { binPath, logFile, nextId } = createMockAgentApi(tmpRoot);
  process.env.ANTIGRAVITY_BIN = binPath;
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:59999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "test-csrf-token";

  const project = {
    id: "proj-auto-rot",
    repoPath: process.cwd(),
    config: {
      maxContextTokens: 10000,
      maxContextTurns: 35,
      autoRotateContext: true,
      llm: { provider: "antigravity", model: "flash", thinkingLevel: "medium", agentModels: {} },
      tests: []
    }
  };
  const ticket = {
    id: "TKT-099",
    title: "Auto rotate when transcript crosses budget",
    description: "Verify automatic context rotation",
    comments: [],
    tests: []
  };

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
  assert.equal(dispatched.conversationId, nextId);
  assert.ok(getActiveRunRecord(project.id, ticket.id));

  const largeEntries = [];
  for (let i = 0; i < 36; i++) {
    largeEntries.push({
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "edit_file", args: { Path: `/repo/src/file-${i}.mjs` } }]
    });
  }
  writeTranscriptLines(dispatched.conversationId, largeEntries);

  const rotateEvent = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 4000;
    const poll = setInterval(() => {
      const found = events.find((e) => e.rotateRequested);
      if (found) {
        clearInterval(poll);
        resolve(found);
      } else if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error("Timed out waiting for rotateRequested event"));
      }
    }, 50);
  });

  assert.equal(rotateEvent.rotateRequested, true);
  assert.ok(rotateEvent.turnCount >= 35);
  assert.match(rotateEvent.handoffSummary, /Rotated from previous conversation/);

  const rotated = await rotateTicketConversation({
    project,
    ticket: { ...ticket, antigravityConversationId: dispatched.conversationId },
    model: "flash",
    thinkingLevel: "medium",
    dashboardUrl: "http://127.0.0.1:4173",
    customSummary: rotateEvent.handoffSummary
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.rotatedOffline, false);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 3);
  assert.equal(calls[1][0], "send-message");
  assert.match(String(calls[1][calls[1].length - 1]), /STOP IMMEDIATELY/);
  assert.equal(calls[2][0], "new-conversation");
  assert.ok(calls[2].some((arg) => String(arg).includes("KD TKT-099 (Pt 2):")), "Rotated conversation title must include (Pt 2) suffix");
  const secondPrompt = String(calls[2][calls[2].length - 1]);
  assert.match(secondPrompt, /## Continued From Previous Chat Handoff/);
  assert.match(secondPrompt, /file-35\.mjs/);
});

test("rotateTicketConversation reports dispatch failure cleanly without throwing", async (t) => {
  const tmpRoot = makeTempBrain(t);
  const { binPath } = createMockAgentApi(tmpRoot, { fail: true });
  process.env.ANTIGRAVITY_BIN = binPath;
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:59999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "test-csrf-token";

  const res = await rotateTicketConversation({
    project: { id: "proj-fail", repoPath: process.cwd(), config: { llm: { model: "flash" } } },
    ticket: { id: "TKT-FAIL", title: "Failure check", comments: [] },
    model: "flash"
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /simulated dispatch failure/i);
  assert.match(res.summary, /Rotated from previous conversation/);
});

test("rotateTicketConversation rejects concurrent duplicate rotation on the same ticket", async (t) => {
  const tmpRoot = makeTempBrain(t);
  const logFile = path.join(tmpRoot, "agentapi-lock.jsonl");
  const binPath = path.join(tmpRoot, "agentapi-slow");
  fs.writeFileSync(
    binPath,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      "setTimeout(() => {",
      "  console.log(JSON.stringify({ conversationId: '99999999-8888-4777-8666-555555555555' }));",
      "  process.exit(0);",
      "}, 150);"
    ].join("\n"),
    { mode: 0o755 }
  );
  fs.chmodSync(binPath, 0o755);
  process.env.ANTIGRAVITY_BIN = binPath;
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:59999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "test-csrf-token";

  const project = { id: "proj-lock", repoPath: process.cwd(), config: { llm: { model: "flash" } } };
  const ticket = { id: "TKT-LOCK", title: "Lock check", comments: [] };
  t.after(() => stopActiveRun(project.id, ticket.id));

  const [first, second] = await Promise.all([
    rotateTicketConversation({ project, ticket, model: "flash", onUpdate() {} }),
    rotateTicketConversation({ project, ticket, model: "flash", onUpdate() {} })
  ]);
  assert.equal(first.ok, true);
  assert.equal(first.conversationId, "99999999-8888-4777-8666-555555555555");
  assert.equal(second.ok, false);
  assert.match(second.error, /already in progress/i);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 1);
});

test("rotateTicketConversation and ticket re-run automatically archive superseded conversations", async (t) => {
  const tmpRoot = makeTempBrain(t);
  const archivedRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      archivedRequests.push({
        method: req.method,
        url: req.url,
        csrf: req.headers["x-antigravity-csrf-token"],
        protocol: req.headers["connect-protocol-version"],
        body
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const binPath = path.join(tmpRoot, "agentapi-seq");
  const counterFile = path.join(tmpRoot, "counter.txt");
  const ids = [
    "11111111-aaaa-4bbb-8ccc-000000000001",
    "22222222-aaaa-4bbb-8ccc-000000000002",
    "33333333-aaaa-4bbb-8ccc-000000000003"
  ];
  fs.writeFileSync(
    binPath,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      `const ids = ${JSON.stringify(ids)};`,
      `const counterFile = ${JSON.stringify(counterFile)};`,
      "if (process.argv[2] === 'send-message') { console.log('ok'); process.exit(0); }",
      "const idx = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0;",
      "fs.writeFileSync(counterFile, String(idx + 1));",
      "console.log(JSON.stringify({ conversationId: ids[idx] || ids[ids.length - 1] }));"
    ].join("\n"),
    { mode: 0o755 }
  );
  fs.chmodSync(binPath, 0o755);

  process.env.ANTIGRAVITY_BIN = binPath;
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = "archive-secret-csrf";

  const project = { id: "proj-arch", repoPath: process.cwd(), config: { llm: { model: "flash" }, tests: [] } };
  const ticket = { id: "TKT-ARCH", title: "Archive superseded chats", comments: [], tests: [] };
  t.after(() => stopActiveRun(project.id, ticket.id));

  const first = await dispatchTicketToAntigravity({ project, ticket, model: "flash", onUpdate() {} });
  assert.equal(first.ok, true);
  assert.equal(first.conversationId, ids[0]);
  assert.equal(first.archivedPrevious, false);
  assert.equal(archivedRequests.length, 0);

  const rotated = await rotateTicketConversation({
    project,
    ticket: { ...ticket, antigravityConversationId: ids[0] },
    model: "flash",
    onUpdate() {}
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.conversationId, ids[1]);
  assert.equal(rotated.archivedPrevious, true);
  assert.equal(archivedRequests.length, 1);
  assert.equal(archivedRequests[0].url, "/product.v1.ConversationService/UpdateConversation");
  assert.equal(archivedRequests[0].csrf, "archive-secret-csrf");
  assert.equal(archivedRequests[0].protocol, "1");
  assert.deepEqual(archivedRequests[0].body, {
    conversationId: ids[0],
    annotations: { archived: true }
  });

  stopActiveRun(project.id, ticket.id);
  const rerun = await dispatchTicketToAntigravity({
    project,
    ticket: { ...ticket, antigravityConversationId: ids[1] },
    model: "flash",
    onUpdate() {}
  });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.conversationId, ids[2]);
  assert.equal(rerun.archivedPrevious, true);
  assert.equal(archivedRequests.length, 2);
  assert.deepEqual(archivedRequests[1].body, {
    conversationId: ids[1],
    annotations: { archived: true }
  });

  const invalid = await archiveAntigravityConversation("not-a-valid-id");
  assert.equal(invalid.ok, false);
  assert.equal(invalid.skipped, true);
});

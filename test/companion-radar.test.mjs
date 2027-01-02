import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildCompactHandoffBrief,
  buildExpressFixPrompt,
  evaluateWorkingTreeRisk,
  redactInlineSecrets,
  scanExternalBrainSessions
} from "../src/main/companion-radar.mjs";

function writeMockTranscript(brainDir, convId, entries, mtimeMs) {
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  const payload = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(filePath, payload, "utf8");
  if (typeof mtimeMs === "number") {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
  }
  return filePath;
}

test("redactInlineSecrets strips known credential formats cleanly", () => {
  const fakeOpenAi = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
  const fakeGh = ["ghp", "1234567890abcdefghij1234567890"].join("_");
  const fakeBearer = ["Bearer", "eyJhbGciOiJIUzI1NiJ9.abcdef1234567890"].join(" ");
  const out = redactInlineSecrets(`keys: ${fakeOpenAi} ${fakeGh} ${fakeBearer}`);
  assert.equal(out.includes(fakeOpenAi), false);
  assert.equal(out.includes(fakeGh), false);
  assert.equal(out.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.match(out, /\[REDACTED\]/);
});

test("scanExternalBrainSessions sorts sessions, detects live & rot risk, computes cost, redacts secrets, and handles missing dir", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-radar-unit-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const missing = scanExternalBrainSessions({ brainDir: path.join(tmpDir, "missing") });
  assert.equal(missing.ok, true);
  assert.equal(missing.available, false);
  assert.deepEqual(missing.sessions, []);

  const brainDir = path.join(tmpDir, "brain");
  const now = 1798900000000;
  const idOld = "11111111-1111-4111-8111-111111111111";
  const idWarn = "22222222-2222-4222-8222-222222222222";
  const idHigh = "33333333-3333-4333-8333-333333333333";
  const fakeSecret = ["sk", "ant", "1234567890abcdefghij1234"].join("-");

  writeMockTranscript(brainDir, idOld, [
    { type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200, content: "Small ok session" }
  ], now - 60 * 60 * 1000);

  writeMockTranscript(brainDir, idWarn, [
    { type: "PLANNER_RESPONSE", input_tokens: 20000, cache_read_tokens: 96000, output_tokens: 1000, content: "Near context budget" }
  ], now - 10 * 60 * 1000);

  writeMockTranscript(brainDir, idHigh, [
    {
      type: "PLANNER_RESPONSE",
      input_tokens: 40000,
      cache_read_tokens: 110000,
      output_tokens: 2000,
      tool_calls: [{ name: "edit_file", arguments: { Path: "/repo/src/app.mjs", toolSummary: `Updated app.mjs with ${fakeSecret}` } }],
      content: `Finished editing using ${fakeSecret}`
    }
  ], now - 2 * 60 * 1000);

  fs.mkdirSync(path.join(brainDir, "not-a-uuid", ".system_generated", "logs"), { recursive: true });

  const res = scanExternalBrainSessions({ brainDir, limit: 5, maxContextTokens: 140000, maxContextTurns: 35, now });
  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.equal(res.sessions.length, 3);
  assert.equal(res.sessions[0].conversationId, idHigh);
  assert.equal(res.sessions[0].isLive, true);
  assert.equal(res.sessions[0].contextRotRisk, "HIGH");
  assert.deepEqual(res.sessions[0].modifiedFiles, ["app.mjs"]);
  assert.equal(res.sessions[0].lastMessage.includes(fakeSecret), false);
  assert.match(res.sessions[0].lastMessage, /\[REDACTED\]/);
  assert.equal(res.sessions[1].contextRotRisk, "WARN");
  assert.equal(res.sessions[1].isLive, true);
  assert.equal(res.sessions[2].contextRotRisk, "OK");
  assert.equal(res.sessions[2].isLive, false);
  assert.equal(res.rotWarningCount, 2);
  assert.ok(res.totalEstimatedCostUsd > 0);
  assert.ok(res.totalTokens > 0);
});

test("buildCompactHandoffBrief builds token-efficient prompt with files and dirty diff and rejects missing IDs", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-handoff-unit-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const missingId = "44444444-4444-4444-8444-444444444444";
  assert.equal(buildCompactHandoffBrief(missingId, { brainDir: tmpDir }).ok, false);
  assert.equal(buildCompactHandoffBrief("bad-id", { brainDir: tmpDir }).ok, false);

  const convId = "55555555-5555-4555-8555-555555555555";
  writeMockTranscript(tmpDir, convId, [
    {
      type: "PLANNER_RESPONSE",
      input_tokens: 15000,
      cache_read_tokens: 80000,
      output_tokens: 1200,
      tool_calls: [
        { name: "write_file", arguments: { Path: "/repo/src/main/companion-radar.mjs" } },
        { name: "edit_file", arguments: { Path: "/repo/src/main/server.mjs" } }
      ],
      content: "Wired companion endpoints and ready for tests."
    }
  ]);

  const built = buildCompactHandoffBrief(convId, {
    brainDir: tmpDir,
    projectName: "Kitchen Dashboard",
    diffSummary: { clean: false, filesChanged: 3, insertions: 120, deletions: 15 }
  });
  assert.equal(built.ok, true);
  assert.ok(built.charCount <= 1800);
  assert.ok(built.estimatedHandoffTokens > 0);
  assert.match(built.brief, /Kitchen Dashboard/);
  assert.match(built.brief, /companion-radar\.mjs/);
  assert.match(built.brief, /server\.mjs/);
  assert.match(built.brief, /3 changed file\(s\) \(\+120\/-15\)/);
  assert.match(built.brief, /Do not re-read unchanged files/);
});

test("evaluateWorkingTreeRisk classifies CLEAN, READY, CAUTION, and BLOCKED deterministically", () => {
  assert.equal(evaluateWorkingTreeRisk({ diffSummary: { clean: true } }).status, "CLEAN");
  assert.equal(evaluateWorkingTreeRisk({ diffSummary: { clean: false, filesChanged: 2, insertions: 10, deletions: 2 }, checkpointsCount: 1, lastAudit: { score: 100 } }).status, "READY");

  const noCp = evaluateWorkingTreeRisk({ diffSummary: { clean: false, filesChanged: 2, insertions: 10, deletions: 2 }, checkpointsCount: 0 });
  assert.equal(noCp.status, "CAUTION");
  assert.ok(noCp.flags.some((f) => f.code === "NO_CHECKPOINT"));

  const bigDiff = evaluateWorkingTreeRisk({ diffSummary: { clean: false, filesChanged: 12, insertions: 20, deletions: 5 }, checkpointsCount: 2 });
  assert.equal(bigDiff.status, "CAUTION");
  assert.ok(bigDiff.flags.some((f) => f.code === "LARGE_UNCOMMITTED_DIFF"));

  const lowAudit = evaluateWorkingTreeRisk({ diffSummary: { clean: false, filesChanged: 1, insertions: 5, deletions: 0 }, checkpointsCount: 1, lastAudit: { score: 75 } });
  assert.ok(lowAudit.flags.some((f) => f.code === "LOW_AUDIT_SCORE"));

  const blocked = evaluateWorkingTreeRisk({ diffSummary: { clean: false, filesChanged: 1, insertions: 5, deletions: 0 }, checkpointsCount: 1, securityReport: { blocked: true } });
  assert.equal(blocked.status, "BLOCKED");
  assert.ok(blocked.flags.some((f) => f.code === "SECRETS_BLOCKED"));
});

test("buildExpressFixPrompt returns empty string when clean and concise prompt when blocked", () => {
  assert.equal(buildExpressFixPrompt({ projectName: "Demo", gateReport: { security: { findings: [] }, tests: [{ ok: true }], audit: { findings: [] } } }), "");

  const fakeKey = ["sk", "proj", "9999999999abcdef9999999999"].join("-");
  const prompt = buildExpressFixPrompt({
    projectName: "Demo App",
    gateReport: {
      security: { findings: [{ severity: "CRITICAL", file: "src/config.mjs", line: 12, rule: "openai-key" }] },
      tests: [{ ok: false, label: "unit-tests", output: `Assertion failed while checking ${fakeKey}` }],
      audit: { findings: [{ severity: "HIGH", file: "index.html", line: 40, title: "Missing overflow wrapper" }] }
    }
  });
  assert.match(prompt, /Express Gate blocked Demo App/);
  assert.match(prompt, /src\/config\.mjs:12/);
  assert.match(prompt, /unit-tests/);
  assert.match(prompt, /index\.html:40/);
  assert.equal(prompt.includes(fakeKey), false);
  assert.match(prompt, /Fix root causes only/);
});

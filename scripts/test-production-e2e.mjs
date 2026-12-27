import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyThinkingToModel } from "../src/main/antigravity-bridge.mjs";
import { classifyGitError, normalizeGitRemoteUrl, pushToRemote } from "../src/main/git-adapter.mjs";
import { runAgentPrompt } from "../src/main/llm-adapter.mjs";
import { encodeQrMatrix, generateQrSvg, isAllowedCapacitorOrigin } from "../src/main/mobile-server.mjs";

const ROOT = process.cwd();
const PORT = 4199;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(ROOT, "data");
const BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-data-bak-"));
const TEMP_REPO = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-e2e-repo-"));
const TEMP_SKILL_SRC = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-e2e-skill-"));
const TEMP_SKILL_ID = "tmp-e2e-imported-skill";
const IMPORTED_SKILL_DEST = path.join(ROOT, ".agents", "skills", TEMP_SKILL_ID);
const MOCK_AGY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-mock-agy-"));
const MOCK_AGY_BIN = path.join(MOCK_AGY_DIR, "agentapi");
const MOCK_CF_BIN = path.join(MOCK_AGY_DIR, "cloudflared");
const MOCK_AGY_LOG = path.join(MOCK_AGY_DIR, "calls.jsonl");
const TEMP_PARENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-create-parent-"));
const TEMP_BARE_REMOTE = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-bare-remote-"));
const FAKE_CSRF = "csrf-secret-should-never-leak-98765";

function initMockAgentApi() {
  const code = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(MOCK_AGY_LOG)}, JSON.stringify(args) + "\\n");
if (args[0] === "new-conversation") {
  console.log(JSON.stringify({ conversationId: "11111111-2222-3333-4444-555555555555" }));
  process.exit(0);
}
if (args[0] === "send-message") {
  console.log("sent");
  process.exit(0);
}
process.exit(0);
`;
  fs.writeFileSync(MOCK_AGY_BIN, code, { mode: 0o755 });
  fs.chmodSync(MOCK_AGY_BIN, 0o755);

  const cfCode = `#!/usr/bin/env node
process.stderr.write("INF +--------------------------------------------------------------------------------------------+\\n");
process.stderr.write("INF |  https://kitchen-e2e-demo.trycloudflare.com                                                |\\n");
const keep = setInterval(() => {}, 1000);
process.on("SIGTERM", () => { clearInterval(keep); process.exit(0); });
`;
  fs.writeFileSync(MOCK_CF_BIN, cfCode, { mode: 0o755 });
  fs.chmodSync(MOCK_CF_BIN, 0o755);
}

function backupDir(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.cpSync(src, dst, { recursive: true });
  return true;
}

function restoreDir(src, dst) {
  if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
  if (fs.existsSync(src)) fs.cpSync(src, dst, { recursive: true });
}

function initTempRepo() {
  fs.writeFileSync(path.join(TEMP_REPO, "package.json"), JSON.stringify({
    name: "temp-e2e-app",
    description: "Temporary repo for production E2E test",
    type: "module",
    scripts: { test: "node --test test/app.test.mjs" }
  }, null, 2));
  fs.mkdirSync(path.join(TEMP_REPO, "test"), { recursive: true });
  fs.writeFileSync(path.join(TEMP_REPO, "app.mjs"), "export function add(a, b) { return a + b; }\n");
  fs.writeFileSync(path.join(TEMP_REPO, "test", "app.test.mjs"), 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../app.mjs";\ntest("adds", () => assert.equal(add(2, 3), 5));\n');
  execFileSync("git", ["init", "-b", "main"], { cwd: TEMP_REPO });
  execFileSync("git", ["config", "user.email", "e2e@example.local"], { cwd: TEMP_REPO });
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: TEMP_REPO });
  execFileSync("git", ["add", "-A"], { cwd: TEMP_REPO });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: TEMP_REPO });
}

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/state`);
      if (r.ok) return;
    } catch (_err) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("Server failed to start for E2E test");
}

async function jsonReq(urlPath, opts) {
  const res = await fetch(`${BASE}${urlPath}`, opts);
  const data = await res.json();
  return { status: res.status, data };
}

async function pollUntil(fn, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for condition");
}

const hadData = backupDir(DATA_DIR, path.join(BACKUP_DIR, "data"));
const metricsPath = path.join(ROOT, ".agents", "skill-metrics.json");
const hadMetrics = fs.existsSync(metricsPath);
const metricsBackup = hadMetrics ? fs.readFileSync(metricsPath, "utf8") : null;
initTempRepo();
initMockAgentApi();

const child = spawn(process.execPath, [path.join(ROOT, "src", "main", "server.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    ANTIGRAVITY_BIN: MOCK_AGY_BIN,
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59999",
    ANTIGRAVITY_CSRF_TOKEN: FAKE_CSRF,
    GH_BIN: "",
    MOBILE_CLOUDFLARED_BIN: MOCK_CF_BIN
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let serverStderr = "";
child.stderr.on("data", (chunk) => { serverStderr += chunk.toString(); });

let passedChecks = 0;
function ok(label) {
  passedChecks += 1;
  console.log(`  PASS [${passedChecks}] ${label}`);
}

try {
  await waitForServer();

  const homeRes = await fetch(`${BASE}/`);
  assert.equal(homeRes.status, 200);
  assert.equal(homeRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(homeRes.headers.get("x-frame-options"), "DENY");
  assert.ok(String(homeRes.headers.get("content-security-policy") || "").includes("default-src 'self'"));
  const homeHtml = await homeRes.text();
  assert.ok(homeHtml.includes("Kitchen Dashboard"));
  assert.ok(!/poteto/i.test(homeHtml));
  ok("GET / returns Kitchen Dashboard with strict security headers and zero Poteto references");

  const fontRes = await fetch(`${BASE}/assets/fonts/Silkscreen-Regular.ttf`);
  assert.equal(fontRes.status, 200);
  const travRes = await fetch(`${BASE}/assets/fonts/..%2F..%2Fpackage.json`);
  assert.equal(travRes.status, 404);
  ok("Local fonts served and path traversal blocked (404)");

  const createProj = await jsonReq("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Temp E2E", repoPath: TEMP_REPO, theme: "noma" })
  });
  assert.equal(createProj.status, 201);
  const projId = createProj.data.project.id;
  assert.ok(createProj.data.tests.length >= 1);
  ok("Imported temp git repo as a kitchen project");

  const boot1 = await jsonReq(`/api/projects/${projId}/bootstrap`, { method: "POST" });
  assert.equal(boot1.status, 200);
  assert.equal(boot1.data.created.length, 5);
  const boot2 = await jsonReq(`/api/projects/${projId}/bootstrap`, { method: "POST" });
  assert.equal(boot2.data.created.length, 0);
  assert.equal(boot2.data.skipped.length, 5);
  const pyrRes = await jsonReq(`/api/pyramid/status?projectId=${projId}`);
  assert.equal(pyrRes.status, 200);
  assert.equal(pyrRes.data.totalLayers, 5);
  assert.ok(pyrRes.data.readyCount >= 4);
  ok("Framework bootstrap creates 5 guardrail files idempotently and reports pyramid health");

  const skillsRes = await jsonReq("/api/skills");
  assert.equal(skillsRes.status, 200);
  assert.ok(skillsRes.data.skills.length >= 40);
  const detailRes = await jsonReq("/api/skills/unslop");
  assert.equal(detailRes.status, 200);
  assert.ok(detailRes.data.skill.content.length > 50);
  await jsonReq("/api/skills/toggle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "unslop", enabled: false }) });
  let afterToggle = await jsonReq("/api/skills");
  assert.equal(afterToggle.data.skills.find((s) => s.id === "unslop").enabled, false);
  await jsonReq("/api/skills/toggle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "unslop", enabled: true }) });
  await jsonReq("/api/skills/assign", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "michelin-verify", agents: ["reviewer"] }) });
  afterToggle = await jsonReq("/api/skills");
  assert.deepEqual(afterToggle.data.skills.find((s) => s.id === "michelin-verify").agents, ["reviewer"]);
  const connRes = await jsonReq("/api/skills/connections");
  assert.equal(connRes.status, 200);
  assert.ok(connRes.data.connections.reviewer.skillIds.includes("michelin-verify"));
  assert.ok(connRes.data.connections.reviewer.promptPreview.includes("michelin-verify"));
  ok("Skill manager lists 40+ skills, reads nested SKILL.md, toggles, assigns, and wires live prompts");

  const evStatus = await jsonReq("/api/evaluator/status");
  assert.equal(evStatus.status, 200);
  if (evStatus.data.available) {
    const evRun = await jsonReq("/api/evaluator/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skillId: "michelin-verify", mode: "quality-check" })
    });
    assert.equal(evRun.status, 200);
    assert.equal(evRun.data.ok, true);
    assert.ok(evRun.data.result.skillId === "michelin-verify");
    ok("NVIDIA SkillEvaluator ran quality-check and saved history");
  } else {
    ok("NVIDIA SkillEvaluator status endpoint reported binary unavailable gracefully");
  }

  const realRun = await jsonReq("/api/tests/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(realRun.status, 200);
  assert.equal(realRun.data.results[0].ok, true);
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, tests: [...createProj.data.tests, { id: "bad-rm", label: "Bad", command: "rm -rf /", enabled: true }] })
  });
  const badRun = await jsonReq("/api/tests/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, testId: "bad-rm" })
  });
  assert.equal(badRun.data.results[0].ok, false);
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, tests: createProj.data.tests })
  });
  ok("Test runner executes real node:test suite and blocks non-npm/node commands");

  const tktRes = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Add multiply helper", comment: "Include test", requireHumanReview: true })
  });
  assert.equal(tktRes.status, 201);
  const tktId = tktRes.data.ticket.id;
  await jsonReq(`/api/tickets/${tktId}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, author: "Lead", text: "Pause for approval" })
  });
  await jsonReq(`/api/tickets/${tktId}/execute?projectId=${projId}`, { method: "POST" });
  const pausedTicket = await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === tktId);
    return f && f.status === "HUMAN_REVIEW" ? f : null;
  });
  assert.equal(pausedTicket.comments.length, 2);
  await jsonReq(`/api/tickets/${tktId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, decision: "reject", comment: "Check edge case" })
  });
  await jsonReq(`/api/tickets/${tktId}/execute?projectId=${projId}`, { method: "POST" });
  await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === tktId);
    return f && f.status === "HUMAN_REVIEW" ? f : null;
  });
  const approveRes = await jsonReq(`/api/tickets/${tktId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, decision: "approve", comment: "Looks great" })
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.ticket.status, "SHIPPED");
  ok("Full ticket lifecycle: create -> comment -> run -> human review -> reject -> re-run -> approve -> shipped");

  const fakePrefix = "sk-" + "proj-";
  const fakeSecret = fakePrefix + "FAKE_TEST_SECRET_1234567890abcdef";
  const leakFile = path.join(TEMP_REPO, "leak.js");
  fs.writeFileSync(leakFile, `const key = "${fakeSecret}";\nexport default key;\n`);
  const scanBad = await jsonReq("/api/security/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(scanBad.data.ok, false);
  assert.ok(scanBad.data.blockingCount >= 1);
  const pushBlocked = await jsonReq("/api/git/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, skipSecurityCheck: true })
  });
  assert.equal(pushBlocked.status, 400);
  assert.equal(pushBlocked.data.blockedBySecurity, true);
  fs.rmSync(leakFile);
  const scanClean = await jsonReq("/api/security/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(scanClean.data.ok, true);
  ok("Pre-push security scanner detects leaked key, blocks push (400), and clears once removed");

  const selfScan = await jsonReq("/api/security/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: "proj-default" })
  });
  assert.equal(selfScan.data.ok, true, `Self-scan flagged: ${JSON.stringify(selfScan.data.findings)}`);
  ok("Self-scan of Kitchen Dashboard repo reports 0 blocking findings");

  const ns1 = await jsonReq("/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: projId, title: "Auto ship task", requireHumanReview: false }) });
  const ns2 = await jsonReq("/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: projId, title: "Morning review task", requireHumanReview: true }) });
  const startNs = await jsonReq("/api/nightshift/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: projId, maxTickets: 5 }) });
  assert.equal(startNs.status, 202);
  const nsDone = await pollUntil(async () => {
    const r = await jsonReq("/api/nightshift/status");
    return !r.data.nightShift.running && r.data.nightShift.processed >= 2 ? r.data.nightShift : null;
  }, 10000);
  assert.equal(nsDone.shipped, 1);
  assert.equal(nsDone.pausedForReview, 1);
  const stAfter = await jsonReq(`/api/state?projectId=${projId}`);
  assert.equal(stAfter.data.tickets.find((t) => t.id === ns1.data.ticket.id).status, "SHIPPED");
  assert.equal(stAfter.data.tickets.find((t) => t.id === ns2.data.ticket.id).status, "HUMAN_REVIEW");
  ok("Night Shift auto-ships safe tickets and pauses flagged tickets for morning review");

  const fwRes = await jsonReq("/api/frameworks");
  assert.equal(fwRes.status, 200);
  assert.equal(fwRes.data.frameworks.length, 3);
  assert.ok(fwRes.data.frameworks.some((f) => f.id === "lauren-tan"));
  assert.ok(fwRes.data.frameworks.some((f) => f.id === "tdd-first"));
  assert.ok(fwRes.data.frameworks.some((f) => f.id === "research-first"));
  ok("GET /api/frameworks returns 3 extensible workflow framework templates");

  const skillsNow = await jsonReq("/api/skills");
  for (const sid of ["reframe", "sharpen", "in-your-own-words"]) {
    assert.ok(skillsNow.data.skills.some((s) => s.id === sid), `Missing skill ${sid}`);
  }
  const repEmpty = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "   ", mode: "reframe" })
  });
  assert.equal(repEmpty.status, 400);
  const repPrep = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "Make the login faster and fix the broken button", mode: "prep", requireHumanReview: true })
  });
  assert.equal(repPrep.status, 200);
  assert.ok(repPrep.data.rephrased.includes("Goal:"));
  assert.ok(repPrep.data.rephrased.includes("Acceptance Criteria:"));
  assert.ok(repPrep.data.rephrased.includes("Verification:"));
  const rep1 = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "Make the login faster and fix the broken button", mode: "reframe", requireHumanReview: true })
  });
  assert.equal(rep1.status, 200);
  assert.ok(rep1.data.rephrased.includes("Goal:"));
  assert.ok(rep1.data.rephrased.includes("Verification:"));
  const rep2 = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "Improve CSV handling and handle errors cleanly", mode: "sharpen" })
  });
  assert.equal(rep2.status, 200);
  assert.ok(rep2.data.rephrased.includes("Acceptance Criteria:"));
  const rep3 = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "Make the DAG and CRDT idempotent with lint rules", mode: "in-your-own-words" })
  });
  assert.equal(rep3.status, 200);
  assert.ok(rep3.data.rephrased.includes("In Plain Words:"));
  assert.ok(rep3.data.rephrased.includes("dependency map"));
  ok("Prompt rephraser supports reframe, sharpen, in-your-own-words and rejects empty text (400)");

  const skillFolder = path.join(TEMP_SKILL_SRC, TEMP_SKILL_ID);
  fs.mkdirSync(skillFolder, { recursive: true });
  fs.writeFileSync(path.join(skillFolder, "SKILL.md"), "---\nname: tmp-e2e-imported-skill\ndescription: Temporary E2E imported skill\n---\n# Temp Skill\nVerify everything cleanly.\n");
  const badUrlImport = await jsonReq("/api/skills/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "https://evil.example/not-github/repo" })
  });
  assert.equal(badUrlImport.status, 400);
  const imp1 = await jsonReq("/api/skills/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: TEMP_SKILL_SRC })
  });
  assert.equal(imp1.status, 200);
  assert.ok(imp1.data.imported.includes(TEMP_SKILL_ID));
  const skillsAfterImp = await jsonReq("/api/skills");
  assert.ok(skillsAfterImp.data.skills.some((s) => s.id === TEMP_SKILL_ID));
  const imp2 = await jsonReq("/api/skills/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: TEMP_SKILL_SRC })
  });
  assert.equal(imp2.status, 200);
  assert.ok(imp2.data.skipped.includes(TEMP_SKILL_ID));
  ok("Skill library importer blocks non-GitHub URLs, imports local SKILL.md, and skips duplicates");

  const origTests = [...createProj.data.tests];
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projId,
      tests: [
        ...origTests,
        { id: "bad-node-e", label: "Bad node -e", command: "node -e console.log(1)", enabled: true },
        { id: "bad-npm-exec", label: "Bad npm exec", command: "npm exec foo", enabled: true }
      ]
    })
  });
  const badNodeE = await jsonReq("/api/tests/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, testId: "bad-node-e" })
  });
  assert.equal(badNodeE.data.results[0].ok, false);
  const badNpmExec = await jsonReq("/api/tests/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, testId: "bad-npm-exec" })
  });
  assert.equal(badNpmExec.data.results[0].ok, false);
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, tests: origTests })
  });
  const evilOriginRes = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ projectId: projId, kitchenName: "Hacked" })
  });
  assert.equal(evilOriginRes.status, 403);
  ok("Security hardening blocks node -e, npm exec, and cross-origin POST requests (403)");

  const hostStatus = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: "/api/state", headers: { host: "evil.example" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(hostStatus, 403);

  const badPolicy = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, humanReviewPolicy: "bypass" })
  });
  assert.equal(badPolicy.status, 400);

  const badTestsType = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, tests: "not-an-array" })
  });
  assert.equal(badTestsType.status, 400);

  const badReviewDecision = await jsonReq(`/api/tickets/${tktId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, decision: "ship-anyway" })
  });
  assert.equal(badReviewDecision.status, 400);

  const emptyComment = await jsonReq(`/api/tickets/${tktId}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "   " })
  });
  assert.equal(emptyComment.status, 400);

  const badSkillGet = await fetch(`${BASE}/api/skills/..%2Fpackage.json`);
  assert.equal(badSkillGet.status, 404);
  const badSkillToggle = await jsonReq("/api/skills/toggle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "../bad", enabled: false })
  });
  assert.equal(badSkillToggle.status, 400);

  const missingProj = await jsonReq("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Missing", repoPath: path.join(TEMP_REPO, "does-not-exist") })
  });
  assert.equal(missingProj.status, 400);
  ok("DNS rebinding Host check, config/ticket/review/skill validation, and missing repo errors pass");

  const extGit = await pushToRemote({ repoPath: TEMP_REPO, remoteUrl: "ext::sh -c id" });
  assert.equal(extGit.ok, false);
  const fileGit = await pushToRemote({ repoPath: TEMP_REPO, remoteUrl: "file:///etc/passwd" });
  assert.equal(fileGit.ok, false);
  const flagBranch = await pushToRemote({ repoPath: TEMP_REPO, branch: "--upload-pack=sh" });
  assert.equal(flagBranch.ok, false);
  const ssrfMeta = await assert.rejects(
    () => runAgentPrompt({ llmConfig: { provider: "openai", baseUrl: "http://169.254.169.254/latest/meta-data", model: "x" }, agentId: "orchestrator", ticket: { id: "T1", title: "x" } }),
    /Blocked LLM host|must use https/i
  );
  const ssrfHttp = await assert.rejects(
    () => runAgentPrompt({ llmConfig: { provider: "openai", baseUrl: "http://evil.example/v1", model: "x" }, agentId: "orchestrator", ticket: { id: "T1", title: "x" } }),
    /must use https/i
  );
  const ssrfCreds = await assert.rejects(
    () => runAgentPrompt({ llmConfig: { provider: "openai", baseUrl: "https://user:pass@api.openai.com/v1", model: "x" }, agentId: "orchestrator", ticket: { id: "T1", title: "x" } }),
    /embedded credentials/i
  );
  assert.equal(ssrfMeta, undefined);
  assert.equal(ssrfHttp, undefined);
  assert.equal(ssrfCreds, undefined);
  ok("Git remote/branch injection and LLM SSRF/credential URL attacks blocked");

  const sneakySecretPrefix = "sk-" + "proj-";
  const sneakyLeak = path.join(TEMP_REPO, "sneaky.js");
  fs.writeFileSync(sneakyLeak, `const k = "${sneakySecretPrefix}REAL_LOOKING_9988776655443322"; const note = "example";\n`);
  const sneakyScan = await jsonReq("/api/security/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  fs.rmSync(sneakyLeak);
  assert.equal(sneakyScan.data.ok, false);
  assert.ok(sneakyScan.data.blockingCount >= 1);
  ok("Pre-push scanner catches leaked secret even when line mentions 'example'");

  const dupTicketRes = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Concurrency guard test" })
  });
  const dupId = dupTicketRes.data.ticket.id;
  const [execA, execB] = await Promise.all([
    jsonReq(`/api/tickets/${dupId}/execute?projectId=${projId}`, { method: "POST" }),
    jsonReq(`/api/tickets/${dupId}/execute?projectId=${projId}`, { method: "POST" })
  ]);
  const statuses = [execA.status, execB.status].sort();
  assert.deepEqual(statuses, [202, 409]);
  await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === dupId);
    return f && f.status === "SHIPPED" ? f : null;
  });
  ok("Concurrent duplicate ticket execution guarded with 409 Conflict");

  const agyStatus = await jsonReq("/api/antigravity/status");
  assert.equal(agyStatus.status, 200);
  assert.equal(agyStatus.data.connected, true);
  assert.equal(JSON.stringify(agyStatus.data).includes(FAKE_CSRF), false);
  const modelsRes = await jsonReq("/api/models?provider=antigravity");
  assert.equal(modelsRes.status, 200);
  assert.ok(modelsRes.data.models.some((m) => m.id === "Gemini Helium (High)"));
  assert.ok(modelsRes.data.models.some((m) => m.id === "Gemini Hydrogen (Medium)"));
  assert.ok(modelsRes.data.models.some((m) => m.id === "flash"));
  const modelsDemo = await jsonReq("/api/models?provider=demo");
  assert.equal(modelsDemo.status, 200);
  assert.equal(modelsDemo.data.models[0].id, "simulation-v1");
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projId,
      humanReviewPolicy: "flagged",
      llm: { provider: "antigravity", model: "flash", baseUrl: "", apiKeyEnv: "", agentModels: { orchestrator: "flash", researcher: "flash", builder: "flash", reviewer: "flash" } }
    })
  });
  const agyTicketRes = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Antigravity bridge task", description: "Update greeting", thinkingLevel: "high", requireHumanReview: true })
  });
  const agyTicketId = agyTicketRes.data.ticket.id;
  assert.equal(agyTicketRes.data.ticket.thinkingLevel, "high");
  assert.equal(applyThinkingToModel("Gemini Helium (Medium)", "high"), "Gemini Helium (High)");
  assert.equal(applyThinkingToModel("gemini-4-carbon-high", "xhigh"), "gemini-4-carbon-high");
  assert.equal(applyThinkingToModel("gemini-4-neon-high", "xhigh"), "gemini-4-neon-xhigh");
  const execAgy = await jsonReq(`/api/tickets/${agyTicketId}/execute?projectId=${projId}`, { method: "POST" });
  assert.equal(execAgy.status, 202);
  const linkedTicket = await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === agyTicketId);
    return f && f.antigravityConversationId === "11111111-2222-3333-4444-555555555555" ? f : null;
  });
  assert.equal(linkedTicket.antigravityRunActive, true);
  const dupAgy = await jsonReq(`/api/tickets/${agyTicketId}/execute?projectId=${projId}`, { method: "POST" });
  assert.equal(dupAgy.status, 409);

  const mockCalls = fs.readFileSync(MOCK_AGY_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const createCall = mockCalls.find((a) => a[0] === "new-conversation");
  assert.ok(createCall, "Mock agentapi new-conversation not called");
  assert.ok(createCall.includes("--model=flash"));
  const promptArg = createCall[createCall.length - 1];
  assert.ok(promptArg.includes("Thinking Mode: **high**"), "Thinking mode missing from Antigravity prompt");
  const tokenMatch = promptArg.match(/"runToken":"([a-f0-9]+)"/);
  assert.ok(tokenMatch, "runToken missing from dispatched Antigravity prompt");
  const realRunToken = tokenMatch[1];

  const badCb = await jsonReq("/api/antigravity/callback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, ticketId: agyTicketId, runToken: "wrong-token", stage: "builder", state: "WORKING", message: "Spoofed" })
  });
  assert.equal(badCb.status, 403);

  const midCb = await jsonReq("/api/antigravity/callback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, ticketId: agyTicketId, runToken: realRunToken, stage: "builder", state: "WORKING", message: "Editing greeting helper", output: "Updated greeting" })
  });
  assert.equal(midCb.status, 200);
  assert.equal(midCb.data.status, "BUILDING");

  const doneCb = await jsonReq("/api/antigravity/callback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projId,
      ticketId: agyTicketId,
      runToken: realRunToken,
      stage: "reviewer",
      state: "DONE",
      message: "All checks green in Antigravity",
      output: "Verified greeting test",
      testResults: [{ id: "test", label: "Unit test", ok: true, output: "1/1 passed" }],
      done: true,
      ok: true
    })
  });
  assert.equal(doneCb.status, 200);
  assert.equal(doneCb.data.status, "HUMAN_REVIEW");

  const fwResAgy = await jsonReq("/api/antigravity/followup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, ticketId: agyTicketId, message: "Also add empty string check" })
  });
  assert.equal(fwResAgy.status, 200);
  assert.equal(fwResAgy.data.ok, true);

  const rejAgy = await jsonReq(`/api/tickets/${agyTicketId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, decision: "reject", comment: "Handle null input too" })
  });
  assert.equal(rejAgy.status, 200);
  assert.equal(rejAgy.data.agyForwarded, true);

  const callsAfter = fs.readFileSync(MOCK_AGY_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(callsAfter.filter((a) => a[0] === "send-message").length, 2);

  const pingRes = await jsonReq("/api/antigravity/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "flash_lite" })
  });
  assert.equal(pingRes.status, 200);
  assert.equal(pingRes.data.ok, true);
  assert.equal(pingRes.data.lastPing.state, "PENDING");
  const callsPing = fs.readFileSync(MOCK_AGY_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const pingPrompt = callsPing[callsPing.length - 1][callsPing[callsPing.length - 1].length - 1];
  const pingTokenMatch = pingPrompt.match(/"runToken":"([a-f0-9]+)"/);
  assert.ok(pingTokenMatch, "Ping token missing");
  const pingCb = await jsonReq("/api/antigravity/callback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ isPing: true, runToken: pingTokenMatch[1], stage: "orchestrator", state: "DONE", message: "Ping ok" })
  });
  assert.equal(pingCb.status, 200);
  assert.equal(pingCb.data.kind, "ping");
  assert.equal(pingCb.data.lastPing.state, "VERIFIED");
  const statusAfterPing = await jsonReq("/api/antigravity/status");
  assert.equal(statusAfterPing.data.lastPing.state, "VERIFIED");
  ok("Antigravity two-way bridge dispatches, guards callbacks (403), updates live state, pauses for review, forwards follow-ups/rejections, and completes round-trip ping");

  const fsDef = await jsonReq("/api/fs/defaults");
  assert.equal(fsDef.status, 200);
  assert.ok(fsDef.data.locations.length >= 1);
  const badOutside = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bad", parentDir: "/etc" })
  });
  assert.equal(badOutside.status, 400);
  const badTrav = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bad", parentDir: TEMP_PARENT_DIR, folderName: "../escape" })
  });
  assert.equal(badTrav.status, 400);
  const createdNew = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "My Fresh App", parentDir: TEMP_PARENT_DIR, theme: "kyoto-tea-house", projectIdea: "Build a clean starter app", bootstrap: true })
  });
  assert.equal(createdNew.status, 201);
  assert.ok(fs.existsSync(path.join(createdNew.data.repoPath, "package.json")));
  assert.ok(fs.existsSync(path.join(createdNew.data.repoPath, "AGENTS.md")));
  assert.ok(fs.existsSync(path.join(createdNew.data.repoPath, ".git")));
  const dupNew = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "My Fresh App", parentDir: TEMP_PARENT_DIR })
  });
  assert.equal(dupNew.status, 409);
  ok("Auto project creator makes folder + Git + smoke test + 5 guardrails, blocks /etc, traversal, and non-empty duplicates (409)");

  const provRes = await jsonReq("/api/providers/status");
  assert.equal(provRes.status, 200);
  assert.equal(provRes.data.providers.demo.ready, true);
  assert.equal(provRes.data.providers.antigravity.ready, true);
  assert.ok(["darwin", "win32", "linux"].includes(provRes.data.platform));
  assert.equal(JSON.stringify(provRes.data).includes(FAKE_CSRF), false);
  ok("GET /api/providers/status returns live connection states and platform without leaking secrets");

  assert.ok(fs.existsSync(path.join(ROOT, "desktop", "launch-desktop.mjs")));
  assert.ok(fs.existsSync(path.join(ROOT, "desktop", "windows", "Kitchen Dashboard.bat")));
  assert.ok(fs.existsSync(path.join(ROOT, "desktop", "windows", "Kitchen Dashboard (Browser).bat")));
  assert.ok(fs.existsSync(path.join(ROOT, "desktop", "windows", "Create Desktop Shortcut.ps1")));
  ok("Cross-platform desktop launcher and Windows .bat/.ps1 scripts present");

  assert.equal(normalizeGitRemoteUrl("octocat/hello-world"), "https://github.com/octocat/hello-world.git");
  assert.equal(normalizeGitRemoteUrl("github.com/octocat/hello-world"), "https://github.com/octocat/hello-world.git");
  assert.equal(normalizeGitRemoteUrl("https://github.com/octocat/hello-world"), "https://github.com/octocat/hello-world");
  assert.equal(normalizeGitRemoteUrl("git@github.com:octocat/hello-world.git"), "git@github.com:octocat/hello-world.git");
  assert.throws(() => normalizeGitRemoteUrl("https://user:secret@github.com/octocat/hello.git"), /tokens/i);
  assert.throws(() => normalizeGitRemoteUrl("ext::sh -c id"));
  assert.throws(() => normalizeGitRemoteUrl("file:///tmp/evil"));
  assert.throws(() => normalizeGitRemoteUrl("http://github.com/octocat/hello.git"));
  assert.ok(/gh auth login/i.test(classifyGitError("fatal: Authentication failed for")));
  assert.ok(/ssh key/i.test(classifyGitError("Permission denied (publickey).")));
  assert.ok(/not found/i.test(classifyGitError("ERROR: Repository not found.")));
  assert.ok(/newer commits/i.test(classifyGitError("! [rejected] main -> main (non-fast-forward)")));
  assert.ok(/internet connection/i.test(classifyGitError("fatal: Could not resolve host: github.com")));
  ok("GitHub URL normalization, credential-in-URL rejection, and error classification pass");

  const gitEnvRes = await jsonReq("/api/git/env");
  assert.equal(gitEnvRes.status, 200);
  assert.equal(gitEnvRes.data.gitInstalled, true);
  assert.ok(["darwin", "win32", "linux"].includes(gitEnvRes.data.platform));
  const ghCreate = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "GH Wired App",
      parentDir: TEMP_PARENT_DIR,
      git: { localOnly: false, remote: "origin", branch: "main", remoteUrl: "octocat/gh-wired-app" }
    })
  });
  assert.equal(ghCreate.status, 201);
  assert.equal(ghCreate.data.git.originUrl, "https://github.com/octocat/gh-wired-app.git");
  const badUrlCfg = await jsonReq("/api/git/remote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: ghCreate.data.project.id, localOnly: false, remoteUrl: "https://user:tok@github.com/a/b.git" })
  });
  assert.equal(badUrlCfg.status, 400);
  const localCfg = await jsonReq("/api/git/remote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: ghCreate.data.project.id, localOnly: true })
  });
  assert.equal(localCfg.status, 200);
  assert.equal(localCfg.data.gitConfig.localOnly, true);
  const blockedPush = await jsonReq("/api/git/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: ghCreate.data.project.id })
  });
  assert.equal(blockedPush.status, 400);
  assert.equal(blockedPush.data.localOnly, true);
  ok("GitHub env check, create-new remote wiring, token URL block, and Local-only push guard pass");

  execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: TEMP_BARE_REMOTE });
  const pushWorkDir = path.join(TEMP_PARENT_DIR, "bare-push-proj");
  fs.mkdirSync(pushWorkDir, { recursive: true });
  fs.writeFileSync(path.join(pushWorkDir, "index.js"), "export const ok = true;\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: pushWorkDir });
  execFileSync("git", ["config", "user.email", "e2e@example.local"], { cwd: pushWorkDir });
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: pushWorkDir });
  execFileSync("git", ["add", "-A"], { cwd: pushWorkDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: pushWorkDir });
  execFileSync("git", ["remote", "add", "origin", TEMP_BARE_REMOTE], { cwd: pushWorkDir });
  const impPush = await jsonReq("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bare Remote Test", repoPath: pushWorkDir })
  });
  assert.equal(impPush.status, 201);
  assert.equal(impPush.data.git.originUrl, TEMP_BARE_REMOTE);
  const preTest = await jsonReq("/api/git/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: impPush.data.project.id, remote: "origin", remoteUrl: "" })
  });
  assert.equal(preTest.status, 200);
  assert.equal(preTest.data.emptyRemote, true);
  fs.writeFileSync(path.join(pushWorkDir, "hello.txt"), "shipped\n");
  const realPush = await jsonReq("/api/git/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: impPush.data.project.id, remote: "origin", branch: "main", remoteUrl: "", message: "feat: real bare push test" })
  });
  assert.equal(realPush.status, 200);
  assert.equal(realPush.data.pushed, true);
  const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: pushWorkDir }).toString().trim();
  const bareHead = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: TEMP_BARE_REMOTE }).toString().trim();
  assert.equal(bareHead, localHead);
  const postTest = await jsonReq("/api/git/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: impPush.data.project.id, remote: "origin", remoteUrl: "" })
  });
  assert.equal(postTest.status, 200);
  assert.equal(postTest.data.emptyRemote, false);
  assert.ok(postTest.data.branches.includes("main"));
  ok("Real bare-repo push (-u HEAD:refs/heads/main), auto-prefill origin, and empty->populated remote test pass");

  const freshDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-fresh-seed-"));
  const freshChild = spawn(process.execPath, [path.join(ROOT, "src", "main", "server.mjs")], {
    cwd: ROOT,
    env: { ...process.env, PORT: "4198", KITCHEN_DATA_DIR: freshDataDir, ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_CSRF_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    let freshReady = false;
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch("http://127.0.0.1:4198/api/state"); if (r.ok) { freshReady = true; break; } } catch (_e) { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(freshReady);
    const fsRes = await fetch("http://127.0.0.1:4198/api/state").then((r) => r.json());
    assert.equal(fsRes.tickets.length, 0);
    assert.equal(fsRes.shipped.length, 0);
    const dc = await fetch("http://127.0.0.1:4198/api/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: fsRes.activeProjectId, llm: { provider: "antigravity", model: "Gemini Helium (XHigh)", thinkingLevel: "xhigh", agentModels: { orchestrator: "Gemini Helium (XHigh)", researcher: "Gemini Helium (XHigh)", builder: "Gemini Helium (XHigh)", reviewer: "Gemini Helium (XHigh)" } } })
    });
    assert.equal(dc.status, 200);
    const offTkt = await fetch("http://127.0.0.1:4198/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: fsRes.activeProjectId, title: "Offline AGY guardrail test" })
    }).then((r) => r.json());
    assert.equal(offTkt.ok, true);
    const offExec = await fetch(`http://127.0.0.1:4198/api/tickets/${offTkt.ticket.id}/execute?projectId=${fsRes.activeProjectId}`, { method: "POST" });
    assert.equal(offExec.status, 400);
    const offExecData = await offExec.json();
    assert.equal(offExecData.disconnected, true);
    ok("Fresh workspace starts with 0 fake tickets/shipped and offline Antigravity returns 400 guardrail");
  } finally {
    freshChild.kill("SIGTERM");
    await new Promise((r) => freshChild.once("exit", r));
    fs.rmSync(freshDataDir, { recursive: true, force: true });
  }

  const delTkt = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Disposable ticket" })
  });
  assert.equal(delTkt.status, 201);
  const delRes = await jsonReq(`/api/tickets/${delTkt.data.ticket.id}?projectId=${projId}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.deletedId, delTkt.data.ticket.id);
  const delAgain = await jsonReq(`/api/tickets/${delTkt.data.ticket.id}?projectId=${projId}`, { method: "DELETE" });
  assert.equal(delAgain.status, 404);
  ok("DELETE /api/tickets/:id removes queued tickets and returns 404 on repeat");

  const nonGitDir = path.join(TEMP_PARENT_DIR, "non-git-folder");
  fs.mkdirSync(nonGitDir, { recursive: true });
  const nonGitProj = await jsonReq("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Non Git Init Test", repoPath: nonGitDir })
  });
  assert.equal(nonGitProj.status, 201);
  assert.equal(nonGitProj.data.git.ok, false);
  const initRes = await jsonReq("/api/git/init", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: nonGitProj.data.project.id })
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.data.git.ok, true);
  const envData = await jsonReq("/api/git/env");
  assert.ok(envData.data.ghInstallCmd);
  assert.equal(envData.data.ghAuthCmd, "gh auth login");
  const badRepoName = await jsonReq("/api/git/create-github-repo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: nonGitProj.data.project.id, repoName: "../bad repo" })
  });
  assert.equal(badRepoName.status, 400);
  const ghTry = await jsonReq("/api/git/create-github-repo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: nonGitProj.data.project.id, repoName: "mock-missing-gh-repo", visibility: "private" })
  });
  assert.equal(ghTry.status, 400);
  assert.equal(ghTry.data.needsGh, true);
  assert.ok(/gh auth login/i.test(ghTry.data.error));
  ok("POST /api/git/init creates .git and /api/git/create-github-repo validates names and reports needsGh guidance without calling real GitHub");

  const emptyCreate = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Custom Fold", folderName: "../escape", parentDir: TEMP_PARENT_DIR })
  });
  assert.equal(emptyCreate.status, 400);
  const customFold = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Custom Display", folderName: "custom-clean-dir", parentDir: TEMP_PARENT_DIR })
  });
  assert.equal(customFold.status, 201);
  assert.ok(customFold.data.repoPath.endsWith("custom-clean-dir"));
  ok("Custom folderName supported on create-new and traversal blocked (400)");

  const strictAdd = await jsonReq("/api/tests/add", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: customFold.data.project.id,
      label: "Tutor matching accuracy",
      fileName: "tutor-match.test.mjs",
      strict: true,
      criteria: ["Matches student subject and grade", "Handles empty roster cleanly"]
    })
  });
  assert.equal(strictAdd.status, 201);
  assert.equal(strictAdd.data.filePath, "test/tutor-match.test.mjs");
  const writtenTest = fs.readFileSync(path.join(customFold.data.repoPath, "test", "tutor-match.test.mjs"), "utf8");
  assert.ok(writtenTest.includes("Matches student subject and grade"));
  assert.ok(writtenTest.includes("assert.fail"));
  const runStrict = await jsonReq("/api/project/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, kind: "test-file", target: "test/tutor-match.test.mjs" })
  });
  assert.equal(runStrict.status, 200);
  assert.equal(runStrict.data.ok, false);
  const badFileRun = await jsonReq("/api/project/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, kind: "test-file", target: "../escape.test.mjs" })
  });
  assert.equal(badFileRun.status, 400);
  ok("POST /api/tests/add always creates a real strict test file and guides failures until implemented");

  const runnables = await jsonReq(`/api/project/runnables?projectId=${customFold.data.project.id}`);
  assert.equal(runnables.status, 200);
  assert.ok(runnables.data.scripts.some((s) => s.name === "test"));
  assert.ok(runnables.data.testFiles.includes("test/tutor-match.test.mjs"));
  assert.ok(runnables.data.testFiles.includes("test/smoke.test.mjs"));
  const runSmoke = await jsonReq("/api/project/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, kind: "test-file", target: "test/smoke.test.mjs" })
  });
  assert.equal(runSmoke.status, 200);
  assert.equal(runSmoke.data.ok, true);
  fs.writeFileSync(path.join(customFold.data.repoPath, "src", "hello.mjs"), 'console.log("hello-runner");\n');
  const runEntry = await jsonReq("/api/project/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, kind: "entry", target: "src/hello.mjs" })
  });
  assert.equal(runEntry.status, 200);
  assert.equal(runEntry.data.ok, true);
  assert.ok(runEntry.data.stdout.includes("hello-runner"));
  ok("Project Runner discovers scripts/test files/src entrypoints and runs them cleanly inside repo");

  const lockOn = await jsonReq(`/api/projects/${customFold.data.project.id}/initializing`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ initializing: true })
  });
  assert.equal(lockOn.data.initializing, true);
  const blockedAdd = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, title: "Should be locked" })
  });
  assert.equal(blockedAdd.status, 409);
  const lockOff = await jsonReq(`/api/projects/${customFold.data.project.id}/initializing`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ initializing: false })
  });
  assert.equal(lockOff.data.initializing, false);
  const allowedAdd = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, title: "Unlocked task" })
  });
  assert.equal(allowedAdd.status, 201);
  ok("Initialization lock returns 409 while initializing and unlocks cleanly afterward");

  const autoCfg = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, autonomyMode: "autonomous", maxAutoTickets: 4 })
  });
  assert.equal(autoCfg.status, 200);
  assert.equal(autoCfg.data.config.autonomyMode, "autonomous");
  assert.equal(autoCfg.data.config.maxAutoTickets, 4);
  const stopRes = await jsonReq("/api/run/stop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id })
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.ok, true);
  ok("Autonomy mode config + guardrails cap + emergency POST /api/run/stop pass");

  const skillPrep = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, text: "make login faster and handle bad emails", mode: "prep" })
  });
  assert.equal(skillPrep.status, 200);
  assert.ok(Array.isArray(skillPrep.data.skillsApplied) && skillPrep.data.skillsApplied.includes("reframe"));
  assert.ok(/Circuit Breaker/i.test(skillPrep.data.rephrased));
  ok("Skill-backed prompt rephraser reads SKILL.md rules and includes 3-retry circuit breaker");

  const gameRes = await fetch(`${BASE}/api/gamification`);
  assert.equal(gameRes.status, 404);
  const homeCheckHtml = await (await fetch(`${BASE}/`)).text();
  assert.ok(!/hud-xp-pill|Kitchen Quest|view-quests/i.test(homeCheckHtml));
  for (const ratio of ["16:9", "16:10", "21:9", "4:3", "1:1", "9:16"]) {
    assert.ok(homeCheckHtml.includes(`value="${ratio}"`), `Missing display ratio ${ratio}`);
  }
  ok("XP gamification completely removed (404) and all 6 display ratios present");

  const ovCfg = await jsonReq(`/api/overnight/config?projectId=${customFold.data.project.id}`);
  assert.equal(ovCfg.status, 200);
  assert.ok(/Always Proceed \(Turbo\)/i.test(ovCfg.data.permissions.remotePreset));
  assert.ok(ovCfg.data.permissions.denyRules.includes("git push origin main"));
  const ovScaf = await jsonReq("/api/overnight/scaffold", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id })
  });
  assert.equal(ovScaf.status, 200);
  for (const fname of ["tasks.json", "TASKS.md", "DECISIONS.md", "HANDOFF.md"]) {
    assert.ok(fs.existsSync(path.join(customFold.data.repoPath, fname)), `Missing ${fname}`);
  }
  const ovSwarm = await jsonReq("/api/overnight/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, mode: "swarm", environment: "remote", maxRetries: 3, continuousLoop: true })
  });
  assert.equal(ovSwarm.status, 200);
  assert.ok(ovSwarm.data.prompt.startsWith("/swarm"));
  assert.ok(/Continuous Improvement Loop/i.test(ovSwarm.data.prompt));
  assert.ok(/3 times in a row/i.test(ovSwarm.data.prompt));
  ok("Overnight Remote Agents harness scaffolds 4 files and generates contained /swarm continuous prompt");

  const mobOff = await jsonReq("/api/mobile/status");
  assert.equal(mobOff.data.enabled, false);
  const mobOn = await jsonReq("/api/mobile/toggle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true })
  });
  assert.equal(mobOn.status, 200);
  assert.equal(mobOn.data.enabled, true);
  assert.ok(mobOn.data.port > 0 && mobOn.data.token.length >= 32);
  const manifestRes = await fetch(`http://127.0.0.1:${mobOn.data.port}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  const iconRes = await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile-icon.svg`);
  assert.equal(iconRes.status, 200);
  const swRes = await fetch(`http://127.0.0.1:${mobOn.data.port}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.ok(/javascript/i.test(swRes.headers.get("content-type") || ""));
  const swCode = await swRes.text();
  assert.ok(swCode.includes("kitchen-mobile-shell-v1") && swCode.includes("/api/") && swCode.includes("token"));
  new Function(swCode);
  const unauthMob = await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile`);
  assert.equal(unauthMob.status, 401);
  const authMob = await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile?token=${mobOn.data.token}`);
  assert.equal(authMob.status, 200);
  assert.ok(/worker-src 'self'/.test(authMob.headers.get("content-security-policy") || ""));
  assert.ok(/HttpOnly/.test(authMob.headers.get("set-cookie") || "") && /SameSite=Strict/.test(authMob.headers.get("set-cookie") || ""));
  const authMobHttps = await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile?token=${mobOn.data.token}`, { headers: { "x-forwarded-proto": "https" } });
  assert.equal(authMobHttps.status, 200);
  assert.ok(/;\s*Secure/.test(authMobHttps.headers.get("set-cookie") || ""));
  const authMobHtml = await authMob.text();
  assert.ok(!/Kitchen Quest|m-xp-card/i.test(authMobHtml));
  assert.ok(authMobHtml.includes("m-offline-banner") && authMobHtml.includes("m-btn-add-only") && authMobHtml.includes("m-log-empty"));
  assert.ok(authMobHtml.includes("/api/project/runnables") && authMobHtml.includes("min-height:44px"));
  const mobScriptMatch = authMobHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(mobScriptMatch, "Missing inline script in /mobile HTML");
  new Function(mobScriptMatch[1]);
  assert.equal(isAllowedCapacitorOrigin("capacitor://localhost"), true);
  assert.equal(isAllowedCapacitorOrigin("ionic://localhost"), true);
  assert.equal(isAllowedCapacitorOrigin("https://localhost"), true);
  assert.equal(isAllowedCapacitorOrigin("http://localhost:5173"), true);
  assert.equal(isAllowedCapacitorOrigin("http://127.0.0.1:4193"), true);
  assert.equal(isAllowedCapacitorOrigin("https://evil.example"), false);
  assert.equal(isAllowedCapacitorOrigin("http://localhost.evil.com"), false);
  assert.equal(isAllowedCapacitorOrigin("*"), false);
  assert.equal(isAllowedCapacitorOrigin("http://127.0.0.1:99999"), false);
  for (let i = 0; i < 12; i++) {
    const preOk = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/state`, {
      method: "OPTIONS",
      headers: { origin: "capacitor://localhost", "x-forwarded-for": "198.51.100.77" }
    });
    assert.equal(preOk.status, 204);
    assert.equal(preOk.headers.get("access-control-allow-origin"), "capacitor://localhost");
    assert.ok((preOk.headers.get("access-control-allow-headers") || "").includes("x-kitchen-token"));
  }
  const capAuthedAfterPre = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/state`, {
    headers: { origin: "capacitor://localhost", "x-kitchen-token": mobOn.data.token, "x-forwarded-for": "198.51.100.77" }
  });
  assert.equal(capAuthedAfterPre.status, 200);
  assert.equal(capAuthedAfterPre.headers.get("access-control-allow-origin"), "capacitor://localhost");
  assert.equal(capAuthedAfterPre.headers.get("cross-origin-resource-policy"), "cross-origin");
  const preDisallowedPath = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/config`, {
    method: "OPTIONS",
    headers: { origin: "capacitor://localhost" }
  });
  assert.equal(preDisallowedPath.status, 403);
  const preEvil = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/state`, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example" }
  });
  assert.equal(preEvil.status, 403);
  assert.equal(preEvil.headers.get("access-control-allow-origin"), null);
  const getEvil = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/state`, {
    headers: { origin: "https://evil.example", "x-kitchen-token": mobOn.data.token }
  });
  assert.equal(getEvil.status, 200);
  assert.equal(getEvil.headers.get("access-control-allow-origin"), null);
  const authApi = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/state`, { headers: { "x-kitchen-token": mobOn.data.token } });
  assert.equal(authApi.status, 200);
  const mobForbidden1 = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/config`, { method: "POST", headers: { "x-kitchen-token": mobOn.data.token, "content-type": "application/json" }, body: "{}" });
  assert.equal(mobForbidden1.status, 403);
  const mobForbidden2 = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/git/push`, { method: "POST", headers: { "x-kitchen-token": mobOn.data.token, "content-type": "application/json" }, body: "{}" });
  assert.equal(mobForbidden2.status, 403);
  const mobCommentTkt = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, title: "Mobile comment target", description: "Verify mobile detail comments" })
  });
  assert.equal(mobCommentTkt.status, 201);
  const mobCommentRes = await fetch(`http://127.0.0.1:${mobOn.data.port}/api/tickets/${mobCommentTkt.data.ticket.id}/comments`, {
    method: "POST",
    headers: { "x-kitchen-token": mobOn.data.token, "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, author: "Mobile Companion", text: "Verified from phone E2E" })
  });
  assert.equal(mobCommentRes.status, 200);
  const mobCommentJson = await mobCommentRes.json();
  assert.ok(mobCommentJson.ticket.comments.some((c) => c.text === "Verified from phone E2E"));
  const tunnelOn = await jsonReq("/api/mobile/remote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "start", provider: "cloudflared" })
  });
  assert.equal(tunnelOn.status, 200);
  assert.equal(tunnelOn.data.status.remote.status, "live");
  assert.ok(tunnelOn.data.status.remoteUrl.startsWith("https://kitchen-e2e-demo.trycloudflare.com/mobile?token="));
  const qrSamples = [
    mobOn.data.url,
    `http://100.88.12.5:${mobOn.data.port}/mobile?token=${mobOn.data.token}`,
    tunnelOn.data.status.remoteUrl,
    `${tunnelOn.data.status.remoteUrl}&extra=${"a".repeat(80)}`
  ];
  for (const sampleUrl of qrSamples) {
    const qr = generateQrSvg(sampleUrl, { ecLevel: "M" });
    assert.ok(qr.version >= 1 && qr.version <= 10);
    assert.equal(qr.size, 17 + 4 * qr.version);
    assert.equal(qr.modules[qr.size - 8][8], 1);
    assert.ok(qr.svg.startsWith("<svg ") && qr.svg.endsWith("</svg>"));
    assert.equal(/src=[\x22\x27]https?:[/][/]|href=[\x22\x27]https?:[/][/]/i.test(qr.svg), false);
    const mat = encodeQrMatrix(sampleUrl, { ecLevel: "L" });
    assert.equal(mat.ecLevel, "L");
  }
  assert.ok(homeCheckHtml.includes("mob-qr-panel") && homeCheckHtml.includes("mob-qr-svg") && homeCheckHtml.includes("btn-mob-qr-wifi"));
  assert.ok(fs.existsSync(path.join(ROOT, "mobile-app", "capacitor.config.json")));
  assert.ok(fs.existsSync(path.join(ROOT, "mobile-app", "dist", "index.html")));
  const tunnelOff = await jsonReq("/api/mobile/remote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "stop" })
  });
  assert.equal(tunnelOff.status, 200);
  assert.equal(tunnelOff.data.status.remote.status, "off");
  for (let i = 0; i < 8; i++) {
    await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile?token=badtoken`, { headers: { "x-forwarded-for": "203.0.113.99" } });
  }
  const locked = await fetch(`http://127.0.0.1:${mobOn.data.port}/mobile?token=${mobOn.data.token}`, { headers: { "x-forwarded-for": "203.0.113.99" } });
  assert.equal(locked.status, 429);
  const mobOff2 = await jsonReq("/api/mobile/toggle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(mobOff2.data.enabled, false);
  ok("Mobile Companion PWA, /sw.js, offline QR SVG, Capacitor CORS allowlist, runnables fallback, comments proxy, strict 403/429 guards, remote HTTPS tunnel, and clean shutdown pass");

  const apprTkt = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, title: "Unified approval check", requireHumanReview: true })
  });
  assert.equal(apprTkt.status, 201);
  const apprRes = await jsonReq("/api/approvals/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, ticketId: apprTkt.data.ticket.id, decision: "approve", comment: "LGTM from dashboard" })
  });
  assert.equal(apprRes.status, 200);
  assert.equal(apprRes.data.action, "approved");
  ok("Unified in-dashboard POST /api/approvals/action approves tickets cleanly");

  const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-empty-e2e-"));
  const emptyPort = 4201;
  const emptyChild = spawn(process.execPath, ["src/main/server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(emptyPort), KITCHEN_DATA_DIR: emptyDataDir, KITCHEN_START_EMPTY: "1" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    let readyEmpty = false;
    for (let i = 0; i < 40; i++) {
      try {
        const probe = await fetch(`http://127.0.0.1:${emptyPort}/api/state`);
        if (probe.ok) { readyEmpty = true; break; }
      } catch (_err) { }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(readyEmpty, true, "KITCHEN_START_EMPTY server failed to start");
    const eState = await (await fetch(`http://127.0.0.1:${emptyPort}/api/state`)).json();
    assert.equal(eState.projects.length, 0);
    assert.equal(eState.activeProjectId, "");
    assert.equal(eState.tickets.length, 0);
    assert.equal(eState.shipped.length, 0);
    assert.equal(eState.emptyWorkspace, true);
    const ePyr = await fetch(`http://127.0.0.1:${emptyPort}/api/pyramid/status`);
    assert.equal(ePyr.status, 200);
    const eRunnables = await fetch(`http://127.0.0.1:${emptyPort}/api/project/runnables`);
    assert.equal(eRunnables.status, 200);
    const eGit = await fetch(`http://127.0.0.1:${emptyPort}/api/git/status`);
    assert.equal(eGit.status, 200);
    const eOvn = await fetch(`http://127.0.0.1:${emptyPort}/api/overnight/config`);
    assert.equal(eOvn.status, 200);
    const eBlockedTkt = await fetch(`http://127.0.0.1:${emptyPort}/api/tickets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Should require project" })
    });
    assert.equal(eBlockedTkt.status, 400);
    const eAdded = await (await fetch(`http://127.0.0.1:${emptyPort}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Brand New", repoPath: TEMP_REPO, git: { localOnly: true } })
    })).json();
    assert.equal(eAdded.ok, true);
    const eAfterAdd = await (await fetch(`http://127.0.0.1:${emptyPort}/api/state`)).json();
    assert.equal(eAfterAdd.projects.length, 1);
    const eDel = await (await fetch(`http://127.0.0.1:${emptyPort}/api/projects/${encodeURIComponent(eAdded.project.id)}`, { method: "DELETE" })).json();
    assert.equal(eDel.ok, true);
    const eAfterDel = await (await fetch(`http://127.0.0.1:${emptyPort}/api/state`)).json();
    assert.equal(eAfterDel.projects.length, 0);
    assert.equal(eAfterDel.activeProjectId, "");
  } finally {
    if (emptyChild.exitCode === null && emptyChild.signalCode === null) {
      emptyChild.kill("SIGTERM");
      await new Promise((r) => emptyChild.once("exit", r));
    }
    fs.rmSync(emptyDataDir, { recursive: true, force: true });
  }
  ok("KITCHEN_START_EMPTY=1 starts with 0 projects, serves 200 read endpoints, and DELETE /api/projects/:id resets cleanly to 0");

  console.log(`Production E2E suite passed (${passedChecks}/${passedChecks} checks).`);
} catch (err) {
  if (serverStderr) console.error("Server stderr:", serverStderr);
  throw err;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  }
  if (hadData) restoreDir(path.join(BACKUP_DIR, "data"), DATA_DIR);
  else if (fs.existsSync(DATA_DIR)) fs.rmSync(DATA_DIR, { recursive: true, force: true });
  if (hadMetrics && metricsBackup !== null) fs.writeFileSync(metricsPath, metricsBackup, "utf8");
  else if (!hadMetrics && fs.existsSync(metricsPath)) fs.rmSync(metricsPath, { force: true });
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  fs.rmSync(TEMP_REPO, { recursive: true, force: true });
  fs.rmSync(TEMP_SKILL_SRC, { recursive: true, force: true });
  fs.rmSync(MOCK_AGY_DIR, { recursive: true, force: true });
  fs.rmSync(TEMP_PARENT_DIR, { recursive: true, force: true });
  fs.rmSync(TEMP_BARE_REMOTE, { recursive: true, force: true });
  if (fs.existsSync(IMPORTED_SKILL_DEST)) fs.rmSync(IMPORTED_SKILL_DEST, { recursive: true, force: true });
}

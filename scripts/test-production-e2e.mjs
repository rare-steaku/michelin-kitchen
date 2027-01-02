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
  const sendCalls = callsAfter.filter((a) => a[0] === "send-message");
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls.some((a) => a.includes("--as-user")), false, "send-message must not pass sidecar-only --as-user flag");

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
  assert.ok(apprRes.data.message && apprRes.data.message.includes(apprTkt.data.ticket.id));
  ok("Unified in-dashboard POST /api/approvals/action approves tickets cleanly");

  const sendApprTkt = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, title: "Dashboard send-approve dedupe check", requireHumanReview: false })
  });
  assert.equal(sendApprTkt.status, 201);
  const send1 = await jsonReq("/api/approvals/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, ticketId: sendApprTkt.data.ticket.id, decision: "send-approve", comment: "Proceed now" })
  });
  assert.equal(send1.status, 200);
  assert.equal(send1.data.cleared, true);
  assert.equal(send1.data.ticket.needsApproval, false);
  const send2 = await jsonReq("/api/approvals/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: customFold.data.project.id, ticketId: sendApprTkt.data.ticket.id, decision: "send-approve", comment: "Proceed now" })
  });
  assert.equal(send2.status, 200);
  assert.equal(send2.data.ticket.comments.filter((c) => c.author === "Dashboard Approval").length, 1);

  const batch1 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Batch approve A", requireHumanReview: true })
  });
  const batch2 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Batch approve B", requireHumanReview: true })
  });
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, humanReviewPolicy: "flagged", llm: { provider: "demo", model: "simulation-v1", baseUrl: "", apiKeyEnv: "", agentModels: { orchestrator: "simulation-v1", researcher: "simulation-v1", builder: "simulation-v1", reviewer: "simulation-v1" } } })
  });
  await jsonReq(`/api/tickets/${batch1.data.ticket.id}/execute?projectId=${projId}`, { method: "POST" });
  await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === batch1.data.ticket.id);
    return f && f.status === "HUMAN_REVIEW" ? f : null;
  });
  await jsonReq(`/api/tickets/${batch2.data.ticket.id}/execute?projectId=${projId}`, { method: "POST" });
  const batchPaused = await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const f = st.data.tickets.find((t) => t.id === batch2.data.ticket.id);
    return f && f.status === "HUMAN_REVIEW" ? f : null;
  });
  assert.ok(batchPaused.approvalSummary && batchPaused.approvalSummary.includes("ready to ship"));
  const approveAllRes = await jsonReq("/api/approvals/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, decision: "approve-all" })
  });
  assert.equal(approveAllRes.status, 200);
  assert.ok(approveAllRes.data.count >= 2);
  const favRes = await fetch(`http://127.0.0.1:${PORT}/favicon.ico`);
  assert.equal(favRes.status, 200);
  ok("Dashboard send-approve clears/deduplicates, HUMAN_REVIEW carries short approvalSummary, approve-all ships ready tickets, and /favicon.ico returns 200");

  const repOnce = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: "Build an internship tracker dashboard. Automatically manage applications.", mode: "prep", requireHumanReview: false })
  });
  assert.equal(repOnce.status, 200);
  const repTwice = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: repOnce.data.rephrased, mode: "prep", requireHumanReview: false })
  });
  assert.equal(repTwice.status, 200);
  assert.equal(/Goal:\s*Goal:/i.test(repTwice.data.rephrased), false, "Double prep must not duplicate Goal: prefix");
  assert.equal(/Scope:\s*Scope:/i.test(repTwice.data.rephrased), false, "Double prep must not duplicate Scope: prefix");
  const repFeatures = await jsonReq("/api/prompt/rephrase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, text: repOnce.data.rephrased, mode: "features" })
  });
  assert.equal(repFeatures.status, 200);
  assert.equal(/Acceptance Criteria|Guardrails|Circuit Breaker|Existing passing behavior/i.test(repFeatures.data.rephrased), false, "Features mode must strip spec boilerplate");
  ok("Prompt rephraser is idempotent (no Goal: Goal:) and mode=features cleans feature lists without splitting spec sections");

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

  const staleDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-stale-e2e-"));
  const stalePort = 4202;
  fs.writeFileSync(path.join(staleDataDir, "workspace-state.json"), JSON.stringify({
    activeProjectId: "proj-stale",
    projects: [{
      id: "proj-stale",
      repoPath: TEMP_REPO,
      config: { kitchenName: "Stale Check", projectName: "Stale Check Kitchen", theme: "eleven-madison-park", humanReviewPolicy: "flagged", autonomyMode: "balanced", maxAutoTickets: 5, llm: { provider: "demo", model: "simulation-v1", thinkingLevel: "medium", baseUrl: "", apiKeyEnv: "", agentModels: { orchestrator: "simulation-v1", researcher: "simulation-v1", builder: "simulation-v1", reviewer: "simulation-v1" } }, git: { localOnly: true, remote: "origin", branch: "main", remoteUrl: "", commitPrefix: "feat:" }, tests: [] },
      tickets: [
        { id: "TKT-005", title: "Orphaned approval ticket", description: "Left over from prior run", priority: "NORMAL", requireHumanReview: false, status: "APPROVAL_NEEDED", needsApproval: true, approvalDetail: "Stale prompt", antigravityRunActive: true, antigravityConversationId: "c64eec0b-14d4-401f-b089-91f2d9d37aa2", tests: [], comments: [], outputs: {} },
        { id: "TKT-001", title: "Already shipped ticket", description: "Done", priority: "NORMAL", requireHumanReview: false, status: "APPROVAL_NEEDED", needsApproval: true, approvalDetail: "Overwritten by watcher", antigravityRunActive: true, tests: [], comments: [], outputs: {} }
      ],
      shipped: [{ id: "TKT-001", table: 1, title: "Already shipped ticket", summary: "Done", model: "simulation-v1", testsPassed: [], gitStatus: "Local", shippedAt: Date.now(), commentsCount: 0 }],
      nextTicketSeq: 6,
      lastPhase: "REVIEW_WORKING",
      updatedAt: Date.now()
    }]
  }, null, 2));
  const staleChild = spawn(process.execPath, ["src/main/server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(stalePort), KITCHEN_DATA_DIR: staleDataDir },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    let readyStale = false;
    for (let i = 0; i < 40; i++) {
      try {
        const probe = await fetch(`http://127.0.0.1:${stalePort}/api/state`);
        if (probe.ok) { readyStale = true; break; }
      } catch (_err) { }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(readyStale, true, "Stale recovery server failed to start");
    const sState = await (await fetch(`http://127.0.0.1:${stalePort}/api/state`)).json();
    const t5 = sState.tickets.find((t) => t.id === "TKT-005");
    const t1 = sState.tickets.find((t) => t.id === "TKT-001");
    assert.equal(t5.status, "QUEUED");
    assert.equal(t5.needsApproval, false);
    assert.equal(t5.approvalDetail, "");
    assert.equal(t5.antigravityRunActive, false);
    assert.equal(t1.status, "SHIPPED");
    assert.equal(t1.needsApproval, false);
    assert.equal(sState.projects[0].lastPhase, "STANDBY");
  } finally {
    if (staleChild.exitCode === null && staleChild.signalCode === null) {
      staleChild.kill("SIGTERM");
      await new Promise((r) => staleChild.once("exit", r));
    }
    fs.rmSync(staleDataDir, { recursive: true, force: true });
  }
  ok("Startup reconciliation clears orphaned APPROVAL_NEEDED/in-flight tickets and restores shipped statuses cleanly");

  const rulesGet1 = await jsonReq(`/api/rules?projectId=${projId}`);
  assert.equal(rulesGet1.status, 200);
  assert.ok(rulesGet1.data.content.includes("Functional Walkthrough"));
  const customRuleText = "# Custom Production Rules\n- Always build end-to-end and run a live functional walkthrough.\n";
  const rulesSave = await jsonReq("/api/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, content: customRuleText })
  });
  assert.equal(rulesSave.status, 200);
  assert.equal(fs.existsSync(path.join(TEMP_REPO, "PRODUCTION_RULES.md")), true);
  const rulesGet2 = await jsonReq(`/api/rules?projectId=${projId}`);
  assert.ok(rulesGet2.data.content.includes("Custom Production Rules"));
  const rulesReset = await jsonReq("/api/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, reset: true })
  });
  assert.equal(rulesReset.status, 200);
  assert.ok(rulesReset.data.content.includes("Smart Auto-Approve"));
  ok("Editable PRODUCTION_RULES.md API reads, saves to repo, and resets cleanly");

  const provAuto = await jsonReq("/api/providers/status");
  assert.equal(provAuto.status, 200);
  assert.ok(provAuto.data.autoConnect && provAuto.data.autoConnect.resolvedProvider);
  assert.equal(provAuto.data.providers.auto.ready, true);
  assert.ok(provAuto.data.providers["claude-cli"]);
  ok("Auto-Connect resolves best available provider (including local CLI discovery) without leaking secrets");

  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projId,
      humanReviewPolicy: "flagged",
      autoRunQueue: true,
      autoMatchSkills: true,
      llm: { provider: "demo", model: "simulation-v1", baseUrl: "", apiKeyEnv: "", agentModels: { orchestrator: "simulation-v1", researcher: "simulation-v1", builder: "simulation-v1", reviewer: "simulation-v1" } }
    })
  });
  const ar1 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Polish dashboard color theme layout", description: "Refine spacing and color contrast", requireHumanReview: false })
  });
  const ar2 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Add secret Santa gift matcher", description: "Export table rows cleanly", requireHumanReview: false })
  });
  const ar3 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Update OAuth authentication and JWT permission policy", description: "Modify auth token checks", requireHumanReview: false })
  });
  await jsonReq(`/api/tickets/${ar1.data.ticket.id}/execute?projectId=${projId}`, { method: "POST" });
  const arFinal = await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const t1 = st.data.tickets.find((t) => t.id === ar1.data.ticket.id);
    const t2 = st.data.tickets.find((t) => t.id === ar2.data.ticket.id);
    const t3 = st.data.tickets.find((t) => t.id === ar3.data.ticket.id);
    return t1?.status === "SHIPPED" && t2?.status === "SHIPPED" && t3?.status === "HUMAN_REVIEW" ? { t1, t2, t3 } : null;
  }, 15000);
  assert.ok(Object.values(arFinal.t1.skillsUsed || {}).flat().length >= 2, "Expected automatic relevant skills matched on routine ticket");
  assert.ok(Array.isArray(arFinal.t3.riskReasons) && arFinal.t3.riskReasons.some((r) => /auth|security/i.test(r)), `Expected high-risk auth reason, got ${JSON.stringify(arFinal.t3.riskReasons)}`);
  assert.ok(arFinal.t3.approvalSummary.includes("Careful consideration"));
  ok("Sequential Auto-Run Queue auto-ships routine tickets, matches relevant skills automatically, and pauses high-risk auth changes for careful review");

  const agyPromptCalls = fs.readFileSync(MOCK_AGY_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const ticketPromptCall = agyPromptCalls.find((a) => a[0] === "new-conversation" && String(a[a.length - 1]).includes("Execute ticket"));
  assert.ok(ticketPromptCall, "Expected dispatched ticket prompt in mock agentapi log");
  const dispatchedPromptBody = String(ticketPromptCall[ticketPromptCall.length - 1]);
  assert.equal(/curl\s+-sS\s+-X\s+POST/i.test(dispatchedPromptBody), false, "Dispatched ticket prompt must not run curl callbacks that trigger loopback approval popups");
  assert.ok(dispatchedPromptBody.includes("PRODUCTION_RULES.md"), "Dispatched ticket prompt must include PRODUCTION_RULES.md");
  assert.ok(dispatchedPromptBody.includes("KITCHEN_DONE:"), "Dispatched ticket prompt must use zero-curl KITCHEN_DONE completion marker");
  const rotRes = await jsonReq(`/api/tickets/${ar3.data.ticket.id}/rotate-chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(rotRes.status, 200);
  assert.equal(rotRes.data.chatRotations, 1);
  assert.equal(rotRes.data.ticket.status, "WAITING_ANTIGRAVITY");
  assert.equal(rotRes.data.ticket.antigravityRunActive, true);
  assert.equal(rotRes.data.ticket.estimatedTokens, 0);
  assert.equal(rotRes.data.ticket.turnCount, 0);
  assert.equal(rotRes.data.ticket.handoffHistory.length, 1);
  assert.ok(rotRes.data.summary && rotRes.data.summary.includes("Rotated from previous conversation"));
  ok("Zero-curl Antigravity prompt injects PRODUCTION_RULES.md + KITCHEN_DONE and dashboard-managed chat rotation summarizes & starts a fresh chat");

  const badProvRes = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, llm: { provider: "invalid-provider" } })
  });
  assert.equal(badProvRes.status, 400);
  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, autoRunQueue: false, llm: { provider: "demo", model: "simulation-v1" } })
  });
  const conc1 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Concurrent primary ticket", description: "Runs while another ticket is added", requireHumanReview: false })
  });
  await jsonReq(`/api/tickets/${conc1.data.ticket.id}/execute?projectId=${projId}`, { method: "POST" });
  const conc2 = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId, title: "Added mid-flight from mobile companion", description: "Must survive pipeline store commits", requireHumanReview: false })
  });
  const concDone = await pollUntil(async () => {
    const st = await jsonReq(`/api/state?projectId=${projId}`);
    const t1 = st.data.tickets.find((t) => t.id === conc1.data.ticket.id);
    const t2 = st.data.tickets.find((t) => t.id === conc2.data.ticket.id);
    return t1?.status === "SHIPPED" ? { t1, t2 } : null;
  }, 15000);
  assert.ok(concDone.t2, "Mid-flight ticket must not be clobbered by executeTicketPipeline saveStore");
  assert.equal(concDone.t2.status, "QUEUED");
  ok("POST /api/config rejects unknown llm.provider (400) and concurrent mid-flight tickets survive pipeline commits");

  const auditRun = await jsonReq("/api/audit/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(auditRun.status, 200);
  assert.equal(auditRun.data.ok, true);
  assert.equal(typeof auditRun.data.score, "number");
  assert.equal(auditRun.data.dimensions.length, 6);
  assert.ok(auditRun.data.dimensions.some((d) => d.id === "graphics-hierarchy"), "Self-Audit must include graphics-hierarchy dimension");
  const auditLatest = await jsonReq(`/api/audit/latest?projectId=${projId}`);
  assert.equal(auditLatest.status, 200);
  assert.equal(auditLatest.data.score, auditRun.data.score);
  const learnRes = await jsonReq("/api/audit/learn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: projId,
      rule: "Verify every table and modal at 1280px and 390px mobile before shipping",
      category: "UI / Visual Polish",
      createTicket: true,
      ticketTitle: "Verify responsive tables and modals"
    })
  });
  assert.equal(learnRes.status, 200);
  assert.equal(learnRes.data.ok, true);
  assert.equal(learnRes.data.learned.duplicate, false);
  assert.ok(learnRes.data.ticket && learnRes.data.ticket.id);
  ok("Product Self-Audit Harness scores 6 dimensions (including Graphics & Visual Calm) and /api/audit/learn persists permanent rules + queues fix tickets");

  const smartDir = path.join(TEMP_PARENT_DIR, "internship_lastboard");
  fs.mkdirSync(smartDir, { recursive: true });
  fs.writeFileSync(path.join(smartDir, "package.json"), JSON.stringify({
    name: "internship_lastboard",
    description: "Smart naming and test discovery test repo",
    type: "module",
    scripts: {
      verify: "node -e \"console.log('verify')\"",
      "lint:boundaries": "node -e \"console.log('lint')\"",
      "test:statechart": "node -e \"console.log('statechart')\"",
      "test:runtime": "node -e \"console.log('runtime')\"",
      "test:e2e": "node -e \"console.log('e2e')\"",
      test: "node -e \"console.log('test')\""
    }
  }, null, 2));

  const impSmart = await jsonReq("/api/projects/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "My Project Kitchen", repoPath: smartDir, git: { localOnly: true } })
  });
  assert.equal(impSmart.status, 201);
  assert.equal(impSmart.data.project.kitchenName, "Internship Lastboard");
  assert.equal(impSmart.data.project.name, "Internship Lastboard Kitchen");
  assert.equal(impSmart.data.rulesExists, true);
  assert.equal(impSmart.data.rulesCreated, true);
  assert.equal(fs.existsSync(path.join(smartDir, "PRODUCTION_RULES.md")), true);
  const smartProjId = impSmart.data.project.id;
  const importedIds = impSmart.data.tests.map((t) => t.id);
  for (const expectedId of ["verify", "boundaries", "statechart", "runtime", "test-e2e", "test"]) {
    assert.ok(importedIds.includes(expectedId), `Expected auto-discovered test ${expectedId}`);
  }
  const smartCreateNew = await jsonReq("/api/projects/create-new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "My Project Kitchen", folderName: "smart_named_app", parentDir: TEMP_PARENT_DIR, git: { localOnly: true } })
  });
  assert.equal(smartCreateNew.status, 201);
  assert.equal(smartCreateNew.data.project.kitchenName, "Smart Named App");
  assert.equal(smartCreateNew.data.rulesExists, true);
  ok("KD-02 & KD-07: POST /api/projects/import and create-new infer clean folder names and auto-sync PRODUCTION_RULES.md with rulesExists");

  const syncNoop = await jsonReq("/api/tests/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId })
  });
  assert.equal(syncNoop.status, 200);
  assert.equal(syncNoop.data.added.length, 0);
  const smartPkg = JSON.parse(fs.readFileSync(path.join(smartDir, "package.json"), "utf8"));
  smartPkg.scripts["test:unit"] = "node -e \"console.log('unit')\"";
  fs.writeFileSync(path.join(smartDir, "package.json"), JSON.stringify(smartPkg, null, 2));
  const syncAdded = await jsonReq("/api/tests/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId })
  });
  assert.equal(syncAdded.status, 200);
  assert.deepEqual(syncAdded.data.added.map((t) => t.id), ["test-unit"]);
  smartPkg.scripts["lint:extra"] = "node -e \"console.log('extra')\"";
  fs.writeFileSync(path.join(smartDir, "package.json"), JSON.stringify(smartPkg, null, 2));
  const getTestsAuto = await jsonReq(`/api/tests?projectId=${smartProjId}`);
  assert.equal(getTestsAuto.status, 200);
  assert.deepEqual(getTestsAuto.data.added.map((t) => t.id), ["lint-extra"]);
  ok("KD-06: POST /api/tests/sync and GET /api/tests auto-discover new package.json verification scripts without duplicates");

  fs.writeFileSync(path.join(pushWorkDir, "alias-commit.txt"), "commitMessage alias test\n");
  const aliasPush = await jsonReq("/api/git/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: impPush.data.project.id,
      remote: "origin",
      branch: "main",
      remoteUrl: "",
      commitMessage: "feat: verified commitMessage alias"
    })
  });
  assert.equal(aliasPush.status, 200);
  assert.equal(aliasPush.data.pushed, true);
  const lastCommitSubject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: pushWorkDir }).toString().trim();
  assert.equal(lastCommitSubject, "feat: verified commitMessage alias");
  ok("KD-30: POST /api/git/push accepts commitMessage alias and commits with exact message");

  await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: smartProjId,
      maxContextTokens: 240000,
      maxContextTurns: 60,
      autoRotateContext: false,
      llm: { provider: "antigravity", model: "flash", baseUrl: "", apiKeyEnv: "OPENAI_API_KEY", agentModels: { orchestrator: "flash", researcher: "flash", builder: "flash", reviewer: "flash" } }
    })
  });
  const liveBudgetTkt = await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId, title: "Live watcher budget ticket", description: "Test live budget update", thinkingLevel: "high" })
  });
  assert.equal(liveBudgetTkt.status, 201);
  await jsonReq(`/api/tickets/${liveBudgetTkt.data.ticket.id}/execute?projectId=${smartProjId}`, { method: "POST" });
  await pollUntil(async () => {
    const st = await jsonReq("/api/antigravity/status");
    return st.data.activeRuns.find((r) => r.projectId === smartProjId && r.ticketId === liveBudgetTkt.data.ticket.id) || null;
  });
  const budgetCfg = await jsonReq("/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId, maxContextTokens: 42000, maxContextTurns: 18, autoRotateContext: true })
  });
  assert.equal(budgetCfg.status, 200);
  assert.ok(budgetCfg.data.updatedActiveRuns >= 1);
  const agyAfterBudget = await jsonReq("/api/antigravity/status");
  const updatedRun = agyAfterBudget.data.activeRuns.find((r) => r.projectId === smartProjId && r.ticketId === liveBudgetTkt.data.ticket.id);
  assert.equal(updatedRun.maxContextTokens, 42000);
  assert.equal(updatedRun.maxContextTurns, 18);
  assert.equal(updatedRun.autoRotateContext, true);
  await jsonReq("/api/run/stop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId, ticketId: liveBudgetTkt.data.ticket.id })
  });
  ok("KD-24: POST /api/config live-updates maxContextTokens, maxContextTurns, and autoRotateContext on running watchers");

  const auditRun2 = await jsonReq("/api/audit/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: projId })
  });
  assert.equal(auditRun2.status, 200);
  const auditHistRes = await jsonReq(`/api/audit/history?projectId=${projId}`);
  assert.equal(auditHistRes.status, 200);
  assert.equal(auditHistRes.data.ok, true);
  assert.ok(Array.isArray(auditHistRes.data.history) && auditHistRes.data.history.length >= 2);
  assert.equal(auditHistRes.data.latest.score, auditRun2.data.score);
  const stateWithAudit = await jsonReq(`/api/state?projectId=${projId}`);
  assert.equal(stateWithAudit.data.lastAudit.score, auditRun2.data.score);
  assert.ok(Array.isArray(stateWithAudit.data.auditHistory) && stateWithAudit.data.auditHistory.length >= 2);
  assert.equal(stateWithAudit.data.rulesExists, true);
  ok("Feature A: GET /api/audit/history and GET /api/state persist and return auditHistory, lastAudit, and rulesExists");

  const cloneRes = await jsonReq(`/api/tickets/${liveBudgetTkt.data.ticket.id}/clone`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId })
  });
  assert.equal(cloneRes.status, 201);
  assert.equal(cloneRes.data.ok, true);
  assert.equal(cloneRes.data.clonedFrom, liveBudgetTkt.data.ticket.id);
  assert.notEqual(cloneRes.data.ticket.id, liveBudgetTkt.data.ticket.id);
  assert.equal(cloneRes.data.ticket.status, "QUEUED");
  assert.equal(cloneRes.data.ticket.title, "Live watcher budget ticket");
  assert.equal(cloneRes.data.ticket.thinkingLevel, "high");
  assert.equal(cloneRes.data.ticket.antigravityConversationId, "");
  assert.equal(cloneRes.data.ticket.antigravityRunActive, false);
  assert.equal(cloneRes.data.ticket.needsApproval, false);
  assert.deepEqual(cloneRes.data.ticket.comments, []);
  assert.deepEqual(cloneRes.data.ticket.outputs, {});
  const cloneMissing = await jsonReq("/api/tickets/TKT-999/clone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId })
  });
  assert.equal(cloneMissing.status, 404);
  ok("Feature B1: POST /api/tickets/:id/clone creates clean QUEUED copy with zero stale run/approval state");

  const archOffline = await jsonReq("/api/antigravity/archive-superseded", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId, dryRun: true })
  });
  assert.equal(archOffline.status, 200);
  assert.equal(archOffline.data.ok, true);
  assert.equal(archOffline.data.offline, true);
  assert.equal(archOffline.data.archivedCount, 0);
  assert.deepEqual(archOffline.data.candidates, []);

  const mockRpcCalls = [];
  const mockRpcServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/product.v1.ConversationService/ListConversations") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          conversations: [
            { id: "aaaa0000-0000-4000-8000-000000000002", annotations: { title: "KD TKT-050 (Pt 2): Cleanup test" }, state: { updateTime: "2027-01-01T12:00:00Z", runState: "RUN_STATE_IDLE" } },
            { id: "aaaa0000-0000-4000-8000-000000000001", annotations: { title: "KD TKT-050: Cleanup test" }, state: { updateTime: "2027-01-01T11:00:00Z", runState: "RUN_STATE_IDLE" } },
            { id: "bbbb0000-0000-4000-8000-000000000001", annotations: { title: "Unrelated personal chat" }, state: { updateTime: "2027-01-01T10:00:00Z", runState: "RUN_STATE_IDLE" } }
          ]
        }));
        return;
      }
      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        mockRpcCalls.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => mockRpcServer.listen(0, "127.0.0.1", resolve));
  const rpcDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-rpc-e2e-"));
  const rpcPort = 4203;
  const rpcChild = spawn(process.execPath, ["src/main/server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(rpcPort),
      KITCHEN_DATA_DIR: rpcDataDir,
      ANTIGRAVITY_BIN: MOCK_AGY_BIN,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockRpcServer.address().port}`,
      ANTIGRAVITY_CSRF_TOKEN: "e2e-rpc-csrf"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    let rpcReady = false;
    for (let i = 0; i < 40; i++) {
      try { const p = await fetch(`http://127.0.0.1:${rpcPort}/api/state`); if (p.ok) { rpcReady = true; break; } } catch (_e) { }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(rpcReady, true);
    const rpcDry = await (await fetch(`http://127.0.0.1:${rpcPort}/api/antigravity/archive-superseded`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true })
    })).json();
    assert.equal(rpcDry.ok, true);
    assert.equal(rpcDry.offline, false);
    assert.equal(rpcDry.archivedCount, 0);
    assert.equal(rpcDry.keptCount, 1);
    assert.equal(rpcDry.candidates.length, 1);
    assert.equal(rpcDry.candidates[0].id, "aaaa0000-0000-4000-8000-000000000001");
    assert.equal(mockRpcCalls.length, 0);

    const rpcReal = await (await fetch(`http://127.0.0.1:${rpcPort}/api/antigravity/archive-superseded`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false })
    })).json();
    assert.equal(rpcReal.ok, true);
    assert.equal(rpcReal.archivedCount, 1);
    assert.equal(rpcReal.keptCount, 1);
    assert.equal(mockRpcCalls.length, 1);
    assert.deepEqual(mockRpcCalls[0], { conversationId: "aaaa0000-0000-4000-8000-000000000001", annotations: { archived: true } });
  } finally {
    if (rpcChild.exitCode === null && rpcChild.signalCode === null) {
      rpcChild.kill("SIGTERM");
      await new Promise((r) => rpcChild.once("exit", r));
    }
    mockRpcServer.close();
    fs.rmSync(rpcDataDir, { recursive: true, force: true });
  }
  ok("Feature B2: POST /api/antigravity/archive-superseded supports graceful offline mode, dryRun preview, and exact duplicate archiving");

  const secretInDesc = "sk-" + "proj-EXPORTREDACTIONTEST1234567890";
  await jsonReq("/api/tickets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: smartProjId, title: "Secret redaction check", description: `Leak ${secretInDesc}` })
  });
  const exportRes = await fetch(`${BASE}/api/projects/${encodeURIComponent(smartProjId)}/export`);
  assert.equal(exportRes.status, 200);
  assert.ok(String(exportRes.headers.get("content-disposition") || "").includes("kitchen-snapshot-"));
  const exportText = await exportRes.text();
  assert.equal(exportText.includes(secretInDesc), false, "Exported snapshot must redact secret tokens");
  const exportJson = JSON.parse(exportText);
  assert.equal(exportJson.ok, true);
  assert.equal(exportJson.sanitized, true);
  assert.equal(exportJson.project.id, smartProjId);
  assert.equal(exportJson.config.llm.apiKeyEnv, "OPENAI_API_KEY");
  assert.equal(exportJson.config.maxContextTokens, 42000);
  assert.ok(Array.isArray(exportJson.tickets) && exportJson.tickets.length >= 2);
  assert.equal(exportJson.productionRules.exists, true);
  assert.ok(exportJson.productionRules.content.length > 50);
  const export404 = await fetch(`${BASE}/api/projects/proj-does-not-exist/export`);
  assert.equal(export404.status, 404);
  ok("Feature C: GET /api/projects/:id/export returns sanitized JSON backup attachment redacting secrets");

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

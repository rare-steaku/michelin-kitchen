import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_PATH = path.join(ROOT, "src", "main", "server.mjs");

function runGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepoWithBareRemote(baseDir) {
  const bareDir = path.join(baseDir, "origin.git");
  const repoDir = path.join(baseDir, "work-repo");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(["init", "--bare", "-b", "main"], bareDir);
  runGit(["init", "-b", "main"], repoDir);
  runGit(["config", "user.name", "Autopilot Tester"], repoDir);
  runGit(["config", "user.email", "autopilot@kitchen.local"], repoDir);
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "work-repo", scripts: { test: "node --test test/*.test.mjs" } }, null, 2));
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "test", "smoke.test.mjs"), "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\ntest(\"ok\", () => assert.equal(1, 1));\n");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Work Repo\n");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "initial"], repoDir);
  runGit(["remote", "add", "origin", bareDir], repoDir);
  runGit(["push", "-u", "origin", "main"], repoDir);
  return { bareDir, repoDir };
}

async function startTestServer(dataDir) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: "0",
      NODE_ENV: "test",
      KITCHEN_DATA_DIR: dataDir,
      KITCHEN_START_EMPTY: "1",
      KITCHEN_DISABLE_NOTIFICATIONS: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${stderr}`)), 8000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited ${code}: ${stderr}`));
    });
  });
  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000);
      child.once("exit", () => { clearTimeout(killTimer); resolve(); });
      child.kill("SIGTERM");
    });
  }
  return { baseUrl, stop };
}

async function apiJson(baseUrl, route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("WIP autopilot HTTP routes manage lifecycle, enforce safety gates, and push only to feature branches", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-autopilot-e2e-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { bareDir, repoDir } = createRepoWithBareRemote(tmpDir);
  const srv = await startTestServer(dataDir);

  t.after(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const imported = await apiJson(srv.baseUrl, "/api/projects/import", {
    method: "POST",
    body: {
      name: "Autopilot E2E",
      repoPath: repoDir,
      syncRules: false,
      git: { localOnly: true, remote: "origin", branch: "main" }
    }
  });
  assert.equal(imported.status, 201);
  const projectId = imported.data.project.id;

  const status0 = await apiJson(srv.baseUrl, `/api/autopilot/status?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(status0.status, 200);
  assert.equal(status0.data.ok, true);
  assert.equal(status0.data.wip, true);
  assert.equal(status0.data.status.running, false);
  assert.equal(status0.data.policy.allowMainPush, false);
  assert.ok(status0.data.preflight && status0.data.preflight.checks.length === 6);
  assert.ok(status0.data.digest && typeof status0.data.digest.summaryText === "string");
  assert.match(status0.data.services.launchdPlist, /KeepAlive/);
  assert.match(status0.data.services.systemdUnit, /Restart=always/);
  assert.match(status0.data.branchProtection.command, /gh api -X PUT/);

  const policyRes = await apiJson(srv.baseUrl, "/api/autopilot/policy", {
    method: "POST",
    body: {
      projectId,
      policy: {
        branchPrefix: "auto",
        issueLabel: "bot-ready",
        maxRetries: 4,
        quietHoursStart: 23,
        quietHoursEnd: 6,
        autoResumeOnBoot: true,
        returnToOriginalBranch: true
      }
    }
  });
  assert.equal(policyRes.status, 200);
  assert.equal(policyRes.data.ok, true);
  assert.equal(policyRes.data.policy.branchPrefix, "auto");
  assert.equal(policyRes.data.policy.issueLabel, "bot-ready");
  assert.equal(policyRes.data.policy.maxRetries, 4);
  assert.equal(policyRes.data.policy.quietHoursStart, 23);
  assert.equal(policyRes.data.policy.quietHoursEnd, 6);
  assert.equal(policyRes.data.policy.autoResumeOnBoot, true);
  assert.equal(policyRes.data.policy.returnToOriginalBranch, true);
  assert.equal(policyRes.data.policy.allowMainPush, false);

  const policyReset = await apiJson(srv.baseUrl, "/api/autopilot/policy", {
    method: "POST",
    body: { projectId, policy: { branchPrefix: "kitchen", quietHoursStart: -1, quietHoursEnd: -1, autoResumeOnBoot: false } }
  });
  assert.equal(policyReset.status, 200);

  const started = await apiJson(srv.baseUrl, "/api/autopilot/start", {
    method: "POST",
    body: {
      projectId,
      policy: {
        pollIntervalSec: 300,
        maxDailyBudgetUsd: 20,
        maxPushesPerHour: 4,
        allowMainPush: true,
        autoCommitAndPush: false,
        autoQueueAuditFixes: false
      }
    }
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.ok, true);
  assert.equal(started.data.status.running, true);
  assert.equal(started.data.policy.allowMainPush, false);

  const tickRes = await apiJson(srv.baseUrl, "/api/autopilot/tick", {
    method: "POST",
    body: { projectId }
  });
  assert.equal(tickRes.status, 200);
  assert.equal(tickRes.data.ok, true);
  assert.ok(tickRes.data.status.ticksCount >= 1);

  const stopped = await apiJson(srv.baseUrl, "/api/autopilot/stop", {
    method: "POST",
    body: { reason: "e2e_done" }
  });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.ok, true);
  assert.equal(stopped.data.status.running, false);

  const mainBefore = runGit(["rev-parse", "refs/heads/main"], bareDir);

  const blockedMain = await apiJson(srv.baseUrl, "/api/autopilot/ship-branch", {
    method: "POST",
    body: { projectId, ticketId: "TKT-001", branch: "main", testsPassed: true }
  });
  assert.equal(blockedMain.status, 400);
  assert.equal(blockedMain.data.blocked, true);

  const blockedTests = await apiJson(srv.baseUrl, "/api/autopilot/ship-branch", {
    method: "POST",
    body: { projectId, ticketId: "TKT-001", testsPassed: false }
  });
  assert.equal(blockedTests.status, 400);
  assert.equal(blockedTests.data.blocked, true);

  fs.writeFileSync(path.join(repoDir, "feature.txt"), "autonomous-branch-change\n");
  const shipped = await apiJson(srv.baseUrl, "/api/autopilot/ship-branch", {
    method: "POST",
    body: {
      projectId,
      ticketId: "TKT-001",
      title: "Add feature file",
      testsPassed: true,
      autoCommitAndPush: true,
      policy: { autoOpenDraftPr: false }
    }
  });
  assert.equal(shipped.status, 200);
  assert.equal(shipped.data.ok, true);
  assert.equal(shipped.data.pushed, true);
  assert.equal(shipped.data.branch, "kitchen/tkt-001");

  const mainAfter = runGit(["rev-parse", "refs/heads/main"], bareDir);
  assert.equal(mainAfter, mainBefore);
  const featureSha = runGit(["rev-parse", "refs/heads/kitchen/tkt-001"], bareDir);
  assert.equal(featureSha, shipped.data.commitSha);
  assert.equal(shipped.data.restoredBranch, "main");
  assert.equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir), "main");

  const digestRes = await apiJson(srv.baseUrl, `/api/autopilot/digest?projectId=${encodeURIComponent(projectId)}&hours=24`);
  assert.equal(digestRes.status, 200);
  assert.equal(digestRes.data.ok, true);
  assert.ok(digestRes.data.digest.pushedCount >= 1);

  const breakerRes = await apiJson(srv.baseUrl, "/api/autopilot/reset-breaker", {
    method: "POST",
    body: { reason: "e2e_reset", resume: false }
  });
  assert.equal(breakerRes.status, 200);
  assert.equal(breakerRes.data.ok, true);
  assert.equal(breakerRes.data.status.circuitBroken, false);

  const stateFile = path.join(dataDir, "autopilot-state.json");
  assert.ok(fs.existsSync(stateFile));
  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.projectId, projectId);
  assert.ok(Array.isArray(savedState.pushTimestamps));
  assert.ok(savedState.pushTimestamps.length >= 1);

  const headlessOut = execFileSync(process.execPath, [path.join(ROOT, "scripts", "run-autopilot-headless.mjs"), "--check-only", "--port", "0", "--data-dir", dataDir], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "test", KITCHEN_DISABLE_NOTIFICATIONS: "1" },
    timeout: 15000
  });
  const headlessJson = JSON.parse(headlessOut);
  assert.equal(headlessJson.ok, true);
  assert.equal(headlessJson.health.service, "kitchen-dashboard");
});

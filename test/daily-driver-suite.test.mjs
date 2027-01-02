import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_PATH = path.join(ROOT, "src", "main", "server.mjs");

function runGitSync(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempGitRepo(baseDir) {
  const repoDir = path.join(baseDir, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(["init", "-b", "main"], repoDir);
  runGitSync(["config", "user.name", "Kitchen Tester"], repoDir);
  runGitSync(["config", "user.email", "tester@kitchen.local"], repoDir);
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "test", "smoke.test.mjs"), "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\ntest(\"smoke\", () => { assert.equal(1, 1); });\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "sample-repo", scripts: { test: "node --test test/*.test.mjs" } }, null, 2));
  fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n");
  runGitSync(["add", "."], repoDir);
  runGitSync(["commit", "-m", "initial commit"], repoDir);
  return repoDir;
}

async function startTestServer(dataDir, brainDir = "") {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: "0",
      NODE_ENV: "test",
      KITCHEN_DATA_DIR: dataDir,
      KITCHEN_START_EMPTY: "1",
      KITCHEN_DISABLE_NOTIFICATIONS: "1",
      ...(brainDir ? { KITCHEN_ANTIGRAVITY_BRAIN_DIR: brainDir } : {})
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for server startup. stderr=${stderr}`));
    }, 8000);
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
      reject(new Error(`Server exited early with code ${code}. stderr=${stderr}`));
    });
  });

  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  return { baseUrl, stop };
}

async function apiJson(baseUrl, route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

test("daily-driver HTTP suite covers git diff, checkpoints, worktrees, config, economics, playbooks, notifications, and wallboard", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-daily-driver-e2e-"));
  const dataDir = path.join(tmpDir, "data");
  const brainDir = path.join(tmpDir, "brain");
  const mockConvId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const mockLogsDir = path.join(brainDir, mockConvId, ".system_generated", "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(mockLogsDir, { recursive: true });
  fs.writeFileSync(
    path.join(mockLogsDir, "transcript.jsonl"),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 12000,
      cache_read_tokens: 110000,
      output_tokens: 800,
      tool_calls: [{ name: "edit_file", arguments: { Path: path.join(tmpDir, "sample-repo", "app.txt") } }],
      content: "Edited app.txt directly in Antigravity."
    }) + "\n",
    "utf8"
  );
  const repoDir = createTempGitRepo(tmpDir);
  const srv = await startTestServer(dataDir, brainDir);

  t.after(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const imported = await apiJson(srv.baseUrl, "/api/projects/import", {
    method: "POST",
    body: {
      name: "Daily Driver Test Repo",
      repoPath: repoDir,
      syncRules: false,
      git: { localOnly: true, branch: "main" }
    }
  });
  assert.equal(imported.status, 201);
  assert.equal(imported.data.ok, true);
  const projectId = imported.data.project.id;
  assert.ok(projectId);

  const healthRes = await apiJson(srv.baseUrl, "/api/health");
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.ok, true);
  assert.equal(healthRes.data.service, "kitchen-dashboard");
  assert.equal(healthRes.data.loopbackOnly, true);
  assert.ok(healthRes.data.projectsCount >= 1);
  assert.equal(JSON.stringify(healthRes.data).includes(repoDir), false);

  const appFile = path.join(repoDir, "app.txt");
  fs.writeFileSync(appFile, "v1\nv2-dirty\n");

  const diffRes = await apiJson(srv.baseUrl, `/api/git/diff?projectId=${encodeURIComponent(projectId)}&file=app.txt`);
  assert.equal(diffRes.status, 200);
  assert.equal(diffRes.data.ok, true);
  assert.equal(diffRes.data.summary.clean, false);
  assert.match(diffRes.data.diff, /\+v2-dirty/);

  const traversalRes = await apiJson(srv.baseUrl, `/api/git/diff?projectId=${encodeURIComponent(projectId)}&file=${encodeURIComponent("../etc/passwd")}`);
  assert.equal(traversalRes.status, 400);
  assert.equal(traversalRes.data.ok, false);

  const cpCreate = await apiJson(srv.baseUrl, "/api/git/checkpoints", {
    method: "POST",
    body: { projectId, ticketId: "T-001", label: "Before risky edit" }
  });
  assert.equal(cpCreate.status, 201);
  assert.equal(cpCreate.data.ok, true);
  const checkpointId = cpCreate.data.checkpoint.id;
  assert.ok(checkpointId);

  const cpList = await apiJson(srv.baseUrl, `/api/git/checkpoints?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(cpList.status, 200);
  assert.equal(cpList.data.ok, true);
  assert.ok(Array.isArray(cpList.data.checkpoints));
  assert.equal(cpList.data.checkpoints[0].id, checkpointId);

  fs.writeFileSync(appFile, "v3-broken\n");

  const rollbackDenied = await apiJson(srv.baseUrl, "/api/git/rollback", {
    method: "POST",
    body: { projectId, checkpointId, confirm: false }
  });
  assert.equal(rollbackDenied.status, 400);
  assert.equal(rollbackDenied.data.ok, false);
  assert.equal(fs.readFileSync(appFile, "utf8"), "v3-broken\n");

  const rollbackOk = await apiJson(srv.baseUrl, "/api/git/rollback", {
    method: "POST",
    body: { projectId, checkpointId, confirm: true }
  });
  assert.equal(rollbackOk.status, 200);
  assert.equal(rollbackOk.data.ok, true);
  assert.equal(rollbackOk.data.restoredId, checkpointId);
  assert.equal(fs.readFileSync(appFile, "utf8"), "v1\nv2-dirty\n");

  runGitSync(["checkout", "--", "app.txt"], repoDir);

  const wtCreate = await apiJson(srv.baseUrl, "/api/git/worktrees", {
    method: "POST",
    body: { projectId, ticketId: "T-007", baseBranch: "main" }
  });
  assert.equal(wtCreate.status, 201);
  assert.equal(wtCreate.data.ok, true);
  const wtPath = wtCreate.data.worktreePath;
  assert.ok(fs.existsSync(wtPath));

  const wtList = await apiJson(srv.baseUrl, `/api/git/worktrees?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(wtList.status, 200);
  assert.equal(wtList.data.ok, true);
  assert.ok(wtList.data.worktrees.some((w) => w.ticketId === "T-007"));

  fs.writeFileSync(path.join(wtPath, "lane.txt"), "parallel-lane-ok\n");
  runGitSync(["add", "lane.txt"], wtPath);
  runGitSync(["commit", "-m", "T-007 lane change"], wtPath);

  const wtMerge = await apiJson(srv.baseUrl, "/api/git/worktrees/merge", {
    method: "POST",
    body: { projectId, ticketId: "T-007", commitMessage: "Merge T-007" }
  });
  assert.equal(wtMerge.status, 200);
  assert.equal(wtMerge.data.ok, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "lane.txt"), "utf8"), "parallel-lane-ok\n");

  const wtDelete = await apiJson(srv.baseUrl, `/api/git/worktrees/T-007?projectId=${encodeURIComponent(projectId)}`, {
    method: "DELETE"
  });
  assert.equal(wtDelete.status, 200);
  assert.equal(wtDelete.data.ok, true);

  const cfgRes = await apiJson(srv.baseUrl, "/api/config", {
    method: "POST",
    body: {
      projectId,
      maxTicketBudgetUsd: 3.5,
      maxSessionBudgetUsd: 18,
      autoCheckpoint: true,
      autoRightSizeModel: true,
      ambientSound: "greenhouse",
      notifications: {
        enabled: true,
        onHumanReview: true,
        onTestFailure: true,
        onShipped: false,
        onBudgetExceeded: true
      }
    }
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.data.ok, true);
  assert.equal(cfgRes.data.config.maxTicketBudgetUsd, 3.5);
  assert.equal(cfgRes.data.config.maxSessionBudgetUsd, 18);
  assert.equal(cfgRes.data.config.autoCheckpoint, true);
  assert.equal(cfgRes.data.config.autoRightSizeModel, true);
  assert.equal(cfgRes.data.config.ambientSound, "greenhouse");
  assert.equal(cfgRes.data.config.notifications.onShipped, false);

  const econRes = await apiJson(srv.baseUrl, `/api/economics?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(econRes.status, 200);
  assert.equal(econRes.data.ok, true);
  assert.equal(econRes.data.projectId, projectId);
  assert.ok(econRes.data.economics);

  const recRes = await apiJson(srv.baseUrl, "/api/economics/recommend", {
    method: "POST",
    body: {
      projectId,
      ticket: { title: "Fix typo in button copy", description: "Change Save to Apply" }
    }
  });
  assert.equal(recRes.status, 200);
  assert.equal(recRes.data.ok, true);
  assert.ok(recRes.data.recommendation.recommendedModel);

  const pbList = await apiJson(srv.baseUrl, "/api/playbooks");
  assert.equal(pbList.status, 200);
  assert.equal(pbList.data.ok, true);
  assert.ok(pbList.data.playbooks.length >= 6);
  const builtinId = pbList.data.playbooks.find((p) => p.builtIn !== false)?.id;
  assert.ok(builtinId);

  const pbCreate = await apiJson(srv.baseUrl, "/api/playbooks", {
    method: "POST",
    body: {
      name: "Smoke Test Playbook",
      category: "qa",
      promptTemplate: "Verify {{subject}} end-to-end.",
      defaultPriority: "HIGH"
    }
  });
  assert.equal(pbCreate.status, 201);
  assert.equal(pbCreate.data.ok, true);
  const customPbId = pbCreate.data.playbook.id;
  assert.ok(customPbId);

  const pbInst = await apiJson(srv.baseUrl, "/api/playbooks", {
    method: "POST",
    body: {
      action: "instantiate",
      playbookId: customPbId,
      subject: "checkout flow"
    }
  });
  assert.equal(pbInst.status, 200);
  assert.equal(pbInst.data.ok, true);
  assert.match(JSON.stringify(pbInst.data), /checkout flow/);

  const pbDelBuiltin = await apiJson(srv.baseUrl, `/api/playbooks/${encodeURIComponent(builtinId)}`, {
    method: "DELETE"
  });
  assert.equal(pbDelBuiltin.status, 400);
  assert.equal(pbDelBuiltin.data.ok, false);

  const pbDelCustom = await apiJson(srv.baseUrl, `/api/playbooks/${encodeURIComponent(customPbId)}`, {
    method: "DELETE"
  });
  assert.equal(pbDelCustom.status, 200);
  assert.equal(pbDelCustom.data.ok, true);

  const syntheticSecret = ["sk", "ant", "1234567890abcdefghij1234"].join("-");
  const ghImport = await apiJson(srv.baseUrl, "/api/github/issues/import", {
    method: "POST",
    body: {
      projectId,
      issues: [
        { number: 42, title: "Add dark mode contrast check", body: `Audit color contrast using ${syntheticSecret}`, url: "https://example.test/issues/42" }
      ]
    }
  });
  assert.equal(ghImport.status, 201);
  assert.equal(ghImport.data.ok, true);
  assert.equal(ghImport.data.importedCount, 1);

  const notifyTest = await apiJson(srv.baseUrl, "/api/notifications/test", {
    method: "POST",
    body: { projectId, dryRun: true, title: "Kitchen E2E", message: "Dry run check" }
  });
  assert.equal(notifyTest.status, 200);
  assert.equal(notifyTest.data.ok, true);

  const wbCreate = await apiJson(srv.baseUrl, "/api/wallboard/token", {
    method: "POST",
    body: { projectId, label: "Ops Screen", ttlHours: 24 }
  });
  assert.equal(wbCreate.status, 201);
  assert.equal(wbCreate.data.ok, true);
  const wbToken = wbCreate.data.token;
  const wbId = wbCreate.data.entry.id;
  assert.ok(wbToken);
  assert.ok(wbId);
  assert.match(wbCreate.data.shareUrl, /\?view=wallboard&token=/);

  const wbList = await apiJson(srv.baseUrl, `/api/wallboard/tokens?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(wbList.status, 200);
  assert.equal(wbList.data.ok, true);
  assert.equal(wbList.data.tokens.length, 1);
  assert.equal(wbList.data.tokens[0].token, undefined);
  assert.ok(wbList.data.tokens[0].preview);
  assert.equal(JSON.stringify(wbList.data).includes(wbToken), false);

  const wbState = await apiJson(srv.baseUrl, `/api/wallboard/state?token=${encodeURIComponent(wbToken)}`);
  assert.equal(wbState.status, 200);
  assert.equal(wbState.data.ok, true);
  const wbSerialized = JSON.stringify(wbState.data.wallboard);
  assert.equal(wbSerialized.includes(repoDir), false);
  assert.equal(wbSerialized.includes("apiKeyEnv"), false);
  assert.equal(wbSerialized.includes(syntheticSecret), false);

  const wbBad = await apiJson(srv.baseUrl, "/api/wallboard/state?token=invalid-token-value");
  assert.equal(wbBad.status, 401);
  assert.equal(wbBad.data.ok, false);

  const wbRevoke = await apiJson(srv.baseUrl, `/api/wallboard/token?id=${encodeURIComponent(wbId)}`, {
    method: "DELETE"
  });
  assert.equal(wbRevoke.status, 200);
  assert.equal(wbRevoke.data.ok, true);

  const wbAfterRevoke = await apiJson(srv.baseUrl, `/api/wallboard/state?token=${encodeURIComponent(wbToken)}`);
  assert.equal(wbAfterRevoke.status, 401);
  assert.equal(wbAfterRevoke.data.ok, false);

  fs.writeFileSync(appFile, "v1\ncompanion-radar-edit\n");

  const radarRes = await apiJson(srv.baseUrl, `/api/companion/radar?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(radarRes.status, 200);
  assert.equal(radarRes.data.ok, true);
  assert.equal(radarRes.data.diff.clean, false);
  assert.equal(radarRes.data.sessions.available, true);
  assert.equal(radarRes.data.sessions.sessions[0].conversationId, mockConvId);
  assert.equal(radarRes.data.sessions.sessions[0].contextRotRisk, "WARN");
  assert.ok(radarRes.data.risk.status);

  const handoffRes = await apiJson(srv.baseUrl, "/api/companion/handoff", {
    method: "POST",
    body: { projectId, conversationId: mockConvId }
  });
  assert.equal(handoffRes.status, 200);
  assert.equal(handoffRes.data.ok, true);
  assert.match(handoffRes.data.brief, /app\.txt/);
  assert.match(handoffRes.data.brief, /Do not re-read unchanged files/);

  const gateReady = await apiJson(srv.baseUrl, "/api/companion/express-gate", {
    method: "POST",
    body: { projectId, autoCheckpoint: true, runTests: true, runAudit: true }
  });
  assert.equal(gateReady.status, 200);
  assert.equal(gateReady.data.ok, true);
  assert.ok(gateReady.data.checkpoint && gateReady.data.checkpoint.id);
  assert.equal(gateReady.data.security.blocked, false);
  assert.equal(gateReady.data.verdict, "READY_TO_SHIP");
  assert.equal(gateReady.data.fixPrompt, "");

  const leakFile = path.join(repoDir, "leak.txt");
  fs.writeFileSync(leakFile, `KEY=${syntheticSecret}\n`);
  const gateBlocked = await apiJson(srv.baseUrl, "/api/companion/express-gate", {
    method: "POST",
    body: { projectId, autoCheckpoint: false, runTests: false, runAudit: false }
  });
  assert.equal(gateBlocked.status, 200);
  assert.equal(gateBlocked.data.ok, true);
  assert.equal(gateBlocked.data.verdict, "BLOCKED");
  assert.equal(gateBlocked.data.security.blocked, true);
  assert.match(gateBlocked.data.fixPrompt, /Security blockers:/);
  assert.equal(gateBlocked.data.fixPrompt.includes(syntheticSecret), false);
  fs.rmSync(leakFile, { force: true });

  const designGet = await apiJson(srv.baseUrl, `/api/design?projectId=${encodeURIComponent(projectId)}`);
  assert.equal(designGet.status, 200);
  assert.equal(designGet.data.ok, true);
  assert.equal(designGet.data.presets.length, 6);

  const designSave = await apiJson(srv.baseUrl, "/api/design", {
    method: "POST",
    body: { projectId, presetId: "botanical-craft" }
  });
  assert.equal(designSave.status, 200);
  assert.equal(designSave.data.ok, true);
  assert.match(designSave.data.content, /Botanical Greenhouse/);
  assert.ok(fs.existsSync(path.join(repoDir, "DESIGN.md")));

  const slopClean = await apiJson(srv.baseUrl, "/api/antislop/scan", {
    method: "POST",
    body: { projectId }
  });
  assert.equal(slopClean.status, 200);
  assert.equal(slopClean.data.ok, true);
  assert.equal(slopClean.data.blockingCount, 0);

  const slopFile = path.join(repoDir, "slop.html");
  fs.writeFileSync(slopFile, "<style>.hero{background:linear-gradient(135deg,#7c3aed,#22d3ee);}</style><h1>My Project</h1><p>Lorem ipsum</p><button>Go \u{1F680}</button>");
  const slopBad = await apiJson(srv.baseUrl, "/api/antislop/scan", {
    method: "POST",
    body: { projectId }
  });
  assert.equal(slopBad.status, 200);
  assert.equal(slopBad.data.ok, false);
  assert.ok(slopBad.data.blockingCount >= 2);
  fs.rmSync(slopFile, { force: true });

  const recFoundation = await apiJson(srv.baseUrl, "/api/economics/recommend", {
    method: "POST",
    body: {
      projectId,
      isFoundation: true,
      ticket: { id: "TKT-001", title: "Fix typo in footer", description: "Small copy change" }
    }
  });
  assert.equal(recFoundation.status, 200);
  assert.equal(recFoundation.data.recommendation.complexity, "complex");
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createPullRequestForTicket,
  createRunCheckpoint,
  createTicketWorktree,
  getFileDiff,
  getRepoDiffSummary,
  listCheckpoints,
  listGitHubIssues,
  listTicketWorktrees,
  mergeTicketWorktree,
  removeTicketWorktree,
  resolveWorktreePath,
  rollbackToCheckpoint
} from "../src/main/git-ops.mjs";

function makeTempDir(prefix = "kitchen-git-ops-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGitSync(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never"
    }
  }).trim();
}

function initTempRepo({ withCommit = true } = {}) {
  const dir = makeTempDir();
  try {
    runGitSync(["init", "-b", "main"], dir);
  } catch (_err) {
    runGitSync(["init"], dir);
  }
  runGitSync(["config", "user.name", "Kitchen Tester"], dir);
  runGitSync(["config", "user.email", "tester@kitchen.local"], dir);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, "app.txt"), "line1\nline2\nline3\n", "utf8");
    runGitSync(["add", "app.txt"], dir);
    runGitSync(["commit", "-m", "initial commit"], dir);
  }
  return dir;
}

function makeMockGhScript(dir) {
  const scriptPath = path.join(dir, "mock-gh.mjs");
  const source = [
    "#!/usr/bin/env node",
    'import fs from "node:fs";',
    "const args = process.argv.slice(2);",
    "if (process.env.MOCK_GH_LOG) {",
    '  fs.writeFileSync(process.env.MOCK_GH_LOG, JSON.stringify(args), "utf8");',
    "}",
    'if (process.env.MOCK_GH_FAIL === "auth") {',
    '  process.stderr.write("To get started with GitHub CLI, please run: gh auth login\\n");',
    "  process.exit(4);",
    "}",
    'if (args[0] === "issue" && args[1] === "list") {',
    "  const issues = [",
    "    {",
    "      number: 42,",
    '      title: "Fix flaky checkout",',
    '      body: "Reproduces intermittently.",',
    '      labels: [{ name: "bug" }],',
    '      url: "https:" + "/" + "/github.com/acme/kitchen/issues/42"',
    "    }",
    "  ];",
    "  process.stdout.write(JSON.stringify(issues));",
    "  process.exit(0);",
    "}",
    'if (args[0] === "pr" && args[1] === "create") {',
    '  process.stdout.write("https:" + "/" + "/github.com/acme/kitchen/pull/101\\n");',
    "  process.exit(0);",
    "}",
    'process.stderr.write("Unsupported mock gh command\\n");',
    "process.exit(1);"
  ].join("\n");
  fs.writeFileSync(scriptPath, `${source}\n`, { mode: 0o755 });
  return scriptPath;
}

async function withGhEnv(envPatch, fn) {
  const saved = {
    GH_BIN: process.env.GH_BIN,
    MOCK_GH_LOG: process.env.MOCK_GH_LOG,
    MOCK_GH_FAIL: process.env.MOCK_GH_FAIL
  };
  try {
    for (const [key, value] of Object.entries(envPatch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("getRepoDiffSummary handles non-git, empty, clean, and dirty repos", async (t) => {
  const nonGitDir = makeTempDir("kitchen-nongit-");
  const emptyRepo = initTempRepo({ withCommit: false });
  const repo = initTempRepo({ withCommit: true });
  t.after(() => {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(emptyRepo, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const badRes = await getRepoDiffSummary(nonGitDir);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.totalFiles, 0);

  fs.writeFileSync(path.join(emptyRepo, "draft.txt"), "hello\nworld\n", "utf8");
  const emptyRes = await getRepoDiffSummary(emptyRepo);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.clean, false);
  assert.equal(emptyRes.totalFiles, 1);
  assert.equal(emptyRes.files[0].path, "draft.txt");
  assert.equal(emptyRes.files[0].untracked, true);
  assert.equal(emptyRes.files[0].additions, 2);

  const cleanRes = await getRepoDiffSummary(repo);
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.clean, true);
  assert.equal(cleanRes.totalFiles, 0);
  assert.equal(cleanRes.totalAdditions, 0);
  assert.equal(cleanRes.totalDeletions, 0);
  assert.ok(cleanRes.branch.length > 0);

  fs.writeFileSync(path.join(repo, "app.txt"), "line1\nchanged\nline3\nline4\n", "utf8");
  fs.writeFileSync(path.join(repo, "staged.txt"), "a\nb\n", "utf8");
  runGitSync(["add", "staged.txt"], repo);
  fs.writeFileSync(path.join(repo, "notes.txt"), "todo1\ntodo2\ntodo3\n", "utf8");

  const dirtyRes = await getRepoDiffSummary(repo);
  assert.equal(dirtyRes.ok, true);
  assert.equal(dirtyRes.clean, false);
  assert.equal(dirtyRes.totalFiles, 3);
  const byPath = new Map(dirtyRes.files.map((f) => [f.path, f]));
  assert.equal(byPath.get("app.txt").additions, 2);
  assert.equal(byPath.get("app.txt").deletions, 1);
  assert.equal(byPath.get("app.txt").untracked, false);
  assert.equal(byPath.get("staged.txt").status, "added");
  assert.equal(byPath.get("staged.txt").additions, 2);
  assert.equal(byPath.get("notes.txt").untracked, true);
  assert.equal(byPath.get("notes.txt").additions, 3);
  assert.equal(dirtyRes.totalAdditions, 7);
  assert.equal(dirtyRes.totalDeletions, 1);

  const trackedOnly = await getRepoDiffSummary(repo, { includeUntracked: false });
  assert.equal(trackedOnly.ok, true);
  assert.equal(trackedOnly.totalFiles, 2);
});

test("getFileDiff returns tracked, full, untracked, truncated diffs and rejects traversal", async (t) => {
  const repo = initTempRepo({ withCommit: true });
  const emptyRepo = initTempRepo({ withCommit: false });
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(emptyRepo, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(repo, "app.txt"), "line1\nupdated\nline3\n", "utf8");
  fs.writeFileSync(path.join(repo, "untracked.txt"), "alpha\nbeta\ngamma\n", "utf8");

  const tracked = await getFileDiff(repo, "app.txt");
  assert.equal(tracked.ok, true);
  assert.equal(tracked.filePath, "app.txt");
  assert.equal(tracked.truncated, false);
  assert.equal(tracked.hunksCount, 1);
  assert.match(tracked.diff, /-line2/);
  assert.match(tracked.diff, /\+updated/);

  const full = await getFileDiff(repo, "");
  assert.equal(full.ok, true);
  assert.equal(full.hunksCount, 1);
  assert.match(full.diff, /\+updated/);

  const untracked = await getFileDiff(repo, "untracked.txt");
  assert.equal(untracked.ok, true);
  assert.equal(untracked.hunksCount, 1);
  assert.match(untracked.diff, /\+alpha/);
  assert.match(untracked.diff, /\+beta/);
  assert.match(untracked.diff, /\+gamma/);

  const truncated = await getFileDiff(repo, "untracked.txt", { maxBytes: 40 });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.truncated, true);
  assert.ok(Buffer.byteLength(truncated.diff, "utf8") <= 40);

  fs.writeFileSync(path.join(emptyRepo, "init.txt"), "first\n", "utf8");
  runGitSync(["add", "init.txt"], emptyRepo);
  const emptyDiff = await getFileDiff(emptyRepo, "init.txt");
  assert.equal(emptyDiff.ok, true);
  assert.match(emptyDiff.diff, /\+first/);

  const badPaths = ["../etc/passwd", "sub/../../etc/passwd", "/etc/passwd", "-p", "--stat"];
  for (const badPath of badPaths) {
    const res = await getFileDiff(repo, badPath);
    assert.equal(res.ok, false, `Expected rejection for ${badPath}`);
  }
});

test("checkpoints create non-destructively, cap at 30, require confirm, and roll back tracked + dirty state", async (t) => {
  const repo = initTempRepo({ withCommit: true });
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(repo, "app.txt"), "line1\ndirty-before-run\nline3\n", "utf8");
  const cpRes = await createRunCheckpoint(repo, { ticketId: "T-10", label: "Pre-run save" });
  assert.equal(cpRes.ok, true);
  assert.equal(cpRes.checkpoint.ticketId, "T-10");
  assert.equal(cpRes.checkpoint.label, "Pre-run save");
  assert.equal(cpRes.checkpoint.dirty, true);
  assert.match(cpRes.checkpoint.headRef, /^[0-9a-f]{40}$/i);
  assert.match(cpRes.checkpoint.stashRef, /^[0-9a-f]{40}$/i);

  assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "line1\ndirty-before-run\nline3\n");
  assert.equal(runGitSync(["stash", "list"], repo), "");

  const listed = await listCheckpoints(repo);
  assert.equal(listed.ok, true);
  assert.equal(listed.checkpoints.length, 1);
  assert.equal(listed.checkpoints[0].id, cpRes.checkpoint.id);

  fs.writeFileSync(path.join(repo, "app.txt"), "corrupted-by-agent\n", "utf8");
  runGitSync(["add", "app.txt"], repo);
  runGitSync(["commit", "-m", "bad agent commit"], repo);

  const denied = await rollbackToCheckpoint(repo, cpRes.checkpoint.id, { confirm: false });
  assert.equal(denied.ok, false);
  assert.equal(denied.requiresConfirm, true);
  assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "corrupted-by-agent\n");

  const restored = await rollbackToCheckpoint(repo, cpRes.checkpoint.id, { confirm: true });
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredId, cpRes.checkpoint.id);
  assert.equal(restored.headRef, cpRes.checkpoint.headRef);
  assert.equal(restored.appliedDirtySnapshot, true);
  assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "line1\ndirty-before-run\nline3\n");
  assert.equal(runGitSync(["rev-parse", "HEAD"], repo), cpRes.checkpoint.headRef);

  for (let i = 0; i < 32; i += 1) {
    const r = await createRunCheckpoint(repo, { ticketId: `CAP-${i}`, label: `snap ${i}` });
    assert.equal(r.ok, true);
  }
  const capped = await listCheckpoints(repo);
  assert.equal(capped.ok, true);
  assert.equal(capped.checkpoints.length, 30);
  assert.equal(capped.checkpoints[0].ticketId, "CAP-31");
});

test("worktree lifecycle supports create, reuse, list, merge, remove, and conflict abort", async (t) => {
  const repo = initTempRepo({ withCommit: true });
  const wtRoot = makeTempDir("kitchen-wt-root-");
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  });

  const resolved = resolveWorktreePath(repo, "TICKET-1", wtRoot);
  assert.ok(resolved.startsWith(wtRoot));
  assert.ok(resolved.endsWith(path.join(path.sep, "TICKET-1")));
  assert.throws(() => resolveWorktreePath(repo, "../escape", wtRoot));
  assert.throws(() => resolveWorktreePath(repo, "bad ticket!", wtRoot));

  const created = await createTicketWorktree(repo, "TICKET-1", { worktreeRoot: wtRoot });
  assert.equal(created.ok, true);
  assert.equal(created.branch, "kd/TICKET-1");
  assert.equal(created.worktreePath, resolved);
  assert.ok(fs.existsSync(created.worktreePath));

  const reused = await createTicketWorktree(repo, "TICKET-1", { worktreeRoot: wtRoot });
  assert.equal(reused.ok, true);
  assert.equal(reused.worktreePath, created.worktreePath);

  fs.writeFileSync(path.join(created.worktreePath, "feature.txt"), "lane output\n", "utf8");
  runGitSync(["add", "feature.txt"], created.worktreePath);
  runGitSync(["commit", "-m", "add feature"], created.worktreePath);
  fs.writeFileSync(path.join(created.worktreePath, "extra.txt"), "auto-committed on merge\n", "utf8");

  const listRes = await listTicketWorktrees(repo);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.worktrees.length, 2);
  const mainWt = listRes.worktrees.find((w) => w.isMain);
  const laneWt = listRes.worktrees.find((w) => w.ticketId === "TICKET-1");
  assert.ok(mainWt);
  assert.ok(laneWt);
  assert.equal(laneWt.branch, "kd/TICKET-1");

  const mergeRes = await mergeTicketWorktree(repo, "TICKET-1", { commitMessage: "feat: merge TICKET-1" });
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.merged, true);
  assert.equal(mergeRes.conflict, false);
  assert.equal(fs.readFileSync(path.join(repo, "feature.txt"), "utf8"), "lane output\n");
  assert.equal(fs.readFileSync(path.join(repo, "extra.txt"), "utf8"), "auto-committed on merge\n");

  const removeRes = await removeTicketWorktree(repo, "TICKET-1", { deleteBranch: true, worktreeRoot: wtRoot });
  assert.equal(removeRes.ok, true);
  assert.equal(removeRes.removed, true);
  assert.equal(fs.existsSync(created.worktreePath), false);
  const branches = runGitSync(["branch", "--list", "kd/TICKET-1"], repo);
  assert.equal(branches, "");

  const conflictWt = await createTicketWorktree(repo, "TICKET-CONFLICT", { worktreeRoot: wtRoot });
  assert.equal(conflictWt.ok, true);
  fs.writeFileSync(path.join(conflictWt.worktreePath, "app.txt"), "lane change\nline2\nline3\n", "utf8");
  runGitSync(["add", "app.txt"], conflictWt.worktreePath);
  runGitSync(["commit", "-m", "lane edit"], conflictWt.worktreePath);

  fs.writeFileSync(path.join(repo, "app.txt"), "main change\nline2\nline3\n", "utf8");
  runGitSync(["add", "app.txt"], repo);
  runGitSync(["commit", "-m", "main edit"], repo);

  const conflictMerge = await mergeTicketWorktree(repo, "TICKET-CONFLICT");
  assert.equal(conflictMerge.ok, false);
  assert.equal(conflictMerge.conflict, true);
  assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false);
  assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "main change\nline2\nline3\n");

  const cleanup = await removeTicketWorktree(repo, "TICKET-CONFLICT", { deleteBranch: true, worktreeRoot: wtRoot });
  assert.equal(cleanup.ok, true);
});

test("GitHub issues and PR creation honor GH_BIN, auth failures, draft flag, and URL parsing", async (t) => {
  const repo = initTempRepo({ withCommit: true });
  const binDir = makeTempDir("kitchen-gh-mock-");
  const mockGh = makeMockGhScript(binDir);
  const logFile = path.join(binDir, "args.json");
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  await withGhEnv({ GH_BIN: "" }, async () => {
    const res = await listGitHubIssues(repo);
    assert.equal(res.ok, false);
    assert.equal(res.needsGh, true);
    assert.deepEqual(res.issues, []);

    const pr = await createPullRequestForTicket(repo, {
      ticket: { id: "T-1", title: "Ship feature" }
    });
    assert.equal(pr.ok, false);
    assert.equal(pr.needsGh, true);
  });

  await withGhEnv({ GH_BIN: path.join(binDir, "does-not-exist-gh") }, async () => {
    const res = await listGitHubIssues(repo);
    assert.equal(res.ok, false);
    assert.equal(res.needsGh, true);
  });

  await withGhEnv({ GH_BIN: mockGh, MOCK_GH_FAIL: "auth", MOCK_GH_LOG: undefined }, async () => {
    const res = await listGitHubIssues(repo);
    assert.equal(res.ok, false);
    assert.equal(res.needsGhAuth, true);
  });

  await withGhEnv({ GH_BIN: mockGh, MOCK_GH_FAIL: undefined, MOCK_GH_LOG: logFile }, async () => {
    const res = await listGitHubIssues(repo, { label: "bug", state: "open", limit: 15 });
    assert.equal(res.ok, true);
    assert.equal(res.issues.length, 1);
    assert.equal(res.issues[0].number, 42);
    const seenArgs = JSON.parse(fs.readFileSync(logFile, "utf8"));
    assert.ok(seenArgs.includes("--label"));
    assert.ok(seenArgs.includes("bug"));
    assert.ok(seenArgs.includes("15"));
    assert.ok(seenArgs.includes("open"));
  });

  await withGhEnv({ GH_BIN: mockGh, MOCK_GH_FAIL: undefined, MOCK_GH_LOG: logFile }, async () => {
    const pr = await createPullRequestForTicket(repo, {
      ticket: {
        id: "KD-7",
        title: "Add worktree lanes",
        description: "Runs tickets in parallel worktrees.",
        testsPassed: true
      },
      branch: "kd/KD-7",
      base: "main",
      draft: true,
      diffSummary: {
        totalFiles: 2,
        totalAdditions: 120,
        totalDeletions: 10,
        files: [{ path: "src/main/git-ops.mjs" }, { path: "test/git-ops.test.mjs" }]
      }
    });
    assert.equal(pr.ok, true);
    assert.equal(pr.draft, true);
    assert.equal(pr.title, "[KD-7] Add worktree lanes");
    assert.match(pr.url, /pull[/]101$/);
    const seenArgs = JSON.parse(fs.readFileSync(logFile, "utf8"));
    assert.ok(seenArgs.includes("--draft"));
    assert.ok(seenArgs.includes("--head"));
    assert.ok(seenArgs.includes("kd/KD-7"));
    assert.ok(seenArgs.includes("--base"));
    assert.ok(seenArgs.includes("main"));
    const bodyIdx = seenArgs.indexOf("--body");
    assert.ok(bodyIdx >= 0);
    assert.match(seenArgs[bodyIdx + 1], /Tests passed: Yes/);
    assert.match(seenArgs[bodyIdx + 1], /Files changed: 2/);
    assert.match(seenArgs[bodyIdx + 1], /src\/main\/git-ops\.mjs/);
  });

  await withGhEnv({ GH_BIN: mockGh, MOCK_GH_FAIL: undefined, MOCK_GH_LOG: undefined }, async () => {
    const badPr = await createPullRequestForTicket(repo, {
      ticket: { id: "KD-8", title: "Bad ref" },
      base: "--invalid"
    });
    assert.equal(badPr.ok, false);
  });
});

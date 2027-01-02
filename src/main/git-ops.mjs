import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { classifyGitError, validateGitRef } from "./git-adapter.mjs";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30000;
const GH_TIMEOUT_MS = 30000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_CHECKPOINTS = 30;
const DEFAULT_DIFF_MAX_BYTES = 160000;
const MAX_UNTRACKED_PREVIEW_BYTES = 32 * 1024;
const MAX_UNTRACKED_COUNT_BYTES = 128 * 1024;
const TICKET_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const CHECKPOINT_FILENAME = "kitchen-checkpoints.json";

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never"
  };
}

async function runGitRaw(args, repoPath, timeout = GIT_TIMEOUT_MS) {
  const cwd = repoPath || process.cwd();
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    timeout,
    env: gitEnv(),
    maxBuffer: MAX_BUFFER_BYTES
  });
  return { stdout: String(stdout || ""), stderr: String(stderr || "") };
}

async function runGit(args, repoPath, timeout = GIT_TIMEOUT_MS) {
  const res = await runGitRaw(args, repoPath, timeout);
  return { stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

function isExistingDir(dirPath) {
  try {
    return Boolean(dirPath) && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch (_err) {
    return false;
  }
}

async function isGitRepo(repoPath) {
  if (!isExistingDir(repoPath)) return false;
  try {
    const res = await runGit(["rev-parse", "--is-inside-work-tree"], repoPath);
    return res.stdout === "true";
  } catch (_err) {
    return false;
  }
}

async function resolveGitDir(repoPath) {
  const direct = path.join(repoPath, ".git");
  try {
    if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) {
      return direct;
    }
  } catch (_err) { }
  const res = await runGit(["rev-parse", "--git-dir"], repoPath);
  return path.resolve(repoPath, res.stdout);
}

async function getHeadRef(repoPath) {
  try {
    const res = await runGit(["rev-parse", "--verify", "HEAD"], repoPath);
    return res.stdout || "";
  } catch (_err) {
    return "";
  }
}

async function getCurrentBranch(repoPath) {
  try {
    const res = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
    if (res.stdout) return res.stdout;
  } catch (_err) { }
  try {
    const sym = await runGit(["symbolic-ref", "--short", "HEAD"], repoPath);
    if (sym.stdout) return sym.stdout;
  } catch (_err) { }
  return "";
}

function validateSafeTicketId(ticketId) {
  const clean = String(ticketId || "").trim();
  if (!TICKET_ID_RE.test(clean)) {
    throw new Error(`Invalid ticket ID: ${clean}`);
  }
  return clean;
}

function validateSafeRelativeFilePath(repoPath, filePath) {
  const raw = String(filePath || "");
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  if (raw.startsWith("-") || raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
    throw new Error(`Unsafe file path: ${raw}`);
  }
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (raw.includes("..") || segments.includes("..")) {
    throw new Error(`Path traversal rejected: ${raw}`);
  }
  const root = path.resolve(repoPath);
  const resolved = path.resolve(root, normalized);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`File path escapes repository: ${raw}`);
  }
  if (fs.existsSync(resolved) && fs.existsSync(root)) {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`File path escapes repository via symlink: ${raw}`);
    }
  }
  return normalized;
}

function resolveRepoSlug(repoPath) {
  const base = path.basename(path.resolve(repoPath || process.cwd())).toLowerCase();
  const slug = base.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || "repo";
}

function mapPorcelainStatus(xy) {
  if (xy === "??") return "untracked";
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflict";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("C")) return "copied";
  if (xy[0] === "A" || xy[1] === "A") return "added";
  if (xy[0] === "D" || xy[1] === "D") return "deleted";
  return "modified";
}

function parsePorcelainStatusZ(output) {
  const entries = [];
  if (!output) return entries;
  const parts = output.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const item = parts[i];
    if (!item || item.length < 4) continue;
    const xy = item.slice(0, 2);
    const filePath = item.slice(3);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      i += 1;
    }
    entries.push({
      path: filePath,
      xy,
      status: mapPorcelainStatus(xy),
      untracked: xy === "??"
    });
  }
  return entries;
}

function parseNumstatZ(output, targetMap) {
  if (!output) return;
  const parts = output.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const item = parts[i];
    if (!item) continue;
    const firstTab = item.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = item.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addRaw = item.slice(0, firstTab);
    const delRaw = item.slice(firstTab + 1, secondTab);
    let filePath = item.slice(secondTab + 1);
    if (!filePath && i + 2 < parts.length) {
      i += 2;
      filePath = parts[i];
    }
    if (!filePath) continue;
    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : (Number.parseInt(addRaw, 10) || 0);
    const deletions = binary ? 0 : (Number.parseInt(delRaw, 10) || 0);
    const prev = targetMap.get(filePath) || { additions: 0, deletions: 0, binary: false };
    targetMap.set(filePath, {
      additions: prev.additions + additions,
      deletions: prev.deletions + deletions,
      binary: prev.binary || binary
    });
  }
}

function inspectUntrackedFileStats(repoPath, relPath) {
  try {
    const safeRel = validateSafeRelativeFilePath(repoPath, relPath);
    const full = path.resolve(repoPath, safeRel);
    const stat = fs.statSync(full);
    if (!stat.isFile()) return { additions: 0, binary: false };
    if (stat.size === 0) return { additions: 0, binary: false };
    const readSize = Math.min(stat.size, MAX_UNTRACKED_COUNT_BYTES);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(full, "r");
    try {
      fs.readSync(fd, buf, 0, readSize, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (buf.includes(0)) return { additions: 0, binary: true };
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const count = text.endsWith("\n") ? lines.length - 1 : lines.length;
    return { additions: Math.max(0, count), binary: false };
  } catch (_err) {
    return { additions: 0, binary: false };
  }
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: buf.subarray(0, maxBytes).toString("utf8"),
    truncated: true
  };
}

function countDiffHunks(diffText) {
  if (!diffText) return 0;
  const matches = diffText.match(/^@@ /gm);
  return matches ? matches.length : 0;
}

function buildUntrackedUnifiedDiff(repoPath, safePath, maxBytes) {
  const full = path.resolve(repoPath, safePath);
  const stat = fs.statSync(full);
  if (!stat.isFile()) {
    return { diff: "", truncated: false, hunksCount: 0 };
  }
  const readSize = Math.min(stat.size, MAX_UNTRACKED_PREVIEW_BYTES);
  const buf = Buffer.alloc(readSize);
  const fd = fs.openSync(full, "r");
  try {
    fs.readSync(fd, buf, 0, readSize, 0);
  } finally {
    fs.closeSync(fd);
  }
  let truncated = stat.size > MAX_UNTRACKED_PREVIEW_BYTES;
  if (buf.includes(0)) {
    return {
      diff: `diff --git a/${safePath} b/${safePath}\nnew file mode 100644\nBinary file ${safePath} (untracked)\n`,
      truncated,
      hunksCount: 0
    };
  }
  const content = buf.toString("utf8");
  const rawLines = content.length === 0 ? [] : content.split(/\r?\n/);
  if (rawLines.length > 0 && content.endsWith("\n")) {
    rawLines.pop();
  }
  const header = [
    `diff --git a/${safePath} b/${safePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${safePath}`,
    `@@ -0,0 +1,${rawLines.length} @@`
  ];
  const body = rawLines.map((line) => `+${line}`);
  const assembled = [...header, ...body].join("\n");
  const clipped = truncateUtf8(assembled, maxBytes);
  truncated = truncated || clipped.truncated;
  return {
    diff: clipped.text,
    truncated,
    hunksCount: countDiffHunks(clipped.text)
  };
}

function findGhBin() {
  if (process.env.GH_BIN !== undefined) {
    const cfg = String(process.env.GH_BIN).trim();
    if (!cfg) return null;
    return fs.existsSync(cfg) ? cfg : null;
  }
  const candidates = process.platform === "win32"
    ? [
      "gh.exe",
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "GitHub CLI", "gh.exe") : ""
    ]
    : ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];
  for (const c of candidates.filter(Boolean)) {
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
  }
  return process.platform === "win32" ? "gh.exe" : "gh";
}

function classifyGhFailure(err) {
  const raw = String(err && (err.stderr || err.stdout || err.message) || "").trim();
  const lower = raw.toLowerCase();
  if (err && err.code === "ENOENT") {
    return {
      needsGh: true,
      needsGhAuth: false,
      error: "GitHub CLI (gh) is not installed or not found on PATH."
    };
  }
  if (
    lower.includes("not logged into") ||
    lower.includes("gh auth login") ||
    lower.includes("no oauth token") ||
    lower.includes("authentication failed") ||
    lower.includes("bad credentials") ||
    lower.includes("http 401")
  ) {
    return {
      needsGh: false,
      needsGhAuth: true,
      error: "GitHub CLI is not authenticated. Run gh auth login and try again."
    };
  }
  return {
    needsGh: false,
    needsGhAuth: false,
    error: raw || "GitHub CLI command failed."
  };
}

async function getCheckpointFilePath(repoPath) {
  const gitDir = await resolveGitDir(repoPath);
  return path.join(gitDir, CHECKPOINT_FILENAME);
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

async function gitBranchExists(repoPath, branchName) {
  try {
    await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], repoPath);
    return true;
  } catch (_err) {
    return false;
  }
}

function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (pa === pb) return true;
  try {
    if (fs.existsSync(pa) && fs.existsSync(pb)) {
      return fs.realpathSync(pa) === fs.realpathSync(pb);
    }
  } catch (_err) { }
  return false;
}

export async function getRepoDiffSummary(repoPath, options = {}) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return {
      ok: false,
      branch: "",
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      totalFiles: 0,
      error: classifyGitError("not a git repository")
    };
  }
  try {
    const includeUntracked = options.includeUntracked !== false;
    const branch = await getCurrentBranch(cwd);
    const statusArgs = includeUntracked
      ? ["status", "--porcelain", "-uall", "-z"]
      : ["status", "--porcelain", "-uno", "-z"];
    const statusRes = await runGitRaw(statusArgs, cwd);
    const unstagedRes = await runGitRaw(["diff", "-z", "--numstat"], cwd);
    const stagedRes = await runGitRaw(["diff", "--cached", "-z", "--numstat"], cwd);

    const statusEntries = parsePorcelainStatusZ(statusRes.stdout);
    const statsMap = new Map();
    parseNumstatZ(unstagedRes.stdout, statsMap);
    parseNumstatZ(stagedRes.stdout, statsMap);

    const files = [];
    const seen = new Set();
    let totalAdditions = 0;
    let totalDeletions = 0;

    for (const entry of statusEntries) {
      seen.add(entry.path);
      const numstat = statsMap.get(entry.path);
      let additions = numstat ? numstat.additions : 0;
      let deletions = numstat ? numstat.deletions : 0;
      let binary = numstat ? numstat.binary : false;
      if (entry.untracked && !numstat) {
        const info = inspectUntrackedFileStats(cwd, entry.path);
        additions = info.additions;
        binary = info.binary;
      }
      totalAdditions += additions;
      totalDeletions += deletions;
      files.push({
        path: entry.path,
        status: entry.status,
        additions,
        deletions,
        binary,
        untracked: entry.untracked
      });
    }

    for (const [filePath, stat] of statsMap.entries()) {
      if (seen.has(filePath)) continue;
      totalAdditions += stat.additions;
      totalDeletions += stat.deletions;
      files.push({
        path: filePath,
        status: "modified",
        additions: stat.additions,
        deletions: stat.deletions,
        binary: stat.binary,
        untracked: false
      });
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      ok: true,
      branch,
      clean: files.length === 0,
      files,
      totalAdditions,
      totalDeletions,
      totalFiles: files.length
    };
  } catch (err) {
    return {
      ok: false,
      branch: "",
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      totalFiles: 0,
      error: classifyGitError(err.stderr || err.message)
    };
  }
}

export async function getFileDiff(repoPath, filePath = "", { maxBytes = DEFAULT_DIFF_MAX_BYTES } = {}) {
  const cwd = repoPath || process.cwd();
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : DEFAULT_DIFF_MAX_BYTES;
  if (!(await isGitRepo(cwd))) {
    return {
      ok: false,
      filePath: String(filePath || ""),
      diff: "",
      truncated: false,
      hunksCount: 0,
      error: classifyGitError("not a git repository")
    };
  }
  const hasFile = String(filePath || "").length > 0;
  let safePath = "";
  if (hasFile) {
    try {
      safePath = validateSafeRelativeFilePath(cwd, filePath);
    } catch (err) {
      return {
        ok: false,
        filePath: String(filePath),
        diff: "",
        truncated: false,
        hunksCount: 0,
        error: err.message
      };
    }
  }
  try {
    if (safePath) {
      const statusRes = await runGitRaw(["status", "--porcelain", "-z", "--", safePath], cwd);
      const entries = parsePorcelainStatusZ(statusRes.stdout);
      const isUntracked = entries.some((entry) => entry.untracked && entry.path === safePath);
      if (isUntracked) {
        const preview = buildUntrackedUnifiedDiff(cwd, safePath, limit);
        return {
          ok: true,
          filePath: safePath,
          diff: preview.diff,
          truncated: preview.truncated,
          hunksCount: preview.hunksCount
        };
      }
    }

    const headRef = await getHeadRef(cwd);
    let rawDiff = "";
    if (headRef) {
      const args = safePath ? ["diff", "HEAD", "--", safePath] : ["diff", "HEAD"];
      const res = await runGitRaw(args, cwd);
      rawDiff = res.stdout;
    } else {
      const stagedArgs = safePath ? ["diff", "--cached", "--", safePath] : ["diff", "--cached"];
      const unstagedArgs = safePath ? ["diff", "--", safePath] : ["diff"];
      const staged = await runGitRaw(stagedArgs, cwd);
      const unstaged = await runGitRaw(unstagedArgs, cwd);
      rawDiff = [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
    }

    const clipped = truncateUtf8(rawDiff, limit);
    return {
      ok: true,
      filePath: safePath,
      diff: clipped.text,
      truncated: clipped.truncated,
      hunksCount: countDiffHunks(clipped.text)
    };
  } catch (err) {
    return {
      ok: false,
      filePath: safePath,
      diff: "",
      truncated: false,
      hunksCount: 0,
      error: classifyGitError(err.stderr || err.message)
    };
  }
}

export async function listCheckpoints(repoPath) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, checkpoints: [], error: classifyGitError("not a git repository") };
  }
  try {
    const filePath = await getCheckpointFilePath(cwd);
    if (!fs.existsSync(filePath)) {
      return { ok: true, checkpoints: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) {
      return { ok: false, checkpoints: [], error: "Checkpoint metadata must be an array." };
    }
    return { ok: true, checkpoints: parsed };
  } catch (err) {
    return { ok: false, checkpoints: [], error: err.message || "Failed to read checkpoints." };
  }
}

export async function createRunCheckpoint(repoPath, { ticketId = "", label = "" } = {}) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, error: classifyGitError("not a git repository") };
  }
  try {
    const headRef = await getHeadRef(cwd);
    const statusRes = await runGitRaw(["status", "--porcelain"], cwd);
    const dirty = statusRes.stdout.trim().length > 0;
    let stashRef = "";
    if (headRef && dirty) {
      const stashRes = await runGit(["stash", "create"], cwd);
      if (stashRes.stdout && HEX_SHA_RE.test(stashRes.stdout)) {
        stashRef = stashRes.stdout;
      }
    }
    const checkpoint = {
      id: `cp-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      ticketId: String(ticketId || "").trim().slice(0, 64),
      label: String(label || "").trim().slice(0, 120),
      headRef,
      stashRef,
      dirty,
      createdAt: new Date().toISOString()
    };
    const filePath = await getCheckpointFilePath(cwd);
    let existing = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed)) existing = parsed;
      } catch (_err) { }
    }
    const next = [checkpoint, ...existing].slice(0, MAX_CHECKPOINTS);
    writeJsonAtomic(filePath, next);
    return { ok: true, checkpoint };
  } catch (err) {
    return { ok: false, error: classifyGitError(err.stderr || err.message) };
  }
}

export async function rollbackToCheckpoint(repoPath, checkpointId, { confirm = false } = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      requiresConfirm: true,
      error: "Rollback requires explicit confirmation (confirm: true)."
    };
  }
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, error: classifyGitError("not a git repository") };
  }
  const targetId = String(checkpointId || "").trim();
  if (!targetId) {
    return { ok: false, error: "Checkpoint ID is required." };
  }
  const listed = await listCheckpoints(cwd);
  if (!listed.ok) return { ok: false, error: listed.error };
  const checkpoint = listed.checkpoints.find((entry) => entry && entry.id === targetId);
  if (!checkpoint) {
    return { ok: false, error: `Checkpoint not found: ${targetId}` };
  }
  let safeHead = "";
  let safeStash = "";
  try {
    if (checkpoint.headRef) {
      safeHead = validateGitRef(checkpoint.headRef, "checkpoint head");
      if (!HEX_SHA_RE.test(safeHead)) {
        throw new Error(`Checkpoint head is not a valid commit SHA: ${safeHead}`);
      }
    }
    if (checkpoint.stashRef) {
      safeStash = validateGitRef(checkpoint.stashRef, "checkpoint stash");
      if (!HEX_SHA_RE.test(safeStash)) {
        throw new Error(`Checkpoint stash is not a valid commit SHA: ${safeStash}`);
      }
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  try {
    if (safeHead) {
      await runGit(["reset", "--hard", safeHead], cwd);
    }
    let appliedDirtySnapshot = false;
    if (safeStash) {
      try {
        await runGit(["stash", "apply", "--index", safeStash], cwd);
        appliedDirtySnapshot = true;
      } catch (_err) {
        await runGit(["stash", "apply", safeStash], cwd);
        appliedDirtySnapshot = true;
      }
    }
    return {
      ok: true,
      restoredId: checkpoint.id,
      headRef: safeHead,
      appliedDirtySnapshot
    };
  } catch (err) {
    return { ok: false, error: classifyGitError(err.stderr || err.message) };
  }
}

export function resolveWorktreePath(repoPath, ticketId, worktreeRoot = "") {
  const safeTicketId = validateSafeTicketId(ticketId);
  const rootRaw = String(worktreeRoot || "").trim();
  const baseRoot = path.resolve(rootRaw || path.join(os.tmpdir(), "kitchen-worktrees"));
  const slug = resolveRepoSlug(repoPath);
  const target = path.resolve(baseRoot, slug, safeTicketId);
  const rel = path.relative(baseRoot, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Resolved worktree path escapes worktree root.");
  }
  return target;
}

export async function listTicketWorktrees(repoPath) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, worktrees: [], error: classifyGitError("not a git repository") };
  }
  try {
    const res = await runGitRaw(["worktree", "list", "--porcelain"], cwd);
    const worktrees = [];
    const blocks = res.stdout.split(/\r?\n\r?\n/);
    let index = 0;
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      if (lines.length === 0) continue;
      let wtPath = "";
      let head = "";
      let branch = "";
      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          wtPath = line.slice("worktree ".length);
        } else if (line.startsWith("HEAD ")) {
          head = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
          branch = line.slice("branch ".length).trim().replace(/^refs[/]heads[/]/, "");
        }
      }
      if (!wtPath) continue;
      const ticketId = branch.startsWith("kd/") && TICKET_ID_RE.test(branch.slice(3))
        ? branch.slice(3)
        : "";
      worktrees.push({
        path: wtPath,
        head,
        branch,
        isMain: index === 0 || sameResolvedPath(wtPath, cwd),
        ticketId
      });
      index += 1;
    }
    return { ok: true, worktrees };
  } catch (err) {
    return { ok: false, worktrees: [], error: classifyGitError(err.stderr || err.message) };
  }
}

export async function createTicketWorktree(repoPath, ticketId, { baseBranch = "", worktreeRoot = "" } = {}) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, error: classifyGitError("not a git repository") };
  }
  let safeTicketId = "";
  let branch = "";
  let worktreePath = "";
  try {
    safeTicketId = validateSafeTicketId(ticketId);
    branch = validateGitRef(`kd/${safeTicketId}`, "branch");
    worktreePath = resolveWorktreePath(cwd, safeTicketId, worktreeRoot);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const headRef = await getHeadRef(cwd);
  if (!headRef) {
    return {
      ok: false,
      error: "No commits yet in this repository. Create an initial commit before adding a worktree."
    };
  }
  try {
    await runGit(["worktree", "prune"], cwd);
    const existing = await listTicketWorktrees(cwd);
    if (existing.ok) {
      const match = existing.worktrees.find(
        (wt) => wt.branch === branch || sameResolvedPath(wt.path, worktreePath)
      );
      if (match && fs.existsSync(match.path)) {
        return {
          ok: true,
          ticketId: safeTicketId,
          branch: match.branch || branch,
          worktreePath: sameResolvedPath(match.path, worktreePath) ? worktreePath : match.path
        };
      }
    }
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const branchExists = await gitBranchExists(cwd, branch);
    if (branchExists) {
      await runGit(["worktree", "add", "--", worktreePath, branch], cwd);
    } else {
      const args = ["worktree", "add", "-b", branch, worktreePath];
      if (String(baseBranch || "").trim()) {
        args.push(validateGitRef(baseBranch, "base branch"));
      }
      await runGit(args, cwd);
    }
    return { ok: true, ticketId: safeTicketId, branch, worktreePath };
  } catch (err) {
    return { ok: false, error: classifyGitError(err.stderr || err.message) };
  }
}

export async function mergeTicketWorktree(repoPath, ticketId, { commitMessage = "" } = {}) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, merged: false, conflict: false, error: classifyGitError("not a git repository") };
  }
  let safeTicketId = "";
  let branch = "";
  try {
    safeTicketId = validateSafeTicketId(ticketId);
    branch = validateGitRef(`kd/${safeTicketId}`, "branch");
  } catch (err) {
    return { ok: false, merged: false, conflict: false, error: err.message };
  }
  try {
    const listed = await listTicketWorktrees(cwd);
    const wt = listed.ok
      ? listed.worktrees.find((entry) => entry.branch === branch || entry.ticketId === safeTicketId)
      : null;
    if (wt && !wt.isMain && fs.existsSync(wt.path)) {
      const statusRes = await runGitRaw(["status", "--porcelain"], wt.path);
      if (statusRes.stdout.trim().length > 0) {
        const msg = String(commitMessage || `feat(${safeTicketId}): commit worktree changes`).trim().slice(0, 200);
        await runGit(["add", "-A"], wt.path);
        await runGit(["commit", "-m", msg], wt.path);
      }
    }
    const exists = await gitBranchExists(cwd, branch);
    if (!exists) {
      return { ok: false, merged: false, branch, conflict: false, error: `Branch not found: ${branch}` };
    }
    const mergeMsg = String(commitMessage || `merge: ${branch}`).trim().slice(0, 200);
    await runGit(["merge", "--no-ff", "-m", mergeMsg, branch], cwd);
    return { ok: true, merged: true, branch, conflict: false };
  } catch (err) {
    const raw = String(err.stderr || err.stdout || err.message || "");
    const lower = raw.toLowerCase();
    let inMerge = false;
    try {
      const mh = await runGit(["rev-parse", "--verify", "-q", "MERGE_HEAD"], cwd);
      inMerge = Boolean(mh.stdout);
    } catch (_err) { }
    const isConflict = inMerge || lower.includes("conflict") || lower.includes("automatic merge failed");
    if (isConflict) {
      try {
        await runGit(["merge", "--abort"], cwd);
      } catch (_err) { }
      return {
        ok: false,
        merged: false,
        branch,
        conflict: true,
        error: `Merge conflict merging ${branch}; merge aborted cleanly.`
      };
    }
    return {
      ok: false,
      merged: false,
      branch,
      conflict: false,
      error: classifyGitError(raw)
    };
  }
}

export async function removeTicketWorktree(repoPath, ticketId, { deleteBranch = true, worktreeRoot = "" } = {}) {
  const cwd = repoPath || process.cwd();
  if (!(await isGitRepo(cwd))) {
    return { ok: false, removed: false, error: classifyGitError("not a git repository") };
  }
  let safeTicketId = "";
  let branch = "";
  let computedPath = "";
  try {
    safeTicketId = validateSafeTicketId(ticketId);
    branch = validateGitRef(`kd/${safeTicketId}`, "branch");
    computedPath = resolveWorktreePath(cwd, safeTicketId, worktreeRoot);
  } catch (err) {
    return { ok: false, removed: false, error: err.message };
  }
  try {
    const listed = await listTicketWorktrees(cwd);
    const match = listed.ok
      ? listed.worktrees.find((entry) => !entry.isMain && (entry.branch === branch || sameResolvedPath(entry.path, computedPath)))
      : null;
    const targetPath = match ? match.path : computedPath;
    if (match || fs.existsSync(targetPath)) {
      try {
        await runGit(["worktree", "remove", "--force", targetPath], cwd);
      } catch (_err) {
        if (match) throw _err;
      }
    }
    await runGit(["worktree", "prune"], cwd);
    if (deleteBranch && (await gitBranchExists(cwd, branch))) {
      await runGit(["branch", "-D", branch], cwd);
    }
    return { ok: true, removed: true };
  } catch (err) {
    return { ok: false, removed: false, error: classifyGitError(err.stderr || err.message) };
  }
}

export async function listGitHubIssues(repoPath, { label = "", state = "open", limit = 20 } = {}) {
  const ghBin = findGhBin();
  if (!ghBin) {
    return {
      ok: false,
      needsGh: true,
      issues: [],
      error: "GitHub CLI (gh) is not installed or unavailable."
    };
  }
  const safeState = ["open", "closed", "all"].includes(state) ? state : "open";
  const parsedLimit = Number.parseInt(String(limit), 10);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(100, parsedLimit)) : 20;
  const args = [
    "issue",
    "list",
    "--state",
    safeState,
    "--limit",
    String(safeLimit),
    "--json",
    "number,title,body,labels,url"
  ];
  const cleanLabel = String(label || "").trim();
  if (cleanLabel) {
    if (cleanLabel.startsWith("-")) {
      return { ok: false, issues: [], error: `Invalid issue label: ${cleanLabel}` };
    }
    args.push("--label", cleanLabel);
  }
  try {
    const { stdout } = await execFileAsync(ghBin, args, {
      cwd: repoPath || process.cwd(),
      timeout: GH_TIMEOUT_MS,
      env: gitEnv(),
      maxBuffer: MAX_BUFFER_BYTES
    });
    const issues = JSON.parse(String(stdout || "[]"));
    if (!Array.isArray(issues)) {
      return { ok: false, issues: [], error: "Unexpected response format from gh issue list." };
    }
    return { ok: true, issues };
  } catch (err) {
    const info = classifyGhFailure(err);
    return {
      ok: false,
      needsGh: info.needsGh,
      needsGhAuth: info.needsGhAuth,
      issues: [],
      error: info.error
    };
  }
}

function buildPullRequestTitle(ticket) {
  const id = String(ticket && ticket.id || "").trim();
  const rawTitle = String(ticket && ticket.title || "").trim();
  if (id && rawTitle) return `[${id}] ${rawTitle}`.slice(0, 200);
  if (rawTitle) return rawTitle.slice(0, 200);
  if (id) return `[${id}] Ship verified ticket`.slice(0, 200);
  return "Ship verified ticket";
}

function buildPullRequestBody(ticket, diffSummary) {
  const lines = ["## Summary"];
  const desc = String(ticket && (ticket.description || ticket.summary) || "").trim();
  lines.push(desc || "Automated pull request created from Kitchen Dashboard.");
  if (ticket && typeof ticket.testsPassed === "boolean") {
    lines.push("", "## Verification", `- Tests passed: ${ticket.testsPassed ? "Yes" : "No"}`);
  }
  if (diffSummary && typeof diffSummary === "object") {
    const filesCount = Number(diffSummary.totalFiles) || 0;
    const additions = Number(diffSummary.totalAdditions) || 0;
    const deletions = Number(diffSummary.totalDeletions) || 0;
    lines.push(
      "",
      "## Diff Stats",
      `- Files changed: ${filesCount}`,
      `- Additions: +${additions}`,
      `- Deletions: -${deletions}`
    );
    if (Array.isArray(diffSummary.files) && diffSummary.files.length > 0) {
      lines.push("", "### Changed Files");
      for (const file of diffSummary.files.slice(0, 20)) {
        const fPath = typeof file === "string" ? file : String(file && file.path || "");
        if (fPath) lines.push(`- \`${fPath}\``);
      }
    }
  }
  return lines.join("\n");
}

function parsePullRequestUrl(output) {
  const text = String(output || "");
  const prMatch = text.match(/https:[/][/][^\s)]+[/]pull[/]\d+/i);
  if (prMatch) return prMatch[0];
  const anyMatch = text.match(/https:[/][/][^\s)]+/i);
  return anyMatch ? anyMatch[0] : "";
}

export async function createPullRequestForTicket(repoPath, { ticket, branch = "", base = "main", draft = true, diffSummary = null } = {}) {
  const ghBin = findGhBin();
  if (!ghBin) {
    return {
      ok: false,
      needsGh: true,
      error: "GitHub CLI (gh) is not installed or unavailable."
    };
  }
  let safeBase = "";
  let safeBranch = "";
  try {
    safeBase = validateGitRef(base || "main", "base branch");
    if (String(branch || "").trim()) {
      safeBranch = validateGitRef(branch, "head branch");
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const title = buildPullRequestTitle(ticket);
  const body = buildPullRequestBody(ticket, diffSummary);
  const args = [
    "pr",
    "create",
    "--title",
    title,
    "--body",
    body,
    "--base",
    safeBase
  ];
  if (draft) args.push("--draft");
  if (safeBranch) args.push("--head", safeBranch);
  try {
    const { stdout, stderr } = await execFileAsync(ghBin, args, {
      cwd: repoPath || process.cwd(),
      timeout: GH_TIMEOUT_MS,
      env: gitEnv(),
      maxBuffer: MAX_BUFFER_BYTES
    });
    const url = parsePullRequestUrl(`${stdout}\n${stderr}`);
    return {
      ok: true,
      url,
      title,
      draft: Boolean(draft)
    };
  } catch (err) {
    const info = classifyGhFailure(err);
    return {
      ok: false,
      needsGh: info.needsGh,
      needsGhAuth: info.needsGhAuth,
      error: info.error
    };
  }
}

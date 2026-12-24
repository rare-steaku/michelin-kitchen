import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30000;

function validateGitRef(value, label) {
  const s = String(value || "").trim();
  if (!s || s.startsWith("-") || s.includes("..") || s.includes("@{") || !/^[A-Za-z0-9._/-]+$/.test(s)) {
    throw new Error(`Invalid git ${label}: ${s}`);
  }
  return s;
}

function validateGitRemoteUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.startsWith("-") || /\s/.test(s)) {
    throw new Error("Invalid git remote URL.");
  }
  if (/^https:[/][/][A-Za-z0-9._-]+[/][^\s]+$/i.test(s)) return s;
  if (/^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+(?:\.git)?$/i.test(s)) return s;
  throw new Error("Only https:// or git@ SSH remote URLs are allowed.");
}

async function runGit(args, repoPath) {
  const cwd = repoPath || process.cwd();
  const { stdout, stderr } = await execFileAsync("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function getGitStatus(repoPath) {
  try {
    const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
    const status = await runGit(["status", "--short"], repoPath);
    const remotes = await runGit(["remote", "-v"], repoPath);
    const lastCommit = await runGit(["log", "-1", "--oneline"], repoPath);
    return {
      ok: true,
      repoPath: repoPath || process.cwd(),
      branch: branch.stdout,
      dirty: status.stdout.length > 0,
      changes: status.stdout ? status.stdout.split("\n") : [],
      hasRemote: remotes.stdout.length > 0,
      remotes: remotes.stdout,
      lastCommit: lastCommit.stdout
    };
  } catch (err) {
    return { ok: false, repoPath: repoPath || process.cwd(), error: err.message };
  }
}

export async function pushToRemote({ repoPath, remote = "origin", branch = "main", remoteUrl = "", message = "feat: ship verified ticket" }) {
  try {
    const safeRemote = validateGitRef(remote, "remote");
    const safeBranch = validateGitRef(branch, "branch");
    const safeMessage = String(message || "feat: ship verified ticket").trim().slice(0, 200) || "feat: ship verified ticket";
    if (remoteUrl) {
      const safeUrl = validateGitRemoteUrl(remoteUrl);
      const existing = await runGit(["remote"], repoPath);
      const names = existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      if (names.includes(safeRemote)) {
        await runGit(["remote", "set-url", "--", safeRemote, safeUrl], repoPath);
      } else {
        await runGit(["remote", "add", "--", safeRemote, safeUrl], repoPath);
      }
    }
    const status = await runGit(["status", "--short"], repoPath);
    if (status.stdout.length > 0) {
      await runGit(["add", "-A"], repoPath);
      await runGit(["commit", "-m", safeMessage], repoPath);
    }
    const remotes = await runGit(["remote"], repoPath);
    if (!remotes.stdout.trim()) {
      const latest = await runGit(["log", "-1", "--oneline"], repoPath);
      return {
        ok: true,
        pushed: false,
        note: "Committed locally. Add a remote URL in Setup to push to GitHub.",
        commit: latest.stdout
      };
    }
    await runGit(["push", "--", safeRemote, safeBranch], repoPath);
    const latest = await runGit(["log", "-1", "--oneline"], repoPath);
    return { ok: true, pushed: true, remote: safeRemote, branch: safeBranch, commit: latest.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

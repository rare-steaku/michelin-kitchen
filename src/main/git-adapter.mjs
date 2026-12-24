import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(args, repoPath) {
  const cwd = repoPath || process.cwd();
  const { stdout, stderr } = await execFileAsync("git", args, { cwd });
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
    if (remoteUrl) {
      const existing = await runGit(["remote"], repoPath);
      const names = existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      if (names.includes(remote)) {
        await runGit(["remote", "set-url", remote, remoteUrl], repoPath);
      } else {
        await runGit(["remote", "add", remote, remoteUrl], repoPath);
      }
    }
    const status = await runGit(["status", "--short"], repoPath);
    if (status.stdout.length > 0) {
      await runGit(["add", "-A"], repoPath);
      await runGit(["commit", "-m", message], repoPath);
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
    await runGit(["push", remote, branch], repoPath);
    const latest = await runGit(["log", "-1", "--oneline"], repoPath);
    return { ok: true, pushed: true, remote, branch, commit: latest.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

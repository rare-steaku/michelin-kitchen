import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(args) {
  const { stdout, stderr } = await execFileAsync("git", args, { cwd: process.cwd() });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function getGitStatus() {
  try {
    const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
    const status = await runGit(["status", "--short"]);
    const remotes = await runGit(["remote", "-v"]);
    const lastCommit = await runGit(["log", "-1", "--oneline"]);
    return {
      ok: true,
      branch: branch.stdout,
      dirty: status.stdout.length > 0,
      changes: status.stdout ? status.stdout.split("\n") : [],
      hasRemote: remotes.stdout.length > 0,
      remotes: remotes.stdout,
      lastCommit: lastCommit.stdout
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function pushToRemote({ remote = "origin", branch = "main", remoteUrl = "", message = "feat: ship verified ticket" }) {
  try {
    if (remoteUrl) {
      const existing = await runGit(["remote"]);
      const names = existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
      if (names.includes(remote)) {
        await runGit(["remote", "set-url", remote, remoteUrl]);
      } else {
        await runGit(["remote", "add", remote, remoteUrl]);
      }
    }
    const status = await runGit(["status", "--short"]);
    if (status.stdout.length > 0) {
      await runGit(["add", "-A"]);
      await runGit(["commit", "-m", message]);
    }
    const remotes = await runGit(["remote"]);
    if (!remotes.stdout.trim()) {
      const latest = await runGit(["log", "-1", "--oneline"]);
      return {
        ok: true,
        pushed: false,
        note: "Committed locally; configure a Git remote URL in Setup to push to GitHub.",
        commit: latest.stdout
      };
    }
    await runGit(["push", remote, branch]);
    const latest = await runGit(["log", "-1", "--oneline"]);
    return { ok: true, pushed: true, remote, branch, commit: latest.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

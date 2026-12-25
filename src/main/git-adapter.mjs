import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30000;
const REMOTE_TEST_TIMEOUT_MS = 15000;
const ENV_TIMEOUT_MS = 6000;

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never"
  };
}

export function validateGitRef(value, label) {
  const s = String(value || "").trim();
  if (!s || s.startsWith("-") || s.includes("..") || s.includes("@{") || !/^[A-Za-z0-9._/-]+$/.test(s)) {
    throw new Error(`Invalid git ${label}: ${s}`);
  }
  return s;
}

export function normalizeGitRemoteUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.startsWith("-") || /\s/.test(s) || s.includes("..")) {
    throw new Error("Invalid git remote URL.");
  }
  if (/^https:[/][/][^/\s]*@/i.test(s)) {
    throw new Error("Do not put passwords or tokens in the GitHub URL. Use https://github.com/owner/repo.git with gh auth login or Git Credential Manager.");
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,38}[/][A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s)) {
    const clean = s.endsWith(".git") ? s : `${s}.git`;
    return `https://github.com/${clean}`;
  }
  if (/^github\.com[/][A-Za-z0-9][A-Za-z0-9._-]*[/][A-Za-z0-9][A-Za-z0-9._-]*$/i.test(s)) {
    const trimmed = s.replace(/[/]+$/, "");
    const clean = trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`;
    return `https://${clean}`;
  }
  if (/^https:[/][/][A-Za-z0-9._-]+[/][^\s]+$/i.test(s)) {
    return s.replace(/[/]+$/, "");
  }
  if (/^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+(?:\.git)?$/i.test(s)) {
    return s;
  }
  throw new Error("Use https://github.com/owner/repo.git, git@github.com:owner/repo.git, or owner/repo.");
}

export function validateGitRemoteUrl(rawUrl) {
  return normalizeGitRemoteUrl(rawUrl);
}

export function extractGitHubSlug(rawUrl) {
  const s = String(rawUrl || "").trim();
  const h = s.match(/^https:[/][/]github\.com[/]([A-Za-z0-9._-]+[/][A-Za-z0-9._-]+?)(?:\.git)?[/]?$/i);
  if (h) return h[1];
  const sh = s.match(/^git@github\.com:([A-Za-z0-9._-]+[/][A-Za-z0-9._-]+?)(?:\.git)?$/i);
  if (sh) return sh[1];
  return "";
}

export function classifyGitError(rawMsg) {
  const msg = String(rawMsg || "").trim();
  const lower = msg.toLowerCase();
  const isWin = process.platform === "win32";
  if (lower.includes("not a git repository")) {
    return "This folder is not a Git repository yet. Enable Bootstrap or run git init in the folder.";
  }
  if (lower.includes("authentication failed") || lower.includes("could not read username") || lower.includes("terminal prompts disabled") || lower.includes("gcm_interactive") || lower.includes("invalid username or token")) {
    return isWin
      ? "GitHub sign-in required. Run gh auth login (or sign in via Git Credential Manager in Git Bash/PowerShell), then try again."
      : "GitHub sign-in required. Run gh auth login (or configure an SSH key / macOS Keychain credential), then try again.";
  }
  if (lower.includes("permission denied (publickey)")) {
    return "SSH key rejected by GitHub. Add your SSH key to GitHub or switch the URL to https://github.com/owner/repo.git with gh auth login.";
  }
  if (lower.includes("repository not found") || lower.includes("does not appear to be a git repository")) {
    return "Repository not found (or your account lacks access). Verify the GitHub URL and make sure the repo exists on GitHub.";
  }
  if (lower.includes("non-fast-forward") || lower.includes("fetch first") || lower.includes("updates were rejected")) {
    return "GitHub has newer commits than your local folder. Pull/merge first (git pull --rebase), then click Push again.";
  }
  if (lower.includes("could not resolve host") || lower.includes("failed to connect") || lower.includes("timed out")) {
    return "Could not reach GitHub. Check your internet connection, firewall, or proxy and try again.";
  }
  if (lower.includes("please tell me who you are") || lower.includes("author identity unknown")) {
    return 'Git needs your name and email before committing. Run: git config --global user.name "Your Name" and git config --global user.email "you@example.com".';
  }
  if (lower.includes("src refspec") || lower.includes("does not match any")) {
    return "No local commits yet on this branch. Add a file or complete a ticket before pushing.";
  }
  return msg || "Git command failed.";
}

async function runGit(args, repoPath, timeout = GIT_TIMEOUT_MS) {
  const cwd = repoPath || process.cwd();
  const { stdout, stderr } = await execFileAsync("git", args, { cwd, timeout, env: gitEnv() });
  return { stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() };
}

function hasGitDir(repoPath) {
  const dir = repoPath || process.cwd();
  return fs.existsSync(path.join(dir, ".git"));
}

function findGhBin() {
  if (process.env.GH_BIN !== undefined) {
    const cfg = String(process.env.GH_BIN).trim();
    if (!cfg) return null;
    return fs.existsSync(cfg) ? cfg : null;
  }
  const candidates = process.platform === "win32"
    ? ["gh.exe", "C:\\Program Files\\GitHub CLI\\gh.exe", process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "GitHub CLI", "gh.exe") : ""]
    : ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];
  for (const c of candidates.filter(Boolean)) {
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
  }
  return process.platform === "win32" ? "gh.exe" : "gh";
}

export async function getGitHubEnv() {
  let gitInstalled = false;
  let gitVersion = "";
  let ghInstalled = false;
  let ghAuthenticated = false;
  let gitUserConfigured = false;
  try {
    const gv = await execFileAsync("git", ["--version"], { timeout: ENV_TIMEOUT_MS, env: gitEnv() });
    gitInstalled = true;
    gitVersion = String(gv.stdout || "").trim();
  } catch (_err) { }
  if (gitInstalled) {
    try {
      const gn = await execFileAsync("git", ["config", "--get", "user.name"], { timeout: ENV_TIMEOUT_MS, env: gitEnv() });
      const ge = await execFileAsync("git", ["config", "--get", "user.email"], { timeout: ENV_TIMEOUT_MS, env: gitEnv() });
      gitUserConfigured = Boolean(String(gn.stdout || "").trim() && String(ge.stdout || "").trim());
    } catch (_err) { }
  }
  const ghBin = findGhBin();
  if (ghBin) {
    try {
      await execFileAsync(ghBin, ["--version"], { timeout: ENV_TIMEOUT_MS, env: gitEnv() });
      ghInstalled = true;
      try {
        await execFileAsync(ghBin, ["auth", "status"], { timeout: ENV_TIMEOUT_MS, env: gitEnv() });
        ghAuthenticated = true;
      } catch (_err) { }
    } catch (_err) { }
  }
  const ghInstallCmd = process.platform === "win32"
    ? "winget install --id GitHub.cli -e"
    : (process.platform === "darwin" ? "brew install gh" : "Install GitHub CLI from cli.github.com");
  return {
    ok: true,
    platform: process.platform,
    gitInstalled,
    gitVersion,
    gitUserConfigured,
    ghInstalled,
    ghAuthenticated,
    ghInstallCmd,
    ghAuthCmd: "gh auth login"
  };
}

export async function initGitRepo(repoPath) {
  const cwd = repoPath || process.cwd();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return { ok: false, error: `Folder not found: ${cwd}` };
  }
  try {
    await runGit(["init", "-b", "main"], cwd);
    return { ok: true, repoPath: cwd, initialized: true };
  } catch (err) {
    try {
      await runGit(["init"], cwd);
      return { ok: true, repoPath: cwd, initialized: true };
    } catch (err2) {
      const raw = String(err2.stderr || err2.message || err.message || "");
      return { ok: false, error: classifyGitError(raw), detail: raw.slice(0, 500) };
    }
  }
}

export async function createGitHubRepo({ repoPath, repoName, visibility = "private", remote = "origin", branch = "main" }) {
  const env = await getGitHubEnv();
  const safeRemote = validateGitRef(remote || "origin", "remote");
  const safeBranch = validateGitRef(branch || "main", "branch");
  const rawName = String(repoName || "").trim();
  if (!rawName || rawName.startsWith("-") || rawName.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:[/][A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/.test(rawName)) {
    return { ok: false, error: "Invalid GitHub repo name. Use letters, numbers, dashes, dots, or owner/repo." };
  }
  const safeVis = visibility === "public" ? "public" : "private";
  if (!env.ghInstalled) {
    return {
      ok: false,
      needsGh: true,
      installCmd: env.ghInstallCmd,
      authCmd: env.ghAuthCmd,
      error: `GitHub CLI (gh) is not installed on this computer yet. Run "${env.ghInstallCmd}" and "${env.ghAuthCmd}", then click Re-check — or create an empty repo at github.com/new and paste its URL under "Use existing repo".`
    };
  }
  if (!env.ghAuthenticated) {
    return {
      ok: false,
      needsGhAuth: true,
      authCmd: env.ghAuthCmd,
      error: `GitHub CLI is installed, but not signed in yet. Run "${env.ghAuthCmd}" in Terminal/PowerShell, then click Re-check — or switch to "Use existing repo".`
    };
  }
  if (!hasGitDir(repoPath)) {
    const initRes = await initGitRepo(repoPath);
    if (!initRes.ok) return initRes;
  }
  try {
    const existing = await runGit(["remote"], repoPath);
    const names = existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const args = ["repo", "create", rawName, `--${safeVis}`];
    if (!names.includes(safeRemote)) {
      args.push(`--source=${repoPath || process.cwd()}`, `--remote=${safeRemote}`);
    }
    const ghBin = findGhBin();
    if (!ghBin) return { ok: false, needsGh: true, error: "GitHub CLI (gh) not found." };
    const { stdout, stderr } = await execFileAsync(ghBin, args, { cwd: repoPath || process.cwd(), timeout: GIT_TIMEOUT_MS, env: gitEnv() });
    let remoteUrl = "";
    if (!names.includes(safeRemote)) {
      try {
        const cur = await runGit(["remote", "get-url", "--", safeRemote], repoPath);
        remoteUrl = cur.stdout;
      } catch (_err) { }
    }
    if (!remoteUrl) {
      const m = String(`${stdout}\n${stderr}`).match(/https:[/][/]github\.com[/][A-Za-z0-9._-]+[/][A-Za-z0-9._-]+/i);
      if (m) {
        remoteUrl = `${m[0].replace(/\.git$/i, "")}.git`;
        await configureRemote({ repoPath, remote: safeRemote, remoteUrl });
      }
    }
    return {
      ok: true,
      created: true,
      remote: safeRemote,
      branch: safeBranch,
      remoteUrl,
      visibility: safeVis,
      githubRepo: extractGitHubSlug(remoteUrl) || rawName
    };
  } catch (err) {
    const raw = String(err.stderr || err.stdout || err.message || "");
    return { ok: false, error: classifyGitError(raw), detail: raw.slice(0, 500) };
  }
}

export async function configureRemote({ repoPath, remote = "origin", remoteUrl }) {
  try {
    if (!hasGitDir(repoPath)) {
      return { ok: false, error: "This folder is not a Git repository yet. Enable Bootstrap or run git init first." };
    }
    const safeRemote = validateGitRef(remote, "remote");
    const safeUrl = normalizeGitRemoteUrl(remoteUrl);
    const existing = await runGit(["remote"], repoPath);
    const names = existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (names.includes(safeRemote)) {
      await runGit(["remote", "set-url", "--", safeRemote, safeUrl], repoPath);
    } else {
      await runGit(["remote", "add", "--", safeRemote, safeUrl], repoPath);
    }
    return { ok: true, remote: safeRemote, remoteUrl: safeUrl, githubRepo: extractGitHubSlug(safeUrl) };
  } catch (err) {
    const raw = String(err.stderr || err.message || "");
    return { ok: false, error: classifyGitError(raw), detail: raw.slice(0, 500) };
  }
}

export async function testRemoteConnection({ repoPath, remote = "origin", remoteUrl = "" }) {
  try {
    const safeRemote = validateGitRef(remote, "remote");
    let target = safeRemote;
    let displayUrl = "";
    if (String(remoteUrl || "").trim()) {
      target = normalizeGitRemoteUrl(remoteUrl);
      displayUrl = target;
    } else {
      if (!hasGitDir(repoPath)) {
        return { ok: false, error: "Paste a GitHub repo URL first, or initialize Git in this folder." };
      }
      try {
        const cur = await runGit(["remote", "get-url", "--", safeRemote], repoPath);
        displayUrl = cur.stdout;
      } catch (_err) {
        return { ok: false, error: `No remote named '${safeRemote}' configured yet. Paste a GitHub repo URL or switch to Keep local only.` };
      }
    }
    const { stdout } = await runGit(["ls-remote", "--heads", "--", target], repoPath, REMOTE_TEST_TIMEOUT_MS);
    const branches = stdout ? stdout.split("\n").map((l) => l.split(/\s+/)[1] || "").filter(Boolean).map((r) => r.replace(/^refs[/]heads[/]/, "")) : [];
    return {
      ok: true,
      reachable: true,
      remote: safeRemote,
      remoteUrl: displayUrl,
      githubRepo: extractGitHubSlug(displayUrl),
      emptyRemote: branches.length === 0,
      branches: branches.slice(0, 12)
    };
  } catch (err) {
    const raw = String(err.stderr || err.message || "");
    return { ok: false, reachable: false, error: classifyGitError(raw), detail: raw.slice(0, 240) };
  }
}

export async function getGitStatus(repoPath, preferredRemote = "origin") {
  const cwd = repoPath || process.cwd();
  if (!hasGitDir(cwd)) {
    return { ok: false, repoPath: cwd, error: "Not a git repository yet." };
  }
  try {
    let branch = "main";
    try {
      const br = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
      branch = br.stdout || "main";
    } catch (_err) {
      try {
        const sym = await runGit(["symbolic-ref", "--short", "HEAD"], cwd);
        branch = sym.stdout || "main";
      } catch (_e) { }
    }
    const status = await runGit(["status", "--short"], cwd);
    const remotes = await runGit(["remote", "-v"], cwd);
    const remoteNamesRes = await runGit(["remote"], cwd);
    const remoteNames = remoteNamesRes.stdout ? remoteNamesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
    let originUrl = "";
    const targetRemote = remoteNames.includes(preferredRemote) ? preferredRemote : (remoteNames[0] || "");
    if (targetRemote) {
      try {
        const ru = await runGit(["remote", "get-url", "--", targetRemote], cwd);
        originUrl = ru.stdout;
      } catch (_err) { }
    }
    let hasCommits = false;
    let lastCommit = "No commits yet";
    try {
      const lc = await runGit(["log", "-1", "--oneline"], cwd);
      if (lc.stdout) {
        hasCommits = true;
        lastCommit = lc.stdout;
      }
    } catch (_err) { }
    return {
      ok: true,
      repoPath: cwd,
      branch,
      dirty: status.stdout.length > 0,
      changes: status.stdout ? status.stdout.split("\n") : [],
      hasCommits,
      hasRemote: remoteNames.length > 0,
      remoteNames,
      originUrl,
      githubRepo: extractGitHubSlug(originUrl),
      remotes: remotes.stdout,
      lastCommit
    };
  } catch (err) {
    return { ok: false, repoPath: cwd, error: classifyGitError(err.stderr || err.message) };
  }
}

export async function pushToRemote({ repoPath, remote = "origin", branch = "main", remoteUrl = "", message = "feat: ship verified ticket", localOnly = false }) {
  try {
    if (localOnly) {
      return {
        ok: false,
        localOnly: true,
        error: "This project is set to Local only. Turn off 'Keep local only' in Setup -> GitHub & Git remote to push."
      };
    }
    if (!hasGitDir(repoPath)) {
      return { ok: false, error: "This folder is not a Git repository yet. Enable Bootstrap or run git init first." };
    }
    const safeRemote = validateGitRef(remote, "remote");
    const safeBranch = validateGitRef(branch, "branch");
    const safeMessage = String(message || "feat: ship verified ticket").trim().slice(0, 200) || "feat: ship verified ticket";
    if (String(remoteUrl || "").trim()) {
      const cfg = await configureRemote({ repoPath, remote: safeRemote, remoteUrl });
      if (!cfg.ok) return cfg;
    }
    const status = await runGit(["status", "--short"], repoPath);
    if (status.stdout.length > 0) {
      await runGit(["add", "-A"], repoPath);
      await runGit(["commit", "-m", safeMessage], repoPath);
    }
    let hasCommits = false;
    let latestCommit = "";
    try {
      const latest = await runGit(["log", "-1", "--oneline"], repoPath);
      latestCommit = latest.stdout;
      hasCommits = Boolean(latestCommit);
    } catch (_err) { }
    if (!hasCommits) {
      return { ok: false, error: "No commits yet. Add files or complete a ticket before pushing to GitHub." };
    }
    const remotes = await runGit(["remote"], repoPath);
    const names = remotes.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!names.includes(safeRemote)) {
      return {
        ok: true,
        pushed: false,
        needsRemote: true,
        note: "Committed locally. Add a GitHub repo URL in Setup -> GitHub & Git remote (or choose Keep local only).",
        commit: latestCommit
      };
    }
    await runGit(["push", "-u", "--", safeRemote, `HEAD:refs/heads/${safeBranch}`], repoPath);
    return { ok: true, pushed: true, remote: safeRemote, branch: safeBranch, commit: latestCommit };
  } catch (err) {
    const raw = String(err.stderr || err.message || "");
    return { ok: false, error: classifyGitError(raw), detail: raw.slice(0, 500) };
  }
}

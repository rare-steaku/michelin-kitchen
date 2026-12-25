import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([".git", "node_modules", ".agents", "data", "reports", "assets"]);
const BLOCKED_FILENAMES = [/^\.env($|\.)/i, /\.pem$/i, /\.key$/i, /^id_rsa$/i, /^id_ed25519$/i, /^credentials\.json$/i];
const SECRET_PATTERNS = [
  { id: "private-key", severity: "CRITICAL", label: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { id: "openai-key", severity: "CRITICAL", label: "OpenAI API key", regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "anthropic-key", severity: "CRITICAL", label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "google-key", severity: "HIGH", label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{32,}\b/ },
  { id: "github-token", severity: "CRITICAL", label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: "aws-key", severity: "CRITICAL", label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "slack-token", severity: "HIGH", label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { id: "inline-secret", severity: "MEDIUM", label: "Hardcoded secret assignment", regex: /\b(?:api_?key|secret|password|auth_?token)\s*[:=]\s*["'][^"'\s]{10,}["']/i }
];

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function maskSecret(str) {
  const s = String(str || "");
  if (s.length <= 8) return "***";
  return s.slice(0, 4) + "…" + s.slice(-4);
}

function findGitleaksBin() {
  const exe = process.platform === "win32" ? "gitleaks.exe" : "gitleaks";
  const candidates = [
    process.env.GITLEAKS_BIN || "",
    path.join(os.homedir(), ".local", "share", "skillevaluator", "runtimes", "gitleaks", "8.30.0", exe),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "skillevaluator", "runtimes", "gitleaks", "8.30.0", exe) : ""
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export async function scanRepoSecurity(repoPath) {
  const root = path.resolve(repoPath || process.cwd());
  const findings = [];
  const files = walkFiles(root);
  let scannedCount = 0;

  for (const full of files) {
    const rel = path.relative(root, full).split(path.sep).join("/");
    const base = path.basename(full);
    if (BLOCKED_FILENAMES.some((re) => re.test(base))) {
      findings.push({ file: rel, line: 0, severity: "HIGH", rule: "sensitive-file", label: "Sensitive file present in repo tree", preview: base });
      continue;
    }
    const stat = fs.statSync(full);
    if (stat.size > 512000) continue;
    if (!/\.(?:js|mjs|cjs|ts|tsx|jsx|json|yml|yaml|md|html|css|sh|py|txt|env|toml|ini|cfg)$/i.test(base)) continue;
    const content = fs.readFileSync(full, "utf8");
    scannedCount += 1;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/process\.env/i.test(line) && !/["'](?:sk-|AIza|ghp_|AKIA|xox)/.test(line)) continue;
      for (const pat of SECRET_PATTERNS) {
        const m = line.match(pat.regex);
        if (m) {
          if (/sk-ant-api|example|placeholder|YOUR_API_KEY/i.test(m[0]) && !/FAKE_TEST_SECRET/.test(m[0])) continue;
          findings.push({ file: rel, line: i + 1, severity: pat.severity, rule: pat.id, label: pat.label, preview: maskSecret(m[0]) });
        }
      }
    }
  }

  let gitleaksUsed = false;
  const glBin = findGitleaksBin();
  if (glBin && fs.existsSync(path.join(root, ".git"))) {
    gitleaksUsed = true;
    try {
      await execFileAsync(glBin, ["detect", "--source", root, "--no-git", "--exit-code", "1"], { cwd: root });
    } catch (err) {
      if (err && Number(err.code) === 1) {
        findings.push({ file: "(gitleaks)", line: 0, severity: "HIGH", rule: "gitleaks-detect", label: "Gitleaks reported potential secret(s)", preview: "Run gitleaks detect for details" });
      }
    }
  }

  const blocking = findings.filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH");
  return {
    ok: blocking.length === 0,
    repoPath: root,
    scannedFiles: scannedCount,
    gitleaksUsed,
    blockingCount: blocking.length,
    totalFindings: findings.length,
    findings,
    scannedAt: Date.now()
  };
}

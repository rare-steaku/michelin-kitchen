import path from "node:path";
import { clampInt } from "../shared/protocol.mjs";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LABEL_RE = /^[A-Za-z0-9._-]{3,80}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const CHECK_RE = /^[A-Za-z0-9._ -]+$/;
const SYSTEMD_QUOTE_NEEDED_RE = /[\s"\\]/;

const DEFAULT_LABEL = "com.michelinkitchen.autopilot";
const DEFAULT_PORT = 4173;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function quoteSystemdValue(value) {
  const s = String(value);
  if (!SYSTEMD_QUOTE_NEEDED_RE.test(s)) return s;
  const escaped = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function formatSystemdEnv(key, value) {
  const pair = `${key}=${value}`;
  if (!SYSTEMD_QUOTE_NEEDED_RE.test(String(value))) return pair;
  const escaped = pair.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function sanitizeRepoSlug(raw) {
  const s = String(raw || "").trim();
  if (!REPO_SLUG_RE.test(s) || s.includes("..")) return "owner/repo";
  return s;
}

function sanitizeBranch(raw) {
  const s = String(raw || "").trim();
  if (!BRANCH_RE.test(s) || s.startsWith("/") || s.endsWith("/") || s.includes("..")) {
    return "main";
  }
  return s;
}

function sanitizeRequiredCheck(raw) {
  const s = String(raw || "").trim();
  if (!CHECK_RE.test(s)) return "verify";
  return s;
}

export function validateServiceConfig({
  repoPath,
  nodePath,
  port = DEFAULT_PORT,
  dataDir = "",
  label = DEFAULT_LABEL
} = {}) {
  const rawRepo = typeof repoPath === "string" ? repoPath : "";
  if (!rawRepo || !rawRepo.trim()) {
    return { ok: false, error: "repoPath is required and must be a non-empty string" };
  }
  const rawNode = nodePath === undefined || nodePath === "" ? process.execPath : typeof nodePath === "string" ? nodePath : String(nodePath);
  const rawData = dataDir === undefined || dataDir === null ? "" : typeof dataDir === "string" ? dataDir : String(dataDir);
  const rawLabel = typeof label === "string" ? label : "";

  if (
    CONTROL_CHAR_RE.test(rawRepo) ||
    CONTROL_CHAR_RE.test(rawNode) ||
    CONTROL_CHAR_RE.test(rawData) ||
    CONTROL_CHAR_RE.test(rawLabel)
  ) {
    return { ok: false, error: "Service config fields must not contain control characters or newlines" };
  }

  const normalizedRepo = rawRepo.trim();
  const normalizedNode = rawNode.trim();
  const normalizedData = rawData.trim();

  if (!normalizedNode) {
    return { ok: false, error: "nodePath must be a non-empty string" };
  }
  if (!LABEL_RE.test(rawLabel)) {
    return { ok: false, error: "label must be 3-80 characters matching [A-Za-z0-9._-]" };
  }

  return {
    ok: true,
    config: {
      repoPath: normalizedRepo,
      nodePath: normalizedNode,
      port: clampInt(port, 1024, 65535, DEFAULT_PORT),
      dataDir: normalizedData,
      label: rawLabel
    }
  };
}

export function generateLaunchdPlist(rawCfg) {
  const validated = validateServiceConfig(rawCfg);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const { repoPath, nodePath, port, dataDir, label } = validated.config;
  const serverScript = path.join(repoPath, "src", "main", "server.mjs");
  const outLog = `/tmp/${label}.out.log`;
  const errLog = `/tmp/${label}.err.log`;

  const envLines = [
    `    <key>PORT</key>`,
    `    <string>${escapeXml(port)}</string>`
  ];
  if (dataDir) {
    envLines.push(`    <key>KITCHEN_DATA_DIR</key>`);
    envLines.push(`    <string>${escapeXml(dataDir)}</string>`);
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(serverScript)}</string>`,
    `  </array>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXml(repoPath)}</string>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...envLines,
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXml(outLog)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXml(errLog)}</string>`,
    `</dict>`,
    `</plist>`,
    ``
  ].join("\n");
}

export function generateSystemdUnit(rawCfg) {
  const validated = validateServiceConfig(rawCfg);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const { repoPath, nodePath, port, dataDir, label } = validated.config;
  const serverScript = path.join(repoPath, "src", "main", "server.mjs");

  const lines = [
    `[Unit]`,
    `Description=Michelin Kitchen Autopilot (${label})`,
    `After=network-online.target`,
    `Wants=network-online.target`,
    ``,
    `[Service]`,
    `Type=simple`,
    `WorkingDirectory=${quoteSystemdValue(repoPath)}`,
    `ExecStart=${quoteSystemdValue(nodePath)} ${quoteSystemdValue(serverScript)}`,
    `Environment=PORT=${port}`
  ];
  if (dataDir) {
    lines.push(`Environment=${formatSystemdEnv("KITCHEN_DATA_DIR", dataDir)}`);
  }
  lines.push(
    `Restart=always`,
    `RestartSec=5`,
    ``,
    `[Install]`,
    `WantedBy=default.target`,
    ``
  );

  return lines.join("\n");
}

export function generateBranchProtectionGuide({
  repoSlug = "owner/repo",
  baseBranch = "main",
  requiredCheck = "verify"
} = {}) {
  const safeRepo = sanitizeRepoSlug(repoSlug);
  const safeBranch = sanitizeBranch(baseBranch);
  const safeCheck = sanitizeRequiredCheck(requiredCheck);

  const command = [
    `gh api -X PUT repos/${safeRepo}/branches/${safeBranch}/protection`,
    `-H "Accept: application/vnd.github+json"`,
    `-F "required_status_checks[strict]=true"`,
    `-f "required_status_checks[contexts][]=${safeCheck}"`,
    `-F enforce_admins=true`,
    `-F "required_pull_request_reviews[dismiss_stale_reviews]=true"`,
    `-F "required_pull_request_reviews[required_approving_review_count]=1"`,
    `-F restrictions=null`,
    `-F allow_force_pushes=false`,
    `-F allow_deletions=false`
  ].join(" ");

  const checklist = [
    `Verify GitHub CLI authentication with write/admin scope for ${safeRepo}.`,
    `Confirm CI workflow reports a status check named "${safeCheck}" on pull requests to ${safeBranch}.`,
    `Run the generated gh api command to enable strict status checks and required PR reviews.`,
    `Verify allow_force_pushes=false and allow_deletions=false in repository branch protection settings.`,
    `Keep autopilot work on feature branches and merge into ${safeBranch} only through passing pull requests.`
  ];

  return {
    ok: true,
    repoSlug: safeRepo,
    branch: safeBranch,
    requiredCheck: safeCheck,
    command,
    checklist
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSafeSkillId, LLM_PROVIDERS } from "../shared/protocol.mjs";

const ALLOWED_API_KEY_ENV_RE = /^[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|KEY)$/;

export function resolveKitchenDataDir() {
  return process.env.KITCHEN_DATA_DIR
    ? path.resolve(process.env.KITCHEN_DATA_DIR)
    : path.join(process.cwd(), "data");
}

export function resolveSkillsDir() {
  return path.join(process.cwd(), ".agents", "skills");
}

export function resolveSkillMdPath(skillDir) {
  const direct = path.join(skillDir, "SKILL.md");
  if (fs.existsSync(direct)) return direct;
  const nested = path.join(skillDir, "skills", path.basename(skillDir), "SKILL.md");
  if (fs.existsSync(nested)) return nested;
  return null;
}

export function resolveSkillDirectory(skillId) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) return null;
  const root = path.resolve(resolveSkillsDir());
  const direct = path.resolve(root, raw);
  if (!direct.startsWith(root + path.sep) || !fs.existsSync(direct)) return null;
  const mdPath = resolveSkillMdPath(direct);
  return mdPath ? path.dirname(mdPath) : null;
}

export function safeReadJson(filePath, fallback) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (_err) {
    return fallback;
  }
  return fallback;
}

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, content, "utf8");
  fs.renameSync(tmpFile, filePath);
}

export function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2));
}

export function timingSafeStringEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function walkDirectory(dir, skipDirs = new Set(), out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDirectory(full, skipDirs, out);
    else out.push(full);
  }
  return out;
}

export function resolveProviderApiKey(provider, apiKeyEnv = "") {
  const requestedEnv = String(apiKeyEnv || "").trim();
  if (requestedEnv && ALLOWED_API_KEY_ENV_RE.test(requestedEnv) && process.env[requestedEnv]) {
    return process.env[requestedEnv];
  }
  const preset = LLM_PROVIDERS.find((p) => p.id === provider);
  if (preset && preset.envKey && process.env[preset.envKey]) {
    return process.env[preset.envKey];
  }
  return "";
}

export function isExecutableFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (_err) {
    return false;
  }
}

export function findExecutableBinary({ names, envKey = "", extraPaths = [], extraDirs = [], requireExecutable = true } = {}) {
  if (envKey && process.env[envKey] !== undefined) {
    const configured = String(process.env[envKey] || "").trim();
    return configured && fs.existsSync(configured) ? configured : null;
  }
  const list = Array.isArray(names) ? names : [names].filter(Boolean);
  const check = (candidate) => {
    try {
      if (!candidate || !fs.existsSync(candidate)) return false;
      return requireExecutable ? isExecutableFile(candidate) : fs.statSync(candidate).isFile();
    } catch (_err) {
      return false;
    }
  };
  for (const candidate of extraPaths) {
    if (check(candidate)) return candidate;
  }
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const defaultDirs = process.platform === "win32"
    ? [
      path.join(process.env.LOCALAPPDATA || "", "Programs"),
      path.join(process.env.APPDATA || "", "npm")
    ]
    : [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      path.join(os.homedir(), ".local", "bin"),
      path.join(os.homedir(), ".npm-global", "bin"),
      path.join(os.homedir(), ".gemini", "antigravity", "bin")
    ];
  const dirs = Array.from(new Set([...extraDirs, ...pathDirs, ...defaultDirs].filter(Boolean)));
  for (const dir of dirs) {
    for (const name of list) {
      const candidate = path.join(dir, name);
      if (check(candidate)) return candidate;
    }
  }
  return null;
}

export async function isOllamaOnline(timeoutMs = 700) {
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch (_err) {
    return false;
  }
}

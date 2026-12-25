import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HISTORY_FILE = path.join(process.env.KITCHEN_DATA_DIR ? path.resolve(process.env.KITCHEN_DATA_DIR) : path.join(process.cwd(), "data"), "eval-history.json");
const DEFAULT_BIN = path.join(os.homedir(), ".local", "share", "skillevaluator", "bin", process.platform === "win32" ? "skillevaluator.exe" : "skillevaluator");
const LEGACY_MAC_BIN = "/Users/ryanhoang/.gemini/antigravity/brain/94727e4f-f02a-4133-b914-338946960ac6/scratch/skilleval-venv/bin/skillevaluator";
const SKILLS_DIR = path.join(process.cwd(), ".agents", "skills");

function getEvaluatorBin() {
  const configured = process.env.SKILLEVALUATOR_BIN;
  if (configured && fs.existsSync(configured)) return configured;
  if (fs.existsSync(DEFAULT_BIN)) return DEFAULT_BIN;
  if (process.platform === "darwin" && fs.existsSync(LEGACY_MAC_BIN)) return LEGACY_MAC_BIN;
  return null;
}

function isSafeSkillId(raw) {
  const s = String(raw || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) && !s.includes("..");
}

function resolveSkillDir(skillId) {
  const raw = String(skillId || "").trim();
  if (!isSafeSkillId(raw)) return null;
  const direct = path.resolve(SKILLS_DIR, raw);
  if (!direct.startsWith(path.resolve(SKILLS_DIR) + path.sep) || !fs.existsSync(direct)) return null;
  if (fs.existsSync(path.join(direct, "SKILL.md"))) return direct;
  const nested = path.join(direct, "skills", raw);
  if (fs.existsSync(path.join(nested, "SKILL.md"))) return nested;
  return null;
}

function readHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) return JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
  } catch (_err) {
    return [];
  }
  return [];
}

function saveHistory(items) {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  const tmpFile = `${HISTORY_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(items.slice(0, 40), null, 2), "utf8");
  fs.renameSync(tmpFile, HISTORY_FILE);
}

function parseQualityOutput(text) {
  const overall = text.match(/Overall:\s*([0-9.]+)\/100\s*\(Grade:\s*([A-F])\)/);
  const typeMatch = text.match(/Skill Type:\s*([A-Za-z0-9_-]+)/);
  const passed = /\[PASS\]\s+Passed required checks|\[PASS\]\s+Validation passed/i.test(text);
  const issueLines = [];
  for (const line of text.split("\n")) {
    const im = line.match(/^\s*\d+\.\s+\[([A-Z0-9_-]+)\]\s+(.+)$/);
    if (im) issueLines.push({ code: im[1], message: im[2].trim() });
  }
  return {
    score: overall ? Number(overall[1]) : null,
    grade: overall ? overall[2] : (passed ? "PASS" : "CHECK"),
    skillType: typeMatch ? typeMatch[1] : "unknown",
    passed,
    issues: issueLines.slice(0, 20)
  };
}

function parseHarnessOutput(text) {
  const matches = text.match(/([0-9]+) of ([0-9]+) load/);
  return {
    passed: true,
    loaded: matches ? `${matches[1]}/${matches[2]}` : "checked",
    raw: text.slice(0, 800)
  };
}

export function getEvaluatorStatus() {
  const bin = getEvaluatorBin();
  return {
    available: Boolean(bin),
    bin: bin || "",
    history: readHistory()
  };
}

export async function runSkillEvaluator(skillId, mode = "quality-check") {
  const bin = getEvaluatorBin();
  if (!bin) {
    return { ok: false, error: "skillevaluator binary not found. Set SKILLEVALUATOR_BIN env var." };
  }
  const skillDir = resolveSkillDir(skillId);
  if (!skillDir) {
    return { ok: false, error: `Skill not found or missing SKILL.md: ${String(skillId)}` };
  }
  const safeMode = mode === "harness-check" ? "harness-check" : "quality-check";

  let output = "";
  let exitOk = true;
  try {
    const res = await execFileAsync(bin, [safeMode, skillDir], { timeout: 45000 });
    output = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  } catch (err) {
    exitOk = false;
    output = `${err.stdout || ""}\n${err.stderr || err.message || ""}`.trim();
  }

  const parsed = safeMode === "harness-check" ? parseHarnessOutput(output) : parseQualityOutput(output);
  const record = {
    id: `eval-${Date.now().toString(36)}`,
    skillId: path.basename(String(skillId)),
    mode: safeMode,
    ok: exitOk && parsed.passed !== false,
    score: parsed.score ?? null,
    grade: parsed.grade || (parsed.loaded ? `LOAD ${parsed.loaded}` : "DONE"),
    skillType: parsed.skillType || "",
    issues: parsed.issues || [],
    summary: output.replace(/\x1b\[[0-9;]*m/g, "").slice(-1600),
    ranAt: Date.now()
  };

  const history = readHistory();
  history.unshift(record);
  saveHistory(history);
  return { ok: true, result: record, history: history.slice(0, 40) };
}

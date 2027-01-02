import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { findExecutableBinary } from "./runtime-utils.mjs";

const execFileAsync = promisify(execFile);

export function findCliBinary(names) {
  return findExecutableBinary({ names, requireExecutable: true });
}

export function detectLocalAgentClis() {
  const claudeBin = findCliBinary(process.platform === "win32" ? ["claude.cmd", "claude.exe", "claude"] : ["claude"]);
  const codexBin = findCliBinary(process.platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"]);
  const geminiBin = findCliBinary(process.platform === "win32" ? ["gemini.cmd", "gemini.exe", "gemini"] : ["gemini"]);
  const agyBin = findCliBinary(process.platform === "win32" ? ["agy.cmd", "agy.exe", "agy"] : ["agy"]);
  return {
    claude: { installed: Boolean(claudeBin), bin: claudeBin || "" },
    codex: { installed: Boolean(codexBin), bin: codexBin || "" },
    gemini: { installed: Boolean(geminiBin), bin: geminiBin || "" },
    agy: { installed: Boolean(agyBin), bin: agyBin || "" }
  };
}

export function resolveAutoConnection({ antigravityStatus, ollamaOnline = false, localClis = null } = {}) {
  const clis = localClis || detectLocalAgentClis();
  const candidates = [];

  if (antigravityStatus && antigravityStatus.connected) {
    candidates.push({ provider: "antigravity", model: "Gemini Helium (XHigh)", label: "Google Antigravity", reason: "Live Antigravity session connected" });
  }
  if (clis.claude && clis.claude.installed) {
    candidates.push({ provider: "claude-cli", model: "claude-cli", label: "Claude Code CLI", reason: `Detected local CLI (${path.basename(clis.claude.bin)})` });
  }
  if (process.env.ANTHROPIC_API_KEY) {
    candidates.push({ provider: "anthropic", model: "claude-sonnet-4-20250514", label: "Anthropic API", reason: "ANTHROPIC_API_KEY set in terminal" });
  }
  if (process.env.GEMINI_API_KEY) {
    candidates.push({ provider: "gemini", model: "gemini-2.5-pro", label: "Google Gemini API", reason: "GEMINI_API_KEY set in terminal" });
  }
  if (process.env.OPENAI_API_KEY) {
    candidates.push({ provider: "openai", model: "gpt-4.1", label: "OpenAI API", reason: "OPENAI_API_KEY set in terminal" });
  }
  if (ollamaOnline) {
    candidates.push({ provider: "ollama", model: "llama3.3", label: "Ollama (Local)", reason: "Local Ollama server reachable on 127.0.0.1:11434" });
  }
  candidates.push({ provider: "demo", model: "simulation-v1", label: "Practice Mode", reason: "Built-in simulator fallback" });

  const best = candidates[0];
  return {
    resolvedProvider: best.provider,
    resolvedModel: best.model,
    resolvedLabel: best.label,
    reason: best.reason,
    clis,
    candidates
  };
}

export async function runClaudeCliTicket({ repoPath, prompt, timeoutMs = 120000 }) {
  const clis = detectLocalAgentClis();
  if (!clis.claude.installed) {
    return { ok: false, error: "Claude Code CLI binary not found in PATH." };
  }
  const cwd = repoPath && fs.existsSync(repoPath) ? repoPath : process.cwd();
  try {
    const { stdout, stderr } = await execFileAsync(
      clis.claude.bin,
      ["-p", String(prompt || "").slice(0, 14000), "--output-format", "text"],
      { cwd, timeout: timeoutMs, env: process.env, maxBuffer: 2 * 1024 * 1024 }
    );
    const out = String(stdout || stderr || "").trim();
    return { ok: true, provider: "claude-cli", model: "claude-cli", output: out.slice(0, 4000) };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message || "Claude CLI execution failed").slice(0, 280) };
  }
}

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const FRAMEWORK_TEMPLATES = [
  {
    id: "lauren-tan",
    name: "Lauren Tan — Verification Pyramid",
    author: "Lauren Tan",
    summary: "Strong codebase boundaries, executable lint rules, strict types, automated proofs, short AGENTS.md, and human review of proof (not raw guesswork).",
    rules: [
      "Fix root causes rather than adding zero-delay timers or workaround comments.",
      "Keep one folder per feature with strict import bans enforced by scripts/verify-boundaries.mjs.",
      "Prefer types, lint rules, and tests over prose rules.",
      "Maintain feature-map.json so agents verify every reachable feature."
    ]
  },
  {
    id: "tdd-first",
    name: "Strict TDD — Red, Green, Review",
    author: "Matt Pocock / Classic TDD",
    summary: "Write one failing test at a public seam first, implement the minimal fix to pass, and refactor only during review.",
    rules: [
      "Test behavior through public interfaces, never private internals.",
      "One vertical slice per ticket: failing test -> minimal code -> verify.",
      "Keep expected test values independent of the implementation."
    ]
  },
  {
    id: "research-first",
    name: "Research-First — Spec Before Code",
    author: "Structured Spec Workflow",
    summary: "Translate messy ideas with /reframe and /sharpen, map constraints and risks first, then approve the spec before any code edits.",
    rules: [
      "Start every non-trivial ticket with Reframe and Sharpen.",
      "Document architecture trade-offs briefly in DECISIONS.md.",
      "Pause at Human Review before merging high-impact changes."
    ]
  }
];

function findSkillDirs(rootDir, maxDepth = 4, depth = 0, out = []) {
  if (depth > maxDepth || !fs.existsSync(rootDir)) return out;
  const skillMd = path.join(rootDir, "SKILL.md");
  if (fs.existsSync(skillMd)) {
    out.push(rootDir);
    return out;
  }
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules") continue;
    findSkillDirs(path.join(rootDir, entry.name), maxDepth, depth + 1, out);
  }
  return out;
}

function sanitizeSkillId(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function copySkillDir(srcDir, destRoot, overwrite, imported, skipped) {
  const id = sanitizeSkillId(path.basename(srcDir));
  if (!id) return;
  const target = path.resolve(destRoot, id);
  if (!target.startsWith(path.resolve(destRoot) + path.sep)) return;
  if (fs.existsSync(target) && !overwrite) {
    skipped.push(id);
    return;
  }
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(srcDir, target, { recursive: true, force: true });
  imported.push(id);
}

export async function importSkillLibrary({ source, overwrite = false }) {
  const raw = String(source || "").trim();
  if (!raw) return { ok: false, error: "Enter a local folder path or a https://github.com/owner/repo URL." };

  const skillsDest = path.resolve(process.cwd(), ".agents", "skills");
  fs.mkdirSync(skillsDest, { recursive: true });

  let tempDir = null;
  let searchRoot = "";

  try {
    const isGitHubUrl = /^https:[/][/]github\.com[/][A-Za-z0-9._-]+[/][A-Za-z0-9._-]+(?:\.git)?[/]?$/i.test(raw);
    if (isGitHubUrl) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-skills-"));
      await execFileAsync("git", ["clone", "--depth", "1", "--", raw, tempDir], { timeout: 45000 });
      searchRoot = tempDir;
    } else if (/^https?:/i.test(raw)) {
      return { ok: false, error: "Only https://github.com/<owner>/<repo> URLs or local folders are allowed." };
    } else {
      const resolved = path.resolve(raw);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return { ok: false, error: `Local skill folder not found: ${resolved}` };
      }
      searchRoot = resolved;
    }

    const found = findSkillDirs(searchRoot);
    if (found.length === 0) {
      return { ok: false, error: "No SKILL.md folders found at that source." };
    }

    const imported = [];
    const skipped = [];
    for (const dir of found) {
      copySkillDir(dir, skillsDest, Boolean(overwrite), imported, skipped);
    }

    return { ok: true, source: raw, foundCount: found.length, imported, skipped };
  } catch (err) {
    return { ok: false, error: err.message || "Failed to import skill library." };
  } finally {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

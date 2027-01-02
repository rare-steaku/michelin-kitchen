import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const ALLOWED_MD = new Set(["AGENTS.md", "README.md", "TASKS.md", "DECISIONS.md", "HANDOFF.md", "PRODUCTION_RULES.md", "DESIGN.md", "mobile-app/README.md"]);
const errors = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (full === path.join(ROOT, "desktop", "dist")) continue;
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function stripStrings(code) {
  return code
    .replace(/`(?:\\[\s\S]|[^`])*`/g, "``")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

function checkNoComments(file, code) {
  const cleaned = stripStrings(code);
  if (/(^|[^:])\/\/|\/\*|\*\//.test(cleaned)) {
    errors.push(`Comment disallowed in ${rel(file)}`);
  }
}

function checkNoQuickFixTimers(file, code) {
  const cleaned = stripStrings(code);
  if (/setTimeout\s*\([^)]*,\s*0\s*\)/.test(cleaned)) {
    errors.push(`Quick-fix timer disallowed in ${rel(file)}`);
  }
}

function checkImports(file, code) {
  const r = rel(file);
  const re = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match;
  while ((match = re.exec(code)) !== null) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    const target = rel(path.resolve(path.dirname(file), spec));

    if (r.startsWith("src/main/") && (target.startsWith("src/renderer/") || target.startsWith("src/features/"))) {
      errors.push(`Forbidden boundary import: ${r} -> ${target}`);
    }
    if (r.startsWith("src/renderer/") && target.startsWith("src/main/")) {
      errors.push(`Forbidden boundary import: ${r} -> ${target}`);
    }
    if (r.startsWith("src/shared/") && !target.startsWith("src/shared/")) {
      errors.push(`Shared layer must stay pure: ${r} -> ${target}`);
    }
    const srcFeat = r.match(/^src\/features\/([^/]+)\//);
    const dstFeat = target.match(/^src\/features\/([^/]+)\//);
    if (srcFeat && dstFeat && srcFeat[1] !== dstFeat[1]) {
      errors.push(`Cross-feature import disallowed: ${r} -> ${target}`);
    }
  }
}

const allFiles = walk(ROOT);

for (const file of allFiles) {
  const r = rel(file);
  if (r.endsWith(".md")) {
    const isSkill = /^\.agents\/skills\/[^/]+\/.+\.md$/.test(r);
    if (!ALLOWED_MD.has(r) && !isSkill) {
      errors.push(`Unsolicited markdown file disallowed: ${r}`);
    }
  }
  if ((r.startsWith("src/") || r.startsWith("scripts/")) && /\.(mjs|js|ts|tsx)$/.test(r)) {
    const code = fs.readFileSync(file, "utf8");
    checkNoComments(file, code);
    checkNoQuickFixTimers(file, code);
    if (r.startsWith("src/")) checkImports(file, code);
  }
}

const htmlPath = path.join(ROOT, "index.html");
if (fs.existsSync(htmlPath)) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!scriptMatch) {
    errors.push("index.html missing inline script");
  } else {
    checkNoComments(htmlPath, scriptMatch[1]);
    checkNoQuickFixTimers(htmlPath, scriptMatch[1]);
  }
  if (/src=["']https?:\/\/|href=["']https?:\/\/|url\(["']?https?:\/\//i.test(html)) {
    errors.push("External URL disallowed in self-contained index.html");
  }
}

if (errors.length > 0) {
  console.error("Boundary check failed:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Boundary checks passed (${allFiles.length} files inspected).`);

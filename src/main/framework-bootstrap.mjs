import fs from "node:fs";
import path from "node:path";

function writeIfMissing(filePath, content, created, skipped) {
  if (fs.existsSync(filePath)) {
    skipped.push(filePath);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  created.push(filePath);
}

export function bootstrapFrameworkIntoRepo(repoPath, projectName = "Project") {
  const root = path.resolve(repoPath || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, error: `Directory not found: ${root}` };
  }

  const created = [];
  const skipped = [];

  writeIfMissing(
    path.join(root, "AGENTS.md"),
    `# AGENTS.md\n\nWorkflow rules for **${projectName}**:\n\n1. Fix root causes; never add zero-delay timer hacks or workaround comments.\n2. Keep one folder per feature and enforce strict import boundaries via \`scripts/verify-boundaries.mjs\`.\n3. Prefer stronger types, lint rules, and executable checks over prose notes.\n4. Do not create unsolicited markdown files.\n5. Update \`feature-map.json\` when adding or changing user-reachable features.\n6. Run verification checks before requesting human review.\n`,
    created,
    skipped
  );

  writeIfMissing(
    path.join(root, "feature-map.json"),
    JSON.stringify({
      project: projectName,
      features: [
        {
          id: "core-workflow",
          description: "Primary feature entry point",
          reach: "Run project start command or tests",
          proves: ["npm test", "node scripts/verify-boundaries.mjs"]
        }
      ]
    }, null, 2),
    created,
    skipped
  );

  writeIfMissing(
    path.join(root, "scripts", "verify-boundaries.mjs"),
    `import fs from "node:fs";\nimport path from "node:path";\n\nconst ROOT = process.cwd();\nconst errors = [];\n\nfunction walk(dir) {\n  if (!fs.existsSync(dir)) return [];\n  const out = [];\n  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {\n    if (e.name === ".git" || e.name === "node_modules") continue;\n    const full = path.join(dir, e.name);\n    if (e.isDirectory()) out.push(...walk(full));\n    else out.push(full);\n  }\n  return out;\n}\n\nfor (const file of walk(path.join(ROOT, "src"))) {\n  if (!/\\.(js|mjs|ts|tsx)$/.test(file)) continue;\n  const code = fs.readFileSync(file, "utf8");\n  const rel = path.relative(ROOT, file);\n  if (/setTimeout\\s*\\([^)]*,\\s*0\\s*\\)/.test(code)) errors.push(\`Quick-fix timer disallowed in \${rel}\`);\n  if (/\\beval\\s*\\(|\\bnew\\s+Function\\b/.test(code)) errors.push(\`Dynamic eval disallowed in \${rel}\`);\n  if (/\\.(ts|tsx)$/.test(file) && /:\\s*any\\b|\\bas\\s+any\\b/.test(code)) errors.push(\`Untyped any disallowed in \${rel}\`);\n}\n\nif (errors.length > 0) {\n  console.error("Boundary lint failed:");\n  for (const e of errors) console.error("  - " + e);\n  process.exit(1);\n}\nconsole.log("Boundary lint checks passed.");\n`,
    created,
    skipped
  );

  writeIfMissing(
    path.join(root, ".agents", "skills", "repo-verify", "SKILL.md"),
    `---\nname: repo-verify\ndescription: Use when verifying changes in ${projectName} before shipping or requesting human review.\n---\n\n# Repo Verify\n\n## Purpose\nRun deterministic lint, boundary, and test proofs before shipping.\n\n## Instructions\n1. Run \`node scripts/verify-boundaries.mjs\` to enforce import and root-cause lint rules.\n2. Run the repository test suite and confirm zero regressions.\n3. Verify changes against \`feature-map.json\` and summarize exact passing/failing proof.\n`,
    created,
    skipped
  );

  writeIfMissing(
    path.join(root, ".github", "workflows", "verify.yml"),
    `name: verify\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n      - run: npm test\n`,
    created,
    skipped
  );

  return {
    ok: true,
    repoPath: root,
    created: created.map((p) => path.relative(root, p).split(path.sep).join("/")),
    skipped: skipped.map((p) => path.relative(root, p).split(path.sep).join("/"))
  };
}

export function inspectPyramidStatus(repoPath, humanReviewPolicy = "flagged") {
  const root = path.resolve(repoPath || process.cwd());
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  let pkgScripts = {};
  if (exists("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
      pkgScripts = pkg.scripts || {};
    } catch (_err) {
      pkgScripts = {};
    }
  }

  const hasFeatureMap = exists("feature-map.json") || exists("src/features/kitchen-pipeline/feature-map.json");
  const hasBoundaryLint = exists("scripts/verify-boundaries.mjs") || Boolean(pkgScripts["lint:boundaries"] || pkgScripts.lint);
  const hasTypeConfig = exists("tsconfig.json") || Boolean(pkgScripts.typecheck);
  const hasTests = Boolean(pkgScripts.test || pkgScripts["test:runtime"] || pkgScripts["test:statechart"]);
  const hasCi = exists(".github/workflows/verify.yml");
  const hasAgentsMd = exists("AGENTS.md");
  const hasSkillsDir = exists(".agents/skills");

  const layers = [
    {
      id: "codebase",
      name: "1. Codebase & Architecture",
      role: "Widest base · lowest cost",
      ok: hasFeatureMap && exists("src"),
      detail: hasFeatureMap ? "feature-map.json + modular src/" : "Add feature-map.json to map features"
    },
    {
      id: "static",
      name: "2. Static Analysis (Lint & Types)",
      role: "Deterministic checks",
      ok: hasBoundaryLint || hasTypeConfig,
      detail: [
        hasBoundaryLint ? "Boundary lint present" : "Missing lint rule script",
        hasTypeConfig ? "Type config present" : "No tsconfig (JS repo)"
      ].join(" · ")
    },
    {
      id: "verification",
      name: "3. Verification (Tests & CI)",
      role: "Agent proves its own work",
      ok: hasTests && hasCi,
      detail: [
        hasTests ? "Test script wired" : "Missing test script",
        hasCi ? "CI workflow present" : "Missing .github/workflows/verify.yml"
      ].join(" · ")
    },
    {
      id: "prose",
      name: "4. Prose & Skills",
      role: "Short guidance only",
      ok: hasAgentsMd && hasSkillsDir,
      detail: [
        hasAgentsMd ? "AGENTS.md present" : "Missing AGENTS.md",
        hasSkillsDir ? ".agents/skills present" : "Missing repo skills"
      ].join(" · ")
    },
    {
      id: "human",
      name: "5. Human Review",
      role: "Narrowest tip · highest cost",
      ok: humanReviewPolicy !== "never",
      detail: `Policy: ${humanReviewPolicy}`
    }
  ];

  const readyCount = layers.filter((l) => l.ok).length;
  return { ok: true, repoPath: root, readyCount, totalLayers: layers.length, layers };
}

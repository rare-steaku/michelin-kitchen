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
    `# AGENTS.md\n\nRules for **${projectName}**:\n\n1. Fix root causes rather than adding timing hacks.\n2. Keep modules focused and respect folder boundaries.\n3. Verify changes with automated tests before requesting review.\n4. Never commit API keys, tokens, or secrets.\n5. See \`feature-map.json\` for features and verification proofs.\n`,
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
          proves: ["npm test"]
        }
      ]
    }, null, 2),
    created,
    skipped
  );

  writeIfMissing(
    path.join(root, ".agents", "skills", "repo-verify", "SKILL.md"),
    `---\nname: repo-verify\ndescription: Use when verifying changes in ${projectName} before shipping or pushing to git.\n---\n\n# Repo Verify\n\n## Purpose\nRun automated checks and confirm no secrets or regressions are introduced.\n\n## Instructions\n1. Run the repository test suite.\n2. Check git diff and scan for hardcoded credentials.\n3. Summarize passing and failing checks clearly.\n`,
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

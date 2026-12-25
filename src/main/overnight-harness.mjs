import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getGitHubEnv, getGitStatus } from "./git-adapter.mjs";

const execFileAsync = promisify(execFile);

const RECOMMENDED_DENY_RULES = Object.freeze([
  "git push --force",
  "git push -f",
  "git reset --hard",
  "rm -rf /",
  "rm -rf ~",
  "touching .env or credential files outside the project folder"
]);

async function detectAgyCli() {
  const bin = process.platform === "win32" ? "agy.exe" : "agy";
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 4000 });
    return { installed: true, version: String(stdout || "").trim() || "installed" };
  } catch (_err) {
    return { installed: false, version: "" };
  }
}

export async function getOvernightConfig(project) {
  const repoPath = project?.repoPath || process.cwd();
  const [agyCli, gitEnv, gitStatus] = await Promise.all([
    detectAgyCli(),
    getGitHubEnv(),
    getGitStatus(repoPath, project?.config?.git?.remote || "origin")
  ]);

  const harnessFiles = ["tasks.json", "TASKS.md", "DECISIONS.md", "HANDOFF.md"].map((name) => ({
    name,
    exists: fs.existsSync(path.join(repoPath, name))
  }));

  return {
    ok: true,
    repoPath,
    projectName: project?.config?.projectName || "Project",
    agyCli,
    gitEnv,
    gitStatus,
    harnessFiles,
    harnessReady: harnessFiles.every((f) => f.exists),
    queuedTickets: (project?.tickets || []).filter((t) => t.status === "QUEUED" || t.status === "CHANGES_REQUESTED").length,
    permissions: {
      remotePreset: "Always Proceed (Turbo)",
      remoteNote: "Default for Antigravity Remote Agents (Cloud VM). Runs inside an isolated Google-managed VM so it keeps working after you close your laptop. Note: Remote Agents do not support the local Auto preset yet.",
      localPreset: "Auto + Explicit Deny Rules",
      localNote: "Auto-approves workspace edits and sandboxed commands while blocking destructive commands via Deny rules (Deny > Ask > Allow).",
      denyRules: RECOMMENDED_DENY_RULES
    },
    executionModes: [
      {
        id: "orchestrator",
        label: "Orchestrator (Neon High + Hydrogen/Helium)",
        bestFor: "Long sequential multi-file builds — Neon plans and reviews while Hydrogen/Helium handles heavy edits and test runs without burning quota."
      },
      {
        id: "swarm",
        label: "/swarm (Parallel tracks + verifier)",
        bestFor: "Independent overnight tracks (backend, frontend, tests) running in parallel with a dedicated verifier."
      }
    ],
    remoteSteps: [
      "1. Push your project + Overnight Harness files (tasks.json, TASKS.md, DECISIONS.md, HANDOFF.md) to GitHub.",
      "2. Open Antigravity App -> Remote Agents (Cloud VM) and attach your GitHub repository.",
      "3. Confirm Settings > Permissions > Remote is set to Always Proceed (Turbo) (default for Remote Agents).",
      "4. Pick Orchestrator (Neon High + Hydrogen/Helium) or start with /swarm for parallel tracks.",
      "5. Paste the generated Master Overnight Prompt below and close your laptop.",
      "6. Install Antigravity Mobile (iOS/Android) to get push notifications, inspect diffs, and approve/steer from your phone."
    ],
    cliCommand: agyCli.installed
      ? "agy --remote-agent --dangerously-skip-permissions"
      : "Use Antigravity App -> Remote Agents (Cloud VM), or install agy CLI and run: agy --remote-agent"
  };
}

export function scaffoldOvernightHarness(project, options = {}) {
  const root = path.resolve(project?.repoPath || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, error: `Project folder not found: ${root}` };
  }
  const dashboardRoot = path.resolve(process.cwd());
  if (root === dashboardRoot && !options.allowSelf) {
    return {
      ok: false,
      error: "Select one of your project kitchens (not the Kitchen Dashboard source folder itself) before writing TASKS.md / DECISIONS.md / HANDOFF.md."
    };
  }

  const projectName = project?.config?.projectName || path.basename(root);
  const projectIdea = project?.config?.projectIdea || "Build verified features with automated tests.";
  const tests = (project?.config?.tests || []).filter((t) => t.enabled !== false);
  const strictChecks = tests.map((t) => ({
    id: t.id,
    label: t.label,
    command: t.command,
    strict: t.strict !== false,
    filePath: t.filePath || "",
    criteria: Array.isArray(t.criteria) ? t.criteria : []
  }));

  const sourceTickets = (project?.tickets || []).filter((t) => t.status !== "SHIPPED");
  const atomicTasks = sourceTickets.length > 0
    ? sourceTickets.map((t, idx) => ({
      id: t.id || `TKT-${String(idx + 1).padStart(3, "0")}`,
      title: t.title,
      description: t.description || t.title,
      priority: t.priority || "NORMAL",
      status: t.status === "SHIPPED" ? "DONE" : "TODO",
      retries: 0,
      maxRetries: 3,
      acceptanceCriteria: [
        ...(t.comments || []).map((c) => c.text),
        ...strictChecks.flatMap((s) => s.criteria)
      ].filter(Boolean).slice(0, 8),
      verificationCommands: strictChecks.map((s) => s.command)
    }))
    : [
      {
        id: "TKT-001",
        title: `Scaffold core architecture for ${projectName}`,
        description: projectIdea,
        priority: "HIGH",
        status: "TODO",
        retries: 0,
        maxRetries: 3,
        acceptanceCriteria: ["Core files created cleanly inside src/", "Automated tests pass with zero errors"],
        verificationCommands: strictChecks.length > 0 ? strictChecks.map((s) => s.command) : ["npm test"]
      }
    ];

  const created = [];
  const updated = [];
  const writeTracked = (relName, content, alwaysOverwrite) => {
    const full = path.join(root, relName);
    const existed = fs.existsSync(full);
    if (existed && !alwaysOverwrite) return;
    fs.writeFileSync(full, content, "utf8");
    if (existed) updated.push(relName);
    else created.push(relName);
  };

  writeTracked("tasks.json", JSON.stringify({
    project: projectName,
    updatedAt: new Date().toISOString(),
    retryCap: 3,
    verificationLoop: strictChecks.length > 0 ? strictChecks.map((s) => s.command) : ["npm test"],
    tasks: atomicTasks
  }, null, 2) + "\n", true);

  const mdLines = [
    `# TASKS — ${projectName}`,
    ``,
    `> Atomic task queue for overnight autonomous execution. Complete one task at a time, run the Hard Verification Loop, commit to a feature branch, and update \`DECISIONS.md\` + \`HANDOFF.md\`.`,
    ``,
    `## Verification Commands`,
    ...(strictChecks.length > 0 ? strictChecks.map((s) => `- ${s.strict ? "**[STRICT]**" : "[advisory]"} ${s.label}: \`${s.command}\``) : ["- **[STRICT]** `npm test`"]),
    ``,
    `## Queue`,
    ...atomicTasks.flatMap((t) => [
      `- [ ] **${t.id}: ${t.title}** (${t.priority})`,
      `  - Details: ${t.description}`,
      ...(t.acceptanceCriteria.length > 0 ? t.acceptanceCriteria.map((c) => `  - Acceptance: ${c}`) : []),
      `  - Circuit Breaker: max ${t.maxRetries} retries`
    ]),
    ``
  ];
  writeTracked("TASKS.md", mdLines.join("\n"), true);

  writeTracked("DECISIONS.md", [
    `# Architectural Decisions — ${projectName}`,
    ``,
    `Log major design choices, trade-offs, and rejected alternatives here after each completed task.`,
    ``,
    `## ${new Date().toISOString().slice(0, 10)} — Overnight Harness Initialized`,
    `- **Guardrails:** Atomic task queue (\`tasks.json\`, \`TASKS.md\`), strict verification checks, 3-retry circuit breaker, and feature-branch commits.`,
    ``
  ].join("\n"), false);

  writeTracked("HANDOFF.md", [
    `# Morning Handoff — ${projectName}`,
    ``,
    `## Completed`,
    `- (Agent updates this list after every passing commit)`,
    ``,
    `## Blocked (3-Retry Circuit Breaker)`,
    `- None`,
    ``,
    `## Verification Proof`,
    `- Pending first overnight run`,
    ``,
    `## Next Step`,
    `- Start with ${atomicTasks[0].id}: ${atomicTasks[0].title}`,
    ``
  ].join("\n"), false);

  return { ok: true, repoPath: root, created, updated, taskCount: atomicTasks.length };
}

export function buildOvernightPrompt({ project, mode = "orchestrator", environment = "remote", maxRetries = 3, branchName = "" }) {
  const projectName = project?.config?.projectName || "Project";
  const idea = project?.config?.projectIdea || "Build verified features cleanly.";
  const tests = (project?.config?.tests || []).filter((t) => t.enabled !== false);
  const safeRetries = Math.max(1, Math.min(5, Number(maxRetries) || 3));
  const branch = String(branchName || `overnight/${new Date().toISOString().slice(0, 10)}`).trim();
  const isSwarm = mode === "swarm";
  const isRemote = environment !== "local";

  const verifyList = tests.length > 0
    ? tests.map((t) => `- ${t.strict === false ? "[ADVISORY]" : "[STRICT]"} ${t.label}: \`${t.command}\`${t.criteria?.length ? ` (${t.criteria.join("; ")})` : ""}`).join("\n")
    : "- [STRICT] Run `npm test`, linting/typechecks, and browser verification for any UI change.";

  const header = isSwarm
    ? "/swarm"
    : "/goal";

  return [
    header,
    ``,
    `Run an unattended overnight build for **${projectName}**${isRemote ? " in this Remote Agent Cloud VM" : " on this local workspace"}.`,
    `Create and work on feature branch \`${branch}\` (never force-push or modify \`.env\` / credentials outside the repo).`,
    ``,
    `## 1. Project Goal`,
    idea,
    ``,
    `## 2. Atomic Task Queue`,
    `Read \`tasks.json\` and \`TASKS.md\` in the repository root. Work through tasks atomically, one verifiable ticket at a time.`,
    isSwarm
      ? `Split independent tracks (e.g., backend/engine, frontend/UI, and test coverage) across parallel workers plus one dedicated verifier.`
      : `Use Orchestrator planning (Neon High for planning & review, Hydrogen/Helium for edits and test loops) for sequential multi-file changes.`,
    ``,
    `## 3. Hard Verification Loop (Mandatory Before Marking Any Task Done)`,
    `A task is NEVER complete until every deterministic check passes:`,
    verifyList,
    `- Always create or update real runnable test files under \`test/\` for new behavior.`,
    `- For any UI change, verify in a headless browser with zero console errors.`,
    ``,
    `## 4. Externalized State (After Every Passing Task)`,
    `1. Make a clean Git commit on \`${branch}\` referencing the ticket ID.`,
    `2. Mark the ticket done in \`tasks.json\` and \`TASKS.md\`.`,
    `3. Append trade-offs to \`DECISIONS.md\` and update \`HANDOFF.md\` with what shipped, exact test outputs, and what is next.`,
    ``,
    `## 5. Circuit Breaker (Do Not Spin)`,
    `If a task fails verification **${safeRetries} times in a row**:`,
    `1. Revert the broken uncommitted changes (\`git checkout -- .\`).`,
    `2. Log the exact failing command and error output in \`HANDOFF.md\`.`,
    `3. Mark the task \`BLOCKED\` in \`tasks.json\` and \`TASKS.md\`.`,
    `4. Move on to the next independent task in the queue.`,
    ``,
    `## 6. Guardrails`,
    `- Never commit secrets, API keys, or \`.env\` files.`,
    `- Never run \`git push --force\`, \`git reset --hard\`, or destructive \`rm -rf\` outside build temp dirs.`,
    `- Never add zero-delay timer hacks or bypass lint/type checks.`
  ].join("\n");
}

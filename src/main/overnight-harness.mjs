import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { clampInt } from "../shared/protocol.mjs";
import { getGitHubEnv, getGitStatus } from "./git-adapter.mjs";

const execFileAsync = promisify(execFile);

const RECOMMENDED_DENY_RULES = Object.freeze([
  "git push --force",
  "git push -f",
  "git push origin main",
  "git reset --hard",
  "rm -rf /",
  "rm -rf ~",
  "reading or modifying .env, ~/.ssh, or credential files outside the repository"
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
      remotePreset: "Always Proceed (Turbo) + Explicit Deny Rules",
      remoteNote: "Default for Antigravity Remote Agents (Cloud VM). Runs inside an ephemeral Google-managed container isolated from your laptop so installs, Playwright walkthroughs, and tests never stall. Explicit Deny rules (Deny > Ask > Allow) override even Turbo to protect main branch and secrets.",
      localPreset: "Auto + Explicit Deny Rules",
      localNote: "Auto-approves workspace edits and sandboxed commands while blocking destructive commands via Deny rules (Deny > Ask > Allow).",
      denyRules: RECOMMENDED_DENY_RULES
    },
    executionModes: [
      {
        id: "swarm",
        label: "/swarm (Parallel tracks + dedicated verifier)",
        bestFor: "Best for overnight multi-track builds (Dashboard UX walkthroughs, Pixel Art polish, Mobile App / App Store prep, and continuous Verifier running in parallel)."
      },
      {
        id: "orchestrator",
        label: "Orchestrator (Neon High + Hydrogen/Helium)",
        bestFor: "Best for sequential single-track multi-file builds — Neon plans and reviews while Hydrogen/Helium runs heavy edits and tests."
      }
    ],
    remoteSteps: [
      "1. Confirm tasks.json, TASKS.md, DECISIONS.md, and HANDOFF.md are pushed to GitHub.",
      "2. Open Antigravity App -> Remote Agents (Cloud VM) and attach your GitHub repository.",
      "3. Confirm Settings > Permissions > Remote is Always Proceed (Turbo) (isolated Cloud VM) AND add the Deny rules below (Deny overrides Turbo).",
      "4. Select /swarm (for parallel Dashboard + Mobile + Verifier tracks) or Orchestrator (Neon High + Hydrogen/Helium).",
      "5. Paste the generated Master Overnight Prompt below and close your laptop.",
      "6. Use Antigravity Mobile (iOS/Android) to monitor progress, inspect diffs, and merge the overnight PR in the morning."
    ],
    cliCommand: agyCli.installed
      ? "agy --remote-agent --dangerously-skip-permissions"
      : "Open Antigravity App -> Remote Agents (Cloud VM), or install agy CLI and run: agy --remote-agent"
  };
}

export function scaffoldOvernightHarness(project, options = {}) {
  const root = path.resolve(project?.repoPath || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, error: `Project folder not found: ${root}` };
  }

  const projectName = project?.config?.projectName || path.basename(root);
  const projectIdea = project?.config?.projectIdea || "Continuously test, walk through, and improve features with strict automated verification.";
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
      track: idx % 2 === 0 ? "frontend-ux" : "backend-core",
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
        title: `Full live walkthrough audit & UX polish for ${projectName}`,
        description: projectIdea,
        priority: "HIGH",
        track: "ux-walkthrough",
        status: "TODO",
        retries: 0,
        maxRetries: 3,
        acceptanceCriteria: [
          "Walk through every screen in a headless browser with zero console or network errors",
          "Fix layout, readability, ergonomics, and broken edge cases",
          "All automated tests pass cleanly"
        ],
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
    continuousImprovement: Boolean(options.continuousLoop !== false),
    verificationLoop: strictChecks.length > 0 ? strictChecks.map((s) => s.command) : ["npm test"],
    tasks: atomicTasks
  }, null, 2) + "\n", true);

  const mdLines = [
    `# TASKS — ${projectName}`,
    ``,
    `> Atomic task queue for unattended overnight Remote Agent execution. Complete one task at a time (or parallelize independent tracks with \`/swarm\`), run the Hard Verification Loop, commit to an \`overnight/*\` feature branch, and update \`DECISIONS.md\` + \`HANDOFF.md\`.`,
    ``,
    `## Verification Commands`,
    ...(strictChecks.length > 0 ? strictChecks.map((s) => `- ${s.strict ? "**[STRICT]**" : "[advisory]"} ${s.label}: \`${s.command}\``) : ["- **[STRICT]** `npm test`"]),
    ``,
    `## Queue`,
    ...atomicTasks.flatMap((t) => [
      `- [ ] **${t.id}: ${t.title}** (${t.priority} · track: ${t.track || "core"})`,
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
    `Log major design choices, UX trade-offs, and rejected alternatives after each completed task.`,
    ``,
    `## ${new Date().toISOString().slice(0, 10)} — Overnight Harness Initialized`,
    `- **Guardrails:** Atomic task queue (\`tasks.json\`, \`TASKS.md\`), strict verification loop, 3-retry circuit breaker, contained feature-branch commits, and explicit Deny rules.`,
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
    `- Pending overnight Cloud VM run`,
    ``,
    `## Next Step`,
    `- Start with ${atomicTasks[0].id}: ${atomicTasks[0].title}`,
    ``
  ].join("\n"), false);

  return { ok: true, repoPath: root, created, updated, taskCount: atomicTasks.length };
}

export function buildOvernightPrompt({ project, mode = "swarm", environment = "remote", maxRetries = 3, branchName = "", continuousLoop = true }) {
  const projectName = project?.config?.projectName || "Project";
  const idea = project?.config?.projectIdea || "Continuously test, walk through, and improve the product until session limit.";
  const tests = (project?.config?.tests || []).filter((t) => t.enabled !== false);
  const safeRetries = clampInt(maxRetries, 1, 5, 3);
  const branch = String(branchName || `overnight/${new Date().toISOString().slice(0, 10)}`).trim();
  const isSwarm = mode === "swarm";
  const isRemote = environment !== "local";

  const verifyList = tests.length > 0
    ? tests.map((t) => `- ${t.strict === false ? "[ADVISORY]" : "[STRICT]"} ${t.label}: \`${t.command}\`${t.criteria?.length ? ` (${t.criteria.join("; ")})` : ""}`).join("\n")
    : "- [STRICT] Run `npm run verify`, `npm run test:e2e`, and headless browser walkthrough with zero console errors.";

  const header = isSwarm ? "/swarm" : "/goal";

  const swarmTracks = isSwarm
    ? [
      `Spawn parallel workers on isolated workspaces (\`workspace: "share"\`) plus one dedicated read/verify worker:`,
      `- **\`ux-walkthrough\`**: Run live browser walkthroughs like a real user across every view, drawer, modal, dropdown, and aspect ratio; polish clarity, keyboard navigation, responsiveness, and ergonomics.`,
      `- **\`pixel-art\`**: Refine the 16-bit pixel-art kitchen animations, theme props, seating area polish, and crisp high-DPI labels across all display ratios without breaking \`imageSmoothingEnabled = false\`.`,
      `- **\`mobile-app\`**: Build and harden \`mobile-app/\` (Capacitor/App-Store-ready wrapper with QR pairing, offline cache, Face ID/push hooks, App Store compliance checklist) and improve \`src/main/mobile-server.mjs\` PWA UX.`,
      `- **\`verifier\`**: Gate every merged slice with \`npm run verify\`, \`npm run test:e2e\`, live browser zero-error check, and secret scan before committing.`
    ].join("\n")
    : `Use Orchestrator planning (Neon High for planning & review, Hydrogen/Helium for edits and test loops) for sequential multi-file changes.`;

  const loopSection = continuousLoop
    ? [
      `## 3. Continuous Improvement Loop (Run Until Quota / Session Limit)`,
      `Do NOT stop early after finishing the initial checklist:`,
      `1. Complete all pending tasks in \`tasks.json\` and \`TASKS.md\`.`,
      `2. After the initial queue is green, perform a fresh end-to-end human UX walkthrough of the running app in a headless browser.`,
      `3. Identify the next 3 highest-impact UX, polish, reliability, or mobile-app improvements, append them as atomic tasks to \`tasks.json\` and \`TASKS.md\`, and execute them through the same verification loop.`,
      `4. Repeat until approaching token/session limits — then stop adding features, verify green, commit cleanly to \`${branch}\`, and finalize \`HANDOFF.md\`.`
    ].join("\n")
    : `## 3. Scope\nWork cleanly through every task in \`tasks.json\` and \`TASKS.md\`, then verify green and write \`HANDOFF.md\`.`;

  return [
    header,
    ``,
    `Run an unattended overnight build for **${projectName}**${isRemote ? " inside this isolated Antigravity Remote Agent Cloud VM" : " on this local workspace"}.`,
    `Create and work exclusively on feature branch \`${branch}\` (NEVER push directly to \`main\`, never force-push, never touch \`.env\` or credentials outside the repo).`,
    ``,
    `## 1. Mission`,
    idea,
    ``,
    `## 2. Atomic Task Queue & Execution Tracks`,
    `Read \`tasks.json\` and \`TASKS.md\` in the repository root. Complete one verifiable ticket at a time.`,
    swarmTracks,
    ``,
    loopSection,
    ``,
    `## 4. Hard Verification Loop (Mandatory Before Any Commit)`,
    `A task is NEVER complete until every deterministic check passes:`,
    verifyList,
    `- Always add or update real runnable tests for every bug fix or new feature.`,
    `- For every UI change, verify in a headless browser with zero console errors, zero CSP errors, and zero overlapping buttons.`,
    `- Respect repository rules in \`AGENTS.md\` (zero comments in \`src/\`, \`scripts/\`, and inline \`<script>\` of \`index.html\`, zero \`setTimeout(..., 0)\`, zero external URLs in \`index.html\`).`,
    ``,
    `## 5. Externalized State (After Every Passing Task)`,
    `1. Make a clean Git commit on \`${branch}\` referencing the ticket ID (never \`main\`).`,
    `2. Mark the ticket done in \`tasks.json\` and \`TASKS.md\`.`,
    `3. Append trade-offs to \`DECISIONS.md\` and update \`HANDOFF.md\` with what shipped, exact test outputs, screenshots/evidence, and exact next step.`,
    ``,
    `## 6. Circuit Breaker (Never Spin)`,
    `If any task fails verification **${safeRetries} times in a row**:`,
    `1. Revert the broken uncommitted changes (\`git checkout -- .\`).`,
    `2. Record the exact failing command and error output in \`HANDOFF.md\`.`,
    `3. Mark the task \`BLOCKED\` in \`tasks.json\` and \`TASKS.md\`.`,
    `4. Move on to the next independent task.`,
    ``,
    `## 7. Containment & Safety Guardrails`,
    `- Work stays contained inside \`${branch}\` in this Cloud VM container.`,
    `- Never commit secrets, API keys, or \`.env\` files (run pre-push secret scan).`,
    `- Never run \`git push --force\`, \`git push origin main\`, \`git reset --hard\`, or destructive \`rm -rf\`.`,
    `- Do NOT re-add XP, levels, badges, or gamification.`
  ].join("\n");
}

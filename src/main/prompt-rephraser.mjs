import fs from "node:fs";
import path from "node:path";
import { runAgentPrompt } from "./llm-adapter.mjs";

const SKILLS_DIR = path.join(process.cwd(), ".agents", "skills");

const JARGON_MAP = [
  [/\bCRDT\b/gi, "auto-syncing offline document"],
  [/\bDAG\b/gi, "dependency map"],
  [/\bAST\b/gi, "structured formula tree"],
  [/\blint(?:ing| rules)?\b/gi, "automatic code safety checks"],
  [/\bregex\b/gi, "text matching pattern"],
  [/\bAPI\b/gi, "data connection"],
  [/\bPRNG\b/gi, "repeatable random generator"],
  [/\bCI\b/gi, "automatic cloud checks"],
  [/\bregression\b/gi, "something that used to work breaking"],
  [/\brefactor(?:ing)?\b/gi, "cleaning up internal code without changing behavior"],
  [/\bidempotent\b/gi, "safe to run twice without duplicating work"]
];

const VAGUE_TERMS = [
  { re: /\bmake it better\b|\bimprove\b/i, hint: "Specify the exact user-visible behavior that should improve and how to measure it." },
  { re: /\bfast(?:er)?\b|\bquick(?:er)?\b|\bresponsive\b/i, hint: "Set a target budget (for example: frame times under 16ms or response under 300ms)." },
  { re: /\bclean(?: up)?\b|\bpolish\b|\bnice(?:r)?\b/i, hint: "Name the exact visual or structural defects to fix (spacing, contrast, alignment, truncation)." },
  { re: /\bfix\b|\bbug\b|\bbroken\b/i, hint: "Include reproduction steps, expected output, and actual output; fix the root cause rather than adding timers." },
  { re: /\bhandle errors?\b|\bedge cases?\b/i, hint: "List specific bad inputs (empty, malformed, too large, disconnected) and expected error codes." }
];

function loadSkillBulletRules(skillIds) {
  const bullets = [];
  const loadedSkills = [];
  for (const id of skillIds) {
    const file = path.join(SKILLS_DIR, id, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    loadedSkills.push(id);
    try {
      const raw = fs.readFileSync(file, "utf8");
      for (const line of raw.split("\n")) {
        const m = line.match(/^\s*(?:[-*]|\d+\.)\s+(.{10,140})$/);
        if (m && bullets.length < 6) bullets.push(m[1].trim());
      }
    } catch (_err) { }
  }
  return { loadedSkills, bullets };
}

function extractSentences(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split(/[\n.!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function deterministicReframe(text, context, skillMeta) {
  const parts = extractSentences(text);
  const goal = parts[0] || "Implement the requested change cleanly.";
  const extras = parts.slice(1);
  const tests = Array.isArray(context?.tests) && context.tests.length > 0
    ? context.tests.join(", ")
    : "npm test, lint/boundary checks";
  const lines = [
    `Goal: ${goal}.`,
    `Scope: ${extras.length > 0 ? extras.join("; ") + "." : "Limit changes to the single feature folder responsible for this behavior."}`,
    `Guardrails: Fix the root cause directly. Do not add zero-delay timer hacks, bypass type/lint checks, or create unsolicited markdown files.`,
    `Verification: Prove the change works by running [${tests}] and confirming expected behavior in the live app with zero console errors.`,
    `Circuit Breaker: If verification fails 3 times in a row, revert broken changes, log exact error details, and stop for human input.`,
    `Human Review: ${context?.requireHumanReview ? "Pause for human review with test results and summary." : "Auto-ship only if every automated check passes."}`
  ];
  return {
    mode: "reframe",
    skillsApplied: skillMeta.loadedSkills,
    title: goal.length > 64 ? goal.slice(0, 61) + "..." : goal,
    rephrased: lines.join("\n"),
    notes: [
      `Applied installed skill(s): ${skillMeta.loadedSkills.join(", ") || "built-in reframe"}.`,
      "Structured your instruction into Goal, Scope, Guardrails, Verification, Circuit Breaker, and Review."
    ]
  };
}

function deterministicSharpen(text, skillMeta) {
  const trimmed = String(text || "").trim();
  const hints = [];
  for (const item of VAGUE_TERMS) {
    if (item.re.test(trimmed)) hints.push(item.hint);
  }
  const sentences = extractSentences(trimmed);
  const lead = sentences[0] || "Define the exact user-visible behavior.";
  const edgeChecks = [
    "- Empty or missing input returns a clear validation message without crashing.",
    "- Invalid or boundary values clamp safely with zero NaN or corrupted state.",
    "- Existing passing behavior remains intact (verified by automated tests in test/)."
  ];
  const lines = [
    `Requirement: ${lead}.`,
    `Acceptance Criteria:`,
    `- Reproducible steps and exact expected result are written down before editing.`,
    `- Only files inside the owning feature module are modified.`,
    ...edgeChecks,
    `Done When: Strict automated tests pass, boundary lint passes, and zero console/runtime errors occur.`
  ];
  return {
    mode: "sharpen",
    skillsApplied: skillMeta.loadedSkills,
    title: lead.length > 64 ? lead.slice(0, 61) + "..." : lead,
    rephrased: lines.join("\n"),
    notes: [
      `Applied installed skill(s): ${skillMeta.loadedSkills.join(", ") || "built-in sharpen"}.`,
      ...(hints.length > 0 ? hints : ["Added concrete acceptance criteria, edge-case checks, and deterministic done conditions."])
    ]
  };
}

function deterministicPlainWords(text, skillMeta) {
  let plain = String(text || "").trim();
  const translated = [];
  for (const [rx, replacement] of JARGON_MAP) {
    if (rx.test(plain)) {
      plain = plain.replace(rx, replacement);
      translated.push(replacement);
    }
  }
  const sentences = extractSentences(plain);
  const summary = sentences.length > 0
    ? sentences.map((s) => `${s}.`).join(" ")
    : "Describe what you want the app to do for a regular user.";
  const lines = [
    `In Plain Words: ${summary}`,
    `What to Double-Check: Confirm the agent shows passing test results and matches what you expect to see on screen before clicking Approve.`,
    `Tip: Mention what happens when someone clicks the button with empty or wrong input.`
  ];
  return {
    mode: "in-your-own-words",
    skillsApplied: skillMeta.loadedSkills,
    title: (sentences[0] || "Plain-language summary").slice(0, 64),
    rephrased: lines.join("\n"),
    notes: translated.length > 0
      ? [`Applied ${skillMeta.loadedSkills.join(", ") || "plain-words"} skill · translated: ${Array.from(new Set(translated)).join(", ")}.`]
      : [`Applied ${skillMeta.loadedSkills.join(", ") || "plain-words"} skill · rewrote into everyday English.`]
  };
}

function deterministicPrep(text, context, skillMeta) {
  const trimmed = String(text || "").trim();
  const hints = [];
  for (const item of VAGUE_TERMS) {
    if (item.re.test(trimmed)) hints.push(item.hint);
  }
  const parts = extractSentences(trimmed);
  const goal = parts[0] || "Implement the requested change cleanly.";
  const extras = parts.slice(1);
  const tests = Array.isArray(context?.tests) && context.tests.length > 0
    ? context.tests.join(", ")
    : "npm test, lint/boundary checks";
  const lines = [
    `Goal: ${goal}.`,
    `Scope: ${extras.length > 0 ? extras.join("; ") + "." : "Limit changes to the single feature folder responsible for this behavior."}`,
    `Guardrails: Fix the root cause directly. Do not add zero-delay timer hacks, bypass type/lint checks, or create unsolicited markdown files.`,
    `Acceptance Criteria:`,
    `- Reproducible steps and exact expected result are confirmed before editing.`,
    `- Empty or missing input returns a clear validation message without crashing.`,
    `- Invalid or boundary values clamp safely with zero NaN or corrupted state.`,
    `- Existing passing behavior remains intact.`,
    `Verification: Create/update runnable test file(s) in test/, run [${tests}], and verify expected behavior with zero console errors.`,
    `Circuit Breaker: If verification fails 3 times in a row, revert broken changes, log the exact error, and pause for human input.`,
    `Human Review: ${context?.requireHumanReview ? "Pause for human review with test results and summary." : "Auto-ship only if every automated check passes."}`
  ];
  return {
    mode: "prep",
    skillsApplied: skillMeta.loadedSkills,
    title: goal.length > 64 ? goal.slice(0, 61) + "..." : goal,
    rephrased: lines.join("\n"),
    notes: [
      `Skill-prepped (${skillMeta.loadedSkills.join(" + ") || "reframe + sharpen"}) into an agent-ready instruction with verification loop & 3-retry circuit breaker.`,
      ...hints
    ]
  };
}

export async function rephraseForAgent({ text, mode = "prep", context = {}, llmConfig = null }) {
  const input = String(text || "").trim();
  if (!input) return { ok: false, error: "Enter some text to rephrase first." };
  const safeMode = (mode === "sharpen" || mode === "in-your-own-words" || mode === "reframe") ? mode : "prep";
  const skillIds = safeMode === "prep" ? ["reframe", "sharpen"] : [safeMode];
  const skillMeta = loadSkillBulletRules(skillIds);

  let result;
  if (safeMode === "prep") result = deterministicPrep(input, context, skillMeta);
  else if (safeMode === "sharpen") result = deterministicSharpen(input, skillMeta);
  else if (safeMode === "in-your-own-words") result = deterministicPlainWords(input, skillMeta);
  else result = deterministicReframe(input, context, skillMeta);

  if (llmConfig && llmConfig.provider === "antigravity") {
    return {
      ok: true,
      provider: "skill-engine",
      model: skillMeta.loadedSkills.join("+") || "built-in",
      ...result,
      notes: [...result.notes, "Structured instantly from installed SKILL.md rules (Antigravity executes full reasoning on Run)."]
    };
  }

  if (llmConfig && llmConfig.provider && llmConfig.provider !== "demo") {
    try {
      const ticket = {
        id: "REPHRASE",
        title: `${safeMode}: ${input.slice(0, 80)}`,
        description: input,
        comments: [],
        tests: context?.tests || []
      };
      const llmRes = await runAgentPrompt({
        llmConfig,
        agentId: "orchestrator",
        ticket,
        priorOutputs: { mode: safeMode, structuredDraft: result.rephrased, skillRules: skillMeta.bullets },
        projectIdea: context?.projectIdea || "",
        skillContext: { ids: skillIds, combinedPrompt: `Apply the /${safeMode} SKILL.md rules strictly:\n${skillMeta.bullets.join("\n")}\nReturn crisp, actionable text only.` }
      });
      if (llmRes?.output) {
        return { ok: true, provider: llmRes.provider, model: llmRes.model, ...result, rephrased: llmRes.output };
      }
    } catch (_err) {
      return { ok: true, provider: "skill-engine", model: skillMeta.loadedSkills.join("+") || "built-in", ...result, notes: [...result.notes, "Live LLM unavailable; used installed SKILL.md rules."] };
    }
  }

  return { ok: true, provider: "skill-engine", model: skillMeta.loadedSkills.join("+") || "built-in", ...result };
}

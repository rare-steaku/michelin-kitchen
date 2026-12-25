import { runAgentPrompt } from "./llm-adapter.mjs";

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

function extractSentences(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split(/[\n.!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function deterministicReframe(text, context) {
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
    `Human Review: ${context?.requireHumanReview ? "Pause for human review with test results and summary." : "Auto-ship only if every automated check passes."}`
  ];
  return {
    mode: "reframe",
    title: goal.length > 64 ? goal.slice(0, 61) + "..." : goal,
    rephrased: lines.join("\n"),
    notes: [
      "Structured your text into Goal, Scope, Guardrails, Verification, and Human Review.",
      "Ready to paste directly into a ticket or project goal."
    ]
  };
}

function deterministicSharpen(text) {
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
    "- Existing passing behavior remains intact (verified by automated tests)."
  ];
  const lines = [
    `Requirement: ${lead}.`,
    `Acceptance Criteria:`,
    `- Reproducible steps and exact expected result are written down before editing.`,
    `- Only files inside the owning feature module are modified.`,
    ...edgeChecks,
    `Done When: Automated tests pass, boundary lint passes, and zero console/runtime errors occur.`
  ];
  return {
    mode: "sharpen",
    title: lead.length > 64 ? lead.slice(0, 61) + "..." : lead,
    rephrased: lines.join("\n"),
    notes: hints.length > 0 ? hints : ["Added concrete acceptance criteria, edge-case checks, and deterministic done conditions."]
  };
}

function deterministicPlainWords(text) {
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
    title: (sentences[0] || "Plain-language summary").slice(0, 64),
    rephrased: lines.join("\n"),
    notes: translated.length > 0
      ? [`Translated technical terms into everyday English: ${Array.from(new Set(translated)).join(", ")}.`]
      : ["Rewrote your notes into plain everyday English with a clear review checklist."]
  };
}

function deterministicPrep(text, context) {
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
    `Verification: Run [${tests}] and verify expected behavior in the live app with zero console errors.`,
    `Human Review: ${context?.requireHumanReview ? "Pause for human review with test results and summary." : "Auto-ship only if every automated check passes."}`
  ];
  return {
    mode: "prep",
    title: goal.length > 64 ? goal.slice(0, 61) + "..." : goal,
    rephrased: lines.join("\n"),
    notes: [
      "Combined Reframe (structure) + Sharpen (edge cases & criteria) into one agent-ready spec.",
      ...hints
    ]
  };
}

export async function rephraseForAgent({ text, mode = "prep", context = {}, llmConfig = null }) {
  const input = String(text || "").trim();
  if (!input) return { ok: false, error: "Enter some text to rephrase first." };
  const safeMode = (mode === "sharpen" || mode === "in-your-own-words" || mode === "reframe") ? mode : "prep";

  let result;
  if (safeMode === "prep") result = deterministicPrep(input, context);
  else if (safeMode === "sharpen") result = deterministicSharpen(input);
  else if (safeMode === "in-your-own-words") result = deterministicPlainWords(input);
  else result = deterministicReframe(input, context);

  if (llmConfig && llmConfig.provider === "antigravity") {
    return {
      ok: true,
      provider: "local-rules",
      model: "built-in",
      ...result,
      notes: [...result.notes, "Structured instantly with local rules (Antigravity runs full reasoning when you click Run)."]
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
        priorOutputs: { mode: safeMode, structuredDraft: result.rephrased },
        projectIdea: context?.projectIdea || "",
        skillContext: { ids: [safeMode], combinedPrompt: `Apply the /${safeMode} workflow strictly. Return crisp, actionable text only.` }
      });
      if (llmRes?.output) {
        return { ok: true, provider: llmRes.provider, model: llmRes.model, ...result, rephrased: llmRes.output };
      }
    } catch (_err) {
      return { ok: true, provider: "local-rules", model: "built-in", ...result, notes: [...result.notes, "Live LLM unavailable; used built-in local rephraser."] };
    }
  }

  return { ok: true, provider: "local-rules", model: "built-in", ...result };
}

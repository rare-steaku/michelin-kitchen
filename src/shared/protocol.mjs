export const AGENT_IDS = Object.freeze([
  "orchestrator",
  "researcher",
  "builder",
  "reviewer"
]);

export const AGENT_STATES = Object.freeze([
  "IDLE",
  "WORKING",
  "THINKING",
  "WALKING",
  "DONE",
  "ERROR"
]);

export const PYRAMID_LAYERS = Object.freeze([
  "CODEBASE",
  "STATIC_ANALYSIS",
  "VERIFICATION",
  "PROSE",
  "HUMAN_REVIEW"
]);

export const WORKFLOW_PHASES = Object.freeze([
  "STANDBY",
  "PROMPT_THINKING",
  "DISPATCH_RESEARCH",
  "RESEARCH_WORKING",
  "DISPATCH_BUILD",
  "BUILD_WORKING",
  "DISPATCH_REVIEW",
  "REVIEW_WORKING",
  "HUMAN_REVIEW",
  "REVIEW_DONE",
  "RETURN_RESULT",
  "COMPLETE"
]);

export const WORKFLOW_TRANSITIONS = Object.freeze({
  STANDBY: ["PROMPT_THINKING"],
  PROMPT_THINKING: ["DISPATCH_RESEARCH"],
  DISPATCH_RESEARCH: ["RESEARCH_WORKING"],
  RESEARCH_WORKING: ["DISPATCH_BUILD"],
  DISPATCH_BUILD: ["BUILD_WORKING"],
  BUILD_WORKING: ["DISPATCH_REVIEW"],
  DISPATCH_REVIEW: ["REVIEW_WORKING"],
  REVIEW_WORKING: ["REVIEW_DONE", "HUMAN_REVIEW", "BUILD_WORKING"],
  HUMAN_REVIEW: ["REVIEW_DONE", "BUILD_WORKING"],
  REVIEW_DONE: ["RETURN_RESULT"],
  RETURN_RESULT: ["COMPLETE"],
  COMPLETE: ["STANDBY", "PROMPT_THINKING"]
});

export const LLM_PROVIDERS = Object.freeze([
  { id: "auto", label: "Auto-Connect (Best Available Agent)", defaultBaseUrl: "", defaultModel: "auto", envKey: "" },
  { id: "demo", label: "Built-in Simulator (No Key)", defaultBaseUrl: "", defaultModel: "simulation-v1", envKey: "" },
  { id: "antigravity", label: "Google Antigravity (Local Account)", defaultBaseUrl: "", defaultModel: "Gemini Helium (XHigh)", envKey: "" },
  { id: "claude-cli", label: "Claude Code CLI (Local Terminal)", defaultBaseUrl: "", defaultModel: "claude-cli", envKey: "" },
  { id: "openai", label: "OpenAI-Compatible", defaultBaseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4.1", envKey: "OPENAI_API_KEY" },
  { id: "anthropic", label: "Anthropic Messages", defaultBaseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-sonnet-4-20250514", envKey: "ANTHROPIC_API_KEY" },
  { id: "gemini", label: "Google Gemini", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-2.5-pro", envKey: "GEMINI_API_KEY" },
  { id: "ollama", label: "Ollama / Local Server", defaultBaseUrl: "http://127.0.0.1:11434/v1", defaultModel: "llama3.3", envKey: "" },
  { id: "custom", label: "Custom OpenAI Endpoint", defaultBaseUrl: "http://127.0.0.1:8000/v1", defaultModel: "custom-model", envKey: "LLM_API_KEY" }
]);

export const DEFAULT_TESTS = Object.freeze([
  { id: "boundaries", label: "Import Boundaries & Lint", command: "npm run lint:boundaries", enabled: true },
  { id: "statechart", label: "State-Chart & Fuzz Tests", command: "npm run test:statechart", enabled: true },
  { id: "runtime", label: "Runtime UI Verification", command: "npm run test:runtime", enabled: true }
]);

export function isValidAgentId(agentId) {
  return typeof agentId === "string" && AGENT_IDS.includes(agentId.toLowerCase());
}

export function isValidAgentState(state) {
  return typeof state === "string" && AGENT_STATES.includes(state.toUpperCase());
}

export function isValidTransition(fromPhase, toPhase) {
  const allowed = WORKFLOW_TRANSITIONS[fromPhase];
  return Array.isArray(allowed) && allowed.includes(toPhase);
}

export function createEventPayload(agentId, state, message, meta = {}) {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Invalid agentId: ${String(agentId)}`);
  }
  if (!isValidAgentState(state)) {
    throw new Error(`Invalid state: ${String(state)}`);
  }
  return {
    agentId: agentId.toLowerCase(),
    state: state.toUpperCase(),
    message: typeof message === "string" ? message : "",
    layer: PYRAMID_LAYERS.includes(meta.layer) ? meta.layer : "VERIFICATION",
    model: typeof meta.model === "string" ? meta.model : "",
    ticketId: typeof meta.ticketId === "string" ? meta.ticketId : "",
    timestamp: Date.now()
  };
}

export const KITCHEN_THEMES = Object.freeze([
  "eleven-madison-park",
  "the-french-laundry",
  "noma",
  "singlethread",
  "osteria-francescana",
  "le-meurice"
]);

export const THINKING_LEVELS = Object.freeze(["low", "medium", "high", "xhigh"]);

export function clampInt(value, min, max, fallback = min) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function normalizeThinkingLevel(rawLevel, fallback = "medium") {
  const s = String(rawLevel || "").trim().toLowerCase();
  return THINKING_LEVELS.includes(s) ? s : fallback;
}

export function isSafeSkillId(raw) {
  const s = String(raw || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) && !s.includes("..");
}

export function slugifyIdentifier(raw, { stripSuffixRe = null, maxLength = 48, allowDot = false } = {}) {
  let s = String(raw || "").toLowerCase();
  if (stripSuffixRe) s = s.replace(stripSuffixRe, "");
  const invalidRe = allowDot ? /[^a-z0-9._-]+/g : /[^a-z0-9_-]+/g;
  const cleaned = s.replace(invalidRe, "-").replace(/^-+|-+$/g, "").slice(0, maxLength);
  if (!cleaned) return "";
  const validRe = allowDot ? /^[a-z0-9][a-z0-9._-]*$/ : /^[a-z0-9][a-z0-9_-]*$/;
  return validRe.test(cleaned) ? cleaned : "";
}

export function clearTicketApprovalFields(ticket) {
  if (!ticket || typeof ticket !== "object") return ticket;
  ticket.needsApproval = false;
  ticket.approvalDetail = "";
  ticket.approvalKind = "";
  ticket.approvalSummary = "";
  return ticket;
}

export function deriveAutonomyModeFromPolicy(policy) {
  if (policy === "always") return "supervised";
  if (policy === "never") return "autonomous";
  return "balanced";
}

export function derivePolicyFromAutonomyMode(mode) {
  if (mode === "supervised") return "always";
  if (mode === "autonomous") return "never";
  return "flagged";
}

export function createDefaultConfig() {
  return {
    kitchenName: "",
    projectName: "Kitchen Dashboard",
    projectIdea: "Build verified features through a four-agent engineering workflow with clear boundaries, automated checks, and human review gates.",
    theme: "eleven-madison-park",
    humanReviewPolicy: "flagged",
    autonomyMode: "balanced",
    maxAutoTickets: 5,
    autoRunQueue: true,
    endToEndBuild: true,
    autoRotateContext: true,
    maxContextTokens: 140000,
    maxContextTurns: 35,
    autoMatchSkills: true,
    maxTicketBudgetUsd: 5,
    maxSessionBudgetUsd: 25,
    autoCheckpoint: true,
    autoRightSizeModel: false,
    ambientSound: "off",
    autopilot: {
      enabled: false,
      autoCommitAndPush: false,
      autoOpenDraftPr: true,
      maxRetries: 3,
      maxPushesPerHour: 6,
      maxDailyBudgetUsd: 15,
      pollIntervalSec: 300,
      issueLabel: "agent-ready",
      autoQueueAuditFixes: false,
      branchPrefix: "kitchen",
      quietHoursStart: -1,
      quietHoursEnd: -1,
      autoResumeOnBoot: false,
      returnToOriginalBranch: true
    },
    notifications: {
      enabled: true,
      onHumanReview: true,
      onTestFailure: true,
      onShipped: true,
      onBudgetExceeded: true
    },
    llm: {
      provider: "demo",
      model: "simulation-v1",
      thinkingLevel: "medium",
      baseUrl: "",
      apiKeyEnv: "",
      agentModels: {
        orchestrator: "simulation-v1",
        researcher: "simulation-v1",
        builder: "simulation-v1",
        reviewer: "simulation-v1"
      }
    },
    git: {
      localOnly: false,
      remote: "origin",
      branch: "main",
      remoteUrl: "",
      commitPrefix: "feat:"
    },
    tests: DEFAULT_TESTS.map((t) => ({ ...t })),
    customTestCommand: ""
  };
}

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
  REVIEW_WORKING: ["REVIEW_DONE", "BUILD_WORKING"],
  REVIEW_DONE: ["RETURN_RESULT"],
  RETURN_RESULT: ["COMPLETE"],
  COMPLETE: ["STANDBY", "PROMPT_THINKING"]
});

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
    timestamp: Date.now()
  };
}

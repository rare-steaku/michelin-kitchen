import { isValidTransition, WORKFLOW_PHASES } from "../../shared/protocol.mjs";

export const PHASE_AGENT_MAP = Object.freeze({
  STANDBY: { active: null, orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "IDLE", layer: "CODEBASE" },
  PROMPT_THINKING: { active: "orchestrator", orchestrator: "THINKING", researcher: "IDLE", builder: "IDLE", reviewer: "IDLE", layer: "PROSE" },
  DISPATCH_RESEARCH: { active: "orchestrator", orchestrator: "WALKING", researcher: "IDLE", builder: "IDLE", reviewer: "IDLE", layer: "CODEBASE" },
  RESEARCH_WORKING: { active: "researcher", orchestrator: "IDLE", researcher: "WORKING", builder: "IDLE", reviewer: "IDLE", layer: "CODEBASE" },
  DISPATCH_BUILD: { active: "researcher", orchestrator: "IDLE", researcher: "WALKING", builder: "IDLE", reviewer: "IDLE", layer: "STATIC_ANALYSIS" },
  BUILD_WORKING: { active: "builder", orchestrator: "IDLE", researcher: "IDLE", builder: "WORKING", reviewer: "IDLE", layer: "STATIC_ANALYSIS" },
  DISPATCH_REVIEW: { active: "builder", orchestrator: "IDLE", researcher: "IDLE", builder: "WALKING", reviewer: "IDLE", layer: "VERIFICATION" },
  REVIEW_WORKING: { active: "reviewer", orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "WORKING", layer: "VERIFICATION" },
  HUMAN_REVIEW: { active: "reviewer", orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "THINKING", layer: "HUMAN_REVIEW" },
  REVIEW_DONE: { active: "reviewer", orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "DONE", layer: "VERIFICATION" },
  RETURN_RESULT: { active: "reviewer", orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "WALKING", layer: "HUMAN_REVIEW" },
  COMPLETE: { active: "orchestrator", orchestrator: "DONE", researcher: "IDLE", builder: "IDLE", reviewer: "IDLE", layer: "HUMAN_REVIEW" }
});

export function createWorkflowMachine() {
  return {
    phase: "STANDBY",
    taskId: 0,
    paused: false,
    speed: 1,
    history: ["STANDBY"],
    reviewRetries: 0
  };
}

export function transitionWorkflow(machine, nextPhase, options = {}) {
  if (!WORKFLOW_PHASES.includes(nextPhase)) {
    throw new Error(`Unknown phase: ${String(nextPhase)}`);
  }
  if (!isValidTransition(machine.phase, nextPhase)) {
    throw new Error(`Invalid transition: ${machine.phase} -> ${nextPhase}`);
  }
  if (nextPhase === "BUILD_WORKING" && (machine.phase === "REVIEW_WORKING" || machine.phase === "HUMAN_REVIEW")) {
    if (machine.reviewRetries >= 2 && !options.allowInfiniteRetry) {
      throw new Error("Root cause retry budget exceeded");
    }
    machine.reviewRetries += 1;
  }
  if (nextPhase === "PROMPT_THINKING") {
    machine.taskId += 1;
    machine.reviewRetries = 0;
  }
  machine.phase = nextPhase;
  machine.history.push(nextPhase);
  if (machine.history.length > 64) {
    machine.history.shift();
  }
  return PHASE_AGENT_MAP[nextPhase];
}

export function getNextDefaultPhase(phase, options = {}) {
  switch (phase) {
    case "STANDBY":
      return "PROMPT_THINKING";
    case "PROMPT_THINKING":
      return "DISPATCH_RESEARCH";
    case "DISPATCH_RESEARCH":
      return "RESEARCH_WORKING";
    case "RESEARCH_WORKING":
      return "DISPATCH_BUILD";
    case "DISPATCH_BUILD":
      return "BUILD_WORKING";
    case "BUILD_WORKING":
      return "DISPATCH_REVIEW";
    case "DISPATCH_REVIEW":
      return "REVIEW_WORKING";
    case "REVIEW_WORKING":
      return options.requireHumanReview ? "HUMAN_REVIEW" : "REVIEW_DONE";
    case "HUMAN_REVIEW":
      return options.approved === false ? "BUILD_WORKING" : "REVIEW_DONE";
    case "REVIEW_DONE":
      return "RETURN_RESULT";
    case "RETURN_RESULT":
      return "COMPLETE";
    case "COMPLETE":
      return "STANDBY";
    default:
      throw new Error(`Unhandled phase: ${String(phase)}`);
  }
}

import assert from "node:assert/strict";
import { AGENT_IDS, AGENT_STATES, WORKFLOW_PHASES, WORKFLOW_TRANSITIONS } from "../src/shared/protocol.mjs";
import { createWorkflowMachine, getNextDefaultPhase, PHASE_AGENT_MAP, transitionWorkflow } from "../src/features/kitchen-pipeline/state-machine.mjs";

const reachable = new Set(["STANDBY"]);
const queue = ["STANDBY"];

while (queue.length > 0) {
  const current = queue.shift();
  const nextList = WORKFLOW_TRANSITIONS[current] || [];
  assert.ok(nextList.length > 0, `Deadlock state detected: ${current}`);
  for (const next of nextList) {
    assert.ok(WORKFLOW_PHASES.includes(next), `Unknown transition target: ${next}`);
    if (!reachable.has(next)) {
      reachable.add(next);
      queue.push(next);
    }
  }
}

for (const phase of WORKFLOW_PHASES) {
  assert.ok(reachable.has(phase), `Unreachable phase: ${phase}`);
  const mapping = PHASE_AGENT_MAP[phase];
  assert.ok(mapping, `Missing agent map for ${phase}`);
  for (const id of AGENT_IDS) {
    assert.ok(AGENT_STATES.includes(mapping[id]), `Invalid state ${mapping[id]} for ${id} in ${phase}`);
  }
}

let seed = 42;
function nextRand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

const fuzzMachine = createWorkflowMachine();
let seenRetry = false;
let seenHumanReview = false;
let seenHumanReject = false;
let completedCycles = 0;

for (let i = 0; i < 5000; i++) {
  const choices = WORKFLOW_TRANSITIONS[fuzzMachine.phase];
  let next = choices[Math.floor(nextRand() * choices.length)];
  if ((fuzzMachine.phase === "REVIEW_WORKING" || fuzzMachine.phase === "HUMAN_REVIEW") && next === "BUILD_WORKING" && fuzzMachine.reviewRetries >= 2) {
    next = "REVIEW_DONE";
  }
  const prev = fuzzMachine.phase;
  const view = transitionWorkflow(fuzzMachine, next);
  assert.ok(view, "Transition returned empty view");
  if (prev === "REVIEW_WORKING" && next === "BUILD_WORKING") seenRetry = true;
  if (next === "HUMAN_REVIEW") seenHumanReview = true;
  if (prev === "HUMAN_REVIEW" && next === "BUILD_WORKING") seenHumanReject = true;
  if (next === "COMPLETE") completedCycles += 1;
}

assert.ok(seenRetry, "Fuzz test never exercised QA retry loop");
assert.ok(seenHumanReview, "Fuzz test never visited HUMAN_REVIEW");
assert.ok(seenHumanReject, "Fuzz test never exercised HUMAN_REVIEW rejection");
assert.ok(completedCycles > 100, `Expected >100 completed cycles, got ${completedCycles}`);

const hrMachine = createWorkflowMachine();
while (hrMachine.phase !== "REVIEW_WORKING") {
  transitionWorkflow(hrMachine, getNextDefaultPhase(hrMachine.phase));
}
transitionWorkflow(hrMachine, getNextDefaultPhase(hrMachine.phase, { requireHumanReview: true }));
assert.equal(hrMachine.phase, "HUMAN_REVIEW");
transitionWorkflow(hrMachine, getNextDefaultPhase(hrMachine.phase, { approved: true }));
assert.equal(hrMachine.phase, "REVIEW_DONE");

assert.throws(() => transitionWorkflow(createWorkflowMachine(), "COMPLETE"));

console.log(`State-chart verification passed (${WORKFLOW_PHASES.length} phases, 5000 fuzz steps, ${completedCycles} cycles).`);

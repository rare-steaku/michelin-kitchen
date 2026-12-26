import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveAgentStates, selectRunnableTestTarget } from "../src/kitchen-state.mjs";

describe("Kitchen State Derivation & Runnable Test Target Selection", () => {
  it("derives active agent states from live tickets across pipeline phases", () => {
    const working = deriveAgentStates({
      tickets: [
        { id: "TKT-001", status: "BUILDING", liveActivity: "Writing CSV helper" },
        { id: "TKT-002", status: "HUMAN_REVIEW" }
      ]
    });
    assert.equal(working.builder.active, true);
    assert.ok(working.builder.label.includes("Writing CSV helper"));
    assert.equal(working.reviewer.active, true);
    assert.equal(working.reviewer.label, "REVIEW: TKT-002");
    assert.equal(working.orchestrator.active, false);

    const planning = deriveAgentStates({
      tickets: [
        { id: "TKT-003", status: "PLANNING" },
        { id: "TKT-004", status: "RESEARCHING" }
      ]
    });
    assert.equal(planning.orchestrator.active, true);
    assert.equal(planning.researcher.active, true);

    const idleShipped = deriveAgentStates({
      tickets: [{ id: "TKT-005", status: "SHIPPED" }],
      shipped: [{ id: "TKT-005" }]
    });
    assert.equal(idleShipped.orchestrator.active, false);
    assert.ok(idleShipped.orchestrator.label.includes("TKT-005 SHIPPED"));
    assert.equal(idleShipped.builder.label, "IDLE");
  });

  it("selects all-tests when testFiles exist, falls back to verify/test scripts, or returns null cleanly", () => {
    const withFiles = selectRunnableTestTarget({
      testFiles: ["test/smoke.test.mjs"],
      scripts: [{ name: "verify", command: "npm run lint" }]
    });
    assert.equal(withFiles.kind, "all-tests");

    const withVerify = selectRunnableTestTarget({
      testFiles: [],
      scripts: [{ name: "start", command: "node index.js" }, { name: "verify", command: "node scripts/verify.mjs" }]
    });
    assert.deepEqual(withVerify, { kind: "script", target: "verify", label: "npm run verify" });

    const withTestOnly = selectRunnableTestTarget({
      testFiles: [],
      scripts: [{ name: "test", command: "node --test" }]
    });
    assert.deepEqual(withTestOnly, { kind: "script", target: "test", label: "npm run test" });

    const empty = selectRunnableTestTarget({ testFiles: [], scripts: [{ name: "start", command: "node server.mjs" }] });
    assert.equal(empty, null);
  });
});

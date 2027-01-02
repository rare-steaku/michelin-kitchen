import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const html = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "Missing inline script in index.html");

function createStubContext() {
  return {
    imageSmoothingEnabled: true,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
    fillRect() {},
    strokeRect() {},
    drawImage() {},
    fillText() {},
    measureText(t) { return { width: String(t).length * 7 }; },
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    ellipse() {},
    fill() {},
    stroke() {},
    rect() {},
    clip() {},
    createRadialGradient() { return { addColorStop() {} }; }
  };
}

function createElementStub(tag) {
  const ctx = tag === "canvas" ? createStubContext() : null;
  const classes = new Set();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    width: tag === "canvas" ? 960 : 0,
    height: tag === "canvas" ? 540 : 0,
    style: {},
    value: "",
    checked: false,
    children: [],
    textContent: "",
    scrollTop: 0,
    scrollHeight: 0,
    className: "",
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c); return true;
        }
        if (force) classes.add(c); else classes.delete(c);
        return Boolean(force);
      },
      contains(c) { return classes.has(c); }
    },
    getContext() { return ctx; },
    addEventListener() {},
    appendChild(child) { this.children.push(child); },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
    },
    get firstChild() { return this.children[0] || null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 960, height: 540 }; },
    getAttribute(k) { return attrs.get(k) || null; },
    setAttribute(k, v) { attrs.set(k, v); }
  };
  if (ctx) ctx.canvas = el;
  return el;
}

const byId = new Map();
function getEl(id) {
  if (!byId.has(id)) {
    const isCanvas = id === "scene" || id === "seating-canvas";
    byId.set(id, createElementStub(isCanvas ? "canvas" : "div"));
  }
  return byId.get(id);
}

const rafQueue = [];
let nowMs = 0;

const sandbox = {
  console,
  Math,
  Date,
  JSON,
  URLSearchParams,
  performance: { now: () => nowMs },
  requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
  document: {
    getElementById: getEl,
    createElement: createElementStub,
    createTextNode(t) { return { textContent: t }; },
    addEventListener() {},
    querySelectorAll() { return []; }
  },
  window: {
    location: { search: "", protocol: "file:" },
    addEventListener() {},
    open() {}
  }
};

vm.runInNewContext(scriptMatch[1], sandbox, { filename: "index.html" });

assert.equal(typeof sandbox.window.setAgentState, "function");
assert.equal(typeof sandbox.window.getVisualizerSnapshot, "function");
assert.equal(typeof sandbox.window.setAspectMode, "function");
assert.equal(typeof sandbox.window.getAvailableAspectModes, "function");
assert.equal(typeof sandbox.window.getLastRenderedLabels, "function");
assert.equal(typeof sandbox.window.computeCanvasVirtualPoint, "function");
assert.equal(typeof sandbox.window.hitTestKitchenAgent, "function");
assert.equal(typeof sandbox.window.hitTestSeatingTable, "function");
assert.equal(typeof sandbox.window.getSeatingTableSlots, "function");
assert.equal(sandbox.window.getSeatingTableSlots("landscape", [{ table: 1 }]).length, 6);
assert.equal(sandbox.window.getSeatingTableSlots("landscape", [{ table: 1 }, { table: 7 }]).length, 8);
assert.equal(sandbox.window.getSeatingTableSlots("landscape", [{ table: 10 }]).length, 12);
assert.equal(sandbox.window.getSeatingTableSlots("portrait", [{ table: 9 }]).length, 10);

const modes = sandbox.window.getAvailableAspectModes();
assert.equal(modes.length, 6);

const initial = sandbox.window.getVisualizerSnapshot();
assert.equal(initial.virtualWidth, 320);
assert.equal(initial.virtualHeight, 180);
assert.equal(initial.displayWidth, 1920);
assert.equal(initial.displayHeight, 1080);
assert.equal(initial.aspectRatio, "16:9");
assert.equal(initial.imageSmoothingEnabled, false);
assert.equal(getEl("seating-canvas").getContext("2d").imageSmoothingEnabled, false);
assert.equal(initial.ticketCount, 0);
assert.equal(initial.shippedCount, 0);
assert.deepEqual(Object.keys(initial.agents).sort(), ["builder", "orchestrator", "researcher", "reviewer"]);

assert.equal(sandbox.window.setAgentState("ghost", "WORKING", "bad").ok, false);
assert.equal(sandbox.window.setAgentState("builder", "FLYING", "bad").ok, false);
assert.equal(sandbox.window.setAgentState("researcher", "WORKING", "Chopping prep").ok, true);
assert.equal(sandbox.window.setAgentState("builder", "WORKING", "Sauteing").ok, true);
assert.equal(sandbox.window.setAgentState("orchestrator", "THINKING", "Planning").ok, true);
assert.equal(sandbox.window.setAgentState("reviewer", "ERROR", "Test failure").ok, true);
assert.equal(sandbox.window.getVisualizerSnapshot().lampMode, "error");
assert.equal(sandbox.window.setAgentState("reviewer", "DONE", "Approved", { model: "gpt-4.1" }).ok, true);
assert.equal(sandbox.window.getVisualizerSnapshot().model, "gpt-4.1");
assert.equal(sandbox.window.getVisualizerSnapshot().lampMode, "pass");

for (let i = 0; i < 8; i++) {
  const fn = rafQueue.shift();
  assert.ok(fn, "Animation loop stopped unexpectedly");
  nowMs += 40;
  fn(nowMs);
}

const expectedRatios = [
  ["16:10", 320, 200, 1920, 1200, "16:10"],
  ["21:9", 420, 180, 2520, 1080, "21:9"],
  ["4:3", 320, 240, 1920, 1440, "4:3"],
  ["1:1", 320, 320, 1920, 1920, "1:1"],
  ["portrait", 180, 320, 1080, 1920, "9:16"],
  ["landscape", 320, 180, 1920, 1080, "16:9"]
];

const containerRect = { left: 20, top: 10, width: 1200, height: 600 };
const agentCentersLandscape = {
  orchestrator: { x: 160, y: 59 },
  researcher: { x: 84, y: 94 },
  builder: { x: 234, y: 94 },
  reviewer: { x: 160, y: 126 }
};
const agentCentersPortrait = {
  orchestrator: { x: 90, y: 58 },
  researcher: { x: 90, y: 128 },
  builder: { x: 90, y: 198 },
  reviewer: { x: 90, y: 268 }
};

for (const [modeArg, vw, vh, dw, dh, ratioId] of expectedRatios) {
  const res = sandbox.window.setAspectMode(modeArg);
  assert.equal(res.ok, true);
  assert.equal(res.width, dw);
  assert.equal(res.height, dh);
  assert.equal(res.aspectRatio, ratioId);
  const snap = sandbox.window.getVisualizerSnapshot();
  assert.equal(snap.virtualWidth, vw);
  assert.equal(snap.virtualHeight, vh);
  assert.equal(snap.displayWidth, dw);
  assert.equal(snap.displayHeight, dh);
  assert.equal(snap.imageSmoothingEnabled, false);
  assert.equal(getEl("seating-canvas").getContext("2d").imageSmoothingEnabled, false);
  for (let i = 0; i < 4; i++) {
    const fn = rafQueue.shift();
    assert.ok(fn, `Animation loop stopped in ${modeArg}`);
    nowMs += 40;
    fn(nowMs);
  }
  const labels = sandbox.window.getLastRenderedLabels();
  assert.ok(labels.length >= 4, `Expected rendered pixel labels in ${ratioId}`);
  for (const lb of labels) {
    assert.ok(lb.x >= 0 && lb.y >= 0, `Label clipped top/left in ${ratioId}: ${lb.text}`);
    assert.ok(lb.x + lb.w <= dw && lb.y + lb.h <= dh, `Label clipped bottom/right in ${ratioId}: ${lb.text}`);
  }
  const isP = ratioId === "9:16";
  const offX = isP ? 0 : Math.floor((vw - 320) / 2);
  const offY = isP ? 0 : Math.floor((vh - 180) / 2);
  const canvasRatio = vw / vh;
  const rectRatio = containerRect.width / containerRect.height;
  const drawH = rectRatio > canvasRatio ? containerRect.height : containerRect.width / canvasRatio;
  const drawW = rectRatio > canvasRatio ? containerRect.height * canvasRatio : containerRect.width;
  const padX = (containerRect.width - drawW) / 2;
  const padY = (containerRect.height - drawH) / 2;
  const centers = isP ? agentCentersPortrait : agentCentersLandscape;
  for (const [agentId, pt] of Object.entries(centers)) {
    const clientX = containerRect.left + padX + ((pt.x + offX) / vw) * drawW;
    const clientY = containerRect.top + padY + ((pt.y + offY) / vh) * drawH;
    const hitRes = sandbox.window.hitTestKitchenAgent(clientX, clientY, containerRect);
    assert.equal(hitRes.hit, agentId, `Hover hit mismatch for ${agentId} in ${ratioId}`);
  }
  const tableHit = sandbox.window.hitTestSeatingTable(
    containerRect.left + padX + (((isP ? 50 : 62) + offX) / vw) * drawW,
    containerRect.top + padY + (((isP ? 88 : 74) + offY) / vh) * drawH,
    containerRect
  );
  assert.equal(tableHit.hit, 1, `Seating table 1 hover mismatch in ${ratioId}`);
  if (!isP) {
    const diag = sandbox.window.getFloorVisualDiagnostics();
    assert.equal(diag.checklist.length, 4, `Expected 4 checklist steps in ${ratioId}`);
    if (diag.bubbles && diag.bubbles.reviewer) {
      const rb = diag.bubbles.reviewer;
      const overlapsCenterTable = rb.x < 178 && rb.x + rb.w > 142 && rb.y < 107 && rb.y + rb.h > 83;
      assert.equal(overlapsCenterTable, false, `Reviewer bubble overlapped center pass table in ${ratioId}`);
    }
  }
}

for (const [modeArg, , , dw, dh, ratioId] of [["landscape", 320, 180, 1920, 1080, "16:9"], ["1:1", 320, 320, 1920, 1920, "1:1"], ["portrait", 180, 320, 1080, 1920, "9:16"]]) {
  sandbox.window.setAspectMode(modeArg);
  const sdiag = sandbox.window.getSeatingVisualDiagnostics(true);
  assert.equal(sdiag.tables.length, 6, `Expected 6 seating tables in ${ratioId}`);
  assert.equal(new Set(sdiag.tables.map((t) => t.guestPairId)).size, 6, `Expected 6 distinct guest pairs in ${ratioId}`);
  assert.equal(new Set(sdiag.tables.map((t) => t.courseKey)).size, 6, `Expected 6 distinct plated courses in ${ratioId}`);
  for (let i = 0; i < sdiag.labels.length; i++) {
    const a = sdiag.labels[i];
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= dw && a.y + a.h <= dh, `Seating label clipped in ${ratioId}: ${a.text}`);
    for (let j = i + 1; j < sdiag.labels.length; j++) {
      const b = sdiag.labels[j];
      const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlaps, false, `Seating labels overlapped in ${ratioId}: ${a.text} vs ${b.text}`);
    }
  }
}
sandbox.window.setAspectMode("landscape");

assert.equal(typeof sandbox.window.parseWizardFeatures, "function");
assert.equal(typeof sandbox.window.planWizardTickets, "function");
assert.equal(typeof sandbox.window.formatTicketApprovalSummary, "function");

const messyPreppedFeatures = [
  "Goal: Goal: Home screen should give any important updates.",
  "Scope: Internship manager; Tailor resume to job descriptions",
  "Guardrails: Fix the root cause directly. Do not add zero-delay timer hacks.",
  "Acceptance Criteria:",
  "- Reproducible steps and exact expected result are confirmed before editing.",
  "- Empty or missing input returns a clear validation message without crashing.",
  "- Invalid or boundary values clamp safely with zero NaN or corrupted state.",
  "- Existing passing behavior remains intact.",
  "Verification: Create/update runnable test file(s) in test/, run [npm run test].",
  "Circuit Breaker: If verification fails 3 times in a row, revert broken changes.",
  "Human Review: Pause for human review with test results and summary."
].join("\n");

const parsedClean = sandbox.window.parseWizardFeatures(messyPreppedFeatures);
assert.equal(parsedClean.length, 3, `Expected 3 real features, got ${JSON.stringify(parsedClean)}`);
assert.equal(parsedClean.some((f) => /acceptance criteria|guardrails|circuit breaker|existing passing behavior/i.test(f)), false);
assert.equal(parsedClean.some((f) => /^goal:\s*goal:/i.test(f)), false);

const planned = sandbox.window.planWizardTickets({
  rawName: "Internship Dashboard",
  rawIdea: "Goal: Build a dashboard that scrapes internships and tracks applications.\nScope: Manage applications automatically.\nGuardrails: Fix root causes directly.",
  projectIdea: "Type: Web app. Build a dashboard that scrapes internships and tracks applications.",
  rawFeatures: "Home screen updates\nResume tailoring\nHuman verification handoff",
  constraints: "Simple UI",
  autoKick: true
});
assert.equal(planned.length, 4, `Expected 1 initial project ticket + 3 feature tickets, got ${planned.length}`);
assert.equal(planned[0].kind, "project");
assert.ok(planned[0].title.includes("Internship Dashboard"));
assert.equal(planned[1].kind, "feature");
assert.equal(planned[1].title, "Home screen updates");
assert.equal(planned[2].title, "Resume tailoring");
assert.equal(planned[3].title, "Human verification handoff");

const revSummary = sandbox.window.formatTicketApprovalSummary({
  status: "HUMAN_REVIEW",
  outputs: { builder: "Added CSV export button and handler" },
  testResults: [{ ok: true }, { ok: true }]
});
assert.ok(revSummary.includes("Tests 2/2 passed"));
assert.ok(revSummary.includes("Added CSV export"));

const permSummary = sandbox.window.formatTicketApprovalSummary({
  status: "APPROVAL_NEEDED",
  approvalDetail: "Run command `npm run test` (outside sandbox)"
});
assert.ok(permSummary.includes("npm run test"));

assert.equal(/id="q-human-review"[^>]*checked/i.test(html), false, "Quick create manual review checkbox should default unchecked");
assert.equal(/id="t-human-review"[^>]*checked/i.test(html), false, "Full ticket manual review checkbox should default unchecked");
assert.equal(/id="wz-constraints"/i.test(html), false, "Removed redundant 'What should done look like' input from wizard");
assert.equal(planned[1].comment, "", "Feature tickets must not duplicate description text into comments");
assert.equal(planned[1].description.includes(planned[1].title), false, "Feature ticket description should not duplicate title verbatim");
assert.ok(html.includes('id="view-rules"') && html.includes('id="rules-editor"'), "Production Rules view missing");
assert.ok(html.includes('id="btn-toggle-autorun"'), "Auto-run queue toggle missing");
assert.ok(html.includes("COMING SOON · WORK IN PROGRESS"), "Overnight WIP / Coming Soon banner missing");

console.log("Runtime verification passed (6 aspect ratios: 16:9, 16:10, 21:9, 4:3, 1:1, 9:16; crisp 6x pixels; high-DPI clamped labels; exact hover hit-testing; tickets; seating; wizard; approvals; rules; auto-run).");

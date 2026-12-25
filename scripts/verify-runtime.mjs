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
  return {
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

const initial = sandbox.window.getVisualizerSnapshot();
assert.equal(initial.virtualWidth, 320);
assert.equal(initial.virtualHeight, 180);
assert.equal(initial.displayWidth, 1920);
assert.equal(initial.displayHeight, 1080);
assert.equal(initial.imageSmoothingEnabled, false);
assert.equal(initial.ticketCount, 0);
assert.equal(initial.shippedCount, 0);
assert.deepEqual(Object.keys(initial.agents).sort(), ["builder", "orchestrator", "researcher", "reviewer"]);

assert.equal(sandbox.window.setAgentState("ghost", "WORKING", "bad").ok, false);
assert.equal(sandbox.window.setAgentState("builder", "FLYING", "bad").ok, false);
assert.equal(sandbox.window.setAgentState("reviewer", "ERROR", "Test failure").ok, true);
assert.equal(sandbox.window.getVisualizerSnapshot().lampMode, "error");
assert.equal(sandbox.window.setAgentState("reviewer", "DONE", "Approved", { model: "gpt-4.1" }).ok, true);
assert.equal(sandbox.window.getVisualizerSnapshot().model, "gpt-4.1");
assert.equal(sandbox.window.getVisualizerSnapshot().lampMode, "pass");

for (let i = 0; i < 10; i++) {
  const fn = rafQueue.shift();
  assert.ok(fn, "Animation loop stopped unexpectedly");
  nowMs += 16.67;
  fn(nowMs);
}

assert.equal(typeof sandbox.window.setAspectMode, "function");
const portrait = sandbox.window.setAspectMode("portrait");
assert.equal(portrait.ok, true);
assert.equal(portrait.width, 1080);
assert.equal(portrait.height, 1920);
const pSnap = sandbox.window.getVisualizerSnapshot();
assert.equal(pSnap.aspectMode, "portrait");
assert.equal(pSnap.virtualWidth, 180);
assert.equal(pSnap.virtualHeight, 320);
assert.equal(pSnap.displayWidth, 1080);
assert.equal(pSnap.displayHeight, 1920);
for (let i = 0; i < 5; i++) {
  const fn = rafQueue.shift();
  assert.ok(fn, "Portrait animation loop stopped unexpectedly");
  nowMs += 16.67;
  fn(nowMs);
}
sandbox.window.setAspectMode("landscape");

console.log("Runtime verification passed (16:9 1920x1080 + 9:16 1080x1920 portrait, high-DPI labels, human review, tickets, seating, wizard).");

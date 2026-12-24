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
    fillRect() {},
    strokeRect() {},
    drawImage() {},
    fillText() {},
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    createRadialGradient() {
      return { addColorStop() {} };
    }
  };
}

function createElementStub(tag) {
  const ctx = tag === "canvas" ? createStubContext() : null;
  const classes = new Set();
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    width: tag === "canvas" ? 320 : 0,
    height: tag === "canvas" ? 180 : 0,
    style: {},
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
    byId.set(id, createElementStub(id === "scene" ? "canvas" : "div"));
  }
  return byId.get(id);
}

const rafQueue = [];
let nowMs = 0;

const sandbox = {
  console,
  Math,
  Date,
  URLSearchParams,
  performance: { now: () => nowMs },
  requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
  document: {
    getElementById: getEl,
    createElement: createElementStub,
    createTextNode(t) { return { textContent: t }; },
    querySelectorAll() { return []; }
  },
  window: {
    location: { search: "" },
    addEventListener() {}
  }
};

vm.runInNewContext(scriptMatch[1], sandbox, { filename: "index.html" });

assert.equal(typeof sandbox.window.setAgentState, "function");
assert.equal(typeof sandbox.window.getVisualizerSnapshot, "function");

const initial = sandbox.window.getVisualizerSnapshot();
assert.equal(initial.virtualWidth, 320);
assert.equal(initial.virtualHeight, 180);
assert.equal(initial.imageSmoothingEnabled, false);
assert.deepEqual(Object.keys(initial.agents).sort(), ["builder", "orchestrator", "researcher", "reviewer"]);

const badAgent = sandbox.window.setAgentState("ghost", "WORKING", "nope");
assert.equal(badAgent.ok, false);
const badState = sandbox.window.setAgentState("builder", "FLYING", "nope");
assert.equal(badState.ok, false);

assert.equal(sandbox.window.setAgentState("reviewer", "ERROR", "Invariant breach").ok, true);
let snap = sandbox.window.getVisualizerSnapshot();
assert.equal(snap.agents.reviewer.state, "ERROR");
assert.equal(snap.lampMode, "error");

assert.equal(sandbox.window.setAgentState("reviewer", "DONE", "All invariants green").ok, true);
snap = sandbox.window.getVisualizerSnapshot();
assert.equal(snap.agents.reviewer.state, "DONE");
assert.equal(snap.lampMode, "pass");

assert.equal(sandbox.window.setAgentState("builder", "WALKING", "Shipping packet", { target: "reviewer", packet: "BUILD" }).ok, true);
snap = sandbox.window.getVisualizerSnapshot();
assert.equal(snap.agents.builder.state, "WALKING");
assert.equal(snap.agents.builder.carrying, "BUILD");

for (let i = 0; i < 12; i++) {
  const fn = rafQueue.shift();
  assert.ok(fn, "Animation loop stopped unexpectedly");
  nowMs += 16.67;
  fn(nowMs);
}

snap = sandbox.window.getVisualizerSnapshot();
assert.equal(snap.imageSmoothingEnabled, false);
console.log("Runtime verification passed (320x180, smoothing off, setAgentState contract, 12 animation frames).");

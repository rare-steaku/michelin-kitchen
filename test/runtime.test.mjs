import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";

test("runtime UI verification passes across all aspect ratios and controls", () => {
  const out = execFileSync(process.execPath, [path.join(process.cwd(), "scripts", "verify-runtime.mjs")], {
    cwd: process.cwd(),
    encoding: "utf8"
  });
  assert.match(out, /Runtime verification passed/);
});

test("context token formatting and rotation UI controls exist in index.html", () => {
  const html = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const byId = new Map();
  const makeEl = (tag) => {
    const classes = new Set();
    const ctx = tag === "canvas" ? { imageSmoothingEnabled: true, fillRect() {}, strokeRect() {}, drawImage() {}, fillText() {}, measureText: () => ({ width: 10 }), save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, ellipse() {}, fill() {}, stroke() {}, rect() {}, clip() {}, createRadialGradient: () => ({ addColorStop() {} }) } : null;
    const el = { tagName: tag.toUpperCase(), width: 960, height: 540, style: {}, value: "", checked: false, children: [], textContent: "", classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) }, getContext: () => ctx, addEventListener() {}, appendChild(c) { this.children.push(c); }, removeChild() {}, get firstChild() { return this.children[0] || null; }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }), getAttribute: () => null, setAttribute() {} };
    if (ctx) ctx.canvas = el;
    return el;
  };
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    URLSearchParams,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    document: { getElementById: (id) => (byId.has(id) ? byId.get(id) : byId.set(id, makeEl(id === "scene" || id === "seating-canvas" ? "canvas" : "div")).get(id)), createElement: makeEl, createTextNode: (t) => ({ textContent: t }), addEventListener() {}, querySelectorAll: () => [] },
    window: { location: { search: "", protocol: "file:" }, addEventListener() {}, open() {} }
  };
  vm.runInNewContext(scriptMatch[1], sandbox, { filename: "index.html" });
  assert.equal(sandbox.window.formatContextTokenLabel(0), "0 tok");
  assert.equal(sandbox.window.formatContextTokenLabel(480), "480 tok");
  assert.equal(sandbox.window.formatContextTokenLabel(12400), "~12k tok");
  assert.equal(sandbox.window.formatContextTokenLabel(-50), "0 tok");
  assert.ok(html.includes('id="s-auto-rotate"'));
  assert.ok(html.includes('id="s-max-context"'));
  assert.ok(html.includes('id="wz-auto-rotate"'));
});

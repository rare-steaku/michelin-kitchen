import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { formatAuditSummaryForPrompt, getLatestAudit, runProductSelfAudit } from "../src/main/product-auditor.mjs";
import { appendLearnedRule, readProductionRules } from "../src/main/production-rules.mjs";

test("runProductSelfAudit detects UX, wiring, security, and workflow gaps in a flawed repo", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kd-audit-flawed-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "index.html"),
    `<!doctype html><html><head><style>body{color:#fff;}</style></head><body>
      <form>
        <label>Tell it what to do</label>
        <input type="file" id="u">
        <button>Prep for AI</button>
        <button>Prep for AI</button>
      </form>
      <table><tr><td>A</td></tr></table>
      <script>fetch("/api/nonexistent-endpoint");</script>
    </body></html>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "src", "server.mjs"),
    `export const route = "/api/health";`,
    "utf8"
  );

  const report = await runProductSelfAudit(tmp);
  assert.equal(report.ok, true);
  assert.ok(report.score < 80, `Expected flawed repo to score < 80, got ${report.score}`);
  const titles = report.findings.map((f) => f.title).join("\n");
  assert.match(titles, /Vague or overly narrow input label wording/i);
  assert.match(titles, /Duplicate button label/i);
  assert.match(titles, /Unstyled native file upload input/i);
  assert.match(titles, /Data table missing horizontal scroll container/i);
  assert.match(titles, /Frontend fetches unmatched backend route \/api\/nonexistent-endpoint/i);
  assert.match(titles, /No responsive @media breakpoints/i);
  assert.match(titles, /No automated test files/i);
  assert.match(titles, /Missing \.gitignore/i);

  const promptSummary = formatAuditSummaryForPrompt(report);
  assert.match(promptSummary, /Latest Self-Audit Score:/);
  assert.equal(getLatestAudit(tmp).score, report.score);
});

test("appendLearnedRule persists permanent guardrails cleanly and deduplicates repeats", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kd-learn-rule-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const r1 = appendLearnedRule(tmp, "Always verify table overflow at 390px mobile width", "UI / Visual Polish");
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);

  const r2 = appendLearnedRule(tmp, "Always verify table overflow at 390px mobile width", "UI / Visual Polish");
  assert.equal(r2.ok, true);
  assert.equal(r2.duplicate, true);

  const doc = readProductionRules(tmp);
  assert.equal(doc.exists, true);
  assert.match(doc.content, /## 6\. Learned Guardrails/);
  assert.match(doc.content, /\*\*\[UI \/ Visual Polish\]\*\* Always verify table overflow at 390px mobile width/);
});

test("runProductSelfAudit detects low-craft canvas graphics, empty gutters, and busy cluttered UIs", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kd-audit-graphics-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "src", "hq-canvas.mjs"),
    `export const css = \`
      .hq-stage { aspect-ratio: 16 / 9; max-height: 360px; }
      canvas#hq-floor-canvas { object-fit: contain; width: 100%; height: 100%; }
      .hq-station-strip { display: grid; }
    \`;
    export const html = \`<section class="hq-shell"><div class="hq-world-switcher"><button data-hq-world="arcade">Arcade</button></div><canvas id="hq-floor-canvas"></canvas><div class="hq-station-strip"></div></section>\`;
    export function draw(c) {
      const ctx = c.getContext("2d");
      ctx.fillRect(0,0,10,10); ctx.fillRect(1,1,10,10); ctx.fillRect(2,2,10,10);
      ctx.fillRect(3,3,10,10); ctx.fillRect(4,4,10,10); ctx.fillRect(5,5,10,10);
      ctx.fillRect(6,6,10,10); ctx.fillRect(7,7,10,10); ctx.fillRect(8,8,10,10);
      ctx.fillRect(9,9,10,10); ctx.fillRect(10,10,10,10); ctx.fillRect(11,11,10,10);
    }`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "src", "ui.mjs"),
    `export const page = \`<style>.health-meta-line{text-overflow:ellipsis;white-space:nowrap;overflow:hidden;}</style>
    <header>
      <select id="pixel-palette-select"></select>
      <div class="quota-wrap"></div>
      <div class="quota-wrap"></div>
      <button class="health-badge-btn"><span class="health-meta-line">Data: .data · Scraper · Auto</span></button>
      <button>A</button><button>B</button><button>C</button><button>D</button><button>E</button>
    </header>
    <main>
      <section class="hq-shell"></section>
      <section class="kpi-grid" id="kpi-grid"></section>
      <nav class="tabs">
        <button class="tab-btn">1</button><button class="tab-btn">2</button><button class="tab-btn">3</button>
        <button class="tab-btn">4</button><button class="tab-btn">5</button><button class="tab-btn">6</button>
      </nav>
    </main>\`;`,
    "utf8"
  );

  const report = await runProductSelfAudit(tmp);
  assert.equal(report.ok, true);
  const gfxDim = report.dimensions.find((d) => d.id === "graphics-hierarchy");
  assert.ok(gfxDim, "Expected graphics-hierarchy dimension in report");
  assert.ok(gfxDim.score < 50, `Expected cluttered low-craft UI to score < 50 on graphics-hierarchy, got ${gfxDim.score}`);
  const ids = report.findings.map((f) => f.id).join("\n");
  assert.match(ids, /canvas-letterbox-gutters/);
  assert.match(ids, /low-craft-canvas-graphics/);
  assert.match(ids, /busy-header-overload/);
  assert.match(ids, /duplicate-theme-switcher/);
  assert.match(ids, /busy-above-fold-stack/);
  assert.match(ids, /clipped-header-telemetry/);

  const selfReport = await runProductSelfAudit(process.cwd());
  const selfGfx = selfReport.dimensions.find((d) => d.id === "graphics-hierarchy");
  assert.equal(selfGfx.score, 100, `Kitchen Dashboard itself should score 100 on graphics-hierarchy, got ${selfGfx.score}: ${JSON.stringify(selfReport.findings.filter((f) => f.dimension === "graphics-hierarchy"))}`);
});

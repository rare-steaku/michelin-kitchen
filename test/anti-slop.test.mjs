import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  buildDesignMdContent,
  compactDesignSpec,
  DESIGN_PRESETS,
  ensureDesignSpecFile,
  isFoundationTicket,
  isUiRelatedTicket,
  readDesignSpec,
  saveDesignSpec,
  scanAntiSlopText,
  scanRepoAntiSlop
} from "../src/main/anti-slop.mjs";
import { buildTicketPrompt, compactProductionRules } from "../src/main/antigravity-bridge.mjs";
import { DEFAULT_PRODUCTION_RULES } from "../src/main/production-rules.mjs";
import { collectCombinedSkillContext } from "../src/main/skill-manager.mjs";
import { createDefaultConfig } from "../src/shared/protocol.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("DESIGN_PRESETS exposes 6 distinct non-slop visual directions and builds clean DESIGN.md", () => {
  assert.equal(DESIGN_PRESETS.length, 6);
  const ids = new Set(DESIGN_PRESETS.map((p) => p.id));
  assert.equal(ids.size, 6);
  const md = buildDesignMdContent({
    projectName: "Greenhouse Tracker",
    presetId: "botanical-craft",
    projectIdea: "Track watering schedules and soil humidity."
  });
  assert.match(md, /Greenhouse Tracker/);
  assert.match(md, /Botanical Greenhouse/);
  assert.match(md, /#3f7d52/);
  assert.match(md, /Anti-Slop Ban List/);
  const compact = compactDesignSpec(md, 400);
  assert.ok(compact.length <= 460);
  assert.match(compact, /Botanical Greenhouse/);
});

test("DESIGN.md lifecycle ensures, reads, saves, and validates empty input", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-antislop-design-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const initial = readDesignSpec(dir);
  assert.equal(initial.exists, false);
  assert.equal(initial.isDefault, true);

  const ensured1 = ensureDesignSpecFile(dir, { projectName: "Sample", presetId: "editorial-paper" });
  assert.equal(ensured1.created, true);
  const ensured2 = ensureDesignSpecFile(dir, { projectName: "Other", presetId: "swiss-minimal" });
  assert.equal(ensured2.created, false);

  const readBack = readDesignSpec(dir);
  assert.equal(readBack.exists, true);
  assert.match(readBack.content, /Warm Editorial Paper/);

  assert.equal(saveDesignSpec(dir, "   ").ok, false);
  const saved = saveDesignSpec(dir, "# DESIGN.md — Custom\n- Accent: `#123456`");
  assert.equal(saved.ok, true);
  assert.match(readDesignSpec(dir).content, /#123456/);
});

test("isFoundationTicket detects first-iteration, Ticket 1, explicit flag, and foundation keywords", () => {
  assert.equal(isFoundationTicket({ id: "TKT-009", title: "Small label tweak" }, { shipped: [] }), true);
  assert.equal(isFoundationTicket({ id: "TKT-001", title: "Setup" }, { shipped: [{ id: "TKT-000" }] }), true);
  assert.equal(isFoundationTicket({ id: "TKT-010", title: "Add button", foundation: true }, { shipped: [{ id: "TKT-001" }] }), true);
  assert.equal(isFoundationTicket({ id: "TKT-010", title: "Build design system tokens" }, { shipped: [{ id: "TKT-001" }] }), true);
  assert.equal(isFoundationTicket({ id: "TKT-010", title: "Fix typo in footer" }, { shipped: [{ id: "TKT-001" }] }), false);
});

test("scanAntiSlopText flags every slop pattern and passes clean markup", () => {
  const clean = "<style>.card{background:#191c24;border:1px solid #2a2f3d;}</style><h1>Inventory Ledger</h1><button>Save item</button>";
  assert.equal(scanAntiSlopText(clean, "clean.html").length, 0);

  const badGradient = ".hero{background:linear-gradient(135deg, #7c3aed, #22d3ee);}";
  assert.ok(scanAntiSlopText(badGradient, "grad.css").some((f) => f.rule === "slop-purple-cyan-gradient"));

  const badText = ".title{background-clip:text;-webkit-text-fill-color:transparent;}";
  assert.ok(scanAntiSlopText(badText, "txt.css").some((f) => f.rule === "slop-gradient-text"));

  const badCopy = "<h1>My Project</h1><p>Lorem ipsum dolor sit amet.</p>";
  assert.ok(scanAntiSlopText(badCopy, "copy.html").some((f) => f.rule === "slop-placeholder-copy"));

  const badEmoji = `<button>Launch \u{1F680}</button>`;
  assert.ok(scanAntiSlopText(badEmoji, "btn.html").some((f) => f.rule === "slop-emoji-chrome"));

  const badGlow = ".a{box-shadow:0 0 30px #fff;}.b{box-shadow:0 0 40px #fff;}.c{box-shadow:0 0 50px #fff;}.d{box-shadow:0 0 60px #fff;}";
  assert.ok(scanAntiSlopText(badGlow, "glow.css").some((f) => f.rule === "slop-neon-glow-spam"));

  const badDead = "<button onClick={() => {}}>A</button><button onClick={() => {}}>B</button>";
  assert.ok(scanAntiSlopText(badDead, "dead.jsx").some((f) => f.rule === "slop-dead-button"));
});

test("scanRepoAntiSlop reports 0 blocking findings on Kitchen Dashboard itself", () => {
  const res = scanRepoAntiSlop(ROOT);
  assert.equal(res.ok, true);
  assert.equal(res.blockingCount, 0);
  assert.equal(res.totalFindings, 0);
});

test("rules and compact skill pointers stay strictly inside dispatch token budgets with zero truncation", () => {
  const compacted = compactProductionRules(DEFAULT_PRODUCTION_RULES, 1600);
  assert.ok(compacted.length <= 1600);
  assert.equal(compacted.includes("See PRODUCTION_RULES.md for full rules."), false);
  assert.match(compacted, /Functional Walkthrough/);
  assert.match(compacted, /Smart Auto-Approve/);
  assert.match(compacted, /Anti-Slop/i);

  const skillsCompact = collectCombinedSkillContext(
    { id: "TKT-001", title: "Build dashboard UI", description: "Create clean layout and tests" },
    { shipped: [], config: { autoMatchSkills: true } },
    undefined,
    { compactPointers: true }
  );
  assert.ok(skillsCompact.ids.length <= 4);
  assert.ok(skillsCompact.combinedPrompt.length <= 1000);
  assert.equal(skillsCompact.combinedPrompt.includes(ROOT), false);

  const trivialSkills = collectCombinedSkillContext(
    { id: "TKT-005", title: "Fix typo in README", description: "Copy tweak" },
    { shipped: [{ id: "TKT-001" }], config: { autoMatchSkills: true } },
    undefined,
    { compactPointers: true, maxSkills: 2 }
  );
  assert.ok(trivialSkills.ids.length <= 2);
});

test("token-efficiency flow orders static cacheable prefix first, gates DESIGN.md to UI/foundation, and enables right-sizing by default", () => {
  assert.equal(createDefaultConfig().autoRightSizeModel, true);
  assert.equal(isUiRelatedTicket({ title: "Polish dashboard CSS layout" }), true);
  assert.equal(isUiRelatedTicket({ title: "Fix git worktree merge race", description: "Backend unit test" }), false);

  const baseProject = {
    id: "proj-cache",
    repoPath: "/repo/demo",
    config: { projectIdea: "Inventory tracker", autonomyMode: "balanced", endToEndBuild: true, tests: [] }
  };
  const p1 = buildTicketPrompt({
    project: baseProject,
    ticket: { id: "TKT-002", title: "Add CSV parser", description: "Parse rows safely", comments: [] },
    runToken: "tok-aaa",
    thinkingLevel: "low",
    productionRules: DEFAULT_PRODUCTION_RULES
  });
  const p2 = buildTicketPrompt({
    project: baseProject,
    ticket: { id: "TKT-003", title: "Add JSON export", description: "Serialize items", comments: [] },
    runToken: "tok-bbb",
    thinkingLevel: "medium",
    productionRules: DEFAULT_PRODUCTION_RULES
  });
  assert.ok(p1.indexOf("PRODUCTION_RULES.md") < p1.indexOf("Execute ticket"));
  assert.ok(p1.indexOf("KITCHEN_DONE:") < p1.indexOf("Execute ticket"));
  assert.ok(p1.indexOf("Execute ticket") < p1.indexOf("Run Reference:"));
  let sharedPrefix = 0;
  while (sharedPrefix < p1.length && sharedPrefix < p2.length && p1[sharedPrefix] === p2[sharedPrefix]) {
    sharedPrefix += 1;
  }
  assert.ok(sharedPrefix > 1500);
});

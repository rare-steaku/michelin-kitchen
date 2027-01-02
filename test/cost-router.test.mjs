import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MODEL_PRICING_PER_1M,
  checkBudgetStatus,
  estimateTicketCost,
  recommendModelForTicket,
  resolveModelPricing,
  summarizeProjectEconomics
} from "../src/main/cost-router.mjs";

describe("MODEL_PRICING_PER_1M and resolveModelPricing", () => {
  test("contains all required frozen model entries", () => {
    assert.equal(Object.isFrozen(MODEL_PRICING_PER_1M), true);
    const required = [
      "Gemini Helium (XHigh)",
      "Gemini Helium (High)",
      "Gemini Helium (Medium)",
      "Gemini Helium (Low)",
      "Gemini Hydrogen (XHigh)",
      "Gemini Hydrogen (High)",
      "Gemini Hydrogen (Medium)",
      "Gemini Hydrogen (Low)",
      "gemini-4-carbon-high",
      "gemini-4-neon-high",
      "flash",
      "flash_lite",
      "pro",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-2.0-flash",
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-4.1-nano",
      "o3",
      "o4-mini",
      "gpt-4o",
      "gpt-4o-mini",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-opus-4-20250514",
      "claude-sonnet-4-20250514",
      "claude-3-7-sonnet-latest",
      "claude-3-5-haiku-latest",
      "simulation-v1",
      "demo",
      "ollama",
      "claude-cli"
    ];
    for (const model of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(MODEL_PRICING_PER_1M, model), `missing ${model}`);
      const entry = MODEL_PRICING_PER_1M[model];
      assert.equal(Object.isFrozen(entry), true, `${model} entry should be frozen`);
      assert.equal(typeof entry.input, "number");
      assert.equal(typeof entry.cacheRead, "number");
      assert.equal(typeof entry.output, "number");
      assert.equal(typeof entry.tier, "string");
    }
    for (const local of ["simulation-v1", "demo", "ollama", "claude-cli"]) {
      assert.deepEqual(MODEL_PRICING_PER_1M[local], { input: 0, cacheRead: 0, output: 0, tier: "local" });
    }
  });

  test("resolves exact, case-insensitive, substring fuzzy, local, and default cloud pricing", () => {
    assert.deepEqual(resolveModelPricing("gpt-4.1"), MODEL_PRICING_PER_1M["gpt-4.1"]);
    assert.deepEqual(resolveModelPricing("GEMINI HELIUM (HIGH)"), MODEL_PRICING_PER_1M["Gemini Helium (High)"]);
    assert.deepEqual(resolveModelPricing("openai/gpt-4.1-nano-2025-04-14"), MODEL_PRICING_PER_1M["gpt-4.1-nano"]);
    assert.deepEqual(resolveModelPricing("google/gemini-2.5-flash-lite-preview"), MODEL_PRICING_PER_1M["gemini-2.5-flash-lite"]);
    assert.deepEqual(resolveModelPricing("vertex-pro-v2"), MODEL_PRICING_PER_1M.pro);
    assert.deepEqual(resolveModelPricing("my-production-model"), { input: 1.0, cacheRead: 0.2, output: 4.0, tier: "standard" });
    assert.deepEqual(resolveModelPricing("unknown-cloud-x9"), { input: 1.0, cacheRead: 0.2, output: 4.0, tier: "standard" });
    assert.deepEqual(resolveModelPricing(""), { input: 1.0, cacheRead: 0.2, output: 4.0, tier: "standard" });
    for (const local of ["llama3.3:70b", "qwen2.5-coder:32b", "deepseek-r1:14b", "mistral-nemo", "gemma3:12b", "custom-local", "my-demo-bot", "simulation-v2"]) {
      assert.deepEqual(resolveModelPricing(local), { input: 0, cacheRead: 0, output: 0, tier: "local" }, local);
    }
  });
});

describe("estimateTicketCost", () => {
  test("computes explicit token breakdown and cache savings accurately", () => {
    const result = estimateTicketCost({
      model: "claude-sonnet-4-20250514",
      inputTokens: 200000,
      cacheReadTokens: 800000,
      outputTokens: 100000,
      turnCount: 5
    });
    assert.equal(result.model, "claude-sonnet-4-20250514");
    assert.equal(result.pricingTier, "standard");
    assert.equal(result.totalTokens, 1100000);
    assert.equal(result.estimatedCostUsd, 2.34);
    assert.equal(result.uncachedCostUsd, 4.5);
    assert.equal(result.cacheSavingsUsd, 2.16);
    assert.equal(result.costPerTurnUsd, 0.468);
  });

  test("falls back to cumulativeTokens with 6% output and cacheHitRate split", () => {
    const result = estimateTicketCost({
      model: "gpt-4.1",
      cumulativeTokens: 1000000,
      cacheHitRate: 50,
      turnCount: 4
    });
    assert.equal(result.totalTokens, 1000000);
    assert.equal(result.uncachedCostUsd, 2.36);
    assert.equal(result.estimatedCostUsd, 1.655);
    assert.equal(result.cacheSavingsUsd, 0.705);
    assert.equal(result.costPerTurnUsd, 0.4138);
  });

  test("safely clamps NaN, Infinity, negative numbers, and out-of-range cacheHitRate", () => {
    const zeroed = estimateTicketCost({
      model: "gpt-4.1",
      inputTokens: Number.NaN,
      cacheReadTokens: -5000,
      outputTokens: Number.POSITIVE_INFINITY,
      cumulativeTokens: -100,
      cacheHitRate: 250,
      turnCount: Number.NaN
    });
    assert.equal(zeroed.totalTokens, 0);
    assert.equal(zeroed.estimatedCostUsd, 0);
    assert.equal(zeroed.uncachedCostUsd, 0);
    assert.equal(zeroed.cacheSavingsUsd, 0);
    assert.equal(zeroed.costPerTurnUsd, 0);

    const clampedHit = estimateTicketCost({
      model: "gpt-4.1",
      cumulativeTokens: 1000000,
      cacheHitRate: 180,
      turnCount: 0
    });
    assert.equal(clampedHit.estimatedCostUsd, 0.95);
    assert.equal(clampedHit.costPerTurnUsd, 0);

    const negativeHit = estimateTicketCost({
      model: "gpt-4.1",
      cumulativeTokens: 1000000,
      cacheHitRate: -40
    });
    assert.equal(negativeHit.estimatedCostUsd, 2.36);
    assert.equal(negativeHit.cacheSavingsUsd, 0);
  });

  test("handles empty input and local models with zero cost", () => {
    const empty = estimateTicketCost();
    assert.equal(empty.estimatedCostUsd, 0);
    assert.equal(empty.totalTokens, 0);

    const local = estimateTicketCost({
      model: "simulation-v1",
      cumulativeTokens: 500000,
      cacheHitRate: 70,
      turnCount: 10
    });
    assert.equal(local.pricingTier, "local");
    assert.equal(local.estimatedCostUsd, 0);
    assert.equal(local.uncachedCostUsd, 0);
    assert.equal(local.cacheSavingsUsd, 0);
    assert.equal(local.costPerTurnUsd, 0);
    assert.equal(local.totalTokens, 500000);
  });
});

describe("checkBudgetStatus", () => {
  test("reports ok when strictly under 80% of both caps", () => {
    const status = checkBudgetStatus({
      ticketCostUsd: 2.5,
      sessionCostUsd: 10,
      maxTicketBudgetUsd: 5,
      maxSessionBudgetUsd: 25
    });
    assert.equal(status.ok, true);
    assert.equal(status.warn, false);
    assert.equal(status.exceeded, false);
    assert.equal(status.ticketExceeded, false);
    assert.equal(status.sessionExceeded, false);
    assert.equal(status.ticketPct, 50);
    assert.equal(status.sessionPct, 40);
  });

  test("warns at 80% threshold for ticket or session cap", () => {
    const ticketWarn = checkBudgetStatus({
      ticketCostUsd: 4,
      sessionCostUsd: 4,
      maxTicketBudgetUsd: 5,
      maxSessionBudgetUsd: 25
    });
    assert.equal(ticketWarn.ok, true);
    assert.equal(ticketWarn.warn, true);
    assert.equal(ticketWarn.exceeded, false);
    assert.equal(ticketWarn.ticketPct, 80);

    const sessionWarn = checkBudgetStatus({
      ticketCostUsd: 1,
      sessionCostUsd: 20,
      maxTicketBudgetUsd: 5,
      maxSessionBudgetUsd: 25
    });
    assert.equal(sessionWarn.ok, true);
    assert.equal(sessionWarn.warn, true);
    assert.equal(sessionWarn.exceeded, false);
    assert.equal(sessionWarn.sessionPct, 80);
  });

  test("exceeds at 100% threshold and distinguishes ticket vs session caps", () => {
    const ticketOver = checkBudgetStatus({ ticketCostUsd: 5, sessionCostUsd: 5 });
    assert.equal(ticketOver.ok, false);
    assert.equal(ticketOver.warn, false);
    assert.equal(ticketOver.exceeded, true);
    assert.equal(ticketOver.ticketExceeded, true);
    assert.equal(ticketOver.sessionExceeded, false);
    assert.equal(ticketOver.ticketPct, 100);

    const sessionOver = checkBudgetStatus({ ticketCostUsd: 1, sessionCostUsd: 30 });
    assert.equal(sessionOver.ok, false);
    assert.equal(sessionOver.warn, false);
    assert.equal(sessionOver.exceeded, true);
    assert.equal(sessionOver.ticketExceeded, false);
    assert.equal(sessionOver.sessionExceeded, true);
    assert.equal(sessionOver.sessionPct, 120);

    const bothOver = checkBudgetStatus({ ticketCostUsd: 6, sessionCostUsd: 26 });
    assert.equal(bothOver.ok, false);
    assert.equal(bothOver.ticketExceeded, true);
    assert.equal(bothOver.sessionExceeded, true);
    assert.match(bothOver.reason, /Ticket budget.*session budget/i);
  });

  test("disables caps when set to 0 or negative and guards NaN", () => {
    const disabled = checkBudgetStatus({
      ticketCostUsd: 999,
      sessionCostUsd: 999,
      maxTicketBudgetUsd: 0,
      maxSessionBudgetUsd: 0
    });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.warn, false);
    assert.equal(disabled.exceeded, false);
    assert.equal(disabled.ticketPct, 0);
    assert.equal(disabled.sessionPct, 0);
    assert.equal(disabled.reason, "Budget caps disabled");

    const oneDisabled = checkBudgetStatus({
      ticketCostUsd: 999,
      sessionCostUsd: 10,
      maxTicketBudgetUsd: -5,
      maxSessionBudgetUsd: 25
    });
    assert.equal(oneDisabled.ok, true);
    assert.equal(oneDisabled.ticketExceeded, false);
    assert.equal(oneDisabled.sessionPct, 40);

    const nanSafe = checkBudgetStatus({
      ticketCostUsd: Number.NaN,
      sessionCostUsd: Number.NaN,
      maxTicketBudgetUsd: Number.NaN,
      maxSessionBudgetUsd: Number.NaN
    });
    assert.equal(nanSafe.ok, true);
    assert.equal(nanSafe.ticketPct, 0);
    assert.equal(nanSafe.sessionPct, 0);
  });
});

describe("recommendModelForTicket", () => {
  const trivialTicket = { title: "Fix typo in tooltip label", description: "Adjust spacing and copy" };
  const standardTicket = { title: "Add export modal button", description: "Download CSV from dashboard table", tests: ["a", "b"] };
  const complexKeywordTicket = { title: "Refactor auth token migration", description: "Harden security and database schema" };
  const complexPriorityTicket = { title: "Fix typo in banner", priority: "URGENT" };
  const complexReviewTicket = { title: "Update button color", requireHumanReview: true };
  const complexTestsTicket = { title: "Minor helper update", tests: ["1", "2", "3", "4", "5", "6"] };

  test("classifies all 3 complexity tiers deterministically across providers", () => {
    const expectations = [
      ["antigravity", "flash_lite", "flash", "Gemini Helium (High)"],
      ["openai", "gpt-4.1-nano", "gpt-4.1-mini", "gpt-4.1"],
      ["anthropic", "claude-3-5-haiku-latest", "claude-sonnet-4-20250514", "claude-opus-4-20250514"],
      ["gemini", "gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro"]
    ];

    for (const [provider, trivialModel, standardModel, complexModel] of expectations) {
      const t = recommendModelForTicket({ ticket: trivialTicket, provider });
      assert.equal(t.complexity, "trivial");
      assert.equal(t.recommendedModel, trivialModel);
      assert.equal(t.thinkingLevel, "low");

      const s = recommendModelForTicket({ ticket: standardTicket, provider });
      assert.equal(s.complexity, "standard");
      assert.equal(s.recommendedModel, standardModel);
      assert.equal(s.thinkingLevel, "medium");

      const c = recommendModelForTicket({ ticket: complexKeywordTicket, provider });
      assert.equal(c.complexity, "complex");
      assert.equal(c.recommendedModel, complexModel);
      assert.equal(c.thinkingLevel, "high");
    }

    assert.equal(recommendModelForTicket({ ticket: complexPriorityTicket }).complexity, "complex");
    assert.equal(recommendModelForTicket({ ticket: complexReviewTicket }).complexity, "complex");
    assert.equal(recommendModelForTicket({ ticket: complexTestsTicket }).complexity, "complex");
    assert.equal(recommendModelForTicket({ ticket: { title: "Fix CSS color", tests: ["1", "2", "3"] } }).complexity, "standard");
  });

  test("keeps local defaults for ollama, demo, and claude-cli with matching thinkingLevel", () => {
    assert.equal(
      recommendModelForTicket({ ticket: trivialTicket, provider: "ollama", currentModel: "qwen2.5-coder:7b" }).recommendedModel,
      "qwen2.5-coder:7b"
    );
    assert.equal(
      recommendModelForTicket({ ticket: trivialTicket, provider: "ollama", currentModel: "qwen2.5-coder:7b" }).thinkingLevel,
      "low"
    );
    assert.equal(
      recommendModelForTicket({ ticket: standardTicket, provider: "demo" }).recommendedModel,
      "simulation-v1"
    );
    assert.equal(
      recommendModelForTicket({ ticket: complexKeywordTicket, provider: "claude-cli" }).recommendedModel,
      "claude-cli"
    );
    assert.equal(
      recommendModelForTicket({ ticket: complexKeywordTicket, provider: "claude-cli" }).thinkingLevel,
      "high"
    );
  });

  test("computes estimatedSavingsPct clamped 0..100 against currentModel", () => {
    const downsize = recommendModelForTicket({
      ticket: trivialTicket,
      provider: "antigravity",
      currentModel: "Gemini Helium (High)"
    });
    assert.ok(downsize.estimatedSavingsPct > 80 && downsize.estimatedSavingsPct <= 100);
    assert.equal(downsize.currentModel, "Gemini Helium (High)");
    assert.ok(downsize.rationale.includes("trivial"));

    const upsize = recommendModelForTicket({
      ticket: complexKeywordTicket,
      provider: "antigravity",
      currentModel: "flash_lite"
    });
    assert.equal(upsize.estimatedSavingsPct, 0);

    const noCurrent = recommendModelForTicket({ ticket: trivialTicket, provider: "openai" });
    assert.equal(noCurrent.estimatedSavingsPct, 0);
  });

  test("isFoundation pins even trivial Ticket #1 scope to the strongest complex model", () => {
    const rec = recommendModelForTicket({
      ticket: { id: "TKT-001", title: "Fix typo in README", description: "Minor copy tweak" },
      provider: "openai",
      currentModel: "gpt-4.1-mini",
      isFoundation: true
    });
    assert.equal(rec.complexity, "complex");
    assert.equal(rec.thinkingLevel, "high");
    assert.match(rec.rationale, /foundation ticket pinned/i);
  });
});

describe("summarizeProjectEconomics", () => {
  test("aggregates project metrics, shipped average, perTicket breakdown, and budget status", () => {
    const summary = summarizeProjectEconomics({
      config: { model: "gpt-4.1", maxTicketBudgetUsd: 3, maxSessionBudgetUsd: 5 },
      tickets: [
        {
          id: "t-1",
          title: "Auth refactor",
          status: "SHIPPED",
          model: "claude-sonnet-4-20250514",
          inputTokens: 200000,
          cacheReadTokens: 800000,
          outputTokens: 100000,
          turnCount: 5
        },
        {
          id: "t-2",
          title: "Add export button",
          status: "SHIPPED",
          cumulativeTokens: 1000000,
          cacheHitRate: 50,
          turnCount: 4
        },
        {
          id: "t-3",
          title: "Local simulation task",
          status: "BUILDING",
          model: "simulation-v1",
          cumulativeTokens: 250000,
          cacheHitRate: 40,
          turnCount: 2
        }
      ]
    });

    assert.equal(summary.totalCumulativeTokens, 2350000);
    assert.equal(summary.totalEstimatedCostUsd, 3.995);
    assert.equal(summary.totalCacheSavingsUsd, 2.865);
    assert.equal(summary.shippedCount, 2);
    assert.equal(summary.avgCostPerShippedUsd, 1.9975);
    assert.equal(summary.perTicket.length, 3);
    assert.deepEqual(summary.perTicket[0], {
      id: "t-1",
      title: "Auth refactor",
      status: "SHIPPED",
      model: "claude-sonnet-4-20250514",
      totalTokens: 1100000,
      turnCount: 5,
      estimatedCostUsd: 2.34,
      cacheSavingsUsd: 2.16,
      pricingTier: "standard"
    });
    assert.equal(summary.budget.ok, true);
    assert.equal(summary.budget.warn, false);
    assert.equal(summary.budget.ticketPct, 78);
    assert.equal(summary.budget.sessionPct, 79.9);
  });

  test("handles empty project and flags budget warning/exceeded cleanly", () => {
    const empty = summarizeProjectEconomics();
    assert.equal(empty.totalCumulativeTokens, 0);
    assert.equal(empty.totalEstimatedCostUsd, 0);
    assert.equal(empty.totalCacheSavingsUsd, 0);
    assert.equal(empty.avgCostPerShippedUsd, 0);
    assert.equal(empty.shippedCount, 0);
    assert.deepEqual(empty.perTicket, []);
    assert.equal(empty.budget.ok, true);

    const overBudget = summarizeProjectEconomics({
      config: { model: "claude-opus-4-20250514", maxTicketBudgetUsd: 5, maxSessionBudgetUsd: 25 },
      tickets: [
        { id: "t-9", title: "Big migration", status: "BUILDING", cumulativeTokens: 1000000, cacheHitRate: 0, turnCount: 10 }
      ]
    });
    assert.equal(overBudget.budget.ok, false);
    assert.equal(overBudget.budget.exceeded, true);
    assert.equal(overBudget.budget.ticketExceeded, true);
  });
});

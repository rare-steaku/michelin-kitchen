const LOCAL_PRICING = Object.freeze({ input: 0, cacheRead: 0, output: 0, tier: "local" });
const DEFAULT_CLOUD_PRICING = Object.freeze({ input: 1.0, cacheRead: 0.2, output: 4.0, tier: "standard" });

function freezePricing(input, cacheRead, output, tier) {
  return Object.freeze({ input, cacheRead, output, tier });
}

export const MODEL_PRICING_PER_1M = Object.freeze({
  "Gemini Helium (XHigh)": freezePricing(3.5, 0.875, 16.0, "premium"),
  "Gemini Helium (High)": freezePricing(2.5, 0.625, 12.0, "premium"),
  "Gemini Helium (Medium)": freezePricing(1.25, 0.31, 5.0, "standard"),
  "Gemini Helium (Low)": freezePricing(0.3, 0.075, 1.2, "light"),
  "Gemini Hydrogen (XHigh)": freezePricing(2.0, 0.5, 10.0, "premium"),
  "Gemini Hydrogen (High)": freezePricing(1.25, 0.31, 6.0, "premium"),
  "Gemini Hydrogen (Medium)": freezePricing(0.4, 0.1, 2.0, "standard"),
  "Gemini Hydrogen (Low)": freezePricing(0.15, 0.04, 0.6, "light"),
  "gemini-4-carbon-high": freezePricing(4.0, 0.4, 20.0, "premium"),
  "gemini-4-neon-high": freezePricing(2.0, 0.2, 10.0, "premium"),
  flash: freezePricing(0.3, 0.075, 2.5, "standard"),
  flash_lite: freezePricing(0.1, 0.025, 0.4, "light"),
  pro: freezePricing(1.25, 0.31, 10.0, "premium"),
  "gemini-2.5-pro": freezePricing(1.25, 0.31, 10.0, "premium"),
  "gemini-2.5-flash": freezePricing(0.3, 0.075, 2.5, "standard"),
  "gemini-2.5-flash-lite": freezePricing(0.1, 0.025, 0.4, "light"),
  "gemini-2.0-flash": freezePricing(0.1, 0.025, 0.4, "light"),
  "gpt-4.1": freezePricing(2.0, 0.5, 8.0, "premium"),
  "gpt-4.1-mini": freezePricing(0.4, 0.1, 1.6, "standard"),
  "gpt-4.1-nano": freezePricing(0.1, 0.025, 0.4, "light"),
  o3: freezePricing(2.0, 0.5, 8.0, "premium"),
  "o4-mini": freezePricing(1.1, 0.275, 4.4, "standard"),
  "gpt-4o": freezePricing(2.5, 1.25, 10.0, "standard"),
  "gpt-4o-mini": freezePricing(0.15, 0.075, 0.6, "light"),
  "claude-opus-5-5": freezePricing(15.0, 1.5, 75.0, "premium"),
  "claude-sonnet-5-5": freezePricing(3.0, 0.3, 15.0, "standard"),
  "claude-opus-4-20250514": freezePricing(15.0, 1.5, 75.0, "premium"),
  "claude-sonnet-4-20250514": freezePricing(3.0, 0.3, 15.0, "standard"),
  "claude-3-7-sonnet-latest": freezePricing(3.0, 0.3, 15.0, "standard"),
  "claude-3-5-haiku-latest": freezePricing(0.8, 0.08, 4.0, "light"),
  "simulation-v1": LOCAL_PRICING,
  demo: LOCAL_PRICING,
  ollama: LOCAL_PRICING,
  "claude-cli": LOCAL_PRICING
});

const PRICING_KEYS_SORTED = Object.keys(MODEL_PRICING_PER_1M).sort((a, b) => b.length - a.length);
const PRICING_LOWER_MAP = new Map(
  PRICING_KEYS_SORTED.map((key) => [key.toLowerCase(), MODEL_PRICING_PER_1M[key]])
);

const LOCAL_MODEL_PATTERN = /(?:^|[^a-z])(local|llama|qwen|deepseek|mistral|gemma|demo|simulation|ollama|claude-cli)(?![a-z])/i;

const COMPLEX_KEYWORD_PATTERN = /\b(architect(?:ure|ural)?|refactor(?:ing)?|security|auth(?:entication|orization|n|z)?|migration|migrate|statechart|worktree|concurren(?:cy|t)|performance|billing|payment|schema|database|deploy(?:ment)?)\b/i;

const TRIVIAL_KEYWORD_PATTERN = /\b(typo|copy|wording|label|css|color|palette|spacing|readme|rename|icon|tooltip|placeholder)\b/i;

const COMPLEX_PRIORITIES = new Set(["HIGH", "URGENT", "CRITICAL"]);

const PROVIDER_RECOMMENDATIONS = Object.freeze({
  antigravity: Object.freeze({
    trivial: Object.freeze({ model: "flash_lite", thinkingLevel: "low" }),
    standard: Object.freeze({ model: "flash", thinkingLevel: "medium" }),
    complex: Object.freeze({ model: "Gemini Helium (High)", thinkingLevel: "high" })
  }),
  openai: Object.freeze({
    trivial: Object.freeze({ model: "gpt-4.1-nano", thinkingLevel: "low" }),
    standard: Object.freeze({ model: "gpt-4.1-mini", thinkingLevel: "medium" }),
    complex: Object.freeze({ model: "gpt-4.1", thinkingLevel: "high" })
  }),
  anthropic: Object.freeze({
    trivial: Object.freeze({ model: "claude-3-5-haiku-latest", thinkingLevel: "low" }),
    standard: Object.freeze({ model: "claude-sonnet-4-20250514", thinkingLevel: "medium" }),
    complex: Object.freeze({ model: "claude-opus-4-20250514", thinkingLevel: "high" })
  }),
  gemini: Object.freeze({
    trivial: Object.freeze({ model: "gemini-2.5-flash-lite", thinkingLevel: "low" }),
    standard: Object.freeze({ model: "gemini-2.5-flash", thinkingLevel: "medium" }),
    complex: Object.freeze({ model: "gemini-2.5-pro", thinkingLevel: "high" })
  })
});

const LOCAL_PROVIDER_DEFAULTS = Object.freeze({
  ollama: "ollama",
  demo: "simulation-v1",
  "claude-cli": "claude-cli"
});

const THINKING_BY_COMPLEXITY = Object.freeze({
  trivial: "low",
  standard: "medium",
  complex: "high"
});

function toNonNegativeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function roundUsd(value) {
  const num = toNonNegativeNumber(value);
  return Math.round(num * 10000) / 10000;
}

function roundPct(value) {
  const num = toNonNegativeNumber(value);
  return Math.round(num * 100) / 100;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function blendedCostPer1M(pricing) {
  return pricing.input * 0.54 + pricing.cacheRead * 0.4 + pricing.output * 0.06;
}

export function resolveModelPricing(model) {
  const raw = String(model || "").trim();
  if (!raw) return DEFAULT_CLOUD_PRICING;
  if (Object.prototype.hasOwnProperty.call(MODEL_PRICING_PER_1M, raw)) {
    return MODEL_PRICING_PER_1M[raw];
  }
  const lower = raw.toLowerCase();
  if (PRICING_LOWER_MAP.has(lower)) {
    return PRICING_LOWER_MAP.get(lower);
  }
  if (LOCAL_MODEL_PATTERN.test(lower)) {
    return LOCAL_PRICING;
  }
  for (const key of PRICING_KEYS_SORTED) {
    const keyLower = key.toLowerCase();
    if (keyLower.length <= 3) {
      const boundary = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(keyLower)}(?:$|[^a-z0-9])`);
      if (boundary.test(lower)) return MODEL_PRICING_PER_1M[key];
    } else if (lower.includes(keyLower)) {
      return MODEL_PRICING_PER_1M[key];
    }
  }
  return DEFAULT_CLOUD_PRICING;
}

export function estimateTicketCost({
  model = "",
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  cumulativeTokens = 0,
  cacheHitRate = 0,
  turnCount = 0
} = {}) {
  const safeModel = String(model || "").trim();
  const pricing = resolveModelPricing(safeModel);
  const rawIn = toNonNegativeNumber(inputTokens);
  const rawCache = toNonNegativeNumber(cacheReadTokens);
  const rawOut = toNonNegativeNumber(outputTokens);
  const explicitSum = rawIn + rawCache + rawOut;
  const safeCumulative = toNonNegativeNumber(cumulativeTokens);
  const safeHitRate = clamp(cacheHitRate, 0, 100);
  const safeTurns = toNonNegativeNumber(turnCount);

  let inTok = 0;
  let cacheTok = 0;
  let outTok = 0;
  let totalTokens = 0;

  if (explicitSum > 0) {
    inTok = rawIn;
    cacheTok = rawCache;
    outTok = rawOut;
    totalTokens = explicitSum;
  } else if (safeCumulative > 0) {
    outTok = safeCumulative * 0.06;
    const promptTokens = safeCumulative - outTok;
    cacheTok = promptTokens * (safeHitRate / 100);
    inTok = promptTokens - cacheTok;
    totalTokens = safeCumulative;
  }

  const estimatedRaw = (inTok * pricing.input + cacheTok * pricing.cacheRead + outTok * pricing.output) / 1000000;
  const uncachedRaw = ((inTok + cacheTok) * pricing.input + outTok * pricing.output) / 1000000;
  const savingsRaw = Math.max(0, uncachedRaw - estimatedRaw);

  return {
    model: safeModel,
    estimatedCostUsd: roundUsd(estimatedRaw),
    uncachedCostUsd: roundUsd(uncachedRaw),
    cacheSavingsUsd: roundUsd(savingsRaw),
    costPerTurnUsd: safeTurns > 0 ? roundUsd(estimatedRaw / safeTurns) : 0,
    totalTokens: Math.round(totalTokens),
    pricingTier: pricing.tier
  };
}

export function checkBudgetStatus({
  ticketCostUsd = 0,
  sessionCostUsd = 0,
  maxTicketBudgetUsd = 5,
  maxSessionBudgetUsd = 25
} = {}) {
  const ticketCost = toNonNegativeNumber(ticketCostUsd);
  const sessionCost = toNonNegativeNumber(sessionCostUsd);
  const maxTicket = toNonNegativeNumber(maxTicketBudgetUsd);
  const maxSession = toNonNegativeNumber(maxSessionBudgetUsd);

  const ticketEnabled = maxTicket > 0;
  const sessionEnabled = maxSession > 0;

  const ticketPct = ticketEnabled ? roundPct((ticketCost / maxTicket) * 100) : 0;
  const sessionPct = sessionEnabled ? roundPct((sessionCost / maxSession) * 100) : 0;

  const ticketExceeded = ticketEnabled && ticketCost >= maxTicket;
  const sessionExceeded = sessionEnabled && sessionCost >= maxSession;
  const ticketWarn = ticketEnabled && !ticketExceeded && ticketCost >= maxTicket * 0.8;
  const sessionWarn = sessionEnabled && !sessionExceeded && sessionCost >= maxSession * 0.8;

  const exceeded = ticketExceeded || sessionExceeded;
  const warn = !exceeded && (ticketWarn || sessionWarn);
  const ok = !exceeded;

  let reason = "Within budget";
  if (!ticketEnabled && !sessionEnabled) {
    reason = "Budget caps disabled";
  } else if (ticketExceeded && sessionExceeded) {
    reason = `Ticket budget (${ticketPct}%) and session budget (${sessionPct}%) exceeded`;
  } else if (ticketExceeded) {
    reason = `Ticket budget exceeded (${ticketPct}% of $${maxTicket.toFixed(2)})`;
  } else if (sessionExceeded) {
    reason = `Session budget exceeded (${sessionPct}% of $${maxSession.toFixed(2)})`;
  } else if (ticketWarn && sessionWarn) {
    reason = `Approaching ticket (${ticketPct}%) and session (${sessionPct}%) budget caps`;
  } else if (ticketWarn) {
    reason = `Approaching ticket budget cap (${ticketPct}% of $${maxTicket.toFixed(2)})`;
  } else if (sessionWarn) {
    reason = `Approaching session budget cap (${sessionPct}% of $${maxSession.toFixed(2)})`;
  }

  return {
    ok,
    warn,
    exceeded,
    ticketExceeded,
    sessionExceeded,
    ticketPct,
    sessionPct,
    reason
  };
}

function classifyTicketComplexity(ticket) {
  const safeTicket = ticket && typeof ticket === "object" ? ticket : {};
  const text = `${String(safeTicket.title || "")} ${String(safeTicket.description || "")}`.trim();
  const priority = String(safeTicket.priority || "").trim().toUpperCase();
  const testCount = Array.isArray(safeTicket.tests) ? safeTicket.tests.length : 0;

  const hasComplexKeyword = COMPLEX_KEYWORD_PATTERN.test(text);
  const hasHighPriority = COMPLEX_PRIORITIES.has(priority);
  const needsHumanReview = safeTicket.requireHumanReview === true;
  const largeTestSuite = testCount >= 6;

  if (hasComplexKeyword || hasHighPriority || needsHumanReview || largeTestSuite) {
    const reasons = [];
    if (hasComplexKeyword) reasons.push("risk/architecture keywords");
    if (hasHighPriority) reasons.push(`${priority} priority`);
    if (needsHumanReview) reasons.push("human review required");
    if (largeTestSuite) reasons.push(`${testCount} tests`);
    return { complexity: "complex", reasons };
  }

  const hasTrivialKeyword = TRIVIAL_KEYWORD_PATTERN.test(text);
  if (hasTrivialKeyword && testCount < 3) {
    return { complexity: "trivial", reasons: ["lightweight UI/copy/docs scope"] };
  }

  return { complexity: "standard", reasons: ["standard feature/bug-fix scope"] };
}

export function recommendModelForTicket({
  ticket = {},
  provider = "antigravity",
  currentModel = "",
  isFoundation = false
} = {}) {
  const safeProvider = String(provider || "antigravity").trim().toLowerCase() || "antigravity";
  const safeCurrentModel = String(currentModel || "").trim();
  const base = classifyTicketComplexity(ticket);
  const complexity = isFoundation ? "complex" : base.complexity;
  const reasons = isFoundation
    ? ["foundation ticket pinned to strongest model", ...base.reasons]
    : base.reasons;

  let recommendedModel;
  let thinkingLevel;

  if (Object.prototype.hasOwnProperty.call(LOCAL_PROVIDER_DEFAULTS, safeProvider)) {
    recommendedModel = safeCurrentModel || LOCAL_PROVIDER_DEFAULTS[safeProvider];
    thinkingLevel = THINKING_BY_COMPLEXITY[complexity];
  } else {
    const table = PROVIDER_RECOMMENDATIONS[safeProvider] || PROVIDER_RECOMMENDATIONS.antigravity;
    recommendedModel = table[complexity].model;
    thinkingLevel = table[complexity].thinkingLevel;
  }

  let estimatedSavingsPct = 0;
  if (safeCurrentModel) {
    const currentBlended = blendedCostPer1M(resolveModelPricing(safeCurrentModel));
    const recBlended = blendedCostPer1M(resolveModelPricing(recommendedModel));
    if (currentBlended > 0 && recBlended < currentBlended) {
      estimatedSavingsPct = Math.max(0, Math.min(100, Math.round(((currentBlended - recBlended) / currentBlended) * 100)));
    }
  }

  const rationale = `Classified as ${complexity} (${reasons.join(", ")}); recommends ${recommendedModel} with ${thinkingLevel} thinking.`;

  return {
    complexity,
    recommendedModel,
    thinkingLevel,
    estimatedSavingsPct,
    currentModel: safeCurrentModel,
    rationale
  };
}

export function summarizeProjectEconomics(project = {}) {
  const safeProject = project && typeof project === "object" ? project : {};
  const tickets = Array.isArray(safeProject.tickets) ? safeProject.tickets : [];
  const config = safeProject.config && typeof safeProject.config === "object" ? safeProject.config : {};
  const fallbackModel = String(config.model || "simulation-v1").trim();

  let totalCumulativeTokens = 0;
  let rawTotalCost = 0;
  let rawTotalSavings = 0;
  let rawShippedCost = 0;
  let shippedCount = 0;
  let highestTicketCost = 0;

  const perTicket = tickets.map((ticket) => {
    const safeTicket = ticket && typeof ticket === "object" ? ticket : {};
    const stats = safeTicket.contextStats && typeof safeTicket.contextStats === "object" ? safeTicket.contextStats : {};
    const model = String(safeTicket.model || safeTicket.runtimeModel || fallbackModel).trim();
    const status = String(safeTicket.status || "backlog");
    const turnCount = toNonNegativeNumber(safeTicket.turnCount ?? stats.turnCount ?? 0);

    const estimate = estimateTicketCost({
      model,
      inputTokens: safeTicket.inputTokens ?? stats.inputTokens ?? 0,
      cacheReadTokens: safeTicket.cacheReadTokens ?? stats.cacheReadTokens ?? 0,
      outputTokens: safeTicket.outputTokens ?? stats.outputTokens ?? 0,
      cumulativeTokens: safeTicket.cumulativeTokens ?? stats.cumulativeTokens ?? safeTicket.totalTokens ?? 0,
      cacheHitRate: safeTicket.cacheHitRate ?? stats.cacheHitRate ?? 0,
      turnCount
    });

    totalCumulativeTokens += estimate.totalTokens;
    rawTotalCost += estimate.estimatedCostUsd;
    rawTotalSavings += estimate.cacheSavingsUsd;

    if (estimate.estimatedCostUsd > highestTicketCost) {
      highestTicketCost = estimate.estimatedCostUsd;
    }

    if (status.toUpperCase() === "SHIPPED") {
      shippedCount += 1;
      rawShippedCost += estimate.estimatedCostUsd;
    }

    return {
      id: String(safeTicket.id || ""),
      title: String(safeTicket.title || ""),
      status,
      model: estimate.model,
      totalTokens: estimate.totalTokens,
      turnCount,
      estimatedCostUsd: estimate.estimatedCostUsd,
      cacheSavingsUsd: estimate.cacheSavingsUsd,
      pricingTier: estimate.pricingTier
    };
  });

  const totalEstimatedCostUsd = roundUsd(rawTotalCost);
  const totalCacheSavingsUsd = roundUsd(rawTotalSavings);
  const avgCostPerShippedUsd = shippedCount > 0 ? roundUsd(rawShippedCost / shippedCount) : 0;

  const budget = checkBudgetStatus({
    ticketCostUsd: highestTicketCost,
    sessionCostUsd: totalEstimatedCostUsd,
    maxTicketBudgetUsd: config.maxTicketBudgetUsd ?? 5,
    maxSessionBudgetUsd: config.maxSessionBudgetUsd ?? 25
  });

  return {
    totalCumulativeTokens,
    totalEstimatedCostUsd,
    totalCacheSavingsUsd,
    avgCostPerShippedUsd,
    shippedCount,
    budget,
    perTicket
  };
}

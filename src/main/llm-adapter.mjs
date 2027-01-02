import { normalizeThinkingLevel } from "../shared/protocol.mjs";
import { runClaudeCliTicket } from "./agent-auto-connect.mjs";
import { resolveProviderApiKey } from "./runtime-utils.mjs";

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const REQUEST_TIMEOUT_MS = 30000;
const GEMINI_BUDGETS = Object.freeze({ low: 1024, medium: 4096, high: 12288, xhigh: 24576 });

function validateBaseUrl(rawUrl, fallbackUrl, provider) {
  const candidate = String(rawUrl || fallbackUrl || "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_err) {
    throw new Error("Invalid LLM base URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("LLM base URL must not contain embedded credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "169.254.169.254" || host === "metadata.google.internal" || host === "0.0.0.0") {
    throw new Error(`Blocked LLM host: ${host}`);
  }
  const isLocal = ALLOWED_LOCAL_HOSTS.has(host);
  if (parsed.protocol === "https:") {
    if (host.startsWith("10.") || host.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
      if (provider !== "custom" && provider !== "ollama") {
        throw new Error(`Private network LLM host blocked: ${host}`);
      }
    }
    return candidate;
  }
  if (parsed.protocol === "http:" && isLocal) {
    return candidate;
  }
  throw new Error("LLM base URL must use https:// (or http:// on localhost/127.0.0.1 only).");
}

async function callOpenAiCompatible(llmConfig, model, systemPrompt, userPrompt, thinkingLevel) {
  const base = validateBaseUrl(llmConfig.baseUrl, "https://api.openai.com/v1", llmConfig.provider);
  const apiKey = resolveProviderApiKey(llmConfig.provider, llmConfig.apiKeyEnv);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const payload = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ],
    temperature: 0.2
  };
  if (/^o[134]/i.test(model)) {
    payload.reasoning_effort = thinkingLevel === "xhigh" ? "high" : thinkingLevel;
    delete payload.temperature;
  }

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 240);
    throw new Error(`LLM HTTP ${res.status}: ${body}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || "";
}

async function callAnthropic(llmConfig, model, systemPrompt, userPrompt) {
  const base = validateBaseUrl(llmConfig.baseUrl, "https://api.anthropic.com/v1", llmConfig.provider);
  const apiKey = resolveProviderApiKey(llmConfig.provider, llmConfig.apiKeyEnv);
  if (!apiKey) throw new Error("Missing Anthropic API key in environment");

  const res = await fetch(`${base}/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userPrompt }]
    })
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 240);
    throw new Error(`Anthropic HTTP ${res.status}: ${body}`);
  }
  const data = await res.json();
  return data.content?.[0]?.text?.trim() || "";
}

async function callGemini(llmConfig, model, systemPrompt, userPrompt, thinkingLevel) {
  const base = validateBaseUrl(llmConfig.baseUrl, "https://generativelanguage.googleapis.com/v1beta", llmConfig.provider);
  const apiKey = resolveProviderApiKey(llmConfig.provider, llmConfig.apiKeyEnv);
  if (!apiKey) throw new Error("Missing Gemini API key in environment");

  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: { maxOutputTokens: 768 }
  };
  if (/gemini-2\.5|gemini-4/i.test(model)) {
    body.generationConfig.thinkingConfig = { thinkingBudget: GEMINI_BUDGETS[thinkingLevel] || 4096 };
  }

  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 240);
    throw new Error(`Gemini HTTP ${res.status}: ${body}`);
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
}

function compactPriorOutputs(priorOutputs) {
  if (!priorOutputs || typeof priorOutputs !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(priorOutputs)) {
    if (k === "testResults" && Array.isArray(v)) {
      out.testResults = v.slice(0, 8).map((r) => ({
        id: r?.id || "",
        ok: Boolean(r?.ok),
        output: String(r?.output || "").trim().slice(-160)
      }));
    } else if (typeof v === "string") {
      out[k] = v.trim().slice(0, 450);
    }
  }
  return out;
}

export async function runAgentPrompt({ llmConfig, agentId, ticket, priorOutputs, projectIdea, skillContext, thinkingLevel, productionRules, designSpec, repoPath }) {
  const provider = llmConfig?.provider || "demo";
  const model = llmConfig?.agentModels?.[agentId] || llmConfig?.model || "simulation-v1";
  const effort = normalizeThinkingLevel(thinkingLevel || ticket?.thinkingLevel || llmConfig?.thinkingLevel, "medium");
  const skillsUsed = Array.isArray(skillContext?.ids) ? skillContext.ids : [];
  const skillBlock = skillContext?.combinedPrompt ? `\n\nRelevant skills:\n${String(skillContext.combinedPrompt).slice(0, 1200)}` : "";
  const rulesBlock = productionRules ? `\n\nProduction rules:\n${String(productionRules).slice(0, 1500)}` : "";
  const includeDesign = agentId !== "researcher";
  const designBlock = designSpec && includeDesign ? `\n\nDesign system (DESIGN.md):\n${String(designSpec).slice(0, 800)}` : "";

  const roleInstructions = {
    orchestrator: "You are the Orchestrator agent. Break the ticket into an end-to-end execution plan in 1-2 sentences, obeying PRODUCTION_RULES.md and enforcing root-cause fixes over workarounds.",
    researcher: "You are the Researcher agent. Research best practices, relevant files, layer boundaries, types, and risks in 1-2 sentences.",
    builder: "You are the Builder agent. Build the complete end-to-end root-cause implementation cleanly in 1-2 sentences while obeying all lint, design, and type guardrails.",
    reviewer: "You are the Reviewer/QA agent. Summarize verification tests, live functional walkthrough checks, and whether high-risk human review is needed in 1-2 sentences."
  };

  if (provider === "demo") {
    const commentsText = (ticket.comments || []).map((c) => c.text).join(" | ");
    const skillNote = skillsUsed.length > 0 ? ` Using skills: [${skillsUsed.join(", ")}].` : "";
    const effortNote = ` [thinking: ${effort}]`;
    const canned = {
      orchestrator: `Planned ${ticket.id} ("${ticket.title}") with tests [${(ticket.tests || []).join(", ") || "none"}]${commentsText ? " and incorporated user notes" : ""}.${skillNote}${effortNote}`,
      researcher: `Mapped project boundaries and verified prerequisites for "${ticket.title}".${skillNote}${effortNote}`,
      builder: `Prepared root-cause patch for "${ticket.title}" respecting strict module isolation.${skillNote}${effortNote}`,
      reviewer: (ticket.requireHumanReview
        ? `Automated checks ready; pausing ${ticket.id} for required human review.`
        : `Automated verification passed for ${ticket.id}; ready to ship.`) + skillNote + effortNote
    };
    return { model, provider, thinkingLevel: effort, skillsUsed, output: canned[agentId] || "Completed step." };
  }

  const systemPrompt = `${rulesBlock ? `${rulesBlock.trim()}\n\n` : ""}${designBlock ? `${designBlock.trim()}\n\n` : ""}${roleInstructions[agentId] || "Complete the assigned stage concisely."}\nReasoning effort: ${effort}.${skillBlock}`;
  const compactComments = Array.isArray(ticket.comments)
    ? ticket.comments.slice(-5).map((c) => `${c?.author || "User"}: ${String(c?.text || "").trim().slice(0, 200)}`)
    : [];
  const userPrompt = JSON.stringify({
    projectIdea,
    thinkingLevel: effort,
    ticketId: ticket.id,
    title: ticket.title,
    description: ticket.description,
    comments: compactComments,
    requiredTests: ticket.tests,
    priorOutputs: compactPriorOutputs(priorOutputs)
  });

  if (provider === "claude-cli") {
    const cliRes = await runClaudeCliTicket({ repoPath, prompt: `${systemPrompt}\n\nTask payload:\n${userPrompt}` });
    if (!cliRes.ok) throw new Error(cliRes.error || "Claude CLI failed");
    return { model: cliRes.model, provider: "claude-cli", thinkingLevel: effort, skillsUsed, output: cliRes.output };
  }

  if (provider === "anthropic") {
    const output = await callAnthropic(llmConfig, model, systemPrompt, userPrompt);
    return { model, provider, thinkingLevel: effort, skillsUsed, output };
  }
  if (provider === "gemini") {
    const output = await callGemini(llmConfig, model, systemPrompt, userPrompt, effort);
    return { model, provider, thinkingLevel: effort, skillsUsed, output };
  }
  const output = await callOpenAiCompatible(llmConfig, model, systemPrompt, userPrompt, effort);
  return { model, provider, thinkingLevel: effort, skillsUsed, output };
}

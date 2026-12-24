import { LLM_PROVIDERS } from "../shared/protocol.mjs";

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ALLOWED_ENV_NAME = /^[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|KEY)$/;
const REQUEST_TIMEOUT_MS = 30000;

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

function resolveApiKey(llmConfig) {
  const requestedEnv = String(llmConfig?.apiKeyEnv || "").trim();
  if (requestedEnv && ALLOWED_ENV_NAME.test(requestedEnv) && process.env[requestedEnv]) {
    return process.env[requestedEnv];
  }
  const preset = LLM_PROVIDERS.find((p) => p.id === llmConfig.provider);
  if (preset && preset.envKey && process.env[preset.envKey]) {
    return process.env[preset.envKey];
  }
  return "";
}

async function callOpenAiCompatible(llmConfig, model, systemPrompt, userPrompt) {
  const base = validateBaseUrl(llmConfig.baseUrl, "https://api.openai.com/v1", llmConfig.provider);
  const apiKey = resolveApiKey(llmConfig);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      temperature: 0.2
    })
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
  const apiKey = resolveApiKey(llmConfig);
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
      system: systemPrompt,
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

async function callGemini(llmConfig, model, systemPrompt, userPrompt) {
  const base = validateBaseUrl(llmConfig.baseUrl, "https://generativelanguage.googleapis.com/v1beta", llmConfig.provider);
  const apiKey = resolveApiKey(llmConfig);
  if (!apiKey) throw new Error("Missing Gemini API key in environment");

  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }]
    })
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 240);
    throw new Error(`Gemini HTTP ${res.status}: ${body}`);
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
}

export async function runAgentPrompt({ llmConfig, agentId, ticket, priorOutputs, projectIdea, skillContext }) {
  const provider = llmConfig?.provider || "demo";
  const model = llmConfig?.agentModels?.[agentId] || llmConfig?.model || "simulation-v1";
  const skillsUsed = Array.isArray(skillContext?.ids) ? skillContext.ids : [];
  const skillBlock = skillContext?.combinedPrompt ? `\n\nAssigned skills:\n${skillContext.combinedPrompt}` : "";

  const roleInstructions = {
    orchestrator: "You are the Orchestrator agent. Break the ticket into a crisp execution plan in 1-2 sentences, enforcing root-cause fixes over workarounds.",
    researcher: "You are the Researcher agent. Identify the relevant files, layer boundaries, types, and risks in 1-2 sentences.",
    builder: "You are the Builder agent. Describe the root-cause implementation change concisely in 1-2 sentences while obeying all lint and type guardrails.",
    reviewer: "You are the Reviewer/QA agent. Summarize verification proofs and whether human review is needed in 1-2 sentences."
  };

  if (provider === "demo") {
    const commentsText = (ticket.comments || []).map((c) => c.text).join(" | ");
    const skillNote = skillsUsed.length > 0 ? ` Using skills: [${skillsUsed.join(", ")}].` : "";
    const canned = {
      orchestrator: `Planned ${ticket.id} ("${ticket.title}") with tests [${(ticket.tests || []).join(", ") || "none"}]${commentsText ? " and incorporated user notes" : ""}.${skillNote}`,
      researcher: `Mapped project boundaries and verified prerequisites for "${ticket.title}".${skillNote}`,
      builder: `Prepared root-cause patch for "${ticket.title}" respecting strict module isolation.${skillNote}`,
      reviewer: (ticket.requireHumanReview
        ? `Automated checks ready; pausing ${ticket.id} for required human review.`
        : `Automated verification passed for ${ticket.id}; ready to ship.`) + skillNote
    };
    return { model, provider, skillsUsed, output: canned[agentId] || "Completed step." };
  }

  const systemPrompt = `${roleInstructions[agentId] || "Complete the assigned stage concisely."}${skillBlock}`;
  const userPrompt = JSON.stringify({
    projectIdea,
    ticketId: ticket.id,
    title: ticket.title,
    description: ticket.description,
    comments: ticket.comments,
    requiredTests: ticket.tests,
    priorOutputs
  });

  if (provider === "anthropic") {
    const output = await callAnthropic(llmConfig, model, systemPrompt, userPrompt);
    return { model, provider, skillsUsed, output };
  }
  if (provider === "gemini") {
    const output = await callGemini(llmConfig, model, systemPrompt, userPrompt);
    return { model, provider, skillsUsed, output };
  }
  const output = await callOpenAiCompatible(llmConfig, model, systemPrompt, userPrompt);
  return { model, provider, skillsUsed, output };
}

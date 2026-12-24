import { LLM_PROVIDERS } from "../shared/protocol.mjs";

function resolveApiKey(llmConfig) {
  if (llmConfig.apiKeyEnv && process.env[llmConfig.apiKeyEnv]) {
    return process.env[llmConfig.apiKeyEnv];
  }
  const preset = LLM_PROVIDERS.find((p) => p.id === llmConfig.provider);
  if (preset && preset.envKey && process.env[preset.envKey]) {
    return process.env[preset.envKey];
  }
  return "";
}

async function callOpenAiCompatible(llmConfig, model, systemPrompt, userPrompt) {
  const base = (llmConfig.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
  const apiKey = resolveApiKey(llmConfig);
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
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
    throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content?.trim() || "";
}

async function callAnthropic(llmConfig, model, systemPrompt, userPrompt) {
  const base = (llmConfig.baseUrl || "https://api.anthropic.com/v1").replace(/\/$/, "");
  const apiKey = resolveApiKey(llmConfig);
  if (!apiKey) throw new Error("Missing Anthropic API key in environment");

  const res = await fetch(`${base}/messages`, {
    method: "POST",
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
    throw new Error(`Anthropic HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data.content?.[0]?.text?.trim() || "";
}

async function callGemini(llmConfig, model, systemPrompt, userPrompt) {
  const base = (llmConfig.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
  const apiKey = resolveApiKey(llmConfig);
  if (!apiKey) throw new Error("Missing Gemini API key in environment");

  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }]
    })
  });
  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
}

export async function runAgentPrompt({ llmConfig, agentId, ticket, priorOutputs, projectIdea }) {
  const provider = llmConfig?.provider || "demo";
  const model = llmConfig?.agentModels?.[agentId] || llmConfig?.model || "simulation-v1";

  const roleInstructions = {
    orchestrator: "You are the Orchestrator agent. Break the ticket into a crisp execution plan in 1-2 sentences.",
    researcher: "You are the Researcher agent. Identify the relevant files, constraints, and risks in 1-2 sentences.",
    builder: "You are the Builder agent. Describe the root-cause implementation change concisely in 1-2 sentences.",
    reviewer: "You are the Reviewer/QA agent. Summarize verification checks and whether human review is needed in 1-2 sentences."
  };

  if (provider === "demo") {
    const commentsText = (ticket.comments || []).map((c) => c.text).join(" | ");
    const canned = {
      orchestrator: `Planned ${ticket.id} ("${ticket.title}") with tests [${(ticket.tests || []).join(", ") || "none"}]${commentsText ? " and incorporated user notes" : ""}.`,
      researcher: `Mapped project boundaries and verified prerequisites for "${ticket.title}".`,
      builder: `Prepared root-cause patch for "${ticket.title}" respecting strict module isolation.`,
      reviewer: ticket.requireHumanReview
        ? `Automated checks ready; pausing ${ticket.id} for required human review.`
        : `Automated verification passed for ${ticket.id}; ready to ship.`
    };
    return { model, provider, output: canned[agentId] || "Completed step." };
  }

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
    const output = await callAnthropic(llmConfig, model, roleInstructions[agentId], userPrompt);
    return { model, provider, output };
  }
  if (provider === "gemini") {
    const output = await callGemini(llmConfig, model, roleInstructions[agentId], userPrompt);
    return { model, provider, output };
  }
  const output = await callOpenAiCompatible(llmConfig, model, roleInstructions[agentId], userPrompt);
  return { model, provider, output };
}

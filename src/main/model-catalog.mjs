import { resolveProviderApiKey } from "./runtime-utils.mjs";

const FETCH_TIMEOUT_MS = 6000;

export const ANTIGRAVITY_MODEL_CATALOG = Object.freeze([
  { id: "Gemini Helium (XHigh)", label: "Gemini Helium (XHigh)", group: "Included tiers" },
  { id: "Gemini Helium (High)", label: "Gemini Helium (High)", group: "Included tiers" },
  { id: "Gemini Helium (Medium)", label: "Gemini Helium (Medium)", group: "Included tiers" },
  { id: "Gemini Helium (Low)", label: "Gemini Helium (Low)", group: "Included tiers" },
  { id: "Gemini Hydrogen (XHigh)", label: "Gemini Hydrogen (XHigh)", group: "Included tiers" },
  { id: "Gemini Hydrogen (High)", label: "Gemini Hydrogen (High)", group: "Included tiers" },
  { id: "Gemini Hydrogen (Medium)", label: "Gemini Hydrogen (Medium)", group: "Included tiers" },
  { id: "Gemini Hydrogen (Low)", label: "Gemini Hydrogen (Low)", group: "Included tiers" },
  { id: "flash", label: "flash (Auto fast alias)", group: "Aliases" },
  { id: "pro", label: "pro (Auto reasoning alias)", group: "Aliases" },
  { id: "flash_lite", label: "flash_lite (Lightweight alias)", group: "Aliases" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (Paid plan)", group: "Paid plan models" },
  { id: "gemini-4-neon-high", label: "Gemini Neon (Paid plan)", group: "Paid plan models" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (Paid plan)", group: "Paid plan models" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (Paid plan)", group: "Paid plan models" }
]);

const STATIC_CATALOGS = Object.freeze({
  auto: [{ id: "auto", label: "Auto (Best Ready Model)", group: "Automatic" }],
  demo: [{ id: "simulation-v1", label: "simulation-v1", group: "Built-in" }],
  antigravity: ANTIGRAVITY_MODEL_CATALOG,
  "claude-cli": [{ id: "claude-cli", label: "Claude Code CLI (default)", group: "Local Terminal CLI" }],
  openai: ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "o3", "o4-mini", "gpt-4o", "gpt-4o-mini"].map((id) => ({ id, label: id, group: "OpenAI defaults" })),
  anthropic: ["claude-sonnet-4-20250514", "claude-opus-4-20250514", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"].map((id) => ({ id, label: id, group: "Anthropic defaults" })),
  gemini: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"].map((id) => ({ id, label: id, group: "Gemini defaults" })),
  ollama: ["llama3.3", "qwen2.5-coder:32b", "qwen2.5-coder:7b", "deepseek-r1:14b", "mistral", "gemma3:12b"].map((id) => ({ id, label: id, group: "Common local models" })),
  custom: [{ id: "custom-model", label: "custom-model", group: "Custom" }]
});

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function discoverModels({ provider = "demo", apiKeyEnv = "" } = {}) {
  const p = String(provider || "demo").toLowerCase();
  const fallback = STATIC_CATALOGS[p] || STATIC_CATALOGS.demo;

  if (p === "demo" || p === "custom" || p === "auto" || p === "claude-cli") {
    const note = p === "auto"
      ? "Automatically connects to the best available agent (Antigravity, local CLI, API key, Ollama, or Simulator)."
      : (p === "claude-cli" ? "Uses your locally installed Claude Code CLI directly from the terminal." : "Built-in model list.");
    return { ok: true, provider: p, source: "built-in", note, models: fallback };
  }

  if (p === "antigravity") {
    return {
      ok: true,
      provider: p,
      source: "antigravity-catalog",
      note: "agentapi does not expose a live plan-filtered list; showing aliases, Gemini Helium/Hydrogen, and paid-plan options.",
      models: ANTIGRAVITY_MODEL_CATALOG
    };
  }

  if (p === "ollama") {
    try {
      const data = await fetchJson("http://127.0.0.1:11434/api/tags");
      const list = Array.isArray(data.models) ? data.models.map((m) => String(m.name || "").trim()).filter(Boolean) : [];
      if (list.length > 0) {
        return {
          ok: true,
          provider: p,
          source: "live-ollama",
          note: `Pulled ${list.length} installed model(s) from local Ollama.`,
          models: list.map((id) => ({ id, label: id, group: "Installed locally" }))
        };
      }
      return { ok: true, provider: p, source: "built-in", note: "Ollama responded with 0 models; showing defaults.", models: fallback };
    } catch (_err) {
      return { ok: true, provider: p, source: "built-in", note: "Ollama not running on 127.0.0.1:11434; showing defaults.", models: fallback };
    }
  }

  const key = resolveProviderApiKey(p, apiKeyEnv);
  if (!key) {
    return {
      ok: true,
      provider: p,
      source: "built-in",
      note: `Set your ${p.toUpperCase()} API key env var to pull live account models; showing defaults.`,
      models: fallback
    };
  }

  try {
    if (p === "gemini") {
      const data = await fetchJson(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`);
      const list = (Array.isArray(data.models) ? data.models : [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => {
          const n = String(m.name || "").trim();
          return n.startsWith("models/") ? n.slice(7) : n;
        })
        .filter(Boolean)
        .slice(0, 40);
      if (list.length > 0) {
        return {
          ok: true,
          provider: p,
          source: "live-gemini",
          note: `Pulled ${list.length} live model(s) from your Gemini API key.`,
          models: list.map((id) => ({ id, label: id, group: "Live from Gemini API" }))
        };
      }
    } else if (p === "openai") {
      const data = await fetchJson("https://api.openai.com/v1/models", { authorization: `Bearer ${key}` });
      const list = (Array.isArray(data.data) ? data.data : [])
        .map((m) => String(m.id || "").trim())
        .filter((id) => /^(gpt-|o[134])/.test(id))
        .sort()
        .slice(0, 40);
      if (list.length > 0) {
        return {
          ok: true,
          provider: p,
          source: "live-openai",
          note: `Pulled ${list.length} live model(s) from your OpenAI API key.`,
          models: list.map((id) => ({ id, label: id, group: "Live from OpenAI API" }))
        };
      }
    } else if (p === "anthropic") {
      const data = await fetchJson("https://api.anthropic.com/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      });
      const list = (Array.isArray(data.data) ? data.data : [])
        .map((m) => String(m.id || "").trim())
        .filter(Boolean)
        .slice(0, 30);
      if (list.length > 0) {
        return {
          ok: true,
          provider: p,
          source: "live-anthropic",
          note: `Pulled ${list.length} live model(s) from your Anthropic API key.`,
          models: list.map((id) => ({ id, label: id, group: "Live from Anthropic API" }))
        };
      }
    }
  } catch (err) {
    return { ok: true, provider: p, source: "built-in", note: `Live lookup failed (${err.message}); showing defaults.`, models: fallback };
  }

  return { ok: true, provider: p, source: "built-in", note: "Showing built-in defaults.", models: fallback };
}
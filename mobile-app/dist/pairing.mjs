const TOKEN_HEX_RE = /^[a-f0-9]{32,128}$/i;
const STORAGE_KEY = "kitchen_mobile_profiles_v1";

export function isValidPairingToken(token) {
  return TOKEN_HEX_RE.test(String(token || "").trim());
}

export function maskToken(token) {
  const s = String(token || "").trim();
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function isTailscaleIp(host) {
  const parts = String(host || "").trim().split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isPrivateOrMeshHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (h.endsWith(".local") || h.endsWith(".ts.net")) return true;
  if (isTailscaleIp(h)) return true;
  const parts = h.split(".").map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    if (parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  return false;
}

export function classifyTransport(urlObj) {
  if (urlObj.protocol === "https:") return "remote-https";
  if (isTailscaleIp(urlObj.hostname) || urlObj.hostname.toLowerCase().endsWith(".ts.net")) return "tailscale";
  return "wifi";
}

function buildFromHttpUrl(rawUrl, explicitToken, customLabel) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_err) {
    return { ok: false, error: "Invalid pairing URL format." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Pairing URL must use http or https." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Credentials in pairing URL are forbidden." };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "Pairing URL is missing host." };
  }
  if (parsed.protocol === "http:" && !isPrivateOrMeshHost(parsed.hostname)) {
    return { ok: false, error: "Remote hosts outside Wi-Fi/Tailscale must use HTTPS." };
  }
  const token = String(explicitToken || parsed.searchParams.get("token") || "").trim();
  if (!isValidPairingToken(token)) {
    return { ok: false, error: "Pairing token must be at least 32 hex characters (128-bit)." };
  }
  const transport = classifyTransport(parsed);
  const baseUrl = `${parsed.protocol}//${parsed.host}`;
  const defaultLabel = transport === "remote-https"
    ? `Remote HTTPS (${parsed.hostname})`
    : (transport === "tailscale" ? `Tailscale (${parsed.hostname})` : `Same Wi-Fi (${parsed.host})`);
  const profileId = `${transport}:${parsed.host}`.toLowerCase();
  return {
    ok: true,
    profile: {
      id: profileId,
      label: String(customLabel || defaultLabel).trim().slice(0, 80),
      baseUrl,
      mobileUrl: `${baseUrl}/mobile`,
      eventsUrl: `${baseUrl}/events`,
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80),
      protocol: parsed.protocol,
      transport,
      token,
      maskedToken: maskToken(token),
      pairedAt: Date.now()
    }
  };
}

export function parsePairingPayload(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Paste or scan a Kitchen Dashboard pairing link first." };
  }

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && typeof obj.url === "string") {
        return buildFromHttpUrl(obj.url, obj.token || "", obj.label || "");
      }
      return { ok: false, error: "JSON QR payload is missing a valid url field." };
    } catch (_err) {
      return { ok: false, error: "Malformed JSON pairing payload." };
    }
  }

  if (/^kitchen:[/][/]/i.test(trimmed)) {
    let deep;
    try {
      deep = new URL(trimmed);
    } catch (_err) {
      return { ok: false, error: "Malformed kitchen:// pairing link." };
    }
    if (deep.hostname.toLowerCase() !== "pair") {
      return { ok: false, error: "Unsupported kitchen:// deep-link action." };
    }
    const embeddedUrl = deep.searchParams.get("url");
    if (embeddedUrl) {
      return buildFromHttpUrl(embeddedUrl, deep.searchParams.get("token") || "", deep.searchParams.get("label") || "");
    }
    const host = (deep.searchParams.get("host") || "").trim();
    const port = (deep.searchParams.get("port") || "").trim();
    const schemeRaw = (deep.searchParams.get("scheme") || (port === "443" ? "https" : "http")).toLowerCase();
    const scheme = schemeRaw === "https" ? "https" : "http";
    const token = (deep.searchParams.get("token") || "").trim();
    if (!host) return { ok: false, error: "kitchen://pair link is missing host." };
    if (port && !/^\d{1,5}$/.test(port)) return { ok: false, error: "Invalid port in kitchen://pair link." };
    const built = `${scheme}://${host}${port ? `:${port}` : ""}/mobile?token=${encodeURIComponent(token)}`;
    return buildFromHttpUrl(built, token, deep.searchParams.get("label") || "");
  }

  return buildFromHttpUrl(trimmed, "", "");
}

function defaultStorageAdapter() {
  const capPrefs = typeof globalThis !== "undefined" && globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.Preferences;
  if (capPrefs && typeof capPrefs.get === "function" && typeof capPrefs.set === "function") {
    return {
      async getItem(key) {
        const res = await capPrefs.get({ key });
        return res && typeof res.value === "string" ? res.value : null;
      },
      async setItem(key, value) {
        await capPrefs.set({ key, value: String(value) });
      },
      async removeItem(key) {
        await capPrefs.remove({ key });
      }
    };
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return {
      async getItem(key) { return globalThis.localStorage.getItem(key); },
      async setItem(key, value) { globalThis.localStorage.setItem(key, String(value)); },
      async removeItem(key) { globalThis.localStorage.removeItem(key); }
    };
  }
  const mem = new Map();
  return {
    async getItem(key) { return mem.has(key) ? mem.get(key) : null; },
    async setItem(key, value) { mem.set(key, String(value)); },
    async removeItem(key) { mem.delete(key); }
  };
}

export function createPairingStore(storageAdapter) {
  const store = storageAdapter || defaultStorageAdapter();

  async function readState() {
    try {
      const raw = await store.getItem(STORAGE_KEY);
      if (!raw) return { activeId: "", profiles: [] };
      const parsed = JSON.parse(raw);
      return {
        activeId: String(parsed.activeId || ""),
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : []
      };
    } catch (_err) {
      return { activeId: "", profiles: [] };
    }
  }

  async function writeState(data) {
    await store.setItem(STORAGE_KEY, JSON.stringify(data));
  }

  return {
    async saveProfile(profile) {
      if (!profile || !isValidPairingToken(profile.token) || !profile.baseUrl) {
        throw new Error("Cannot save invalid pairing profile.");
      }
      const st = await readState();
      const idx = st.profiles.findIndex((p) => p.id === profile.id);
      const record = { ...profile, maskedToken: maskToken(profile.token) };
      if (idx >= 0) st.profiles[idx] = record;
      else st.profiles.unshift(record);
      st.profiles = st.profiles.slice(0, 8);
      st.activeId = record.id;
      await writeState(st);
      return record;
    },
    async getActiveProfile() {
      const st = await readState();
      if (!st.profiles.length) return null;
      return st.profiles.find((p) => p.id === st.activeId) || st.profiles[0] || null;
    },
    async setActiveProfile(id) {
      const st = await readState();
      const found = st.profiles.find((p) => p.id === id);
      if (!found) return null;
      st.activeId = found.id;
      await writeState(st);
      return found;
    },
    async listProfiles() {
      const st = await readState();
      return st.profiles.map((p) => ({
        id: p.id,
        label: p.label,
        baseUrl: p.baseUrl,
        transport: p.transport,
        maskedToken: maskToken(p.token),
        pairedAt: p.pairedAt,
        active: p.id === st.activeId
      }));
    },
    async removeProfile(id) {
      const st = await readState();
      st.profiles = st.profiles.filter((p) => p.id !== id);
      if (st.activeId === id) st.activeId = st.profiles[0] ? st.profiles[0].id : "";
      await writeState(st);
      return st.profiles.length;
    },
    async clearAll() {
      await store.removeItem(STORAGE_KEY);
    }
  };
}

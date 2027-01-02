const SNAPSHOT_PREFIX = "kitchen_mobile_cache_v1:";
const OUTBOX_KEY = "kitchen_mobile_outbox_v1";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const BLOCKED_OFFLINE_MUTATIONS = new Set(["approve", "reject", "execute", "stop", "run-tests", "create-ticket"]);

function createMemoryStorage() {
  const data = new Map();
  return {
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { data.set(k, String(v)); },
    removeItem(k) { data.delete(k); }
  };
}

function resolveSyncStorage(custom) {
  if (custom) return custom;
  if (typeof globalThis !== "undefined" && globalThis.localStorage) return globalThis.localStorage;
  return createMemoryStorage();
}

function sanitizeTicket(t) {
  return {
    id: String(t && t.id ? t.id : ""),
    title: String(t && t.title ? t.title : "").slice(0, 200),
    description: String(t && t.description ? t.description : "").slice(0, 4000),
    status: String(t && t.status ? t.status : "QUEUED"),
    priority: String(t && t.priority ? t.priority : "NORMAL"),
    requireHumanReview: Boolean(t && t.requireHumanReview),
    approvalDetail: String(t && t.approvalDetail ? t.approvalDetail : "").slice(0, 400),
    approvalKind: String(t && t.approvalKind ? t.approvalKind : "").slice(0, 40),
    approvalSummary: String(t && t.approvalSummary ? t.approvalSummary : "").slice(0, 400),
    comments: Array.isArray(t && t.comments)
      ? t.comments.slice(-30).map((c) => ({
        author: String(c && c.author ? c.author : "User").slice(0, 60),
        text: String(c && c.text ? c.text : "").slice(0, 2000),
        ts: Number(c && c.ts ? c.ts : 0)
      }))
      : [],
    testResults: Array.isArray(t && t.testResults)
      ? t.testResults.slice(-20).map((r) => ({
        id: String(r && r.id ? r.id : "check").slice(0, 60),
        label: String(r && r.label ? r.label : "Check").slice(0, 100),
        ok: Boolean(r && r.ok),
        output: String(r && r.output ? r.output : "").slice(0, 500)
      }))
      : [],
    outputs: t && t.outputs && typeof t.outputs === "object"
      ? Object.fromEntries(Object.entries(t.outputs).slice(0, 6).map(([k, v]) => [String(k).slice(0, 32), String(v || "").slice(0, 600)]))
      : {}
  };
}

function sanitizeAudit(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.score !== "number" || !Number.isFinite(raw.score)) return null;
  return {
    score: Math.max(0, Math.min(100, Math.round(raw.score))),
    grade: String(raw.grade || "-").slice(0, 4),
    highCount: Math.max(0, Number(raw.highCount || 0) || 0),
    totalFindings: Math.max(0, Number(raw.totalFindings || 0) || 0),
    auditedAt: Math.max(0, Number(raw.auditedAt || 0) || 0)
  };
}

function sanitizeSnapshot(raw, savedAt, expiresAt) {
  const safeAgents = {};
  if (raw && raw.agents && typeof raw.agents === "object") {
    for (const [k, v] of Object.entries(raw.agents)) {
      safeAgents[String(k).slice(0, 32)] = String(v || "IDLE").slice(0, 120);
    }
  }
  return {
    savedAt,
    expiresAt,
    projectId: String((raw && raw.projectId) || ""),
    projectName: String((raw && raw.projectName) || "Kitchen Companion").slice(0, 100),
    model: String((raw && raw.model) || "local").slice(0, 80),
    antigravityConnected: Boolean(raw && raw.antigravityConnected),
    lastAudit: sanitizeAudit(raw && raw.lastAudit),
    tickets: Array.isArray(raw && raw.tickets) ? raw.tickets.slice(0, 40).map(sanitizeTicket) : [],
    agents: safeAgents,
    testLogs: Array.isArray(raw && raw.testLogs) ? raw.testLogs.slice(-25).map((l) => String(l).slice(0, 1500)) : [],
    logs: Array.isArray(raw && raw.logs) ? raw.logs.slice(-50).map((l) => String(l).slice(0, 300)) : []
  };
}

export function createOfflineCache({ storage = null, indexedDbMirror = null, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const syncStore = resolveSyncStorage(storage);
  const keyFor = (projectKey) => SNAPSHOT_PREFIX + String(projectKey || "default");

  return {
    saveSnapshot(projectKey, snapshot) {
      const ts = now();
      const record = sanitizeSnapshot(snapshot, ts, ts + Math.max(1000, ttlMs));
      syncStore.setItem(keyFor(projectKey), JSON.stringify(record));
      if (indexedDbMirror && typeof indexedDbMirror.put === "function") {
        Promise.resolve(indexedDbMirror.put(keyFor(projectKey), record)).catch(() => {});
      }
      return record;
    },

    loadSnapshot(projectKey) {
      const raw = syncStore.getItem(keyFor(projectKey));
      if (!raw) return { hit: false, expired: false, stale: false, savedAt: 0, ageMs: 0, data: null };
      try {
        const record = JSON.parse(raw);
        const current = now();
        const ageMs = Math.max(0, current - Number(record.savedAt || 0));
        if (record.expiresAt && current > Number(record.expiresAt)) {
          syncStore.removeItem(keyFor(projectKey));
          return { hit: false, expired: true, stale: true, savedAt: Number(record.savedAt || 0), ageMs, data: null };
        }
        return {
          hit: true,
          expired: false,
          stale: ageMs > 5 * 60 * 1000,
          savedAt: Number(record.savedAt || 0),
          ageMs,
          data: record
        };
      } catch (_err) {
        return { hit: false, expired: false, stale: false, savedAt: 0, ageMs: 0, data: null };
      }
    },

    clearSnapshot(projectKey) {
      syncStore.removeItem(keyFor(projectKey));
    },

    getOfflineBannerState(snapshotResult, isOnline) {
      if (isOnline) {
        return { visible: false, mode: "live", message: "", savedAt: snapshotResult ? snapshotResult.savedAt : 0, mutationsDisabled: false };
      }
      if (snapshotResult && snapshotResult.hit && snapshotResult.data) {
        const tsIso = new Date(snapshotResult.savedAt).toISOString();
        return {
          visible: true,
          mode: "cached-readonly",
          message: `Offline read-only mode · showing ${snapshotResult.data.tickets.length} cached ticket(s) saved at ${tsIso}.`,
          savedAt: snapshotResult.savedAt,
          savedAtIso: tsIso,
          mutationsDisabled: true
        };
      }
      return {
        visible: true,
        mode: "offline-empty",
        message: snapshotResult && snapshotResult.expired
          ? "Offline · cached snapshot expired. Reconnect to sync fresh tickets."
          : "Offline · no cached snapshot yet. Connect once on Wi-Fi, Tailscale, or Remote HTTPS.",
        savedAt: 0,
        savedAtIso: "",
        mutationsDisabled: true
      };
    }
  };
}

export function createOfflineOutbox({ storage = null, now = () => Date.now() } = {}) {
  const syncStore = resolveSyncStorage(storage);

  function readQueue() {
    try {
      const raw = syncStore.getItem(OUTBOX_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (_err) {
      return [];
    }
  }

  function writeQueue(list) {
    syncStore.setItem(OUTBOX_KEY, JSON.stringify(list.slice(-25)));
  }

  return {
    canExecuteMutation(actionKind, isOnline) {
      if (isOnline) return { allowed: true, reason: "" };
      if (BLOCKED_OFFLINE_MUTATIONS.has(actionKind)) {
        return { allowed: false, offline: true, reason: `Cannot run "${actionKind}" while offline. Reconnect first.` };
      }
      return { allowed: true, offline: true, queued: true, reason: "Queued offline for sync on reconnect." };
    },

    enqueueComment({ projectId, ticketId, text, author = "Mobile Companion" }) {
      const clean = String(text || "").trim().slice(0, 2000);
      if (!ticketId || !clean) return { ok: false, error: "Ticket ID and comment text are required." };
      const q = readQueue();
      const entry = {
        id: `q-${now()}-${q.length + 1}`,
        kind: "comment",
        projectId: String(projectId || ""),
        ticketId: String(ticketId),
        author: String(author).slice(0, 60),
        text: clean,
        queuedAt: now()
      };
      q.push(entry);
      writeQueue(q);
      return { ok: true, entry, pendingCount: q.length };
    },

    listPending() {
      return readQueue();
    },

    async flushPending(executor) {
      const q = readQueue();
      if (!q.length) return { ok: true, flushed: 0, failed: 0, remaining: 0 };
      const remaining = [];
      let flushed = 0;
      let failed = 0;
      for (const item of q) {
        try {
          const res = await executor(item);
          if (res && res.ok) flushed += 1;
          else { failed += 1; remaining.push(item); }
        } catch (_err) {
          failed += 1;
          remaining.push(item);
        }
      }
      writeQueue(remaining);
      return { ok: failed === 0, flushed, failed, remaining: remaining.length };
    },

    clearPending() {
      syncStore.removeItem(OUTBOX_KEY);
    }
  };
}

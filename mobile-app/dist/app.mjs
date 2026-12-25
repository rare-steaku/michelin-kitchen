import { createPairingStore, parsePairingPayload } from "./pairing.mjs";
import { createOfflineCache, createOfflineOutbox } from "./offline-cache.mjs";
import { createBiometricGate, createDeepLinkBridge, createHapticsBridge, createNotificationBridge, createQrScanner } from "./native-bridge.mjs";

const pairingStore = createPairingStore();
const cache = createOfflineCache();
const outbox = createOfflineOutbox();
const biometric = createBiometricGate();
const scanner = createQrScanner();
const notifications = createNotificationBridge();
const haptics = createHapticsBridge();
const deepLinks = createDeepLinkBridge();

let activeProfile = null;
let liveState = { activeProjectId: "", config: {}, tickets: [], antigravity: { connected: false } };
let isOnline = typeof navigator === "undefined" ? true : navigator.onLine !== false;

function byId(id) {
  return document.getElementById(id);
}

function setOnlineControls(enabled) {
  document.querySelectorAll('[data-online-only="1"]').forEach((el) => {
    el.disabled = !enabled;
  });
}

function renderLockOverlay() {
  const overlay = byId("lock-overlay");
  if (overlay) overlay.hidden = !biometric.isLocked();
  const bioBtn = byId("btn-toggle-bio");
  if (bioBtn) bioBtn.textContent = "Biometric Lock: " + (biometric.isEnabled() ? "ON" : "OFF");
}

function renderBanner(snapshotRes) {
  const banner = byId("offline-banner");
  const title = byId("offline-banner-title");
  const msg = byId("offline-banner-msg");
  const flushBtn = byId("btn-flush-outbox");
  const info = cache.getOfflineBannerState(snapshotRes, isOnline);
  const pending = outbox.listPending();
  if (banner) banner.hidden = !info.visible && pending.length === 0;
  if (title) title.textContent = info.visible ? "Offline Read-Only Cache" : "Queued Comments Ready To Sync";
  if (msg) msg.textContent = info.visible ? info.message : `${pending.length} queued comment(s) waiting to sync.`;
  if (flushBtn) flushBtn.hidden = !(isOnline && pending.length > 0);
  setOnlineControls(isOnline);
}

async function renderProfiles() {
  const listEl = byId("profiles-list");
  if (!listEl) return;
  const profiles = await pairingStore.listProfiles();
  listEl.textContent = "";
  if (!profiles.length) {
    const empty = document.createElement("div");
    empty.className = "meta";
    empty.textContent = "No saved pairing profiles yet.";
    listEl.appendChild(empty);
    return;
  }
  profiles.forEach((p) => {
    const row = document.createElement("div");
    row.className = "ticket-card";
    const info = document.createElement("div");
    info.innerHTML = "";
    const title = document.createElement("strong");
    title.textContent = p.label + (p.active ? " (Active)" : "");
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${p.baseUrl} · token ${p.maskedToken}`;
    info.appendChild(title);
    info.appendChild(meta);
    const actions = document.createElement("div");
    actions.className = "row";
    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "btn green compact";
    useBtn.textContent = "Connect";
    useBtn.addEventListener("click", async () => {
      activeProfile = await pairingStore.setActiveProfile(p.id);
      showDashboard();
      await syncNow();
    });
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn red compact";
    delBtn.textContent = "Remove";
    delBtn.addEventListener("click", async () => {
      await pairingStore.removeProfile(p.id);
      activeProfile = await pairingStore.getActiveProfile();
      await renderProfiles();
    });
    actions.appendChild(useBtn);
    actions.appendChild(delBtn);
    row.appendChild(info);
    row.appendChild(actions);
    listEl.appendChild(row);
  });
}

let pollTimer = null;

function stopLivePoll() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startLivePoll() {
  stopLivePoll();
  pollTimer = setInterval(() => {
    if (activeProfile && !document.hidden && !byId("screen-dashboard").hidden) {
      syncNow();
    }
  }, 5000);
}

function showPairScreen() {
  stopLivePoll();
  byId("screen-pair").hidden = false;
  byId("screen-dashboard").hidden = true;
  const banner = byId("offline-banner");
  if (banner) banner.hidden = true;
  const pill = byId("conn-pill");
  if (pill) { pill.textContent = "PAIR"; pill.className = "pill"; }
  renderProfiles();
}

function showDashboard() {
  byId("screen-pair").hidden = true;
  byId("screen-dashboard").hidden = false;
  renderDashboard();
  startLivePoll();
}

async function apiRequest(path, opts = {}) {
  if (!activeProfile) throw new Error("Not paired.");
  const headers = { ...(opts.headers || {}), "x-kitchen-token": activeProfile.token };
  const res = await fetch(`${activeProfile.baseUrl}${path}`, { ...opts, headers });
  const data = await res.json();
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function renderAlerts() {
  const wrap = byId("alerts-list");
  if (!wrap) return;
  const hist = notifications.getHistory();
  wrap.textContent = "";
  if (!hist.length) {
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = "Approval, shipped, and test failure alerts will appear here.";
    wrap.appendChild(m);
    return;
  }
  hist.slice(0, 6).forEach((item) => {
    const el = document.createElement("div");
    el.className = "ticket-desc";
    el.textContent = `${item.title} — ${item.body}`;
    wrap.appendChild(el);
  });
}

function renderDashboard() {
  const brand = byId("app-brand");
  const sub = byId("app-sub");
  const pill = byId("conn-pill");
  if (brand) brand.textContent = (liveState.config && liveState.config.projectName) || "KITCHEN COMPANION";
  if (sub) sub.textContent = activeProfile ? `${activeProfile.label} · ${(liveState.tickets || []).length} ticket(s)` : "Not paired";
  if (pill) {
    if (!isOnline) { pill.textContent = "OFFLINE"; pill.className = "pill off"; }
    else if (activeProfile) {
      pill.textContent = activeProfile.transport === "remote-https" ? "HTTPS" : (activeProfile.transport === "tailscale" ? "TAILSCALE" : "WI-FI");
      pill.className = "pill on";
    }
  }

  const apprCard = byId("approval-card");
  const pending = (liveState.tickets || []).find((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED");
  if (apprCard) {
    apprCard.hidden = !pending;
    if (pending) {
      byId("approval-id").textContent = `${pending.id} · ${pending.status.replace(/_/g, " ")}`;
      byId("approval-body").textContent = pending.title + (pending.approvalDetail ? ` — ${pending.approvalDetail}` : "");
      apprCard.dataset.ticketId = pending.id;
      apprCard.dataset.mode = pending.status;
    }
  }

  const list = byId("tickets-list");
  if (list) {
    list.textContent = "";
    const tickets = liveState.tickets || [];
    if (!tickets.length) {
      const m = document.createElement("div");
      m.className = "meta";
      m.textContent = "No tickets available.";
      list.appendChild(m);
    }
    tickets.slice(0, 15).forEach((t) => {
      const card = document.createElement("div");
      card.className = "ticket-card" + (t.status === "HUMAN_REVIEW" ? " review" : (t.status === "APPROVAL_NEEDED" ? " approval" : ""));
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${t.id} · ${t.status.replace(/_/g, " ")}`;
      const title = document.createElement("strong");
      title.textContent = t.title;
      const desc = document.createElement("div");
      desc.className = "ticket-desc";
      desc.textContent = t.description || "No description.";
      const shareBtn = document.createElement("button");
      shareBtn.type = "button";
      shareBtn.className = "btn ghost compact";
      shareBtn.textContent = "Share Summary";
      shareBtn.addEventListener("click", () => {
        deepLinks.shareSummary({
          title: `${t.id}: ${t.title}`,
          text: `${t.id} (${t.status}) — ${t.description || t.title}`
        });
      });
      card.appendChild(meta);
      card.appendChild(title);
      card.appendChild(desc);
      card.appendChild(shareBtn);
      list.appendChild(card);
    });
  }
  renderAlerts();
  renderLockOverlay();
}

async function syncNow() {
  if (!activeProfile) return;
  try {
    const data = await apiRequest("/api/state");
    if (data && data.activeProjectId) {
      isOnline = true;
      liveState = data;
      const saved = cache.saveSnapshot(activeProfile.id, {
        projectId: data.activeProjectId,
        projectName: data.config && data.config.projectName,
        model: data.config && data.config.llm && data.config.llm.model,
        antigravityConnected: Boolean(data.antigravity && data.antigravity.connected),
        tickets: data.tickets || []
      });
      const pendingReview = (data.tickets || []).find((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED");
      if (pendingReview) {
        await notifications.notifyKitchenEvent({ kind: pendingReview.status, ticketId: pendingReview.id, detail: pendingReview.title });
      }
      renderBanner({ hit: true, savedAt: saved.savedAt, data: saved });
      renderDashboard();
      return;
    }
  } catch (_err) {
    isOnline = false;
  }
  const snap = cache.loadSnapshot(activeProfile.id);
  if (snap.hit && snap.data) {
    liveState = {
      activeProjectId: snap.data.projectId,
      config: { projectName: snap.data.projectName, llm: { model: snap.data.model } },
      antigravity: { connected: snap.data.antigravityConnected },
      tickets: snap.data.tickets
    };
  }
  renderBanner(snap);
  renderDashboard();
}

async function pairFromRaw(rawText) {
  const msg = byId("pair-msg");
  const parsed = parsePairingPayload(rawText);
  if (!parsed.ok) {
    if (msg) msg.textContent = parsed.error;
    await haptics.trigger("error");
    return;
  }
  activeProfile = await pairingStore.saveProfile(parsed.profile);
  if (msg) msg.textContent = `Paired ${activeProfile.label} (${activeProfile.maskedToken}).`;
  await haptics.trigger("pair");
  showDashboard();
  await syncNow();
}

async function init() {
  const capBadge = byId("scanner-cap");
  if (capBadge) capBadge.textContent = scanner.getCapability().toUpperCase();

  byId("btn-scan-qr").addEventListener("click", async () => {
    const msg = byId("pair-msg");
    const res = await scanner.scan();
    if (res.ok) {
      byId("pair-input").value = res.rawValue;
      await pairFromRaw(res.rawValue);
    } else if (msg) {
      msg.textContent = res.error;
      byId("pair-input").focus();
    }
  });

  byId("btn-pair-submit").addEventListener("click", () => pairFromRaw(byId("pair-input").value));
  byId("btn-switch-pair").addEventListener("click", showPairScreen);
  byId("btn-refresh").addEventListener("click", syncNow);
  byId("btn-reconnect").addEventListener("click", syncNow);

  byId("btn-flush-outbox").addEventListener("click", async () => {
    await outbox.flushPending((item) => apiRequest(`/api/tickets/${encodeURIComponent(item.ticketId)}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: item.projectId, author: item.author, text: item.text })
    }));
    await syncNow();
  });

  byId("btn-approve").addEventListener("click", async () => {
    const gate = outbox.canExecuteMutation("approve", isOnline);
    if (!gate.allowed) return;
    const card = byId("approval-card");
    const ticketId = card.dataset.ticketId;
    const decision = card.dataset.mode === "APPROVAL_NEEDED" ? "send-approve" : "approve";
    const comment = byId("approval-note").value.trim() || "Approved from Kitchen Companion App.";
    await apiRequest("/api/approvals/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: liveState.activeProjectId, ticketId, decision, comment })
    });
    byId("approval-note").value = "";
    await haptics.trigger("approve");
    await syncNow();
  });

  byId("btn-reject").addEventListener("click", async () => {
    const gate = outbox.canExecuteMutation("reject", isOnline);
    if (!gate.allowed) return;
    const card = byId("approval-card");
    const ticketId = card.dataset.ticketId;
    const comment = byId("approval-note").value.trim() || "Changes requested from Kitchen Companion App.";
    await apiRequest("/api/approvals/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: liveState.activeProjectId, ticketId, decision: "reject", comment })
    });
    byId("approval-note").value = "";
    await haptics.trigger("reject");
    await syncNow();
  });

  byId("btn-stop").addEventListener("click", async () => {
    if (!outbox.canExecuteMutation("stop", isOnline).allowed) return;
    await apiRequest("/api/run/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: liveState.activeProjectId })
    });
    await haptics.trigger("reject");
    await syncNow();
  });

  byId("btn-toggle-bio").addEventListener("click", () => {
    biometric.setEnabled(!biometric.isEnabled());
    renderLockOverlay();
  });

  byId("btn-unlock").addEventListener("click", async () => {
    const res = await biometric.unlock({ fallbackPasscode: byId("lock-passcode").value });
    byId("lock-msg").textContent = res.ok ? "" : (res.error || "Unlock failed");
    renderLockOverlay();
  });

  byId("btn-enable-alerts").addEventListener("click", async () => {
    await notifications.requestPermission();
    await notifications.registerPush();
    renderAlerts();
  });

  deepLinks.listen((url) => {
    const parsed = deepLinks.parseDeepLink(url);
    if (parsed.ok && parsed.action === "pair") pairFromRaw(parsed.rawUrl);
  });

  window.addEventListener("online", () => { isOnline = true; syncNow(); });
  window.addEventListener("offline", () => { isOnline = false; syncNow(); });
  window.addEventListener("pagehide", () => { stopLivePoll(); });
  document.addEventListener("visibilitychange", () => {
    biometric.onAppStateChange(!document.hidden);
    renderLockOverlay();
  });

  activeProfile = await pairingStore.getActiveProfile();
  renderLockOverlay();
  if (activeProfile) {
    showDashboard();
    await syncNow();
  } else {
    showPairScreen();
  }
}

init();

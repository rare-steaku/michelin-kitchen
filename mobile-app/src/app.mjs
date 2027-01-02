import { createPairingStore, parsePairingPayload } from "./pairing.mjs";
import { createOfflineCache, createOfflineOutbox } from "./offline-cache.mjs";
import { createBiometricGate, createDeepLinkBridge, createHapticsBridge, createNotificationBridge, createQrScanner } from "./native-bridge.mjs";
import { deriveAgentStates, extractAuditBadge, filterMobileTickets, selectRunnableTestTarget } from "./kitchen-state.mjs";

const pairingStore = createPairingStore();
const cache = createOfflineCache();
const outbox = createOfflineOutbox();
const biometric = createBiometricGate();
const scanner = createQrScanner();
const notifications = createNotificationBridge();
const haptics = createHapticsBridge();
const deepLinks = createDeepLinkBridge();

let activeProfile = null;
let liveState = { activeProjectId: "", config: {}, tickets: [], shipped: [], lastAudit: null, auditHistory: [], antigravity: { connected: false } };
let latestTestLog = "";
let expandedTicketIds = new Set();
let ticketSearchQuery = "";
let ticketStatusFilter = "all";
let isOnline = typeof navigator === "undefined" ? true : navigator.onLine !== false;
let pollTimer = null;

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
  const lockNowBtn = byId("btn-bio-lock-now");
  if (lockNowBtn) lockNowBtn.hidden = !biometric.isEnabled();
  const statusEl = byId("bio-status-msg");
  if (statusEl) {
    statusEl.textContent = biometric.hasWebFallbackPasscode()
      ? "Web preview fallback passcode is set (Face ID / Touch ID remains primary on native iOS/Android)."
      : "Face ID / Touch ID is primary on iOS/Android. Optionally set a web preview fallback passcode:";
  }
}

function renderBanner(snapshotRes) {
  const banner = byId("offline-banner");
  const title = byId("offline-banner-title");
  const msg = byId("offline-banner-msg");
  const flushBtn = byId("btn-flush-outbox");
  const onPairScreen = !activeProfile || (byId("screen-pair") && !byId("screen-pair").hidden);
  if (onPairScreen) {
    if (banner) banner.hidden = true;
    return;
  }
  const info = cache.getOfflineBannerState(snapshotRes, isOnline);
  const pending = outbox.listPending();
  if (banner) banner.hidden = !info.visible && pending.length === 0;
  if (title) title.textContent = info.visible ? "Offline Read-Only Cache" : "Queued Comments Ready To Sync";
  if (msg) {
    msg.textContent = info.visible
      ? (info.message + (pending.length ? ` (${pending.length} queued comment(s))` : ""))
      : `${pending.length} queued comment(s) waiting to sync.`;
  }
  if (flushBtn) {
    flushBtn.hidden = !(isOnline && pending.length > 0);
    flushBtn.textContent = pending.length > 0 ? `Sync Queued Comments (${pending.length})` : "Sync Queued Comments";
  }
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

function stopLivePoll() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startLivePoll() {
  stopLivePoll();
  pollTimer = setInterval(() => {
    if (activeProfile && isOnline && !document.hidden && byId("screen-dashboard") && !byId("screen-dashboard").hidden) {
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
  const auditPill = byId("audit-pill");
  if (auditPill) auditPill.hidden = true;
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

function renderAgents() {
  const derived = deriveAgentStates(liveState);
  for (const [id, info] of Object.entries(derived)) {
    const box = document.querySelector(`[data-agent="${id}"]`);
    if (!box) continue;
    box.classList.toggle("active", Boolean(info.active));
    const span = box.querySelector("span");
    if (span) span.textContent = info.label;
  }
  return Object.fromEntries(Object.entries(derived).map(([k, v]) => [k, v.label]));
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

async function reportActionError(err, fallbackMsg) {
  const msgEl = byId("app-form-msg");
  const text = (err && err.message) || fallbackMsg || "Action failed.";
  if (msgEl) msgEl.textContent = text;
  await haptics.trigger("error");
}

async function submitApproval(ticketId, mode, decisionOverride, noteText) {
  if (!ticketId || !outbox.canExecuteMutation(decisionOverride === "reject" ? "reject" : "approve", isOnline).allowed) return;
  const decision = decisionOverride || (mode === "APPROVAL_NEEDED" ? "send-approve" : "approve");
  const defaultNote = decision === "reject"
    ? "Changes requested from Kitchen Companion App."
    : "Approved from Kitchen Companion App.";
  try {
    await apiRequest("/api/approvals/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: liveState.activeProjectId, ticketId, decision, comment: noteText || defaultNote })
    });
    await haptics.trigger(decision === "reject" ? "reject" : "approve");
    await syncNow();
  } catch (err) {
    await reportActionError(err, "Approval request failed.");
  }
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
  const auditPill = byId("audit-pill");
  if (auditPill) {
    const auditInfo = extractAuditBadge(liveState);
    auditPill.hidden = !auditInfo.visible;
    if (auditInfo.visible) {
      auditPill.textContent = auditInfo.label;
      auditPill.className = "pill " + auditInfo.tone;
      auditPill.title = auditInfo.title;
    }
  }

  renderAgents();

  const lastTestEl = byId("app-last-test");
  if (lastTestEl) {
    lastTestEl.hidden = !latestTestLog;
    if (latestTestLog) lastTestEl.textContent = latestTestLog;
  }

  const apprCard = byId("approval-card");
  const pending = (liveState.tickets || []).find((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED");
  if (apprCard) {
    apprCard.hidden = !pending;
    if (pending) {
      byId("approval-id").textContent = `${pending.id} · ${pending.status === "HUMAN_REVIEW" ? "READY TO SHIP" : "AGENT PERMISSION"}`;
      const shortSummary = pending.approvalSummary || pending.approvalDetail || (pending.outputs && (pending.outputs.builder || pending.outputs.reviewer)) || "Waiting for your approval.";
      byId("approval-body").textContent = `${pending.title} — ${shortSummary}`;
      apprCard.dataset.ticketId = pending.id;
      apprCard.dataset.mode = pending.status;
    }
  }

  renderTicketsSection();
  renderAlerts();
  renderLockOverlay();
  setOnlineControls(isOnline);
}

function renderTicketsSection() {
  const pendingOutbox = outbox.listPending();
  const list = byId("tickets-list");
  if (!list) return;
  list.textContent = "";
  const allTickets = liveState.tickets || [];
  const filteredTickets = filterMobileTickets(allTickets, ticketSearchQuery, ticketStatusFilter);
  const countEl = byId("app-ticket-count");
  const isFiltered = ticketStatusFilter !== "all" || Boolean(ticketSearchQuery.trim());
  if (countEl) {
    countEl.hidden = !isFiltered;
    if (isFiltered) {
      countEl.textContent = `Showing ${filteredTickets.length} of ${allTickets.length} ticket(s)`;
    }
  }
  if (!allTickets.length) {
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = "No tickets available.";
    list.appendChild(m);
    return;
  }
  if (!filteredTickets.length) {
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = "No tickets match your current search or filter.";
    list.appendChild(m);
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn gold compact";
    resetBtn.textContent = "Reset Filter";
    resetBtn.addEventListener("click", () => {
      ticketSearchQuery = "";
      ticketStatusFilter = "all";
      const searchEl = byId("app-ticket-search");
      if (searchEl) searchEl.value = "";
      document.querySelectorAll("[data-mfilter]").forEach((el) => {
        el.classList.toggle("active", el.getAttribute("data-mfilter") === "all");
      });
      renderTicketsSection();
    });
    list.appendChild(resetBtn);
    return;
  }
  filteredTickets.slice(0, isFiltered ? 25 : 15).forEach((t) => {
      const isReview = t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED";
      const isOpen = expandedTicketIds.has(t.id);
      const card = document.createElement("div");
      card.className = "ticket-card"
        + (t.status === "HUMAN_REVIEW" ? " review" : (t.status === "APPROVAL_NEEDED" ? " approval" : ""))
        + (isOpen ? " open" : "");
      card.dataset.ticketId = t.id;

      const head = document.createElement("div");
      head.className = "ticket-head";
      const headInfo = document.createElement("div");
      headInfo.className = "ticket-head-info";
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${t.id} · ${t.status.replace(/_/g, " ")}${t.priority && t.priority !== "NORMAL" ? ` · ${t.priority}` : ""}`;
      const title = document.createElement("div");
      title.className = "ticket-title";
      title.textContent = t.title;
      headInfo.appendChild(meta);
      headInfo.appendChild(title);

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn ghost compact";
      toggleBtn.dataset.expandTicket = t.id;
      toggleBtn.textContent = isOpen ? "Hide" : "Details";
      toggleBtn.addEventListener("click", () => {
        if (expandedTicketIds.has(t.id)) expandedTicketIds.delete(t.id);
        else expandedTicketIds.add(t.id);
        renderDashboard();
      });
      head.appendChild(headInfo);
      head.appendChild(toggleBtn);
      card.appendChild(head);

      const actionRow = document.createElement("div");
      actionRow.className = "row";
      if (isReview) {
        const qApprove = document.createElement("button");
        qApprove.type = "button";
        qApprove.className = "btn green compact";
        qApprove.dataset.onlineOnly = "1";
        qApprove.disabled = !isOnline;
        qApprove.textContent = "Quick Approve";
        qApprove.addEventListener("click", () => submitApproval(t.id, t.status, null, ""));
        const qReject = document.createElement("button");
        qReject.type = "button";
        qReject.className = "btn red compact";
        qReject.dataset.onlineOnly = "1";
        qReject.disabled = !isOnline;
        qReject.textContent = "Changes";
        qReject.addEventListener("click", () => submitApproval(t.id, t.status, "reject", ""));
        actionRow.appendChild(qApprove);
        actionRow.appendChild(qReject);
      } else {
        const runBtn = document.createElement("button");
        runBtn.type = "button";
        runBtn.className = "btn green compact";
        runBtn.dataset.onlineOnly = "1";
        runBtn.disabled = !isOnline;
        runBtn.textContent = t.status === "SHIPPED" ? "Re-run" : "Run";
        runBtn.addEventListener("click", async () => {
          if (!outbox.canExecuteMutation("execute", isOnline).allowed) return;
          try {
            await apiRequest(`/api/tickets/${encodeURIComponent(t.id)}/execute?projectId=${encodeURIComponent(liveState.activeProjectId)}`, { method: "POST" });
            await syncNow();
          } catch (err) {
            await reportActionError(err, `Could not start ${t.id}.`);
          }
        });
        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.className = "btn ghost compact";
        shareBtn.textContent = "Share";
        shareBtn.addEventListener("click", async () => {
          const shareRes = await deepLinks.shareSummary({
            title: `${t.id}: ${t.title}`,
            text: `${t.id} (${t.status}) — ${t.description || t.title}`
          });
          if (!shareRes.ok && typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            try {
              await navigator.clipboard.writeText(shareRes.text);
              const msgEl = byId("app-form-msg");
              if (msgEl) msgEl.textContent = `Copied ${t.id} summary to clipboard.`;
              await haptics.trigger("tap");
            } catch (_err) { }
          }
        });
        actionRow.appendChild(runBtn);
        actionRow.appendChild(shareBtn);
      }
      card.appendChild(actionRow);

      const detail = document.createElement("div");
      detail.className = "ticket-detail";

      const desc = document.createElement("div");
      desc.className = "ticket-desc";
      desc.textContent = t.description || "No additional description provided.";
      detail.appendChild(desc);

      const testResults = Array.isArray(t.testResults) ? t.testResults : [];
      const outputEntries = t.outputs && typeof t.outputs === "object" ? Object.entries(t.outputs).filter(([, v]) => Boolean(v)) : [];
      if (testResults.length > 0 || outputEntries.length > 0) {
        const tLbl = document.createElement("div");
        tLbl.className = "meta";
        tLbl.textContent = "Verification & Stage Output:";
        detail.appendChild(tLbl);
        const tBox = document.createElement("div");
        tBox.className = "test-box";
        testResults.forEach((tr) => {
          const b = document.createElement("span");
          b.className = "test-badge " + (tr.ok ? "pass" : "fail");
          b.textContent = `${tr.ok ? "PASS: " : "FAIL: "}${tr.label || tr.id || "Check"}`;
          tBox.appendChild(b);
          if (tr.output) {
            const o = document.createElement("div");
            o.textContent = tr.output;
            tBox.appendChild(o);
          }
        });
        outputEntries.forEach(([stage, text]) => {
          const line = document.createElement("div");
          line.textContent = `[${stage.toUpperCase()}] ${String(text).slice(0, 320)}`;
          tBox.appendChild(line);
        });
        detail.appendChild(tBox);
      }

      const ticketComments = Array.isArray(t.comments) ? t.comments : [];
      const queuedForTicket = pendingOutbox.filter((q) => q.ticketId === t.id);
      const cHead = document.createElement("div");
      cHead.className = "meta";
      cHead.textContent = `Comments (${ticketComments.length}${queuedForTicket.length ? ` + ${queuedForTicket.length} queued` : ""}):`;
      detail.appendChild(cHead);

      const cList = document.createElement("div");
      cList.className = "cmt-list";
      if (ticketComments.length === 0 && queuedForTicket.length === 0) {
        const none = document.createElement("div");
        none.className = "meta";
        none.textContent = "No comments yet.";
        cList.appendChild(none);
      } else {
        ticketComments.forEach((c) => {
          const item = document.createElement("div");
          item.className = "cmt-item";
          const ch = document.createElement("div");
          ch.className = "cmt-head";
          ch.textContent = (c.author || "User") + (c.ts ? ` · ${new Date(c.ts).toLocaleTimeString()}` : "");
          const cb = document.createElement("div");
          cb.textContent = c.text || "";
          item.appendChild(ch);
          item.appendChild(cb);
          cList.appendChild(item);
        });
        queuedForTicket.forEach((q) => {
          const item = document.createElement("div");
          item.className = "cmt-item queued";
          const ch = document.createElement("div");
          ch.className = "cmt-head";
          ch.textContent = `${q.author || "Kitchen Companion App"} · QUEUED OFFLINE`;
          const cb = document.createElement("div");
          cb.textContent = q.text || "";
          item.appendChild(ch);
          item.appendChild(cb);
          cList.appendChild(item);
        });
      }
      detail.appendChild(cList);

      const cInput = document.createElement("input");
      cInput.type = "text";
      cInput.placeholder = isOnline ? `Add a comment on ${t.id}...` : `Draft offline comment for ${t.id}...`;
      cInput.dataset.commentInput = t.id;
      const cBtn = document.createElement("button");
      cBtn.type = "button";
      cBtn.className = isOnline ? "btn blue compact" : "btn gold compact";
      cBtn.dataset.commentSubmit = t.id;
      cBtn.textContent = isOnline ? "Post Comment" : "Queue Comment (Offline)";
      cBtn.addEventListener("click", async () => {
        const text = cInput.value.trim();
        if (!text) return;
        if (!isOnline) {
          outbox.enqueueComment({ projectId: liveState.activeProjectId, ticketId: t.id, author: "Kitchen Companion App", text });
          cInput.value = "";
          await haptics.trigger("tap");
          renderBanner(activeProfile ? cache.loadSnapshot(activeProfile.id) : null);
          renderDashboard();
          return;
        }
        try {
          await apiRequest(`/api/tickets/${encodeURIComponent(t.id)}/comments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ projectId: liveState.activeProjectId, author: "Kitchen Companion App", text })
          });
          cInput.value = "";
          await haptics.trigger("tap");
          await syncNow();
        } catch (_err) {
          isOnline = false;
          outbox.enqueueComment({ projectId: liveState.activeProjectId, ticketId: t.id, author: "Kitchen Companion App", text });
          cInput.value = "";
          renderBanner(activeProfile ? cache.loadSnapshot(activeProfile.id) : null);
          renderDashboard();
        }
      });
      detail.appendChild(cInput);
      detail.appendChild(cBtn);

      card.appendChild(detail);
      list.appendChild(card);
    });
  setOnlineControls(isOnline);
}

async function syncNow() {
  if (!activeProfile) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    isOnline = false;
  } else {
    try {
      const data = await apiRequest("/api/state");
      if (data && data.activeProjectId) {
        isOnline = true;
        liveState = data;
        const agentMap = renderAgents();
        const saved = cache.saveSnapshot(activeProfile.id, {
          projectId: data.activeProjectId,
          projectName: data.config && data.config.projectName,
          model: data.config && data.config.llm && data.config.llm.model,
          antigravityConnected: Boolean(data.antigravity && data.antigravity.connected),
          lastAudit: data.lastAudit || (Array.isArray(data.auditHistory) && data.auditHistory.length ? data.auditHistory[data.auditHistory.length - 1] : null),
          tickets: data.tickets || [],
          agents: agentMap,
          testLogs: latestTestLog ? [latestTestLog] : []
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
  }
  const snap = cache.loadSnapshot(activeProfile.id);
  if (snap.hit && snap.data) {
    liveState = {
      activeProjectId: snap.data.projectId,
      config: { projectName: snap.data.projectName, llm: { model: snap.data.model } },
      antigravity: { connected: snap.data.antigravityConnected },
      lastAudit: snap.data.lastAudit || null,
      auditHistory: snap.data.lastAudit ? [snap.data.lastAudit] : [],
      tickets: snap.data.tickets,
      shipped: []
    };
    if (Array.isArray(snap.data.testLogs) && snap.data.testLogs.length > 0 && !latestTestLog) {
      latestTestLog = snap.data.testLogs[snap.data.testLogs.length - 1];
    }
  }
  renderBanner(snap);
  renderDashboard();
}

async function createAppTicket(andRun) {
  if (!outbox.canExecuteMutation("create-ticket", isOnline).allowed) return;
  const titleEl = byId("app-t-title");
  const descEl = byId("app-t-desc");
  const revEl = byId("app-t-review");
  const msgEl = byId("app-form-msg");
  const title = titleEl ? titleEl.value.trim() : "";
  const description = descEl ? descEl.value.trim() : "";
  const requireHumanReview = revEl ? Boolean(revEl.checked) : false;
  if (!title && !description) {
    if (msgEl) msgEl.textContent = "Enter a task title or description first.";
    return;
  }
  try {
    const cr = await apiRequest("/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: liveState.activeProjectId,
        title: title || description.slice(0, 60),
        description: description || title,
        requireHumanReview
      })
    });
    if (titleEl) titleEl.value = "";
    if (descEl) descEl.value = "";
    await haptics.trigger("tap");
    if (!andRun) {
      if (msgEl) msgEl.textContent = `Added ${cr.ticket.id} to queue.`;
      await syncNow();
      return;
    }
    const ex = await apiRequest(`/api/tickets/${encodeURIComponent(cr.ticket.id)}/execute?projectId=${encodeURIComponent(liveState.activeProjectId)}`, { method: "POST" });
    if (msgEl) msgEl.textContent = ex.ok ? `Created & started ${cr.ticket.id}.` : (ex.error || `Created ${cr.ticket.id}.`);
    await syncNow();
  } catch (err) {
    if (msgEl) msgEl.textContent = err.message || "Could not create ticket.";
  }
}

async function runProjectTests() {
  if (!outbox.canExecuteMutation("run-tests", isOnline).allowed) return;
  const btn = byId("btn-run-tests");
  if (btn) { btn.disabled = true; btn.textContent = "Running..."; }
  try {
    const runnables = await apiRequest(`/api/project/runnables?projectId=${encodeURIComponent(liveState.activeProjectId)}`);
    const chosen = selectRunnableTestTarget(runnables);
    if (!chosen) {
      latestTestLog = "No test/ files or verify/test npm scripts detected in this repo yet. Add a test in Tools -> Tests on desktop.";
      renderDashboard();
      return;
    }
    const res = await apiRequest("/api/project/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: liveState.activeProjectId, kind: chosen.kind, target: chosen.target })
    });
    const summary = `${res.command || chosen.label}: ${res.ok ? "PASS" : "FAIL"} (${res.durationMs || 0}ms)`;
    latestTestLog = [summary, res.stdout || "", res.stderr || res.error || ""].filter(Boolean).join("\n").slice(-2400);
    if (!res.ok) {
      await notifications.notifyKitchenEvent({ kind: "TEST_FAILED", detail: summary });
      await haptics.trigger("error");
    } else {
      await haptics.trigger("approve");
    }
    await syncNow();
  } catch (err) {
    latestTestLog = `Test run error: ${err.message || "unknown"}`;
    renderDashboard();
  } finally {
    if (btn) {
      btn.textContent = "Run Tests";
      btn.disabled = !isOnline;
    }
  }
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
  byId("btn-reconnect").addEventListener("click", () => { isOnline = true; syncNow(); });
  byId("btn-run-tests").addEventListener("click", runProjectTests);
  const searchEl = byId("app-ticket-search");
  if (searchEl) {
    searchEl.addEventListener("input", (ev) => {
      ticketSearchQuery = ev.target.value || "";
      renderTicketsSection();
    });
  }
  document.querySelectorAll("[data-mfilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      ticketStatusFilter = btn.getAttribute("data-mfilter") || "all";
      document.querySelectorAll("[data-mfilter]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderTicketsSection();
    });
  });

  byId("btn-app-prep").addEventListener("click", async () => {
    if (!outbox.canExecuteMutation("create-ticket", isOnline).allowed) return;
    const descEl = byId("app-t-desc");
    const msgEl = byId("app-form-msg");
    const text = descEl ? descEl.value.trim() : "";
    if (!text) { if (msgEl) msgEl.textContent = "Type what you want first."; return; }
    if (msgEl) msgEl.textContent = "Prepping with skill...";
    try {
      const res = await apiRequest("/api/prompt/rephrase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: liveState.activeProjectId, text, mode: "prep" })
      });
      if (descEl && res.rephrased) descEl.value = res.rephrased;
      if (msgEl) msgEl.textContent = "Prepped with installed skill rules.";
    } catch (err) {
      if (msgEl) msgEl.textContent = err.message || "Prep failed.";
    }
  });
  byId("btn-app-add-only").addEventListener("click", () => createAppTicket(false));
  byId("btn-app-add-run").addEventListener("click", () => createAppTicket(true));

  byId("btn-flush-outbox").addEventListener("click", async () => {
    await outbox.flushPending((item) => apiRequest(`/api/tickets/${encodeURIComponent(item.ticketId)}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: item.projectId, author: item.author, text: item.text })
    }));
    await haptics.trigger("approve");
    await syncNow();
  });

  byId("btn-approve").addEventListener("click", async () => {
    const card = byId("approval-card");
    const note = byId("approval-note").value.trim();
    byId("approval-note").value = "";
    await submitApproval(card.dataset.ticketId, card.dataset.mode, null, note);
  });

  byId("btn-reject").addEventListener("click", async () => {
    const card = byId("approval-card");
    const note = byId("approval-note").value.trim();
    byId("approval-note").value = "";
    await submitApproval(card.dataset.ticketId, card.dataset.mode, "reject", note);
  });

  byId("btn-stop").addEventListener("click", async () => {
    if (!outbox.canExecuteMutation("stop", isOnline).allowed) return;
    try {
      await apiRequest("/api/run/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: liveState.activeProjectId })
      });
      await haptics.trigger("reject");
      await syncNow();
    } catch (err) {
      await reportActionError(err, "Could not stop active run.");
    }
  });

  byId("btn-toggle-bio").addEventListener("click", () => {
    biometric.setEnabled(!biometric.isEnabled());
    renderLockOverlay();
  });

  byId("btn-bio-set-code").addEventListener("click", () => {
    const input = byId("bio-passcode-setup");
    const code = input ? input.value.trim() : "";
    if (!code) return;
    biometric.setWebFallbackPasscode(code);
    if (input) input.value = "";
    renderLockOverlay();
  });

  byId("btn-bio-clear-code").addEventListener("click", () => {
    biometric.clearWebFallbackPasscode();
    renderLockOverlay();
  });

  byId("btn-bio-lock-now").addEventListener("click", () => {
    biometric.lock();
    renderLockOverlay();
  });

  byId("btn-unlock").addEventListener("click", async () => {
    const res = await biometric.unlock({ fallbackPasscode: byId("lock-passcode").value });
    byId("lock-msg").textContent = res.ok ? "" : (res.error || "Unlock failed");
    if (res.ok) byId("lock-passcode").value = "";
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

  window.addEventListener("online", () => {
    isOnline = true;
    if (activeProfile && byId("screen-pair").hidden) syncNow();
  });
  window.addEventListener("offline", () => {
    isOnline = false;
    if (activeProfile && byId("screen-pair").hidden) {
      renderBanner(cache.loadSnapshot(activeProfile.id));
      renderDashboard();
    } else {
      const banner = byId("offline-banner");
      if (banner) banner.hidden = true;
    }
  });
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

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import { encodeQrMatrix, generateQrSvg } from "./qr-encoder.mjs";
import { findExecutableBinary, timingSafeStringEqual } from "./runtime-utils.mjs";

export { encodeQrMatrix, generateQrSvg };

function isTailscaleCgnat(addr) {
  const parts = String(addr || "").split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function detectLanIpv4() {
  const nets = os.networkInterfaces();
  const preferred = [];
  const fallback = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const info of list || []) {
      if (!info || info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.") || isTailscaleCgnat(info.address)) continue;
      if (/^(?:en0|wlan0|wi-fi|wifi|eth0)/i.test(name)) preferred.push(info.address);
      else fallback.push(info.address);
    }
  }
  return preferred[0] || fallback[0] || "127.0.0.1";
}

export function detectTailscaleIpv4() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (!info || info.family !== "IPv4" || info.internal) continue;
      if (isTailscaleCgnat(info.address)) return info.address;
    }
  }
  return "";
}

function findTunnelBinary(name, envKey, extraPaths = []) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return findExecutableBinary({
    names: [`${name}${suffix}`],
    envKey,
    extraPaths,
    requireExecutable: false
  }) || "";
}

export function detectRemoteProviders() {
  const isWin = process.platform === "win32";
  const cloudflaredBin = findTunnelBinary("cloudflared", "MOBILE_CLOUDFLARED_BIN", []);
  const tailscaleBin = findTunnelBinary("tailscale", "MOBILE_TAILSCALE_BIN", isWin
    ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
    : ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
  const ngrokBin = findTunnelBinary("ngrok", "MOBILE_NGROK_BIN", []);
  const tailscaleIp = detectTailscaleIpv4();
  return {
    tailscale: {
      installed: Boolean(tailscaleBin || tailscaleIp),
      active: Boolean(tailscaleIp),
      ip: tailscaleIp,
      installCmd: isWin ? "winget install Tailscale.Tailscale" : "brew install --cask tailscale"
    },
    cloudflared: {
      installed: Boolean(cloudflaredBin),
      bin: cloudflaredBin,
      installCmd: isWin ? "winget install Cloudflare.cloudflared" : "brew install cloudflared"
    },
    ngrok: {
      installed: Boolean(ngrokBin),
      bin: ngrokBin,
      installCmd: isWin ? "winget install Ngrok.Ngrok" : "brew install ngrok"
    }
  };
}

function parseCookieToken(req) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "kd_mobile_token") return decodeURIComponent(v);
  }
  return "";
}

function extractToken(req, url) {
  const q = url.searchParams.get("token");
  if (q) return q.trim();
  const h = req.headers["x-kitchen-token"];
  if (h) return String(h).trim();
  return parseCookieToken(req);
}

const MOBILE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="34" fill="#14111a"/><rect x="14" y="14" width="164" height="164" rx="22" fill="#221c2e" stroke="#f7b529" stroke-width="8"/><path d="M56 124h80v18H56z" fill="#f7b529"/><path d="M64 84c0-20 14-34 32-34s32 14 32 34v32H64V84z" fill="#f4f0e8"/><circle cx="78" cy="96" r="6" fill="#14111a"/><circle cx="114" cy="96" r="6" fill="#14111a"/><rect x="86" y="106" width="20" height="6" fill="#38c958"/></svg>`;

const MOBILE_MANIFEST = JSON.stringify({
  name: "Kitchen Dashboard Mobile",
  short_name: "Kitchen",
  start_url: "/mobile",
  display: "standalone",
  background_color: "#14111a",
  theme_color: "#14111a",
  icons: [{ src: "/mobile-icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
});

const MOBILE_OFFLINE_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Kitchen Mobile Offline</title><style>body{background:#14111a;color:#f4f0e8;font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:24px;max-width:480px;margin:0 auto;}h1{color:#f7b529;font-size:20px;margin-bottom:10px;}p{color:#b8adc9;line-height:1.45;margin-bottom:14px;}.box{background:#221c2e;border:2px solid #473c5c;border-radius:8px;padding:14px;margin-bottom:12px;}.btn{background:#2ec4f1;color:#111;border:none;border-radius:6px;padding:12px 16px;font-weight:800;font-size:14px;min-height:44px;cursor:pointer;}</style></head><body><h1>Kitchen Companion Offline</h1><p>Cannot reach your desktop Kitchen Dashboard right now. Reconnect to Wi-Fi, Tailscale, or your Remote HTTPS link and retry.</p><div class="box" id="cached">Checking cached tickets...</div><button class="btn" id="retry">Retry Connection</button><script>(()=>{const box=document.getElementById("cached");try{const raw=localStorage.getItem("kd_mobile_cache_v1");if(raw){const c=JSON.parse(raw);box.textContent=(c.projectName||"Kitchen")+" · "+(c.tickets?c.tickets.length:0)+" cached ticket(s) · saved "+new Date(c.savedAt||Date.now()).toLocaleTimeString();}else{box.textContent="No cached kitchen snapshot saved on this device yet.";}}catch(_e){box.textContent="Offline cache unavailable.";}document.getElementById("retry").addEventListener("click",()=>window.location.reload());})();</script></body></html>`;

const MOBILE_SW_JS = `const SHELL_CACHE = "kitchen-mobile-shell-v1";
const SHELL_ASSETS = ["/manifest.webmanifest", "/mobile-icon.svg"];
const OFFLINE_FALLBACK = ${JSON.stringify(MOBILE_OFFLINE_HTML)};

self.addEventListener("install", (ev) => {
  ev.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  if (u.searchParams.has("token") || u.pathname === "/events" || u.pathname.startsWith("/api/")) return;

  if (SHELL_ASSETS.includes(u.pathname)) {
    ev.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((netRes) => {
        if (netRes && netRes.ok && !netRes.headers.get("set-cookie")) {
          const copy = netRes.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
        }
        return netRes;
      }))
    );
    return;
  }

  if (req.mode === "navigate" || u.pathname === "/mobile" || u.pathname === "/") {
    ev.respondWith(
      fetch(req).catch(() => new Response(OFFLINE_FALLBACK, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }))
    );
  }
});
`;

const MOBILE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Kitchen">
<meta name="theme-color" content="#14111a">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/mobile-icon.svg">
<title>Kitchen Dashboard Mobile</title>
<style>
  :root { --bg:#14111a; --card:#221c2e; --raised:#2e263d; --bd:#473c5c; --txt:#f4f0e8; --dim:#b8adc9; --gold:#f7b529; --green:#38c958; --red:#e64a4a; --blue:#2ec4f1; }
  * { box-sizing:border-box; margin:0; padding:0; }
  html, body { max-width:100%; overflow-x:hidden; background:var(--bg); color:var(--txt); -webkit-text-size-adjust:100%; }
  body { font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(56px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left)); max-width:560px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  header { display:flex; justify-content:space-between; align-items:center; gap:8px; background:var(--card); border:2px solid var(--bd); padding:10px 12px; border-radius:8px; min-width:0; }
  header > div:first-child { min-width:0; flex:1; }
  .brand { font-weight:800; font-size:15px; color:var(--gold); letter-spacing:0.04em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .pills { display:flex; gap:6px; align-items:center; flex-shrink:0; flex-wrap:wrap; justify-content:flex-end; }
  .pill { font-size:11px; font-weight:800; padding:5px 8px; border:1px solid var(--bd); background:#13101a; color:var(--dim); border-radius:5px; letter-spacing:0.03em; white-space:nowrap; }
  .pill.on { border-color:var(--green); color:var(--green); }
  .pill.warn { border-color:var(--gold); color:var(--gold); }
  .pill.off { border-color:var(--red); color:#ff8080; }
  .offline-banner { display:none; background:#331824; border:2px solid var(--red); border-radius:8px; padding:10px 12px; flex-direction:column; gap:8px; }
  .offline-banner.show { display:flex; }
  .offline-banner.reconnecting { background:#2f2414; border-color:var(--gold); }
  .offline-banner strong { font-size:13px; color:#fff; }
  .card { background:var(--card); border:2px solid var(--bd); padding:12px; display:flex; flex-direction:column; gap:10px; border-radius:8px; min-width:0; }
  .card h2 { font-size:12px; text-transform:uppercase; letter-spacing:0.06em; color:var(--gold); display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .agents { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .ag { background:var(--raised); border:1px solid var(--bd); padding:9px; font-size:13px; border-radius:6px; min-width:0; overflow-wrap:anywhere; }
  .ag strong { display:block; font-size:11px; color:var(--dim); text-transform:uppercase; margin-bottom:2px; }
  .ag.active { border-color:var(--green); }
  .btn { border:2px solid #0e0b14; padding:10px 12px; min-height:44px; font-weight:800; font-size:13px; cursor:pointer; color:#111; background:#d5cde2; border-radius:6px; touch-action:manipulation; display:inline-flex; align-items:center; justify-content:center; text-align:center; }
  .btn.compact { min-height:44px; padding:8px 10px; font-size:12px; }
  .btn.green { background:var(--green); }
  .btn.red { background:var(--red); color:#fff; }
  .btn.blue { background:var(--blue); }
  .btn.gold { background:var(--gold); }
  .btn.ghost { background:#181322; color:var(--txt); border-color:var(--bd); }
  .btn:disabled { opacity:0.45; cursor:not-allowed; }
  .row { display:flex; gap:8px; flex-wrap:wrap; min-width:0; }
  .row > * { flex:1; min-width:96px; }
  input, textarea { width:100%; max-width:100%; background:#120f19; border:2px solid var(--bd); color:var(--txt); padding:10px 12px; font-size:16px; border-radius:6px; }
  input:not([type="checkbox"]) { min-height:44px; }
  textarea { min-height:76px; resize:vertical; }
  .check-line { display:flex; align-items:center; gap:10px; min-height:44px; padding:6px 10px; background:#171221; border:1px solid var(--bd); border-radius:6px; font-size:14px; color:var(--txt); cursor:pointer; }
  .check-line input[type="checkbox"] { width:20px; height:20px; flex-shrink:0; accent-color:var(--gold); }
  .swipe-wrap { position:relative; overflow:hidden; border-radius:6px; }
  .swipe-bg { position:absolute; inset:0; background:#1d4e2a; color:#c8ffd6; display:flex; align-items:center; padding-left:14px; font-weight:800; font-size:12px; letter-spacing:0.05em; text-transform:uppercase; }
  .swipe-surface { position:relative; z-index:1; transition:transform 140ms ease; touch-action:pan-y; }
  .swipe-hint { font-size:11px; color:var(--gold); letter-spacing:0.03em; }
  .tkt { background:var(--raised); border:2px solid var(--bd); padding:10px; display:flex; flex-direction:column; gap:8px; border-radius:6px; min-width:0; overflow-wrap:anywhere; }
  .tkt.rev { border-color:var(--gold); }
  .tkt.appr { border-color:var(--red); }
  .tkt-head { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; min-width:0; }
  .tkt-title { font-weight:700; font-size:15px; line-height:1.3; overflow-wrap:anywhere; }
  .tkt-detail { display:none; flex-direction:column; gap:8px; border-top:1px solid var(--bd); padding-top:8px; }
  .tkt.open .tkt-detail { display:flex; }
  .tkt-desc { font-size:13px; color:var(--txt); line-height:1.4; white-space:pre-wrap; overflow-wrap:anywhere; background:#171222; border:1px solid var(--bd); border-radius:5px; padding:8px; }
  .cmt-list { display:flex; flex-direction:column; gap:6px; }
  .cmt-item { background:#161120; border:1px solid var(--bd); border-radius:5px; padding:7px 8px; font-size:13px; overflow-wrap:anywhere; }
  .cmt-head { font-size:11px; color:var(--gold); margin-bottom:2px; font-weight:700; }
  .test-box { background:#100d17; border:1px solid var(--bd); border-radius:5px; padding:8px; font-family:ui-monospace,monospace; font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; max-height:180px; overflow-y:auto; }
  .test-badge { display:inline-block; font-size:11px; font-weight:800; padding:2px 6px; border-radius:4px; margin-right:6px; margin-bottom:4px; }
  .test-badge.pass { background:#184a26; color:#8ff5a8; }
  .test-badge.fail { background:#591922; color:#ff9ca8; }
  .meta { font-size:12px; color:var(--dim); line-height:1.35; overflow-wrap:anywhere; }
  .log { background:#0f0c16; border:1px solid var(--bd); padding:8px; max-height:190px; overflow-y:auto; font-family:ui-monospace,monospace; font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; display:flex; flex-direction:column; gap:4px; border-radius:5px; }
</style>
</head>
<body>
  <header>
    <div>
      <div class="brand" id="m-name">KITCHEN MOBILE</div>
      <div class="meta" id="m-sub">Connecting to computer...</div>
    </div>
    <div class="pills">
      <span class="pill" id="m-link-mode">LINK</span>
      <span class="pill" id="m-agy">AGY</span>
    </div>
  </header>

  <section class="offline-banner" id="m-offline-banner" role="status" aria-live="polite">
    <strong id="m-offline-title">Offline — showing cached state</strong>
    <div class="meta" id="m-offline-detail">Actions are paused until reconnected.</div>
    <div class="row">
      <button class="btn blue compact" id="m-btn-reconnect">Reconnect Now</button>
    </div>
  </section>

  <section class="card" id="m-appr-card" style="display:none;border-color:var(--gold);">
    <h2 style="gap:6px;flex-wrap:wrap;align-items:center;"><span>Approval</span><span id="m-appr-id" style="white-space:nowrap;"></span></h2>
    <div class="swipe-wrap" id="m-appr-swipe-wrap">
      <div class="swipe-bg">Release to Quick-Approve</div>
      <div class="swipe-surface" id="m-appr-swipe" style="background:var(--raised);padding:10px;border:1px solid var(--gold);border-radius:6px;display:flex;flex-direction:column;gap:6px;">
        <div id="m-appr-body" style="font-size:14px;line-height:1.35;overflow-wrap:anywhere;"></div>
        <div class="swipe-hint">Swipe right on this card to quick-approve, or use the buttons below.</div>
      </div>
    </div>
    <textarea id="m-appr-note" placeholder="Optional feedback or approval note"></textarea>
    <div class="row">
      <button class="btn green" id="m-btn-approve" data-live-action="1">Approve</button>
      <button class="btn red" id="m-btn-reject" data-live-action="1">Changes</button>
    </div>
  </section>

  <section class="card">
    <h2><span>Live Agents</span><button class="btn red compact" id="m-btn-stop" data-live-action="1">Stop Run</button></h2>
    <div class="agents" id="m-agents">
      <div class="ag" data-mag="orchestrator"><strong>Orchestrator</strong><span>IDLE</span></div>
      <div class="ag" data-mag="researcher"><strong>Researcher</strong><span>IDLE</span></div>
      <div class="ag" data-mag="builder"><strong>Builder</strong><span>IDLE</span></div>
      <div class="ag" data-mag="reviewer"><strong>Reviewer</strong><span>IDLE</span></div>
    </div>
  </section>

  <section class="card">
    <h2><span>Create Ticket</span></h2>
    <input id="m-title" placeholder="Task title (e.g., Add CSV export)">
    <textarea id="m-desc" placeholder="Describe what you want in plain English..."></textarea>
    <label class="check-line">
      <input type="checkbox" id="m-require-review">
      <span>Require manual review (off = auto-approve when tests pass)</span>
    </label>
    <div class="row">
      <button class="btn blue" id="m-btn-prep" data-live-action="1">Prep with Skill</button>
      <button class="btn ghost" id="m-btn-add-only" data-live-action="1">Add Only</button>
      <button class="btn green" id="m-btn-send" data-live-action="1">Add + Run</button>
    </div>
    <div class="meta" id="m-form-msg"></div>
  </section>

  <section class="card">
    <h2><span>Active Tickets</span><button class="btn blue compact" id="m-btn-test" data-live-action="1">Run Tests</button></h2>
    <div id="m-last-test" class="test-box" style="display:none;"></div>
    <div id="m-tickets" style="display:flex;flex-direction:column;gap:8px;"></div>
  </section>

  <section class="card">
    <h2><span>Live Log</span></h2>
    <div class="log" id="m-log"><div class="meta" id="m-log-empty">Waiting for live agent events...</div></div>
  </section>

<script>
(() => {
  const CACHE_KEY = "kd_mobile_cache_v1";
  const BACKOFF_BASE_MS = 1000;
  const BACKOFF_MAX_MS = 15000;
  let state = { activeProjectId: "", tickets: [], config: {}, antigravity: { connected: false } };
  let agentSnapshots = { orchestrator: "IDLE", researcher: "IDLE", builder: "IDLE", reviewer: "IDLE" };
  let logEntries = [];
  let latestTestOutput = "";
  let expandedIds = new Set();
  let connStatus = "connecting";
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let activeEs = null;
  let lastCachedAt = 0;
  let swRegistered = false;

  const logEl = document.getElementById("m-log");
  const modePill = document.getElementById("m-link-mode");
  const offlineBanner = document.getElementById("m-offline-banner");
  const offlineTitle = document.getElementById("m-offline-title");
  const offlineDetail = document.getElementById("m-offline-detail");
  const lastTestEl = document.getElementById("m-last-test");

  try {
    if (window.location.search && window.location.search.includes("token=") && window.history && window.history.replaceState) {
      window.history.replaceState({}, "", "/mobile");
    }
  } catch (_e) {}

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").then(() => { swRegistered = true; }).catch(() => {});
  }

  function detectTransportLabel() {
    const h = window.location.hostname || "";
    if (window.location.protocol === "https:") return "REMOTE HTTPS";
    const parts = h.split(".").map(Number);
    if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return "TAILSCALE";
    return "WI-FI";
  }

  function syncDebugHook() {
    window.__kitchenMobileDebug = {
      connStatus,
      transport: detectTransportLabel(),
      reconnectAttempt,
      nextBackoffMs: Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, reconnectAttempt)),
      lastCachedAt,
      swRegistered,
      ticketCount: (state.tickets || []).length
    };
  }

  function setConnectionStatus(nextStatus, detailText) {
    connStatus = nextStatus;
    const live = nextStatus === "connected";
    if (modePill) {
      if (live) {
        modePill.textContent = detectTransportLabel();
        modePill.className = "pill on";
      } else if (nextStatus === "reconnecting") {
        modePill.textContent = "RECONNECTING...";
        modePill.className = "pill warn";
      } else {
        modePill.textContent = "OFFLINE";
        modePill.className = "pill off";
      }
    }
    if (offlineBanner) {
      offlineBanner.classList.toggle("show", !live);
      offlineBanner.classList.toggle("reconnecting", nextStatus === "reconnecting");
      const tsStr = lastCachedAt ? new Date(lastCachedAt).toLocaleTimeString() : "none yet";
      offlineTitle.textContent = nextStatus === "reconnecting"
        ? "Reconnecting to Kitchen Dashboard..."
        : "Offline — showing cached read-only state";
      offlineDetail.textContent = (detailText || "Live actions are paused until reconnected.") + " (Cache: " + tsStr + ")";
    }
    document.querySelectorAll('[data-live-action="1"]').forEach((btn) => {
      btn.disabled = !live;
    });
    syncDebugHook();
  }

  function saveCache() {
    try {
      const safeTickets = (state.tickets || []).slice(0, 30).map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description || "",
        status: t.status,
        priority: t.priority || "NORMAL",
        thinkingLevel: t.thinkingLevel || "",
        requireHumanReview: Boolean(t.requireHumanReview),
        approvalDetail: t.approvalDetail || "",
        approvalKind: t.approvalKind || "",
        approvalSummary: t.approvalSummary || "",
        comments: Array.isArray(t.comments) ? t.comments.slice(-20) : [],
        testResults: Array.isArray(t.testResults) ? t.testResults.slice(-12) : [],
        outputs: t.outputs || {}
      }));
      const payload = {
        savedAt: Date.now(),
        activeProjectId: state.activeProjectId || "",
        projectName: (state.config && state.config.projectName) || "KITCHEN MOBILE",
        model: (state.config && state.config.llm && state.config.llm.model) || "local",
        antigravityConnected: Boolean(state.antigravity && state.antigravity.connected),
        tickets: safeTickets,
        agents: agentSnapshots,
        latestTestOutput: latestTestOutput.slice(-2400),
        logs: logEntries.slice(-30)
      };
      lastCachedAt = payload.savedAt;
      localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
      syncDebugHook();
    } catch (_e) {}
  }

  function restoreCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return false;
      const c = JSON.parse(raw);
      if (!c || typeof c !== "object") return false;
      lastCachedAt = Number(c.savedAt || 0);
      state = {
        activeProjectId: c.activeProjectId || "",
        config: { projectName: c.projectName || "KITCHEN MOBILE", llm: { model: c.model || "local" } },
        antigravity: { connected: Boolean(c.antigravityConnected) },
        tickets: Array.isArray(c.tickets) ? c.tickets : []
      };
      if (c.agents && typeof c.agents === "object") agentSnapshots = { ...agentSnapshots, ...c.agents };
      if (typeof c.latestTestOutput === "string" && c.latestTestOutput) latestTestOutput = c.latestTestOutput;
      if (Array.isArray(c.logs) && c.logs.length > 0) {
        logEntries = c.logs.slice(-30);
        logEl.textContent = "";
        logEntries.forEach((line) => {
          const d = document.createElement("div");
          d.textContent = line;
          logEl.appendChild(d);
        });
      }
      renderAgents();
      render();
      return true;
    } catch (_e) {
      return false;
    }
  }

  function pushLog(msg) {
    const emptyEl = document.getElementById("m-log-empty");
    if (emptyEl && emptyEl.parentNode) emptyEl.parentNode.removeChild(emptyEl);
    const line = new Date().toLocaleTimeString() + " " + msg;
    logEntries.push(line);
    if (logEntries.length > 40) logEntries = logEntries.slice(-40);
    const d = document.createElement("div");
    d.textContent = line;
    logEl.appendChild(d);
    while (logEl.children.length > 40) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function renderAgents() {
    Object.keys(agentSnapshots).forEach((id) => {
      const cell = document.querySelector('[data-mag="' + id + '"]');
      if (!cell) return;
      const txt = String(agentSnapshots[id] || "IDLE");
      cell.classList.toggle("active", /^(WORKING|THINKING|WALKING)/.test(txt));
      const span = cell.querySelector("span");
      if (span) span.textContent = txt;
    });
  }

  async function api(p, opts) {
    const r = await fetch(p, opts);
    const data = await r.json();
    if (!r.ok && data && !data.error) data.error = "HTTP " + r.status;
    return data;
  }

  function attachSwipeApprove(el, onApprove) {
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let tracking = false;
    el.addEventListener("touchstart", (ev) => {
      if (connStatus !== "connected" || !ev.touches || ev.touches.length !== 1) return;
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
      dx = 0;
      tracking = true;
      el.style.transition = "none";
    }, { passive: true });
    el.addEventListener("touchmove", (ev) => {
      if (!tracking || !ev.touches || ev.touches.length !== 1) return;
      const curX = ev.touches[0].clientX - startX;
      const curY = ev.touches[0].clientY - startY;
      if (Math.abs(curY) > 28 && Math.abs(curY) > Math.abs(curX)) {
        tracking = false;
        el.style.transform = "";
        return;
      }
      if (curX > 0) {
        dx = Math.min(140, curX);
        el.style.transform = "translateX(" + dx + "px)";
      }
    }, { passive: true });
    const reset = () => {
      if (!tracking) return;
      tracking = false;
      el.style.transition = "transform 140ms ease";
      el.style.transform = "";
      if (dx >= 90) onApprove();
      dx = 0;
    };
    el.addEventListener("touchend", reset, { passive: true });
    el.addEventListener("touchcancel", reset, { passive: true });
  }

  async function submitApproval(ticketId, mode, decisionOverride, noteText) {
    if (!ticketId || connStatus !== "connected") return;
    const decision = decisionOverride || (mode === "APPROVAL_NEEDED" ? "send-approve" : "approve");
    const defaultNote = decision === "reject" ? "Changes requested from mobile." : "Approved from Mobile Companion.";
    const res = await api("/api/approvals/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: state.activeProjectId, ticketId, decision, comment: noteText || defaultNote })
    });
    pushLog(res.ok ? ((decision === "reject" ? "Requested changes on " : "Approved ") + ticketId) : (res.error || "Action failed"));
    if (res.ok && navigator.vibrate) { try { navigator.vibrate(decision === "reject" ? [25, 30, 25] : 18); } catch (_e) {} }
    load();
  }

  function render() {
    document.getElementById("m-name").textContent = (state.config && state.config.projectName) || "KITCHEN MOBILE";
    document.getElementById("m-sub").textContent = ((state.config && state.config.llm && state.config.llm.model) || "local") + " · " + (state.tickets || []).length + " ticket(s)";
    const agyEl = document.getElementById("m-agy");
    const on = Boolean(state.antigravity && state.antigravity.connected);
    agyEl.textContent = on ? "AGY: ON" : "AGY: OFF";
    agyEl.className = "pill" + (on ? " on" : "");

    if (lastTestEl) {
      if (latestTestOutput) {
        lastTestEl.style.display = "block";
        lastTestEl.textContent = latestTestOutput;
      } else {
        lastTestEl.style.display = "none";
      }
    }

    const apprCard = document.getElementById("m-appr-card");
    const pending = (state.tickets || []).find((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED");
    if (pending) {
      apprCard.style.display = "flex";
      document.getElementById("m-appr-id").textContent = pending.id + " · " + (pending.status === "HUMAN_REVIEW" ? "READY TO SHIP" : "AGENT PERMISSION");
      const shortSummary = pending.approvalSummary || pending.approvalDetail || (pending.outputs && (pending.outputs.builder || pending.outputs.reviewer)) || "Waiting for your approval.";
      document.getElementById("m-appr-body").textContent = pending.title + " — " + shortSummary;
      apprCard.setAttribute("data-id", pending.id);
      apprCard.setAttribute("data-mode", pending.status);
    } else {
      apprCard.style.display = "none";
    }

    const wrap = document.getElementById("m-tickets");
    wrap.textContent = "";
    const live = connStatus === "connected";
    if (!state.tickets || state.tickets.length === 0) {
      const emp = document.createElement("div");
      emp.className = "meta";
      emp.textContent = "No tickets yet.";
      wrap.appendChild(emp);
      return;
    }

    (state.tickets || []).slice(0, 15).forEach((t) => {
      const isReview = t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED";
      const isOpen = expandedIds.has(t.id);
      const outer = isReview ? document.createElement("div") : null;
      if (outer) {
        outer.className = "swipe-wrap";
        const bg = document.createElement("div");
        bg.className = "swipe-bg";
        bg.textContent = "Swipe right -> Approve " + t.id;
        outer.appendChild(bg);
      }

      const el = document.createElement("div");
      el.className = "tkt" + (t.status === "HUMAN_REVIEW" ? " rev" : (t.status === "APPROVAL_NEEDED" ? " appr" : "")) + (isOpen ? " open" : "") + (isReview ? " swipe-surface" : "");
      el.setAttribute("data-ticket-id", t.id);

      const head = document.createElement("div");
      head.className = "tkt-head";
      const headLeft = document.createElement("div");
      headLeft.style.minWidth = "0";
      headLeft.style.flex = "1";
      const top = document.createElement("div");
      top.className = "meta";
      top.textContent = t.id + " · " + t.status.replace(/_/g, " ") + (t.priority && t.priority !== "NORMAL" ? (" · " + t.priority) : "");
      const tit = document.createElement("div");
      tit.className = "tkt-title";
      tit.textContent = t.title;
      headLeft.appendChild(top);
      headLeft.appendChild(tit);

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn ghost compact";
      toggleBtn.style.flex = "0 0 auto";
      toggleBtn.setAttribute("data-expand-ticket", t.id);
      toggleBtn.textContent = isOpen ? "Hide" : "Details";
      toggleBtn.addEventListener("click", () => {
        if (expandedIds.has(t.id)) expandedIds.delete(t.id);
        else expandedIds.add(t.id);
        render();
      });
      head.appendChild(headLeft);
      head.appendChild(toggleBtn);
      el.appendChild(head);

      const row = document.createElement("div");
      row.className = "row";
      if (isReview) {
        const qApprove = document.createElement("button");
        qApprove.type = "button";
        qApprove.className = "btn green";
        qApprove.setAttribute("data-live-action", "1");
        qApprove.disabled = !live;
        qApprove.textContent = "Quick Approve";
        qApprove.addEventListener("click", () => submitApproval(t.id, t.status, null, ""));
        const qReject = document.createElement("button");
        qReject.type = "button";
        qReject.className = "btn red";
        qReject.setAttribute("data-live-action", "1");
        qReject.disabled = !live;
        qReject.textContent = "Changes";
        qReject.addEventListener("click", () => submitApproval(t.id, t.status, "reject", ""));
        row.appendChild(qApprove);
        row.appendChild(qReject);
      } else {
        const run = document.createElement("button");
        run.type = "button";
        run.className = "btn green";
        run.setAttribute("data-live-action", "1");
        run.disabled = !live;
        run.textContent = t.status === "SHIPPED" ? "Re-run" : "Run";
        run.addEventListener("click", async () => {
          const res = await api("/api/tickets/" + encodeURIComponent(t.id) + "/execute?projectId=" + encodeURIComponent(state.activeProjectId), { method: "POST" });
          pushLog(res.ok ? ("Started " + t.id) : (res.error || "Failed"));
          load();
        });
        row.appendChild(run);
      }
      el.appendChild(row);

      const detail = document.createElement("div");
      detail.className = "tkt-detail";

      const desc = document.createElement("div");
      desc.className = "tkt-desc";
      desc.textContent = t.description ? t.description : "No additional description provided.";
      detail.appendChild(desc);

      const testResults = Array.isArray(t.testResults) ? t.testResults : [];
      const outputEntries = t.outputs && typeof t.outputs === "object" ? Object.entries(t.outputs).filter(([, v]) => Boolean(v)) : [];
      if (testResults.length > 0 || outputEntries.length > 0) {
        const tLabel = document.createElement("div");
        tLabel.className = "meta";
        tLabel.textContent = "Verification & Stage Output:";
        detail.appendChild(tLabel);
        const tBox = document.createElement("div");
        tBox.className = "test-box";
        testResults.forEach((tr) => {
          const b = document.createElement("span");
          b.className = "test-badge " + (tr.ok ? "pass" : "fail");
          b.textContent = (tr.ok ? "PASS: " : "FAIL: ") + (tr.label || tr.id || "Check");
          tBox.appendChild(b);
          if (tr.output) {
            const o = document.createElement("div");
            o.textContent = tr.output;
            tBox.appendChild(o);
          }
        });
        outputEntries.forEach(([stage, text]) => {
          const line = document.createElement("div");
          line.textContent = "[" + stage.toUpperCase() + "] " + String(text).slice(0, 320);
          tBox.appendChild(line);
        });
        detail.appendChild(tBox);
      }

      const comments = Array.isArray(t.comments) ? t.comments : [];
      const cHead = document.createElement("div");
      cHead.className = "meta";
      cHead.textContent = "Comments (" + comments.length + "):";
      detail.appendChild(cHead);

      const cList = document.createElement("div");
      cList.className = "cmt-list";
      if (comments.length === 0) {
        const none = document.createElement("div");
        none.className = "meta";
        none.textContent = "No comments yet.";
        cList.appendChild(none);
      } else {
        comments.forEach((c) => {
          const item = document.createElement("div");
          item.className = "cmt-item";
          const ch = document.createElement("div");
          ch.className = "cmt-head";
          ch.textContent = (c.author || "User") + (c.ts ? (" · " + new Date(c.ts).toLocaleTimeString()) : "");
          const cb = document.createElement("div");
          cb.textContent = c.text || "";
          item.appendChild(ch);
          item.appendChild(cb);
          cList.appendChild(item);
        });
      }
      detail.appendChild(cList);

      const cInput = document.createElement("input");
      cInput.type = "text";
      cInput.placeholder = live ? "Add a comment on " + t.id + "..." : "Reconnect to post a comment";
      cInput.disabled = !live;
      cInput.setAttribute("data-comment-input", t.id);
      const cBtn = document.createElement("button");
      cBtn.type = "button";
      cBtn.className = "btn blue compact";
      cBtn.setAttribute("data-live-action", "1");
      cBtn.setAttribute("data-comment-submit", t.id);
      cBtn.disabled = !live;
      cBtn.textContent = "Post Comment";
      cBtn.addEventListener("click", async () => {
        const text = cInput.value.trim();
        if (!text) return;
        const res = await api("/api/tickets/" + encodeURIComponent(t.id) + "/comments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: state.activeProjectId, author: "Mobile Companion", text })
        });
        if (res.ok) {
          cInput.value = "";
          pushLog("Commented on " + t.id);
          load();
        } else {
          pushLog(res.error || "Comment failed");
        }
      });
      detail.appendChild(cInput);
      detail.appendChild(cBtn);

      el.appendChild(detail);

      if (isReview) {
        attachSwipeApprove(el, () => submitApproval(t.id, t.status, null, ""));
        outer.appendChild(el);
        wrap.appendChild(outer);
      } else {
        wrap.appendChild(el);
      }
    });
  }

  async function load() {
    try {
      const d = await api("/api/state");
      if (d && d.activeProjectId) {
        state = d;
        saveCache();
        if (connStatus !== "connected") setConnectionStatus("connected");
        render();
      }
    } catch (e) {
      pushLog("Sync error: " + e.message);
      if (connStatus === "connected") setConnectionStatus(navigator.onLine === false ? "offline" : "reconnecting", e.message);
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    clearReconnectTimer();
    if (navigator.onLine === false) {
      setConnectionStatus("offline", "Device is offline.");
      return;
    }
    const delayMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    setConnectionStatus("reconnecting", "Retrying live stream in " + Math.round(delayMs / 1000) + "s...");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectEvents();
    }, delayMs);
  }

  function connectEvents(force) {
    if (!force && activeEs && (activeEs.readyState === 0 || activeEs.readyState === 1)) {
      return;
    }
    clearReconnectTimer();
    if (activeEs) {
      try { activeEs.close(); } catch (_e) {}
      activeEs = null;
    }
    if (navigator.onLine === false) {
      setConnectionStatus("offline", "Device is offline.");
      return;
    }
    const es = new EventSource("/events");
    activeEs = es;
    es.onopen = () => {
      reconnectAttempt = 0;
      setConnectionStatus("connected");
      load();
    };
    es.addEventListener("agent", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const label = d.state + (d.message ? (": " + d.message.slice(0, 40)) : "");
        if (d.agentId) {
          agentSnapshots[d.agentId] = label;
          renderAgents();
        }
        pushLog("[" + d.agentId + "] " + (d.message || d.state));
        saveCache();
      } catch (_e) {}
    });
    es.addEventListener("state", () => load());
    es.onerror = () => {
      if (activeEs === es) {
        try { es.close(); } catch (_e) {}
        activeEs = null;
      }
      scheduleReconnect();
    };
  }

  window.addEventListener("online", () => {
    reconnectAttempt = 0;
    pushLog("Network online — reconnecting immediately.");
    connectEvents(false);
  });
  window.addEventListener("offline", () => {
    if (activeEs) { try { activeEs.close(); } catch (_e) {} activeEs = null; }
    clearReconnectTimer();
    setConnectionStatus("offline", "Network connection lost.");
    pushLog("Network offline — switched to read-only cache.");
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && connStatus !== "connected") {
      reconnectAttempt = 0;
      connectEvents(false);
    }
  });
  window.addEventListener("pagehide", () => {
    clearReconnectTimer();
    if (activeEs) { try { activeEs.close(); } catch (_e) {} activeEs = null; }
  });
  document.getElementById("m-btn-reconnect").addEventListener("click", () => {
    reconnectAttempt = 0;
    connectEvents(true);
  });

  attachSwipeApprove(document.getElementById("m-appr-swipe"), () => {
    const card = document.getElementById("m-appr-card");
    const id = card.getAttribute("data-id");
    const mode = card.getAttribute("data-mode");
    const note = document.getElementById("m-appr-note").value.trim();
    document.getElementById("m-appr-note").value = "";
    submitApproval(id, mode, null, note);
  });

  async function createMobileTicket(andRun) {
    const t = document.getElementById("m-title").value.trim();
    const d = document.getElementById("m-desc").value.trim();
    const reqRev = Boolean(document.getElementById("m-require-review").checked);
    const msg = document.getElementById("m-form-msg");
    if (!t && !d) { msg.textContent = "Enter a task first."; return; }
    const cr = await api("/api/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: state.activeProjectId, title: t || d.slice(0, 60), description: d || t, requireHumanReview: reqRev })
    });
    if (!cr.ok) { msg.textContent = cr.error || "Could not create"; return; }
    document.getElementById("m-title").value = "";
    document.getElementById("m-desc").value = "";
    if (!andRun) {
      msg.textContent = "Added " + cr.ticket.id + " to queue.";
      load();
      return;
    }
    const ex = await api("/api/tickets/" + encodeURIComponent(cr.ticket.id) + "/execute?projectId=" + encodeURIComponent(state.activeProjectId), { method: "POST" });
    msg.textContent = ex.ok ? ("Created & started " + cr.ticket.id) : (ex.error || "Created (paused)");
    load();
  }

  document.getElementById("m-btn-prep").addEventListener("click", async () => {
    const desc = document.getElementById("m-desc");
    const msg = document.getElementById("m-form-msg");
    if (!desc.value.trim()) { msg.textContent = "Type what you want first."; return; }
    msg.textContent = "Prepping with skill...";
    const res = await api("/api/prompt/rephrase", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: desc.value, mode: "prep", projectId: state.activeProjectId }) });
    if (res.ok) { desc.value = res.rephrased; msg.textContent = "Prepped with installed skill rules."; }
    else msg.textContent = res.error || "Prep failed";
  });
  document.getElementById("m-btn-add-only").addEventListener("click", () => createMobileTicket(false));
  document.getElementById("m-btn-send").addEventListener("click", () => createMobileTicket(true));
  document.getElementById("m-btn-approve").addEventListener("click", () => {
    const card = document.getElementById("m-appr-card");
    const note = document.getElementById("m-appr-note").value.trim();
    document.getElementById("m-appr-note").value = "";
    submitApproval(card.getAttribute("data-id"), card.getAttribute("data-mode"), null, note);
  });
  document.getElementById("m-btn-reject").addEventListener("click", () => {
    const card = document.getElementById("m-appr-card");
    const note = document.getElementById("m-appr-note").value.trim();
    document.getElementById("m-appr-note").value = "";
    submitApproval(card.getAttribute("data-id"), card.getAttribute("data-mode"), "reject", note);
  });
  document.getElementById("m-btn-stop").addEventListener("click", async () => {
    await api("/api/run/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId }) });
    pushLog("Stopped active run.");
    load();
  });
  document.getElementById("m-btn-test").addEventListener("click", async () => {
    const testBtn = document.getElementById("m-btn-test");
    if (testBtn) { testBtn.disabled = true; testBtn.textContent = "Running..."; }
    try {
      const runnables = await api("/api/project/runnables?projectId=" + encodeURIComponent(state.activeProjectId));
      const files = Array.isArray(runnables && runnables.testFiles) ? runnables.testFiles : [];
      const scripts = Array.isArray(runnables && runnables.scripts) ? runnables.scripts : [];
      let kind = "";
      let target = "";
      if (files.length > 0) {
        kind = "all-tests";
      } else {
        const preferred = ["verify", "test", "test:all", "test:runtime"];
        let chosen = null;
        for (let i = 0; i < preferred.length && !chosen; i++) {
          chosen = scripts.find((s) => s && s.name === preferred[i]) || null;
        }
        if (!chosen) {
          chosen = scripts.find((s) => s && /^(?:verify|test|check|lint)/i.test(s.name)) || null;
        }
        if (chosen) {
          kind = "script";
          target = chosen.name;
        }
      }
      if (!kind) {
        const hint = "No test/ files or verify/test npm scripts detected in this repo yet. Add a test in Tools -> Tests on desktop.";
        pushLog(hint);
        latestTestOutput = hint;
        saveCache();
        render();
        return;
      }
      pushLog(kind === "all-tests" ? "Running all project tests..." : ("Running npm run " + target + "..."));
      const res = await api("/api/project/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: state.activeProjectId, kind, target })
      });
      const summary = (res.command || "Tests") + ": " + (res.ok ? "PASS" : "FAIL") + " (" + (res.durationMs || 0) + "ms)";
      pushLog(summary);
      const bodyOut = [summary, res.stdout || "", res.stderr || res.error || ""].filter(Boolean).join("\\n").slice(-2400);
      latestTestOutput = bodyOut;
      saveCache();
      render();
      load();
    } catch (err) {
      pushLog("Test run error: " + (err && err.message ? err.message : "unknown"));
    } finally {
      if (testBtn) {
        testBtn.textContent = "Run Tests";
        testBtn.disabled = connStatus !== "connected";
      }
    }
  });

  restoreCache();
  connectEvents();
  load();
})();
</script>
</body>
</html>`;

const ALLOWED_PROXY_PATHS = [
  /^[/]events$/,
  /^[/]api[/]state$/,
  /^[/]api[/]audit[/](?:history|latest)$/,
  /^[/]api[/]prompt[/]rephrase$/,
  /^[/]api[/]approvals[/]action$/,
  /^[/]api[/]tickets$/,
  /^[/]api[/]tickets[/][^/]+$/,
  /^[/]api[/]tickets[/][^/]+[/](?:execute|review|comments)$/,
  /^[/]api[/]antigravity[/]followup$/,
  /^[/]api[/]run[/]stop$/,
  /^[/]api[/]project[/](?:runnables|run)$/
];

function isAllowedMobilePath(pathname) {
  return ALLOWED_PROXY_PATHS.some((re) => re.test(pathname));
}

const ALLOWED_CAPACITOR_ORIGIN_RE = /^(?:capacitor:[/][/]localhost|ionic:[/][/]localhost|https:[/][/]localhost(?::(\d{1,5}))?|http:[/][/](?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?)$/i;

export function isAllowedCapacitorOrigin(origin) {
  const raw = String(origin || "").trim();
  if (!raw) return false;
  const match = raw.match(ALLOWED_CAPACITOR_ORIGIN_RE);
  if (!match) return false;
  const portStr = match[1] || match[2];
  if (portStr) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function buildCorsHeaders(req) {
  const origin = String(req.headers.origin || "").trim();
  if (!isAllowedCapacitorOrigin(origin)) return { allowedOrigin: "", corsHeaders: {} };
  return {
    allowedOrigin: origin,
    corsHeaders: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, x-kitchen-token",
      "access-control-max-age": "600",
      "vary": "Origin"
    }
  };
}

const MOBILE_SECURITY_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer"
});

const MOBILE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

function writeMobileJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders, ...MOBILE_SECURITY_HEADERS });
  res.end(JSON.stringify(payload));
}

export class MobileCompanionServer {
  #lanServer = null;
  #lanPort = 0;
  #pairingToken = "";
  #enabledAt = 0;
  #tunnelChild = null;
  #tunnelProvider = "";
  #tunnelPublicBase = "";
  #tunnelStatus = "off";
  #tunnelError = "";
  #failedByIp = new Map();

  #isRateLimited(ip) {
    const rec = this.#failedByIp.get(ip);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
      this.#failedByIp.delete(ip);
      return false;
    }
    return rec.count >= 8;
  }

  #recordAuthFailure(ip) {
    const now = Date.now();
    const prev = this.#failedByIp.get(ip);
    if (!prev || now > prev.resetAt) {
      this.#failedByIp.set(ip, { count: 1, resetAt: now + 60000 });
      return;
    }
    prev.count += 1;
  }

  stopTunnel() {
    if (this.#tunnelChild) {
      try { this.#tunnelChild.kill("SIGTERM"); } catch (_err) { }
      this.#tunnelChild = null;
    }
    this.#tunnelProvider = "";
    this.#tunnelPublicBase = "";
    this.#tunnelStatus = "off";
    this.#tunnelError = "";
    return this.getStatus();
  }

  startTunnel({ provider = "cloudflared" } = {}) {
    if (!this.#lanServer || !this.#lanServer.listening || !this.#lanPort) {
      return Promise.resolve({ ok: false, error: "Enable Mobile Companion first before starting a remote HTTPS tunnel.", status: this.getStatus() });
    }
    const providers = detectRemoteProviders();
    const chosen = provider === "ngrok" ? "ngrok" : "cloudflared";
    const info = providers[chosen];
    if (!info || !info.installed || !info.bin) {
      return Promise.resolve({
        ok: false,
        missingTool: chosen,
        installCmd: info ? info.installCmd : "brew install cloudflared",
        error: `${chosen} is not installed yet. Install it first (${info ? info.installCmd : "brew install cloudflared"}) or install Tailscale (${providers.tailscale.installCmd}) for private anywhere access.`,
        status: this.getStatus()
      });
    }

    this.stopTunnel();
    this.#tunnelProvider = chosen;
    this.#tunnelStatus = "starting";
    this.#tunnelError = "";

    const args = chosen === "ngrok"
      ? ["http", `127.0.0.1:${this.#lanPort}`, "--log=stdout"]
      : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${this.#lanPort}`];

    return new Promise((resolve) => {
      let settled = false;
      const child = spawn(info.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      this.#tunnelChild = child;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(payload);
      };

      const timer = setTimeout(() => {
        this.#tunnelStatus = "error";
        this.#tunnelError = `Timed out waiting for ${chosen} HTTPS URL.`;
        this.stopTunnel();
        finish({ ok: false, error: this.#tunnelError, status: this.getStatus() });
      }, 15000);

      const inspectChunk = (chunk) => {
        const text = String(chunk || "");
        const m = text.match(/https:[/][/][a-z0-9-]+(?:\.[a-z0-9-]+)+/i);
        if (m && !/^https:[/][/](?:(?:www|developers|dash|api)\.)?(?:cloudflare\.com|ngrok\.com|github\.com)$/i.test(m[0])) {
          this.#tunnelPublicBase = m[0].replace(/[/]+$/, "");
          this.#tunnelStatus = "live";
          this.#tunnelError = "";
          finish({ ok: true, status: this.getStatus() });
        }
      };

      child.stdout.on("data", inspectChunk);
      child.stderr.on("data", inspectChunk);
      child.on("error", (err) => {
        this.#tunnelStatus = "error";
        this.#tunnelError = err.message;
        this.#tunnelChild = null;
        finish({ ok: false, error: err.message, status: this.getStatus() });
      });
      child.on("exit", (code) => {
        if (this.#tunnelChild === child) {
          this.#tunnelChild = null;
          if (!settled) {
            this.#tunnelStatus = "error";
            this.#tunnelError = `${chosen} exited before publishing a tunnel URL (code ${code}).`;
            finish({ ok: false, error: this.#tunnelError, status: this.getStatus() });
          } else {
            this.#tunnelStatus = "off";
            this.#tunnelPublicBase = "";
          }
        }
      });
    });
  }

  getStatus() {
    const running = Boolean(this.#lanServer && this.#lanServer.listening);
    const ip = detectLanIpv4();
    const providers = detectRemoteProviders();
    const tailscaleIp = providers.tailscale.ip;
    const url = running ? `http://${ip}:${this.#lanPort}/mobile?token=${this.#pairingToken}` : "";
    const tailscaleUrl = running && tailscaleIp ? `http://${tailscaleIp}:${this.#lanPort}/mobile?token=${this.#pairingToken}` : "";
    const remoteUrl = running && this.#tunnelPublicBase ? `${this.#tunnelPublicBase}/mobile?token=${this.#pairingToken}` : "";
    return {
      ok: true,
      enabled: running,
      lanIp: ip,
      port: running ? this.#lanPort : 0,
      token: running ? this.#pairingToken : "",
      url,
      tailscaleUrl,
      remoteUrl,
      remote: {
        status: running ? this.#tunnelStatus : "off",
        provider: running ? this.#tunnelProvider : "",
        publicBase: running ? this.#tunnelPublicBase : "",
        error: this.#tunnelError,
        providers
      },
      pwaSupported: true,
      serviceWorkerPath: "/sw.js",
      enabledAt: this.#enabledAt
    };
  }

  disable() {
    this.stopTunnel();
    if (this.#lanServer) {
      try { this.#lanServer.close(); } catch (_err) { }
      this.#lanServer = null;
    }
    this.#lanPort = 0;
    this.#pairingToken = "";
    this.#enabledAt = 0;
    this.#failedByIp.clear();
    return this.getStatus();
  }

  #handleRequest(req, res, mainPort) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const remoteIp = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
    const { allowedOrigin, corsHeaders } = buildCorsHeaders(req);

    if (req.method === "OPTIONS") {
      if (!allowedOrigin) {
        res.writeHead(403, MOBILE_SECURITY_HEADERS);
        res.end();
        return;
      }
      const preflightPathOk = isAllowedMobilePath(url.pathname) || url.pathname === "/" || url.pathname === "/mobile";
      res.writeHead(preflightPathOk ? 204 : 403, { ...corsHeaders, ...MOBILE_SECURITY_HEADERS });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
      res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8", ...corsHeaders, ...MOBILE_SECURITY_HEADERS });
      res.end(MOBILE_MANIFEST);
      return;
    }

    if (req.method === "GET" && url.pathname === "/mobile-icon.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", ...corsHeaders, ...MOBILE_SECURITY_HEADERS });
      res.end(MOBILE_ICON_SVG);
      return;
    }

    if (req.method === "GET" && url.pathname === "/sw.js") {
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-cache",
        "service-worker-allowed": "/",
        ...MOBILE_SECURITY_HEADERS
      });
      res.end(MOBILE_SW_JS);
      return;
    }

    if (this.#isRateLimited(remoteIp)) {
      writeMobileJson(res, 429, { ok: false, error: "Too many failed pairing attempts. Try again in 60 seconds." }, corsHeaders);
      return;
    }

    const token = extractToken(req, url);
    const authed = timingSafeStringEqual(token, this.#pairingToken);
    const isHttps = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/mobile")) {
      if (!authed) {
        this.#recordAuthFailure(remoteIp);
        res.writeHead(401, { "content-type": "text/plain; charset=utf-8", ...corsHeaders, ...MOBILE_SECURITY_HEADERS });
        res.end("Mobile pairing token required. Open the link from Kitchen Dashboard -> Tools -> Mobile.");
        return;
      }
      const cookie = `kd_mobile_token=${encodeURIComponent(this.#pairingToken)}; Path=/; HttpOnly; SameSite=Strict${isHttps ? "; Secure" : ""}`;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": MOBILE_CSP,
        "set-cookie": cookie,
        ...MOBILE_SECURITY_HEADERS
      });
      res.end(MOBILE_HTML);
      return;
    }

    if (!authed) {
      this.#recordAuthFailure(remoteIp);
      writeMobileJson(res, 401, { ok: false, error: "Invalid or missing mobile pairing token." }, corsHeaders);
      return;
    }

    if (!isAllowedMobilePath(url.pathname)) {
      writeMobileJson(res, 403, { ok: false, error: "Endpoint not exposed to Mobile Companion." }, corsHeaders);
      return;
    }

    const proxyReq = http.request({
      hostname: "127.0.0.1",
      port: mainPort,
      path: url.pathname + url.search,
      method: req.method,
      headers: {
        "content-type": req.headers["content-type"] || "application/json",
        "host": `127.0.0.1:${mainPort}`
      }
    }, (proxyRes) => {
      const outHeaders = { ...proxyRes.headers };
      if (allowedOrigin) {
        Object.assign(outHeaders, corsHeaders);
        outHeaders["cross-origin-resource-policy"] = "cross-origin";
      }
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      proxyRes.pipe(res);
    });
    proxyReq.on("error", (err) => {
      if (!res.headersSent) {
        writeMobileJson(res, 502, { ok: false, error: err.message }, corsHeaders);
      }
    });
    req.pipe(proxyReq);
  }

  enable({ mainPort, requestedPort = 0, regenerateToken = false }) {
    if (this.#lanServer && this.#lanServer.listening && !regenerateToken) {
      return Promise.resolve(this.getStatus());
    }
    if (this.#lanServer && regenerateToken) {
      this.#pairingToken = crypto.randomBytes(16).toString("hex");
      this.#failedByIp.clear();
      return Promise.resolve(this.getStatus());
    }
    this.#pairingToken = crypto.randomBytes(16).toString("hex");
    this.#failedByIp.clear();
    const targetPort = Number(requestedPort || 0);

    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this.#handleRequest(req, res, mainPort));
      srv.on("error", (err) => reject(err));
      srv.listen(targetPort, "0.0.0.0", () => {
        const addr = srv.address();
        this.#lanServer = srv;
        this.#lanPort = typeof addr === "object" && addr ? addr.port : targetPort;
        this.#enabledAt = Date.now();
        resolve(this.getStatus());
      });
    });
  }
}

const defaultMobileServer = new MobileCompanionServer();

export function stopRemoteTunnel() {
  return defaultMobileServer.stopTunnel();
}

export function startRemoteTunnel(options = {}) {
  return defaultMobileServer.startTunnel(options);
}

export function getMobileStatus() {
  return defaultMobileServer.getStatus();
}

export function disableMobileCompanion() {
  return defaultMobileServer.disable();
}

export function enableMobileCompanion(options) {
  return defaultMobileServer.enable(options);
}

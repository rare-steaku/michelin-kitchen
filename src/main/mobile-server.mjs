import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

let lanServer = null;
let lanPort = 0;
let pairingToken = "";
let enabledAt = 0;
let tunnelChild = null;
let tunnelProvider = "";
let tunnelPublicBase = "";
let tunnelStatus = "off";
let tunnelError = "";
const failedByIp = new Map();

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isRateLimited(ip) {
  const rec = failedByIp.get(ip);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    failedByIp.delete(ip);
    return false;
  }
  return rec.count >= 8;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const prev = failedByIp.get(ip);
  if (!prev || now > prev.resetAt) {
    failedByIp.set(ip, { count: 1, resetAt: now + 60000 });
    return;
  }
  prev.count += 1;
}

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

function findBinary(name, envKey, extraPaths = []) {
  if (envKey && process.env[envKey] !== undefined) {
    const v = String(process.env[envKey] || "").trim();
    return v && fs.existsSync(v) ? v : "";
  }
  const suffix = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    ...extraPaths,
    `/opt/homebrew/bin/${name}${suffix}`,
    `/usr/local/bin/${name}${suffix}`,
    `/usr/bin/${name}${suffix}`
  ];
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) candidates.push(path.join(dir, `${name}${suffix}`));
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch (_err) { }
  }
  return "";
}

export function detectRemoteProviders() {
  const isWin = process.platform === "win32";
  const cloudflaredBin = findBinary("cloudflared", "MOBILE_CLOUDFLARED_BIN", []);
  const tailscaleBin = findBinary("tailscale", "MOBILE_TAILSCALE_BIN", isWin
    ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
    : ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
  const ngrokBin = findBinary("ngrok", "MOBILE_NGROK_BIN", []);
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

const MOBILE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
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
  body { background:var(--bg); color:var(--txt); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:12px; padding-bottom:52px; max-width:560px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  header { display:flex; justify-content:space-between; align-items:center; gap:8px; background:var(--card); border:2px solid var(--bd); padding:10px 12px; border-radius:6px; }
  .brand { font-weight:800; font-size:16px; color:var(--gold); letter-spacing:0.04em; }
  .pill { font-size:12px; font-weight:700; padding:4px 8px; border:1px solid var(--bd); background:#13101a; color:var(--dim); border-radius:4px; }
  .pill.on { border-color:var(--green); color:var(--green); }
  .card { background:var(--card); border:2px solid var(--bd); padding:12px; display:flex; flex-direction:column; gap:10px; border-radius:6px; }
  .card h2 { font-size:13px; text-transform:uppercase; letter-spacing:0.06em; color:var(--gold); display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .agents { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .ag { background:var(--raised); border:1px solid var(--bd); padding:9px; font-size:13px; border-radius:4px; }
  .ag strong { display:block; font-size:12px; color:var(--dim); text-transform:uppercase; margin-bottom:2px; }
  .ag.active { border-color:var(--green); }
  .btn { border:2px solid #0e0b14; padding:11px 12px; font-weight:800; font-size:13px; cursor:pointer; color:#111; background:#d5cde2; border-radius:5px; }
  .btn.green { background:var(--green); }
  .btn.red { background:var(--red); color:#fff; }
  .btn.blue { background:var(--blue); }
  .btn.gold { background:var(--gold); }
  .row { display:flex; gap:8px; flex-wrap:wrap; }
  .row > * { flex:1; min-width:110px; }
  input, textarea { width:100%; background:#120f19; border:2px solid var(--bd); color:var(--txt); padding:10px; font-size:15px; border-radius:5px; }
  textarea { min-height:76px; resize:vertical; }
  .tkt { background:var(--raised); border:2px solid var(--bd); padding:10px; display:flex; flex-direction:column; gap:6px; border-radius:5px; }
  .tkt.rev { border-color:var(--gold); }
  .tkt.appr { border-color:var(--red); }
  .meta { font-size:12px; color:var(--dim); line-height:1.35; }
  .log { background:#0f0c16; border:1px solid var(--bd); padding:8px; max-height:190px; overflow-y:auto; font-family:ui-monospace,monospace; font-size:12px; white-space:pre-wrap; word-break:break-word; display:flex; flex-direction:column; gap:4px; border-radius:4px; }
</style>
</head>
<body>
  <header>
    <div>
      <div class="brand" id="m-name">KITCHEN MOBILE</div>
      <div class="meta" id="m-sub">Connecting to computer...</div>
    </div>
    <div style="display:flex;gap:6px;align-items:center;">
      <span class="pill" id="m-link-mode">LINK</span>
      <span class="pill" id="m-agy">AGY</span>
    </div>
  </header>

  <section class="card" id="m-appr-card" style="display:none;border-color:var(--gold);">
    <h2><span>Needs Your Approval</span><span id="m-appr-id"></span></h2>
    <div id="m-appr-body" style="font-size:14px;line-height:1.35;"></div>
    <textarea id="m-appr-note" placeholder="Optional feedback or approval note"></textarea>
    <div class="row">
      <button class="btn green" id="m-btn-approve">Approve</button>
      <button class="btn red" id="m-btn-reject">Changes</button>
    </div>
  </section>

  <section class="card">
    <h2><span>Live Agents</span><button class="btn red" id="m-btn-stop" style="padding:6px 10px;font-size:11px;">Stop Run</button></h2>
    <div class="agents" id="m-agents">
      <div class="ag" data-mag="orchestrator"><strong>Orchestrator</strong><span>IDLE</span></div>
      <div class="ag" data-mag="researcher"><strong>Researcher</strong><span>IDLE</span></div>
      <div class="ag" data-mag="builder"><strong>Builder</strong><span>IDLE</span></div>
      <div class="ag" data-mag="reviewer"><strong>Reviewer</strong><span>IDLE</span></div>
    </div>
  </section>

  <section class="card">
    <h2><span>Tell Agents What To Do</span></h2>
    <input id="m-title" placeholder="Task title (e.g., Add CSV export)">
    <textarea id="m-desc" placeholder="Describe what you want in plain English..."></textarea>
    <div class="row">
      <button class="btn blue" id="m-btn-prep">Prep with Skill</button>
      <button class="btn green" id="m-btn-send">Add + Run</button>
    </div>
    <div class="meta" id="m-form-msg"></div>
  </section>

  <section class="card">
    <h2><span>Active Tickets</span><button class="btn blue" id="m-btn-test" style="padding:6px 10px;font-size:11px;">Run Tests</button></h2>
    <div id="m-tickets" style="display:flex;flex-direction:column;gap:8px;"></div>
  </section>

  <section class="card">
    <h2><span>Live Log</span></h2>
    <div class="log" id="m-log"></div>
  </section>

<script>
(() => {
  let state = { activeProjectId: "", tickets: [], config: {} };
  const logEl = document.getElementById("m-log");
  const modePill = document.getElementById("m-link-mode");
  if (modePill) {
    const h = window.location.hostname || "";
    const isHttps = window.location.protocol === "https:";
    modePill.textContent = isHttps ? "REMOTE HTTPS" : (/^100\\./.test(h) ? "TAILSCALE" : "WI-FI");
    modePill.className = "pill on";
  }
  function pushLog(msg) {
    const d = document.createElement("div");
    d.textContent = new Date().toLocaleTimeString() + " " + msg;
    logEl.appendChild(d);
    while (logEl.children.length > 40) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }
  async function api(p, opts) {
    const r = await fetch(p, opts);
    return r.json();
  }
  function render() {
    document.getElementById("m-name").textContent = (state.config && state.config.projectName) || "KITCHEN MOBILE";
    document.getElementById("m-sub").textContent = ((state.config && state.config.llm && state.config.llm.model) || "local") + " · " + (state.tickets || []).length + " ticket(s)";
    const agyEl = document.getElementById("m-agy");
    const on = Boolean(state.antigravity && state.antigravity.connected);
    agyEl.textContent = on ? "AGY: ON" : "AGY: OFF";
    agyEl.className = "pill" + (on ? " on" : "");

    const apprCard = document.getElementById("m-appr-card");
    const pending = (state.tickets || []).find((t) => t.status === "HUMAN_REVIEW" || t.status === "APPROVAL_NEEDED");
    if (pending) {
      apprCard.style.display = "flex";
      document.getElementById("m-appr-id").textContent = pending.id + " · " + pending.status.replace(/_/g, " ");
      document.getElementById("m-appr-body").textContent = pending.title + (pending.approvalDetail ? (" — " + pending.approvalDetail) : "");
      apprCard.setAttribute("data-id", pending.id);
      apprCard.setAttribute("data-mode", pending.status);
    } else {
      apprCard.style.display = "none";
    }

    const wrap = document.getElementById("m-tickets");
    wrap.textContent = "";
    if (!state.tickets || state.tickets.length === 0) {
      const emp = document.createElement("div"); emp.className = "meta"; emp.textContent = "No tickets yet."; wrap.appendChild(emp);
    }
    (state.tickets || []).slice(0, 12).forEach((t) => {
      const el = document.createElement("div");
      el.className = "tkt" + (t.status === "HUMAN_REVIEW" ? " rev" : (t.status === "APPROVAL_NEEDED" ? " appr" : ""));
      const top = document.createElement("div"); top.className = "meta"; top.textContent = t.id + " · " + t.status.replace(/_/g, " ");
      const tit = document.createElement("div"); tit.style.fontWeight = "700"; tit.textContent = t.title;
      const row = document.createElement("div"); row.className = "row";
      const run = document.createElement("button"); run.className = "btn green"; run.textContent = t.status === "SHIPPED" ? "Re-run" : "Run";
      run.addEventListener("click", async () => {
        const res = await api("/api/tickets/" + encodeURIComponent(t.id) + "/execute?projectId=" + encodeURIComponent(state.activeProjectId), { method: "POST" });
        pushLog(res.ok ? ("Started " + t.id) : (res.error || "Failed"));
        load();
      });
      row.appendChild(run);
      el.appendChild(top); el.appendChild(tit); el.appendChild(row);
      wrap.appendChild(el);
    });
  }
  async function load() {
    try {
      const d = await api("/api/state");
      if (d && d.activeProjectId) { state = d; render(); }
    } catch (e) { pushLog("Sync error: " + e.message); }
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
  document.getElementById("m-btn-send").addEventListener("click", async () => {
    const t = document.getElementById("m-title").value.trim();
    const d = document.getElementById("m-desc").value.trim();
    const msg = document.getElementById("m-form-msg");
    if (!t && !d) { msg.textContent = "Enter a task first."; return; }
    const cr = await api("/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, title: t || d.slice(0, 60), description: d || t, requireHumanReview: true }) });
    if (!cr.ok) { msg.textContent = cr.error || "Could not create"; return; }
    document.getElementById("m-title").value = ""; document.getElementById("m-desc").value = "";
    const ex = await api("/api/tickets/" + encodeURIComponent(cr.ticket.id) + "/execute?projectId=" + encodeURIComponent(state.activeProjectId), { method: "POST" });
    msg.textContent = ex.ok ? ("Created & started " + cr.ticket.id) : (ex.error || "Created (paused)");
    load();
  });
  document.getElementById("m-btn-approve").addEventListener("click", async () => {
    const card = document.getElementById("m-appr-card");
    const id = card.getAttribute("data-id");
    const mode = card.getAttribute("data-mode");
    const note = document.getElementById("m-appr-note").value.trim();
    if (!id) return;
    const decision = mode === "APPROVAL_NEEDED" ? "send-approve" : "approve";
    const res = await api("/api/approvals/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, ticketId: id, decision, comment: note || "Approved from Mobile Companion." }) });
    pushLog(res.ok ? ("Approved " + id) : (res.error || "Failed"));
    document.getElementById("m-appr-note").value = "";
    load();
  });
  document.getElementById("m-btn-reject").addEventListener("click", async () => {
    const card = document.getElementById("m-appr-card");
    const id = card.getAttribute("data-id");
    const note = document.getElementById("m-appr-note").value.trim();
    if (!id) return;
    const res = await api("/api/approvals/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, ticketId: id, decision: "reject", comment: note || "Changes requested from mobile" }) });
    pushLog(res.ok ? ("Requested changes on " + id) : (res.error || "Failed"));
    document.getElementById("m-appr-note").value = "";
    load();
  });
  document.getElementById("m-btn-stop").addEventListener("click", async () => {
    await api("/api/run/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId }) });
    pushLog("Stopped active run.");
    load();
  });
  document.getElementById("m-btn-test").addEventListener("click", async () => {
    pushLog("Running all project tests...");
    const res = await api("/api/project/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, kind: "all-tests", target: "" }) });
    pushLog((res.command || "Tests") + ": " + (res.ok ? "PASS" : "FAIL") + " (" + (res.durationMs || 0) + "ms)");
    load();
  });
  const es = new EventSource("/events");
  es.addEventListener("agent", (ev) => {
    try {
      const d = JSON.parse(ev.data);
      const cell = document.querySelector('[data-mag="' + d.agentId + '"]');
      if (cell) {
        cell.classList.toggle("active", d.state === "WORKING" || d.state === "THINKING" || d.state === "WALKING");
        cell.querySelector("span").textContent = d.state + (d.message ? (": " + d.message.slice(0, 40)) : "");
      }
      pushLog("[" + d.agentId + "] " + (d.message || d.state));
    } catch (_e) {}
  });
  es.addEventListener("state", () => load());
  load();
})();
</script>
</body>
</html>`;

const ALLOWED_PROXY_PATHS = [
  /^[/]events$/,
  /^[/]api[/]state$/,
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

export function stopRemoteTunnel() {
  if (tunnelChild) {
    try { tunnelChild.kill("SIGTERM"); } catch (_err) { }
    tunnelChild = null;
  }
  tunnelProvider = "";
  tunnelPublicBase = "";
  tunnelStatus = "off";
  tunnelError = "";
  return getMobileStatus();
}

export function startRemoteTunnel({ provider = "cloudflared" } = {}) {
  if (!lanServer || !lanServer.listening || !lanPort) {
    return Promise.resolve({ ok: false, error: "Enable Mobile Companion first before starting a remote HTTPS tunnel.", status: getMobileStatus() });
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
      status: getMobileStatus()
    });
  }

  stopRemoteTunnel();
  tunnelProvider = chosen;
  tunnelStatus = "starting";
  tunnelError = "";

  const args = chosen === "ngrok"
    ? ["http", `127.0.0.1:${lanPort}`, "--log=stdout"]
    : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${lanPort}`];

  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(info.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    tunnelChild = child;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      tunnelStatus = "error";
      tunnelError = `Timed out waiting for ${chosen} HTTPS URL.`;
      stopRemoteTunnel();
      finish({ ok: false, error: tunnelError, status: getMobileStatus() });
    }, 15000);

    const inspectChunk = (chunk) => {
      const text = String(chunk || "");
      const m = text.match(/https:[/][/][a-z0-9-]+(?:\.[a-z0-9-]+)+/i);
      if (m && !/^https:[/][/](?:(?:www|developers|dash|api)\.)?(?:cloudflare\.com|ngrok\.com|github\.com)$/i.test(m[0])) {
        tunnelPublicBase = m[0].replace(/[/]+$/, "");
        tunnelStatus = "live";
        tunnelError = "";
        finish({ ok: true, status: getMobileStatus() });
      }
    };

    child.stdout.on("data", inspectChunk);
    child.stderr.on("data", inspectChunk);
    child.on("error", (err) => {
      tunnelStatus = "error";
      tunnelError = err.message;
      tunnelChild = null;
      finish({ ok: false, error: err.message, status: getMobileStatus() });
    });
    child.on("exit", (code) => {
      if (tunnelChild === child) {
        tunnelChild = null;
        if (!settled) {
          tunnelStatus = "error";
          tunnelError = `${chosen} exited before publishing a tunnel URL (code ${code}).`;
          finish({ ok: false, error: tunnelError, status: getMobileStatus() });
        } else {
          tunnelStatus = "off";
          tunnelPublicBase = "";
        }
      }
    });
  });
}

export function getMobileStatus() {
  const running = Boolean(lanServer && lanServer.listening);
  const ip = detectLanIpv4();
  const providers = detectRemoteProviders();
  const tailscaleIp = providers.tailscale.ip;
  const url = running ? `http://${ip}:${lanPort}/mobile?token=${pairingToken}` : "";
  const tailscaleUrl = running && tailscaleIp ? `http://${tailscaleIp}:${lanPort}/mobile?token=${pairingToken}` : "";
  const remoteUrl = running && tunnelPublicBase ? `${tunnelPublicBase}/mobile?token=${pairingToken}` : "";
  return {
    ok: true,
    enabled: running,
    lanIp: ip,
    port: running ? lanPort : 0,
    token: running ? pairingToken : "",
    url,
    tailscaleUrl,
    remoteUrl,
    remote: {
      status: running ? tunnelStatus : "off",
      provider: running ? tunnelProvider : "",
      publicBase: running ? tunnelPublicBase : "",
      error: tunnelError,
      providers
    },
    pwaSupported: true,
    enabledAt
  };
}

export function disableMobileCompanion() {
  stopRemoteTunnel();
  if (lanServer) {
    try { lanServer.close(); } catch (_err) { }
    lanServer = null;
  }
  lanPort = 0;
  pairingToken = "";
  enabledAt = 0;
  failedByIp.clear();
  return getMobileStatus();
}

export function enableMobileCompanion({ mainPort, requestedPort = 0, regenerateToken = false }) {
  if (lanServer && lanServer.listening && !regenerateToken) {
    return Promise.resolve(getMobileStatus());
  }
  if (lanServer && regenerateToken) {
    pairingToken = crypto.randomBytes(16).toString("hex");
    failedByIp.clear();
    return Promise.resolve(getMobileStatus());
  }
  pairingToken = crypto.randomBytes(16).toString("hex");
  failedByIp.clear();
  const targetPort = Number(requestedPort || 0);

  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const remoteIp = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
      const secHeaders = {
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer"
      };

      if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
        res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8", ...secHeaders });
        res.end(MOBILE_MANIFEST);
        return;
      }

      if (req.method === "GET" && url.pathname === "/mobile-icon.svg") {
        res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", ...secHeaders });
        res.end(MOBILE_ICON_SVG);
        return;
      }

      if (isRateLimited(remoteIp)) {
        res.writeHead(429, { "content-type": "application/json; charset=utf-8", ...secHeaders });
        res.end(JSON.stringify({ ok: false, error: "Too many failed pairing attempts. Try again in 60 seconds." }));
        return;
      }

      const token = extractToken(req, url);
      const authed = safeEqual(token, pairingToken);
      const isHttps = String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https";

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/mobile")) {
        if (!authed) {
          recordAuthFailure(remoteIp);
          res.writeHead(401, { "content-type": "text/plain; charset=utf-8", ...secHeaders });
          res.end("Mobile pairing token required. Open the link from Kitchen Dashboard -> Tools -> Mobile.");
          return;
        }
        const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'";
        const cookie = `kd_mobile_token=${encodeURIComponent(pairingToken)}; Path=/; HttpOnly; SameSite=Strict${isHttps ? "; Secure" : ""}`;
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": csp,
          "set-cookie": cookie,
          ...secHeaders
        });
        res.end(MOBILE_HTML);
        return;
      }

      if (!authed) {
        recordAuthFailure(remoteIp);
        res.writeHead(401, { "content-type": "application/json; charset=utf-8", ...secHeaders });
        res.end(JSON.stringify({ ok: false, error: "Invalid or missing mobile pairing token." }));
        return;
      }

      if (!isAllowedMobilePath(url.pathname)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8", ...secHeaders });
        res.end(JSON.stringify({ ok: false, error: "Endpoint not exposed to Mobile Companion." }));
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
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json; charset=utf-8", ...secHeaders });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      req.pipe(proxyReq);
    });

    srv.on("error", (err) => reject(err));
    srv.listen(targetPort, "0.0.0.0", () => {
      const addr = srv.address();
      lanServer = srv;
      lanPort = typeof addr === "object" && addr ? addr.port : targetPort;
      enabledAt = Date.now();
      resolve(getMobileStatus());
    });
  });
}

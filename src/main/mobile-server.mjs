import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";

let lanServer = null;
let lanPort = 0;
let pairingToken = "";
let enabledAt = 0;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function detectLanIpv4() {
  const nets = os.networkInterfaces();
  const preferred = [];
  const fallback = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const info of list || []) {
      if (!info || info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      if (/^(?:en0|wlan0|wi-fi|wifi|eth0)/i.test(name)) preferred.push(info.address);
      else fallback.push(info.address);
    }
  }
  return preferred[0] || fallback[0] || "127.0.0.1";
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

const MOBILE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Kitchen Dashboard Mobile</title>
<style>
  :root { --bg:#14111a; --card:#221c2e; --raised:#2e263d; --bd:#473c5c; --txt:#f4f0e8; --dim:#b8adc9; --gold:#f7b529; --green:#38c958; --red:#e64a4a; --blue:#2ec4f1; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { background:var(--bg); color:var(--txt); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:12px; padding-bottom:44px; max-width:560px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  header { display:flex; justify-content:space-between; align-items:center; gap:8px; background:var(--card); border:2px solid var(--bd); padding:10px 12px; }
  .brand { font-weight:800; font-size:16px; color:var(--gold); letter-spacing:0.04em; }
  .pill { font-size:12px; font-weight:700; padding:4px 8px; border:1px solid var(--bd); background:#13101a; color:var(--dim); }
  .pill.on { border-color:var(--green); color:var(--green); }
  .card { background:var(--card); border:2px solid var(--bd); padding:12px; display:flex; flex-direction:column; gap:10px; }
  .card h2 { font-size:13px; text-transform:uppercase; letter-spacing:0.06em; color:var(--gold); display:flex; justify-content:space-between; align-items:center; }
  .agents { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .ag { background:var(--raised); border:1px solid var(--bd); padding:8px; font-size:13px; }
  .ag strong { display:block; font-size:12px; color:var(--dim); text-transform:uppercase; }
  .ag.active { border-color:var(--green); }
  .btn { border:2px solid #0e0b14; padding:10px 12px; font-weight:800; font-size:13px; cursor:pointer; color:#111; background:#d5cde2; border-radius:4px; }
  .btn.green { background:var(--green); }
  .btn.red { background:var(--red); color:#fff; }
  .btn.blue { background:var(--blue); }
  .btn.gold { background:var(--gold); }
  .row { display:flex; gap:8px; flex-wrap:wrap; }
  .row > * { flex:1; min-width:110px; }
  input, textarea { width:100%; background:#120f19; border:2px solid var(--bd); color:var(--txt); padding:9px; font-size:14px; border-radius:4px; }
  textarea { min-height:72px; resize:vertical; }
  .tkt { background:var(--raised); border:2px solid var(--bd); padding:10px; display:flex; flex-direction:column; gap:6px; }
  .tkt.rev { border-color:var(--gold); }
  .tkt.appr { border-color:var(--red); }
  .meta { font-size:12px; color:var(--dim); }
  .log { background:#0f0c16; border:1px solid var(--bd); padding:8px; max-height:180px; overflow-y:auto; font-family:ui-monospace,monospace; font-size:12px; white-space:pre-wrap; word-break:break-word; display:flex; flex-direction:column; gap:4px; }
  .xpbar { height:10px; background:#120f19; border:1px solid var(--bd); overflow:hidden; }
  .xpfill { height:100%; background:var(--gold); width:0%; transition:width 0.3s; }
</style>
</head>
<body>
  <header>
    <div>
      <div class="brand" id="m-name">KITCHEN MOBILE</div>
      <div class="meta" id="m-sub">Connecting to computer...</div>
    </div>
    <span class="pill" id="m-agy">AGY</span>
  </header>

  <section class="card" id="m-xp-card">
    <h2><span>Kitchen Quest</span><span id="m-rank">LV 1</span></h2>
    <div class="xpbar"><div class="xpfill" id="m-xp-fill"></div></div>
    <div class="meta" id="m-xp-text">0 XP · Streak 0d</div>
  </section>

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
    <h2><span>Live Agents</span><button class="btn red" id="m-btn-stop" style="padding:5px 10px;font-size:11px;">Stop Run</button></h2>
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
    <h2><span>Active Tickets</span><button class="btn blue" id="m-btn-test" style="padding:5px 10px;font-size:11px;">Run Tests</button></h2>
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
    (state.tickets || []).slice(0, 10).forEach((t) => {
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
      const g = await api("/api/gamification");
      if (g && g.ok) {
        document.getElementById("m-rank").textContent = "LV " + g.rank.level + " · " + g.rank.title;
        document.getElementById("m-xp-fill").style.width = g.rank.progressPct + "%";
        document.getElementById("m-xp-text").textContent = g.xp + " XP · " + g.stars + " Stars · Streak " + g.streakDays + "d";
      }
    } catch (e) { pushLog("Sync error: " + e.message); }
  }
  document.getElementById("m-btn-prep").addEventListener("click", async () => {
    const desc = document.getElementById("m-desc");
    const msg = document.getElementById("m-form-msg");
    if (!desc.value.trim()) { msg.textContent = "Type what you want first."; return; }
    msg.textContent = "Prepping with skill...";
    const res = await api("/api/prompt/rephrase", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: desc.value, mode: "prep", projectId: state.activeProjectId }) });
    if (res.ok) { desc.value = res.rephrased; msg.textContent = "Prepped for AI (+10 XP)"; load(); }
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
    if (mode === "APPROVAL_NEEDED") {
      const res = await api("/api/antigravity/followup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, ticketId: id, message: note || "Approved from Mobile Companion — please proceed." }) });
      pushLog(res.ok ? "Sent approval note to Antigravity" : (res.error || "Failed"));
    } else {
      const res = await api("/api/tickets/" + encodeURIComponent(id) + "/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, decision: "approve", comment: note }) });
      pushLog(res.ok ? ("Approved " + id + " (+50 XP)") : (res.error || "Failed"));
    }
    document.getElementById("m-appr-note").value = "";
    load();
  });
  document.getElementById("m-btn-reject").addEventListener("click", async () => {
    const card = document.getElementById("m-appr-card");
    const id = card.getAttribute("data-id");
    const note = document.getElementById("m-appr-note").value.trim();
    if (!id) return;
    const res = await api("/api/tickets/" + encodeURIComponent(id) + "/review", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: state.activeProjectId, decision: "reject", comment: note || "Changes requested from mobile" }) });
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
  /^\/events$/,
  /^\/api\/state$/,
  /^\/api\/gamification$/,
  /^\/api\/prompt\/rephrase$/,
  /^\/api\/approvals\/action$/,
  /^\/api\/tickets$/,
  /^\/api\/tickets\/[^/]+$/,
  /^\/api\/tickets\/[^/]+\/(?:execute|review|comments)$/,
  /^\/api\/antigravity\/followup$/,
  /^\/api\/run\/stop$/,
  /^\/api\/project\/(?:runnables|run)$/
];

function isAllowedMobilePath(pathname) {
  return ALLOWED_PROXY_PATHS.some((re) => re.test(pathname));
}

export function getMobileStatus() {
  const running = Boolean(lanServer && lanServer.listening);
  const ip = detectLanIpv4();
  const url = running ? `http://${ip}:${lanPort}/mobile?token=${pairingToken}` : "";
  return {
    ok: true,
    enabled: running,
    lanIp: ip,
    port: running ? lanPort : 0,
    token: running ? pairingToken : "",
    url,
    enabledAt
  };
}

export function disableMobileCompanion() {
  if (lanServer) {
    try { lanServer.close(); } catch (_err) { }
    lanServer = null;
  }
  lanPort = 0;
  pairingToken = "";
  enabledAt = 0;
  return getMobileStatus();
}

export function enableMobileCompanion({ mainPort, requestedPort = 0, regenerateToken = false }) {
  if (lanServer && lanServer.listening && !regenerateToken) {
    return Promise.resolve(getMobileStatus());
  }
  if (lanServer && regenerateToken) {
    pairingToken = crypto.randomBytes(12).toString("hex");
    return Promise.resolve(getMobileStatus());
  }
  pairingToken = crypto.randomBytes(12).toString("hex");
  const targetPort = Number(requestedPort || 0);

  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const token = extractToken(req, url);
      const authed = safeEqual(token, pairingToken);
      const secHeaders = {
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer"
      };

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/mobile")) {
        if (!authed) {
          res.writeHead(401, { "content-type": "text/plain; charset=utf-8", ...secHeaders });
          res.end("Mobile pairing token required. Scan the QR code from Kitchen Dashboard -> Tools -> Mobile Companion.");
          return;
        }
        const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'";
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": csp,
          "set-cookie": `kd_mobile_token=${encodeURIComponent(pairingToken)}; Path=/; HttpOnly; SameSite=Strict`,
          ...secHeaders
        });
        res.end(MOBILE_HTML);
        return;
      }

      if (!authed) {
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

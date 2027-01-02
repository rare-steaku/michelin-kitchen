import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_PATH = path.join(ROOT, "src", "main", "server.mjs");

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT || 4173),
    dataDir: process.env.KITCHEN_DATA_DIR || "",
    projectId: "",
    start: false,
    checkOnly: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--start") opts.start = true;
    else if (arg === "--check-only") opts.checkOnly = true;
    else if (arg === "--port" && argv[i + 1]) { opts.port = Number(argv[i + 1]); i += 1; }
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice(7));
    else if (arg === "--data-dir" && argv[i + 1]) { opts.dataDir = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--data-dir=")) opts.dataDir = arg.slice(11);
    else if (arg === "--project" && argv[i + 1]) { opts.projectId = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--project=")) opts.projectId = arg.slice(10);
  }
  return opts;
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch {
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = {
    ...process.env,
    PORT: String(Number.isFinite(opts.port) ? opts.port : 4173),
    ...(opts.dataDir ? { KITCHEN_DATA_DIR: path.resolve(opts.dataDir) } : {})
  };
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let baseUrl = "";
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString(); });
  baseUrl = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`Server startup timeout. ${stderr}`)), 10000);
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      const m = stdout.match(new RegExp("http://127\\.0\\.0\\.1:(\\d+)/"));
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). ${stderr}`));
    });
  });

  const stopChild = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) { resolve(); return; }
    const kt = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000);
    child.once("exit", () => { clearTimeout(kt); resolve(); });
    child.kill("SIGTERM");
  });

  process.on("SIGINT", async () => { await stopChild(); process.exit(0); });
  process.on("SIGTERM", async () => { await stopChild(); process.exit(0); });

  const health = await waitForHealth(baseUrl);
  const projectQuery = opts.projectId ? `?projectId=${encodeURIComponent(opts.projectId)}` : (health.activeProjectId ? `?projectId=${encodeURIComponent(health.activeProjectId)}` : "");
  let summary = { ok: true, baseUrl, health, status: null };
  if (projectQuery) {
    const stRes = await fetch(`${baseUrl}/api/autopilot/status${projectQuery}`);
    if (stRes.ok) {
      const data = await stRes.json();
      summary.status = {
        running: data.status?.running,
        circuitBroken: data.status?.circuitBroken,
        preflightReady: data.preflight?.ready,
        preflightScorePct: data.preflight?.scorePct,
        digest: data.digest?.summaryText || ""
      };
      if (opts.start && data.projectId) {
        const startRes = await fetch(`${baseUrl}/api/autopilot/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: data.projectId })
        });
        const startData = await startRes.json();
        summary.started = Boolean(startData.ok);
      }
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (opts.checkOnly) {
    await stopChild();
  }
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});

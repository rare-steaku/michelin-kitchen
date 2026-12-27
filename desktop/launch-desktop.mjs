import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browserOnly = process.argv.includes("--browser");
const freshStart = process.argv.includes("--fresh");

function getDataDir() {
  if (process.env.KITCHEN_DATA_DIR) return path.resolve(process.env.KITCHEN_DATA_DIR);
  let base;
  if (process.platform === "win32" && process.env.APPDATA) {
    base = path.join(process.env.APPDATA, "Kitchen Dashboard");
  } else if (process.platform === "darwin") {
    base = path.join(os.homedir(), "Library", "Application Support", "Kitchen Dashboard");
  } else {
    base = path.join(os.homedir(), ".local", "share", "kitchen-dashboard");
  }
  if (freshStart) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return path.join(base, `fresh-${stamp}`);
  }
  return base;
}

function findAppBrowser() {
  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || "";
    return [
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : ""
    ].filter(Boolean).find((p) => fs.existsSync(p)) || null;
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    ].find((p) => fs.existsSync(p)) || null;
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"].find((p) => fs.existsSync(p)) || null;
}

function openUrl(url) {
  if (!browserOnly) {
    const appBrowser = findAppBrowser();
    if (appBrowser) {
      const child = spawn(appBrowser, [`--app=${url}`, "--window-size=1440,900"], { detached: true, stdio: "ignore" });
      child.unref();
      return "app-window";
    }
  }
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
    child.unref();
    return "browser";
  }
  if (process.platform === "darwin") {
    const child = spawn("open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return "browser";
  }
  const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.unref();
  return "browser";
}

const dataDir = getDataDir();
fs.mkdirSync(dataDir, { recursive: true });

const server = spawn(process.execPath, [path.join(ROOT, "src", "main", "server.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: process.env.PORT || "0",
    KITCHEN_DATA_DIR: dataDir,
    ...(freshStart ? { KITCHEN_START_EMPTY: "1" } : {})
  },
  stdio: ["ignore", "pipe", "inherit"]
});

let opened = false;
let buf = "";
server.stdout.on("data", (chunk) => {
  const txt = chunk.toString();
  process.stdout.write(txt);
  buf += txt;
  const m = buf.match(/http:\/\/127\.0\.0\.1:\d+\//);
  if (m && !opened) {
    opened = true;
    const launchUrl = freshStart ? `${m[0]}?fresh=1` : m[0];
    const mode = openUrl(launchUrl);
    console.log(`Opened Kitchen Dashboard (${mode}) -> ${launchUrl}`);
    console.log(`Data directory: ${dataDir}`);
    console.log("Press Ctrl+C in this window to stop Kitchen Dashboard.");
  }
});

function stop() {
  if (server.exitCode === null) server.kill("SIGTERM");
}

process.on("SIGINT", () => { stop(); process.exit(0); });
process.on("SIGTERM", () => { stop(); process.exit(0); });
server.on("exit", (code) => process.exit(code ?? 0));

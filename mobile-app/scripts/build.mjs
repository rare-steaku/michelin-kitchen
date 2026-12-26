import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const SRC_DIR = path.join(APP_ROOT, "src");
const DIST_DIR = path.join(APP_ROOT, "dist");

const SOURCE_FILES = [
  "index.html",
  "styles.css",
  "app.mjs",
  "kitchen-state.mjs",
  "pairing.mjs",
  "offline-cache.mjs",
  "native-bridge.mjs",
  "icon.svg"
];

const SECRET_PATTERNS = [
  /\bsk-[a-zA-Z0-9_-]{20,}\b/,
  /\bghp_[a-zA-Z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
];

const EXTERNAL_ASSET_RE = /src=["']https?:[/][/]|href=["']https?:[/][/]|url\(["']?https?:[/][/]/i;

export function buildMobileApp({ rootDir = APP_ROOT } = {}) {
  const srcDir = path.join(rootDir, "src");
  const distDir = path.join(rootDir, "dist");
  const capConfigPath = path.join(rootDir, "capacitor.config.json");
  const pkgPath = path.join(rootDir, "package.json");

  const capConfig = JSON.parse(fs.readFileSync(capConfigPath, "utf8"));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (capConfig.webDir !== "dist") {
    throw new Error(`capacitor.config.json webDir must be "dist" (got "${capConfig.webDir}").`);
  }

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const builtFiles = [];
  for (const name of SOURCE_FILES) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(distDir, name);
    const content = fs.readFileSync(srcPath, "utf8");
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(content)) throw new Error(`Secret pattern detected in ${name}.`);
    }
    if ((name.endsWith(".html") || name.endsWith(".css")) && EXTERNAL_ASSET_RE.test(content)) {
      throw new Error(`External CDN/URL asset disallowed in offline bundle ${name}.`);
    }
    fs.writeFileSync(dstPath, content, "utf8");
    const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    builtFiles.push({ file: name, bytes: Buffer.byteLength(content, "utf8"), sha256 });
  }

  const manifest = {
    name: capConfig.appName || "Kitchen Companion",
    short_name: "Kitchen",
    start_url: "./index.html",
    display: "standalone",
    background_color: "#14111a",
    theme_color: "#14111a",
    icons: [{ src: "./icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
  };
  const manifestJson = JSON.stringify(manifest, null, 2) + "\n";
  fs.writeFileSync(path.join(distDir, "manifest.webmanifest"), manifestJson, "utf8");
  builtFiles.push({
    file: "manifest.webmanifest",
    bytes: Buffer.byteLength(manifestJson, "utf8"),
    sha256: crypto.createHash("sha256").update(manifestJson, "utf8").digest("hex")
  });

  const buildInfo = {
    appId: capConfig.appId,
    appName: capConfig.appName,
    version: pkg.version,
    webDir: capConfig.webDir,
    offlineBundle: true,
    files: builtFiles
  };
  fs.writeFileSync(path.join(distDir, "build-info.json"), JSON.stringify(buildInfo, null, 2) + "\n", "utf8");

  return { ok: true, distDir, fileCount: builtFiles.length, buildInfo };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = buildMobileApp();
  console.log(`Built mobile-app dist/ (${res.fileCount} files, appId=${res.buildInfo.appId}).`);
}

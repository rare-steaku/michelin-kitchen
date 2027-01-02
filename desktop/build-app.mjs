import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, "desktop", "dist");
const APP_DIR = path.join(DIST_DIR, "Kitchen Dashboard.app");
const CONTENTS = path.join(APP_DIR, "Contents");
const MACOS_DIR = path.join(CONTENTS, "MacOS");
const RESOURCES_DIR = path.join(CONTENTS, "Resources");
const BUNDLED_APP_DIR = path.join(RESOURCES_DIR, "app");

function generateIcon(icnsOut) {
  const py = [
    "import struct, zlib, sys",
    "icns_out = sys.argv[1]",
    "palette = {",
    "  '.': (20, 17, 26, 255),",
    "  'B': (50, 41, 66, 255),",
    "  'G': (247, 181, 41, 255),",
    "  'g': (255, 224, 115, 255),",
    "  'W': (246, 240, 226, 255),",
    "  'w': (215, 206, 188, 255),",
    "  'D': (16, 13, 21, 255),",
    "  'E': (56, 201, 88, 255),",
    "}",
    "art = [",
    "  '................',",
    "  '.BBBBBBBBBBBBBB.',",
    "  '.BDDDDDDDDDDDDB.',",
    "  '.BD...WWWW...DB.',",
    "  '.BD..WWggWW..DB.',",
    "  '.BD.WWWggWWW.DB.',",
    "  '.BD.WWWWWWWW.DB.',",
    "  '.BD..wwwwww..DB.',",
    "  '.BD..GGGGGG..DB.',",
    "  '.BD.GGGGGGGG.DB.',",
    "  '.BD.gEEEEEEg.DB.',",
    "  '.BD..DDDDDD..DB.',",
    "  '.BDDDDDDDDDDDDB.',",
    "  '.BGGGGGGGGGGGGB.',",
    "  '.BBBBBBBBBBBBBB.',",
    "  '................',",
    "]",
    "def png_chunk(t, d):",
    "  return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)",
    "def make_png(size):",
    "  rows = []",
    "  for y in range(size):",
    "    r = bytearray([0])",
    "    gy = (y * 16) // size",
    "    for x in range(size):",
    "      gx = (x * 16) // size",
    "      r.extend(palette[art[gy][gx]])",
    "    rows.append(bytes(r))",
    "  ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)",
    "  return bytes([137,80,78,71,13,10,26,10]) + png_chunk(b'IHDR', ihdr) + png_chunk(b'IDAT', zlib.compress(b''.join(rows), 9)) + png_chunk(b'IEND', b'')",
    "chunks = []",
    "for ostype, sz in [(b'icp4',16),(b'icp5',32),(b'icp6',64),(b'ic07',128),(b'ic08',256),(b'ic09',512),(b'ic10',1024)]:",
    "  data = make_png(sz)",
    "  chunks.append(ostype + struct.pack('>I', len(data) + 8) + data)",
    "body = b''.join(chunks)",
    "open(icns_out, 'wb').write(b'icns' + struct.pack('>I', len(body) + 8) + body)"
  ].join("\n");
  execFileSync("python3", ["-c", py, icnsOut]);
}

if (process.platform !== "darwin") {
  console.log("Native .app bundle builds on macOS only.");
  console.log("On Windows, double-click desktop\\windows\\Kitchen Dashboard.bat (or run npm run start:desktop).");
  console.log("On Linux/browser, run npm run start:desktop or npm run start:browser.");
  process.exit(0);
}

if (fs.existsSync(APP_DIR)) fs.rmSync(APP_DIR, { recursive: true, force: true });
fs.mkdirSync(MACOS_DIR, { recursive: true });
fs.mkdirSync(BUNDLED_APP_DIR, { recursive: true });

const swiftSrc = path.join(ROOT, "desktop", "KitchenDashboardApp.swift");
const binOut = path.join(MACOS_DIR, "KitchenDashboard");
execFileSync("swiftc", ["-O", "-framework", "Cocoa", "-framework", "WebKit", swiftSrc, "-o", binOut], { stdio: "inherit" });

const filesToCopy = ["index.html", "package.json", "AGENTS.md", "README.md", "PRODUCTION_RULES.md", "src", "assets", "scripts", "test", ".agents"];
for (const entry of filesToCopy) {
  const src = path.join(ROOT, entry);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, path.join(BUNDLED_APP_DIR, entry), { recursive: true });
}

const icnsOut = path.join(RESOURCES_DIR, "AppIcon.icns");
try { generateIcon(icnsOut); } catch (_err) { }

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Kitchen Dashboard</string>
  <key>CFBundleDisplayName</key>
  <string>Kitchen Dashboard</string>
  <key>CFBundleIdentifier</key>
  <string>local.kitchen.dashboard</string>
  <key>CFBundleVersion</key>
  <string>21.0</string>
  <key>CFBundleShortVersionString</key>
  <string>21.0</string>
  <key>CFBundleExecutable</key>
  <string>KitchenDashboard</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
fs.writeFileSync(path.join(CONTENTS, "Info.plist"), plist, "utf8");

execFileSync("codesign", ["--force", "--deep", "--sign", "-", APP_DIR], { stdio: "inherit" });
console.log(`Built native macOS app: ${APP_DIR}`);

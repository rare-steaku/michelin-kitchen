import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildMobileApp } from "../scripts/build.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");

describe("Offline Build & App Store Package Integrity", () => {
  it("builds dist/ cleanly offline with zero external URLs or secrets", async () => {
    const res = buildMobileApp({ rootDir: APP_ROOT });
    assert.equal(res.ok, true);
    assert.ok(res.fileCount >= 8);

    const cap = JSON.parse(fs.readFileSync(path.join(APP_ROOT, "capacitor.config.json"), "utf8"));
    assert.equal(cap.webDir, "dist");
    assert.equal(cap.appId, "com.michelinkitchen.mobile");
    assert.equal(cap.plugins.CapacitorCookies.enabled, true);
    assert.equal(cap.plugins.CapacitorHttp.enabled, true);

    const expected = [
      "index.html",
      "styles.css",
      "app.mjs",
      "kitchen-state.mjs",
      "pairing.mjs",
      "offline-cache.mjs",
      "native-bridge.mjs",
      "icon.svg",
      "manifest.webmanifest",
      "build-info.json"
    ];
    for (const file of expected) {
      const full = path.join(APP_ROOT, "dist", file);
      assert.ok(fs.existsSync(full), `Missing built artifact dist/${file}`);
      const txt = fs.readFileSync(full, "utf8");
      assert.equal(/src=[\x22\x27]https?:[/][/]|href=[\x22\x27]https?:[/][/]/i.test(txt), false, `External asset URL in dist/${file}`);
      assert.equal(/\bsk-[a-zA-Z0-9_-]{20,}\b|\bghp_[a-zA-Z0-9]{20,}\b/.test(txt), false, `Secret pattern in dist/${file}`);
    }

    const builtCss = fs.readFileSync(path.join(APP_ROOT, "dist", "styles.css"), "utf8");
    assert.ok(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/.test(builtCss), "Missing [hidden] display:none !important rule in dist/styles.css");
    assert.ok(/input:not\(\[type="checkbox"\]\)\s*\{\s*min-height:\s*44px;\s*\}/.test(builtCss), "Missing 44px touch target height on inputs in dist/styles.css");

    const builtHtml = fs.readFileSync(path.join(APP_ROOT, "dist", "index.html"), "utf8");
    for (const id of ["app-t-title", "app-t-desc", "app-t-review", "btn-app-add-only", "btn-run-tests", "app-last-test", "bio-passcode-setup", "btn-bio-set-code"]) {
      assert.ok(builtHtml.includes(`id="${id}"`), `Missing #${id} in dist/index.html`);
    }

    const builtPairing = await import(pathToFileURL(path.join(APP_ROOT, "dist", "pairing.mjs")).href);
    assert.equal(builtPairing.isValidPairingToken("0123456789abcdef0123456789abcdef"), true);
    const builtState = await import(pathToFileURL(path.join(APP_ROOT, "dist", "kitchen-state.mjs")).href);
    assert.equal(typeof builtState.deriveAgentStates, "function");

    const manifest = JSON.parse(fs.readFileSync(path.join(APP_ROOT, "dist", "manifest.webmanifest"), "utf8"));
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.start_url, "./index.html");
  });
});

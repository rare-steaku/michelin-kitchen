import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBiometricGate, createDeepLinkBridge, createHapticsBridge, createNotificationBridge, createQrScanner, sanitizeShareText } from "../src/native-bridge.mjs";

function makeStore() {
  const m = new Map();
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); }
  };
}

describe("Native Guideline 4.2 Adapter Bridge", () => {
  it("enforces biometric Face ID/Touch ID lock gate, background auto-lock, and failure lockout", async () => {
    let clock = 10000;
    let shouldPass = false;
    const gate = createBiometricGate({
      storage: makeStore(),
      now: () => clock,
      lockAfterMs: 30000,
      maxFailures: 2,
      nativeBiometric: {
        async isAvailable() { return { isAvailable: true, biometryType: "faceId" }; },
        async verifyIdentity() {
          if (!shouldPass) throw new Error("Face ID mismatch");
          return true;
        }
      }
    });

    const avail = await gate.isAvailable();
    assert.equal(avail.available, true);
    assert.equal(avail.biometryType, "faceId");

    gate.setEnabled(true);
    assert.equal(gate.isLocked(), true);

    const fail1 = await gate.unlock();
    assert.equal(fail1.ok, false);
    assert.equal(gate.isLocked(), true);

    shouldPass = true;
    const pass1 = await gate.unlock();
    assert.equal(pass1.ok, true);
    assert.equal(gate.isLocked(), false);

    gate.onAppStateChange(false);
    clock += 35000;
    gate.onAppStateChange(true);
    assert.equal(gate.isLocked(), true);

    shouldPass = false;
    await gate.unlock();
    await gate.unlock();
    const lockedOut = await gate.unlock();
    assert.equal(lockedOut.lockout, true);
  });

  it("persists optional web fallback passcode across reloads and validates unlock/clear", async () => {
    const sharedStore = makeStore();
    const g1 = createBiometricGate({ storage: sharedStore });
    assert.equal(g1.hasWebFallbackPasscode(), false);
    g1.setWebFallbackPasscode("4321");
    g1.setEnabled(true);
    assert.equal(g1.hasWebFallbackPasscode(), true);

    const g2 = createBiometricGate({ storage: sharedStore });
    assert.equal(g2.isEnabled(), true);
    assert.equal(g2.isLocked(), true);
    assert.equal(g2.hasWebFallbackPasscode(), true);

    const wrong = await g2.unlock({ fallbackPasscode: "0000" });
    assert.equal(wrong.ok, false);
    assert.equal(g2.isLocked(), true);

    const right = await g2.unlock({ fallbackPasscode: "4321" });
    assert.equal(right.ok, true);
    assert.equal(g2.isLocked(), false);

    g2.clearWebFallbackPasscode();
    assert.equal(g2.hasWebFallbackPasscode(), false);
  });

  it("supports native MLKit QR scan, Web BarcodeDetector fallback, and clean manual fallback", async () => {
    const mlkit = createQrScanner({
      mlkitScanner: {
        async requestPermissions() { return { camera: "granted" }; },
        async scan() { return { barcodes: [{ rawValue: "http://192.168.1.9:51234/mobile?token=0123456789abcdef0123456789abcdef" }] }; }
      }
    });
    assert.equal(mlkit.getCapability(), "native-mlkit");
    const r1 = await mlkit.scan();
    assert.equal(r1.ok, true);
    assert.equal(r1.source, "native-mlkit");

    class FakeDetector {
      async detect() { return [{ rawValue: "https://demo.trycloudflare.com/mobile?token=0123456789abcdef0123456789abcdef" }]; }
    }
    const webScan = createQrScanner({ barcodeDetectorCtor: FakeDetector });
    assert.equal(webScan.getCapability(), "web-barcode-detector");
    const r2 = await webScan.scan({ mockFrame: true });
    assert.equal(r2.ok, true);
    assert.equal(r2.source, "web-barcode-detector");

    const manual = createQrScanner({});
    assert.equal(manual.getCapability(), "manual-only");
    const r3 = await manual.scan();
    assert.equal(r3.ok, false);
    assert.equal(r3.fallback, "manual");
  });

  it("schedules deduplicated native local notifications for approval gates, shipped, and test failures", async () => {
    let clock = 100000;
    const scheduled = [];
    const bridge = createNotificationBridge({
      now: () => clock,
      localNotifications: {
        async requestPermissions() { return { display: "granted" }; },
        async schedule(payload) { scheduled.push(payload); }
      }
    });

    const perm = await bridge.requestPermission();
    assert.equal(perm.granted, true);

    const a1 = await bridge.notifyKitchenEvent({ kind: "HUMAN_REVIEW", ticketId: "TKT-012", detail: "Ready for approval" });
    assert.equal(a1.deduplicated, false);
    assert.equal(a1.alert.deliveredVia, "capacitor-local");
    assert.ok(a1.alert.title.includes("Human Review Ready: TKT-012"));

    const a2 = await bridge.notifyKitchenEvent({ kind: "HUMAN_REVIEW", ticketId: "TKT-012", detail: "Ready for approval" });
    assert.equal(a2.deduplicated, true);
    assert.equal(scheduled.length, 1);

    await bridge.notifyKitchenEvent({ kind: "TEST_FAILED", ticketId: "TKT-013", detail: "2 assertions failed" });
    await bridge.notifyKitchenEvent({ kind: "SHIPPED", ticketId: "TKT-014", detail: "Shipped cleanly" });
    assert.equal(bridge.getHistory().length, 3);
  });

  it("triggers haptics, parses kitchen:// deep links, and redacts tokens before sharing", async () => {
    const calls = [];
    const haptics = createHapticsBridge({
      haptics: {
        async notification(arg) { calls.push(["notification", arg.type]); },
        async impact(arg) { calls.push(["impact", arg.style]); }
      }
    });
    assert.equal((await haptics.trigger("approve")).channel, "capacitor-haptics");
    assert.equal((await haptics.trigger("reject")).channel, "capacitor-haptics");
    assert.deepEqual(calls, [["notification", "SUCCESS"], ["notification", "WARNING"]]);

    const sharedPayloads = [];
    const dl = createDeepLinkBridge({
      capShare: { async share(p) { sharedPayloads.push(p); } }
    });
    assert.deepEqual(dl.parseDeepLink("kitchen://ticket/TKT-009"), { ok: true, action: "ticket", ticketId: "TKT-009" });
    assert.equal(dl.parseDeepLink("kitchen://pair?host=192.168.1.5&port=4173&token=0123456789abcdef0123456789abcdef").action, "pair");
    assert.equal(dl.parseDeepLink("https://evil.example/pair").ok, false);

    const cleaned = sanitizeShareText("Open http://192.168.1.5:4173/mobile?token=0123456789abcdef0123456789abcdef now");
    assert.equal(cleaned.includes("0123456789abcdef"), false);
    assert.ok(cleaned.includes("token=[REDACTED]"));

    const shareRes = await dl.shareSummary({
      title: "TKT-009",
      text: "Check https://demo.trycloudflare.com/mobile?token=0123456789abcdef0123456789abcdef"
    });
    assert.equal(shareRes.ok, true);
    assert.equal(sharedPayloads[0].text.includes("0123456789abcdef"), false);
  });
});

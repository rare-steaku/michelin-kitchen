const BIOMETRIC_PREF_KEY = "kitchen_mobile_biometric_v1";
const BIOMETRIC_CODE_KEY = "kitchen_mobile_web_passcode_v1";

function getCapacitorPlugins() {
  return (typeof globalThis !== "undefined" && globalThis.Capacitor && globalThis.Capacitor.Plugins) || {};
}

function createFallbackStorage() {
  const mem = new Map();
  return {
    getItem(k) { return mem.has(k) ? mem.get(k) : null; },
    setItem(k, v) { mem.set(k, String(v)); },
    removeItem(k) { mem.delete(k); }
  };
}

export function createBiometricGate({ nativeBiometric = null, storage = null, now = () => Date.now(), lockAfterMs = 60000, maxFailures = 5 } = {}) {
  const plugins = getCapacitorPlugins();
  const bio = nativeBiometric || plugins.NativeBiometric || null;
  const store = storage || (typeof globalThis !== "undefined" && globalThis.localStorage) || createFallbackStorage();

  let enabled = store.getItem(BIOMETRIC_PREF_KEY) === "1";
  let locked = enabled;
  let backgroundedAt = 0;
  let failureCount = 0;
  let webFallbackCode = String(store.getItem(BIOMETRIC_CODE_KEY) || "").trim();

  return {
    async isAvailable() {
      if (bio && typeof bio.isAvailable === "function") {
        try {
          const res = await bio.isAvailable();
          return {
            available: Boolean(res && res.isAvailable),
            biometryType: (res && res.biometryType) || "biometric",
            mode: "native-biometric"
          };
        } catch (_err) {
          return { available: false, biometryType: "none", mode: "web-fallback" };
        }
      }
      return { available: false, biometryType: "passcode", mode: "web-fallback" };
    },

    setWebFallbackPasscode(code) {
      webFallbackCode = String(code || "").trim();
      if (webFallbackCode) store.setItem(BIOMETRIC_CODE_KEY, webFallbackCode);
      else store.removeItem(BIOMETRIC_CODE_KEY);
      failureCount = 0;
      return Boolean(webFallbackCode);
    },

    clearWebFallbackPasscode() {
      webFallbackCode = "";
      store.removeItem(BIOMETRIC_CODE_KEY);
      failureCount = 0;
    },

    hasWebFallbackPasscode() {
      return Boolean(webFallbackCode);
    },

    setEnabled(nextEnabled) {
      enabled = Boolean(nextEnabled);
      store.setItem(BIOMETRIC_PREF_KEY, enabled ? "1" : "0");
      locked = enabled;
      failureCount = 0;
      return { enabled, locked };
    },

    isEnabled() {
      return enabled;
    },

    isLocked() {
      return enabled && locked;
    },

    lock() {
      if (enabled) locked = true;
      return locked;
    },

    onAppStateChange(isActive) {
      if (!enabled) return { locked: false };
      if (!isActive) {
        backgroundedAt = now();
        return { locked };
      }
      if (backgroundedAt > 0 && (now() - backgroundedAt) >= lockAfterMs) {
        locked = true;
      }
      backgroundedAt = 0;
      return { locked };
    },

    async unlock({ reason = "Unlock Kitchen Companion", fallbackPasscode = "" } = {}) {
      if (!enabled || !locked) return { ok: true, locked: false, mode: "unlocked" };
      if (failureCount >= maxFailures) {
        return { ok: false, locked: true, lockout: true, error: "Too many failed unlock attempts. Re-pair or reset lock." };
      }
      if (bio && typeof bio.verifyIdentity === "function") {
        try {
          await bio.verifyIdentity({ reason, title: "Kitchen Companion", subtitle: "Authenticate to access active agents" });
          locked = false;
          failureCount = 0;
          return { ok: true, locked: false, mode: "native-biometric" };
        } catch (err) {
          failureCount += 1;
          return { ok: false, locked: true, failures: failureCount, error: (err && err.message) || "Biometric verification cancelled." };
        }
      }
      if (!webFallbackCode || String(fallbackPasscode || "").trim() === webFallbackCode) {
        locked = false;
        failureCount = 0;
        return { ok: true, locked: false, mode: "web-fallback" };
      }
      failureCount += 1;
      return { ok: false, locked: true, failures: failureCount, error: "Incorrect passcode." };
    }
  };
}

export function createQrScanner({ mlkitScanner = null, barcodeDetectorCtor = null } = {}) {
  const plugins = getCapacitorPlugins();
  const nativeScanner = mlkitScanner || plugins.BarcodeScanner || null;
  const webDetectorCtor = barcodeDetectorCtor || (typeof globalThis !== "undefined" ? globalThis.BarcodeDetector : null);

  return {
    getCapability() {
      if (nativeScanner && typeof nativeScanner.scan === "function") return "native-mlkit";
      if (typeof webDetectorCtor === "function") return "web-barcode-detector";
      return "manual-only";
    },

    async scan(imageSource = null) {
      if (nativeScanner && typeof nativeScanner.scan === "function") {
        try {
          if (typeof nativeScanner.requestPermissions === "function") {
            const perm = await nativeScanner.requestPermissions();
            if (perm && perm.camera && perm.camera !== "granted" && perm.camera !== "limited") {
              return { ok: false, fallback: "manual", error: "Camera permission denied. Paste your pairing URL manually." };
            }
          }
          const res = await nativeScanner.scan({ formats: ["QR_CODE"] });
          const first = res && Array.isArray(res.barcodes) ? res.barcodes[0] : null;
          const rawValue = first && (first.rawValue || first.displayValue);
          if (!rawValue) return { ok: false, fallback: "manual", error: "No QR code detected." };
          return { ok: true, rawValue: String(rawValue), source: "native-mlkit" };
        } catch (err) {
          return { ok: false, fallback: "manual", error: (err && err.message) || "QR camera scan failed." };
        }
      }

      if (typeof webDetectorCtor === "function" && imageSource) {
        try {
          const detector = new webDetectorCtor({ formats: ["qr_code"] });
          const codes = await detector.detect(imageSource);
          const first = Array.isArray(codes) ? codes[0] : null;
          if (!first || !first.rawValue) return { ok: false, fallback: "manual", error: "No QR code found in camera frame." };
          return { ok: true, rawValue: String(first.rawValue), source: "web-barcode-detector" };
        } catch (err) {
          return { ok: false, fallback: "manual", error: (err && err.message) || "Web BarcodeDetector failed." };
        }
      }

      return { ok: false, fallback: "manual", error: "Camera QR scanning unavailable on this runtime. Paste pairing link manually." };
    }
  };
}

export function createNotificationBridge({ localNotifications = null, pushNotifications = null, webNotification = null, now = () => Date.now() } = {}) {
  const plugins = getCapacitorPlugins();
  const localApi = localNotifications || plugins.LocalNotifications || null;
  const pushApi = pushNotifications || plugins.PushNotifications || null;
  const webApi = webNotification || (typeof globalThis !== "undefined" ? globalThis.Notification : null);
  const dedupeMap = new Map();
  const history = [];
  let seq = 1;

  function formatEventAlert(event) {
    const kind = String((event && event.kind) || "INFO").toUpperCase();
    const ticketId = String((event && event.ticketId) || "").trim();
    const titleSuffix = ticketId ? `: ${ticketId}` : "";
    const detail = String((event && event.detail) || (event && event.title) || "").slice(0, 180);
    if (kind === "HUMAN_REVIEW") {
      return { kind, ticketId, title: `Human Review Ready${titleSuffix}`, body: detail || "Tap to review and approve or request changes." };
    }
    if (kind === "APPROVAL_NEEDED") {
      return { kind, ticketId, title: `Agent Approval Needed${titleSuffix}`, body: detail || "An active agent is waiting on your confirmation." };
    }
    if (kind === "SHIPPED") {
      return { kind, ticketId, title: `Ticket Shipped${titleSuffix}`, body: detail || "Verification passed and ticket moved to Seating." };
    }
    if (kind === "TEST_FAILED") {
      return { kind, ticketId, title: `Tests Failed${titleSuffix}`, body: detail || "Open ticket details to inspect verification logs." };
    }
    return { kind, ticketId, title: `Kitchen Update${titleSuffix}`, body: detail || "Kitchen state changed." };
  }

  return {
    async requestPermission() {
      if (localApi && typeof localApi.requestPermissions === "function") {
        const res = await localApi.requestPermissions();
        return { granted: Boolean(res && res.display === "granted"), channel: "capacitor-local" };
      }
      if (webApi && typeof webApi.requestPermission === "function") {
        const perm = await webApi.requestPermission();
        return { granted: perm === "granted", channel: "web-notification" };
      }
      return { granted: false, channel: "in-app" };
    },

    async registerPush() {
      if (!pushApi || typeof pushApi.register !== "function") {
        return { ok: false, channel: "local-only", reason: "PushNotifications plugin not installed in web preview." };
      }
      if (typeof pushApi.requestPermissions === "function") {
        const perm = await pushApi.requestPermissions();
        if (!perm || perm.receive !== "granted") {
          return { ok: false, channel: "push", reason: "Push notification permission denied." };
        }
      }
      await pushApi.register();
      return { ok: true, channel: "capacitor-push" };
    },

    async notifyKitchenEvent(event) {
      const formatted = formatEventAlert(event);
      const ts = now();
      const dedupeKey = `${formatted.kind}:${formatted.ticketId}:${formatted.body}`;
      const prevTs = dedupeMap.get(dedupeKey) || 0;
      if (prevTs && (ts - prevTs) < 30000) {
        return { ok: true, deduplicated: true, alert: formatted };
      }
      dedupeMap.set(dedupeKey, ts);
      const id = seq++;
      const record = { id, ts, ...formatted, deliveredVia: "in-app" };

      if (localApi && typeof localApi.schedule === "function") {
        await localApi.schedule({
          notifications: [{
            id,
            title: formatted.title,
            body: formatted.body,
            extra: { ticketId: formatted.ticketId, kind: formatted.kind }
          }]
        });
        record.deliveredVia = "capacitor-local";
      } else if (webApi && webApi.permission === "granted" && typeof webApi === "function") {
        new webApi(formatted.title, { body: formatted.body });
        record.deliveredVia = "web-notification";
      }

      history.unshift(record);
      if (history.length > 40) history.length = 40;
      return { ok: true, deduplicated: false, alert: record };
    },

    getHistory() {
      return history.slice();
    },

    clearHistory() {
      history.length = 0;
      dedupeMap.clear();
    }
  };
}

export function createHapticsBridge({ haptics = null, navigatorObj = null } = {}) {
  const plugins = getCapacitorPlugins();
  const capHaptics = haptics || plugins.Haptics || null;
  const nav = navigatorObj || (typeof globalThis !== "undefined" ? globalThis.navigator : null);

  return {
    async trigger(kind) {
      if (capHaptics) {
        if ((kind === "approve" || kind === "pair") && typeof capHaptics.notification === "function") {
          await capHaptics.notification({ type: "SUCCESS" });
          return { ok: true, channel: "capacitor-haptics", kind };
        }
        if ((kind === "reject" || kind === "error") && typeof capHaptics.notification === "function") {
          await capHaptics.notification({ type: kind === "error" ? "ERROR" : "WARNING" });
          return { ok: true, channel: "capacitor-haptics", kind };
        }
        if (typeof capHaptics.impact === "function") {
          await capHaptics.impact({ style: kind === "heavy" ? "HEAVY" : "LIGHT" });
          return { ok: true, channel: "capacitor-haptics", kind };
        }
      }
      if (nav && typeof nav.vibrate === "function") {
        const pattern = kind === "reject" ? [20, 30, 20] : (kind === "error" ? [40, 25, 40] : 16);
        nav.vibrate(pattern);
        return { ok: true, channel: "web-vibrate", kind };
      }
      return { ok: false, channel: "none", kind };
    }
  };
}

export function sanitizeShareText(text) {
  return String(text || "")
    .replace(/([?&]token=)[a-f0-9]+/gi, "$1[REDACTED]")
    .replace(/(kd_mobile_token=)[^;\s]+/gi, "$1[REDACTED]");
}

export function createDeepLinkBridge({ capApp = null, capShare = null, navigatorObj = null } = {}) {
  const plugins = getCapacitorPlugins();
  const appPlugin = capApp || plugins.App || null;
  const sharePlugin = capShare || plugins.Share || null;
  const nav = navigatorObj || (typeof globalThis !== "undefined" ? globalThis.navigator : null);

  return {
    parseDeepLink(rawUrl) {
      const s = String(rawUrl || "").trim();
      if (!s) return { ok: false, error: "Empty deep link." };
      try {
        const u = new URL(s);
        if (u.protocol !== "kitchen:") return { ok: false, error: "Unsupported deep-link protocol." };
        const action = u.hostname.toLowerCase();
        if (action === "pair") {
          return { ok: true, action: "pair", rawUrl: s };
        }
        if (action === "ticket") {
          const ticketId = u.pathname.replace(/^[/]+/, "").split("/")[0] || u.searchParams.get("id") || "";
          if (!/^[A-Za-z0-9_-]{2,40}$/.test(ticketId)) {
            return { ok: false, error: "Invalid ticket ID in deep link." };
          }
          return { ok: true, action: "ticket", ticketId };
        }
        return { ok: false, error: `Unknown deep-link action: ${action}` };
      } catch (_err) {
        return { ok: false, error: "Malformed deep link URL." };
      }
    },

    listen(onLink) {
      if (appPlugin && typeof appPlugin.addListener === "function") {
        return appPlugin.addListener("appUrlOpen", (ev) => {
          if (ev && ev.url) onLink(ev.url);
        });
      }
      return null;
    },

    async shareSummary({ title, text, url = "" }) {
      const safeTitle = sanitizeShareText(title || "Kitchen Companion Update").slice(0, 120);
      const safeText = sanitizeShareText(text || "").slice(0, 2000);
      const safeUrl = url ? sanitizeShareText(url) : "";
      if (sharePlugin && typeof sharePlugin.share === "function") {
        await sharePlugin.share({ title: safeTitle, text: safeText, url: safeUrl || undefined });
        return { ok: true, channel: "capacitor-share", text: safeText };
      }
      if (nav && typeof nav.share === "function") {
        await nav.share({ title: safeTitle, text: safeText, url: safeUrl || undefined });
        return { ok: true, channel: "web-share", text: safeText };
      }
      return { ok: false, channel: "unavailable", text: safeText };
    }
  };
}

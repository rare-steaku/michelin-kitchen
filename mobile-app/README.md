# Kitchen Companion Mobile App (`mobile-app/`)

App-Store-ready Capacitor wrapper and offline-first mobile companion for **Kitchen Dashboard**. Designed to pair cleanly over Same Wi-Fi, Tailscale private mesh, or encrypted Cloudflare Remote HTTPS tunnels — with native iOS/Android capabilities built specifically to satisfy **Apple App Store Review Guideline 4.2 (Minimum Functionality)**.

---

## Architecture

- **`src/pairing.mjs`** — Parses and strictly validates pairing payloads (`http(s)://<host>:<port>/mobile?token=<32+hex>`, `kitchen://pair?...`, or JSON QR payloads). Enforces 128-bit hex token validation, rejects embedded URL credentials, blocks plaintext HTTP on public hosts, classifies transport (`wifi`, `tailscale`, `remote-https`), and stores masked multi-kitchen profiles via `@capacitor/preferences` (with `localStorage` fallback).
- **`src/offline-cache.mjs`** — Offline read cache (`localStorage` + optional `IndexedDB` mirror) with 24h TTL expiry for recent tickets, comments, agent statuses, and verification test logs. Strips sensitive tokens before caching, surfaces a clear offline timestamp banner, disables live destructive mutations (`approve`, `reject`, `execute`, `stop`, `run-tests`) while offline, and queues drafted ticket comments in an outbox for one-tap sync upon reconnect.
- **`src/native-bridge.mjs`** — Modular native bridge with automatic Capacitor plugin detection and clean web fallbacks:
  - **Biometric App Lock (`capacitor-native-biometric`)**: Face ID / Touch ID lock screen on launch and after backgrounding, with failed-attempt lockout and web passcode fallback.
  - **Native QR Camera Scanner (`@capacitor-mlkit/barcode-scanning`)**: Scans the 100% offline SVG QR code shown in Kitchen Dashboard -> `Tools -> Mobile`, with Web `BarcodeDetector` and manual URL paste fallbacks.
  - **Native Push & Local Alerts (`@capacitor/local-notifications`, `@capacitor/push-notifications`)**: Deduplicated alerts when a ticket enters `HUMAN_REVIEW` or `APPROVAL_NEEDED`, ships to Seating (`SHIPPED`), or fails verification (`TEST_FAILED`).
  - **Haptics (`@capacitor/haptics`)**: Tactile confirmation on QR pairing, approve, reject, and error events.
  - **Deep Links & Token-Safe Share (`@capacitor/app`, `@capacitor/share`)**: Handles `kitchen://pair` and `kitchen://ticket/<id>` links and automatically redacts `token=` query params before invoking the OS Share sheet.
- **`src/kitchen-state.mjs`** — Pure state derivation and test-target selection (`deriveAgentStates` syncs the 4 Live Agents cards from active pipeline tickets/review states; `selectRunnableTestTarget` picks `all-tests` when `test/` exists or falls back cleanly to `verify`/`test` npm scripts via `/api/project/runnables`).
- **`src/app.mjs`** — Full companion UI parity: QR/URL pairing, Live Agents sync, Create Ticket (`Prep with Skill`, `Add Only`, `Add + Run`), `Run Tests` with cached verification output, expandable ticket details with live comments and offline comment outbox queueing/flushing, inline `Approve`/`Changes`, and optional web fallback passcode setup.
- **`scripts/build.mjs`** — Zero-dependency Node build that outputs the self-contained web bundle to `dist/` (matching `capacitor.config.json` `webDir: "dist"`), generates `dist/manifest.webmanifest` and `dist/build-info.json`, and fails the build if any external CDN URL or secret pattern appears.

---

## Local Offline Build & Verification

Zero network downloads are required to build or run the unit test suite:

```bash
cd mobile-app
npm run build
npm test
npm run verify
```

`npm test` runs `node --test test/*.test.mjs` covering:
1. QR / manual pairing URL validation, Tailscale CGNAT detection, security rejections, and profile persistence (`test/pairing.test.mjs`)
2. Offline read cache persistence, TTL expiry, token stripping, and offline comment outbox flush (`test/offline-cache.test.mjs`)
3. Biometric lock gate (native Face ID/Touch ID + persisted web fallback passcode), MLKit/BarcodeDetector QR scanner, deduplicated notifications, haptics, deep-link parsing, and share redaction (`test/native-bridge.test.mjs`)
4. Live agent state derivation and `/api/project/runnables` test-target fallback selection (`test/kitchen-state.test.mjs`)
5. Deterministic `dist/` build output, CSS `[hidden]` & 44px touch-target checks, `capacitor.config.json` validation, and zero external URLs/secrets (`test/build.test.mjs`)

---

## Apple App Store Guideline 4.2 (Minimum Functionality) Compliance

Apple rejects thin WebViews that merely wrap a website. **Kitchen Companion** delivers native device capabilities that cannot be replicated by a plain webpage:

| Capability | Native Implementation | User Value |
| --- | --- | --- |
| **Native QR Camera Pairing** | `@capacitor-mlkit/barcode-scanning` | Instant point-and-pair against the desktop Kitchen Dashboard offline SVG QR code without typing 128-bit tokens. |
| **Offline Read Cache & Outbox** | `src/offline-cache.mjs` (`localStorage` + `IndexedDB`) | Inspect recent tickets, comments, agent states, and test logs on flights/subways with a clear cached timestamp and offline comment queue. |
| **Biometric Face ID / Touch ID Lock** | `capacitor-native-biometric` | Protects active coding agents and approval controls behind hardware biometrics with automatic background re-lock. |
| **Native Approval & Failure Alerts** | `@capacitor/local-notifications` + `@capacitor/push-notifications` | Immediate OS-level alerts for `HUMAN_REVIEW`, `APPROVAL_NEEDED`, `SHIPPED`, and `TEST_FAILED` events. |
| **Haptics & Token-Safe Native Share** | `@capacitor/haptics` + `@capacitor/share` + `@capacitor/app` | Tactile feedback on approve/reject actions, `kitchen://` deep links, and safe ticket summary sharing with automatic token redaction. |

---

## iOS / Xcode / TestFlight / App Store Connect Guide

### Prerequisites
- macOS with **Xcode 15+** and CocoaPods (`sudo gem install cocoapods` or `brew install cocoapods`)
- Active **Apple Developer Program** membership ($99/year) at `developer.apple.com`

### 1. Install Capacitor Dependencies & Create iOS Project
```bash
cd mobile-app
npm install
npm run build
npx cap add ios
npm run sync:ios
npx cap open ios
```

### 2. Configure `ios/App/App/Info.plist` Permissions
Add clear purpose strings required by App Store Review:
- `NSCameraUsageDescription`: `"Scan the pairing QR code displayed by your desktop Kitchen Dashboard."`
- `NSFaceIDUsageDescription`: `"Protect access to your paired Kitchen Dashboard agents and approval controls with Face ID."`
- `NSLocalNetworkUsageDescription`: `"Connect to your local Kitchen Dashboard server on your Wi-Fi network."`
- `NSAppTransportSecurity` -> `NSAllowsLocalNetworking`: `true` (allows encrypted HTTPS for remote tunnels while permitting private RFC1918 / `.local` Wi-Fi pairing without disabling global ATS!)
- Register custom URL scheme `kitchen` under `CFBundleURLTypes` for `kitchen://pair` and `kitchen://ticket/<id>` deep links.

### 3. Code Signing, TestFlight Beta & App Store Submission Checklist
1. In Xcode (`App` target -> **Signing & Capabilities**):
   - Select your Apple Developer **Team** and set Bundle Identifier to `com.michelinkitchen.mobile` (or your organization's reverse-DNS bundle ID).
   - Enable **Push Notifications** and **Background Modes (Remote notifications)** capabilities if shipping APNs push.
2. Verify on a physical iPhone (Same Wi-Fi QR scan, Airplane Mode offline cache check, Face ID lock/unlock, Approve/Changes haptics).
3. Archive (`Product -> Archive`) -> **Distribute App -> App Store Connect -> Upload**.
4. In **App Store Connect**:
   - Distribute to internal/external testers via **TestFlight** first.
   - Provide **App Review Demo Notes**: explain how Kitchen Dashboard generates a local pairing link/QR code (and provide a temporary demo Remote HTTPS pairing link or demo review credentials so Apple reviewers can verify pairing, offline cache, approvals, and biometric lock end-to-end).
   - Complete **App Privacy** nutrition labels (zero third-party tracking; pairing tokens stored strictly on-device in Keychain/Preferences).
   - Upload 6.7" and 6.1" iPhone screenshots showing QR Pairing, Live Tickets/Approvals, Offline Cache Banner, and Biometric Lock.
   - Submit for App Review.

---

## Android / Google Play Build Guide

### Prerequisites
- **Android Studio** (with Android SDK 34+ and JDK 17)
- **Google Play Console** developer account ($25 one-time registration)

### Build, Sign & Internal Testing Steps
```bash
cd mobile-app
npm install
npm run build
npx cap add android
npm run sync:android
npx cap open android
```

1. In `android/app/src/main/AndroidManifest.xml`, verify permissions:
   - `android.permission.CAMERA` (QR code pairing)
   - `android.permission.USE_BIOMETRIC` (fingerprint / face unlock)
   - `android.permission.POST_NOTIFICATIONS` (Android 13+ approval alerts)
   - Configure `network_security_config.xml` to allow cleartext ONLY for local RFC1918/Tailscale addresses while keeping public traffic HTTPS-only.
2. Generate an upload keystore (`keytool -genkey -v -keystore upload-keystore.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload`) and store it securely outside the git repository.
3. Build a signed Android App Bundle (`.aab`) via Android Studio (**Build -> Generate Signed Bundle / APK -> Android App Bundle**) or `./gradlew bundleRelease`.
4. Upload the `.aab` to **Google Play Console -> Testing -> Internal testing**, complete the Data Safety form, and promote to Production once verified.

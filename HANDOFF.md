# HANDOFF — Kitchen Dashboard & Mobile App (`overnight/dashboard-and-mobile`)

**Branch:** `overnight/dashboard-and-mobile` (PR #1 open -> `main`: `https://github.com/rare-steaku/michelin-kitchen/pull/1`)
**Baseline:** `9ee956e` (`main`) | **Latest Feature Commit:** `f8221dd`

## What Is Completed
- **Wave 1 (`fe8aced`, `OVN-001`–`OVN-005`):** UX & single-row `1440x900` layout polish, unified `Escape` + focus restoration across all 11 overlays, `Cmd/Ctrl+K` quick command palette & input-guarded keyboard shortcuts, 16-bit extended-ratio room framing (`16:10`, `21:9`, `4:3`, `1:1`) + clamped labels + exact hover hit-testing (`imageSmoothingEnabled === false`), App-Store-ready Capacitor `mobile-app/` shell (QR pairing, offline cache, Guideline 4.2 native biometric/push/haptics/deep-link hooks, `mobile-app/README.md`), zero-dep ISO/IEC 18004 offline SVG QR generator in `Tools -> Mobile`, and hardened `/mobile` PWA (`/sw.js`, `?token=` stripping, SSE exponential backoff, expandable comments/test logs, swipe-right approve).
- **Wave 2 (`2fab1df`, `OVN-006`–`OVN-009`):** Single-row topbar down to `1280x800` (even with `REVIEW` alert visible), single-line `.terminal-head`, immediate `#agent-strip` sync in `syncHud()`, inline `Approve`/`Changes` buttons in `Tickets`, removal of pre-existing personal macOS paths (`0` hits repo-wide), theme-matched Builder wall header & service door sprites across all 12 themes, non-overlapping Reviewer bubbles, live `HUMAN_REVIEW` checklist & amber lamp pulse, centered Seating guests with candles, `[hidden]` CSS fix in `mobile-app/`, strictly-allowlisted Capacitor CORS (`OPTIONS 204`, no `429` burn), and Mobile PWA `Run Tests` `/api/project/runnables` fallback.
- **Wave 3 (`d336211`, `OVN-010`–`OVN-012`):** WCAG AA button contrast (`>=5.0:1` red/plum, `0/293` visible buttons `<4.5:1`), unbroken long-title wrapping, `1024x768` `.terminal-head` clearance, synced `#seating-aspect-select` for pop-out `/?view=seating`, 6 distinct Seating guest pairs & varied theme-aware plated courses + hover rim + `pixel-alchemy-workshop` prop cleanup, and full `mobile-app/` feature parity (Create Ticket, expandable comments + offline outbox queue/flush, Run Tests fallback, Live Agents sync, optional web fallback passcode, hidden `#offline-banner` on `#screen-pair`).
- **Fresh 0-Project Mode (`f8221dd`):** Added `npm run start:fresh` (`desktop/launch-desktop.mjs --fresh`, `KITCHEN_START_EMPTY=1`, `?fresh=1`) starting with `0` previous kitchens/projects/tickets/shipped, `DELETE /api/projects/:id` (`Remove` button on Kitchens cards), and E2E check `[40]`.
- **Verification:** `npm run verify` PASS (`421` files, `12`-phase / `5,000`-step statechart, `6`-ratio runtime), `npm run test:e2e` PASS (`40/40`), `mobile-app` build & unit tests PASS (`17/17`), pre-push secret scan PASS (`0` findings). Clean downloadable zip packaged as `kitchen-dashboard-overnight.zip`.

## Modified / Created Files (`main..HEAD`)
- **Modified:** `index.html`, `package.json`, `desktop/launch-desktop.mjs`, `src/main/server.mjs`, `src/main/store.mjs`, `src/main/mobile-server.mjs`, `src/main/evaluator-bridge.mjs`, `scripts/verify-runtime.mjs`, `scripts/test-production-e2e.mjs`, `README.md`, `TASKS.md`, `tasks.json`, `DECISIONS.md`, `HANDOFF.md`
- **Created (`mobile-app/`):** `mobile-app/package.json`, `mobile-app/capacitor.config.json`, `mobile-app/README.md`, `mobile-app/scripts/build.mjs`, `mobile-app/src/{index.html,styles.css,app.mjs,pairing.mjs,offline-cache.mjs,native-bridge.mjs,kitchen-state.mjs,icon.svg}`, `mobile-app/dist/*` (9 built files + `build-info.json`), `mobile-app/test/{pairing,offline-cache,native-bridge,kitchen-state,build}.test.mjs`

## Open Bugs or Unfinished Threads
- **Minor polish:** In `KITCHEN_START_EMPTY=1` mode, `document.title` briefly renders `"Kitchen Dashboard Kitchen"` because `formatKitchenDisplayName` appends `" Kitchen"` when `kitchenName` is empty; also `/favicon.ico` returns `404` in browsers (add an inline/local SVG favicon route if desired).
- **`pstack` / `grapify` skill:** Neither `pstack` nor `grapify` (`graphify`) is currently installed in `.agents/skills/` or available in the workspace skill registry — import/install the skill first if needed on resume.
- **PR #1:** Open on GitHub (`rare-steaku/michelin-kitchen#1`) awaiting your review/merge; this WIP handoff commit is local on `overnight/dashboard-and-mobile` until pushed.

## Exact Next Step to Resume
1. Check branch and verify clean baseline:
   ```bash
   git checkout overnight/dashboard-and-mobile && npm run verify && npm run test:e2e
   ```
2. If you want to use the `pstack` / `grapify` skill, import it into `.agents/skills/` (via `Tools -> Skills -> Import` or `git clone`), then inspect `src/features/kitchen-pipeline/feature-map.json` before starting the next change.
3. To test a clean 0-project dashboard locally right away, run `npm run start:fresh` (or push this checkpoint via `git push origin overnight/dashboard-and-mobile` and review/merge PR #1).

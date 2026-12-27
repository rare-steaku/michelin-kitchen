# TASKS — Kitchen Dashboard & Mobile App (Overnight Cloud VM `/swarm`)

> Unattended overnight continuous improvement queue for **Antigravity Remote Agents (Cloud VM)** on feature branch `overnight/dashboard-and-mobile`.
> Work in parallel tracks (`ux-walkthrough`, `pixel-art`, `mobile-app`, `verifier`), never push to `main`, never re-introduce XP/gamification, and never skip the Hard Verification Loop.

## Hard Verification Loop (Mandatory Before Every Commit)
- **[STRICT]** `npm run verify` (`lint:boundaries` + `test:statechart` + `test:runtime`)
- **[STRICT]** `npm run test:e2e` (all production E2E checks)
- **[STRICT]** Headless browser walkthrough on an isolated temp `KITCHEN_DATA_DIR` (`0` console errors, `0` CSP violations, `0` failed network requests)
- **[STRICT]** Pre-push secret scan (`0` critical/high findings)

## Parallel `/swarm` Tracks

### Track A — `ux-walkthrough` (Continuous Dashboard UX & Ergonomics)
- [x] **OVN-001**: Walk through every tab, modal, onboarding step, and all 6 display ratios (`16:9`, `16:10`, `21:9`, `4:3`, `1:1`, `9:16`); fix any layout glitches, confusing copy, contrast issues, or shifting controls.
- [x] **OVN-002**: Add a `Cmd/Ctrl+K` quick command palette & keyboard shortcuts for instant view/theme/aspect/action switching.

### Track B — `pixel-art` (16-Bit Kitchen Visual Craft)
- [x] **OVN-003**: Upgrade extended-ratio pixel room framing (`16:10`, `21:9`, `4:3`, `1:1`), theme-specific wall/floor details, smoother working/shipped micro-animations, and crisp label placement across all 6 ratios.

### Track C — `mobile-app` (Remote Mobile Companion + App Store Track)
- [x] **OVN-004**: Scaffold `mobile-app/` (Capacitor App-Store-ready shell with QR pairing flow, offline ticket cache, biometric/push native hooks for Apple Guideline 4.2, and `mobile-app/README.md`) + add an offline local SVG QR generator in `Tools -> Mobile`.
- [x] **OVN-005**: Harden `src/main/mobile-server.mjs` PWA UX (auto-reconnect SSE on cellular switches, full ticket comments/test log viewer, mobile viewport polish, strict token/rate-limit security).

### Track D — `verifier` (Continuous Gate & Discovery Loop)
- [x] **OVN-006**: After `OVN-001`–`OVN-005` are green and committed, run a fresh human-perspective browser walkthrough, discover the next 3 highest-impact improvements, append `OVN-007+` to `tasks.json` and `TASKS.md`, execute, verify, and repeat until approaching token/session limits.

### Cycle 2 — Discovered Polish Tasks (`OVN-007` – `OVN-009`)
- [x] **OVN-007** (`ux-walkthrough`): Fix live topbar/laptop `1280x800` wrapping (incl. when `REVIEW (1)` is visible) and `.terminal-head` wrapping, sync `#agent-strip` inside `syncHud()`, add inline Approve/Changes actions on `HUMAN_REVIEW` tickets in Tickets view, and remove pre-existing hardcoded personal macOS path in `src/main/evaluator-bridge.mjs` and `README.md`.
- [x] **OVN-008** (`pixel-art`): Replace theme-clashing grey hood and brown door with theme-authentic sprites across all 12 themes, offset Reviewer thought bubbles clear of the center pass table, animate wall checklist steps 1–3 green + step 4 amber pulse & amber pass lamp during `HUMAN_REVIEW`, and seat Seating Area guests cleanly on left/right side chairs with candlelight flicker.
- [x] **OVN-009** (`mobile-app`): Fix `mobile-app/src/styles.css` `[hidden]` specificity leak & rebuild `dist/`, add strictly-allowlisted Capacitor/local WebView CORS + `OPTIONS 204` preflight (no `429` burn) in `src/main/mobile-server.mjs`, fix Mobile PWA `Run Tests` fallback via `/api/project/runnables` (no HTTP 400), and ensure `>=44px` touch targets.

### Cycle 3 — Discovered Polish Tasks (`OVN-010` – `OVN-012`)
- [x] **OVN-010** (`ux-walkthrough`): Fix WCAG AA contrast (`>=5.0:1`) on `.px-btn.red` / `.px-btn.plum`, fix unbroken long-title overflow clipping in `#review-summary`/`.ticket-mini`/`.ticket-card`, eliminate `1024x768` `.terminal-head` collision, and add synced `#seating-aspect-select` inside `#view-seating` for pop-out Dining Room monitors.
- [x] **OVN-011** (`pixel-art`): Create 6 distinct Seating guest pairs & varied theme-aware plated courses across T1–T6 (landscape + `9:16`), add dish steam wisps + subtle toast glints + crisp golden hover rim highlight on `hoveredTable`, and polish `pixel-alchemy-workshop` props to eliminate stacked duplicates behind Orchestrator.
- [x] **OVN-012** (`mobile-app`): Achieve full App-Store `mobile-app/` feature parity — Create Ticket card, expandable ticket comments + test logs + live/offline outbox queuing & reconnect flush, Run Tests (`/api/project/runnables` fallback), Live Agents status sync, optional web biometric passcode control, and hide `#offline-banner` cleanly on `#screen-pair`.

## Circuit Breaker (Max 3 Retries)
If any task fails verification **3 times in a row**:
1. Revert broken uncommitted changes (`git checkout -- .`).
2. Log the exact failing command and error output in `HANDOFF.md`.
3. Mark the task `BLOCKED` in `tasks.json` and `TASKS.md`.
4. Continue with the next independent task.

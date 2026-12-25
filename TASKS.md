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
- [ ] **OVN-001**: Walk through every tab, modal, onboarding step, and all 6 display ratios (`16:9`, `16:10`, `21:9`, `4:3`, `1:1`, `9:16`); fix any layout glitches, confusing copy, contrast issues, or shifting controls.
- [ ] **OVN-002**: Add a `Cmd/Ctrl+K` quick command palette & keyboard shortcuts for instant view/theme/aspect/action switching.

### Track B — `pixel-art` (16-Bit Kitchen Visual Craft)
- [ ] **OVN-003**: Upgrade extended-ratio pixel room framing (`16:10`, `21:9`, `4:3`, `1:1`), theme-specific wall/floor details, smoother working/shipped micro-animations, and crisp label placement across all 6 ratios.

### Track C — `mobile-app` (Remote Mobile Companion + App Store Track)
- [ ] **OVN-004**: Scaffold `mobile-app/` (Capacitor App-Store-ready shell with QR pairing flow, offline ticket cache, biometric/push native hooks for Apple Guideline 4.2, and `mobile-app/README.md`) + add an offline local SVG QR generator in `Tools -> Mobile`.
- [ ] **OVN-005**: Harden `src/main/mobile-server.mjs` PWA UX (auto-reconnect SSE on cellular switches, full ticket comments/test log viewer, mobile viewport polish, strict token/rate-limit security).

### Track D — `verifier` (Continuous Gate & Discovery Loop)
- [ ] **OVN-006**: After `OVN-001`–`OVN-005` are green and committed, run a fresh human-perspective browser walkthrough, discover the next 3 highest-impact improvements, append `OVN-007+` to `tasks.json` and `TASKS.md`, execute, verify, and repeat until approaching token/session limits.

## Circuit Breaker (Max 3 Retries)
If any task fails verification **3 times in a row**:
1. Revert broken uncommitted changes (`git checkout -- .`).
2. Log the exact failing command and error output in `HANDOFF.md`.
3. Mark the task `BLOCKED` in `tasks.json` and `TASKS.md`.
4. Continue with the next independent task.

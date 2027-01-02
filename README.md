# Kitchen Dashboard

Local-first AI engineering command center with deterministic verification gates, ticket and playbook management, human review with inline git diffs, 1-click checkpoints and rollback, parallel git worktree lanes, real-time token cost routing, GitHub Issues/PR sync, read-only wallboard sharing, and DPR-scaled 4K pixel-art visualization across **13 themes** (including **Botanical Greenhouse**). Runs on **macOS, Windows, and Linux** as a standalone desktop app or in any browser.

## Prerequisites

- **Node.js `>= 20.0.0`**
- **Git** (required for diffs, checkpoints, worktrees, and publishing)
- **Optional:** [`gh` CLI](https://cli.github.com/) (for GitHub repo creation, issue import, and draft PRs), `cloudflared` or Tailscale (for remote Mobile Companion access)

---

## Quick Start

### 1. Connected to Google Antigravity (`AGY: ON`)

To connect Kitchen Dashboard to your signed-in Google Antigravity account, it must inherit `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` from an **Antigravity session**. Launching from Finder or a plain shell starts disconnected (`AGY: OFF`).

- **Option A — In Antigravity chat:** ask `Start Kitchen Dashboard from Antigravity`
- **Option B — macOS (inside an Antigravity-spawned shell):**
  ```bash
  "$HOME/Desktop/Kitchen Dashboard.app/Contents/MacOS/KitchenDashboard"
  # or standalone desktop window:
  npm run start:desktop
  # or regular browser tab:
  PORT=4180 npm start
  ```
- **Option C — Windows (inside an Antigravity-spawned shell):**
  ```powershell
  npm run start:desktop
  # or:
  desktop\windows\Kitchen Dashboard.bat
  ```
- **Verify connection:** Check that the status pill shows green **`AGY: ON`**, then run **`Tools -> Setup -> Test round-trip`**.

### 2. Standalone Mode (No Antigravity Needed)

Use **Practice Mode**, local **Ollama**, **Claude CLI**, or set `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` before launching:

- **macOS native desktop app (`Kitchen Dashboard.app`):**
  ```bash
  npm run build:app
  npm run start:app
  ```
- **Windows:** Double-click `desktop\windows\Kitchen Dashboard.bat` (standalone window) or `Kitchen Dashboard (Browser).bat` (browser tab). Run `desktop\windows\Create Desktop Shortcut.ps1` with PowerShell to add a shortcut.
- **Any OS in browser:**
  ```bash
  npm start
  ```
  Open `http://127.0.0.1:4173/`.

---

## Why Kitchen Dashboard Alongside Gemini / Antigravity? (Zero-Ticket Companion Mode)

Even when coding directly in raw Gemini or Antigravity chat is faster for quick edits, Kitchen Dashboard stays valuable as a **free, passive safety net and token-saving flight recorder** — you do **not** need to create tickets to use it:

1. **Live AI Session Radar (`GET /api/companion/radar`)** — Automatically monitors external Antigravity conversations on disk (live status, turn count, token burn, estimated spend, modified files, and context-rot warnings at 80%/100% budget).
2. **1-Click Cross-Chat Handoff Optimizer (`POST /api/companion/handoff`)** — Turns any bloated Antigravity/Gemini chat into a crisp, secret-redacted handoff brief (`< 1,800` chars) with modified files and dirty git summary so you can jump into a fresh chat with drastically fewer tokens.
3. **1-Click Express Ship Gate (`POST /api/companion/express-gate`)** — Click **`Express Gate`** from the Floor bar (or **`Tools -> Ops & Cost`**) after editing directly in Gemini/Antigravity to auto-checkpoint dirty edits, run the pre-push secret scanner, execute enabled tests, and run the 6D Self-Audit in one shot. If anything fails, it generates a copy-paste **Fix Prompt** containing exact blockers with secrets redacted.

---

## Daily Workflow: How to Use Everything

1. **Create or Import a Kitchen** — Use the Guided Setup Wizard or `Kitchens -> Add kitchen` to create a new repo or import an existing folder. GitHub publishing (`gh repo create`), existing remote linking, or Local-Only mode are all supported. `PRODUCTION_RULES.md` is auto-synced to every imported repo.
2. **Queue Work** — Open **`Tickets`** and either:
   - Click a template in the **Playbooks strip** (6 built-in playbooks + custom save/delete; built-ins stay protected),
   - Click **Import from GitHub** to pull open issues into tickets, or
   - Write a manual ticket, run **Prep for AI** to sharpen the prompt, and check the live **Model Right-Sizing hint** to keep token spend low.
3. **Run, Auto-Run Queue, or Worktree Lanes** — Start a single ticket, enable sequential **Auto-Run Queue**, or spin up isolated **`git worktree`** lanes under **`Tools -> Ops & Cost`** so parallel tasks do not collide on your main branch. Pre-run **auto-checkpoints** snapshot tracked and dirty state before edits begin. Antigravity conversations auto-rotate with handoff summaries at `140k tokens / 35 turns` by default (configurable in `Tools -> Setup`).
4. **Watch the Live Floor** — Monitor Orchestrator, Researcher, Builder, and Reviewer on the crisp integer-scaled 4K pixel canvas across **6 aspect ratios** (`16:9`, `16:10`, `21:9`, `4:3`, `1:1`, `9:16`) and **13 themes** (`Eleven Madison Park`, `The French Laundry`, `Noma`, `SingleThread`, `Osteria Francescana`, `Le Meurice`, `Kyoto Tea House`, `Brooklyn Roastery`, `Nordic Design Lab`, **`Botanical Greenhouse`**, `Tokyo Cyberpunk Lab`, `Orbital Space Station`, `Pixel Alchemy Workshop`). The Floor bar displays live **`AGY`**, **live session cost (`$0.00`)**, **`Sound`** (synthesized ambient audio cycling `Off -> Chimes -> Hearth -> Greenhouse -> Rain`, persisted via `/api/config`), and **`Audit`** score pills.
5. **Review Gate (`HUMAN_REVIEW`)** — Flagged or high-risk tickets stop automatically before shipping. Click **`Inspect diff`** to review colorized file changes inline, click **`Rollback`** to restore the pre-run checkpoint (`confirm: true` required), or **Approve / Request Changes**.
6. **Ship, Draft PR & Share** — Approved work moves to the **Seating Area (Dining Room)** pop-out (`?view=seating`). Create a **Draft PR** via `gh`, run the **Pre-Push Secret Scanner** (blocks `git push` on CRITICAL/HIGH findings), and generate a secret-redacted **Read-Only Team Wallboard** link (`/?view=wallboard&token=...`).

---

## Feature Guide

### `Tools -> Ops & Cost` (Daily-Driver Suite)
- **Cost & Model Economics:** Live token cost, cache savings, per-ticket breakdown, shipped average, `maxTicketBudgetUsd` / `maxSessionBudgetUsd` caps, warning (`80%`) and exceeded (`100%`) states, plus optional **`autoRightSizeModel`**.
- **Checkpoints & Live Diff:** Non-destructive git checkpoints (capped at 30), inline diff inspection with path-traversal protection, and confirmation-gated rollback.
- **Parallel Worktree Lanes:** Create, list, merge, and remove per-ticket `git worktree` lanes cleanly.
- **GitHub Sync:** List/import open issues and open draft PRs (`GET /api/github/issues`, `POST /api/github/issues/import`, `POST /api/github/pr`).
- **Desktop Notifications:** Event-filtered macOS/Linux notifications (`human_review`, `test_failure`, `shipped`, `budget_exceeded`) with cooldowns and dry-run testing (`POST /api/notifications/test`).
- **Team Wallboard Tokens:** Masked, expirable, revocable tokens serving a read-only projection with repo paths, env names, and inline secrets strictly redacted.

### Curated Skills (`.agents/skills/`) & Evaluator
- **13 curated skills** ship pre-installed and automatically matched to tickets: `code-review`, `codebase-design`, `color-expert`, `diagnosing-bugs`, `frontend-design`, `in-your-own-words`, `michelin-verify`, `prototype`, `reframe`, `research`, `sharpen`, `tdd`, `unslop`.
- Open **`Tools -> Skills`** to search, toggle, assign per agent, and inspect `SKILL.md`.
- Open **`Tools -> Evaluator`** to run local NVIDIA `skillevaluator` quality/harness checks when installed.

### 6D Product Self-Audit & Rule Learning
- Open **`Tools -> Self-Audit`** to score any repo across 6 dimensions (`Graphics & Visual Calm`, `UI, Copy & Craft`, `API & Route Wiring`, `Verification Pyramid`, `Push & Local Security`, `Workflow Rules & Skills`) and track persisted audit history.
- Persist permanent guardrails or queue fix tickets directly from findings via `/api/audit/learn`.

### Strict Tests, Project Runner & `PRODUCTION_RULES.md`
- **`Tools -> Tests`:** Adding a test creates a real runnable `node:test` file under `test/<name>.test.mjs`. Use the **Project Runner** to run `package.json` scripts, discovered tests, or `src/*.mjs` scripts inside the dashboard.
- **`Tools -> Rules`:** Edit, save, or reset the repo's `PRODUCTION_RULES.md` injected into agent prompts.

### 24/7 Autopilot Command Center (`Tools -> Autopilot` · WIP Branch)
Available on the `wip/lauren-tan-24x7-autopilot` branch for Lauren Tan style continuous autonomous operation:
- **6-Check Preflight Readiness:** Verifies git repo, remote, `gh` authentication, enabled tests, `.github/workflows/*.yml`, and protected-branch policy.
- **Branch-Safe Auto-Commit, Push & Draft PR:** Hard-blocks protected branches (`main`, `master`, `production`, `release`), pushes only to isolated feature branches (`kitchen/<ticketId>`), opens Draft PRs via `gh`, and restores your local checkout back to the original branch (`returnToOriginalBranch`).
- **3-Retry Self-Healing & Persistent Ledger:** Injects retry fix prompts across attempts, rolls back to the pre-run checkpoint on exhaustion, records every run in `autopilot-ledger.jsonl`, tracks trailing 24h spend, and persists daemon state to `autopilot-state.json` (optional `autoResumeOnBoot`).
- **Morning Shift Digest & Controls:** 24h KPIs (`Runs`, `Shipped`, `Self-Healed`, `PRs Opened`, `24h Spend`), JSON download, quiet hours, hourly push rate cap, daily budget cap, and 3-failure circuit breaker with 1-click reset.
- **Headless Runner & Service Installers:**
  ```bash
  npm run start:autopilot -- --start
  npm run install:autopilot-service -- --platform darwin --dry-run
  ```

### Overnight Remote Agents & `/swarm`
Open **`Tools -> Overnight`** (or use `tasks.json`, `TASKS.md`, `DECISIONS.md`, `HANDOFF.md`):
1. Push your project + Overnight Harness files to GitHub and attach the repo in **Antigravity App → Remote Agents (Cloud VM)**.
2. Enable **`Always Proceed (Turbo)`** only inside the isolated Cloud VM with explicit **Deny rules** blocking `git push origin main`, `git push --force`, `git reset --hard`, `rm -rf`, and external `.env`/credentials.
3. Run `/swarm` or Orchestrator with the generated Master Overnight Prompt, then review diffs on mobile in the morning.

### Mobile Companion (LAN, Tailscale, Cloudflare & PWA)
- Open **`Tools -> Mobile`** (off by default, `127.0.0.1` only until enabled). Protected by a 128-bit pairing token, `HttpOnly; SameSite=Strict` cookies, and brute-force rate limiting (`429`).
- Supports Same Wi-Fi LAN, **Tailscale** (`100.64.0.0/10`), and one-click **Cloudflare Quick Tunnels** (`https://*.trycloudflare.com/mobile?token=...`).
- Add to Home Screen on iOS/Android as a standalone PWA, or build the bundled Capacitor shell in `mobile-app/`.

---

## Local Health Check & Environment Variables

```bash
curl -s http://127.0.0.1:4173/api/health
```

Returns loopback-only JSON telemetry (`ok`, `service`, `version`, `uptimeSec`, `port`, `loopbackOnly`, `dataMode`, `projectsCount`, `activeProjectId`, `activeRunsCount`, `antigravityReady`) with zero secrets or repo paths.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | HTTP bind port on `127.0.0.1` (`0` selects an ephemeral port) |
| `KITCHEN_DATA_DIR` | Workspace `data/` | Custom directory for persisted store, playbooks, and wallboard tokens |
| `KITCHEN_START_EMPTY` | unset | Set to `1` to start with zero preloaded projects |
| `KITCHEN_DISABLE_NOTIFICATIONS` | unset | Set to `1` to suppress native desktop notifications |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | unset | Optional cloud LLM keys for Standalone Mode |
| `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` | inherited | Required only for live Antigravity bridge (`AGY: ON`) |

---

## Architecture & Verification

Kitchen Dashboard enforces **Dune boundaries** (`src/main/` never imports from `src/features/` or `src/renderer/`; sibling features stay isolated; shared contracts live in `src/shared/protocol.mjs`), zero code comments, zero `setTimeout(..., 0)` band-aids, and strict no-external-CDN rules.

```bash
npm run verify
npm test
npm run test:e2e
npm --prefix mobile-app run verify
```

All four checks also run automatically on every push and PR via `.github/workflows/verify.yml`.

# Kitchen Dashboard

Kitchen Dashboard is a local desktop and browser control room for AI coding assistants that keeps your code safe with automatic backups, secret checks, real tests, and human review before anything ships. You run it on your own computer to track spending, organize coding tasks, review visual file changes (diffs), or let an automated loop work through GitHub issues safely on separate branches.

Runs on **macOS, Windows, and Linux** as a standalone desktop window or in any web browser. Everything stays on your machine (`127.0.0.1`, also called loopback, meaning only your own computer can reach it) unless you turn on Mobile Companion or push to GitHub.

---

## Which Mode Should I Use?

Pick the style that matches how you want to work today. You can switch between them at any time.

| Mode | Best When You Want To... | What You Actually Do |
| --- | --- | --- |
| **Zero-Ticket Companion Mode** | Keep coding directly inside Gemini or Google Antigravity chat without filing tasks. | Leave Kitchen Dashboard open for live token (AI usage unit) tracking, 1-click **`Copy Handoff`** when a chat grows too long, and 1-click **`Express Gate`** to back up, scan, and test your edits. |
| **Guided Ticket Workflow** | Organize larger features, watch progress, and approve every risky change yourself. | Queue tasks from Playbooks or GitHub Issues, watch the pixel-art Floor, inspect colorized diffs (line-by-line file changes) in **`HUMAN_REVIEW`**, roll back bad edits, or ship a Draft PR (an unfinished pull request for review on GitHub). |
| **24/7 Autopilot** | Let a safe, hands-off loop keep working through labeled GitHub issues while you are away. | Turn on **`Tools -> Autopilot`** to poll labeled issues, retry failures with automatic rollback (undo), commit and push only to `kitchen/*` branches, open Draft PRs, and log a **Morning Shift Digest**. |

---

## Prerequisites & Quick Start (60 Seconds)

You need two tools installed first (plus one optional helper):

- **Node.js `>= 20.0.0`** (runs the local dashboard server)
- **Git** (powers backups, diffs, branches, and separate working folders)
- **Optional:** [`gh` CLI](https://cli.github.com/) (GitHub's command-line tool for creating repos, importing issues, and opening Draft PRs), plus `cloudflared` or Tailscale if you want remote phone access

### 1. Connected to Google Antigravity (`AGY: ON`)

To use your signed-in Google Antigravity account, Kitchen Dashboard must be started from inside an Antigravity session so it inherits two connection variables (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`). Opening it from Finder or a regular terminal starts disconnected (`AGY: OFF`).

- **Option A (In Antigravity chat):** Ask: `Start Kitchen Dashboard from Antigravity`
- **Option B (macOS, inside an Antigravity terminal):**
  ```bash
  # Standalone desktop window
  npm run start:desktop

  # Or built macOS app bundle (after running npm run build:app)
  "desktop/dist/Kitchen Dashboard.app/Contents/MacOS/KitchenDashboard"

  # Or regular browser tab on a custom port
  PORT=4180 npm start
  ```
- **Option C (Windows, inside an Antigravity terminal):**
  ```powershell
  npm run start:desktop
  # or:
  desktop\windows\Kitchen Dashboard.bat
  ```
- **Verify the connection:** Confirm the top status pill shows green **`AGY: ON`**. Then open **`Tools -> Setup`** and click **`Test round-trip`**.

### 2. Standalone Mode (No Antigravity Needed)

Without Antigravity, you can still use built-in Practice Mode (`simulation-v1`), local Ollama, Claude Code CLI, or your own API key (a private password for an AI service) via `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`.

- **macOS native desktop app (`desktop/dist/Kitchen Dashboard.app`):**
  ```bash
  npm run build:app
  npm run start:app
  ```
- **Windows:** Double-click `desktop\windows\Kitchen Dashboard.bat` for a standalone window, or `desktop\windows\Kitchen Dashboard (Browser).bat` for a browser tab. Run `desktop\windows\Create Desktop Shortcut.ps1` in PowerShell to place a shortcut on your Desktop.
- **Any OS in a browser:**
  ```bash
  npm start
  ```
  Then open `http://127.0.0.1:4173/`.

---

## How to Use Each Mode & Feature

### Zero-Ticket Companion Mode

You do not need to create tickets to get value from Kitchen Dashboard. Keep coding in Gemini or Antigravity chat and use the dashboard as a passive safety net.

- **1-Click `Express Gate`:** Click **`Express Gate`** on the bottom Floor bar (or **`Run Express Gate`** in **`Tools -> Ops & Cost`**). It automatically creates a git checkpoint (a saved restore point), scans for leaked secrets, runs your enabled tests, and runs the 6D Self-Audit. If anything fails, click **`Copy Fix Prompt`** to paste exact, secret-redacted blockers back into your AI chat.
- **Live AI Session Radar:** Inside **`Tools -> Ops & Cost`**, the **Live AI Session Radar** card passively watches your local Antigravity conversation transcripts (`GET /api/companion/radar`). It shows active status, turn count, token burn, estimated spend, modified files, and **context-rot warnings** (when a chat gets so long at 80%/100% of its budget that the AI starts forgetting earlier instructions).
- **1-Click `Copy Handoff`:** Click **`Copy Handoff`** (`POST /api/companion/handoff`) on any long conversation in the Radar card. It creates a compact, secret-redacted summary (under 1,800 characters) with modified files and current git changes so you can start a fresh chat using far fewer tokens.

### Daily Guided Workflow

1. **Create or Import a Kitchen:** Use the Guided Setup Wizard or open **`Kitchens`** and click **`Add kitchen`** to create a new folder or import an existing repo (code folder). Choose GitHub publishing (via `gh`), an existing git remote, or Local-Only mode. Every project gets a `PRODUCTION_RULES.md` instruction file for AI agents.
2. **Queue Work:** Open **`Tickets`** and pick any option:
   - Click a template in the **Playbooks strip** (6 built-in templates: `Bug Fix (TDD)`, `New API Endpoint`, `UI Unslop & Polish`, `Security Hardening`, `Test Coverage Boost`, and `Refactor Deep Module`, plus your own custom saved playbooks).
   - Click **`Import GH issues`** to pull open issues straight from GitHub (or use **`Import issues`** inside **`Tools -> Ops & Cost`**).
   - Write a manual ticket, click **`Prep for AI`** to turn rough notes into a clear specification, and check the live **Model Right-Sizing hint** to avoid overpaying on simple edits.
3. **Run, Auto-Run Queue, or Use Worktree Lanes:** Start one ticket, turn on **Auto-Run Queue** (or **Night Shift -> `Start shift`**) to process queued tickets one after another, or create isolated **git worktree** lanes (separate side-by-side folders for different branches so parallel tasks do not collide) under **`Tools -> Ops & Cost`**. Pre-run **checkpoints** save your work automatically before edits begin, and long Antigravity chats auto-rotate at `140,000 tokens / 35 turns` by default.
4. **Watch the Live Floor:** Watch the four roles (**Orchestrator**, **Researcher**, **Builder**, and **Reviewer / QA**) work on the pixel-art canvas.
   - **6 aspect ratios** in the Floor bar dropdown: `16:9 HD`, `16:10 Lap`, `21:9 Wide`, `4:3 Retro`, `1:1 Sq`, and `9:16 Vert`.
   - **13 themes** in the top theme picker: `Eleven Madison Park`, `The French Laundry`, `Noma`, `SingleThread`, `Osteria Francescana`, `Le Meurice`, `Kyoto Tea House`, `Brooklyn Roastery`, `Nordic Design Lab`, **`Botanical Greenhouse`**, `Tokyo Cyberpunk Lab`, `Orbital Space Station`, and `Pixel Alchemy Workshop`.
   - **Live Floor pills:** Shows **`AGY: ON`** / **`AGY: OFF`** (top bar), session cost (**`$0.00`**), **`Express Gate`**, **`24/7: ON`** / **`24/7: TRIPPED`** (while Autopilot is active or paused by a safety limit), **`Sound: Off`** (synthesized ambient audio cycling `Off -> Chimes -> Hearth -> Greenhouse -> Rain`), and **`Audit: --`**.
5. **Review Gate (`HUMAN_REVIEW`):** Flagged or high-risk tickets pause automatically before finishing. Click **`Inspect diff`** to see colorized file changes inline, click **`Rollback`** to restore the saved pre-run checkpoint, or approve and request changes.
6. **Ship, Draft PR & Share:** Approved items move to the **Seating Area** pop-out (`?view=seating`). Open a **Draft PR** via **`Draft PR`** in **`Tools -> Ops & Cost`**, let the pre-push secret scanner block accidental credential leaks, or generate a secret-redacted **Read-Only Team Wallboard** link (`/?view=wallboard&token=...`).

### 24/7 Autopilot (`Tools -> Autopilot`)

**What it does:** Runs a continuous, guarded coding loop on a schedule. On each cycle (tick), it skips quiet hours and checks your daily spending limit, imports GitHub issues with your trigger label (and optionally queues 6D Self-Audit fixes when idle), saves a checkpoint, runs tickets with self-healing retry prompts (rolling back if retries run out), verifies tests and secrets, pushes **only** to an isolated feature branch (never `main`), optionally opens a Draft PR, returns your local folder to its original branch, and records every run in a 24-hour **Morning Shift Digest**.

1. **Protect `main` on GitHub first (recommended):** Open **`Tools -> Autopilot`** (or press `Cmd+K` / `Ctrl+K` to open the quick Command Palette) and click **`Copy Branch Protection`**. Run the copied `gh api -X PUT repos/.../branches/main/protection` command so GitHub requires pull requests, requires the `verify` CI check (continuous integration, meaning automated cloud tests), and blocks force-pushes.
2. **Check the 6 preflight checks:** **`Tools -> Autopilot`** shows a readiness score before you start:
   - **Required (4):** `git_repo` (Git initialized), `remote_configured` (remote URL set), `tests_enabled` (at least one test command enabled), and `branch_safety` (`allowMainPush` is off).
   - **Recommended (2):** `gh_authenticated` (`gh auth login` done) and `ci_workflow` (a `.github/workflows/*.yml` file exists).
3. **Configure Policy Studio and click `Save Policy`:**

   | Policy Field | Default | What It Controls |
   | --- | --- | --- |
   | `issueLabel` | `"agent-ready"` | GitHub issue label polled and queued as tickets. |
   | `branchPrefix` | `"kitchen"` | Branch prefix such as `kitchen/tkt-001`. Protected names (`main`, `master`, `production`, `release`) are blocked. |
   | `maxRetries` | `3` | Self-healing retry attempts (`1` to `5`) before rolling back to the checkpoint. |
   | `maxPushesPerHour` | `6` | Maximum autonomous pushes in a rolling 60-minute window (`1` to `30`). |
   | `maxDailyBudgetUsd` | `15` | Rolling 24-hour spend cap in USD (`0` disables; reaching the cap trips the safety breaker). |
   | `pollIntervalSec` | `300` | Seconds between loop checks (`30` to `3600`). |
   | `quietHoursStart` / `quietHoursEnd` | `-1` / `-1` | Local hours to pause (`0` to `23`, supports overnight windows like `23` to `6`; `-1` turns off). |
   | `autoCommitAndPush` | `false` | When enabled, commits and pushes passing work to `<branchPrefix>/<ticketId>`. |
   | `autoOpenDraftPr` | `true` | Opens a GitHub Draft PR after pushing a feature branch. |
   | `returnToOriginalBranch` | `true` | Switches your local checkout back to your original branch after pushing when the folder is clean. |
   | `autoResumeOnBoot` | `false` | Automatically resumes a previously running loop after the server restarts. |
   | `autoQueueAuditFixes` | `false` | Queues critical/high 6D Self-Audit fixes automatically when the ticket queue is empty. |
   | `allowMainPush` | `false` | Hardcoded safety rule. Cannot be turned on. |

4. **Start from the Dashboard or terminal (headless CLI):**
   - **Dashboard:** Click **`Start 24/7 Autopilot`** to run continuously, **`Run 1 Tick`** to test a single cycle immediately, **`Stop Autopilot`** to pause, or **`Reset Breaker`** after fixing the cause of a tripped **circuit breaker** (automatic pause triggered by hitting your daily budget cap or 3 failures in a row).
   - **Headless CLI (no browser required):**
     ```bash
     npm run start:autopilot -- --start
     # Optional flags: --port 4173 --data-dir /path/to/data --project <id> --check-only
     ```
5. **Run with your laptop closed (always-on background service):** Use **`Copy macOS launchd`** (macOS's built-in background task manager) or **`Copy Linux systemd`** (Linux's built-in background service manager), or generate files from the CLI. Commands print a preview by default unless you pass `--write --out <path>`:
   ```bash
   # Preview macOS launchd plist
   npm run install:autopilot-service -- --platform darwin --repo "$PWD" --port 4173 --dry-run
   # Write and load on macOS
   npm run install:autopilot-service -- --platform darwin --repo "$PWD" --write --out "$HOME/Library/LaunchAgents/com.michelinkitchen.autopilot.plist"
   launchctl load "$HOME/Library/LaunchAgents/com.michelinkitchen.autopilot.plist"

   # Preview Linux systemd user unit
   npm run install:autopilot-service -- --platform linux --repo "$PWD" --port 4173 --dry-run
   # Write and enable on Linux
   npm run install:autopilot-service -- --platform linux --repo "$PWD" --write --out "$HOME/.config/systemd/user/kitchen-autopilot.service"
   systemctl --user enable --now kitchen-autopilot.service
   ```
6. **Review the Morning Shift Digest:** Check trailing 24-hour counts (**Runs**, **Shipped**, **Self-Healed**, **PRs Opened**, **24h Spend**) and recent ledger rows inside **`Tools -> Autopilot`**, or click **`Download Digest JSON`** to export a snapshot.

**Autopilot HTTP endpoints:** `GET /api/autopilot/status`, `GET /api/autopilot/digest`, `POST /api/autopilot/policy`, `POST /api/autopilot/start`, `POST /api/autopilot/tick`, `POST /api/autopilot/stop`, `POST /api/autopilot/reset-breaker`, and `POST /api/autopilot/ship-branch`.

### Tools Reference

Open the **`Tools`** menu in the top bar for specialized panels:

- **`Tools -> Ops & Cost`:** Live token spend, cache savings, per-ticket and session budget caps (`maxTicketBudgetUsd`, `maxSessionBudgetUsd`), default-on model right-sizing (with Ticket #1 foundation pinned to your strongest model), checkpoints (up to 30 saved), inline diff viewer, git worktree lanes, GitHub issue import and Draft PRs, desktop notifications, **Express Ship Gate**, **Live AI Session Radar**, and revocable **Team Wallboard** tokens. Prompts use a **prefix-cache-first layout** (static project rules first, ticket details and run token last), Anthropic ephemeral prompt caching, conditional `DESIGN.md` loading (UI and foundation tickets only), trimmed stage handoffs, and a 2-skill cap on trivial tasks.
- **`Tools -> Skills` (13 Curated Skills + Evaluator):** Search, toggle, and assign 13 pre-installed workflow guides under `.agents/skills/` (`code-review`, `codebase-design`, `color-expert`, `diagnosing-bugs`, `frontend-design`, `in-your-own-words`, `michelin-verify`, `prototype`, `reframe`, `research`, `sharpen`, `tdd`, `unslop`). Switch to the **`NVIDIA Evaluator`** subtab inside **`Tools -> Skills`** to run local SkillEvaluator checks when `SKILLEVALUATOR_BIN` is configured.
- **`Tools -> Self-Audit`:** Scores any repo across 6 dimensions (`Graphics & Visual Calm`, `UI, Copy & Craft`, `API & Route Wiring`, `Verification Pyramid`, `Push & Local Security`, `Workflow Rules & Skills`), stores score history, and lets you turn findings into permanent rules or fix tickets.
- **`Tools -> Tests`:** Manages real runnable `node:test` files under `test/<name>.test.mjs` and includes the **Project Runner** for running `package.json` scripts, tests, or `src/*.mjs` files directly inside the dashboard.
- **`Tools -> Rules` (`PRODUCTION_RULES.md` + Anti-Slop `DESIGN.md`):** View, edit, save, or reset `PRODUCTION_RULES.md` (fed into every agent prompt). Pick from 6 locked visual direction presets (`Precision Command Tool`, `Warm Editorial Paper`, `Botanical Greenhouse`, `Swiss Grid Minimal`, `Warm Craft Atelier`, `Handcrafted Pixel World`) in the New Project Wizard or **`Tools -> Rules`**, edit `DESIGN.md`, and click **`Scan for AI Slop`**. Foundation tickets (Ticket #1 or first shipped feature) are automatically pinned to your strongest model with `unslop` and `frontend-design` active, and the deterministic scanner runs inside **6D Self-Audit**, **Express Gate**, and **24/7 Autopilot** to block purple/cyan AI gradients, gradient text, emoji headings/buttons, placeholder copy, heavy neon glow spam, and empty stub buttons.
- **`Tools -> Overnight` (`Coming Soon · WIP` preview):** Click **`Create Overnight Harness (4 files)`** to generate `tasks.json`, `TASKS.md`, `DECISIONS.md`, and `HANDOFF.md` plus a guarded prompt for Antigravity Remote Agents (Cloud VM) and `/swarm`. Only enable auto-approve modes inside an isolated cloud VM with explicit deny rules blocking `git push origin main`, force-pushes, hard resets, and credential reads.
- **`Tools -> Mobile`:** Off by default (desktop loopback only). Turn it on to get a QR code and pairing link protected by a 128-bit token, `HttpOnly; SameSite=Strict` cookies, and rate limiting. Works over Wi-Fi, **Tailscale**, or a **Cloudflare** quick tunnel, installs on iOS/Android as a PWA (Progressive Web App, a website you can add to your Home Screen), and has a companion Capacitor mobile app project in `mobile-app/`.

---

## Troubleshooting & Safety FAQ

**Why does the status pill say `AGY: OFF`?**
Kitchen Dashboard only connects to your Google Antigravity account when launched from inside an Antigravity session so it inherits `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. Double-clicking the app from Finder or starting `npm start` in a regular terminal runs in Standalone Mode (`AGY: OFF`). Ask Antigravity `Start Kitchen Dashboard from Antigravity` or run `npm run start:desktop` inside an Antigravity terminal.

**Can 24/7 Autopilot ever push directly to `main` or leak secrets?**
No direct pushes to `main` are allowed: `allowMainPush` is hardcoded to `false`, protected branch names (`main`, `master`, `production`, `release`, and `release/*`) are blocked, and every push runs through the pre-push secret scanner and enabled test suite first. For defense in depth, also enable GitHub branch protection using **`Copy Branch Protection`**. Note that `autoCommitAndPush` starts `false` until you turn it on.

**How do I undo bad AI edits?**
Open **`HUMAN_REVIEW`** or **`Tools -> Ops & Cost`** and click **`Rollback`** next to any saved checkpoint (it asks for confirmation before restoring). You can also run **`Express Gate`** before or after manual chat edits to save a fresh checkpoint automatically, and Autopilot rolls back automatically if self-healing retries run out.

**Where is my data saved?**
All app data is stored locally in `KITCHEN_DATA_DIR` if you set it (Windows `.bat` launchers default it to `%APPDATA%\Kitchen Dashboard`), or in the workspace `data/` folder otherwise. Saved files include `workspace-state.json` (projects, tickets, settings), `playbooks.json` (custom playbooks), `wallboard-tokens.json` (share tokens), `autopilot-state.json` (daemon state and push window), and `autopilot-ledger.jsonl` (secret-redacted append-only Autopilot run log).

---

## Health Check, Environment Variables & Verification

Verify the local server is up and responding with a loopback-only health check (returns status, version, uptime, port, project count, and Antigravity readiness with no secrets or folder paths):

```bash
curl -s http://127.0.0.1:4173/api/health
```

### Environment Variables

Environment variables (env vars) are optional settings passed before launching the server.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4173` | Local HTTP port on `127.0.0.1` (`0` picks a free port automatically). |
| `KITCHEN_DATA_DIR` | Workspace `data/` | Custom folder for saved state, playbooks, wallboard tokens, and Autopilot logs. |
| `KITCHEN_START_EMPTY` | unset | Set to `1` to start with zero preloaded sample projects. |
| `KITCHEN_DISABLE_NOTIFICATIONS` | unset | Set to `1` to silence native desktop notifications. |
| `KITCHEN_ANTIGRAVITY_BRAIN_DIR` | `~/.gemini/antigravity/brain` | Custom folder scanned by Live AI Session Radar. |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | unset | Optional cloud AI keys for Standalone Mode. |
| `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` | inherited | Passed by an Antigravity session for live `AGY: ON` integration. |
| `ANTIGRAVITY_BIN` / `GH_BIN` / `GITLEAKS_BIN` / `SKILLEVALUATOR_BIN` | auto-detected | Optional explicit paths to local CLI tools. |

### Verification Commands

Run these checks locally before shipping changes (the same four commands run on every push and pull request in `.github/workflows/verify.yml`):

```bash
npm run verify
npm test
npm run test:e2e
npm --prefix mobile-app run verify
```

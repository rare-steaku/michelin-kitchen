# Kitchen Dashboard

Interactive pixel-art AI agent workflow dashboard (`index.html`) with live verification checks, ticket management, human review gates, autonomy guardrails, multi-LLM & Google Antigravity bridge support, strict test-file creation, project runner, GitHub publishing, and 12 visual themes. Runs on **macOS, Windows, and Linux** as a **standalone desktop app window** or in **any browser**.

## Run Connected to Google Antigravity (`AGY: ON`)

To connect Kitchen Dashboard to your signed-in Google Antigravity account, it must inherit `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` from an **Antigravity session**. Double-clicking the `.app` in Finder or running from a plain Terminal/PowerShell window starts disconnected (`AGY: OFF`).

### Option A — Easiest (in Antigravity chat)
Ask an Antigravity chat:
> Start Kitchen Dashboard from Antigravity

### Option B — macOS (inside an Antigravity-spawned shell)
```bash
# Native macOS app (run the binary directly so env vars aren't stripped by LaunchServices):
"/Users/ryanhoang/Desktop/Kitchen Dashboard.app/Contents/MacOS/KitchenDashboard"

# Or standalone desktop window from the unzipped/repo folder:
npm run start:desktop

# Or regular browser tab:
PORT=4180 npm start
```

### Option C — Windows (inside an Antigravity-spawned shell)
```powershell
npm run start:desktop   # standalone Edge/Chrome app window
# or:
desktop\windows\Kitchen Dashboard.bat
```

### Verify connection
1. Look at the Row 2 status pill — it should display green **`AGY: ON`**.
2. Open **`Tools -> Setup`** and click **`Test round-trip`** to confirm live callback sync.
3. Dispatched tickets start in **`WAITING FOR ANTIGRAVITY`** until the first step arrives (Kitchen Dashboard watches the spawned conversation's live transcript every `600ms` so agent movement and pending approval prompts show up right away).

---

## Standalone Mode (No Antigravity Needed)

Use **Practice Mode**, **Ollama**, or set `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in your shell before running:

### macOS
- **Native Desktop App (`Kitchen Dashboard.app`):**
  ```bash
  npm run build:app
  npm run start:app
  ```
- **Browser mode:** `npm start` → `http://127.0.0.1:4173/`

### Windows
- **Standalone App Window:** double-click `desktop\windows\Kitchen Dashboard.bat` (or run `npm run start:desktop`).
- **Regular Browser Tab:** double-click `desktop\windows\Kitchen Dashboard (Browser).bat` (or run `npm run start:browser`).
- **Desktop Shortcut:** right-click `desktop\windows\Create Desktop Shortcut.ps1` → **Run with PowerShell**.

---

## GitHub & Local-Only Mode

GitHub publishing is included by default in the Guided Setup Wizard (`Step 5. Repo`), `Kitchens` (`Add kitchen`), and `Tools -> Setup -> GitHub & Git remote`.

- **Create new repo:** Uses `gh repo create` when `gh` is signed in (or shows copyable `brew install gh` / `winget install --id GitHub.cli -e` + `gh auth login` commands).
- **Use existing repo:** Paste `https://github.com/you/repo.git`, `git@github.com:you/repo.git`, or shorthand `you/repo`, then click **Test connection**.
- **Keep local only:** Keeps commits strictly on your machine and disables pushing.
- Never put personal access tokens inside the remote URL.

## Strict Tests & Project Runner

In **`Tools -> Tests`**, adding a test **always creates a real runnable `node:test` file** under `test/<name>.test.mjs` with your strict acceptance rules embedded (and injected into agent prompts). Use the **Project Runner** panel to run `package.json` scripts, auto-discovered agent-created test files, or `src/*.mjs` entry scripts right inside the dashboard.

## Overnight Remote Agents (Computer Closed)

Open **`Tools -> Overnight`**:
1. Click **Create Overnight Harness** to generate `tasks.json`, `TASKS.md`, `DECISIONS.md`, and `HANDOFF.md` in your project repo.
2. Push your project to GitHub and attach it in **Antigravity App → Remote Agents (Cloud VM)** (default preset: **Always Proceed / Turbo** inside the isolated cloud VM; locally use **Auto + Deny rules**).
3. Pick **Orchestrator (Neon High + Hydrogen/Helium)** for sequential builds or **`/swarm`** for parallel tracks, click **Generate Master Prompt**, paste into your Remote Agent, and monitor/unblock from **Antigravity Mobile** while your computer is closed.

## Mobile Companion (Same Wi-Fi) & Kitchen Quest (RPG)

- **Mobile Companion (`Tools -> Mobile`):** Off by default (`127.0.0.1` only). Enable it to start a pairing-token-protected LAN view (`/mobile?token=...`) for 1-tap approvals, skill-prepped task entry, test runs, and live agent tracking from your phone.
- **Kitchen Quest (`Tools -> Quests` or topbar XP pill):** Earn persistent XP, Ranks (`Dishwasher` → `Culinary Legend`), Stars, Daily Streaks, and 8 Badges as you prep prompts, write strict tests, pass security scans, and ship verified tickets.

## Verify

```bash
npm run verify
npm run test:e2e
```

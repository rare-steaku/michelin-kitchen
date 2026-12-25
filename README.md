# Kitchen Dashboard

Interactive pixel-art AI agent workflow dashboard (`index.html`) with live verification checks, ticket management, human review gates, multi-LLM & Google Antigravity bridge support, Git push security scanning, and 12 visual themes. Runs on **macOS, Windows, and Linux** either as a **standalone desktop app window** or in **any browser**.

## Run (Choose Desktop Window or Browser)

### macOS
- **Native Desktop App (`Kitchen Dashboard.app`):**
  ```bash
  npm run build:app
  npm run start:app
  ```
- **Browser mode:** `npm start` → `http://127.0.0.1:4173/`

### Windows
- **Standalone App Window (Edge/Chrome app mode, no address bar):** double-click `desktop\windows\Kitchen Dashboard.bat` (or run `npm run start:desktop`).
- **Regular Browser Tab:** double-click `desktop\windows\Kitchen Dashboard (Browser).bat` (or run `npm run start:browser`).
- **Create Desktop Shortcut:** right-click `desktop\windows\Create Desktop Shortcut.ps1` → **Run with PowerShell**.

### Cross-platform CLI
```bash
npm run start:desktop
npm run start:browser
npm start
```

## GitHub & Local-Only Mode

GitHub publishing is included by default in the Guided Setup Wizard (`Step 5. Repo`), `Kitchens` (`Add kitchen`), and `Tools -> Setup -> GitHub & Git remote`.

- Paste `https://github.com/you/repo.git`, `git@github.com:you/repo.git`, or shorthand `you/repo`, then click **Test connection**.
- Check **Keep local only** during setup or in `Tools -> Setup` if you want commits to stay strictly on your machine without pushing.
- For HTTPS authentication without prompts, sign in once via `gh auth login` (or Windows Git Credential Manager / macOS Keychain). Never put personal access tokens inside the remote URL.

## Verify

```bash
npm run verify
npm run test:e2e
```

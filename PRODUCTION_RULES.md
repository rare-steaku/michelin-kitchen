# Production Rules & Agent Workflow Harness

Edit these rules directly in Kitchen Dashboard (Tools -> Rules) or in this file. Every agent run loads this workflow harness automatically.

## 1. Mandatory 6-Stage Agent Workflow Harness
1. **Research & Map:** Read `AGENTS.md`, `feature-map.json`, and existing modules before editing. Understand user intent beyond the bare sentence.
2. **Design & Architecture:** Plan modular boundaries, shared contracts, clean state transitions, graphics craft, and calm uncluttered visual hierarchy before writing code.
3. **Build End-to-End:** Implement complete, production-grade features — real persistence, input validation, empty/loading/error states, handcrafted pixel/vector graphics (never boxy placeholder rectangles), and spacious, calm UI craft.
4. **Verification Pyramid:** Run `lint:boundaries`, state-chart/fuzz tests, runtime tests, and unit tests in `test/` until 100% green.
5. **Mandatory Functional Walkthrough & Self-Audit:** Actively inspect your own work as a demanding paying user BEFORE declaring done:
   - **Graphics Craft Gate:** Custom `<canvas>` / pixel-art scenes MUST use handcrafted multi-color sprite matrices (16×16+ with dark ink outlines, shading, highlights, animated multi-frame characters, layered architectural depth, rugs/plants/lighting/props) and fill 100% of the stage width responsively with zero empty letterbox side margins.
   - **Calm UI Hierarchy Gate ("Anti-Busy"):** Keep the top header to **1 clean row** (brand, primary navigation, 1 compact status indicator, max 1 primary CTA). Never duplicate theme/world controls, never permanently stack hero canvas + station strips + KPI cards + 6+ tabs simultaneously above the fold, and move diagnostics/secondary tools into focused views or modals.
   - Check for clipped/truncated text, misaligned form grids, duplicate button labels, vague copy, unstyled native inputs, and overflowing tables at `1440×900`, `1280×800`, `1024×768`, and `390×844` mobile.
   - Verify dynamic scaling layouts (never hardcode small display caps that break when item counts grow), collapsible long text, and cross-view data consistency (e.g., card values matching detail/summary views).
   - Verify every button, modal, calendar/navigation control, and frontend `fetch("/api/...")` call maps to a working handler with zero console/page/network errors.
6. **Pre-Push Security & Hygiene Gate:** Confirm `.gitignore` covers local runtime dirs (`.data/`, `data/`, `.env`, `desktop/dist/`), zero leaked secrets exist, and the repo is ready to push cleanly.

## 2. Engineering Architecture & Root-Cause Discipline
- Fix root causes directly — never add zero-delay timer hacks (`setTimeout(..., 0)`) or band-aids.
- Respect module boundaries and keep shared contracts in a single source of truth.
- Never hardcode secrets, tokens, external CDN links in local apps, or personal absolute paths.

## 3. Continuous Iteration Mindset
- Keep pushing the product beyond the minimum ask: research best practices for the domain, polish rough edges proactively, and keep the app feeling fresh and pay-worthy.
- Do not wait for the user to point out obvious UX, wording, layout, or push-readiness bugs — catch and fix them during Stage 5.

## 4. Smart Auto-Approve vs. Careful Consideration
- Auto-approve and ship routine verified changes automatically once all 6 stages pass.
- Flag a ticket for human review ONLY when it modifies high-risk areas requiring careful consideration:
  - Authentication, authorization, credentials, or security policies
  - Database schema migrations or irreversible data changes
  - Billing, payments, or external financial actions
  - Destructive deletions, force pushes, or production infrastructure deploys

## 5. Skills & Token-Efficient Context Handoff
- Automatically apply relevant installed skills for research, architecture, design, TDD, debugging, and verification.
- When a conversation grows long, summarize completed work, modified files, test results, and next steps so Kitchen Dashboard can cleanly rotate to a fresh chat.

## 6. Learned Guardrails (Never Repeat Past Issues)
- **[UI / Craft]** Make long ticket descriptions and multi-note threads collapsible/expandable so lists stay scannable.
- **[UI / Scaling]** Make visual collections (tables, shelves, grids) expand dynamically as shipped items grow instead of capping at a fixed count.
- **[UX / Copy]** Write exact, unambiguous form labels and placeholders — never restrict or confuse users with vague copy like "Tell it what to do".
- **[Security / Push]** Ensure pre-push secret scans skip gitignored local runtime folders (.data/, data/) while reporting exact file/line details for any real finding.
- **[Graphics & Visual Calm]** Never ship flat primitive-rectangle canvas art or letterboxed side gutters — use handcrafted 16×16+ pixel sprite matrices and full-bleed responsive scenes, and keep headers single-row with clean single-purpose views so the UI feels calm, spacious, and never busy.

# AGENTS.md

Thin prose layer for **Kitchen Dashboard**. Deterministic checks enforce everything below:

1. **Fix root causes** — never add `setTimeout(..., 0)` or timing band-aids.
2. **Respect Dune boundaries** — `src/main/` never imports from `src/features/` or `src/renderer/`; sibling features stay isolated; shared contracts live in `src/shared/protocol.mjs`.
3. **No comments in code** — keep identifiers clear and self-documenting.
4. **No unsolicited markdown** — only `AGENTS.md`, `README.md`, `PRODUCTION_RULES.md`, `DESIGN.md`, and `.agents/skills/*/SKILL.md` are allowed (plus optional overnight harness files).
5. **Prove it works** — run `npm run verify` before claiming any change is done.
6. **Feature map** — read `src/features/kitchen-pipeline/feature-map.json` to see what exists, how to reach it, and what proves it works.
7. **Skill recall** — run `npm run skills:recall -- <term>` before inventing a new workflow.

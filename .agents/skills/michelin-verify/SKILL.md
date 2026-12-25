---
name: michelin-verify
description: Run the Kitchen Verification Pyramid pass (boundaries, state-chart BFS + fuzzing, and runtime harness) before returning work from the kitchen pass.
---

# Michelin Verify

1. Inspect `src/features/kitchen-pipeline/feature-map.json` to identify which feature is touched.
2. Fix the root cause inside a single feature folder or `src/shared/protocol.mjs`.
3. Run `npm run verify`.
4. Confirm every gate passes:
   - `lint:boundaries`: import isolation, no comments, no `setTimeout(..., 0)`, no unsolicited markdown, no external URLs in `index.html`.
   - `test:statechart`: exhaustive reachability, deadlock freedom, and 5,000-step property fuzzing.
   - `test:runtime`: `320x180` canvas, `imageSmoothingEnabled === false`, `window.setAgentState` contract, and animated render loop.
5. Report exact verification output rather than summarizing assumptions.

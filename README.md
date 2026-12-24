# Atelier Brigade — Michelin Agent Kitchen

Single-file 16-bit pixel-art AI agent workflow visualizer (`index.html`) paired with a Dune-inspired verification pipeline.

## Run

- Open `index.html` directly in any browser (zero external assets or dependencies).
- Or start the optional local SSE bridge:

```bash
npm start
```

Then visit `http://127.0.0.1:4173/?sse=/events` and push live events:

```bash
curl -X POST http://127.0.0.1:4173/emit -H "content-type: application/json" \
  -d '{"agentId":"reviewer","state":"DONE","message":"All checks green"}'
```

## Verify (Poteto Pyramid)

```bash
npm run verify
npm run skills:recall -- verify
```

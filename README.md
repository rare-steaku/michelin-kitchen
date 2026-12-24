# Kitchen Dashboard

Interactive pixel-art AI agent workflow dashboard (`index.html`) with live verification checks, ticket management, human review gates, multi-LLM support, Git push integration, and six Michelin-star restaurant themes.

## Run

- Open `index.html` directly in any browser (zero external assets or dependencies).
- Or start the local backend server for LLM execution, persistence, SSE sync, and Git push:

```bash
npm start
```

Then visit `http://127.0.0.1:4173/`.

## Verify

```bash
npm run verify
npm run skills:recall -- verify
```

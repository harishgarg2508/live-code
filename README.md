# Live Code

Share code and edit it together in real time. Opening the site creates a new page with its own link; no accounts.

- **Edit link:** anyone who has it can change the code
- **View-only link:** sees every change live but cannot edit; the server enforces this

## Run it

Needs Node 24.2 or newer.

```bash
npm install
npm run build
npm start
```

Then open http://localhost:4000. For development, `npm run dev` rebuilds the page and restarts the server on changes.

| Setting | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | Port to listen on |
| `HOST` | `127.0.0.1` | Use `0.0.0.0` to accept connections from other devices |
| `DB_PATH` | `live-code.db` | SQLite file that keeps the code |

## How it works

`server.ts` serves the page and syncs edits over WebSockets with [Hocuspocus](https://tiptap.dev/docs/hocuspocus). `main.ts` is a
CodeMirror editor. Yjs merges simultaneous edits, so nobody's typing is overwritten.

## Before putting it online

Code is never deleted, and there is no rate limit or cap on how much one visitor can create. Add both first.

## Tests

`npm test` covers simultaneous typing, view-only links, unknown links, cursor data and restarts. `npm run typecheck` checks types.

# Live Code

Share code and edit it together in real time. Opening the site creates a new page with its own link; no accounts.

- **Edit link:** anyone who has it can change the code
- **Custom link:** a name you choose, like `/my-class`, that also allows editing. Anyone can guess it, so keep private
  code on the random link. Only the original link can change the name, and the name is freed when the code expires
- **Any address works:** opening `/any-name` shows the code there, or starts a new page if nobody has used that name
- **View-only link:** sees every change live but cannot edit; the server enforces this
- **Download:** saves the code as a file, with the ending for its language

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
| `CLIENT_IP_HEADER` | none | See [Limits](#limits) |

## How it works

`server.ts` serves the page and syncs edits over WebSockets with [Hocuspocus](https://tiptap.dev/docs/hocuspocus). `main.ts` is a
CodeMirror editor. Yjs merges simultaneous edits, so nobody's typing is overwritten.

## Limits

- Code is deleted 7 days after it was last opened
- One visitor (by IP address) can start 30 pages an hour
- A page holds up to 500,000 characters; the server stops accepting edits at 5 MB

Behind a proxy, set `CLIENT_IP_HEADER` to the header your host puts the visitor's address in. Otherwise all visitors
share one limit. Only use a header that the host always overwrites, because visitors can fake any other.

## Tests

`npm test` covers simultaneous typing, view-only, custom and unknown links, cursor data, restarts, expiry and limits. `npm run typecheck` checks types.

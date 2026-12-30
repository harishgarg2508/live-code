# Live Code

Share code and edit it together in real time. Opening the site creates a new page with its own link; no accounts.

- **One link to share:** anyone who has it can change the code, unless the page is read only
- **Choose your own address:** opening `/any-name` shows the code there, or starts a new page if nobody has used that
  name. Anyone can guess a name, so add a PIN or use a random link for private code
- **Read only:** the browser that created a page can switch this on under Share. Everyone else still sees changes live but
  cannot edit; the server enforces this
- **Private pages:** the browser that created a page can add a 4-digit PIN, which everyone is then asked for. Three wrong
  PINs block that visitor for 30 minutes. That same browser can reset a forgotten PIN; if its storage is cleared, nobody can
- **Language detection:** after 5 lines the language is picked automatically, unless someone already chose one
- **Read mode:** shows Markdown as a formatted page, updating live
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
- One visitor gets 3 wrong PINs, and all visitors together get 30, before a 30-minute block. Restarting the server clears it
- A page holds up to 500,000 characters; the server stops accepting edits at 5 MB

Behind a proxy, set `CLIENT_IP_HEADER` to the header your host puts the visitor's address in. Otherwise all visitors
share one limit, so three wrong PINs would block everyone. Only use a header that the host always overwrites, because
visitors can fake any other.

## Tests

`npm test` covers simultaneous typing, read-only pages, named and unknown links, cursor data, restarts, expiry, limits and PINs. `npm run typecheck` checks types.

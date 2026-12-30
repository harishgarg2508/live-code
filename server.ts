import { randomBytes } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { Server } from "@hocuspocus/server"
import sirv from "sirv"
import { applyUpdate, encodeStateAsUpdate } from "yjs"

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024
const MAX_NAME_LENGTH = 40
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const ROOM_API = /^\/api\/rooms\/([\w-]+)$/

interface Room {
  view_id: string
  edit_id: string
  state: Uint8Array | null
}

// Link IDs are the only access control, so they must be unguessable.
const newId = () => randomBytes(9).toString("base64url")

export function createServer(dbPath: string): Server {
  const db = new DatabaseSync(dbPath)
  // shortcut: rooms are never deleted, add an expiry before opening this to the public
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (
    view_id TEXT PRIMARY KEY,
    edit_id TEXT NOT NULL UNIQUE,
    state BLOB,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) STRICT`)
  const insertRoom = db.prepare("INSERT INTO rooms (view_id, edit_id) VALUES (?, ?)")
  const findByLink = db.prepare("SELECT * FROM rooms WHERE ? IN (view_id, edit_id)")
  const findByViewId = db.prepare("SELECT * FROM rooms WHERE view_id = ?")
  const saveState = db.prepare("UPDATE rooms SET state = ? WHERE view_id = ?")
  // dev reads files on every request, so a rebuild shows up without a restart.
  const serveStatic = sirv("dist", { single: true, dev: true })

  return new Server({
    quiet: true,
    port: Number(process.env.PORT ?? 4000),
    // Only this computer can connect unless HOST says otherwise.
    address: process.env.HOST ?? "127.0.0.1",
    websocketOptions: { maxPayload: MAX_MESSAGE_BYTES },

    async onRequest({ request, response }) {
      const path = request.url?.split("?")[0] ?? "/"
      const linkId = path.match(ROOM_API)?.[1]

      if (path === "/" && request.method === "GET") {
        const editId = newId()
        insertRoom.run(newId(), editId)
        response.writeHead(302, { Location: `/${editId}`, "Cache-Control": "no-store" }).end()
      } else if (linkId) {
        const room = findByLink.get(linkId) as Room | undefined
        response
          .writeHead(room ? 200 : 404, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify(room ? { viewId: room.view_id, canEdit: linkId === room.edit_id } : { error: "Not found" }))
      } else {
        serveStatic(request, response, () => void response.writeHead(404).end("Not found"))
      }
      // An empty rejection tells Hocuspocus that the request is already handled.
      return Promise.reject()
    },

    // Documents are named by their view ID, which is safe to show viewers. The token is the ID in the visitor's link.
    async onAuthenticate({ documentName, token, connectionConfig }) {
      const room = findByViewId.get(documentName) as Room | undefined
      if (!room || (token !== room.edit_id && token !== room.view_id)) throw new Error("Unknown link")
      connectionConfig.readOnly = token !== room.edit_id
    },

    async onLoadDocument({ documentName, document }) {
      const { state } = findByViewId.get(documentName) as unknown as Room
      if (state) applyUpdate(document, state)
    },

    async onStoreDocument({ documentName, document }) {
      saveState.run(encodeStateAsUpdate(document), documentName)
    },

    // Other visitors' browsers put the colour in a style attribute, so only plain hex colours get through.
    async beforeHandleAwareness({ states }) {
      for (const state of states.values()) {
        if (!state.user) continue
        const { name, color } = state.user
        state.user = {
          name: String(name).slice(0, MAX_NAME_LENGTH),
          color: HEX_COLOR.test(color) ? color : "#888888",
        }
      }
    },

    async onDestroy() {
      db.close()
    },
  })
}

if (import.meta.main) {
  const server = createServer(process.env.DB_PATH ?? "live-code.db")
  await server.listen()
  console.log(`Live Code is running at http://localhost:${server.address.port}`)
}

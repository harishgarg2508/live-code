import { randomBytes } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { type Document, Server } from "@hocuspocus/server"
import sirv from "sirv"
import { applyUpdate, encodeStateAsUpdate } from "yjs"

const HOUR_MS = 60 * 60 * 1000
const EXPIRY_MS = 7 * 24 * HOUR_MS
const MAX_NEW_ROOMS_PER_HOUR = 30
// Well above what the editor's own length limit needs, so only misuse reaches it.
const MAX_ROOM_BYTES = 5 * 1024 * 1024
const MAX_NAME_LENGTH = 40
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const ROOM_API = /^\/api\/rooms\/([^/]+)$/
const CUSTOM_LINK_API = /^\/api\/rooms\/([\w-]+)\/custom-link\/([^/]+)$/
const CUSTOM_LINK = /^[a-z0-9][a-z0-9-]{3,39}$/
// An expired or mistyped random link should say so instead of opening a blank page under that name.
const LOOKS_RANDOM = /^(?=.*[A-Z])[\w-]{12}$/

interface Room {
  view_id: string
  edit_id: string
  custom_id: string | null
  state: Uint8Array | null
}

// Link IDs are the only access control, so they must be unguessable. Custom links trade that for being readable.
const newId = () => randomBytes(9).toString("base64url")

const canEditWith = (room: Room, linkId: string) =>
  linkId === room.edit_id || linkId.toLowerCase() === room.custom_id

// Behind a proxy every visitor shares the proxy's address, so the host must say which header holds the real one.
function visitorAddress(request: IncomingMessage): string {
  const header = process.env.CLIENT_IP_HEADER
  return String((header && request.headers[header.toLowerCase()]) || request.socket.remoteAddress)
}

export function createServer(dbPath: string): Server {
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (
    view_id TEXT PRIMARY KEY,
    edit_id TEXT NOT NULL UNIQUE,
    state BLOB,
    used_at INTEGER NOT NULL
  ) STRICT`)
  // Databases made before custom links existed lack this column.
  const columns = db.prepare("PRAGMA table_info(rooms)").all()
  if (!columns.some(({ name }) => name === "custom_id")) db.exec("ALTER TABLE rooms ADD COLUMN custom_id TEXT")
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS rooms_custom_id ON rooms (custom_id)")
  const insertRoom = db.prepare("INSERT INTO rooms (view_id, edit_id, custom_id, used_at) VALUES (?, ?, ?, ?)")
  const findByLink = db.prepare(
    "SELECT * FROM rooms WHERE view_id = ?1 OR edit_id = ?1 OR custom_id = lower(?1)",
  )
  const findByViewId = db.prepare("SELECT * FROM rooms WHERE view_id = ?")
  const saveCustomId = db.prepare("UPDATE rooms SET custom_id = ? WHERE view_id = ?")
  const saveState = db.prepare("UPDATE rooms SET state = ? WHERE view_id = ?")
  const markUsed = db.prepare("UPDATE rooms SET used_at = ? WHERE view_id = ?")
  const deleteUnusedSince = db.prepare("DELETE FROM rooms WHERE used_at < ?")
  // shortcut: counts are per address and in memory, use a shared store if this ever runs on several servers
  const newRoomsByVisitor = new Map<string, number>()
  const roomBytes = new WeakMap<Document, number>()
  // dev reads files on every request, so a rebuild shows up without a restart.
  const serveStatic = sirv("dist", { single: true, dev: true })

  function cleanUp() {
    newRoomsByVisitor.clear()
    for (const viewId of server.hocuspocus.documents.keys()) markUsed.run(Date.now(), viewId)
    deleteUnusedSince.run(Date.now() - EXPIRY_MS)
  }

  /** Returns the new edit ID, or undefined if this visitor has started too many pages. */
  function createRoom(request: IncomingMessage, customId: string | null): string | undefined {
    const visitor = visitorAddress(request)
    const created = newRoomsByVisitor.get(visitor) ?? 0
    if (created >= MAX_NEW_ROOMS_PER_HOUR) return undefined
    newRoomsByVisitor.set(visitor, created + 1)
    const editId = newId()
    insertRoom.run(newId(), editId, customId, Date.now())
    return editId
  }

  /** Returns the HTTP status. Only the original edit link may do this, so someone who guesses a name can't take it over. */
  function setCustomLink(editId: string, name: string): number {
    const room = findByLink.get(editId) as Room | undefined
    if (room?.edit_id !== editId) return 404
    if (!CUSTOM_LINK.test(name)) return 400
    // Also refuses this page's own view-only link, which would otherwise start allowing edits.
    if (name !== room.custom_id && findByLink.get(name)) return 409
    saveCustomId.run(name, room.view_id)
    return 204
  }

  const server = new Server({
    quiet: true,
    port: Number(process.env.PORT ?? 4000),
    // Only this computer can connect unless HOST says otherwise.
    address: process.env.HOST ?? "127.0.0.1",
    websocketOptions: { maxPayload: MAX_ROOM_BYTES },

    async onRequest({ request, response }) {
      const path = request.url?.split("?")[0] ?? "/"
      const linkId = path.match(ROOM_API)?.[1]
      const customLink = path.match(CUSTOM_LINK_API)

      if (path === "/" && request.method === "GET") {
        const editId = createRoom(request, null)
        if (editId) {
          response.writeHead(302, { Location: `/${editId}`, "Cache-Control": "no-store" }).end()
        } else {
          response
            .writeHead(429, { "Content-Type": "text/plain", "Retry-After": HOUR_MS / 1000 })
            .end("You have started a lot of pages in the last hour. Please try again later.")
        }
      } else if (linkId) {
        const name = linkId.toLowerCase()
        // POST opens the page or creates it, so link previews and crawlers, which only GET, create nothing.
        const isNew =
          request.method === "POST" && !findByLink.get(linkId) && CUSTOM_LINK.test(name) && !LOOKS_RANDOM.test(linkId)
        const isRefused = isNew && !createRoom(request, name)
        const room = findByLink.get(linkId) as Room | undefined
        const body = room && {
          viewId: room.view_id,
          canEdit: canEditWith(room, linkId),
          // The custom link allows editing, so viewers must not learn it.
          ...(linkId === room.edit_id && { isOriginalLink: true, customLink: room.custom_id }),
        }
        response
          .writeHead(body ? 200 : isRefused ? 429 : 404, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify(body ?? { error: "Not found" }))
      } else if (customLink && request.method === "PUT") {
        response.writeHead(setCustomLink(customLink[1], customLink[2])).end()
      } else {
        serveStatic(request, response, () => void response.writeHead(404).end("Not found"))
      }
      // An empty rejection tells Hocuspocus that the request is already handled.
      return Promise.reject()
    },

    // Documents are named by their view ID, which is safe to show viewers. The token is the ID in the visitor's link.
    async onAuthenticate({ documentName, token, connectionConfig }) {
      const room = findByViewId.get(documentName) as Room | undefined
      const canEdit = room !== undefined && canEditWith(room, token)
      if (!canEdit && token !== room?.view_id) throw new Error("Unknown link")
      const document = server.hocuspocus.documents.get(documentName)
      const isFull = document !== undefined && (roomBytes.get(document) ?? 0) > MAX_ROOM_BYTES
      connectionConfig.readOnly = !canEdit || isFull
    },

    async onLoadDocument({ documentName, document }) {
      const { state } = findByViewId.get(documentName) as unknown as Room
      markUsed.run(Date.now(), documentName)
      if (state) applyUpdate(document, state)
      roomBytes.set(document, state?.byteLength ?? 0)
    },

    async onChange({ document, update }) {
      let bytes = (roomBytes.get(document) ?? 0) + update.byteLength
      // The running total overcounts deleted text, so measure properly before acting on it.
      if (bytes > MAX_ROOM_BYTES) bytes = encodeStateAsUpdate(document).byteLength
      roomBytes.set(document, bytes)
      if (bytes > MAX_ROOM_BYTES) document.getConnections().forEach((connection) => (connection.readOnly = true))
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
      clearInterval(cleanUpTimer)
      db.close()
    },
  })

  cleanUp()
  const cleanUpTimer = setInterval(cleanUp, HOUR_MS)
  return server
}

if (import.meta.main) {
  const server = createServer(process.env.DB_PATH ?? "live-code.db")
  await server.listen()
  console.log(`Live Code is running at http://localhost:${server.address.port}`)
}

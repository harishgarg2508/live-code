import { createHmac, randomBytes, scrypt } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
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
const SETTINGS_API = /^\/api\/rooms\/([\w-]+)\/(unlock|pin|read-only)$/
const PAGE_NAME = /^[a-z0-9][a-z0-9-]{3,39}$/
// An expired or mistyped random link should say so instead of opening a blank page under that name.
const LOOKS_RANDOM = /^(?=.*[A-Z])[\w-]{12}$/
const PIN = /^\d{4}$/
const PIN_BLOCK_MS = 30 * 60 * 1000
const MAX_WRONG_PINS = 3
// Someone can keep changing address to get more tries, so all wrong PINs for a page also count together.
const MAX_WRONG_PINS_PER_ROOM = 30

interface Room {
  /** Names the synced document. It opens nothing by itself. */
  view_id: string
  edit_id: string
  /** The name typed in the address bar, if the page was created that way. */
  custom_id: string | null
  /** Known only to the browser that created the page, which may change its settings. */
  owner_token: string | null
  /** "salt:hash", or null if the page isn't private. */
  pin_hash: string | null
  /** 1 if only the owner may edit. */
  read_only: number | null
  state: Uint8Array | null
}

// Link IDs are the only access control, so they must be unguessable. Pages named in the address bar trade that for being readable.
const newId = () => randomBytes(9).toString("base64url")

const opensWith = (room: Room, linkId: string) =>
  linkId === room.edit_id || linkId.toLowerCase() === room.custom_id

const scryptAsync = promisify(scrypt) as (pin: string, salt: string, bytes: number) => Promise<Buffer>

async function hashPin(pin: string, salt = randomBytes(16).toString("hex")): Promise<string> {
  return `${salt}:${(await scryptAsync(pin, salt, 32)).toString("hex")}`
}

// Proof of having entered the PIN. It survives a restart and stops working when the PIN changes.
const passFor = ({ pin_hash, view_id }: Room) =>
  pin_hash ? createHmac("sha256", pin_hash).update(view_id).digest("base64url") : ""

const isOwner = (room: Room, ownerToken: unknown) => room.owner_token !== null && ownerToken === room.owner_token

const isUnlocked = (room: Room, pass: unknown) => !room.pin_hash || pass === passFor(room)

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
  // Databases made by earlier versions lack these columns.
  const existing = db.prepare("PRAGMA table_info(rooms)").all().map(({ name }) => name)
  for (const column of ["custom_id TEXT", "owner_token TEXT", "pin_hash TEXT", "read_only INTEGER"]) {
    if (!existing.includes(column.split(" ")[0])) db.exec(`ALTER TABLE rooms ADD COLUMN ${column}`)
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS rooms_custom_id ON rooms (custom_id)")
  const insertRoom = db.prepare("INSERT INTO rooms (view_id, edit_id, custom_id, used_at) VALUES (?, ?, ?, ?)")
  const findByLink = db.prepare("SELECT * FROM rooms WHERE edit_id = ?1 OR custom_id = lower(?1)")
  const findByViewId = db.prepare("SELECT * FROM rooms WHERE view_id = ?")
  const saveOwnerToken = db.prepare("UPDATE rooms SET owner_token = ? WHERE view_id = ?")
  const saveReadOnly = db.prepare("UPDATE rooms SET read_only = ? WHERE view_id = ?")
  const savePinHash = db.prepare("UPDATE rooms SET pin_hash = ? WHERE view_id = ?")
  const saveState = db.prepare("UPDATE rooms SET state = ? WHERE view_id = ?")
  const markUsed = db.prepare("UPDATE rooms SET used_at = ? WHERE view_id = ?")
  const deleteUnusedSince = db.prepare("DELETE FROM rooms WHERE used_at < ?")
  // shortcut: counts are per address and in memory, use a shared store if this ever runs on several servers
  const newRoomsByVisitor = new Map<string, number>()
  const wrongPins = new Map<string, { count: number; until: number }>()
  const roomBytes = new WeakMap<Document, number>()
  // dev reads files on every request, so a rebuild shows up without a restart.
  const serveStatic = sirv("dist", { single: true, dev: true })

  function cleanUp() {
    newRoomsByVisitor.clear()
    for (const [key, { until }] of wrongPins) if (until <= Date.now()) wrongPins.delete(key)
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

  const countWrongPins = (key: string) => {
    const entry = wrongPins.get(key)
    return entry && entry.until > Date.now() ? entry.count : 0
  }

  async function unlock(room: Room, visitor: string, pin: string): Promise<[status: number, body: object]> {
    if (!room.pin_hash) return [200, { pass: "" }]
    if (!PIN.test(pin)) return [400, {}]
    const visitorKey = `${room.view_id} ${visitor}`
    const limits = [[visitorKey, MAX_WRONG_PINS], [room.view_id, MAX_WRONG_PINS_PER_ROOM]] as const
    const blocked = limits.find(([key, limit]) => countWrongPins(key) >= limit)
    if (blocked) return [429, { minutes: Math.ceil((wrongPins.get(blocked[0])!.until - Date.now()) / 60_000) }]

    // Counted before the slow check, so many guesses sent at once can't slip past the limit.
    for (const [key] of limits) {
      wrongPins.set(key, { count: countWrongPins(key) + 1, until: Date.now() + PIN_BLOCK_MS })
    }
    if ((await hashPin(pin, room.pin_hash.split(":")[0])) !== room.pin_hash) {
      const triesLeft = Math.max(0, MAX_WRONG_PINS - countWrongPins(visitorKey))
      return triesLeft ? [403, { triesLeft }] : [429, { minutes: PIN_BLOCK_MS / 60_000 }]
    }
    wrongPins.delete(visitorKey)
    const roomEntry = wrongPins.get(room.view_id)
    if (roomEntry) wrongPins.set(room.view_id, { ...roomEntry, count: roomEntry.count - 1 })
    return [200, { pass: passFor(room) }]
  }

  /** An empty PIN makes the page public again. */
  async function setPin(room: Room, pin: string): Promise<[status: number, body: object]> {
    if (pin && !PIN.test(pin)) return [400, {}]
    const pin_hash = pin ? await hashPin(pin) : null
    savePinHash.run(pin_hash, room.view_id)
    // Everyone who has the page open must now enter the new PIN.
    if (pin_hash) server.hocuspocus.closeConnections(room.view_id)
    return [200, { pass: passFor({ ...room, pin_hash }) }]
  }

  function setReadOnly(room: Room, readOnly: boolean) {
    saveReadOnly.run(readOnly ? 1 : 0, room.view_id)
    // Everyone reconnects, and is then let in with the new rights.
    server.hocuspocus.closeConnections(room.view_id)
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
      const setting = path.match(SETTINGS_API)
      const pass = request.headers["x-pass"]
      const sendJson = (status: number, body: object) =>
        response
          .writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify(body))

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
          request.method === "POST" && !findByLink.get(linkId) && PAGE_NAME.test(name) && !LOOKS_RANDOM.test(linkId)
        const isRefused = isNew && !createRoom(request, name)
        const room = findByLink.get(linkId) as Room | undefined
        if (!room) {
          sendJson(isRefused ? 429 : 404, { error: "Not found" })
        } else if (!isUnlocked(room, pass)) {
          sendJson(401, { viewId: room.view_id })
        } else {
          // The first browser to open a page is the one that created it.
          const ownerToken = request.method === "POST" && !room.owner_token ? newId() : undefined
          if (ownerToken) saveOwnerToken.run(ownerToken, room.view_id)
          sendJson(200, {
            viewId: room.view_id,
            ownerToken,
            ...(room.pin_hash && { isPrivate: true }),
            ...(room.read_only && { isReadOnly: true }),
          })
        }
      } else if (setting && request.method === "PUT") {
        // PINs and tokens travel in headers, because addresses end up in logs and history.
        const room = findByLink.get(setting[1]) as Room | undefined
        const pin = String(request.headers["x-pin"] ?? "")
        if (!room) {
          sendJson(404, {})
        } else if (setting[2] === "unlock") {
          sendJson(...(await unlock(room, visitorAddress(request), pin)))
        } else if (!isOwner(room, request.headers["x-owner-token"])) {
          sendJson(403, {})
        } else if (setting[2] === "pin") {
          sendJson(...(await setPin(room, pin)))
        } else {
          setReadOnly(room, request.headers["x-read-only"] === "true")
          sendJson(200, {})
        }
      } else {
        serveStatic(request, response, () => void response.writeHead(404).end("Not found"))
      }
      // An empty rejection tells Hocuspocus that the request is already handled.
      return Promise.reject()
    },

    // The token is the ID in the visitor's link, the pass if the page is private, and the owner token if they have it.
    async onAuthenticate({ documentName, token, connectionConfig }) {
      const room = findByViewId.get(documentName) as Room | undefined
      const [linkId, pass, ownerToken] = token.split(" ")
      if (!room || !opensWith(room, linkId)) throw new Error("Unknown link")
      if (!isUnlocked(room, pass)) throw new Error("PIN needed")
      const document = server.hocuspocus.documents.get(documentName)
      const isFull = document !== undefined && (roomBytes.get(document) ?? 0) > MAX_ROOM_BYTES
      connectionConfig.readOnly = isFull || (room.read_only === 1 && !isOwner(room, ownerToken))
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

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, before, mock, test } from "node:test"
import { HocuspocusProvider } from "@hocuspocus/provider"
import type { Server } from "@hocuspocus/server"
import { createServer } from "./server.ts"

const TIMEOUT_MS = 5000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const folder = mkdtempSync(join(tmpdir(), "live-code-"))
const dbPath = join(folder, "test.db")
const open: HocuspocusProvider[] = []
let server: Server

const origin = () => `localhost:${server.address.port}`

async function start() {
  server = createServer(dbPath)
  server.configuration.port = 0 // any free port
  await server.listen()
}

async function restart() {
  await server.destroy()
  await start()
}

const roomStatus = async (id: string) => (await fetch(`http://${origin()}/api/rooms/${id}`)).status

const openPage = (name: string, headers = {}) =>
  fetch(`http://${origin()}/api/rooms/${name}`, { method: "POST", headers })

const setCustomLink = async (editId: string, name: string) =>
  (await fetch(`http://${origin()}/api/rooms/${editId}/custom-link/${name}`, { method: "PUT" })).status

function setLastUsed(viewId: string, daysAgo: number) {
  const db = new DatabaseSync(dbPath)
  db.prepare("UPDATE rooms SET used_at = ? WHERE view_id = ?").run(Date.now() - daysAgo * DAY_MS, viewId)
  db.close()
}

async function newRoom() {
  const response = await fetch(`http://${origin()}/`, { redirect: "manual" })
  const editId = response.headers.get("location")!.slice(1)
  const { viewId } = await (await fetch(`http://${origin()}/api/rooms/${editId}`)).json()
  return { editId, viewId }
}

function connect(viewId: string, token: string) {
  const provider = new HocuspocusProvider({ url: `ws://${origin()}`, name: viewId, token })
  open.push(provider)
  return { provider, text: provider.document.getText("code") }
}

async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + TIMEOUT_MS
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function connectSynced(viewId: string, token: string) {
  const client = connect(viewId, token)
  await until(() => client.provider.isSynced, "sync")
  return client
}

before(start)
after(async () => {
  open.forEach((provider) => provider.destroy())
  await server.destroy()
  rmSync(folder, { recursive: true })
})

test("two people typing at the same time both keep their text", async () => {
  const { editId, viewId } = await newRoom()
  const alice = await connectSynced(viewId, editId)
  const bob = await connectSynced(viewId, editId)

  for (let i = 0; i < 50; i++) {
    alice.text.insert(0, "a")
    bob.text.insert(bob.text.length, "b")
  }

  await until(() => alice.text.length === 100 && bob.text.length === 100, "both sides to have all the text")
  assert.equal(alice.text.toString(), bob.text.toString())
})

test("a view-only link sees live changes but cannot make any", async () => {
  const { editId, viewId } = await newRoom()
  const editor = await connectSynced(viewId, editId)
  const viewer = await connectSynced(viewId, viewId)

  viewer.text.insert(0, "hacked")
  editor.text.insert(0, "\tconst a = 1  \n\n")

  await until(() => viewer.text.toString().includes("const a"), "the viewer to see the edit")
  const later = await connectSynced(viewId, editId)
  assert.equal(later.text.toString(), "\tconst a = 1  \n\n")
  assert.equal(editor.text.toString(), "\tconst a = 1  \n\n")
})

test("the view-only link never reveals the edit link", async () => {
  const { editId, viewId } = await newRoom()
  const body = await (await fetch(`http://${origin()}/api/rooms/${viewId}`)).text()
  assert.deepEqual(JSON.parse(body), { viewId, canEdit: false })
  assert.ok(!body.includes(editId))
})

test("a custom link opens the same code for editing", async () => {
  const { editId, viewId } = await newRoom()
  assert.equal(await setCustomLink(editId, "my-class"), 204)

  const room = await (await fetch(`http://${origin()}/api/rooms/My-Class`)).json()
  assert.deepEqual(room, { viewId, canEdit: true })
  const original = await connectSynced(viewId, editId)
  const custom = await connectSynced(viewId, "My-Class")
  custom.text.insert(0, "typed through the custom link")
  await until(() => original.text.length > 0, "the edit to arrive")

  assert.equal(await setCustomLink(editId, "new-name"), 204)
  assert.equal(await roomStatus("my-class"), 404)
})

test("viewers never learn the custom link, and only the original link can change it", async () => {
  const { editId, viewId } = await newRoom()
  await setCustomLink(editId, "secret-name")

  assert.ok(!(await (await fetch(`http://${origin()}/api/rooms/${viewId}`)).text()).includes("secret-name"))
  assert.equal(await setCustomLink(viewId, "taken-over"), 404)
  assert.equal(await setCustomLink("secret-name", "taken-over"), 404)
  assert.equal(await setCustomLink(editId, "secret-name"), 204)
})

test("a custom link must be valid and not already in use", async () => {
  const [mine, other] = [await newRoom(), await newRoom()]
  await setCustomLink(other.editId, "in-use")
  assert.equal(await setCustomLink(mine.editId, "in-use"), 409)
  for (const name of ["abc", "-abcd", "Has-Capitals", "a".repeat(41), "sp%20ace", "dots.dots"]) {
    assert.equal(await setCustomLink(mine.editId, name), 400, name)
  }
})

test("a custom link can't take over an existing link, including the page's own view-only link", async () => {
  const mine = await newRoom()
  const db = new DatabaseSync(dbPath)
  db.prepare("INSERT INTO rooms (view_id, edit_id, used_at) VALUES ('other-view', 'other-edit', ?)").run(Date.now())
  db.close()

  assert.equal(await setCustomLink(mine.editId, "other-view"), 409)
  assert.equal(await setCustomLink(mine.editId, "other-edit"), 409)
  assert.equal(await setCustomLink("other-edit", "other-view"), 409)
})

test("opening an unused name creates a page, and opening it again shows the same code", async () => {
  const first = await (await openPage("Fresh-Name")).json()
  assert.equal(first.canEdit, true)
  const writer = await connectSynced(first.viewId, "Fresh-Name")
  writer.text.insert(0, "kept")

  assert.deepEqual(await (await openPage("fresh-name")).json(), first)
  const reader = await connectSynced(first.viewId, "fresh-name")
  await until(() => reader.text.toString() === "kept", "the code")
})

test("opening an existing link never creates or changes a page", async () => {
  const { editId, viewId } = await newRoom()
  assert.equal((await (await openPage(editId)).json()).isOriginalLink, true)
  assert.deepEqual(await (await openPage(viewId)).json(), { viewId, canEdit: false })
})

test("invalid names, expired random links and crawlers create nothing", async () => {
  for (const name of ["abc", "my%20class", "caf%C3%A9", "a".repeat(41), "3s9iOdl9BNVv"]) {
    assert.equal((await openPage(name)).status, 404, name)
  }
  assert.equal(await roomStatus("only-looked-at"), 404)
  assert.equal(await roomStatus("only-looked-at"), 404)
})

test("databases made before custom links keep their code", async () => {
  const oldPath = join(folder, "old.db")
  const db = new DatabaseSync(oldPath)
  db.exec("CREATE TABLE rooms (view_id TEXT PRIMARY KEY, edit_id TEXT NOT NULL UNIQUE, state BLOB, used_at INTEGER NOT NULL) STRICT")
  db.prepare("INSERT INTO rooms VALUES ('view', 'edit', NULL, ?)").run(Date.now())
  db.close()

  await createServer(oldPath).destroy()

  const upgraded = new DatabaseSync(oldPath)
  assert.equal(upgraded.prepare("SELECT edit_id, custom_id FROM rooms").get()?.edit_id, "edit")
  upgraded.close()
})

test("unknown links are refused", async () => {
  const { viewId } = await newRoom()
  assert.equal((await fetch(`http://${origin()}/api/rooms/nope`)).status, 404)
  for (const [name, token] of [["nope", "nope"], [viewId, "wrong"]]) {
    let refused = false
    connect(name, token).provider.on("authenticationFailed", () => (refused = true))
    await until(() => refused, "the connection to be refused")
  }
})

test("cursor details are cleaned before other people receive them", async () => {
  const { editId, viewId } = await newRoom()
  const alice = await connectSynced(viewId, editId)
  const bob = await connectSynced(viewId, editId)
  alice.provider.setAwarenessField("user", { name: "x".repeat(500), color: "red;background:url(//evil)", colorLight: "bad" })

  const seen = () => bob.provider.awareness!.getStates().get(alice.provider.document.clientID)?.user
  await until(() => Boolean(seen()), "Alice's cursor")
  assert.deepEqual(seen(), { name: "x".repeat(40), color: "#888888" })
})

test("code survives a server restart", async () => {
  const { editId, viewId } = await newRoom()
  const { provider, text } = await connectSynced(viewId, editId)
  text.insert(0, "still here")
  await until(() => !provider.hasUnsyncedChanges, "the server to have the text")
  provider.destroy()

  await restart()

  assert.equal((await connectSynced(viewId, editId)).text.toString(), "still here")
})

test("code is deleted 7 days after it was last opened", async () => {
  const [old, recent] = [await newRoom(), await newRoom()]
  setLastUsed(old.viewId, 7.1)
  setLastUsed(recent.viewId, 6.9)

  await restart()

  assert.equal(await roomStatus(old.editId), 404)
  assert.equal(await roomStatus(recent.editId), 200)
})

test("the hourly clean-up spares code that someone still has open", async () => {
  // Each server must start and stop under the same clock, or its timer is never cancelled.
  await server.destroy()
  mock.timers.enable({ apis: ["setInterval"] })
  await start()
  try {
    const [closed, inUse] = [await newRoom(), await newRoom()]
    await connectSynced(inUse.viewId, inUse.editId)
    setLastUsed(closed.viewId, 8)
    setLastUsed(inUse.viewId, 8)

    mock.timers.tick(HOUR_MS)

    assert.equal(await roomStatus(closed.editId), 404)
    assert.equal(await roomStatus(inUse.editId), 200)
  } finally {
    await server.destroy()
    mock.timers.reset()
    await start()
  }
})

test("one visitor can start 30 pages an hour, without affecting others", async () => {
  process.env.CLIENT_IP_HEADER = "X-Test-Ip"
  try {
    await restart()
    const create = async (ip: string) =>
      (await fetch(`http://${origin()}/`, { redirect: "manual", headers: { "x-test-ip": ip } })).status
    for (let i = 0; i < 30; i++) assert.equal(await create("1.1.1.1"), 302)
    assert.equal(await create("1.1.1.1"), 429)
    assert.equal(await create("2.2.2.2"), 302)
    assert.equal((await openPage("one-too-many", { "x-test-ip": "1.1.1.1" })).status, 429)
    assert.equal((await openPage("one-too-many", { "x-test-ip": "2.2.2.2" })).status, 200)
    assert.equal((await openPage("one-too-many", { "x-test-ip": "1.1.1.1" })).status, 200)
  } finally {
    delete process.env.CLIENT_IP_HEADER
  }
})

test("a page over 5 MB stops accepting edits but stays readable", async () => {
  await restart()
  const { editId, viewId } = await newRoom()
  const writer = await connectSynced(viewId, editId)
  const chunk = "x".repeat(2 * 1024 * 1024)
  for (let i = 0; i < 3; i++) writer.text.insert(0, chunk)
  const reader = await connectSynced(viewId, editId)
  await until(() => reader.text.length === 3 * chunk.length, "the large text")

  writer.text.insert(0, "more")
  reader.text.insert(0, "more")
  await new Promise((resolve) => setTimeout(resolve, 200))

  const later = await connectSynced(viewId, viewId)
  assert.equal(later.text.length, 3 * chunk.length)
})

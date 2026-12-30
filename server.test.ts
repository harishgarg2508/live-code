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

const putPin = (action: "pin" | "unlock", link: string, pin: string, headers = {}) =>
  fetch(`http://${origin()}/api/rooms/${link}/${action}`, { method: "PUT", headers: { "x-pin": pin, ...headers } })

const putReadOnly = (link: string, readOnly: boolean, ownerToken = "") =>
  fetch(`http://${origin()}/api/rooms/${link}/read-only`, {
    method: "PUT",
    headers: { "x-read-only": String(readOnly), "x-owner-token": ownerToken },
  })

/** A page that only its owner can edit. */
async function newReadOnlyRoom() {
  const room = await newRoom()
  const { ownerToken } = await (await openPage(room.editId)).json()
  await putReadOnly(room.editId, true, ownerToken)
  return { ...room, ownerToken }
}

/** A page made private with the PIN 1234. */
async function newPrivateRoom() {
  const room = await newRoom()
  const { ownerToken } = await (await openPage(room.editId)).json()
  const { pass } = await (await putPin("pin", room.editId, "1234", { "x-owner-token": ownerToken })).json()
  return { ...room, ownerToken, pass }
}

const openPage = (name: string, headers = {}) =>
  fetch(`http://${origin()}/api/rooms/${name}`, { method: "POST", headers })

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

test("on a read-only page visitors see live changes but only the owner can make any", async () => {
  const { editId, viewId, ownerToken } = await newReadOnlyRoom()
  const owner = await connectSynced(viewId, `${editId}  ${ownerToken}`)
  const reader = await connectSynced(viewId, editId)
  const cheat = await connectSynced(viewId, `${editId}  wrong-token`)
  assert.equal(reader.provider.authorizedScope, "readonly")

  reader.text.insert(0, "hacked")
  cheat.text.insert(0, "hacked")
  owner.text.insert(0, "\tconst a = 1  \n\n")

  await until(() => reader.text.toString().includes("const a"), "the reader to see the edit")
  const later = await connectSynced(viewId, editId)
  assert.equal(later.text.toString(), "\tconst a = 1  \n\n")
  assert.equal(owner.text.toString(), "\tconst a = 1  \n\n")
})

test("only the owner can switch read-only, and it applies to people already there", async () => {
  const { editId, viewId } = await newRoom()
  const { ownerToken } = await (await openPage(editId)).json()
  const guest = await connectSynced(viewId, editId)
  assert.equal((await putReadOnly(editId, true)).status, 403)
  assert.equal((await putReadOnly(editId, true, "wrong")).status, 403)
  assert.equal((await openPage(editId).then((response) => response.json())).isReadOnly, undefined)

  assert.equal((await putReadOnly(editId, true, ownerToken)).status, 200)
  assert.equal((await openPage(editId).then((response) => response.json())).isReadOnly, true)
  await until(() => !guest.provider.isAuthenticated, "the guest to be reconnected")
  guest.text.insert(0, "too late")
  const reader = await connectSynced(viewId, editId)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(reader.text.toString(), "")

  await putReadOnly(editId, false, ownerToken)
  assert.equal((await connectSynced(viewId, editId)).provider.authorizedScope, "read-write")
})

test("the document's name is not a link", async () => {
  const { viewId } = await newRoom()
  assert.equal((await openPage(viewId)).status, 404)
  let refused = false
  connect(viewId, viewId).provider.on("authenticationFailed", () => (refused = true))
  await until(() => refused, "the connection to be refused")
})

test("opening an unused name creates a page, and opening it again shows the same code", async () => {
  const first = await (await openPage("Fresh-Name")).json()
  const writer = await connectSynced(first.viewId, "Fresh-Name")
  writer.text.insert(0, "kept")

  assert.deepEqual(await (await openPage("fresh-name")).json(), { viewId: first.viewId })
  const reader = await connectSynced(first.viewId, "fresh-name")
  await until(() => reader.text.toString() === "kept", "the code")
})

test("opening an existing link never creates or changes a page", async () => {
  const { editId, viewId } = await newRoom()
  assert.equal((await (await openPage(editId)).json()).viewId, viewId)
})

test("invalid names, expired random links and crawlers create nothing", async () => {
  for (const name of ["abc", "my%20class", "caf%C3%A9", "a".repeat(41), "3s9iOdl9BNVv"]) {
    assert.equal((await openPage(name)).status, 404, name)
  }
  assert.equal(await roomStatus("only-looked-at"), 404)
  assert.equal(await roomStatus("only-looked-at"), 404)
})

test("databases made by earlier versions keep their code", async () => {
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

  const later = await connectSynced(viewId, editId)
  assert.equal(later.text.length, 3 * chunk.length)
})

test("a private page is closed to everyone until the PIN is entered", async () => {
  const { editId, viewId, ownerToken } = await newPrivateRoom()
  const response = await openPage(editId)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { viewId })
  // Read-only pages ask for the PIN too, and so does the owner's browser.
  await putReadOnly(editId, true, ownerToken)
  for (const token of [editId, `${editId}  ${ownerToken}`]) {
    let refused = false
    connect(viewId, token).provider.on("authenticationFailed", () => (refused = true))
    await until(() => refused, "the connection to be refused")
  }

  const { pass } = await (await putPin("unlock", editId, "1234")).json()
  assert.equal((await openPage(editId, { "x-pass": pass })).status, 200)
  await connectSynced(viewId, `${editId} ${pass}`)
})

test("a reader with the PIN still can't edit a read-only page", async () => {
  const { editId, viewId, pass, ownerToken } = await newPrivateRoom()
  await putReadOnly(editId, true, ownerToken)
  const viewer = await connectSynced(viewId, `${editId} ${pass}`)
  const editor = await connectSynced(viewId, `${editId} ${pass} ${ownerToken}`)
  viewer.text.insert(0, "nope")
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(editor.text.toString(), "")
})

test("three wrong PINs block that visitor for 30 minutes, but not others", async () => {
  process.env.CLIENT_IP_HEADER = "X-Test-Ip"
  mock.timers.enable({ apis: ["Date"], now: Date.now() })
  try {
    const { editId } = await newPrivateRoom()
    const guess = async (pin: string, ip: string) => {
      const response = await putPin("unlock", editId, pin, { "x-test-ip": ip })
      return [response.status, await response.json()]
    }
    assert.deepEqual(await guess("0000", "1.1.1.1"), [403, { triesLeft: 2 }])
    assert.deepEqual(await guess("0001", "1.1.1.1"), [403, { triesLeft: 1 }])
    assert.deepEqual(await guess("0002", "1.1.1.1"), [429, { minutes: 30 }])
    assert.equal((await guess("1234", "1.1.1.1"))[0], 429, "even the right PIN is refused while blocked")
    assert.equal((await guess("1234", "2.2.2.2"))[0], 200)

    mock.timers.tick(29 * 60 * 1000)
    assert.deepEqual(await guess("1234", "1.1.1.1"), [429, { minutes: 1 }])
    mock.timers.tick(60 * 1000)
    assert.equal((await guess("1234", "1.1.1.1"))[0], 200)
  } finally {
    mock.timers.reset()
    delete process.env.CLIENT_IP_HEADER
  }
})

test("guessing in parallel or from many addresses doesn't get round the limits", async () => {
  process.env.CLIENT_IP_HEADER = "X-Test-Ip"
  try {
    const { editId } = await newPrivateRoom()
    const guess = async (ip: string) => (await putPin("unlock", editId, "0000", { "x-test-ip": ip })).status
    const parallel = await Promise.all(Array.from({ length: 10 }, () => guess("1.1.1.1")))
    assert.equal(parallel.filter((status) => status === 403).length <= 2, true)

    await Promise.all(Array.from({ length: 27 }, (_, i) => guess(`2.2.2.${i}`)))
    assert.equal(await guess("3.3.3.3"), 429)
  } finally {
    delete process.env.CLIENT_IP_HEADER
  }
})

test("only the browser that created the page can set, reset or remove the PIN", async () => {
  const { editId, viewId, ownerToken, pass } = await newPrivateRoom()
  const reopened = await (await openPage(editId, { "x-pass": pass })).json()
  assert.equal(reopened.ownerToken, undefined, "the token is given out once")
  assert.equal((await putPin("pin", editId, "9999")).status, 403)
  assert.equal((await putPin("pin", editId, "9999", { "x-owner-token": "wrong" })).status, 403)
  assert.equal((await putPin("pin", editId, "12a4", { "x-owner-token": ownerToken })).status, 400)

  assert.equal((await putPin("pin", editId, "5678", { "x-owner-token": ownerToken })).status, 200)
  assert.equal((await openPage(editId, { "x-pass": pass })).status, 401, "the old PIN's pass stops working")
  assert.equal((await putPin("pin", editId, "", { "x-owner-token": ownerToken })).status, 200)
  assert.equal((await openPage(editId)).status, 200)
})

test("setting a PIN cuts off people who already have the page open", async () => {
  const { editId, viewId } = await newRoom()
  const { ownerToken } = await (await openPage(editId)).json()
  const guest = await connectSynced(viewId, editId)

  const { pass } = await (await putPin("pin", editId, "1234", { "x-owner-token": ownerToken })).json()
  await until(() => !guest.provider.isAuthenticated, "the guest to be cut off")
  guest.text.insert(0, "still here?")
  const owner = await connectSynced(viewId, `${editId} ${pass}`)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(owner.text.toString(), "")
})

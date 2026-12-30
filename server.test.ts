import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { HocuspocusProvider } from "@hocuspocus/provider"
import type { Server } from "@hocuspocus/server"
import { createServer } from "./server.ts"

const TIMEOUT_MS = 5000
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

  await server.destroy()
  await start()

  assert.equal((await connectSynced(viewId, editId)).text.toString(), "still here")
})

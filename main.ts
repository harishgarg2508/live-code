import { indentWithTab } from "@codemirror/commands"
import { LanguageDescription } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { Compartment, EditorState, Prec } from "@codemirror/state"
import { oneDark } from "@codemirror/theme-one-dark"
import { keymap, placeholder } from "@codemirror/view"
import { HocuspocusProvider } from "@hocuspocus/provider"
import { basicSetup, EditorView } from "codemirror"
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next"
import { UndoManager } from "yjs"

const PLAIN_TEXT = "Plain text"
const COPIED_MS = 1500
const REVOKE_DELAY_MS = 60_000
const MAX_CODE_LENGTH = 500_000
const COLORS = ["#e5c07b", "#61afef", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#f5f5f5"]
const STATUS_TEXT = { connected: "Live", connecting: "Connecting…", disconnected: "Offline, reconnecting…" }

// Languages whose first listed ending isn't the usual one
const USUAL_EXTENSIONS: Record<string, string> = { Python: "py", LaTeX: "tex" }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function showProblem(title: string, detail: string) {
  $("problem-title").textContent = title
  $("problem-detail").textContent = detail
  $("problem").hidden = false
  $("toolbar").hidden = true
  $("editor").hidden = true
}

const showMissing = () =>
  showProblem(
    "This link doesn't work",
    "Check that you copied the whole address. Code is deleted 7 days after it was last opened. To choose your own address, use 4 to 40 letters, numbers and dashes.",
  )

function onCopy(id: string, getText: () => string) {
  const button = $<HTMLButtonElement>(id)
  const label = button.textContent
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText())
      button.textContent = "Copied"
    } catch (error) {
      console.error("Copy failed:", error)
      button.textContent = "Couldn't copy"
    }
    setTimeout(() => (button.textContent = label), COPIED_MS)
  })
}

function fileExtension(language: string): string {
  const listed = languages.find(({ name }) => name === language)?.extensions[0]
  return USUAL_EXTENSIONS[language] ?? listed ?? (language.includes("SQL") ? "sql" : "txt")
}

function download(fileName: string, text: string) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }))
  link.download = fileName
  link.click()
  // Safari can cancel the download if the address is revoked right away.
  setTimeout(() => URL.revokeObjectURL(link.href), REVOKE_DELAY_MS)
}

function setUpCustomLink(linkId: string, current: string | null, onSaved: (name: string) => void) {
  const dialog = $<HTMLDialogElement>("custom-link-dialog")
  const input = $<HTMLInputElement>("custom-link-name")
  const result = $("custom-link-result")
  $("custom-link-prefix").textContent = `${location.host}/`
  input.value = current ?? ""
  $("custom-link").hidden = false
  $("custom-link").addEventListener("click", () => {
    result.textContent = ""
    dialog.showModal()
  })
  $("custom-link-close").addEventListener("click", () => dialog.close())
  $("custom-link-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const name = input.value.toLowerCase()
    try {
      const { ok, status } = await fetch(`/api/rooms/${linkId}/custom-link/${name}`, { method: "PUT" })
      if (ok) {
        onSaved(name)
        result.textContent = `Saved. ${location.origin}/${name} now opens this code.`
      } else {
        result.textContent = status === 409 ? "That name is already taken. Try another." : "That name can't be used."
      }
    } catch (error) {
      console.error("Could not save the custom link:", error)
      result.textContent = "Couldn't reach the server. Try again."
    }
  })
}

interface RoomInfo {
  viewId: string
  canEdit: boolean
  isOriginalLink?: boolean
  customLink?: string | null
}

function openEditor(linkId: string, { viewId, canEdit, isOriginalLink, customLink }: RoomInfo) {
  let editLink = customLink ?? linkId
  const provider = new HocuspocusProvider({
    url: location.origin.replace(/^http/, "ws"),
    name: viewId,
    token: linkId,
    onStatus: ({ status }) => ($("status").textContent = STATUS_TEXT[status]),
    onAuthenticationFailed: showMissing,
  })
  const socket = provider.configuration.websocketProvider
  // A dead connection can look open for 40 seconds, so check it as soon as the browser notices a network change.
  const reconnectNow = () => {
    // Announce the close ourselves: a real close() waits for an answer that a dead connection never gets.
    socket.webSocket?.dispatchEvent(new CloseEvent("close", { reason: "network changed" }))
    socket.connect()
  }
  addEventListener("offline", reconnectNow)
  addEventListener("online", reconnectNow)
  const awareness = provider.awareness!
  const code = provider.document.getText("code")
  const settings = provider.document.getMap<string>("settings")
  const language = new Compartment()

  const view = new EditorView({
    parent: $("editor"),
    extensions: [
      // Before basicSetup, whose own undo would also undo other people's typing.
      Prec.high(keymap.of(yUndoManagerKeymap)),
      basicSetup,
      keymap.of([indentWithTab]),
      oneDark,
      language.of([]),
      EditorState.readOnly.of(!canEdit),
      placeholder(
        !canEdit
          ? "Nothing here yet."
          : isOriginalLink
            ? "Type or paste code. It is deleted 7 days after it was last opened."
            : "Type or paste code. Anyone who types this address can read and change it. It is deleted 7 days after it was last opened.",
      ),
      // Only this person's own input is blocked: refusing other people's edits would put the editor out of sync.
      EditorState.changeFilter.of((change) => {
        const isTooLong = change.isUserEvent("input") && change.newDoc.length > MAX_CODE_LENGTH
        $("too-long").hidden = !isTooLong
        return !isTooLong
      }),
      EditorView.contentAttributes.of({ "aria-label": "Code" }),
      yCollab(code, awareness, { undoManager: new UndoManager(code) }),
    ],
  })

  const picker = $<HTMLSelectElement>("language")
  const names = languages.map(({ name }) => name).sort((a, b) => a.localeCompare(b))
  picker.append(...[PLAIN_TEXT, ...names].map((name) => new Option(name)))
  picker.disabled = !canEdit
  picker.addEventListener("change", () => settings.set("language", picker.value))
  settings.observe(async () => {
    const name = settings.get("language") ?? PLAIN_TEXT
    picker.value = name
    const support = await LanguageDescription.matchLanguageName(languages, name, false)?.load()
    // Someone may have picked another language while this one was loading.
    if (name === settings.get("language")) view.dispatch({ effects: language.reconfigure(support ?? []) })
  })

  provider.on("synced", () => {
    if (awareness.getLocalState()?.user) return
    const taken = [...awareness.getStates().values()].map(({ user }) => user?.color)
    const color = COLORS.find((candidate) => !taken.includes(candidate)) ?? COLORS[awareness.clientID % COLORS.length]
    provider.setAwarenessField("user", { name: `Guest ${awareness.clientID % 1000}`, color })
  })
  awareness.on("change", () => {
    const users = [...awareness.getStates().values()].flatMap(({ user }) => user ?? [])
    const dots = users.map(({ name, color }) => {
      const dot = document.createElement("span")
      dot.className = "person"
      dot.title = name
      dot.style.background = color
      return dot
    })
    $("people").replaceChildren(...dots, users.length === 1 ? "Only you here" : `${users.length} people here`)
  })

  onCopy("copy-code", () => code.toString())
  $("download").addEventListener("click", () => download(`code.${fileExtension(picker.value)}`, code.toString()))
  onCopy("copy-link", () => `${location.origin}/${editLink}`)
  onCopy("copy-view-link", () => `${location.origin}/${viewId}`)
  if (isOriginalLink) setUpCustomLink(linkId, customLink ?? null, (name) => (editLink = name))
  $("view-only").hidden = canEdit
  $("copy-link").hidden = !canEdit
  $("toolbar").hidden = false

  addEventListener("beforeunload", (event) => {
    if (canEdit && provider.hasUnsyncedChanges) event.preventDefault()
  })
}

const linkId = location.pathname.slice(1).replace(/\/$/, "")
try {
  // Opens the page, or creates it if this is a new custom name.
  const response = await fetch(`/api/rooms/${linkId}`, { method: "POST" })
  if (response.ok) {
    openEditor(linkId, await response.json())
  } else if (response.status === 429) {
    showProblem("Too many new pages", "You have started a lot of pages in the last hour. Please try again later.")
  } else {
    showMissing()
  }
} catch (error) {
  console.error("Could not open the code:", error)
  showProblem("Can't reach the server", "Check your connection, then reload the page.")
}

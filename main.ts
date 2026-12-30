import { indentWithTab } from "@codemirror/commands"
import { LanguageDescription } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { Compartment, EditorState, Prec } from "@codemirror/state"
import { oneDark } from "@codemirror/theme-one-dark"
import { keymap } from "@codemirror/view"
import { HocuspocusProvider } from "@hocuspocus/provider"
import { basicSetup, EditorView } from "codemirror"
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next"
import { UndoManager } from "yjs"

const PLAIN_TEXT = "Plain text"
const COPIED_MS = 1500
const COLORS = ["#e5c07b", "#61afef", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#f5f5f5"]
const STATUS_TEXT = { connected: "Live", connecting: "Connecting…", disconnected: "Offline, reconnecting…" }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function showProblem(title: string, detail: string) {
  $("problem-title").textContent = title
  $("problem-detail").textContent = detail
  $("problem").hidden = false
  $("toolbar").hidden = true
  $("editor").hidden = true
}

const showMissing = () => showProblem("This link doesn't work", "Check that you copied the whole address.")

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

function openEditor(linkId: string, viewId: string, canEdit: boolean) {
  const provider = new HocuspocusProvider({
    url: location.origin.replace(/^http/, "ws"),
    name: viewId,
    token: linkId,
    onStatus: ({ status }) => ($("status").textContent = STATUS_TEXT[status]),
    onAuthenticationFailed: showMissing,
  })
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
  onCopy("copy-link", () => `${location.origin}/${linkId}`)
  onCopy("copy-view-link", () => `${location.origin}/${viewId}`)
  $("view-only").hidden = canEdit
  $("copy-link").hidden = !canEdit
  $("toolbar").hidden = false

  addEventListener("beforeunload", (event) => {
    if (canEdit && provider.hasUnsyncedChanges) event.preventDefault()
  })
}

const linkId = location.pathname.slice(1)
try {
  const response = await fetch(`/api/rooms/${linkId}`)
  if (response.ok) {
    const { viewId, canEdit } = await response.json()
    openEditor(linkId, viewId, canEdit)
  } else {
    showMissing()
  }
} catch (error) {
  console.error("Could not open the code:", error)
  showProblem("Can't reach the server", "Check your connection, then reload the page.")
}

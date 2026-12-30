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
import { $, onCopy, setButton, setUpTooltips } from "./toolbar.ts"

const PLAIN_TEXT = "Plain text"
const MARKDOWN = "Markdown"
const DETECT_MIN_LINES = 5
const DETECT_DELAY_MS = 400
const RENDER_DELAY_MS = 150
const UNSAVED_CHECK_MS = 1000
const REVOKE_DELAY_MS = 60_000
const MAX_CODE_LENGTH = 500_000
const COLORS = ["#e5c07b", "#61afef", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#f5f5f5"]
const STATUS_TEXT = { connected: "Live", connecting: "Connecting…", disconnected: "Offline, reconnecting…" }

// Hocuspocus sends this when the server closes a page, which it does when a PIN is set.
const SERVER_CLOSED_PAGE = "Reset Connection"

// Languages whose first listed ending isn't the usual one
const USUAL_EXTENSIONS: Record<string, string> = { Python: "py", LaTeX: "tex" }

function show(screen: "editor" | "locked" | "problem") {
  for (const id of ["editor", "locked", "problem"]) $(id).hidden = id !== screen
  $("toolbar").hidden = screen !== "editor"
}

function showProblem(title: string, detail: string) {
  $("problem-title").textContent = title
  $("problem-detail").textContent = detail
  show("problem")
}

const showUnreachable = () => showProblem("Can't reach the server", "Check your connection, then reload the page.")

const showMissing = () =>
  showProblem(
    "This link doesn't work",
    "Check that you copied the whole address. Code is deleted 7 days after it was last opened. To choose your own address, use 4 to 40 letters, numbers and dashes.",
  )

/** Reads a saved value, or saves one. Some browsers block storage, and the page must still open there. */
function stored(kind: "localStorage" | "sessionStorage", key: string, value?: string): string {
  try {
    if (value !== undefined) window[kind].setItem(key, value)
    return window[kind].getItem(key) ?? ""
  } catch (error) {
    console.warn("This browser blocks storage:", error)
    return value ?? ""
  }
}

const linkId = location.pathname.slice(1).replace(/\/$/, "")
const ownerKey = (viewId: string) => `owner:${viewId}`
// Proof of having entered the PIN. Kept for this tab only, so a reload doesn't ask again but a new tab does.
let pass = stored("sessionStorage", `pass:${linkId}`)
let savingPin: Promise<unknown> = Promise.resolve()

const callRoom = (method: string, path = "", headers: Record<string, string> = {}) =>
  fetch(`/api/rooms/${linkId}${path}`, { method, headers: { "X-Pass": pass, ...headers } })

function keepPass(newPass: string) {
  pass = newPass
  stored("sessionStorage", `pass:${linkId}`, pass)
}

/** Lets the browser that created the page set, replace or remove its PIN. */
function openPinDialog(viewId: string, isPrivate: boolean, onSaved: (isPrivate: boolean) => void) {
  const dialog = $<HTMLDialogElement>("pin-dialog")
  const input = $<HTMLInputElement>("pin-new")
  const result = $("pin-result")
  const save = async (pin: string) => {
    try {
      const response = await callRoom("PUT", "/pin", {
        "X-Pin": pin,
        "X-Owner-Token": stored("localStorage", ownerKey(viewId)),
      })
      if (!response.ok) {
        result.textContent = "This browser can't change the PIN. Use the one that created the page."
        return
      }
      keepPass((await response.json()).pass)
      dialog.close()
      onSaved(pin !== "")
    } catch (error) {
      console.error("Could not save the PIN:", error)
      result.textContent = "Couldn't reach the server. Try again."
    }
  }
  input.value = ""
  result.textContent = ""
  $("pin-remove").hidden = !isPrivate
  $("pin-close").onclick = () => dialog.close()
  $("pin-remove").onclick = () => (savingPin = save(""))
  $("pin-form").onsubmit = (event) => {
    event.preventDefault()
    savingPin = save(input.value)
  }
  dialog.showModal()
}

/** One link for everyone. The owner decides whether it lets other people edit. */
function setUpShare(viewId: string, isOwner: boolean, onReadOnly: (isReadOnly: boolean) => void) {
  const dialog = $<HTMLDialogElement>("share-dialog")
  const link = $<HTMLInputElement>("share-link")
  const readOnly = $<HTMLInputElement>("read-only-switch")
  const result = $("share-result")
  link.value = `${location.origin}/${linkId}`
  $("read-only-option").hidden = !isOwner

  $("share").addEventListener("click", async () => {
    result.textContent = ""
    dialog.showModal()
    if (!isOwner) return
    // Another tab may have changed it.
    readOnly.disabled = true
    try {
      readOnly.checked = (await (await callRoom("GET")).json()).isReadOnly === true
      readOnly.disabled = false
      onReadOnly(readOnly.checked)
    } catch (error) {
      console.error("Could not read the sharing setting:", error)
      result.textContent = "Couldn't reach the server. Close this and try again."
    }
  })
  readOnly.addEventListener("change", async () => {
    try {
      const response = await callRoom("PUT", "/read-only", {
        "X-Read-Only": String(readOnly.checked),
        "X-Owner-Token": stored("localStorage", ownerKey(viewId)),
      })
      if (!response.ok) throw new Error(`The server answered ${response.status}`)
      onReadOnly(readOnly.checked)
      result.textContent = readOnly.checked ? "Only you can edit now." : "Anyone with the link can edit now."
    } catch (error) {
      console.error("Could not change the sharing setting:", error)
      readOnly.checked = !readOnly.checked
      result.textContent = "That didn't work. Try again."
    }
  })
  $("share-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link.value)
      result.textContent = "Link copied."
    } catch (error) {
      console.error("Copy failed:", error)
      link.select()
      result.textContent = "Couldn't copy. The link is selected, so you can copy it yourself."
    }
  })
  $("share-close").addEventListener("click", () => dialog.close())
}

function showLocked(viewId: string, onUnlocked: (isPrivate: boolean) => void) {
  const input = $<HTMLInputElement>("unlock-pin")
  const result = $("unlock-result")
  input.value = ""
  result.textContent = ""
  $("forgot-pin").hidden = !stored("localStorage", ownerKey(viewId))
  $("forgot-pin").onclick = () => openPinDialog(viewId, true, onUnlocked)
  $("unlock-form").onsubmit = async (event) => {
    event.preventDefault()
    try {
      const response = await callRoom("PUT", "/unlock", { "X-Pin": input.value })
      const { pass: newPass, triesLeft, minutes } = await response.json()
      input.value = ""
      if (response.ok) {
        keepPass(newPass)
        onUnlocked(true)
      } else if (response.status === 429) {
        result.textContent = `Too many wrong tries. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`
      } else {
        result.textContent = triesLeft
          ? `Wrong PIN. ${triesLeft} ${triesLeft === 1 ? "try" : "tries"} left.`
          : "That didn't work. Reload the page and try again."
      }
    } catch (error) {
      console.error("Could not check the PIN:", error)
      result.textContent = "Couldn't reach the server. Try again."
    }
  }
  show("locked")
  input.focus()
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

interface RoomInfo {
  viewId: string
  isPrivate?: boolean
  isReadOnly?: boolean
  ownerToken?: string
}

function openEditor({ viewId, isPrivate = false, isReadOnly = false, ownerToken }: RoomInfo) {
  const isOwner = stored("localStorage", ownerKey(viewId), ownerToken) !== ""
  let canEdit = !isReadOnly || isOwner
  const provider = new HocuspocusProvider({
    url: location.origin.replace(/^http/, "ws"),
    name: viewId,
    token: async () => {
      // Setting a PIN disconnects everyone, including the owner, who must return with the new pass.
      await savingPin
      return `${linkId} ${pass} ${stored("localStorage", ownerKey(viewId))}`
    },
    onStatus: ({ status }) => ($("status").textContent = STATUS_TEXT[status]),
    // The server closed this page but not the socket, so nothing else would reconnect.
    onClose: ({ event }) => event.reason === SERVER_CLOSED_PAGE && reconnectNow(),
    // Runs on every connection, so a change of the read-only setting takes effect at once.
    onAuthenticated: ({ scope }) => setCanEdit(scope !== "readonly"),
    onAuthenticationFailed: async () => {
      socket.disconnect()
      try {
        const response = await callRoom("GET")
        if (response.status !== 401) return showMissing()
        // The editor stays loaded, so anything typed meanwhile is sent after the PIN is entered.
        showLocked(viewId, (stillPrivate) => {
          setPrivate(stillPrivate)
          show("editor")
          socket.connect()
        })
      } catch (error) {
        console.error("Could not check why the page closed:", error)
        showUnreachable()
      }
    },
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
  const access = new Compartment()
  const accessFor = () => [EditorState.readOnly.of(!canEdit), placeholder(hintText())]
  const hintText = () => {
    if (!canEdit) return "Nothing here yet."
    const audience = isPrivate
      ? "People need the PIN to open this page."
      : isReadOnly
        ? "Anyone who opens this address can read it, but only you can change it."
        : "Anyone who opens this address can read and change it."
    const option = isOwner && !isPrivate ? " Use the lock button to add a PIN." : ""
    return `Type or paste code. ${audience}${option} It is deleted 7 days after it was last opened.`
  }

  let detectTimer: ReturnType<typeof setTimeout>
  // A language that someone picked is never replaced, only one that was detected or never set.
  const mayDetect = () => settings.get("language") === settings.get("detected")
  const detectSoon = () => {
    clearTimeout(detectTimer)
    if (view.state.doc.lines < DETECT_MIN_LINES || !mayDetect()) return
    detectTimer = setTimeout(async () => {
      const { detectLanguage } = await import("./detect.ts")
      const name = detectLanguage(code.toString())
      if (!name || !mayDetect() || name === settings.get("language")) return
      provider.document.transact(() => {
        settings.set("detected", name)
        settings.set("language", name)
      })
    }, DETECT_DELAY_MS)
  }

  const view = new EditorView({
    parent: $("editor"),
    extensions: [
      // Before basicSetup, whose own undo would also undo other people's typing.
      Prec.high(keymap.of(yUndoManagerKeymap)),
      basicSetup,
      keymap.of([indentWithTab]),
      oneDark,
      language.of([]),
      access.of(accessFor()),
      // Only this person's own input is blocked: refusing other people's edits would put the editor out of sync.
      EditorState.changeFilter.of((change) => {
        const isTooLong = change.isUserEvent("input") && change.newDoc.length > MAX_CODE_LENGTH
        $("too-long").hidden = !isTooLong
        return !isTooLong
      }),
      EditorView.updateListener.of(({ transactions }) => {
        if (transactions.some((change) => change.isUserEvent("input"))) detectSoon()
      }),
      EditorView.contentAttributes.of({ "aria-label": "Code" }),
      yCollab(code, awareness, { undoManager: new UndoManager(code) }),
    ],
  })

  const setPrivate = (value: boolean) => {
    isPrivate = value
    setButton("make-private", isPrivate ? "lock" : "lock-open", isPrivate ? "Private: change PIN" : "Make private")
    view.dispatch({ effects: access.reconfigure(accessFor()) })
  }
  const setCanEdit = (value: boolean) => {
    const wasEditing = canEdit && !value
    canEdit = value
    $("read-only").hidden = canEdit
    $("make-private").hidden = !isOwner || !canEdit
    picker.disabled = !canEdit
    if (canEdit) $("unsaved").hidden = true
    // Something typed just before the switch stays on this screen only, so say that it wasn't saved.
    if (wasEditing) setTimeout(() => ($("unsaved").hidden = canEdit || !provider.hasUnsyncedChanges), UNSAVED_CHECK_MS)
    view.dispatch({ effects: access.reconfigure(accessFor()) })
  }
  $("make-private").addEventListener("click", () => openPinDialog(viewId, isPrivate, setPrivate))

  const picker = $<HTMLSelectElement>("language")
  const names = languages.map(({ name }) => name).sort((a, b) => a.localeCompare(b))
  picker.append(...[PLAIN_TEXT, ...names].map((name) => new Option(name)))
  setPrivate(isPrivate)
  setCanEdit(canEdit)
  picker.addEventListener("change", () =>
    provider.document.transact(() => {
      settings.delete("detected")
      settings.set("language", picker.value)
    }),
  )

  let isReading = false
  let renderTimer: ReturnType<typeof setTimeout>
  const renderReader = async () => {
    const { renderMarkdown } = await import("./reader.ts")
    $("reader").innerHTML = renderMarkdown(code.toString())
    for (const link of $("reader").querySelectorAll("a")) {
      link.target = "_blank"
      link.rel = "noopener noreferrer"
    }
  }
  const setReading = async (value: boolean) => {
    isReading = value
    setButton("read-mode", isReading ? "pencil" : "book-open", isReading ? "Back to the code" : "Read mode")
    if (isReading) await renderReader()
    $("reader").hidden = !isReading
    $("editor").classList.toggle("reading", isReading)
  }
  $("read-mode").addEventListener("click", () => setReading(!isReading))
  code.observe(() => {
    clearTimeout(renderTimer)
    if (isReading) renderTimer = setTimeout(renderReader, RENDER_DELAY_MS)
  })

  settings.observe(async () => {
    const name = settings.get("language") ?? PLAIN_TEXT
    picker.value = name
    $("read-mode").hidden = name !== MARKDOWN
    if (isReading && name !== MARKDOWN) setReading(false)
    const support = await LanguageDescription.matchLanguageName(languages, name, false)?.load()
    // Someone may have picked another language while this one was loading.
    if (name === settings.get("language")) view.dispatch({ effects: language.reconfigure(support ?? []) })
  })

  provider.on("synced", () => {
    // After a reconnect others ignore a repeated announcement, so send a fresh one or this person stays invisible.
    if (awareness.getLocalState()?.user) return awareness.setLocalState(awareness.getLocalState())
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

  onCopy("copy-code", "copy", () => code.toString())
  $("download").addEventListener("click", () => download(`code.${fileExtension(picker.value)}`, code.toString()))
  setUpShare(viewId, isOwner, (value) => {
    isReadOnly = value
    view.dispatch({ effects: access.reconfigure(accessFor()) })
  })
  show("editor")

  addEventListener("beforeunload", (event) => {
    if ((canEdit || !$("unsaved").hidden) && provider.hasUnsyncedChanges) event.preventDefault()
  })
}

async function openPage() {
  try {
    // Opens the page, or creates it if nobody has used this name.
    const response = await callRoom("POST")
    if (response.ok) {
      openEditor(await response.json())
    } else if (response.status === 401) {
      showLocked((await response.json()).viewId, openPage)
    } else if (response.status === 429) {
      showProblem("Too many new pages", "You have started a lot of pages in the last hour. Please try again later.")
    } else {
      showMissing()
    }
  } catch (error) {
    console.error("Could not open the code:", error)
    showUnreachable()
  }
}

setUpTooltips()
openPage()

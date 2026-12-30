const COPIED_MS = 1500
const TOOLTIP_GAP = 6
const SCREEN_MARGIN = 8

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function showTooltip(target: Element) {
  const tooltip = $("tooltip")
  tooltip.textContent = target.getAttribute("aria-label")
  tooltip.hidden = false
  const { left, width, bottom } = target.getBoundingClientRect()
  const centered = left + width / 2 - tooltip.offsetWidth / 2
  const furthest = innerWidth - tooltip.offsetWidth - SCREEN_MARGIN
  tooltip.style.left = `${Math.max(SCREEN_MARGIN, Math.min(centered, furthest))}px`
  tooltip.style.top = `${bottom + TOOLTIP_GAP}px`
}

const hideTooltip = () => ($("tooltip").hidden = true)

export function setUpTooltips() {
  const labelled = (event: Event) => (event.target as Element).closest("#toolbar [aria-label]")
  // Touch screens fire mouseover after a tap, which would leave the tooltip stuck there.
  const canHover = matchMedia("(hover: hover)")
  addEventListener("mouseover", (event) => {
    const target = labelled(event)
    if (target && canHover.matches) showTooltip(target)
    else hideTooltip()
  })
  addEventListener("focusin", (event) => {
    const target = labelled(event)
    if (target?.matches(":focus-visible")) showTooltip(target)
  })
  addEventListener("focusout", hideTooltip)
  addEventListener("keydown", (event) => event.key === "Escape" && hideTooltip())
}

export function setButton(id: string, icon: string, label: string) {
  $(id).setAttribute("aria-label", label)
  $(id).querySelector("use")!.setAttribute("href", `#icon-${icon}`)
}

export function onCopy(id: string, icon: string, getText: () => string) {
  const label = $(id).getAttribute("aria-label")!
  let timer: ReturnType<typeof setTimeout>
  $(id).addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText())
      setButton(id, "check", "Copied")
    } catch (error) {
      console.error("Copy failed:", error)
      setButton(id, icon, "Couldn't copy")
    }
    showTooltip($(id))
    clearTimeout(timer)
    timer = setTimeout(() => {
      setButton(id, icon, label)
      hideTooltip()
    }, COPIED_MS)
  })
}

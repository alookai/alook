import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

function mountPopupHarness(node: ReactNode, dark = false): HTMLDivElement {
  document.body.className = dark ? "alook-tn dark" : "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = "390px"
  host.style.minHeight = "600px"
  host.style.position = "relative"
  host.style.padding = "24px"
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(node)
  })
  activeHost = host
  activeRoot = root
  return host
}

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
  document.body.className = ""
})

function px(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

async function waitForSelector<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const found = root.querySelector<T>(selector)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

function assertConcentricPopupGeometry(
  popup: HTMLElement,
  itemSelector: string,
  label: string,
) {
  const popupStyle = getComputedStyle(popup)
  expect(px(popupStyle.paddingTop), `${label}: popup paddingTop must be 0`).toBe(0)
  expect(px(popupStyle.paddingBottom), `${label}: popup paddingBottom must be 0`).toBe(0)
  expect(px(popupStyle.paddingLeft), `${label}: popup paddingLeft must be 0`).toBe(0)
  expect(px(popupStyle.paddingRight), `${label}: popup paddingRight must be 0`).toBe(0)

  const viewport = popup.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
  const itemsRoot = popup.querySelector<HTMLElement>("[data-alook-menu-items]")
  expect(viewport, `${label}: scroll-area-viewport missing`).not.toBeNull()
  expect(itemsRoot, `${label}: [data-alook-menu-items] missing`).not.toBeNull()

  const itemsRootStyle = getComputedStyle(itemsRoot!)
  const insetTop = px(itemsRootStyle.paddingTop)
  const insetBottom = px(itemsRootStyle.paddingBottom)
  const insetLeft = px(itemsRootStyle.paddingLeft)
  const insetRight = px(itemsRootStyle.paddingRight)
  expect(insetTop, `${label}: items paddingTop`).toBeGreaterThanOrEqual(4)
  expect(insetBottom, `${label}: items paddingBottom`).toBeGreaterThanOrEqual(4)
  expect(insetLeft, `${label}: items paddingLeft`).toBeGreaterThanOrEqual(4)
  expect(insetRight, `${label}: items paddingRight`).toBeGreaterThanOrEqual(4)

  const popupRadius = px(popupStyle.borderTopLeftRadius)
  const viewportRadius = px(getComputedStyle(viewport!).borderTopLeftRadius)
  expect(viewportRadius, `${label}: viewport radius must match popup`).toBeGreaterThanOrEqual(popupRadius - 1)

  const items = Array.from(popup.querySelectorAll<HTMLElement>(itemSelector))
  expect(items.length, `${label}: expected >= 2 items`).toBeGreaterThanOrEqual(2)

  const first = items[0]!
  const last = items.at(-1)!
  const viewportRect = viewport!.getBoundingClientRect()
  const firstRect = first.getBoundingClientRect()
  const lastRect = last.getBoundingClientRect()

  expect(firstRect.top - viewportRect.top, `${label}: top item inset`).toBeGreaterThanOrEqual(insetTop - 0.5)
  expect(firstRect.left - viewportRect.left, `${label}: top item left inset`).toBeGreaterThanOrEqual(insetLeft - 0.5)
  expect(viewportRect.right - firstRect.right, `${label}: top item right inset`).toBeGreaterThanOrEqual(insetRight - 0.5)

  const minInset = Math.min(insetTop, insetBottom, insetLeft, insetRight)
  const firstRadius = px(getComputedStyle(first).borderTopLeftRadius)
  const lastRadius = px(getComputedStyle(last).borderBottomLeftRadius)
  expect(firstRadius, `${label}: top item concentric radius`).toBeLessThanOrEqual(popupRadius - minInset + 0.5)
  expect(lastRadius, `${label}: bottom item concentric radius`).toBeLessThanOrEqual(popupRadius - minInset + 0.5)

  if (viewport!.scrollHeight > viewport!.clientHeight + 1) {
    viewport!.scrollTop = viewport!.scrollHeight
    const scrolledViewportRect = viewport!.getBoundingClientRect()
    const scrolledLastRect = last.getBoundingClientRect()
    expect(
      scrolledViewportRect.bottom - scrolledLastRect.bottom,
      `${label}: scrolled bottom item inset`,
    ).toBeGreaterThanOrEqual(insetBottom - 0.5)
  } else {
    expect(
      viewportRect.bottom - lastRect.bottom,
      `${label}: bottom item inset`,
    ).toBeGreaterThanOrEqual(insetBottom - 0.5)
  }
}

describe("Popup top/bottom highlighted corner geometry (real Chromium)", () => {
  it.each([false, true])(
    "keeps DropdownMenuContent top and bottom item corners unclipped (dark=%s)",
    async (dark) => {
      mountPopupHarness(
        <DropdownMenu open>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Add Reaction</DropdownMenuItem>
            <DropdownMenuItem>Reply</DropdownMenuItem>
            <DropdownMenuItem>Copy Text</DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete Message</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
        dark,
      )
      const popup = await waitForSelector<HTMLElement>(document, '[data-slot="dropdown-menu-content"]')
      assertConcentricPopupGeometry(popup, '[data-slot="dropdown-menu-item"]', `DropdownMenu(dark=${dark})`)
    },
  )

  it("keeps ContextMenuContent top and bottom item corners unclipped including scrollable overflow", async () => {
    const labels = Array.from({ length: 16 }, (_, idx) => `Action ${idx + 1}`)
    mountPopupHarness(
      <ContextMenu open>
        <ContextMenuTrigger>Row</ContextMenuTrigger>
        <ContextMenuContent className="max-h-40">
          {labels.map((label) => (
            <ContextMenuItem key={label}>{label}</ContextMenuItem>
          ))}
        </ContextMenuContent>
      </ContextMenu>,
      true,
    )
    const popup = await waitForSelector<HTMLElement>(document, '[data-slot="context-menu-content"]')
    assertConcentricPopupGeometry(popup, '[data-slot="context-menu-item"]', "ContextMenu(scrollable)")
  })

  it("keeps SelectContent top and bottom item corners unclipped", async () => {
    mountPopupHarness(
      <Select open value="a">
        <SelectTrigger aria-label="Channel">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">General</SelectItem>
          <SelectItem value="b">Design</SelectItem>
          <SelectItem value="c">Release</SelectItem>
        </SelectContent>
      </Select>,
      true,
    )
    const popup = await waitForSelector<HTMLElement>(document, '[data-slot="select-content"]')
    assertConcentricPopupGeometry(popup, '[data-slot="select-item"]', "Select(dark)")
  })

  it("applies concentric scroll-area radius inside padded PopoverContent", async () => {
    mountPopupHarness(
      <Popover open>
        <PopoverTrigger>Details</PopoverTrigger>
        <PopoverContent>
          <ScrollArea className="max-h-32">
            <div className="space-y-1">
              <button type="button" className="block w-full rounded-[10px] px-2 py-1.5 text-left text-sm">
                First option
              </button>
              <button type="button" className="block w-full rounded-[10px] px-2 py-1.5 text-left text-sm">
                Last option
              </button>
            </div>
          </ScrollArea>
        </PopoverContent>
      </Popover>,
      true,
    )
    const popover = await waitForSelector<HTMLElement>(document, '[data-slot="popover-content"]')
    const scrollArea = popover.querySelector<HTMLElement>('[data-slot="scroll-area"]')
    expect(scrollArea).not.toBeNull()
    const popoverStyle = getComputedStyle(popover)
    const scrollStyle = getComputedStyle(scrollArea!)
    const popoverRadius = px(popoverStyle.borderTopLeftRadius)
    const scrollRadius = px(scrollStyle.borderTopLeftRadius)
    const inset = Math.min(px(popoverStyle.paddingTop), px(popoverStyle.paddingLeft))
    expect(scrollRadius).toBeGreaterThan(0)
    expect(scrollRadius).toBeLessThanOrEqual(popoverRadius - inset + 4.5)
  })
})

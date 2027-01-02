import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"

import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

function mountHarness(node: ReactNode): HTMLDivElement {
  document.body.className = "alook-tn"
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = "360px"
  host.style.minHeight = "480px"
  host.style.position = "relative"
  host.style.padding = "16px"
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

function stubPointerCapture(element: HTMLElement): void {
  const active = new Set<number>()
  element.setPointerCapture = (pointerId: number) => {
    active.add(pointerId)
  }
  element.releasePointerCapture = (pointerId: number) => {
    active.delete(pointerId)
  }
  element.hasPointerCapture = (pointerId: number) => active.has(pointerId)
}

function px(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

async function settleFrames(count = 4): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 16)
  })
}

async function waitForSelector<T extends Element = HTMLElement>(
  root: { querySelector: ParentNode["querySelector"] },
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

describe("ScrollBar track padding bounds in Chromium", () => {
  it("keeps default p-0.5 vertical thumb strictly inside padded track and overflow-hidden clip at bottom scroll", async () => {
    const host = mountHarness(
      <div
        data-testid="clip-host"
        className="relative flex h-55 w-70 flex-col overflow-hidden rounded-lg border border-border bg-card"
      >
        <ScrollArea
          className="min-h-0 flex-1"
          viewportProps={{ "data-testid": "default-v-viewport" }}
        >
          <div className="flex flex-col gap-2 p-3">
            {Array.from({ length: 24 }, (_, idx) => (
              <div key={idx} className="h-8 rounded bg-muted px-2 text-xs leading-8">
                Row {idx + 1}
              </div>
            ))}
          </div>
        </ScrollArea>
      </div>,
    )

    const clip = host.querySelector<HTMLElement>('[data-testid="clip-host"]')!
    const viewport = host.querySelector<HTMLElement>('[data-testid="default-v-viewport"]')!
    const scrollbar = await waitForSelector<HTMLElement>(
      host,
      '[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]',
    )
    const thumb = scrollbar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    expect(thumb).not.toBeNull()

    const barStyle = getComputedStyle(scrollbar)
    const padTop = px(barStyle.paddingTop)
    const padBottom = px(barStyle.paddingBottom)
    expect(padTop).toBe(2)
    expect(padBottom).toBe(2)

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight
    expect(maxScrollTop).toBeGreaterThan(200)
    viewport.scrollTop = maxScrollTop
    viewport.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(5)

    const trackRect = scrollbar.getBoundingClientRect()
    const thumbRect = thumb.getBoundingClientRect()
    const clipRect = clip.getBoundingClientRect()

    expect(thumbRect.top).toBeGreaterThanOrEqual(trackRect.top + padTop - 0.5)
    expect(thumbRect.bottom).toBeLessThanOrEqual(trackRect.bottom - padBottom + 0.5)
    expect(thumbRect.bottom).toBeGreaterThanOrEqual(trackRect.bottom - padBottom - 1.5)
    expect(thumbRect.bottom).toBeLessThanOrEqual(clipRect.bottom)
  })

  it("keeps custom py-2 vertical thumb inside track bounds at bottom scroll and supports full-range drag and track clicks", async () => {
    const host = mountHarness(
      <ScrollAreaRoot className="h-55 w-70 overflow-hidden rounded-lg border border-border bg-card">
        <ScrollAreaViewport
          data-testid="py2-viewport"
          className="h-full overflow-x-clip overflow-y-auto"
        >
          <ScrollAreaContent className="flex flex-col gap-2 p-3">
            {Array.from({ length: 24 }, (_, idx) => (
              <div key={idx} className="h-8 rounded bg-muted px-2 text-xs leading-8">
                Item {idx + 1}
              </div>
            ))}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" className="right-1 py-2" />
      </ScrollAreaRoot>,
    )

    const viewport = host.querySelector<HTMLElement>('[data-testid="py2-viewport"]')!
    const scrollbar = await waitForSelector<HTMLElement>(
      host,
      '[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]',
    )
    const thumb = scrollbar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!

    const barStyle = getComputedStyle(scrollbar)
    const padTop = px(barStyle.paddingTop)
    const padBottom = px(barStyle.paddingBottom)
    expect(padTop).toBe(8)
    expect(padBottom).toBe(8)

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight
    expect(maxScrollTop).toBeGreaterThan(200)
    viewport.scrollTop = maxScrollTop
    viewport.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(5)

    const trackRect = scrollbar.getBoundingClientRect()
    const thumbRect = thumb.getBoundingClientRect()
    expect(thumbRect.top).toBeGreaterThanOrEqual(trackRect.top + padTop - 0.5)
    expect(thumbRect.bottom).toBeLessThanOrEqual(trackRect.bottom - padBottom + 0.5)
    expect(thumbRect.bottom).toBeGreaterThanOrEqual(trackRect.bottom - padBottom - 1.5)

    // Drag thumb from top (scrollTop = 0) across exact inner travel to reach maxScrollTop.
    viewport.scrollTop = 0
    viewport.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(5)

    const innerTravel = (trackRect.height - padTop - padBottom) - thumb.offsetHeight
    stubPointerCapture(thumb)
    thumb.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientY: trackRect.top + padTop + 4,
    }))
    thumb.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      buttons: 1,
      pointerId: 1,
      clientY: trackRect.top + padTop + 4 + innerTravel,
    }))
    thumb.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 1,
    }))
    await settleFrames(3)

    expect(Math.abs(viewport.scrollTop - maxScrollTop)).toBeLessThanOrEqual(1)
    const draggedThumbRect = thumb.getBoundingClientRect()
    expect(draggedThumbRect.bottom).toBeLessThanOrEqual(trackRect.bottom - padBottom + 0.5)

    // Track pointerdown at start inset jumps back to top (0); at end inset jumps to maxScrollTop.
    scrollbar.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientY: trackRect.top + padTop + thumb.offsetHeight / 2,
    }))
    await settleFrames(3)
    expect(viewport.scrollTop).toBeLessThanOrEqual(1)

    scrollbar.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientY: trackRect.bottom - padBottom - thumb.offsetHeight / 2,
    }))
    await settleFrames(3)
    expect(Math.abs(viewport.scrollTop - maxScrollTop)).toBeLessThanOrEqual(1)
  })

  it("keeps horizontal and both-axes thumbs strictly inside padded tracks at max scroll and supports horizontal drag and track click", async () => {
    const host = mountHarness(
      <div
        data-testid="both-clip"
        className="relative h-50 w-65 overflow-hidden rounded-lg border border-border bg-card"
      >
        <ScrollArea
          orientation="both"
          className="h-full w-full"
          viewportProps={{ "data-testid": "both-viewport" }}
        >
          <div className="flex w-190 flex-col gap-2 p-3">
            {Array.from({ length: 18 }, (_, idx) => (
              <div key={idx} className="h-8 w-full rounded bg-muted px-2 text-xs leading-8">
                Wide scrollable row {idx + 1}
              </div>
            ))}
          </div>
        </ScrollArea>
      </div>,
    )

    const clip = host.querySelector<HTMLElement>('[data-testid="both-clip"]')!
    const viewport = host.querySelector<HTMLElement>('[data-testid="both-viewport"]')!
    const vBar = await waitForSelector<HTMLElement>(
      host,
      '[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]',
    )
    const hBar = await waitForSelector<HTMLElement>(
      host,
      '[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]',
    )
    const vThumb = vBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!
    const hThumb = hBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!

    const vStyle = getComputedStyle(vBar)
    const hStyle = getComputedStyle(hBar)
    const padTop = px(vStyle.paddingTop)
    const padBottom = px(vStyle.paddingBottom)
    const padLeft = px(hStyle.paddingLeft)
    const padRight = px(hStyle.paddingRight)
    expect(padLeft).toBe(2)
    expect(padRight).toBe(2)

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight
    const maxScrollLeft = viewport.scrollWidth - viewport.clientWidth
    expect(maxScrollTop).toBeGreaterThan(100)
    expect(maxScrollLeft).toBeGreaterThan(200)

    viewport.scrollTop = maxScrollTop
    viewport.scrollLeft = maxScrollLeft
    viewport.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(5)

    const clipRect = clip.getBoundingClientRect()
    const vTrackRect = vBar.getBoundingClientRect()
    const vThumbRect = vThumb.getBoundingClientRect()
    const hTrackRect = hBar.getBoundingClientRect()
    const hThumbRect = hThumb.getBoundingClientRect()

    expect(vThumbRect.top).toBeGreaterThanOrEqual(vTrackRect.top + padTop - 0.5)
    expect(vThumbRect.bottom).toBeLessThanOrEqual(vTrackRect.bottom - padBottom + 0.5)
    expect(vThumbRect.bottom).toBeLessThanOrEqual(clipRect.bottom)

    expect(hThumbRect.left).toBeGreaterThanOrEqual(hTrackRect.left + padLeft - 0.5)
    expect(hThumbRect.right).toBeLessThanOrEqual(hTrackRect.right - padRight + 0.5)
    expect(hThumbRect.right).toBeGreaterThanOrEqual(hTrackRect.right - padRight - 1.5)
    expect(hThumbRect.right).toBeLessThanOrEqual(clipRect.right)

    // Horizontal drag across inner travel reaches exact maxScrollLeft.
    viewport.scrollLeft = 0
    viewport.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(5)

    const innerTravelX = (hTrackRect.width - padLeft - padRight) - hThumb.offsetWidth
    stubPointerCapture(hThumb)
    hThumb.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerId: 2,
      clientX: hTrackRect.left + padLeft + 4,
    }))
    hThumb.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      buttons: 1,
      pointerId: 2,
      clientX: hTrackRect.left + padLeft + 4 + innerTravelX,
    }))
    hThumb.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 2,
    }))
    await settleFrames(3)

    expect(Math.abs(viewport.scrollLeft - maxScrollLeft)).toBeLessThanOrEqual(1)
    expect(hThumb.getBoundingClientRect().right).toBeLessThanOrEqual(hTrackRect.right - padRight + 0.5)

    // Horizontal track click at start/end insets jumps to 0 and maxScrollLeft.
    hBar.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: hTrackRect.left + padLeft + hThumb.offsetWidth / 2,
    }))
    await settleFrames(3)
    expect(viewport.scrollLeft).toBeLessThanOrEqual(1)

    hBar.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      clientX: hTrackRect.right - padRight - hThumb.offsetWidth / 2,
    }))
    await settleFrames(3)
    expect(Math.abs(viewport.scrollLeft - maxScrollLeft)).toBeLessThanOrEqual(1)
  })

  it("bounds max-h-* auto-height ScrollArea cleanly for both short and overflowing lists", async () => {
    const host = mountHarness(
      <div className="flex flex-col gap-4">
        <div data-testid="short-host" className="w-64 overflow-hidden rounded-lg border border-border bg-card">
          <ScrollArea className="max-h-40" viewportProps={{ "data-testid": "short-vp" }}>
            <div className="flex flex-col gap-1 p-2">
              <div className="h-8 rounded bg-muted px-2 text-xs leading-8">Row 1</div>
              <div className="h-8 rounded bg-muted px-2 text-xs leading-8">Row 2</div>
            </div>
          </ScrollArea>
        </div>
        <div data-testid="long-host" className="w-64 overflow-hidden rounded-lg border border-border bg-card">
          <ScrollArea className="max-h-40" viewportProps={{ "data-testid": "long-vp" }}>
            <div className="flex flex-col gap-1 p-2">
              {Array.from({ length: 15 }, (_, idx) => (
                <div key={idx} className="h-8 rounded bg-muted px-2 text-xs leading-8">
                  Overflow row {idx + 1}
                </div>
              ))}
            </div>
          </ScrollArea>
        </div>
      </div>,
    )

    const shortRoot = host.querySelector<HTMLElement>('[data-testid="short-host"] [data-slot="scroll-area"]')!
    const shortVp = host.querySelector<HTMLElement>('[data-testid="short-vp"]')!
    expect(shortRoot.getBoundingClientRect().height).toBeLessThan(100)
    expect(shortVp.scrollHeight).toBe(shortVp.clientHeight)

    const longRoot = host.querySelector<HTMLElement>('[data-testid="long-host"] [data-slot="scroll-area"]')!
    const longVp = host.querySelector<HTMLElement>('[data-testid="long-vp"]')!
    const longBar = await waitForSelector<HTMLElement>(
      host.querySelector('[data-testid="long-host"]')!,
      '[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]',
    )
    const longThumb = longBar.querySelector<HTMLElement>('[data-slot="scroll-area-thumb"]')!

    expect(longVp.clientHeight).toBeLessThanOrEqual(161)
    expect(longVp.scrollHeight).toBeGreaterThan(longVp.clientHeight + 200)
    expect(longVp.getBoundingClientRect().bottom).toBeLessThanOrEqual(longRoot.getBoundingClientRect().bottom + 0.5)

    const maxScroll = longVp.scrollHeight - longVp.clientHeight
    longVp.scrollTop = maxScroll
    longVp.dispatchEvent(new Event("scroll", { bubbles: false }))
    await settleFrames(4)
    expect(Math.abs(longVp.scrollTop - maxScroll)).toBeLessThanOrEqual(1)
    expect(longThumb.getBoundingClientRect().bottom).toBeLessThanOrEqual(longBar.getBoundingClientRect().bottom + 0.5)
  })
})

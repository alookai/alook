import { afterEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import type { Attachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { setTransferCapabilitiesOverrideForTest } from "@/lib/transfer"
import { MessageEmbedList } from "../message-embed-list"
import { MessageImageStack } from "./message-image-stack"
import { computeStackBottomOverhang } from "./message-image-stack-layout"

function stubMatchMedia({
  hoverCapable = false,
  reducedMotion = false,
}: {
  hoverCapable?: boolean
  reducedMotion?: boolean
} = {}) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(
      createMatchMediaMock((query) =>
        query.includes("hover: hover")
          ? hoverCapable
          : query.includes("prefers-reduced-motion")
            ? reducedMotion
            : false,
      ),
    ),
  )
}

function spyFocusVisible(element: HTMLElement, visible: boolean) {
  const nativeMatches = element.matches.bind(element)
  return vi.spyOn(element, "matches").mockImplementation((selector: string) => (
    selector === ":focus-visible" ? visible : nativeMatches(selector)
  ))
}

function makeImage(n: number, width = 800, height = 600): Extract<Attachment, { kind: "image" }> {
  return {
    kind: "image",
    name: `image-${n}.webp`,
    url: `https://example.test/image-${n}.webp`,
    width,
    height,
  }
}

function makeFile(n: number): Extract<Attachment, { kind: "file" }> {
  return {
    id: `f-${n}`,
    kind: "file",
    name: `report-${n}.pdf`,
    url: `https://example.test/report-${n}.pdf`,
    size: "24 KB",
    contentType: "application/pdf",
  }
}

function makeMessage(id: string, attachments: Attachment[]): RenderMsg {
  return {
    id,
    seq: 1,
    type: "chat",
    authorId: "u1",
    authorName: "Alice",
    content: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    grouped: false,
    attachments,
  }
}

function renderEmbedList(
  attachments: Attachment[],
  options: {
    id?: string
    selectMode?: boolean
    onPreviewImage?: (image: ImagePreview) => void
    onParentPointerDown?: (event: React.PointerEvent<HTMLDivElement>) => void
    onParentTouchStart?: (event: React.TouchEvent<HTMLDivElement>) => void
  } = {},
) {
  const id = options.id ?? "m1"
  const message = makeMessage(id, attachments)
  const visibleAttachments = attachments.map((attachment, index) => ({ attachment, index }))
  return renderCommunity(
    <div onPointerDown={options.onParentPointerDown} onTouchStart={options.onParentTouchStart}>
      <MessageEmbedList
        message={message}
        visibleAttachments={visibleAttachments}
        selectMode={options.selectMode}
        onPreviewImage={options.onPreviewImage}
      />
    </div>,
  )
}

describe("MessageImageStack & MessageEmbedList grouping", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("keeps 1 and 2 consecutive images as individual MessageImageAttachment blocks", () => {
    const oneView = renderEmbedList([makeImage(0)], { id: "m-one" })
    expect(oneView.queryByTestId(tid.messageImageStack("m-one", 0))).toBeNull()
    expect(oneView.getByTestId(tid.messageImage("m-one", 0))).toBeInTheDocument()
    oneView.unmount()

    const twoView = renderEmbedList([makeImage(0), makeImage(1)], { id: "m-two" })
    expect(twoView.queryByTestId(tid.messageImageStack("m-two", 0))).toBeNull()
    expect(twoView.getByTestId(tid.messageImage("m-two", 0))).toBeInTheDocument()
    expect(twoView.getByTestId(tid.messageImage("m-two", 1))).toBeInTheDocument()
  })

  it("groups 3+ consecutive images into MessageImageStack while preserving non-image attachment order", () => {
    const attachments: Attachment[] = [
      makeFile(0),
      makeImage(1),
      makeImage(2),
      makeImage(3),
      makeFile(4),
      makeImage(5),
    ]
    const view = renderEmbedList(attachments, { id: "m-mixed" })
    const stack = view.getByTestId(tid.messageImageStack("m-mixed", 1))
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack.querySelector("[data-stack-count-pill]")?.textContent).toBe("3")

    const rowChildren = Array.from(view.container.firstElementChild?.firstElementChild?.children ?? [])
    expect(rowChildren).toHaveLength(4)
    expect(rowChildren[0]?.textContent).toContain("report-0.pdf")
    expect(rowChildren[1]?.contains(stack)).toBe(true)
    expect(rowChildren[2]?.textContent).toContain("report-4.pdf")
    expect(rowChildren[3]?.querySelector(`[data-testid="${tid.messageImage("m-mixed", 5)}"]`)).not.toBeNull()
  })

  it("caps rendered cards at 4, shows +2 overflow on the 4th card for 6 images, and respects reduced-motion classes", () => {
    const attachments = Array.from({ length: 6 }, (_, i) => makeImage(i, 300, 900))
    const view = renderEmbedList(attachments, { id: "m-six" })
    const stack = view.getByTestId(tid.messageImageStack("m-six", 0))

    const cards = Array.from(stack.querySelectorAll<HTMLElement>("[data-stack-card-slot]"))
    expect(cards).toHaveLength(4)
    expect(cards.every((card) => card.className.includes("motion-reduce:transition-none"))).toBe(true)
    // First image is 300x900 (1:3) -> clamped to 3:4 (0.75)
    expect(cards[0]?.style.width).toBe("min(100%, calc(var(--image-stack-height) * 0.75))")

    const countPill = stack.querySelector<HTMLElement>("[data-stack-count-pill]")
    expect(countPill?.textContent).toBe("6")

    const overflowBadge = stack.querySelector<HTMLElement>("[data-stack-overflow-badge]")
    expect(overflowBadge?.textContent).toBe("+2")
    expect(cards[3]?.contains(overflowBadge ?? null)).toBe(true)
    expect(overflowBadge?.className).toContain("opacity-0")
  })

  it("fans out in a subtle arc, elevates hovered/focused back cards with top zIndex/lift/scale and dims siblings", () => {
    stubMatchMedia({ hoverCapable: true })
    const attachments = Array.from({ length: 5 }, (_, i) => makeImage(i, 800, 600))
    const view = renderEmbedList(attachments, { id: "m-fan", onPreviewImage: vi.fn() })
    const stack = view.getByTestId(tid.messageImageStack("m-fan", 0))
    const outer = stack.parentElement!

    Object.defineProperty(outer, "clientWidth", { configurable: true, value: 420 })
    const measureFrame = stack.firstElementChild as HTMLElement
    Object.defineProperty(measureFrame, "offsetWidth", { configurable: true, value: 180 })

    // Hover with mouse fans out in a subtle arc and clamps step to floor((420 - 180) / 3) = 80px
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    expect(stack).toHaveAttribute("data-stack-fan-step", "80")

    const cards = Array.from(stack.querySelectorAll<HTMLElement>("[data-stack-card-slot]"))
    expect(cards[0]?.style.transform).toBe("translate3d(0px, 6px, 0) rotate(-3.8deg)")
    expect(cards[1]?.style.transform).toBe("translate3d(80px, 1px, 0) rotate(-1.3deg)")
    expect(cards[2]?.style.transform).toBe("translate3d(160px, 1px, 0) rotate(1.3deg)")
    expect(cards[3]?.style.transform).toBe("translate3d(240px, 6px, 0) rotate(3.8deg)")
    expect(stack.querySelector<HTMLElement>("[data-stack-overflow-badge]")?.className).toContain("opacity-100")

    // Hovering a back card (slot 2) elevates it above siblings with -10px lift, scale(1.04), deeper shadow, and dimmed siblings
    fireEvent.pointerEnter(cards[2]!, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-highlighted-slot", "2")
    expect(cards[2]).toHaveAttribute("data-stack-card-highlighted", "true")
    expect(Number(cards[2]!.style.zIndex)).toBeGreaterThan(Number(cards[0]!.style.zIndex))
    expect(cards[2]?.style.transform).toBe("translate3d(160px, -9px, 0) rotate(0deg) scale(1.04)")
    expect(cards[2]?.querySelector<HTMLElement>("[data-remote-image-frame]")?.className).toContain("shadow-xl")
    expect(cards[0]?.style.filter).toBe("brightness(0.92)")
    expect(cards[2]?.style.filter).toBe("")

    // Leaving keeps the stack expanded through the 450ms dwell so crossing back never snaps shut
    vi.useFakeTimers()
    fireEvent.pointerLeave(stack, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    // Re-entering before dwell expires cancels collapse
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    // Leaving again and letting the full dwell elapse collapses back to angled stack
    fireEvent.pointerLeave(stack, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(450)
    })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack).not.toHaveAttribute("data-stack-highlighted-slot")
    expect(cards[0]?.style.filter).toBe("")
    expect(cards[1]?.style.transform).toContain("rotate(2.5deg)")
    vi.useRealTimers()

    // Non-:focus-visible focus (e.g. click or lightbox-close focus restoration) does not expand desktop stack
    const buttons = stack.querySelectorAll<HTMLButtonElement>("button")
    spyFocusVisible(buttons[0]!, false)
    fireEvent.focus(buttons[0]!)
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack).not.toHaveAttribute("data-stack-highlighted-slot")

    // Keyboard :focus-visible fans out and elevates the focused back card
    spyFocusVisible(buttons[3]!, true)
    fireEvent.focus(buttons[3]!)
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    expect(stack).toHaveAttribute("data-stack-highlighted-slot", "3")
    expect(Number(cards[3]!.style.zIndex)).toBeGreaterThan(Number(cards[0]!.style.zIndex))
    expect(cards[3]?.style.transform).toBe("translate3d(240px, -4px, 0) rotate(0deg) scale(1.04)")
    expect(cards[0]?.style.filter).toBe("brightness(0.92)")

    // Moving to non-:focus-visible focus inside the stack collapses stale keyboard expansion
    spyFocusVisible(buttons[1]!, false)
    fireEvent.focus(buttons[1]!)
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack).not.toHaveAttribute("data-stack-highlighted-slot")

    // Tabbing between :focus-visible cards keeps expanded until blur leaves the stack
    fireEvent.focus(buttons[3]!)
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    fireEvent.blur(buttons[3]!, { relatedTarget: buttons[1]! })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    fireEvent.blur(buttons[1]!, { relatedTarget: document.body })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
  })

  it("auto-enables touch-only mode when !hoverCapable: never fans out on tap/hover/focus, isolates swipe gestures, and keeps swipe + tap preview", () => {
    vi.useFakeTimers()
    stubMatchMedia({ hoverCapable: false, reducedMotion: false })
    const onPreviewImage = vi.fn()
    const onParentPointerDown = vi.fn()
    const onParentTouchStart = vi.fn()
    const attachments = Array.from({ length: 5 }, (_, i) => makeImage(i))
    const view = renderEmbedList(attachments, { id: "m-touch", onPreviewImage, onParentPointerDown, onParentTouchStart })
    const stack = view.getByTestId(tid.messageImageStack("m-touch", 0))
    const countPill = () => stack.querySelector<HTMLElement>("[data-stack-count-pill]")!

    expect(countPill().textContent).toBe("5")
    expect(stack).toHaveAttribute("data-base-ui-swipe-ignore", "")
    expect(stack.className).toContain("touch-pan-y")

    // Hover, pointermove, and focus (even :focus-visible or lightbox-close focus return) never fan out
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    fireEvent.pointerMove(stack, { pointerType: "mouse", clientX: 50, clientY: 50 })
    fireEvent.pointerEnter(stack, { pointerType: "touch" })
    const firstBtn = stack.querySelector<HTMLButtonElement>("button")!
    spyFocusVisible(firstBtn, true)
    fireEvent.focus(firstBtn)
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack).not.toHaveAttribute("data-stack-highlighted-slot")

    // Touch pointerDown and touchStart stop React propagation so parent row swipe-to-reply/touch-menu do not steal stack gestures
    fireEvent.pointerDown(stack, { pointerType: "touch" })
    expect(onParentPointerDown).not.toHaveBeenCalled()

    // Live drag below threshold follows pointer and springs back on release without cycling
    fireEvent.touchStart(stack, { touches: [{ clientX: 200, clientY: 80 }] })
    expect(onParentTouchStart).not.toHaveBeenCalled()
    fireEvent.touchMove(stack, { touches: [{ clientX: 176, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-dragging", "true")
    expect(stack).toHaveAttribute("data-stack-drag-x", "-24")
    expect(countPill().textContent).toBe("1 / 5")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')?.style.transform).toContain("translate3d(-24px")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="1"]')?.style.transform).toBe("translate3d(6.6px, 0.8px, 0) rotate(2.1deg)")

    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 176, clientY: 82 }] })
    expect(stack).not.toHaveAttribute("data-stack-dragging")
    expect(stack).toHaveAttribute("data-stack-active-index", "0")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')?.style.transform).toBe("translate3d(0px, 0px, 0) rotate(0deg)")

    // Live drag right below threshold shifts back cards deeper rather than promoting slot 1, then snaps back
    fireEvent.touchStart(stack, { touches: [{ clientX: 100, clientY: 80 }] })
    fireEvent.touchMove(stack, { touches: [{ clientX: 124, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-drag-x", "24")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')?.style.transform).toContain("translate3d(24px")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="1"]')?.style.transform).toBe("translate3d(9.2px, 1.3px, 0) rotate(2.9deg)")
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 124, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "0")

    // Swipe left past threshold throws top card left, cycles 0 -> 1, updates pill to 2 / 5, and suppresses trailing click
    fireEvent.touchStart(stack, { touches: [{ clientX: 200, clientY: 80 }] })
    fireEvent.touchMove(stack, { touches: [{ clientX: 120, clientY: 84 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 120, clientY: 84 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "1")
    expect(stack).toHaveAttribute("data-stack-throwing", "true")
    expect(countPill().textContent).toBe("2 / 5")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')).toHaveAttribute("data-stack-card-index", "1")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-index="0"]')?.style.transform).toContain("translate3d(-160px")

    act(() => { vi.advanceTimersByTime(160) })
    expect(stack).not.toHaveAttribute("data-stack-throwing")

    const topImageAfterLeft = view.getByTestId(tid.messageImage("m-touch", 1))
    fireEvent.click(topImageAfterLeft.closest("[data-remote-image-frame]")!.querySelector("button")!)
    expect(onPreviewImage).not.toHaveBeenCalled()

    // Swipe right cycles back 1 -> 0, throws card 1 right, and settles it silently at slot 1 even for >4 cards
    fireEvent.touchStart(stack, { touches: [{ clientX: 100, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 180, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "0")
    expect(countPill().textContent).toBe("1 / 5")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')).toHaveAttribute("data-stack-card-index", "0")
    const returnedCard = stack.querySelector<HTMLElement>('[data-stack-card-index="1"]')!
    expect(returnedCard).toHaveAttribute("data-stack-card-slot", "1")
    expect(returnedCard).toHaveAttribute("data-stack-card-throwing", "true")
    expect(returnedCard.style.transform).toContain("translate3d(160px")

    act(() => { vi.advanceTimersByTime(150) })
    expect(returnedCard).toHaveAttribute("data-stack-card-throwing", "settle")
    expect(returnedCard.className).toContain("opacity-0")
    expect(returnedCard.className).toContain("transition-none")
    act(() => { vi.advanceTimersByTime(50) })
    expect(stack).not.toHaveAttribute("data-stack-throwing")

    // Swipe right at first image wraps around 0 -> 4 and updates pill to 5 / 5
    fireEvent.touchStart(stack, { touches: [{ clientX: 100, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 180, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "4")
    expect(countPill().textContent).toBe("5 / 5")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')).toHaveAttribute("data-stack-card-index", "4")

    act(() => { vi.advanceTimersByTime(220) })

    // A fresh tap opens Lightbox at the clicked image with full gallery of all 5 images
    fireEvent.touchStart(stack, { touches: [{ clientX: 120, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 122, clientY: 81 }] })
    const topCardImage = view.getByTestId(tid.messageImage("m-touch", 4))
    fireEvent.click(topCardImage.closest("[data-remote-image-frame]")!.querySelector("button")!)

    expect(onPreviewImage).toHaveBeenCalledTimes(1)
    const preview = onPreviewImage.mock.calls[0]?.[0] as ImagePreview
    expect(preview.key).toBe("m-touch:4")
    expect(preview.originalUrl).toBe("https://example.test/image-4.webp")
    expect(preview.images).toHaveLength(5)
    expect(preview.images?.map((item) => item.key)).toEqual([
      "m-touch:0",
      "m-touch:1",
      "m-touch:2",
      "m-touch:3",
      "m-touch:4",
    ])

    // Swipe left at last image wraps around 4 -> 0
    fireEvent.touchStart(stack, { touches: [{ clientX: 200, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 120, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "0")
    expect(countPill().textContent).toBe("1 / 5")
    act(() => { vi.advanceTimersByTime(220) })

    // Focus restored to the clicked card after closing Lightbox never expands on touch devices
    const restoredButton = view.getByTestId(tid.messageImage("m-touch", 0)).closest("[data-remote-image-frame]")!.querySelector("button")!
    spyFocusVisible(restoredButton, false)
    fireEvent.focus(restoredButton)
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
  })

  it("supports mouse pointer drag cycling in interactionMode='touch' and skips throw animation under reduced motion", () => {
    stubMatchMedia({ hoverCapable: true, reducedMotion: true })
    const onPreviewImage = vi.fn()
    const attachments = Array.from({ length: 4 }, (_, i) => makeImage(i))
    const message = makeMessage("m-touch-mode", attachments)
    const items = attachments.map((attachment, index) => ({ attachment, index }))
    const view = renderCommunity(
      <MessageImageStack
        message={message}
        items={items}
        interactionMode="touch"
        onPreviewImage={onPreviewImage}
      />,
    )
    const stack = view.getByTestId(tid.messageImageStack("m-touch-mode", 0))
    const setPointerCapture = vi.fn()
    Object.defineProperty(stack, "setPointerCapture", { configurable: true, value: setPointerCapture })

    // Hover does not fan out in touch mode
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")

    // Plain click does not call setPointerCapture on pointerdown and opens Lightbox
    fireEvent.pointerDown(stack, { pointerType: "mouse", button: 0, pointerId: 1, clientX: 100, clientY: 60 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    fireEvent.pointerUp(stack, { pointerType: "mouse", pointerId: 1, clientX: 101, clientY: 60 })
    fireEvent.click(view.getByTestId(tid.messageImage("m-touch-mode", 0)).closest("[data-remote-image-frame]")!.querySelector("button")!)
    expect(onPreviewImage).toHaveBeenCalledTimes(1)

    // Mouse pointer drag captures only once horizontal intent locks, then flips without throwing under reduced motion
    fireEvent.pointerDown(stack, { pointerType: "mouse", button: 0, pointerId: 2, clientX: 180, clientY: 60 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    fireEvent.pointerMove(stack, { pointerType: "mouse", pointerId: 2, clientX: 110, clientY: 62 })
    expect(setPointerCapture).toHaveBeenCalledExactlyOnceWith(2)
    expect(stack).toHaveAttribute("data-stack-dragging", "true")
    expect(stack).toHaveAttribute("data-stack-drag-x", "-70")
    fireEvent.pointerUp(stack, { pointerType: "mouse", pointerId: 2, clientX: 110, clientY: 62 })
    expect(stack).toHaveAttribute("data-stack-active-index", "1")
    expect(stack).not.toHaveAttribute("data-stack-throwing")
    expect(stack.querySelector("[data-stack-count-pill]")?.textContent).toBe("2 / 4")
    vi.unstubAllGlobals()
  })

  it("exposes AttachmentContextMenu per card and disables context menu, fan-out, and preview in selectMode", async () => {
    const onPreviewImage = vi.fn()
    const attachments = Array.from({ length: 3 }, (_, i) => makeImage(i))
    const normalView = renderEmbedList(attachments, { id: "m-menu", onPreviewImage })
    const firstFrame = normalView.getByTestId(tid.messageImage("m-menu", 0)).closest<HTMLElement>("[data-remote-image-frame]")!
    expect(firstFrame).toHaveAttribute("data-attachment-context-menu", "true")

    fireEvent.contextMenu(firstFrame, { button: 2, clientX: 40, clientY: 40 })
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }))
    expect(onPreviewImage).toHaveBeenCalledTimes(1)
    normalView.unmount()

    const selectView = renderEmbedList(attachments, { id: "m-select", selectMode: true, onPreviewImage })
    const selectStack = selectView.getByTestId(tid.messageImageStack("m-select", 0))
    const selectFrame = selectView.getByTestId(tid.messageImage("m-select", 0)).closest<HTMLElement>("[data-remote-image-frame]")!
    expect(selectFrame).not.toHaveAttribute("data-attachment-context-menu")
    expect(selectStack).not.toHaveAttribute("data-base-ui-swipe-ignore")
    fireEvent.pointerEnter(selectStack, { pointerType: "mouse" })
    expect(selectStack).toHaveAttribute("data-stack-state", "stacked")
    expect(selectStack.querySelectorAll("button")).toHaveLength(0)
  })

  it("suppresses hover fan-out while scrolling, fans out on deliberate pointermove after settle, and scopes will-change-transform", () => {
    stubMatchMedia({ hoverCapable: true })
    const attachments = Array.from({ length: 3 }, (_, i) => makeImage(i))
    const message = makeMessage("m-scroll-stack", attachments)
    const visibleAttachments = attachments.map((attachment, index) => ({ attachment, index }))
    const view = renderCommunity(
      <div data-message-rows="" data-scrolling="true">
        <MessageImageStack
          message={message}
          items={visibleAttachments}
        />
      </div>,
    )

    const rowsEl = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const stack = view.getByTestId(tid.messageImageStack("m-scroll-stack", 0))
    const cards = Array.from(stack.querySelectorAll<HTMLElement>("[data-stack-card-slot]"))

    // Resting cards omit will-change-transform and scope transitions to transform/opacity
    expect(cards.every((card) => !card.className.includes("will-change-transform"))).toBe(true)
    expect(cards.every((card) => card.className.includes("message-image-stack-card-transition"))).toBe(true)
    expect(cards.every((card) => !card.className.includes("transition-all"))).toBe(true)

    // PointerEnter while scrolling is suppressed
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    fireEvent.pointerEnter(cards[1]!, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(stack).not.toHaveAttribute("data-stack-highlighted-slot")

    // Once scrolling settles, deliberate pointerMove fans out and promotes will-change-transform
    delete rowsEl.dataset.scrolling
    fireEvent.pointerMove(cards[1]!, { pointerType: "mouse", clientX: 60, clientY: 60 })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    expect(stack).toHaveAttribute("data-stack-highlighted-slot", "1")
    expect(cards.every((card) => card.className.includes("will-change-transform"))).toBe(true)
  })

  it.each([3, 4])("settles a %i-card stack smoothly via hidden reposition without zIndex flash on both left and right swipes", (count) => {
    vi.useFakeTimers()
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }))
    const attachments = Array.from({ length: count }, (_, i) => makeImage(i))
    const view = renderEmbedList(attachments, { id: `m-settle-${count}` })
    const stack = view.getByTestId(tid.messageImageStack(`m-settle-${count}`, 0))

    // Swipe left: advances 0 -> 1 and throws card 0 left while fading to opacity-0
    fireEvent.touchStart(stack, { touches: [{ clientX: 200, clientY: 60 }] })
    fireEvent.touchMove(stack, { touches: [{ clientX: 120, clientY: 62 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 120, clientY: 62 }] })

    expect(stack).toHaveAttribute("data-stack-active-index", "1")
    expect(stack).toHaveAttribute("data-stack-throwing", "true")
    const thrownCard = stack.querySelector<HTMLElement>('[data-stack-card-index="0"]')!
    expect(thrownCard).toHaveAttribute("data-stack-card-slot", String(count - 1))
    expect(thrownCard).toHaveAttribute("data-stack-card-throwing", "true")
    expect(thrownCard.className).toContain("opacity-0")
    expect(thrownCard.className).toContain("duration-150")
    expect(Number(thrownCard.style.zIndex)).toBe(count + 2)
    expect(thrownCard.style.transform).toContain("translate3d(-160px")

    // After throw-out finishes (150ms), card snaps to back slot + zIndex=1 while still hidden (opacity-0, transition-none)
    act(() => { vi.advanceTimersByTime(150) })
    expect(stack).toHaveAttribute("data-stack-throwing", "true")
    expect(thrownCard).toHaveAttribute("data-stack-card-throwing", "settle")
    expect(thrownCard.className).toContain("opacity-0")
    expect(thrownCard.className).toContain("transition-none")
    expect(Number(thrownCard.style.zIndex)).toBe(1)
    expect(thrownCard.style.transform).not.toContain("-160px")

    // After two animation frames, throw clears and card fades back in at the back slot without remounting
    act(() => { vi.advanceTimersByTime(50) })
    expect(stack).not.toHaveAttribute("data-stack-throwing")
    expect(thrownCard).not.toHaveAttribute("data-stack-card-throwing")
    expect(thrownCard.className).not.toContain("opacity-0")
    expect(thrownCard.className).toContain("message-image-stack-card-transition")
    expect(Number(thrownCard.style.zIndex)).toBe(1)
    expect(stack.querySelector('[data-stack-card-index="0"]')).toBe(thrownCard)

    // Swipe right next: returns 1 -> 0, throws card 1 right, and settles silently at slot 1
    fireEvent.touchStart(stack, { touches: [{ clientX: 80, clientY: 60 }] })
    fireEvent.touchMove(stack, { touches: [{ clientX: 160, clientY: 62 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 160, clientY: 62 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "0")
    const secondThrown = stack.querySelector<HTMLElement>('[data-stack-card-index="1"]')!
    expect(secondThrown).toHaveAttribute("data-stack-card-slot", "1")
    expect(secondThrown.style.transform).toContain("translate3d(160px")
    act(() => { vi.advanceTimersByTime(150) })
    expect(secondThrown).toHaveAttribute("data-stack-card-throwing", "settle")
    expect(Number(secondThrown.style.zIndex)).toBe(count - 1)
    act(() => { vi.advanceTimersByTime(50) })
    expect(stack).not.toHaveAttribute("data-stack-throwing")
    expect(stack.querySelector('[data-stack-card-index="1"]')).toBe(secondThrown)
  })

  it.each([
    { count: 3, width: 300, height: 900, expectedRatio: 3 / 4 },
    { count: 3, width: 800, height: 600, expectedRatio: 4 / 3 },
    { count: 4, width: 600, height: 600, expectedRatio: 1 },
    { count: 4, width: 800, height: 600, expectedRatio: 4 / 3 },
    { count: 6, width: 800, height: 600, expectedRatio: 4 / 3 },
  ])("reserves responsive rotation overhang height in container paddingBottom for $count images ($width x $height)", ({ count, width, height, expectedRatio }) => {
    const attachments: Attachment[] = [
      ...Array.from({ length: count }, (_, i) => makeImage(i, width, height)),
      makeFile(count),
    ]
    const view = renderEmbedList(attachments, { id: `m-reserve-${count}-${width}x${height}` })
    const stack = view.getByTestId(tid.messageImageStack(`m-reserve-${count}-${width}x${height}`, 0))
    const outer = stack.parentElement!
    const expected = computeStackBottomOverhang({
      visibleCount: Math.min(count, 4),
      aspectRatio: expectedRatio,
    })

    expect(outer.className).toContain("pt-1.5")
    expect(outer.className).not.toContain("py-1.5")
    expect(outer.style.paddingBottom).toBe(expected.css)
  })

  it("hides redundant Save file on stacked image context menu when Save photo is available", async () => {
    const attachments = Array.from({ length: 3 }, (_, i) => makeImage(i))
    try {
      setTransferCapabilitiesOverrideForTest({
        copyText: true,
        copyImage: true,
        saveImageToPhotos: true,
        saveVideoToPhotos: true,
        saveToFiles: true,
        shareText: true,
        shareFile: true,
        maxFileBytes: 100 * 1024 * 1024,
        maxCopyImageBytes: 10 * 1024 * 1024,
        nativeMobileTransfer: true,
      })
      const mobileView = renderEmbedList(attachments, { id: "m-photos", onPreviewImage: vi.fn() })
      const frame = mobileView
        .getByTestId(tid.messageImage("m-photos", 0))
        .closest<HTMLElement>("[data-remote-image-frame]")!
      fireEvent.contextMenu(frame, { button: 2, clientX: 40, clientY: 40 })
      await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
      expect(screen.getByRole("menuitem", { name: "Open" })).toBeInTheDocument()
      expect(screen.getByRole("menuitem", { name: "Copy" })).toBeInTheDocument()
      expect(screen.getByRole("menuitem", { name: "Save photo" })).toBeInTheDocument()
      expect(screen.getByRole("menuitem", { name: "Share" })).toBeInTheDocument()
      expect(screen.queryByRole("menuitem", { name: /^(Save file|Download)$/ })).not.toBeInTheDocument()
      mobileView.unmount()

      setTransferCapabilitiesOverrideForTest({
        copyText: true,
        copyImage: false,
        saveImageToPhotos: false,
        saveVideoToPhotos: false,
        saveToFiles: true,
        shareText: false,
        shareFile: false,
        maxFileBytes: 100 * 1024 * 1024,
        maxCopyImageBytes: 10 * 1024 * 1024,
        nativeMobileTransfer: false,
      })
      const webView = renderEmbedList(attachments, { id: "m-web", onPreviewImage: vi.fn() })
      const webFrame = webView
        .getByTestId(tid.messageImage("m-web", 0))
        .closest<HTMLElement>("[data-remote-image-frame]")!
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"))
      fireEvent.contextMenu(webFrame, { button: 2, clientX: 40, clientY: 40 })
      await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
      const downloadItem = screen.getByRole("menuitem", { name: "Download" })
      expect(downloadItem).toBeInTheDocument()
      expect(screen.queryByRole("menuitem", { name: "Save photo" })).not.toBeInTheDocument()
      fireEvent.click(downloadItem)
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
    } finally {
      setTransferCapabilitiesOverrideForTest(null)
    }
  })
})

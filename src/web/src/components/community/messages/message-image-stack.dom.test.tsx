import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import type { Attachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { MessageEmbedList } from "./message-embed-list"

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
  } = {},
) {
  const id = options.id ?? "m1"
  const message = makeMessage(id, attachments)
  const visibleAttachments = attachments.map((attachment, index) => ({ attachment, index }))
  return renderCommunity(
    <div onPointerDown={options.onParentPointerDown}>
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

  it("fans out via CSS transform on hover and focus-within with width-clamped step, and collapses on leave/blur", () => {
    const attachments = Array.from({ length: 5 }, (_, i) => makeImage(i, 800, 600))
    const view = renderEmbedList(attachments, { id: "m-fan", onPreviewImage: vi.fn() })
    const stack = view.getByTestId(tid.messageImageStack("m-fan", 0))
    const outer = stack.parentElement!

    Object.defineProperty(outer, "clientWidth", { configurable: true, value: 420 })
    const measureFrame = stack.firstElementChild as HTMLElement
    Object.defineProperty(measureFrame, "offsetWidth", { configurable: true, value: 180 })

    // Hover with mouse fans out and clamps step to floor((420 - 180) / 3) = 80px
    fireEvent.pointerEnter(stack, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    expect(stack).toHaveAttribute("data-stack-fan-step", "80")

    const cards = Array.from(stack.querySelectorAll<HTMLElement>("[data-stack-card-slot]"))
    expect(cards[0]?.style.transform).toBe("translate3d(0px, 0px, 0) rotate(0deg)")
    expect(cards[1]?.style.transform).toBe("translate3d(80px, 0px, 0) rotate(0deg)")
    expect(cards[2]?.style.transform).toBe("translate3d(160px, 0px, 0) rotate(0deg)")
    expect(cards[3]?.style.transform).toBe("translate3d(240px, 0px, 0) rotate(0deg)")
    expect(stack.querySelector<HTMLElement>("[data-stack-overflow-badge]")?.className).toContain("opacity-100")

    // Leaving collapses back to angled stack
    fireEvent.pointerLeave(stack, { pointerType: "mouse" })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
    expect(cards[1]?.style.transform).toContain("rotate(2.5deg)")

    // Keyboard focus-within fans out and moving focus inside keeps it expanded
    const buttons = stack.querySelectorAll<HTMLButtonElement>("button")
    fireEvent.focus(buttons[0]!)
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    fireEvent.blur(buttons[0]!, { relatedTarget: buttons[1]! })
    expect(stack).toHaveAttribute("data-stack-state", "expanded")
    fireEvent.blur(buttons[1]!, { relatedTarget: document.body })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")
  })

  it("cycles top card on horizontal touch swipe without opening Lightbox, and opens Lightbox gallery at clicked image on tap", () => {
    const onPreviewImage = vi.fn()
    const onParentPointerDown = vi.fn()
    const attachments = Array.from({ length: 5 }, (_, i) => makeImage(i))
    const view = renderEmbedList(attachments, { id: "m-touch", onPreviewImage, onParentPointerDown })
    const stack = view.getByTestId(tid.messageImageStack("m-touch", 0))

    // Touch pointerEnter does not trigger desktop hover fan-out
    fireEvent.pointerEnter(stack, { pointerType: "touch" })
    expect(stack).toHaveAttribute("data-stack-state", "stacked")

    // Touch pointerDown stops React propagation so parent row swipe-to-reply does not steal stack swipes
    fireEvent.pointerDown(stack, { pointerType: "touch" })
    expect(onParentPointerDown).not.toHaveBeenCalled()

    // Swipe left cycles top card 0 -> 1 and suppresses trailing click
    fireEvent.touchStart(stack, { touches: [{ clientX: 200, clientY: 80 }] })
    fireEvent.touchMove(stack, { touches: [{ clientX: 120, clientY: 84 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 120, clientY: 84 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "1")
    expect(stack.querySelector<HTMLElement>('[data-stack-card-slot="0"]')).toHaveAttribute("data-stack-card-index", "1")

    const topImageAfterLeft = view.getByTestId(tid.messageImage("m-touch", 1))
    fireEvent.click(topImageAfterLeft.closest("button")!)
    expect(onPreviewImage).not.toHaveBeenCalled()

    // Swipe right cycles back 1 -> 0 -> 4
    fireEvent.touchStart(stack, { touches: [{ clientX: 100, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 180, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "0")

    fireEvent.touchStart(stack, { touches: [{ clientX: 100, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 180, clientY: 82 }] })
    expect(stack).toHaveAttribute("data-stack-active-index", "4")

    // A fresh tap opens Lightbox at the clicked image with full gallery of all 5 images
    fireEvent.touchStart(stack, { touches: [{ clientX: 120, clientY: 80 }] })
    fireEvent.touchEnd(stack, { changedTouches: [{ clientX: 122, clientY: 81 }] })
    const topCardImage = view.getByTestId(tid.messageImage("m-touch", 4))
    fireEvent.click(topCardImage.closest("button")!)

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
    fireEvent.pointerEnter(selectStack, { pointerType: "mouse" })
    expect(selectStack).toHaveAttribute("data-stack-state", "stacked")
    expect(selectStack.querySelectorAll("button")).toHaveLength(0)
  })
})

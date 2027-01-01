import React from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { preloadMessageRichBlocks } from "@/components/community/messages/message-rich-blocks-lazy"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})
import { fireEvent, screen, waitFor, within } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { FileAttachment, Msg } from "@/lib/community/models/message"
import { useOutsideDismiss } from "@/hooks/use-outside-dismiss"

const mocks = vi.hoisted(() => ({
  breakpoint: "desktop" as "desktop" | "mobile" | "unknown",
  identityCalls: 0,
  trackAnalyticsEvent: vi.fn(),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
  useIsMobile: () => mocks.breakpoint === "mobile",
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const canonical = new Map([
    ["user_gus", { id: "user_gus", name: "Gus", avatar: "/landing/people/lin.webp" }],
    ["user_alli", { id: "user_alli", name: "Alli", avatar: "/landing/people/nina.webp" }],
  ])
  return {
    ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
    useCanonicalIdentitiesByUserId: (_ids: readonly string[], enabled = true) => {
      if (enabled) mocks.identityCalls += 1
      return canonical
    },
  }
})

import { ChannelPinnedBar } from "./channel-pinned-bar"

const FILE_ATTACHMENT: FileAttachment = {
  id: "att_file_1",
  kind: "file",
  name: "release-checklist.pdf",
  contentType: "application/pdf",
  url: "/attachments/release-checklist.pdf",
  size: "248 KB",
}

const PIN_LIST: Msg[] = [
  {
    id: "msg_latest",
    type: "chat",
    seq: 105,
    authorId: "user_gus",
    authorName: "Stale author",
    content: "Run `pnpm check:ui` before opening the PR.",
    createdAt: "2026-12-28T03:57:00.000Z",
    attachments: [
      FILE_ATTACHMENT,
      {
        id: "att_img_1",
        kind: "image",
        name: "spec-preview.png",
        url: "/attachments/spec-preview.png",
        thumbnailUrl: "/attachments/spec-preview-thumb.png",
        width: 800,
        height: 600,
      },
    ],
    pages: [{ kind: "alook_page", id: "page_1", type: "docs", title: "Release Runbook" }],
  },
  {
    id: "msg_older",
    type: "chat",
    seq: 90,
    authorId: "user_alli",
    content: "Keep semantic proximity tight inside groups.",
    createdAt: "2026-12-27T08:40:00.000Z",
  },
]

describe("ChannelPinnedBar", () => {
  beforeEach(() => {
    mocks.breakpoint = "desktop"
    mocks.identityCalls = 0
    mocks.trackAnalyticsEvent.mockClear()
  })

  it("renders nothing and skips identity subscriptions when there are 0 pins and dialog is closed", () => {
    const view = render(<ChannelPinnedBar pinned={[]} open={false} onOpenChange={vi.fn()} />)
    expect(view.container.firstChild).toBeNull()
    expect(mocks.identityCalls).toBe(0)
  })

  it("renders the inset floating strip with nowrap count pill and toggles open with telemetry", () => {
    const onOpenChange = vi.fn()
    const view = render(<ChannelPinnedBar pinned={[PIN_LIST[0]!]} open={false} onOpenChange={onOpenChange} />)
    const bar = view.getByRole("button", { name: /1 pinned/i })
    expect(bar).toHaveAttribute("aria-expanded", "false")
    expect(bar).toHaveClass("bg-card", "hover:bg-muted")
    expect(bar).not.toHaveClass("hover:bg-accent/50")
    expect(bar).not.toHaveClass("hover:bg-accent")
    expect(bar).toHaveTextContent("Gus:")
    expect(bar).toHaveTextContent("Run pnpm check:ui before opening the PR.")
    expect(within(bar).getByText("1 pinned").parentElement?.className).toContain("whitespace-nowrap")
    fireEvent.click(bar)
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "pinned_messages.open",
      surface: "channel_pinned_bar",
    })

    view.rerender(<ChannelPinnedBar pinned={PIN_LIST} open onOpenChange={onOpenChange} />)
    expect(view.getByRole("button", { name: /2 pinned/i })).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(view.getByRole("button", { name: /2 pinned/i }))
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it("renders attachment, page, and empty fallback previews cleanly in the strip and card", () => {
    const cases: Array<{ msg: Msg; expected: string }> = [
      {
        msg: {
          id: "m_img",
          type: "chat",
          seq: 1,
          authorId: "user_gus",
          content: "",
          attachments: [{ kind: "image", name: "photo.png", url: "/img.png" }],
        },
        expected: "photo.png",
      },
      {
        msg: {
          id: "m_file",
          type: "chat",
          seq: 2,
          authorId: "user_gus",
          content: "",
          attachments: [{ kind: "file", name: "", url: "/doc.bin", size: "1 KB" }],
        },
        expected: "Attachment",
      },
      {
        msg: {
          id: "m_page",
          type: "chat",
          seq: 4,
          authorId: "user_gus",
          content: "",
          pages: [{ kind: "alook_page", id: "p1", type: "docs", title: "Spec Doc" }],
        },
        expected: "Spec Doc",
      },
      {
        msg: { id: "m_empty", type: "chat", seq: 6, authorId: "user_gus", content: "" },
        expected: "Pinned message",
      },
      {
        msg: {
          id: "m_html_preview",
          type: "chat",
          seq: 7,
          authorId: "user_gus",
          content: "<!-- hidden --> [alook-html-preview](att_h1) [alook-ui](orphan)",
          attachments: [
            {
              id: "att_h1",
              kind: "file",
              name: "demo.html",
              contentType: "text/html",
              url: "/attachments/att_h1",
              size: "1 KB",
              sizeBytes: 1024,
            },
          ],
        },
        expected: "Web preview",
      },
    ]

    for (const testCase of cases) {
      const view = render(<ChannelPinnedBar pinned={[testCase.msg]} open onOpenChange={vi.fn()} />)
      const btn = view.getByRole("button", { name: /1 pinned/i })
      expect(btn).toHaveTextContent(testCase.expected)
      expect(btn.textContent).not.toContain("alook-html-preview")
      expect(btn.textContent).not.toContain("alook-ui")
      expect(btn.textContent).not.toContain("hidden")
      view.unmount()
    }
  })

  it("renders canonical author/time, MessageBody + embeds, deduplicates inline HTML previews, and gates Unpin", () => {
    const onOpenChange = vi.fn()
    const onJump = vi.fn()
    const onUnpin = vi.fn()
    const onPreviewAttachment = vi.fn()
    const htmlAttachment: FileAttachment = {
      id: "att_html_1",
      kind: "file",
      name: "demo.html",
      contentType: "text/html",
      url: "/attachments/att_html_1",
      size: "2 KB",
    }
    const pinsWithInlineHtml: Msg[] = [
      PIN_LIST[0]!,
      {
        ...PIN_LIST[1]!,
        content: "Preview below:\n\n[alook-html-preview](att_html_1)",
        attachments: [htmlAttachment, FILE_ATTACHMENT],
      },
    ]

    const view = render(
      <ChannelPinnedBar
        pinned={pinsWithInlineHtml}
        open
        onOpenChange={onOpenChange}
        canManagePins
        onJumpToMessage={onJump}
        onUnpinMessage={onUnpin}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )

    const dialog = view.getByRole("dialog", { name: "Pinned messages" })
    expect(dialog).toBeVisible()
    expect(view.queryByText("Stale author")).toBeNull()
    expect(dialog.querySelector("time")).toHaveAttribute("datetime", "2026-12-28T03:57:00.000Z")
    expect(dialog.querySelector("code")).toHaveTextContent("pnpm check:ui")
    expect(dialog).toHaveTextContent("Release Runbook")
    // Embedded HTML preview attachment must not be duplicated as a second file card in MessageEmbedList.
    expect(within(dialog).queryByRole("button", { name: /demo\.html/ })).toBeNull()
    const pdfButtons = within(dialog).getAllByRole("button", { name: /Preview release-checklist\.pdf/ })
    expect(pdfButtons).toHaveLength(2)
    fireEvent.click(pdfButtons[0]!)
    expect(onPreviewAttachment).toHaveBeenCalledExactlyOnceWith(FILE_ATTACHMENT)

    const jumpButtons = view.getAllByRole("button", { name: "Jump" })
    expect(jumpButtons).toHaveLength(2)
    fireEvent.click(jumpButtons[1]!)
    expect(onJump).toHaveBeenCalledExactlyOnceWith(90)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "pinned_messages.jump",
      surface: "channel_pinned_bar",
    })

    // Non-managers must never see Unpin buttons.
    view.rerender(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={onOpenChange}
        canManagePins={false}
        onJumpToMessage={onJump}
        onUnpinMessage={onUnpin}
      />,
    )
    expect(view.queryByRole("button", { name: "Unpin message" })).toBeNull()
  })

  it("deduplicates rapid double-clicks on Unpin and re-enables after async settlement", async () => {
    let settleUnpin: () => void = () => {}
    const onUnpin = vi.fn(() => new Promise<void>((resolve) => { settleUnpin = resolve }))
    const view = render(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={vi.fn()}
        canManagePins
        onUnpinMessage={onUnpin}
      />,
    )
    const unpinBtn = view.getAllByRole("button", { name: "Unpin message" })[0]!
    fireEvent.click(unpinBtn)
    fireEvent.click(unpinBtn)
    expect(onUnpin).toHaveBeenCalledExactlyOnceWith("msg_latest")
    expect(unpinBtn).toBeDisabled()
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "pinned_messages.unpin",
      surface: "channel_pinned_bar",
    })

    settleUnpin()
    await waitFor(() => expect(unpinBtn).not.toBeDisabled())

    // Synchronous throw and rejected promise both release the pending lock so retry works.
    const throwingUnpin = vi.fn()
      .mockImplementationOnce(() => { throw new Error("AbortError") })
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(undefined)
    view.rerender(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={vi.fn()}
        canManagePins
        onUnpinMessage={throwingUnpin}
      />,
    )
    const retryBtn = view.getAllByRole("button", { name: "Unpin message" })[0]!
    fireEvent.click(retryBtn)
    expect(retryBtn).not.toBeDisabled()
    fireEvent.click(retryBtn)
    await waitFor(() => expect(retryBtn).not.toBeDisabled())
    fireEvent.click(retryBtn)
    await waitFor(() => expect(retryBtn).not.toBeDisabled())
    expect(throwingUnpin).toHaveBeenCalledTimes(3)
  })

  it("promotes to a portaled canonical bottom Sheet on mobile preserving data-slot=sheet-content", async () => {
    mocks.breakpoint = "mobile"
    const onOpenChange = vi.fn()
    const view = render(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={onOpenChange}
        canManagePins
        onJumpToMessage={vi.fn()}
        onUnpinMessage={vi.fn()}
      />,
    )
    const dialog = screen.getByRole("dialog", { name: "Pinned messages" })
    expect(dialog).toBeVisible()
    expect(dialog).toHaveAttribute("data-slot", "sheet-content")
    expect(dialog).toHaveAttribute("data-channel-pinned-dialog", "")
    expect(dialog).toHaveAttribute("data-side", "bottom")
    expect(view.container.contains(dialog)).toBe(false)
    expect(within(dialog).getByRole("button", { name: "Close" }).className).toContain("size-11")
    expect(within(dialog).getAllByRole("button", { name: "Jump" })[0]!).toHaveClass(
      "h-7",
      "min-w-11",
      "alook-btn-touch",
    )
    expect(within(dialog).getAllByRole("button", { name: "Unpin message" })[0]!.className).toContain("size-11")

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)

    // Closing even after the last pin is removed transitions cleanly via Sheet open={false}.
    view.rerender(
      <ChannelPinnedBar
        pinned={[]}
        open={false}
        onOpenChange={onOpenChange}
        canManagePins
        onJumpToMessage={vi.fn()}
        onUnpinMessage={vi.fn()}
      />,
    )
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pinned messages" })).toBeNull())
  })

  it("dismisses desktop popover on Escape/Close with focus return, and yields Escape to open child overlays", () => {
    const onOpenChange = vi.fn()
    const view = render(
      <div>
        <button type="button" data-testid="outside-el">Outside</button>
        <div data-sonner-toast="true">
          <button type="button" data-testid="toast-btn">Toast action</button>
        </div>
        <ChannelPinnedBar pinned={PIN_LIST} open onOpenChange={onOpenChange} />
      </div>,
    )
    const trigger = view.getByRole("button", { name: /2 pinned/i })
    const dialog = view.getByRole("dialog", { name: "Pinned messages" })

    // Clicking inside dialog, toast, or trigger must not trigger outside dismiss.
    fireEvent.pointerDown(dialog)
    fireEvent.pointerDown(view.getByTestId("toast-btn"))
    fireEvent.pointerDown(trigger)
    expect(onOpenChange).not.toHaveBeenCalled()

    // Open child dialog or popover must own Escape without pinned bar swallowing or closing.
    for (const slot of ["dialog-content", "popover-content"]) {
      const childOverlay = document.createElement("div")
      childOverlay.dataset.slot = slot
      document.body.appendChild(childOverlay)
      const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
      document.dispatchEvent(esc)
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(esc.defaultPrevented).toBe(false)
      childOverlay.remove()
    }

    // Non-Escape key does nothing.
    fireEvent.keyDown(document, { key: "Enter" })
    expect(onOpenChange).not.toHaveBeenCalled()

    // Escape dismisses and restores focus to trigger.
    const closeBtn = within(dialog).getByRole("button", { name: "Close" })
    closeBtn.focus()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    expect(document.activeElement).toBe(trigger)

    // Close button also restores focus to trigger.
    closeBtn.focus()
    fireEvent.click(closeBtn)
    expect(onOpenChange).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(trigger)

    // Outside click dismisses without stealing focus back to trigger.
    const outsideEl = view.getByTestId("outside-el")
    outsideEl.focus()
    fireEvent.pointerDown(outsideEl)
    fireEvent.pointerUp(outsideEl)
    fireEvent.click(outsideEl)
    expect(onOpenChange).toHaveBeenCalledTimes(3)
    expect(document.activeElement).toBe(outsideEl)
  })

  it("handles loading, error/retry, cached-pin refresh error, and empty states cleanly", () => {
    const onRetry = vi.fn()
    const onJump = vi.fn()
    const view = render(
      <ChannelPinnedBar
        pinned={[]}
        pinnedLoading
        pinnedKnown={false}
        open
        onOpenChange={vi.fn()}
        onRetryPinned={onRetry}
      />,
    )
    expect(view.queryByText("No pinned messages yet")).toBeNull()
    expect(view.container.querySelector('[data-slot="skeleton"]')).not.toBeNull()

    view.rerender(
      <ChannelPinnedBar
        pinned={[]}
        pinnedLoading={false}
        pinnedKnown={false}
        pinnedError
        open
        onOpenChange={vi.fn()}
        onRetryPinned={onRetry}
      />,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Could not load pinned messages.")
    fireEvent.click(view.getByRole("button", { name: "Retry pinned messages" }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // Retains cached pin and Jump while background refresh fails.
    view.rerender(
      <ChannelPinnedBar
        pinned={[PIN_LIST[1]!]}
        pinnedLoading={false}
        pinnedKnown
        pinnedError
        open
        onOpenChange={vi.fn()}
        onRetryPinned={onRetry}
        onJumpToMessage={onJump}
      />,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Could not refresh pinned messages.")
    expect(view.getByRole("dialog", { name: "Pinned messages" })).toHaveTextContent("Keep semantic proximity")
    fireEvent.click(view.getByRole("button", { name: "Jump" }))
    expect(onJump).toHaveBeenCalledExactlyOnceWith(90)

    view.rerender(
      <ChannelPinnedBar
        pinned={[]}
        pinnedLoading={false}
        pinnedKnown
        pinnedError={false}
        open
        onOpenChange={vi.fn()}
        onRetryPinned={onRetry}
      />,
    )
    expect(view.getByText("No pinned messages yet")).toBeVisible()
  })

  it("ignores defaultPrevented Escape events in useOutsideDismiss", () => {
    const onDismiss = vi.fn()
    function Harness() {
      useOutsideDismiss(true, onDismiss, () => true, { escape: true })
      return <div />
    }
    render(<Harness />)
    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    prevented.preventDefault()
    document.dispatchEvent(prevented)
    expect(onDismiss).not.toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})

import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, within } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { FileAttachment, Msg } from "@/lib/community/models/message"
import { useEscapeDismiss } from "@/hooks/use-escape-dismiss"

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
    const view = render(
      <ChannelPinnedBar
        pinned={[]}
        open={false}
        onOpenChange={vi.fn()}
      />,
    )
    expect(view.container.firstChild).toBeNull()
    expect(mocks.identityCalls).toBe(0)
  })

  it("renders the inset floating strip for 1-pin and multi-pin states and toggles open with telemetry", () => {
    const onOpenChange = vi.fn()
    const view = render(
      <ChannelPinnedBar
        pinned={[PIN_LIST[0]!]}
        open={false}
        onOpenChange={onOpenChange}
      />,
    )
    const bar = view.getByRole("button", { name: /1 pinned/i })
    expect(bar).toHaveAttribute("aria-expanded", "false")
    expect(bar).toHaveTextContent("Gus:")
    expect(bar).toHaveTextContent("Run pnpm check:ui before opening the PR.")
    fireEvent.click(bar)
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "pinned_messages.open",
      surface: "channel_pinned_bar",
    })

    view.rerender(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={onOpenChange}
      />,
    )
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
          attachments: [{ kind: "image", name: "", url: "/img.png" }],
        },
        expected: "Image",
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
          id: "m_multi_att",
          type: "chat",
          seq: 3,
          authorId: "user_gus",
          content: "",
          attachments: [
            { kind: "image", name: "a.png", url: "/a.png" },
            { kind: "image", name: "b.png", url: "/b.png" },
          ],
        },
        expected: "2 attachments",
      },
      {
        msg: {
          id: "m_page",
          type: "chat",
          seq: 4,
          authorId: "user_gus",
          content: "",
          pages: [{ kind: "alook_page", id: "p1", type: "docs", title: "" }],
        },
        expected: "Page",
      },
      {
        msg: {
          id: "m_pages",
          type: "chat",
          seq: 5,
          authorId: "user_gus",
          content: "",
          pages: [
            { kind: "alook_page", id: "p1", type: "docs", title: "A" },
            { kind: "alook_page", id: "p2", type: "slides", title: "B" },
          ],
        },
        expected: "2 pages",
      },
      {
        msg: {
          id: "m_empty",
          type: "chat",
          seq: 6,
          authorId: "user_gus",
          content: "",
        },
        expected: "Pinned message",
      },
    ]

    for (const testCase of cases) {
      const view = render(
        <ChannelPinnedBar
          pinned={[testCase.msg]}
          open
          onOpenChange={vi.fn()}
        />,
      )
      expect(view.getByRole("button", { name: /1 pinned/i })).toHaveTextContent(testCase.expected)
      view.unmount()
    }
  })

  it("renders aligned desktop dialog with MessageBody, attachments, Jump, and canManagePins-gated Unpin", () => {
    const onOpenChange = vi.fn()
    const onJump = vi.fn()
    const onUnpin = vi.fn()
    const onPreviewImage = vi.fn()
    const onPreviewAttachment = vi.fn()

    const view = render(
      <ChannelPinnedBar
        pinned={PIN_LIST}
        open
        onOpenChange={onOpenChange}
        canManagePins
        onJumpToMessage={onJump}
        onUnpinMessage={onUnpin}
        onPreviewImage={onPreviewImage}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )

    const dialog = view.getByRole("dialog", { name: "Pinned Messages" })
    expect(dialog).toBeVisible()
    expect(dialog.querySelector("code")).toHaveTextContent("pnpm check:ui")
    expect(dialog).toHaveTextContent("Release Runbook")

    fireEvent.click(within(dialog).getByRole("button", { name: /release-checklist\.pdf/i }))
    expect(onPreviewAttachment).toHaveBeenCalledExactlyOnceWith(FILE_ATTACHMENT)

    fireEvent.click(within(dialog).getByRole("button", { name: /spec-preview\.png/i }))
    expect(onPreviewImage).toHaveBeenCalledExactlyOnceWith({
      attachmentId: "att_img_1",
      originalUrl: "/attachments/spec-preview.png",
      thumbnailUrl: "/attachments/spec-preview-thumb.png",
      name: "spec-preview.png",
      width: 800,
      height: 600,
    })

    const unpinButtons = view.getAllByRole("button", { name: "Unpin message" })
    expect(unpinButtons).toHaveLength(2)
    fireEvent.click(unpinButtons[0]!)
    expect(onUnpin).toHaveBeenCalledExactlyOnceWith("msg_latest")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "pinned_messages.unpin",
      surface: "channel_pinned_bar",
    })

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

  it("promotes to an opaque bottom sheet on mobile with 44px touch targets", () => {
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
    expect(view.container.querySelector('[data-slot="channel-pinned-sheet-backdrop"]')).not.toBeNull()
    const dialog = view.getByRole("dialog", { name: "Pinned Messages" })
    expect(dialog).toBeVisible()
    expect(view.getByRole("button", { name: "Close" }).className).toContain("size-11")
    expect(view.getAllByRole("button", { name: "Jump" })[0]!.className).toContain("min-h-11")
    expect(view.getAllByRole("button", { name: "Unpin message" })[0]!.className).toContain("size-11")

    fireEvent.click(view.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("dismisses on Escape and outside click while exempting dialog, trigger, and child overlays", () => {
    const onOpenChange = vi.fn()
    const view = render(
      <div>
        <button type="button" data-testid="outside-el">Outside</button>
        <div data-sonner-toast="true">
          <button type="button" data-testid="toast-btn">Toast action</button>
        </div>
        <ChannelPinnedBar
          pinned={PIN_LIST}
          open
          onOpenChange={onOpenChange}
        />
      </div>,
    )

    // Clicking inside dialog or toast must not trigger outside dismiss.
    fireEvent.pointerDown(view.getByRole("dialog", { name: "Pinned Messages" }))
    fireEvent.pointerDown(view.getByTestId("toast-btn"))
    fireEvent.pointerDown(view.getByRole("button", { name: /2 pinned/i }))
    expect(onOpenChange).not.toHaveBeenCalled()

    // Non-Escape key does nothing.
    fireEvent.keyDown(document, { key: "Enter" })
    expect(onOpenChange).not.toHaveBeenCalled()

    // Escape dismisses cleanly.
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)

    // Outside click dismisses cleanly without passing through.
    const outsideEl = view.getByTestId("outside-el")
    fireEvent.pointerDown(outsideEl)
    fireEvent.pointerUp(outsideEl)
    fireEvent.click(outsideEl)
    expect(onOpenChange).toHaveBeenCalledTimes(2)
  })

  it("handles loading, error/retry, and empty states when opened with 0 pins", () => {
    const onRetry = vi.fn()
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
    expect(onRetry).toHaveBeenCalledOnce()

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

  it("honors shouldIgnore on useEscapeDismiss", () => {
    const onDismiss = vi.fn()
    function Harness({ ignore }: { ignore: boolean }) {
      useEscapeDismiss(true, onDismiss, () => ignore)
      return <div />
    }
    const view = render(<Harness ignore />)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onDismiss).not.toHaveBeenCalled()

    view.rerender(<Harness ignore={false} />)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})

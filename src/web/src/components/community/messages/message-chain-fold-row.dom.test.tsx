import React from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook, screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import type { FileAttachment, Msg } from "@/lib/community/models/message"
import type { MessageChainFoldAttachment } from "@/lib/community/messages/message-list-items"
import { MessageChainFoldRow } from "./message-chain-fold-row"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})
import { renderMessageListRow } from "./list/message-list-row"
import { useMessageListController, type MessageListController } from "./list/message-list-controller"
import type { ResolvedMessageListProps } from "./list/message-list-types"

const VIEWER_ID = "viewer-1"

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeInterleavedMessages(): Msg[] {
  return [
    { id: "a1", type: "chat", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Fix export overflow", createdAt: atSec(0) },
    { id: "b1", type: "chat", seq: 2, authorId: "member-d", authorName: "Taylor", content: "Refresh release screenshots", createdAt: atSec(5) },
    { id: "a2", type: "chat", seq: 3, authorId: "member-a", authorName: "Alex", replyTo: { id: "a1", authorId: VIEWER_ID, authorName: "Viewer", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) },
    { id: "a3", type: "chat", seq: 4, authorId: "member-b", authorName: "Sam", replyTo: { id: "a2", authorId: "member-a", authorName: "Alex", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) },
    { id: "a4", type: "chat", seq: 5, authorId: "member-b", authorName: "Sam", replyTo: { id: "a3", authorId: "member-b", authorName: "Sam", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) },
    { id: "a5", type: "chat", seq: 6, authorId: "member-a", authorName: "Alex", replyTo: { id: "a4", authorId: "member-b", authorName: "Sam", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) },
    { id: "b2", type: "chat", seq: 7, authorId: "member-c", authorName: "Maya", replyTo: { id: "b1", authorId: "member-d", authorName: "Taylor", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) },
    { id: "b3", type: "chat", seq: 8, authorId: "member-d", authorName: "Taylor", replyTo: { id: "b2", authorId: "member-c", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) },
    { id: "b4", type: "chat", seq: 9, authorId: "member-c", authorName: "Maya", replyTo: { id: "b3", authorId: "member-d", authorName: "Taylor", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) },
  ]
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  window.localStorage.clear()
})

describe("MessageChainFoldRow", () => {
  it("renders connector, avatars, and reply quote without any dead Turn off button when collapsed or expanded", () => {
    const onToggleGroup = vi.fn()
    const onJumpTo = vi.fn()
    const { container, rerender } = render(
      <MessageChainFoldRow
        count={3}
        expanded={false}
        participants={[
          { id: "member-a", name: "Alex" },
          { id: "member-b", name: "Sam" },
        ]}
        replyTo={{ id: "a1", authorId: VIEWER_ID, authorName: "Viewer", text: "Fix export overflow" }}
        groupId="a2"
        memberIds={["a2", "a3", "a4"]}
        onToggleGroup={onToggleGroup}
        onJumpTo={onJumpTo}
      />,
    )

    const connectors = container.querySelectorAll('[data-slot="message-chain-fold-connector"]')
    expect(connectors).toHaveLength(1)
    expect((connectors[0] as HTMLElement).style.left).toBe("19px")
    expect((connectors[0] as HTMLElement).style.borderTopLeftRadius).toBe("18px 20px")
    expect(container.querySelectorAll('[data-slot="message-chain-participant-avatar"]')).toHaveLength(2)
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()

    const toggle = screen.getByTestId(tid.messageChainFold)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle.textContent).toBe("3 hidden messages")
    fireEvent.click(toggle)
    expect(onToggleGroup).toHaveBeenCalledWith("a2", ["a2", "a3", "a4"])

    const quote = container.querySelector('[data-slot="message-chain-reply-quote"]') as HTMLButtonElement
    expect(quote.tagName).toBe("BUTTON")
    expect(quote.className).toContain("focus-visible:ring-inset")
    fireEvent.click(quote)
    expect(onJumpTo).toHaveBeenCalledWith("a1")

    rerender(
      <MessageChainFoldRow
        count={3}
        expanded={true}
        participants={[{ id: "member-a", name: "Alex" }]}
        replyTo={{ id: "a1", authorName: "Viewer", text: "Original message was deleted", deleted: true }}
        groupId="a2"
        memberIds={["a2", "a3", "a4"]}
        onToggleGroup={onToggleGroup}
        onJumpTo={onJumpTo}
      />,
    )
    expect(screen.getByTestId(tid.messageChainFold)).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId(tid.messageChainFold).textContent).toBe("Hide 3 messages")
    expect(container.querySelector('[data-slot="message-chain-reply-quote"]')?.tagName).toBe("DIV")
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()
  })

  it("renders a 14px connector without replyTo and handles singular labels and avatarSize=0", () => {
    const onToggleGroup = vi.fn()
    const { container, rerender } = render(
      <MessageChainFoldRow
        count={1}
        expanded={false}
        participants={[{ id: "member-c", name: "Maya" }]}
        avatarSize={32}
        groupId="m1"
        memberIds={["m1"]}
        onToggleGroup={onToggleGroup}
      />,
    )
    const conn = container.querySelector('[data-slot="message-chain-fold-connector"]') as HTMLElement
    expect(conn.style.left).toBe("15px")
    expect(conn.style.borderTopLeftRadius).toBe("14px 14px")
    expect(screen.getByTestId(tid.messageChainFold).textContent).toBe("1 hidden message")

    rerender(
      <MessageChainFoldRow
        count={1}
        expanded={true}
        participants={[]}
        avatarSize={0}
        groupId="m1"
        memberIds={["m1"]}
        onToggleGroup={onToggleGroup}
      />,
    )
    expect(container.querySelector('[data-slot="message-chain-fold-connector"]')).toBeNull()
    expect(screen.getByTestId(tid.messageChainFold).textContent).toBe("Hide 1 message")
  })

  it("renders message_chain_fold and expanded message-chain-rail slots via renderMessageListRow without Turn off", () => {
    const controller = {
      toggleMessageChainGroup: vi.fn(),
      jumpTo: vi.fn(),
      jumped: null,
      selectMode: false,
      selectedIds: new Set<string>(),
      onToggleSelectId: vi.fn(),
      onEnterSelectId: vi.fn(),
    } as unknown as MessageListController
    const listProps = {
      channel: "design-review",
      messages: [],
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      onOpenThread: vi.fn(),
    } as unknown as ResolvedMessageListProps

    const { container } = render(
      <>
        {renderMessageListRow(
          {
            kind: "message_chain_fold",
            key: "message-chain-fold:a2",
            groupId: "a2",
            count: 2,
            expanded: true,
            memberIds: ["a2", "a3"],
            hiddenMessageIds: ["a2", "a3"],
            participants: [{ id: "member-a", name: "Alex" }],
            paddingTop: 8,
            paddingBottom: 4,
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:a2",
            chainRole: "step-first",
            m: { id: "a2", type: "chat", authorId: "member-a", authorName: "Alex", content: "step 1", grouped: false },
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:a3",
            chainRole: "step-last",
            m: { id: "a3", type: "chat", authorId: "member-a", authorName: "Alex", content: "step 2", grouped: true },
          },
          listProps,
          controller,
        )}
      </>,
    )

    expect(container.querySelectorAll('[data-slot="message-chain-rail"]')).toHaveLength(2)
    fireEvent.click(screen.getByTestId(tid.messageChainFold))
    expect(controller.toggleMessageChainGroup).toHaveBeenCalledWith("a2", ["a2", "a3"])
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()
  })

  it("keeps message-chain-rail inside swipe-reply row for avatar and compact rows", () => {
    const controller = {
      toggleMessageChainGroup: vi.fn(),
      jumpTo: vi.fn(),
      jumped: null,
      selectMode: false,
      selectedIds: new Set<string>(),
      onToggleSelectId: vi.fn(),
      onEnterSelectId: vi.fn(),
    } as unknown as MessageListController
    const listProps = {
      channel: "design-review",
      messages: [],
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: false,
      onOpenThread: vi.fn(),
      onReply: vi.fn(),
    } as unknown as ResolvedMessageListProps

    const view = renderCommunity(
      <>
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:s1",
            chainRole: "step-first",
            paddingTop: 4,
            paddingBottom: 4,
            m: {
              id: "s1",
              seq: 1,
              type: "chat",
              authorId: "member-a",
              authorName: "Alex",
              content: "Avatar step-first message",
              grouped: false,
            },
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:s2",
            chainRole: "step-middle",
            paddingTop: 4,
            paddingBottom: 4,
            m: {
              id: "s2",
              seq: 2,
              type: "chat",
              authorId: "member-a",
              authorName: "Alex",
              content: "Compact non-avatar message",
              grouped: true,
            },
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:s3",
            chainRole: "step-last",
            paddingTop: 8,
            paddingBottom: 4,
            m: {
              id: "s3",
              seq: 3,
              type: "chat",
              authorId: "member-b",
              authorName: "Sam",
              content: "Ungrouped mixed-author step-last",
              grouped: false,
            },
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:tail",
            m: {
              id: "tail",
              seq: 4,
              type: "chat",
              authorId: "member-c",
              authorName: "Maya",
              content: "Tail message outside chain rail",
              grouped: false,
            },
          },
          listProps,
          controller,
        )}
      </>,
    )

    const cases = [
      { id: "s1", left: "27px", top: "48px", bottom: "0px" },
      { id: "s2", left: "27px", top: "0px", bottom: "0px" },
      { id: "s3", left: "27px", top: "-4px", bottom: "0px" },
    ] as const

    for (const c of cases) {
      const msgRoot = view.getByTestId(tid.message(c.id))
      const swipeRow = msgRoot.querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
      const rail = swipeRow.querySelector<HTMLElement>('[data-slot="message-chain-rail"]')
      expect(rail).not.toBeNull()
      expect(swipeRow.contains(rail)).toBe(true)
      expect(swipeRow).not.toHaveClass("bg-background")
      expect(rail).toHaveClass("pointer-events-none", "absolute", "-z-10", "w-0.5", "bg-chain-rail")
      expect(rail!.style.left).toBe(c.left)
      expect(rail!.style.top).toBe(c.top)
      expect(rail!.style.bottom).toBe(c.bottom)
    }

    expect(view.getByTestId(tid.message("tail")).querySelector('[data-slot="message-chain-rail"]')).toBeNull()

    // Mobile swipe-left on both avatar step-first (s1) and compact non-avatar step-middle (s2)
    // translates [data-page-swipe-reply-row] with the rail riding on the same GPU layer.
    for (const id of ["s1", "s2"] as const) {
      const msgRoot = view.getByTestId(tid.message(id))
      const swipeRow = msgRoot.querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
      const body = msgRoot.querySelector<HTMLElement>("[data-community-message-body]")!
      const rail = swipeRow.querySelector<HTMLElement>('[data-slot="message-chain-rail"]')!
      fireEvent.pointerDown(body, { pointerType: "touch", pointerId: 7, clientX: 200, clientY: 120 })
      fireEvent.pointerMove(body, { pointerType: "touch", pointerId: 7, clientX: 144, clientY: 120 })
      expect(swipeRow.style.transform).toBe("translate3d(-56px, 0, 0)")
      expect(swipeRow.contains(rail)).toBe(true)
      fireEvent.pointerCancel(body, { pointerType: "touch", pointerId: 7 })
      expect(swipeRow.style.transform).toBe("")
    }

    view.unmount()
  })
})

describe("useMessageListController viewer-centric message-chain integration", () => {
  it("runs always-on even with legacy localStorage opt-out, auto-expands ONLY targeted chain on jumpTo, enforces single-open accordion, and honors explicit foldMessageChains=false prop", () => {
    window.localStorage.setItem(`community:messageChainFold:${VIEWER_ID}`, "0")
    const messages = makeInterleavedMessages()
    const baseProps: ResolvedMessageListProps = {
      channelId: "ch-chain-test",
      channel: "design-review",
      messages,
      viewerUserId: VIEWER_ID,
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }

    const { result, rerender } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: baseProps,
    })

    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", false],
    ])

    act(() => {
      result.current.jumpTo("a3")
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])
    expect(result.current.items.some((i) => i.kind === "message" && i.m.id === "a3")).toBe(true)

    act(() => {
      result.current.toggleMessageChainGroup("b2", ["b2", "b3"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
    ])

    act(() => {
      result.current.jumpTo("a3")
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])

    act(() => {
      result.current.toggleMessageChainGroup("a2", ["a2", "a3", "a4"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", false],
    ])

    rerender({ ...baseProps, foldMessageChains: false })
    expect(result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(result.current.items.filter((i) => i.kind === "message")).toHaveLength(9)

    rerender(baseProps)
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(2)

    // Pagination prepend preserves currently expanded chain cleanly without resetting fold state.
    const olderPrepended: Msg[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `older-${idx}`,
      type: "chat",
      seq: idx + 1,
      authorId: VIEWER_ID,
      authorName: "Viewer",
      content: `older ${idx}`,
      createdAt: atSec(-300 + idx * 5),
    }))
    const { result: prepended, rerender: rerenderPrepended } = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: { ...baseProps, channelId: "ch-chain-prepend" } },
    )
    act(() => {
      prepended.current.toggleMessageChainGroup("a2", ["a2", "a3", "a4"])
    })
    rerenderPrepended({ ...baseProps, channelId: "ch-chain-prepend", messages: [...olderPrepended, ...messages] })
    expect(prepended.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])

    // Persistent initialPositionMessageId / scrollToMessageId auto-expands ONLY that chain,
    // and manual toggling dismisses the prop reveal cleanly.
    const { result: deepLink, rerender: rerenderDeepLink } = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: { ...baseProps, channelId: "ch-chain-deeplink", initialPositionMessageId: "b3" } },
    )
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
    ])
    act(() => {
      deepLink.current.toggleMessageChainGroup("b2", ["b2", "b3"])
    })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", false],
    ])
    act(() => {
      deepLink.current.toggleMessageChainGroup("a2", ["a2", "a3", "a4"])
    })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])
    rerenderDeepLink({ ...baseProps, channelId: "ch-chain-deeplink", initialPositionMessageId: "b3", scrollToMessageId: "b2" })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
    ])
  })

  it("fails closed when viewerUserId is missing and keeps plain non-replyTo streaks unfolded", () => {
    const { result: noViewer } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: {
        channelId: "ch-chain-no-viewer",
        channel: "design-review",
        messages: makeInterleavedMessages(),
        variant: "channel",
        initialScrollReady: true,
        hoverCapable: true,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
      },
    })
    expect(noViewer.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)

    const plainStreak: Msg[] = [
      { id: "p1", type: "chat", seq: 1, authorId: "member-a", authorName: "Alex", content: "Plain 1", createdAt: atSec(0) },
      { id: "p2", type: "chat", seq: 2, authorId: "member-b", authorName: "Sam", content: "Plain 2", createdAt: atSec(10) },
      { id: "p3", type: "chat", seq: 3, authorId: "member-c", authorName: "Maya", content: "Plain 3", createdAt: atSec(20) },
      { id: "p4", type: "chat", seq: 4, authorId: "member-a", authorName: "Alex", content: "Plain 4", createdAt: atSec(30) },
    ]
    const { result: plain } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: {
        channelId: "ch-chain-plain",
        channel: "design-review",
        messages: plainStreak,
        viewerUserId: VIEWER_ID,
        variant: "channel",
        initialScrollReady: true,
        hoverCapable: true,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
      },
    })
    expect(plain.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
  })

  it("memoizes MessageChainFoldRow across fresh participants/replyTo/memberIds references and rerenders on value changes", () => {
    const onToggleGroup = vi.fn()
    const onJumpTo = vi.fn()
    const makeProps = (overrides: Partial<React.ComponentProps<typeof MessageChainFoldRow>> = {}) => ({
      count: 3,
      expanded: false,
      groupId: "g-1",
      memberIds: ["m1", "m2", "m3"],
      participants: [
        { id: "u-a", name: "Alex", avatar: "A" },
        { id: "u-b", name: "Sam", avatar: "S" },
      ],
      replyTo: { id: "r-1", authorId: "u-me", authorName: "Maya", authorAvatar: "M", text: "Root prompt" },
      onToggleGroup,
      onJumpTo,
      ...overrides,
    })

    const view = render(<MessageChainFoldRow {...makeProps()} />)
    const buttonBefore = view.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"]`)!

    // Fresh array/object references with identical values -> memo bails out, DOM stays untouched
    view.rerender(<MessageChainFoldRow {...makeProps()} />)
    expect(view.container.querySelector(`[data-testid="${tid.messageChainFold}"]`)).toBe(buttonBefore)
    expect(buttonBefore.textContent).toContain("3 hidden messages")

    // Changing count, participant name, replyTo text, or memberIds forces a clean rerender
    view.rerender(<MessageChainFoldRow {...makeProps({ count: 4 })} />)
    expect(view.container.querySelector(`[data-testid="${tid.messageChainFold}"]`)?.textContent).toContain("4 hidden messages")

    view.rerender(<MessageChainFoldRow {...makeProps({ participants: [{ id: "u-a", name: "Alex", avatar: "A" }] })} />)
    expect(view.container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(2) // replyTo avatar + 1 participant

    view.rerender(<MessageChainFoldRow {...makeProps({ replyTo: { id: "r-1", authorId: "u-me", authorName: "Maya", authorAvatar: "M", text: "Updated root" } })} />)
    expect(view.container.textContent).toContain("Updated root")

    view.rerender(<MessageChainFoldRow {...makeProps({ memberIds: ["m1", "m2", "m9"], expanded: true })} />)
    fireEvent.click(view.container.querySelector(`[data-testid="${tid.messageChainFold}"]`)!)
    expect(onToggleGroup).toHaveBeenCalledWith("g-1", ["m1", "m2", "m9"])
    view.unmount()
  })

  it("surfaces folded images via MessageImageAttachment and MessageImageStack and hides shelf on expand", () => {
    const onToggleGroup = vi.fn()
    const onPreviewImage = vi.fn()
    const img1: MessageChainFoldAttachment = {
      messageId: "m1",
      index: 0,
      attachment: {
        kind: "image",
        id: "img-1",
        name: "solo.webp",
        url: "/solo.webp",
        thumbnailUrl: "/solo-thumb.webp",
        width: 1120,
        height: 660,
      },
    }
    const img2: MessageChainFoldAttachment = {
      messageId: "m2",
      index: 0,
      attachment: {
        kind: "image",
        id: "img-2",
        name: "second.webp",
        url: "/second.webp",
        width: 390,
        height: 788,
      },
    }

    // 1 solo image renders MessageImageAttachment and opens lightbox without expanding fold.
    const view = renderCommunity(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[img1]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    expect(view.container.querySelector('[data-slot="message-chain-fold-attachments"]')).not.toBeNull()
    expect(view.container.querySelector('[data-stack-state]')).toBeNull()
    const soloBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Open solo.webp"]')!
    fireEvent.click(soloBtn)
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({
      key: "m1:0",
      attachmentId: "img-1",
      originalUrl: "/solo.webp",
      thumbnailUrl: "/solo-thumb.webp",
      name: "solo.webp",
    }))
    expect(onToggleGroup).not.toHaveBeenCalled()

    // >= 2 images renders native MessageImageStack spanning all folded images chronologically.
    onPreviewImage.mockClear()
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[img1, img2]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    const stack = view.container.querySelector('[data-stack-state]')
    expect(stack).not.toBeNull()
    const stackCardBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-stack-card-slot="0"] button[aria-label="Open solo.webp"]',
    )!
    fireEvent.click(stackCardBtn)
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({
      key: "fold:m1:0",
      originalUrl: "/solo.webp",
      images: [
        expect.objectContaining({ key: "fold:m1:0", originalUrl: "/solo.webp" }),
        expect.objectContaining({ key: "fold:m1:1", originalUrl: "/second.webp" }),
      ],
    }))
    expect(onToggleGroup).not.toHaveBeenCalled()

    // Expanding hides the collapsed shelf completely so attachments return to original messages with 0 duplicates.
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={true}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[img1, img2]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    expect(view.container.querySelector('[data-slot="message-chain-fold-attachments"]')).toBeNull()

    // Re-collapsing restores the shelf.
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[img1, img2]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    expect(view.container.querySelector('[data-stack-state]')).not.toBeNull()
    view.unmount()
  })

  it("surfaces folded file AttachmentCards, caps at 3 with +N more files, and memoizes foldedAttachments", () => {
    const onToggleGroup = vi.fn()
    const onPreviewAttachment = vi.fn()
    const makeFileEntry = (n: number): MessageChainFoldAttachment => ({
      messageId: `m${n}`,
      index: 0,
      attachment: {
        kind: "file",
        id: `f-${n}`,
        name: `report-${n}.md`,
        url: `/files/report-${n}.md`,
        size: `${n * 10} KB`,
        contentType: "text/markdown",
      } satisfies FileAttachment,
    })

    const fourFiles = [makeFileEntry(1), makeFileEntry(2), makeFileEntry(3), makeFileEntry(4)]
    const view = renderCommunity(
      <MessageChainFoldRow
        count={4}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={fourFiles}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    const fileButtons = view.container.querySelectorAll('[data-slot="message-chain-fold-files"] > button')
    // 3 AttachmentCards + 1 "+1 more file" button.
    expect(fileButtons).toHaveLength(4)
    expect(view.container.querySelector('[data-testid="community-attachment-card-report-1.md"]')).not.toBeNull()
    expect(view.container.querySelector('[data-testid="community-attachment-card-report-4.md"]')).toBeNull()

    // Clicking AttachmentCard previews directly without expanding the fold.
    fireEvent.click(screen.getByTestId(tid.attachmentCard("report-1.md")))
    expect(onPreviewAttachment).toHaveBeenCalledWith(fourFiles[0]!.attachment)
    expect(onToggleGroup).not.toHaveBeenCalled()

    // Clicking "+1 more file" expands the fold and keeps its focus ring inset + 44px mobile hit target.
    const moreBtn = view.container.querySelector<HTMLButtonElement>('[data-slot="message-chain-fold-more-files"]')!
    expect(moreBtn.textContent).toBe("+1 more file")
    expect(moreBtn.className).toContain("focus-visible:ring-inset")
    expect(moreBtn.className).toContain("before:-top-1")
    expect(moreBtn.className).toContain("before:-bottom-3")
    const foldToggle = screen.getByTestId(tid.messageChainFold)
    expect(foldToggle.className).toContain("before:-top-2.5")
    expect(foldToggle.className).toContain("before:-bottom-1.5")
    fireEvent.click(moreBtn)
    expect(onToggleGroup).toHaveBeenCalledWith("m1", ["m1", "m2", "m3", "m4"])

    // Plural "+2 more files" and memo comparator rerender check.
    const fiveFiles = [...fourFiles, makeFileEntry(5)]
    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={fiveFiles}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(view.container.querySelector('[data-slot="message-chain-fold-more-files"]')?.textContent)
      .toBe("+2 more files")

    // Fresh identical foldedAttachments array bails out via memo (both same-ref and equal-value).
    const firstCardBefore = screen.getByTestId(tid.attachmentCard("report-1.md"))
    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={fiveFiles.map((e) => ({ ...e }))}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(screen.getByTestId(tid.attachmentCard("report-1.md"))).toBe(firstCardBefore)

    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={fiveFiles.map((e) => ({ ...e, attachment: { ...e.attachment } }))}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(screen.getByTestId(tid.attachmentCard("report-1.md"))).toBe(firstCardBefore)

    // Hydrating metadata (size, id, contentType, sizeBytes) with identical url/name must rerender.
    const hydratedSize = fiveFiles.map((e, i) => (
      i === 0 ? { ...e, attachment: { ...e.attachment, size: "99 KB" } } : e
    ))
    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={hydratedSize}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(screen.getByTestId(tid.attachmentCard("report-1.md")).textContent).toContain("99 KB")

    const hydratedMeta = hydratedSize.map((e, i) => (
      i === 0
        ? { ...e, attachment: { ...e.attachment, id: "f-1-hydrated", contentType: "text/plain", sizeBytes: 1024 } }
        : e
    ))
    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={hydratedMeta}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(screen.getByTestId(tid.attachmentCard("report-1.md"))).not.toBe(firstCardBefore)

    const renamed = hydratedMeta.map((e, i) => (
      i === 0 ? { ...e, attachment: { ...e.attachment, name: "renamed.md" } } : e
    ))
    view.rerender(
      <MessageChainFoldRow
        count={5}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={renamed}
        groupId="m1"
        memberIds={["m1", "m2", "m3", "m4", "m5"]}
        onToggleGroup={onToggleGroup}
        onPreviewAttachment={onPreviewAttachment}
      />,
    )
    expect(screen.getByTestId(tid.attachmentCard("renamed.md"))).toBeTruthy()
    view.unmount()
  })

  it("re-renders solo image on width/height hydration, respects selectMode, and works without onPreviewImage", () => {
    const onToggleGroup = vi.fn()
    const baseImg: MessageChainFoldAttachment = {
      messageId: "m1",
      index: 0,
      attachment: { kind: "image", id: "i-1", name: "shot.webp", url: "/shot.webp" },
    }
    const view = renderCommunity(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[baseImg]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
      />,
    )
    // Without onPreviewImage, no interactive open button is attached.
    expect(view.container.querySelector('button[aria-label="Open shot.webp"]')).toBeNull()
    const imgEl = view.container.querySelector<HTMLImageElement>('img[alt="shot.webp"]')!
    expect(imgEl.getAttribute("width")).toBeNull()

    // Hydrating width & height forces memo rerender with updated dimensions.
    const hydratedImg: MessageChainFoldAttachment = {
      ...baseImg,
      attachment: { ...baseImg.attachment, width: 1200, height: 675 },
    }
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[hydratedImg]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
      />,
    )
    expect(view.container.querySelector<HTMLImageElement>('img[alt="shot.webp"]')?.getAttribute("width")).toBe("1200")

    // Enabling selectMode suppresses solo image preview trigger and disables swipe-ignore on stacks.
    const onPreviewImage = vi.fn()
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        selectMode={true}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[hydratedImg]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    expect(view.container.querySelector('button[aria-label="Open shot.webp"]')).toBeNull()

    const secondImg: MessageChainFoldAttachment = {
      messageId: "m2",
      index: 0,
      attachment: { kind: "image", id: "i-2", name: "shot-2.webp", url: "/shot-2.webp", width: 800, height: 600 },
    }
    view.rerender(
      <MessageChainFoldRow
        count={2}
        expanded={false}
        selectMode={true}
        participants={[{ id: "u-a", name: "Alex" }]}
        foldedAttachments={[hydratedImg, secondImg]}
        groupId="m1"
        memberIds={["m1", "m2"]}
        onToggleGroup={onToggleGroup}
        onPreviewImage={onPreviewImage}
      />,
    )
    const stack = view.container.querySelector('[data-stack-state]')!
    expect(stack.hasAttribute("data-base-ui-swipe-ignore")).toBe(false)
    view.unmount()
  })

  it("forwards foldedAttachments and preview callbacks through renderMessageListRow", () => {
    const onPreviewFoldedImage = vi.fn()
    const onPreviewAttachment = vi.fn()
    const controller = {
      toggleMessageChainGroup: vi.fn(),
      jumpTo: vi.fn(),
    } as unknown as MessageListController
    const props = {
      channel: "design-review",
      messages: [],
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      onOpenThread: vi.fn(),
      onPreviewFoldedImage,
      onPreviewAttachment,
    } as unknown as ResolvedMessageListProps

    const fileAtt: FileAttachment = {
      kind: "file",
      id: "f-row",
      name: "summary.md",
      url: "/summary.md",
      size: "6 KB",
      contentType: "text/markdown",
    }
    const view = renderCommunity(renderMessageListRow(
      {
        kind: "message_chain_fold",
        key: "message-chain-fold:r1",
        groupId: "r1",
        count: 2,
        expanded: false,
        memberIds: ["r1", "r2"],
        hiddenMessageIds: ["r1", "r2"],
        participants: [{ id: "u-a", name: "Alex" }],
        foldedAttachments: [
          {
            messageId: "r1",
            index: 0,
            attachment: { kind: "image", name: "row.webp", url: "/row.webp", width: 800, height: 600 },
          },
          { messageId: "r2", index: 0, attachment: fileAtt },
        ],
        paddingTop: 8,
        paddingBottom: 8,
      },
      props,
      controller,
    ))

    fireEvent.click(view.container.querySelector<HTMLButtonElement>('button[aria-label="Open row.webp"]')!)
    expect(onPreviewFoldedImage).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByTestId(tid.attachmentCard("summary.md")))
    expect(onPreviewAttachment).toHaveBeenCalledWith(fileAtt)
    view.unmount()
  })
})

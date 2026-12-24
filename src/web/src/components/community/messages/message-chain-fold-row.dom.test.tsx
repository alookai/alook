import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import {
  setMessageChainFoldEnabled,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"
import type { Msg } from "@/lib/community/models/message"
import { MessageChainFoldRow } from "./message-chain-fold-row"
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
  syncMessageChainFoldFromStorage(null, null)
})

afterEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
})

describe("MessageChainFoldRow", () => {
  it("renders connector, avatars, reply quote, and shows muted Turn off only when expanded with onOpenFoldSettings", () => {
    const onToggleGroup = vi.fn()
    const onJumpTo = vi.fn()
    const onOpenFoldSettings = vi.fn()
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
        onOpenFoldSettings={onOpenFoldSettings}
      />,
    )

    const connectors = container.querySelectorAll('[data-slot="message-chain-fold-connector"]')
    expect(connectors).toHaveLength(1)
    expect((connectors[0] as HTMLElement).style.left).toBe("19px")
    expect((connectors[0] as HTMLElement).style.borderTopLeftRadius).toBe("18px 20px")
    expect(container.querySelectorAll('[data-slot="message-chain-participant-avatar"]')).toHaveLength(2)
    // Collapsed state must never render Turn off.
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()

    const toggle = screen.getByTestId(tid.messageChainFold)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle.textContent).toBe("3 hidden messages")
    fireEvent.click(toggle)
    expect(onToggleGroup).toHaveBeenCalledWith("a2", ["a2", "a3", "a4"])

    const quote = container.querySelector('[data-slot="message-chain-reply-quote"]') as HTMLButtonElement
    expect(quote.tagName).toBe("BUTTON")
    fireEvent.click(quote)
    expect(onJumpTo).toHaveBeenCalledWith("a1")

    // Expanded with onOpenFoldSettings renders muted Turn off and invokes handler on click.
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
        onOpenFoldSettings={onOpenFoldSettings}
      />,
    )
    expect(screen.getByTestId(tid.messageChainFold)).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId(tid.messageChainFold).textContent).toBe("Hide 3 messages")
    expect(container.querySelector('[data-slot="message-chain-reply-quote"]')?.tagName).toBe("DIV")

    const turnOff = container.querySelector('[data-slot="message-chain-fold-turn-off"]') as HTMLButtonElement
    expect(turnOff).not.toBeNull()
    expect(turnOff.textContent).toBe("Turn off")
    expect(turnOff).toHaveAttribute("aria-label", "Turn off in Appearance settings")
    fireEvent.click(turnOff)
    expect(onOpenFoldSettings).toHaveBeenCalledTimes(1)

    // Expanded without onOpenFoldSettings omits Turn off cleanly.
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

  it("renders message_chain_fold with Turn off and expanded message-chain-rail slots via renderMessageListRow", () => {
    const controller = {
      toggleMessageChainGroup: vi.fn(),
      openFoldSettings: vi.fn(),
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
    fireEvent.click(container.querySelector('[data-slot="message-chain-fold-turn-off"]')!)
    expect(controller.openFoldSettings).toHaveBeenCalledTimes(1)
  })
})

describe("useMessageListController viewer-centric message-chain integration", () => {
  it("auto-expands ONLY the targeted hidden chain on jumpTo, enforces single-open accordion, honors Hide intermediate replies, and forwards onOpenFoldSettings", () => {
    const messages = makeInterleavedMessages()
    const onOpenFoldSettings = vi.fn()
    const baseProps: ResolvedMessageListProps = {
      channelId: "ch-chain-test",
      channel: "design-review",
      messages,
      viewerUserId: VIEWER_ID,
      onOpenFoldSettings,
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }

    const { result } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: baseProps,
    })

    expect(result.current.openFoldSettings).toBe(onOpenFoldSettings)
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

    act(() => {
      setMessageChainFoldEnabled(false, VIEWER_ID)
    })
    expect(result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(result.current.items.filter((i) => i.kind === "message")).toHaveLength(9)

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: `community:messageChainFold:${VIEWER_ID}`, newValue: null }))
    })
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
    const onOpenFoldSettings = vi.fn()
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
      onOpenFoldSettings,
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
})

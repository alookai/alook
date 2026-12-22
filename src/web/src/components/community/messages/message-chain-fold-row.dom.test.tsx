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

const projectionMocks = vi.hoisted(() => ({
  identitiesOverride: null as ReadonlyMap<string, { id: string; name: string; kind: "human" | "bot"; ownerUserId?: string | null; ownedByViewer?: boolean }> | null,
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return {
    ...actual,
    useCanonicalIdentitiesByUserId: (userIds?: readonly string[], enabled = true) =>
      projectionMocks.identitiesOverride ?? actual.useCanonicalIdentitiesByUserId(userIds, enabled),
  }
})

const BOTS = new Set(["bot-alli", "bot-claudette", "bot-maya"])

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeInterleavedMessages(): Msg[] {
  return [
    { id: "a1", type: "chat", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Fix export overflow", createdAt: atSec(0) },
    { id: "b1", type: "chat", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Refresh release screenshots", createdAt: atSec(5) },
    { id: "a2", type: "chat", seq: 3, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) },
    { id: "a3", type: "chat", seq: 4, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "a2", authorId: "bot-alli", authorName: "Alli", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) },
    { id: "a4", type: "chat", seq: 5, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "a3", authorId: "bot-claudette", authorName: "Claudette", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) },
    { id: "a5", type: "chat", seq: 6, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "a4", authorId: "bot-claudette", authorName: "Claudette", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) },
    { id: "b2", type: "chat", seq: 7, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b1", authorId: "human-tracy", authorName: "Tracy", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) },
    { id: "b3", type: "chat", seq: 8, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b2", authorId: "bot-maya", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) },
    { id: "b4", type: "chat", seq: 9, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b3", authorId: "bot-maya", authorName: "Maya", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) },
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
  it("renders a single unbroken connector with 18px 20px radius for replyTo chains, overlapping avatars, and zero duration text", () => {
    const onToggleGroup = vi.fn()
    const onJumpTo = vi.fn()
    const { container, rerender } = render(
      <MessageChainFoldRow
        count={3}
        expanded={false}
        participants={[
          { id: "bot-alli", name: "Alli" },
          { id: "bot-claudette", name: "Claudette" },
        ]}
        replyTo={{ id: "a1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" }}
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

    const toggle = screen.getByTestId(tid.messageChainFold)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle.textContent).toBe("3 hidden messages")
    fireEvent.click(toggle)
    expect(onToggleGroup).toHaveBeenCalledWith("a2", ["a2", "a3", "a4"])

    const quote = container.querySelector('[data-slot="message-chain-reply-quote"]') as HTMLButtonElement
    expect(quote.tagName).toBe("BUTTON")
    fireEvent.click(quote)
    expect(onJumpTo).toHaveBeenCalledWith("a1")

    rerender(
      <MessageChainFoldRow
        count={3}
        expanded={true}
        participants={[{ id: "bot-alli", name: "Alli" }]}
        replyTo={{ id: "a1", authorName: "Gus", text: "Original message was deleted", deleted: true }}
        groupId="a2"
        memberIds={["a2", "a3", "a4"]}
        onToggleGroup={onToggleGroup}
        onJumpTo={onJumpTo}
      />,
    )
    expect(screen.getByTestId(tid.messageChainFold)).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId(tid.messageChainFold).textContent).toBe("Hide 3 messages")
    expect(container.querySelector('[data-slot="message-chain-reply-quote"]')?.tagName).toBe("DIV")
  })

  it("renders a 14px connector without replyTo and handles singular labels and avatarSize=0", () => {
    const onToggleGroup = vi.fn()
    const { container, rerender } = render(
      <MessageChainFoldRow
        count={1}
        expanded={false}
        participants={[{ id: "bot-maya", name: "Maya" }]}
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

  it("renders message_chain_fold and expanded message-chain-rail slots via renderMessageListRow", () => {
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
            participants: [{ id: "bot-alli", name: "Alli" }],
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
            m: { id: "a2", type: "chat", authorId: "bot-alli", authorName: "Alli", content: "step 1", grouped: false },
          },
          listProps,
          controller,
        )}
        {renderMessageListRow(
          {
            kind: "message",
            key: "msg:id:a3",
            chainRole: "step-last",
            m: { id: "a3", type: "chat", authorId: "bot-alli", authorName: "Alli", content: "step 2", grouped: true },
          },
          listProps,
          controller,
        )}
      </>,
    )

    expect(container.querySelectorAll('[data-slot="message-chain-rail"]')).toHaveLength(2)
    fireEvent.click(screen.getByTestId(tid.messageChainFold))
    expect(controller.toggleMessageChainGroup).toHaveBeenCalledWith("a2", ["a2", "a3"])
  })
})

describe("useMessageListController message-chain integration", () => {
  it("auto-expands ONLY the targeted hidden chain on jumpTo and collapses cleanly via memberIds, and honors Collapse bot updates toggle", () => {
    const messages = makeInterleavedMessages()
    const baseProps: ResolvedMessageListProps = {
      channelId: "ch-chain-test",
      channel: "design-review",
      messages,
      viewerUserId: "human-gus",
      botAuthorIds: BOTS,
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    }

    const { result } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: baseProps,
    })

    // Both Topic A and Topic B start collapsed
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", false],
    ])

    // Jumping to a hidden intermediate message in Topic A ("a3") auto-expands ONLY Topic A
    act(() => {
      result.current.jumpTo("a3")
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])
    expect(result.current.items.some((i) => i.kind === "message" && i.m.id === "a3")).toBe(true)

    // Strict single-open accordion: opening Topic B automatically collapses Topic A
    act(() => {
      result.current.toggleMessageChainGroup("b2", ["b2", "b3"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
    ])

    // Jumping back to Topic A ("a3") automatically collapses Topic B and opens ONLY Topic A
    act(() => {
      result.current.jumpTo("a3")
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])

    // Re-collapsing via toggleMessageChainGroup with full memberIds clears the remembered expansion cleanly
    act(() => {
      result.current.toggleMessageChainGroup("a2", ["a2", "a3", "a4"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", false],
    ])

    // Disabling the local Appearance toggle unfolds every chain immediately with zero fold rows
    act(() => {
      setMessageChainFoldEnabled(false, "human-gus")
    })
    expect(result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(result.current.items.filter((i) => i.kind === "message")).toHaveLength(9)

    // Cross-tab storage event re-enables folding immediately
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "community:messageChainFold:human-gus", newValue: null }))
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(2)

    // Pagination prepend preserves currently expanded chain cleanly without resetting fold state.
    const olderPrepended: Msg[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `older-${idx}`,
      type: "chat",
      seq: idx + 1,
      authorId: "human-gus",
      authorName: "Gus",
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
    // and manual toggling dismisses the prop reveal so collapsing or switching to a sibling sticks on the first click.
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
    // A new incoming scrollToMessageId re-reveals its target chain cleanly.
    rerenderDeepLink({ ...baseProps, channelId: "ch-chain-deeplink", initialPositionMessageId: "b3", scrollToMessageId: "b3" })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])
    rerenderDeepLink({ ...baseProps, channelId: "ch-chain-deeplink", initialPositionMessageId: "b3", scrollToMessageId: "b2" })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
    ])
    // Directly clicking sibling chain while scrollToMessageId is still set switches cleanly with zero bounce-back.
    act(() => {
      deepLink.current.toggleMessageChainGroup("a2", ["a2", "a3", "a4"])
    })
    expect(deepLink.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])
  })

  it("derives viewer-owned botAuthorIds fail-closed when channel metadata is unloaded and botAuthorIds prop is omitted", () => {
    projectionMocks.identitiesOverride = new Map([
      ["human-gus", { id: "human-gus", name: "Gus", kind: "human" }],
      ["human-tracy", { id: "human-tracy", name: "Tracy", kind: "human" }],
      ["bot-alli", { id: "bot-alli", name: "Alli", kind: "bot", ownerUserId: "human-gus", ownedByViewer: true }],
      ["bot-claudette", { id: "bot-claudette", name: "Claudette", kind: "bot", ownerUserId: "human-gus", ownedByViewer: true }],
      // Non-owned bot-maya MUST NOT fold when channel metadata is unloaded (fail-closed P0-1).
      ["bot-maya", { id: "bot-maya", name: "Maya", kind: "bot", ownerUserId: "human-tracy", ownedByViewer: false }],
    ])
    try {
      const { result } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
        initialProps: {
          channelId: "ch-chain-canonical-bots",
          channel: "design-review",
          messages: makeInterleavedMessages(),
          viewerUserId: "human-gus",
          variant: "channel",
          initialScrollReady: true,
          hoverCapable: true,
          historyStartKnown: true,
          onOpenThread: vi.fn(),
        },
      })
      // Only Topic A (owned bots) folds; Topic B (non-owned bot-maya) stays unfolded fail-closed.
      expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.count])).toEqual([
        ["a2", 3],
      ])
    } finally {
      projectionMocks.identitiesOverride = null
    }
  })

  it("folds 1-by-1 interleaved replyTo topics with embeds/reactions and enforces single-open accordion on manual toggle and jumpTo", () => {
    const interleaved: Msg[] = [
      { id: "ia-root", type: "chat", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Topic A", createdAt: atSec(0) },
      { id: "ib-root", type: "chat", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Topic B", createdAt: atSec(5) },
      {
        id: "ia-1", type: "chat", seq: 3, authorId: "bot-alli", authorName: "Alli",
        replyTo: { id: "ia-root", authorId: "human-gus", authorName: "Gus", text: "Topic A" },
        embeds: [{ title: "PR #2513", url: "https://github.com/alookai/alook/pull/2513" }],
        content: "Opened PR", createdAt: atSec(10),
      },
      {
        id: "ib-1", type: "chat", seq: 4, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ib-root", authorId: "human-tracy", authorName: "Tracy", text: "Topic B" },
        reactions: [{ emoji: "👀", count: 1, me: false, userIds: ["human-tracy"] }],
        content: "Auditing screenshots", createdAt: atSec(15),
      },
      {
        id: "ia-2", type: "chat", seq: 5, authorId: "bot-claudette", authorName: "Claudette",
        replyTo: { id: "ia-1", authorId: "bot-alli", authorName: "Alli", text: "Opened PR" },
        content: "Reviewed diff", createdAt: atSec(20),
      },
      {
        id: "ib-2", type: "chat", seq: 6, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ib-1", authorId: "bot-maya", authorName: "Maya", text: "Auditing screenshots" },
        content: "Retook 390px dark", createdAt: atSec(25),
      },
      {
        id: "ia-3", type: "chat", seq: 7, authorId: "bot-alli", authorName: "Alli",
        replyTo: { id: "ia-2", authorId: "bot-claudette", authorName: "Claudette", text: "Reviewed diff" },
        content: "PR merged", createdAt: atSec(30),
      },
      {
        id: "ib-3", type: "chat", seq: 8, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ib-2", authorId: "bot-maya", authorName: "Maya", text: "Retook 390px dark" },
        content: "Release notes done", createdAt: atSec(35),
      },
    ]

    const { result } = renderHook((props: ResolvedMessageListProps) => useMessageListController(props), {
      initialProps: {
        channelId: "ch-chain-interleaved",
        channel: "design-review",
        messages: interleaved,
        viewerUserId: "human-gus",
        botAuthorIds: BOTS,
        variant: "channel",
        initialScrollReady: true,
        hoverCapable: true,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
      },
    })

    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.count, f.expanded])).toEqual([
      ["ia-1", 2, false],
      ["ib-1", 2, false],
    ])

    // Expand group 1, then expanding group 2 collapses group 1 (strict max-1 open).
    act(() => {
      result.current.toggleMessageChainGroup("ia-1", ["ia-1", "ia-2"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["ia-1", true],
      ["ib-1", false],
    ])
    act(() => {
      result.current.toggleMessageChainGroup("ib-1", ["ib-1", "ib-2"])
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["ia-1", false],
      ["ib-1", true],
    ])

    // Jumping to pulled step "ia-2" collapses group 2 and expands ONLY group 1 cleanly.
    act(() => {
      result.current.jumpTo("ia-2")
    })
    expect(result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["ia-1", true],
      ["ib-1", false],
    ])
    expect(result.current.items.some((i) => i.kind === "message" && i.m.id === "ia-2")).toBe(true)
  })
})

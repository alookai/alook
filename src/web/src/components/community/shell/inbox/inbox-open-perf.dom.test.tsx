import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement, useRef, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook } from "@/test/react-dom-harness"
import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { messageProfilesFixture, messageResourceFixture } from "@/test/community-resource-fixtures"
import { ingestReadStateSnapshot } from "@/lib/community-db/sync"
import {
  beginInboxOpenTelemetry,
  cancelInboxOpenTelemetry,
  isInboxOpenTelemetryPending,
} from "@/lib/community/inbox/inbox-open-telemetry-state"
import {
  clearAllInboxTodoDrafts,
  readDecisionCardDraft,
  readInboxInlineReplyDraft,
  useDecisionCardDraftState,
  writeDecisionCardDraft,
  writeInboxInlineReplyDraft,
} from "@/lib/community/inbox/inbox-todo-drafts"
import { useInboxChannelMessages } from "@/hooks/community/use-inbox-channel-messages"
import { useUserBarMorph } from "@/hooks/community/use-user-bar-morph"
import { useDeferredMount } from "@/hooks/use-deferred-mount"
import { tid } from "@/lib/community/testids"
import type { InboxTodo, Marked, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import { InboxPopover } from "./community-inbox-popover"
import { InboxInlineReply } from "./inbox-inline-reply"
import { collectInboxTabChannelIds, collectInboxTabProfileIds } from "./inbox-unread-deck-entries"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
  resetAnalyticsFoundationForTests()
  cancelInboxOpenTelemetry()
  clearAllInboxTodoDrafts()
})

afterEach(() => {
  cancelInboxOpenTelemetry()
  clearAllInboxTodoDrafts()
  resetAnalyticsFoundationForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeUnreadDm(index: number): UnreadDm {
  return {
    channelId: `dm-${index}`,
    otherUserId: `u-${index}`,
    otherUserName: `Peer ${index}`,
    otherUserDiscriminator: `100${index}`,
    otherUserAvatar: "P",
    otherUserAvatarVersion: 0,
    unreadCount: 2,
    lastUnreadSeq: 10,
    lastMessageAt: "2026-12-28T10:00:00.000Z",
  }
}

function makeMarked(index: number): Marked {
  return {
    id: `mk-${index}`,
    channelId: `mk-ch-${index}`,
    channel: `marked-${index}`,
    serverId: "srv-1",
    server: "Alook",
    m: {
      id: `mk-msg-${index}`,
      authorId: `mk-u-${index}`,
      authorName: `Author ${index}`,
      authorAvatar: "A",
      content: `Marked content ${index}`,
      seq: index + 1,
      createdAt: "2026-12-28T10:00:00.000Z",
      type: "chat",
    },
  }
}

function makeTodo(messageId: string): InboxTodo {
  return {
    id: `todo-${messageId}`,
    messageId,
    channelId: "ch-todo",
    channel: "design-review",
    serverId: "srv-1",
    server: "Alook",
    parentChannelId: null,
    createdAt: "2026-12-28T10:00:00.000Z",
    m: {
      id: messageId,
      seq: 7,
      authorId: "u-bot",
      authorName: "Evan",
      authorAvatar: "E",
      content: "Pick rollout mode",
      createdAt: "2026-12-28T10:00:00.000Z",
      type: "chat",
      decisionCard: {
        kind: "decision_card",
        version: 1,
        summary: "Rollout mode",
        assignees: [{ userId: "u_me", handle: "@Gus#1813" }],
        respondedUserIds: [],
        questions: [{
          id: "q1",
          header: "Mode",
          question: "Which rollout mode?",
          multiSelect: false,
          allowOther: true,
          options: [
            { id: "opt-a", label: "Canary" },
            { id: "opt-b", label: "Full" },
          ],
        }],
      },
    },
  }
}

describe("Inbox open perf & rear card lazy-mount contracts", () => {
  it("mounts message bodies ONLY for active slot 0 across Unreads and Marked decks (0 hidden rear content)", () => {
    const renderedUnreadChannels: string[] = []
    const unreadDms = [makeUnreadDm(1), makeUnreadDm(2), makeUnreadDm(3)]
    const marked = [makeMarked(1), makeMarked(2), makeMarked(3)]

    const view = render(
      <InboxPopover
        unreads={[]}
        unreadDms={unreadDms}
        mentions={[]}
        marked={marked}
        hasProjectedUnreads
        hasProjectedMentions={false}
        activeTab="unreads"
        renderUnreadMessages={(input) => {
          renderedUnreadChannels.push(input.channelId)
          return <div data-testid={`mounted-body-${input.channelId}`}>Body {input.channelId}</div>
        }}
      />,
    )

    // Only front active card (dm-1) mounts its message body; rear cards (dm-2, dm-3) stay preview-only
    expect(renderedUnreadChannels).toEqual(["dm-1"])
    expect(view.queryByTestId("mounted-body-dm-1")).not.toBeNull()
    expect(view.queryByTestId("mounted-body-dm-2")).toBeNull()
    expect(view.queryByTestId("mounted-body-dm-3")).toBeNull()
    expect(view.container.querySelectorAll('[data-slot="inbox-deck-card"][data-preview-only="true"]').length).toBe(2)
    expect(view.container.querySelectorAll('[data-preview-frosted="true"]').length).toBe(2)

    // Marked tab also mounts ONLY active front card body (mk-1); rear cards stay preview-only
    view.rerender(
      <InboxPopover
        unreads={[]}
        unreadDms={unreadDms}
        mentions={[]}
        marked={marked}
        hasProjectedUnreads
        hasProjectedMentions={false}
        activeTab="marked"
      />,
    )
    expect(view.container.querySelectorAll('[data-slot="inbox-card-messages"]').length).toBe(1)
    expect(view.container.querySelectorAll('[data-slot="inbox-deck-card"][data-preview-only="true"]').length).toBe(2)
    view.unmount()
  })

  it("cancels pending inbox.open telemetry when switching away from unreads tab", () => {
    beginInboxOpenTelemetry("desktop", false)
    const view = render(
      <InboxPopover
        unreads={[]}
        unreadDms={[]}
        mentions={[]}
        marked={[]}
        loading
        hasProjectedUnreads={false}
        hasProjectedMentions={false}
      />,
    )
    expect(isInboxOpenTelemetryPending()).toBe(true)
    fireEvent.click(view.getByRole("tab", { name: "Pinned" }))
    expect(isInboxOpenTelemetryPending()).toBe(false)
    view.unmount()
  })

  it("preserves Todo DecisionCard selections and InboxInlineReply drafts across slot 0 -> -1 -> 0 peek", async () => {
    const todo = makeTodo("todo-msg-1")
    const onSubmitTodo = vi.fn().mockResolvedValue({ replyToId: todo.messageId })
    const onReplyTodo = vi.fn().mockResolvedValue({ replyToId: todo.messageId })

    const view = render(
      <InboxPopover
        unreads={[]}
        unreadDms={[makeUnreadDm(1)]}
        todos={[todo]}
        mentions={[]}
        marked={[]}
        viewerUserId="u_me"
        hasProjectedUnreads
        hasProjectedMentions={false}
        onSubmitTodo={onSubmitTodo}
        onReplyTodo={onReplyTodo}
      />,
    )

    // Select "Other" on DecisionCard + type text + type in InboxInlineReply
    fireEvent.click(view.getByTestId(tid.decisionCardOtherToggle("q1")))
    fireEvent.change(view.getByTestId(tid.decisionCardOtherInput("q1")), { target: { value: "Staged 10%" } })
    fireEvent.change(view.getByTestId(tid.inboxTodoReplyInput(todo.messageId)), {
      target: { value: "Let us ship tonight" },
    })

    // Peek next card (slot 0 -> -1 unmounts Todo card body & inline reply)
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    expect(view.queryByTestId(tid.decisionCardOtherInput("q1"))).toBeNull()
    expect(view.queryByTestId(tid.inboxTodoReplyInput(todo.messageId))).toBeNull()

    // Return to Todo card (slot -1 -> 0): both DecisionCard draft and inline reply draft are restored
    fireEvent.click(view.getByTestId(tid.inboxDeckPrev))
    expect(view.getByTestId(tid.decisionCardOtherInput("q1"))).toHaveValue("Staged 10%")
    expect(view.getByTestId(tid.inboxTodoReplyInput(todo.messageId))).toHaveValue("Let us ship tonight")

    // Submitting DecisionCard clears its persisted draft; submitting inline reply clears its draft
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
      await Promise.resolve()
    })
    expect(onSubmitTodo).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    fireEvent.click(view.getByTestId(tid.inboxDeckPrev))
    expect(view.queryByTestId(tid.decisionCardOtherInput("q1"))).toBeNull()

    // Account switch / logout clears all remaining persisted Todo drafts
    notifyAccountStorageReset()
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    fireEvent.click(view.getByTestId(tid.inboxDeckPrev))
    expect(view.getByTestId(tid.inboxTodoReplyInput(todo.messageId))).toHaveValue("")
    view.unmount()
  })

  it("preserves both Q1 answer and auto-advanced Q2 tab in multi-question Todo cards across deck peeks", () => {
    const baseTodo = makeTodo("todo-multi")
    const multiTodo: InboxTodo = {
      ...baseTodo,
      m: {
        ...baseTodo.m,
        decisionCard: {
          kind: "decision_card",
          version: 1,
          summary: "Release checklist",
          assignees: [{ userId: "u_me", handle: "@Gus#1813" }],
          respondedUserIds: [],
          questions: [
            {
              id: "q1",
              header: "Stage",
              question: "Which stage?",
              multiSelect: false,
              allowOther: false,
              options: [
                { id: "opt-a", label: "Canary" },
                { id: "opt-b", label: "Full" },
              ],
            },
            {
              id: "q2",
              header: "Window",
              question: "Which window?",
              multiSelect: false,
              allowOther: false,
              options: [
                { id: "opt-c", label: "Tonight" },
                { id: "opt-d", label: "Tomorrow" },
              ],
            },
          ],
        },
      },
    }

    const view = render(
      <InboxPopover
        unreads={[]}
        unreadDms={[makeUnreadDm(1)]}
        todos={[multiTodo]}
        mentions={[]}
        marked={[]}
        viewerUserId="u_me"
        hasProjectedUnreads
        hasProjectedMentions={false}
        onSubmitTodo={vi.fn(async () => ({ replyToId: multiTodo.messageId }))}
      />,
    )

    // Clicking Q1 single-select option persists Q1 AND auto-advances to Q2 in the same tick
    fireEvent.click(view.getByTestId(tid.decisionCardOption("q1", "opt-a")))
    expect(view.getByTestId(tid.decisionCardOption("q2", "opt-c"))).toBeInTheDocument()

    // Peek next card (slot 0 -> -1 unmounts Todo card) then return (slot -1 -> 0)
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    expect(view.queryByTestId(tid.decisionCardOption("q2", "opt-c"))).toBeNull()
    fireEvent.click(view.getByTestId(tid.inboxDeckPrev))

    // Both Q2 active tab and Q1 selected option are preserved atomically
    expect(view.getByTestId(tid.decisionCardOption("q2", "opt-c"))).toBeInTheDocument()
    expect(readDecisionCardDraft(`todo:${multiTodo.messageId}`)).toEqual({
      answers: {
        q1: { selectedOptionIds: ["opt-a"], otherSelected: false, otherText: "" },
        q2: { selectedOptionIds: [], otherSelected: false, otherText: "" },
      },
      activeQuestionId: "q2",
    })

    // Selecting Q2 completes all answers (proving Q1 remained selected in component state too)
    fireEvent.click(view.getByTestId(tid.decisionCardOption("q2", "opt-c")))
    expect(view.getByTestId(tid.decisionCardSubmit)).not.toBeDisabled()
    view.unmount()
  })

  it("restores InboxInlineReply draft on failed send after unmount unless account reset occurred", async () => {
    let rejectFirst!: (error: Error) => void
    const firstSend = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        }),
    )

    const viewA = render(
      createElement(InboxInlineReply, {
        draftKey: "todo:m-fail",
        placeholder: "Reply",
        inputLabel: "Reply",
        inputTestId: "reply-input",
        sendTestId: "reply-send",
        onSend: firstSend,
      }),
    )
    fireEvent.change(viewA.getByTestId("reply-input"), { target: { value: "retry me" } })
    fireEvent.click(viewA.getByTestId("reply-send"))
    expect(readInboxInlineReplyDraft("todo:m-fail")).toBe("")

    // Card unmounts (e.g., user peeked away) before onSend rejects -> draft is restored to store
    viewA.unmount()
    await act(async () => {
      rejectFirst(new Error("network down"))
      await Promise.resolve()
    })
    expect(readInboxInlineReplyDraft("todo:m-fail")).toBe("retry me")

    // Account reset while send is in-flight prevents resurrecting stale account's draft
    let rejectSecond!: (error: Error) => void
    const secondSend = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSecond = reject
        }),
    )
    const viewB = render(
      createElement(InboxInlineReply, {
        draftKey: "todo:m-logout",
        placeholder: "Reply",
        inputLabel: "Reply",
        inputTestId: "reply-input",
        sendTestId: "reply-send",
        onSend: secondSend,
      }),
    )
    fireEvent.change(viewB.getByTestId("reply-input"), { target: { value: "secret draft" } })
    fireEvent.click(viewB.getByTestId("reply-send"))
    viewB.unmount()
    notifyAccountStorageReset()
    await act(async () => {
      rejectSecond(new Error("network down"))
      await Promise.resolve()
    })
    expect(readInboxInlineReplyDraft("todo:m-logout")).toBe("")

    // Changing draftKey on a mounted InboxInlineReply swaps drafts cleanly
    writeInboxInlineReplyDraft("todo:k-2", "second key draft")
    const viewC = render(
      createElement(InboxInlineReply, {
        draftKey: "todo:k-1",
        placeholder: "Reply",
        inputLabel: "Reply",
        inputTestId: "reply-input",
        sendTestId: "reply-send",
        onSend: vi.fn(async () => {}),
      }),
    )
    viewC.rerender(
      createElement(InboxInlineReply, {
        draftKey: "todo:k-2",
        placeholder: "Reply",
        inputLabel: "Reply",
        inputTestId: "reply-input",
        sendTestId: "reply-send",
        onSend: vi.fn(async () => {}),
      }),
    )
    expect(viewC.getByTestId("reply-input")).toHaveValue("second key draft")
    viewC.unmount()
  })

  it("evicts oldest Inbox todo drafts past MAX_DRAFT_ENTRIES=64 while refreshing rewritten keys", () => {
    for (let i = 0; i < 64; i += 1) {
      writeInboxInlineReplyDraft(`reply:${i}`, `draft-${i}`)
      writeDecisionCardDraft(`card:${i}`, {
        answers: { q1: { selectedOptionIds: [`opt-${i}`], otherSelected: false, otherText: "" } },
        activeQuestionId: "q1",
      })
    }

    // Re-writing key 0 refreshes its LRU recency, so key 1 becomes the oldest entry
    writeInboxInlineReplyDraft("reply:0", "draft-0-refreshed")
    writeDecisionCardDraft("card:0", {
      answers: { q1: { selectedOptionIds: ["opt-0-refreshed"], otherSelected: false, otherText: "" } },
      activeQuestionId: "q1",
    })

    // Inserting the 65th entry evicts key 1 while retaining refreshed key 0 and new key 64
    writeInboxInlineReplyDraft("reply:64", "draft-64")
    writeDecisionCardDraft("card:64", {
      answers: { q1: { selectedOptionIds: ["opt-64"], otherSelected: false, otherText: "" } },
      activeQuestionId: "q1",
    })

    expect(readInboxInlineReplyDraft("reply:1")).toBe("")
    expect(readInboxInlineReplyDraft("reply:0")).toBe("draft-0-refreshed")
    expect(readInboxInlineReplyDraft("reply:64")).toBe("draft-64")

    expect(readDecisionCardDraft("card:1")).toBeUndefined()
    expect(readDecisionCardDraft("card:0")?.answers.q1?.selectedOptionIds).toEqual(["opt-0-refreshed"])
    expect(readDecisionCardDraft("card:64")?.answers.q1?.selectedOptionIds).toEqual(["opt-64"])

    // Switching draftKey on useDecisionCardDraftState swaps to the new key's persisted draft
    const hook = renderHook(
      ({ keyName }: { keyName: string }) =>
        useDecisionCardDraftState(keyName, () => ({
          answers: readDecisionCardDraft(keyName)?.answers ?? {},
          activeQuestionId: readDecisionCardDraft(keyName)?.activeQuestionId ?? "q1",
        })),
      { initialProps: { keyName: "card:0" } },
    )
    expect(hook.result.current.draft.q1?.selectedOptionIds).toEqual(["opt-0-refreshed"])
    hook.rerender({ keyName: "card:64" })
    expect(hook.result.current.draft.q1?.selectedOptionIds).toEqual(["opt-64"])
    hook.unmount()
  })

  it("scopes Inbox directory channel and profile IDs strictly to the active tab", () => {
    const unreads: UnreadServer[] = [{
      serverId: "srv-1",
      serverName: "Alook",
      channels: [{
        channelId: "ch-unread",
        channelName: "general",
        lastMessageAt: "2026-12-28T10:00:00.000Z",
        mentionCount: 0,
        children: [],
      }],
    }]
    const unreadDms = [makeUnreadDm(1)]
    const marked = [makeMarked(1)]

    expect(collectInboxTabChannelIds("unreads", { unreads, unreadDms, mentions: [], todos: [], marked }))
      .toEqual(["ch-unread", "dm-1"])
    expect(collectInboxTabProfileIds("unreads", { friendRequests: [], unreadDms, mentions: [], todos: [], marked }))
      .toEqual(["u-1"])

    expect(collectInboxTabChannelIds("marked", { unreads, unreadDms, mentions: [], todos: [], marked }))
      .toEqual(["mk-ch-1"])
    expect(collectInboxTabProfileIds("marked", { friendRequests: [], unreadDms, mentions: [], todos: [], marked }))
      .toEqual(["mk-u-1"])

    expect(collectInboxTabChannelIds("pinned", { unreads, unreadDms, mentions: [], todos: [], marked }))
      .toEqual([])
    expect(collectInboxTabProfileIds("pinned", { friendRequests: [], unreadDms, mentions: [], todos: [], marked }))
      .toEqual([])
  })

  it("attributes Inbox channel message loads to surface='inbox_newest' in WAE analytics", async () => {
    const payloads: Array<{ events: Array<Record<string, unknown>> }> = []
    Object.defineProperty(navigator, "sendBeacon", { value: vi.fn(() => false), configurable: true })
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        payloads.push(JSON.parse(init.body) as { events: Array<Record<string, unknown>> })
      }
      return new Response(null, { status: 204 })
    }))

    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 1, readStates: [] })

    const msg = messageResourceFixture({ id: "m-1", channelId: "ch-inbox", seq: 3, content: "hi" })
    apiFetchMock.mockResolvedValueOnce({
      messages: [msg],
      profiles: messageProfilesFixture([msg]),
      hasMore: false,
    })

    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )

    const hook = renderHook(() => useInboxChannelMessages("ch-inbox", 3), { wrapper: Wrapper })
    try {
      await vi.waitFor(() => {
        expect(hook.result.current.messages).toHaveLength(1)
      })
      flushAnalyticsEvents()
      const loadEvents = payloads
        .flatMap((batch) => batch.events)
        .filter((event) => event.name === "conversation.load")
      expect(loadEvents).toHaveLength(1)
      expect(loadEvents[0]).toMatchObject({
        kind: "operation",
        name: "conversation.load",
        surface: "inbox_newest",
        outcome: "ok",
      })
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("defers useDeferredMount by delayMs while allowing instant activateNow on user intent", () => {
    vi.useFakeTimers()
    const rafs: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafs.push(cb)
      return rafs.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})

    const delayed = renderHook(() => useDeferredMount(true, 280))
    expect(delayed.result.current.mounted).toBe(false)
    act(() => { rafs.shift()?.(16) })
    act(() => { rafs.shift()?.(32) })
    expect(delayed.result.current.mounted).toBe(false)
    act(() => { vi.advanceTimersByTime(200) })
    expect(delayed.result.current.mounted).toBe(false)
    act(() => { vi.advanceTimersByTime(80) })
    expect(delayed.result.current.mounted).toBe(true)
    delayed.unmount()

    const immediate = renderHook(() => useDeferredMount(true, 280))
    expect(immediate.result.current.mounted).toBe(false)
    act(() => { immediate.result.current.activateNow(true) })
    expect(immediate.result.current.mounted).toBe(true)
    expect(immediate.result.current.focusRequested).toBe(true)
    immediate.unmount()
  })

  it("runs useUserBarMorph with 0 extra re-renders and keeps prevRect on same-commit mode remount", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      media: "",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    const finishListeners: Array<() => void> = []
    const animateSpy = vi.fn((_keyframes: Keyframe[]) => ({
      cancel: vi.fn(),
      addEventListener: vi.fn((event: string, cb: () => void) => {
        if (event === "finish") finishListeners.push(cb)
      }),
      removeEventListener: vi.fn(),
    }))
    const resizeCallbacks: Array<() => void> = []
    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb)
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver)

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1
    const cancelRafSpy = vi.fn((id: number) => {
      const idx = rafQueue.findIndex((item) => item.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    })
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", cancelRafSpy)

    let renders = 0
    function MorphHarness({
      open,
      modeKey = "inbox",
      cardKey = "card-a",
      rect = { width: 400, height: 400 },
      mountPortal = open,
      positionerOpacity = "1",
    }: {
      open: boolean
      modeKey?: string
      cardKey?: string
      rect?: { width: number; height: number }
      mountPortal?: boolean
      positionerOpacity?: string
    }) {
      renders += 1
      const cardRef = useRef<HTMLDivElement | null>(null)
      const anchorRef = useRef<HTMLDivElement | null>(null)
      const bindCardRef = useUserBarMorph({ cardRef, anchorRef, open, modeKey })
      return (
        <div>
          <div ref={anchorRef} />
          <div data-slot="popover-positioner" style={{ opacity: positionerOpacity }}>
            {mountPortal && (
              <div
                key={cardKey}
                data-testid="morph-card"
                ref={(node) => {
                  if (node) {
                    Object.defineProperty(node, "animate", { value: animateSpy, configurable: true })
                    node.getBoundingClientRect = () => ({
                      left: 16,
                      top: 100,
                      right: 16 + rect.width,
                      bottom: 100 + rect.height,
                      width: rect.width,
                      height: rect.height,
                      x: 16,
                      y: 100,
                      toJSON: () => ({}),
                    })
                  }
                  bindCardRef(node)
                }}
              />
            )}
          </div>
        </div>
      )
    }

    // 1. Open with deferred portal mount (node mounts after open=true) + zero extra re-renders
    const view = render(<MorphHarness open={false} mountPortal={false} />)
    expect(renders).toBe(1)

    view.rerender(<MorphHarness open={true} mountPortal={false} />)
    expect(renders).toBe(2)
    expect(animateSpy).not.toHaveBeenCalled()

    view.rerender(<MorphHarness open={true} mountPortal={true} />)
    expect(renders).toBe(3)
    expect(animateSpy).toHaveBeenCalled()

    // ResizeObserver updates prevRect cleanly once morph finishes
    resizeCallbacks.at(-1)?.()
    finishListeners.at(-1)?.()
    resizeCallbacks.at(-1)?.()

    // 2. Same-commit modeKey change + card remount preserves prevRect and runs mode-switch morph
    animateSpy.mockClear()
    view.rerender(
      <MorphHarness
        open={true}
        modeKey="profile"
        cardKey="card-b"
        rect={{ width: 320, height: 240 }}
        mountPortal={true}
      />,
    )
    expect(animateSpy).toHaveBeenCalledTimes(1)
    const firstSwitchKeyframe = animateSpy.mock.calls[0]?.[0]?.[0] as { transform?: string } | undefined
    expect(firstSwitchKeyframe?.transform).toContain("scale(1.2500, 1.6667)")

    // 3. Hidden positioner checks inline opacity via microtask, falls back to rAF, and cancels cleanly on early close
    view.rerender(<MorphHarness open={false} mountPortal={false} positionerOpacity="0" />)
    view.rerender(<MorphHarness open={true} mountPortal={true} positionerOpacity="0" />)
    await Promise.resolve()
    await Promise.resolve()
    expect(rafQueue.length).toBeGreaterThan(0)
    const pendingId = rafQueue[0]!.id
    view.rerender(<MorphHarness open={false} mountPortal={false} positionerOpacity="0" />)
    expect(cancelRafSpy).toHaveBeenCalledWith(pendingId)
    expect(pendingId).toBeGreaterThan(0)
    view.unmount()
  })

  it("activates deferredComposerShell on keyboard focusCapture inside Composer", async () => {
    const { Composer } = await import("../../messages/composer/composer")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <Composer
          mode="chat"
          sendContract="accepted"
          channel="general"
          context="channel"
          members={[]}
          deferEditorMount
          deferEditorDelayMs={280}
          onAcceptSend={() => true}
        />
      </QueryClientProvider>,
    )
    const shellInput = view.getByTestId("community-composer-input")
    expect(shellInput.getAttribute("contenteditable")).toBeNull()
    fireEvent.focus(shellInput)
    await vi.waitFor(() => {
      expect(view.container.querySelector('[contenteditable="true"]')).not.toBeNull()
    })
    view.unmount()
    client.clear()
  })

  it("inlines <=10 KiB PNG grain via --deck-tail-grain on .deckTailCard with zero external image fetches", () => {
    const css = readFileSync(resolve(import.meta.dirname, "community-inbox-popover.module.css"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
    expect(css).not.toMatch(/feTurbulence/i)
    expect(css).not.toMatch(/inbox-grain-/i)

    const lightBlock = css.match(/\.deckTailCard\s*\{[^}]*background-image:[^}]*\}/)?.[0] ?? ""
    const grainMatch = lightBlock.match(/--deck-tail-grain:\s*url\("(data:image\/png;base64,([A-Za-z0-9+/=]+))"\)/)
    expect(grainMatch).not.toBeNull()
    expect(lightBlock).toContain("var(--deck-tail-grain)")
    expect(lightBlock).toContain("linear-gradient(")
    expect(lightBlock).not.toContain("radial-gradient(")
    expect(lightBlock).not.toMatch(/url\(\s*["']?\//)
    expect(lightBlock).toContain("background-size: 84px 84px, 100% 100%")

    const darkBlock =
      css.match(
        /:global\(\.dark\)\s+\.deckTailCard,\s*:global\(\[data-theme-mode="dark"\]\)\s+\.deckTailCard\s*\{[^}]*\}/,
      )?.[0] ?? ""
    expect(darkBlock).toContain("var(--deck-tail-grain)")
    expect(darkBlock).toContain("linear-gradient(")
    expect(darkBlock).not.toContain("radial-gradient(")
    expect(darkBlock).not.toMatch(/url\(\s*["']?\//)
    expect(darkBlock).toContain("background-size: 84px 84px, 100% 100%")

    const maxInlineBytes = 10 * 1024
    const dataUri = grainMatch![1]!
    const b64 = grainMatch![2]!
    const decoded = Buffer.from(b64, "base64")
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(decoded.toString("base64")).toBe(b64)
    expect(decoded.subarray(0, 8).equals(pngSig)).toBe(true)
    expect(decoded.subarray(12, 16).toString("ascii")).toBe("IHDR")
    expect(decoded.readUInt32BE(16)).toBeGreaterThan(0)
    expect(decoded.readUInt32BE(20)).toBeGreaterThan(0)
    expect(decoded.byteLength).toBeLessThanOrEqual(maxInlineBytes)
    expect(Buffer.byteLength(dataUri, "utf8")).toBeLessThanOrEqual(maxInlineBytes)

    for (const file of ["inbox-grain-light.png", "inbox-grain-dark.png"]) {
      expect(existsSync(resolve(import.meta.dirname, "../../../../../public", file))).toBe(false)
    }
  })
})

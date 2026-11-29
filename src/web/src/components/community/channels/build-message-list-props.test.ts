import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import type { RenderMsg } from "@/lib/community/models/message"
import { buildMessageListProps } from "./build-message-list-props"

const sampleMessage: RenderMsg = {
  id: "msg-1",
  type: "chat",
  authorId: "user-1",
  authorName: "Alice",
  content: "hello",
  createdAt: "2026-11-29T00:00:00.000Z",
}

function makeFeed() {
  return {
    messages: [sampleMessage],
    isLoading: false,
    initialLoadError: null,
    targetLoadError: null,
    retryingInitialLoad: false,
    retryInitialLoad: vi.fn(),
    newDividerBefore: "msg-1",
    newBoundary: { afterSeq: 0, target: { id: "msg-1", seq: 1 } },
    latestSeq: 1,
    retiredNewTargetId: null,
    loadNewTarget: vi.fn(),
    readNewBoundary: vi.fn(),
    setScrollRootEl: vi.fn(),
    initialDisplayReady: true,
    preserveInitialPresentation: true,
    onUserTakeover: vi.fn(),
    hasMoreOlder: true,
    historyStartKnown: false,
    initialPositionMessageId: "msg-1",
    positionEntry: {},
    positionScope: undefined,
    positionDataState: "ready" as const,
    targetPositionDataState: "ready" as const,
    messageWindow: {},
    messageNeighborhood: { page: {}, older: true, newer: false },
    onReadingMessage: vi.fn(),
    isFetching: false,
    isFetchingOlder: false,
    fetchOlder: vi.fn(),
    fillHistory: vi.fn(),
    hasMoreNewer: false,
    isFetchingNewer: false,
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    presentVersion: 2,
    presentRequest: null,
    olderLoadError: null,
    newerLoadError: null,
    presentPending: false,
    presentError: null,
    unreadCount: 3,
  }
}

describe("buildMessageListProps", () => {
  it("maps shared feed, boundary, window, and pagination props while preserving callback references", () => {
    const feed = makeFeed()
    const result = buildMessageListProps(feed)

    expect(result.messages).toBe(feed.messages)
    expect(result.loading).toBe(false)
    expect(result.onRetryInitialLoad).toBe(feed.retryInitialLoad)
    expect(result.onLoadNewTarget).toBe(feed.loadNewTarget)
    expect(result.onReadNewBoundary).toBe(feed.readNewBoundary)
    expect(result.onScrollRoot).toBe(feed.setScrollRootEl)
    expect(result.initialScrollReady).toBe(true)
    expect(result.preserveInitialPresentation).toBe(true)
    expect(result.onUserTakeover).toBe(feed.onUserTakeover)
    expect(result.hasMore).toBe(true)
    expect(result.onLoadOlder).toBe(feed.fetchOlder)
    expect(result.onFillHistory).toBe(feed.fillHistory)
    expect(result.onLoadNewer).toBe(feed.fetchNewer)
    expect(result.onJumpToPresent).toBe(feed.jumpToPresent)
    expect(result.onReadingMessage).toBe(feed.onReadingMessage)
    expect(result.unreadCount).toBe(3)
    expect(result.presentVersion).toBe(2)
  })

  it("composes cleanly with DM and thread surface overrides", () => {
    const feed = makeFeed()
    const dmScrollRoot = vi.fn()
    const hero = createElement("div", null, "Hero")
    const gatedMessages: RenderMsg[] = []

    const dmProps = {
      ...buildMessageListProps(feed),
      variant: "dm" as const,
      channel: "Bob",
      messages: gatedMessages,
      loading: true,
      retryingInitialLoad: true,
      onScrollRoot: dmScrollRoot,
      onOpenThread: vi.fn(),
      active: false,
      positioningActive: true,
      unreadCount: 0,
      hero,
    }

    expect(dmProps.variant).toBe("dm")
    expect(dmProps.messages).toBe(gatedMessages)
    expect(dmProps.loading).toBe(true)
    expect(dmProps.retryingInitialLoad).toBe(true)
    expect(dmProps.onScrollRoot).toBe(dmScrollRoot)
    expect(dmProps.active).toBe(false)
    expect(dmProps.positioningActive).toBe(true)
    expect(dmProps.unreadCount).toBe(0)
    expect(dmProps.hero).toBe(hero)

    const threadProps = {
      ...buildMessageListProps(feed),
      channel: "Bug report",
      kind: "thread" as const,
      onOpenThread: vi.fn(),
      hero,
    }

    expect(threadProps.kind).toBe("thread")
    expect(threadProps.hero).toBe(hero)
    expect(threadProps.messages).toBe(feed.messages)
  })
})

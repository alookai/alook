import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient, type InfiniteData } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { appendBotAuditEvent, useBotAuditLog, useBotPrivateEvents, UNOBSERVED_AUDIT_HEAD_LIMIT, type AuditEvent, type AuditLogPage } from "./use-bot-audit-log"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { readBotDirectoryWindow } from "@/lib/community/bots/bot-directory-window"
import { retireBotCaches } from "@/lib/community/bots/bot-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

const mockApiFetch = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...a: unknown[]) => mockApiFetch(...a),
}))

function renderAuditLog(botId: string | null, queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })) {
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
  return { ...renderHook(() => useBotAuditLog(botId), { wrapper: Wrapper }), queryClient }
}

beforeEach(() => {
  mockApiFetch.mockReset()
})

describe("useBotAuditLog", () => {
  it("dedups a WS-live event whose id also appears in the initial GET page", async () => {
    mockApiFetch.mockResolvedValueOnce({
      events: [
        {
          id: "e1",
          kind: "tool_call",
          payload: { name: "Read" },
          sessionId: null,
          launchId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    })

    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e1"])
    })

    act(() => {
      appendBotAuditEvent(queryClient, "b1", {
        id: "e1",
        kind: "tool_call",
        payload: { name: "Read" },
        sessionId: null,
        launchId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
      })
    })
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e1"])
    })
  })

  it("prepends a FRESH WS-live event (id not in cache) into the first page", async () => {
    mockApiFetch.mockResolvedValueOnce({
      events: [
        {
          id: "e_old",
          kind: "tool_call",
          payload: { name: "Read" },
          sessionId: null,
          launchId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    })

    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e_old"])
    })

    act(() => {
      appendBotAuditEvent(queryClient, "b1", {
        id: "e_new",
        kind: "cli_invocation",
        payload: { subcommand: "send" },
        sessionId: null,
        launchId: null,
        createdAt: "2025-01-01T00:00:05.000Z",
      })
    })
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e_new", "e_old"])
    })
  })

  it("does NOT include events for a different botId (filter isolates)", async () => {
    mockApiFetch.mockResolvedValueOnce({
      events: [
        {
          id: "e1",
          kind: "tool_call",
          payload: { name: "Read" },
          sessionId: null,
          launchId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    })

    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e1"])
    })

    act(() => {
      appendBotAuditEvent(queryClient, "b2", {
        id: "e_other_bot",
        kind: "tool_call",
        payload: { name: "Write" },
        sessionId: null,
        launchId: null,
        createdAt: "2025-01-01T00:00:05.000Z",
      })
    })
    await waitFor(() => {
      expect(result.current.events.map((event) => event.id)).toEqual(["e1"])
    })
  })

  it("is disabled when botId is null — no fetch happens", () => {
    renderAuditLog(null)
    expect(mockApiFetch).not.toHaveBeenCalled()
  })
})

const auditEvent = (id: string, minute: number): AuditEvent => ({
  id, kind: "tool_call", payload: { id }, sessionId: null, launchId: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
})
const cursor = { beforeCreatedAt: auditEvent("head", 1).createdAt, beforeId: "head" }

function heldPage() {
  let resolve!: (page: AuditLogPage) => void
  const promise = new Promise<AuditLogPage>((done) => { resolve = done })
  return { promise, resolve }
}

describe("canonical audit pagination and retention", () => {
  it("keeps the complete 50/50/live/503/retry/last-one cursor chain", async () => {
    const seed = Array.from({ length: 101 }, (_, index) => auditEvent(`seed-${String(index).padStart(3, "0")}`, index))
    const head = seed.slice(51).reverse()
    const older = seed.slice(1, 51).reverse()
    const live = auditEvent("live", 101)
    const firstCursor = { beforeCreatedAt: seed[51]!.createdAt, beforeId: seed[51]!.id }
    const finalCursor = { beforeCreatedAt: seed[1]!.createdAt, beforeId: seed[1]!.id }
    const firstHeld = heldPage()
    const retryHeld = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: head, nextCursor: firstCursor })
      .mockReturnValueOnce(firstHeld.promise)
      .mockRejectedValueOnce(new ApiError("older page unavailable", 503))
      .mockRejectedValueOnce(new ApiError("older page unavailable", 503))
      .mockReturnValueOnce(retryHeld.promise)
    const { result, queryClient, unmount } = renderAuditLog("b1")
    try {
      await waitFor(() => expect(result.current.events).toEqual(head))
      let fetching!: ReturnType<typeof result.current.fetchNextPage>
      act(() => { fetching = result.current.fetchNextPage({ cancelRefetch: false }) })
      await waitFor(() => expect(result.current.isFetchingNextPage).toBe(true))
      expect(mockApiFetch).toHaveBeenCalledTimes(2)
      await act(async () => {
        firstHeld.resolve({ events: older, nextCursor: finalCursor })
        await fetching
      })
      await waitFor(() => expect(result.current.loadedPageCount).toBe(2))
      act(() => { appendBotAuditEvent(queryClient, "b1", live) })
      await waitFor(() => expect(result.current.events).toEqual([live, ...head, ...older]))
      await act(async () => { await result.current.fetchNextPage({ cancelRefetch: false }) })
      await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true))
      expect(mockApiFetch).toHaveBeenCalledTimes(4)
      expect(result.current.isFetching).toBe(false)
      expect(result.current.loadedPageCount).toBe(2)
      expect(result.current.hasNextPage).toBe(true)
      expect(result.current.events).toEqual([live, ...head, ...older])
      expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, firstCursor])
      act(() => { fetching = result.current.fetchNextPage({ cancelRefetch: false }) })
      await waitFor(() => expect(result.current.isFetchingNextPage).toBe(true))
      expect(mockApiFetch).toHaveBeenCalledTimes(5)
      expect(result.current.events).toEqual([live, ...head, ...older])
      await act(async () => {
        retryHeld.resolve({ events: [seed[0]!], nextCursor: null })
        await fetching
      })
      await waitFor(() => expect(result.current.loadedPageCount).toBe(3))
      expect(result.current.isFetchNextPageError).toBe(false)
      expect(result.current.isFetching).toBe(false)
      expect(result.current.hasNextPage).toBe(false)
      expect(result.current.events).toEqual([live, ...head, ...older, seed[0]])
      expect(new Set(result.current.events.map(row => row.id)).size).toBe(102)
      expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, firstCursor, finalCursor])
      for (const [index, call] of mockApiFetch.mock.calls.entries()) {
        const url = new URL(call[0], "https://alook.invalid")
        expect(url.pathname).toBe("/api/community/bots/b1/audit-log")
        expect(Object.fromEntries(url.searchParams)).toEqual({ limit: "50", ...(index === 0 ? {} : index === 1 ? firstCursor : finalCursor) })
        expect(call[1].signal).toBeInstanceOf(AbortSignal)
      }
      await act(async () => { await result.current.fetchNextPage({ cancelRefetch: false }) })
      expect(mockApiFetch).toHaveBeenCalledTimes(5)
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it("keeps a WS head while fetchNextPage waits for an older HTTP page", async () => {
    const held = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
      .mockReturnValueOnce(held.promise)
    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual(["head"]))
    let fetching!: Promise<unknown>
    act(() => { fetching = result.current.fetchNextPage() })
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2))
    act(() => { appendBotAuditEvent(queryClient, "b1", auditEvent("live", 2)) })
    await act(async () => {
      held.resolve({ events: [auditEvent("head", 1), auditEvent("old", 0)], nextCursor: null })
      await fetching
    })
    await waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual(["live", "head", "old"]))
    expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, cursor])
    expect(result.current.hasNextPage).toBe(false)
  })

  it("keeps a WS head after refetch's head settles while its later page waits", async () => {
    const held = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
      .mockResolvedValueOnce({ events: [auditEvent("old", 0)], nextCursor: null })
      .mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
      .mockReturnValueOnce(held.promise)
    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => expect(result.current.events).toHaveLength(1))
    await act(async () => { await result.current.fetchNextPage() })
    let refetching!: Promise<void>
    act(() => { refetching = queryClient.refetchQueries({ queryKey: communityKeys.botAuditLog("b1"), exact: true }) })
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(4))
    act(() => { appendBotAuditEvent(queryClient, "b1", auditEvent("live", 2)) })
    await act(async () => {
      held.resolve({ events: [auditEvent("old", 0)], nextCursor: null })
      await refetching
    })
    await waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual(["live", "head", "old"]))
    expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, cursor])
    expect(result.current.hasNextPage).toBe(false)
  })

  it("bounds each unobserved head and liveIds without discarding loaded history or cursors", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
    const history = { events: [auditEvent("history", -1)], nextCursor: null }
    queryClient.setQueryData(communityKeys.botAuditLog("b1"), { pages: [{ events: [auditEvent("head", 0)], nextCursor: cursor }, history], pageParams: [null, cursor] }, { updatedAt: 123 })
    for (let n = 1; n <= 350; n++) appendBotAuditEvent(queryClient, "b1", auditEvent(`live-${n}`, n))
    appendBotAuditEvent(queryClient, "b2", auditEvent("other-bot", 500))
    const data = queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))!
    expect(data.pages[0].events).toHaveLength(UNOBSERVED_AUDIT_HEAD_LIMIT)
    expect(data.pages[0].liveIds).toHaveLength(UNOBSERVED_AUDIT_HEAD_LIMIT)
    expect(data.pages[0].events[0].id).toBe("live-350")
    expect(data.pages[0].events.at(-1)?.id).toBe("live-151")
    expect(data.pages[0].nextCursor).toEqual(cursor)
    expect(data.pages[1]).toEqual(history)
    expect(data.pageParams).toEqual([null, cursor])
    expect(queryClient.getQueryState(communityKeys.botAuditLog("b1"))).toMatchObject({ dataUpdatedAt: 123, isInvalidated: true })
    expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b2"))?.pages[0].events.map((e) => e.id)).toEqual(["other-bot"])
    queryClient.clear()
  })

  it("fetches authoritative HTTP history on opening a WS-only seed", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    appendBotAuditEvent(queryClient, "b1", auditEvent("live", 2))
    expect(queryClient.getQueryState(communityKeys.botAuditLog("b1"))?.dataUpdatedAt).toBe(0)
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
    const { result } = renderAuditLog("b1", queryClient)
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledOnce())
    await waitFor(() => expect(result.current.events.map((e) => e.id)).toEqual(["live", "head"]))
    expect(result.current.hasNextPage).toBe(true)
  })

  it("publishes a validated reopened head while the native older-page refetch is still held", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
    const key = communityKeys.botAuditLog("b1"), oldTime = Date.now() - 60_000
    const head = Array.from({ length: 50 }, (_, index) => auditEvent(`head-${199 - index}`, 199 - index))
    const older = Array.from({ length: 50 }, (_, index) => auditEvent(`head-${149 - index}`, 149 - index))
    const oldCursor = { beforeCreatedAt: head.at(-1)!.createdAt, beforeId: head.at(-1)!.id }
    const nextCursor = { beforeCreatedAt: older.at(-1)!.createdAt, beforeId: older.at(-1)!.id }
    client.setQueryData(key, { pages: [{ events: head, nextCursor: oldCursor, authoritative: true, observed: false },
      { events: older, nextCursor, authoritative: true, observed: false }], pageParams: [null, oldCursor] }, { updatedAt: oldTime })
    const tail = auditEvent("reopened-tail", 200), refreshedHead = [tail, ...head.slice(0, 49)]
    const freshCursor = { beforeCreatedAt: refreshedHead.at(-1)!.createdAt, beforeId: refreshedHead.at(-1)!.id }
    const held = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: refreshedHead, nextCursor: freshCursor }).mockReturnValueOnce(held.promise)
    const view = renderAuditLog("b1", client)
    try {
      await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2))
      expect(new URL(mockApiFetch.mock.calls[1]![0], "https://fixture.invalid").searchParams.get("beforeId")).toBe(freshCursor.beforeId)
      await waitFor(() => expect(view.result.current.events.some(row => row.id === tail.id)).toBe(true))
      expect(view.result.current.isFetching).toBe(true)
      const pending = client.getQueryData<InfiniteData<AuditLogPage>>(key)!
      expect(pending.pages[1].events).toEqual(older)
      expect(pending.pageParams).toEqual([null, oldCursor])
      expect(pending.pages[0].nextCursor).toEqual(oldCursor)
      expect(pending.pages[0].liveIds).toContain(tail.id)
      expect(client.getQueryState(key)?.dataUpdatedAt).toBe(oldTime)
      expect(client.getQueryData<{ pages: Array<{ observed?: boolean }> }>(key)?.pages[0].observed).toBe(false)
      expect(readBotDirectoryWindow(key, pending)).toBeDefined()
    } finally {
      await act(async () => { held.resolve({ events: [head.at(-1)!, ...older.slice(0, 49)], nextCursor: null }) })
      await waitFor(() => expect(view.result.current.isFetching).toBe(false))
      expect(client.getQueryData<InfiniteData<AuditLogPage>>(key)?.pageParams).toEqual([null, freshCursor])
      expect(client.getQueryData<InfiniteData<AuditLogPage>>(key)?.pages[0].liveIds).not.toContain(tail.id)
      view.unmount(); client.clear()
    }
  })

  it("projects a background fetch and reuses it before requesting the full older cursor", async () => {
    const held = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
      .mockReturnValueOnce(held.promise)
    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => expect(result.current.events.map(e => e.id)).toEqual(["head"]))
    let refetching!: Promise<void>
    act(() => { refetching = queryClient.refetchQueries({ queryKey: communityKeys.botAuditLog("b1"), exact: true }) })
    await waitFor(() => expect(result.current.isFetching).toBe(true))
    expect(result.current.isFetchingNextPage).toBe(false)
    const signal = mockApiFetch.mock.calls[1]![1].signal as AbortSignal
    expect(signal).toBeDefined()
    let overlapping!: ReturnType<typeof result.current.fetchNextPage>
    act(() => { overlapping = result.current.fetchNextPage({ cancelRefetch: false }) })
    expect(mockApiFetch).toHaveBeenCalledTimes(2)
    expect(signal.aborted).toBe(false)
    await act(async () => {
      held.resolve({ events: [auditEvent("head", 1)], nextCursor: cursor })
      await Promise.all([refetching, overlapping])
    })
    await waitFor(() => expect(result.current.isFetching).toBe(false))
    expect(result.current.loadedPageCount).toBe(1)
    const tied = { ...auditEvent("a-before-head", 1), createdAt: cursor.beforeCreatedAt }
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1), tied, auditEvent("old", 0)], nextCursor: null })
    await act(async () => { await result.current.fetchNextPage({ cancelRefetch: false }) })
    await waitFor(() => expect(result.current.events.map(e => e.id)).toEqual(["head", "a-before-head", "old"]))
    expect(mockApiFetch).toHaveBeenCalledTimes(3)
    const url = new URL(mockApiFetch.mock.calls[2]![0], "https://alook.invalid")
    expect(url.pathname).toBe("/api/community/bots/b1/audit-log")
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: "50", beforeCreatedAt: cursor.beforeCreatedAt, beforeId: cursor.beforeId })
    expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, cursor])
    expect(result.current.hasNextPage).toBe(false)
    expect(signal.aborted).toBe(false)
  })

  it("keeps native older-page error state and loaded data until an explicit retry succeeds", async () => {
    const held = heldPage()
    mockApiFetch.mockResolvedValueOnce({ events: [auditEvent("head", 1)], nextCursor: cursor })
      .mockRejectedValueOnce(new ApiError("older page not found", 404))
      .mockReturnValueOnce(held.promise)
    const { result, queryClient } = renderAuditLog("b1")
    await waitFor(() => expect(result.current.events).toHaveLength(1))
    await act(async () => { await result.current.fetchNextPage({ cancelRefetch: false }) })
    await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true))
    expect(result.current.isFetching).toBe(false)
    expect(result.current.events.map(e => e.id)).toEqual(["head"])
    expect(result.current.loadedPageCount).toBe(1)
    expect(mockApiFetch).toHaveBeenCalledTimes(2)
    let retrying!: ReturnType<typeof result.current.fetchNextPage>
    act(() => { retrying = result.current.fetchNextPage({ cancelRefetch: false }) })
    await waitFor(() => expect(result.current.isFetchingNextPage).toBe(true))
    expect(result.current.isFetching).toBe(true)
    expect(result.current.events.map(e => e.id)).toEqual(["head"])
    await act(async () => {
      held.resolve({ events: [auditEvent("old", 0)], nextCursor: null })
      await retrying
    })
    await waitFor(() => expect(result.current.isFetchNextPageError).toBe(false))
    expect(result.current.isFetching).toBe(false)
    expect(result.current.events.map(e => e.id)).toEqual(["head", "old"])
    expect(result.current.loadedPageCount).toBe(2)
    expect(mockApiFetch).toHaveBeenCalledTimes(3)
    expect(queryClient.getQueryData<InfiniteData<AuditLogPage>>(communityKeys.botAuditLog("b1"))?.pageParams).toEqual([null, cursor])
    expect(result.current.hasNextPage).toBe(false)
  })
})

it("orders equal timestamps by descending binary ID through HTTP and live publication", async () => {
  const row = (id: string): AuditEvent => ({ id, kind: "tool_call", payload: { name: "Read" }, sessionId: null, launchId: null, createdAt: "2026-01-01T00:00:00.000Z" })
  mockApiFetch.mockResolvedValueOnce({ events: ["a", "Z", "9", "z", "A"].map(row), nextCursor: null })
  const { result, queryClient } = renderAuditLog("tie-bot")
  await waitFor(() => expect(result.current.events.map(event => event.id)).toEqual(["z", "a", "Z", "A", "9"]))
  act(() => appendBotAuditEvent(queryClient, "tie-bot", row("b")))
  await waitFor(() => expect(result.current.events.map(event => event.id)).toEqual(["z", "b", "a", "Z", "A", "9"]))
})

it("loads wake_trigger private events separately from chat messages and appends live WS triggers", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  mockApiFetch.mockResolvedValueOnce({
    events: [
      {
        id: "wt-1",
        kind: "wake_trigger",
        sessionId: null,
        launchId: "run_1",
        createdAt: "2026-11-30T06:00:00.000Z",
        payload: { reason: "schedule", scheduleId: "sch_1", runId: "run_1", title: "Morning check" },
      },
      {
        id: "wt-chat",
        kind: "wake_trigger",
        sessionId: null,
        launchId: null,
        createdAt: "2026-11-30T06:01:00.000Z",
        payload: { reason: "unread", messageId: "m1", channel: "/demo#1234/general", seq: 1, senderId: "u1", senderHandle: "@gus#1813" },
      },
    ],
    nextCursor: null,
  })

  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
  const { result, rerender } = renderHook(
    ({ enabled }: { enabled: boolean }) => useBotPrivateEvents("bot-1", enabled),
    { wrapper: Wrapper, initialProps: { enabled: true } },
  )
  await waitFor(() => expect(result.current).toHaveLength(1))
  expect(result.current[0]).toMatchObject({
    id: "wt-1",
    eventKind: "schedule",
    source: "Schedule",
    summary: "Morning check",
  })
  const requestedUrl = new URL(mockApiFetch.mock.calls[0]![0], "https://alook.invalid")
  expect(requestedUrl.pathname).toBe("/api/community/bots/bot-1/audit-log")
  expect(requestedUrl.searchParams.get("kind")).toBe("wake_trigger")

  // Switching a keep-alive DM inactive must keep cached events mounted without extra fetches.
  rerender({ enabled: false })
  expect(result.current.map((event) => event.id)).toEqual(["wt-1"])
  expect(mockApiFetch).toHaveBeenCalledTimes(1)
  rerender({ enabled: true })

  act(() => {
    appendBotAuditEvent(queryClient, "bot-1", {
      id: "wt-2",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_2",
      createdAt: "2026-11-30T06:05:00.000Z",
      payload: { reason: "webhook", triggerId: "wh_1", triggerName: "Prod", provider: "sentry", eventType: "issue", summary: "TypeError in ws-do" },
    })
  })

  await waitFor(() => expect(result.current.map((event) => event.id)).toEqual(["wt-2", "wt-1"]))
  expect(result.current[0]).toMatchObject({
    eventKind: "webhook",
    source: "Sentry",
    provider: "sentry",
    summary: "TypeError in ws-do",
  })

  // Keep wake-triggers strictly in-memory (never persisted) and retire on bot deletion/403/404.
  const wakeKey = communityKeys.botWakeTriggers("bot-1")
  const otherWakeKey = communityKeys.botWakeTriggers("bot-2")
  queryClient.setQueryData(otherWakeKey, queryClient.getQueryData(wakeKey))
  expect(readBotDirectoryWindow(wakeKey, queryClient.getQueryData(wakeKey))).toBeUndefined()

  const registry = getCommunityDbRegistry(queryClient)!
  await act(async () => {
    await retireBotCaches(registry, [{ kind: "bot", id: "bot-1" }])
  })
  expect(queryClient.getQueryData(wakeKey)).toBeUndefined()
  expect(queryClient.getQueryData(otherWakeKey)).toBeDefined()
})

it("ignores non-renderable wake_trigger rows, coalesces bursts, and preserves privateEvents identity", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const makeSchedule = (id: string, sec: number): AuditEvent => ({
    id,
    kind: "wake_trigger",
    sessionId: null,
    launchId: `run_${id}`,
    createdAt: `2026-11-30T06:00:${String(sec).padStart(2, "0")}.000Z`,
    payload: { reason: "schedule", scheduleId: "sch_1", runId: `run_${id}`, title: `Job ${id}` },
  })
  const makeChatWake = (id: string, reason: "unread" | "mention", sec: number): AuditEvent => ({
    id,
    kind: "wake_trigger",
    sessionId: null,
    launchId: null,
    createdAt: `2026-11-30T06:01:${String(sec).padStart(2, "0")}.000Z`,
    payload: {
      reason,
      messageId: `m_${id}`,
      channel: "/demo#1234/general",
      seq: sec,
      senderId: "u1",
      senderHandle: "@gus#1813",
    },
  })

  mockApiFetch.mockResolvedValueOnce({
    events: [makeSchedule("old-1", 10), makeChatWake("chat-0", "unread", 11)],
    nextCursor: null,
  })
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
  const { result } = renderHook(() => useBotPrivateEvents("bot-burst", true), { wrapper: Wrapper })
  await waitFor(() => expect(result.current.map((event) => event.id)).toEqual(["old-1"]))
  const initialRef = result.current
  const wakeKey = communityKeys.botWakeTriggers("bot-burst")
  const initialCacheRef = queryClient.getQueryData(wakeKey)

  // Non-renderable unread/mention wakes never mutate botWakeTriggers or change useBotPrivateEvents reference.
  act(() => {
    appendBotAuditEvent(queryClient, "bot-burst", makeChatWake("chat-1", "unread", 12))
    appendBotAuditEvent(queryClient, "bot-burst", makeChatWake("chat-2", "mention", 13))
  })
  await act(async () => { await Promise.resolve() })
  expect(queryClient.getQueryData(wakeKey)).toBe(initialCacheRef)
  expect(result.current).toBe(initialRef)

  // Rapid burst of renderable wakes coalesces into one cache update via microtask batching.
  let wakeCacheWrites = 0
  const unsub = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type !== "fetch" &&
      JSON.stringify(event.query.queryKey) === JSON.stringify(wakeKey)
    ) {
      wakeCacheWrites += 1
    }
  })
  act(() => {
    appendBotAuditEvent(queryClient, "bot-burst", makeSchedule("burst-1", 20))
    appendBotAuditEvent(queryClient, "bot-burst", makeSchedule("burst-2", 21))
    appendBotAuditEvent(queryClient, "bot-burst", makeSchedule("burst-3", 22))
  })
  await waitFor(() =>
    expect(result.current.map((event) => event.id)).toEqual(["burst-3", "burst-2", "burst-1", "old-1"]),
  )
  expect(wakeCacheWrites).toBe(1)

  // Single-page refetch preserves older confirmed rows (no truncation) and skips double-write.
  wakeCacheWrites = 0
  const stableBeforeRefetch = result.current
  mockApiFetch.mockResolvedValueOnce({
    events: [makeSchedule("burst-3", 22), makeSchedule("burst-2", 21), makeChatWake("chat-3", "mention", 25)],
    nextCursor: null,
  })
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: wakeKey, exact: true })
  })
  expect(result.current.map((event) => event.id)).toEqual(["burst-3", "burst-2", "burst-1", "old-1"])
  expect(result.current[0]).toBe(stableBeforeRefetch[0])
  expect(wakeCacheWrites).toBe(1)
  unsub()
})

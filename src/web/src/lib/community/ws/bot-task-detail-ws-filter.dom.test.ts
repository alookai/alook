// @vitest-environment jsdom
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import { render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useBotTaskDetail } from "@/hooks/community/use-bot-task-detail"
import { ApiError } from "@/lib/errors"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { handleMessageCreate, handleMessageDelete, handleMessageUpdated } from "./message-events"

const scheduleRefreshMock = vi.hoisted(() => vi.fn())
const markNotFoundMock = vi.hoisted(() => vi.fn())

vi.mock("./bot-task-detail-refresh", async () => {
  const actual = await vi.importActual<typeof import("./bot-task-detail-refresh")>("./bot-task-detail-refresh")
  return {
    ...actual,
    scheduleBotTaskDetailNewestRefresh: (...args: unknown[]) => scheduleRefreshMock(...args),
    markBotTaskDetailNotFound: (...args: unknown[]) => markNotFoundMock(...args),
  }
})

function makePage(overrides?: Record<string, unknown>) {
  return {
    task: { id: "m_root", messageId: "m_root", channelId: "ch_parent" },
    sourceMessage: { id: "m_root", channelId: "ch_parent", replyToId: "m_source_quoted" },
    replies: [
      { id: "r_1", channelId: "ch_parent", replyToId: "m_root" },
      { id: "r_2", channelId: "ch_parent", replyToId: "r_1", replyTo: { id: "m_reply_quoted" } },
    ],
    events: [],
    canReply: true,
    replyChannelId: "ch_parent",
    threadChannelId: "th_side",
    hasMoreOlder: false,
    ...overrides,
  }
}

function setupOpenDetail(pageOverrides?: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, "owner_1")
  registerCommunityDbRegistry(registry)
  const key = communityKeys.botTaskDetail("m_root")
  client.setQueryData(key, { pages: [makePage(pageOverrides)], pageParams: [null] })
  // Attach an active observer so getObserversCount() > 0 without mounting React UI
  const unsub = client.getQueryCache().subscribe(() => {})
  const query = client.getQueryCache().find({ queryKey: key, exact: true })!
  const fakeObserver = { onQueryUpdate: () => {}, options: { queryKey: key } }
  query.addObserver(fakeObserver as never)

  let seq = 20
  const ctx = {
    queryClient: client,
    wsStore: { actions: { hasSeenMessage: () => false, markSeenMessage: () => {} } },
    sub: { channelId: "ch_parent", secondaryChannelId: null, dmConversationId: null },
    viewerUserIdRef: { current: "owner_1" },
    matchesFocus: () => false,
    projection: {} as never,
    contract: BUSINESS_SCHEMA_VERSION,
  }

  const emitCreate = (channelId: string, id: string, replyToId: string | null = null) => {
    seq += 1
    handleMessageCreate(
      {
        type: "community:message.create",
        channelId,
        serverId: "srv1",
        profiles: [{ id: "u2", name: "Maya", discriminator: "1002", avatar: null, avatarVersion: 0, kind: "human" }],
        message: {
          id,
          channelId,
          authorId: "u2",
          content: `Msg ${id}`,
          type: "chat",
          seq,
          replyToId,
          clientNonce: null,
          attachments: [],
          createdAt: "2026-12-22T01:10:00.000Z",
        },
      } as never,
      ctx as never,
    )
  }

  const seedMsg = (id: string, replyToId: string | null) =>
    registry.collections.messages.utils.writeInsert({
      id,
      channelId: "ch_parent",
      authorId: "u2",
      authorName: "Maya",
      content: id,
      type: "chat",
      seq: ++seq,
      replyToId,
      clientNonce: `srv:${id}`,
      attachments: [],
      createdAt: "2026-12-22T01:11:00.000Z",
    } as never)

  const cleanup = () => {
    query.removeObserver(fakeObserver as never)
    unsub()
  }

  return { client, registry, ctx, key, emitCreate, seedMsg, cleanup }
}

describe("bot-task-detail WS parent-channel refresh filter", () => {
  beforeEach(() => {
    scheduleRefreshMock.mockReset()
    markNotFoundMock.mockReset()
  })

  it.each([
    ["plain non-reply in parent channel", "ch_parent", "m_plain", null, false, {}],
    ["reply to unrelated msg when !hasMoreOlder", "ch_parent", "m_unrel", "m_other", false, {}],
    ["direct reply to task root", "ch_parent", "m_direct", "m_root", true, {}],
    ["nested reply to loaded reply", "ch_parent", "m_nested", "r_2", true, {}],
    ["reply to unpaged older msg when hasMoreOlder", "ch_parent", "m_older", "r_unpaged", true, { hasMoreOlder: true }],
    ["dedicated side thread without replyToId", "th_side", "m_th", null, true, {}],
    ["forum post replyChannelId without replyToId", "th_forum", "m_fp", null, true, { replyChannelId: "th_forum", threadChannelId: null }],
  ] as const)("message.create: %s -> refresh=%s", (_label, ch, id, replyToId, expected, overrides) => {
    const h = setupOpenDetail(overrides)
    try {
      h.emitCreate(ch, id, replyToId)
      const calledForRoot = scheduleRefreshMock.mock.calls.some(([, mid]) => mid === "m_root")
      expect(calledForRoot).toBe(expected)
    } finally {
      h.cleanup()
    }
  })

  it("refreshes newly created side thread (parentMessageId === task.messageId) and handles update/delete filtering + in-flight races", async () => {
    const h = setupOpenDetail()
    try {
      await h.registry.collections.channels.utils.writeInsert({
        id: "th_new", serverId: "srv1", categoryId: null, name: "New", type: "thread", topic: "", position: 0,
        parentChannelId: "ch_parent", parentMessageId: "m_root", creatorId: "owner_1", messageCount: 0,
        archived: false, muted: false, tags: [], pending: false, lastMessageAt: null, createdAt: "2026-12-22T01:12:00.000Z",
      } as never)
      h.emitCreate("th_new", "m_th_first", null)
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
      scheduleRefreshMock.mockClear()

      // Unrelated update & delete -> 0 refreshes
      handleMessageUpdated({ type: "community:message.updated", channelId: "ch_parent", messageId: "m_other_edit" } as never, h.ctx as never)
      handleMessageDelete({ type: "community:message.delete", channelId: "ch_parent", messageId: "m_other_del", seq: 99, deletedAt: "2026-12-22T01:20:00.000Z", lastMessageAt: null } as never, h.ctx as never)
      expect(scheduleRefreshMock.mock.calls.some(([, mid]) => mid === "m_root")).toBe(false)

      // Matching update on root, loaded reply, sourceMessage.replyToId, and reply quote target
      for (const targetId of ["m_root", "r_1", "m_source_quoted", "m_reply_quoted"]) {
        scheduleRefreshMock.mockClear()
        handleMessageUpdated({ type: "community:message.updated", channelId: "ch_parent", messageId: targetId } as never, h.ctx as never)
        expect(scheduleRefreshMock.mock.calls.some(([, mid]) => mid === "m_root"), `update ${targetId}`).toBe(true)
      }

      // P1-1: in-flight reply (in collections.messages but NOT yet in detail.pages) updated or deleted MUST refresh!
      await h.seedMsg("r_inflight", "r_2")
      scheduleRefreshMock.mockClear()
      handleMessageUpdated({ type: "community:message.updated", channelId: "ch_parent", messageId: "r_inflight" } as never, h.ctx as never)
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")

      scheduleRefreshMock.mockClear()
      handleMessageDelete({ type: "community:message.delete", channelId: "ch_parent", messageId: "r_inflight", seq: 30, deletedAt: "2026-12-22T01:22:00.000Z", lastMessageAt: null } as never, h.ctx as never)
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
    } finally {
      h.cleanup()
    }
  })

  it("P1-2: matches deep reply chains up to depth 50, guards cycles, and bridges soft-deleted intermediate replies with bounded tombstones", async () => {
    const h = setupOpenDetail({ replies: [{ id: "r_only", channelId: "ch_parent", replyToId: "m_root" }] })
    try {
      // Soft-delete r_only (collections.messages empty, !hasMoreOlder) -> pruned AND recorded as tombstone
      handleMessageDelete({ type: "community:message.delete", channelId: "ch_parent", messageId: "r_only", seq: 11, deletedAt: "2026-12-22T01:15:00.000Z", lastMessageAt: null } as never, h.ctx as never)
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
      scheduleRefreshMock.mockClear()

      // Subsequent reply targeting soft-deleted r_only STILL refreshes even with empty collections.messages & !hasMoreOlder!
      h.emitCreate("ch_parent", "m_after_deleted", "r_only")
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
      scheduleRefreshMock.mockClear()

      // Deep chain (depth 12 > old 8 cap) matches via collections.messages
      let prev = "m_root"
      for (let i = 1; i <= 12; i += 1) {
        const id = `chain_${i}`
        await h.seedMsg(id, prev)
        prev = id
      }
      h.emitCreate("ch_parent", "m_deep_13", "chain_12")
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
      scheduleRefreshMock.mockClear()

      // Cycle guard: cyc_a <-> cyc_b terminates cleanly with 0 refresh
      await h.seedMsg("cyc_a", "cyc_b")
      await h.seedMsg("cyc_b", "cyc_a")
      h.emitCreate("ch_parent", "m_cycle_child", "cyc_a")
      expect(scheduleRefreshMock.mock.calls.some(([, mid]) => mid === "m_root")).toBe(false)

      // Bounded tombstone cap (>100 pruned replies evicts oldest cleanly)
      const bulkReplies = Array.from({ length: 102 }, (_, i) => ({ id: `rb_${i}`, channelId: "ch_parent", replyToId: "m_root" }))
      h.client.setQueryData(h.key, { pages: [makePage({ replies: bulkReplies })], pageParams: [null] })
      for (const r of bulkReplies) {
        handleMessageDelete({ type: "community:message.delete", channelId: "ch_parent", messageId: r.id, seq: 1, deletedAt: "2026-12-22T01:30:00.000Z", lastMessageAt: null } as never, h.ctx as never)
      }
      scheduleRefreshMock.mockClear()
      h.emitCreate("ch_parent", "m_after_bulk_last", "rb_101")
      expect(scheduleRefreshMock).toHaveBeenCalledWith(h.client, "m_root")
    } finally {
      h.cleanup()
    }
  })

  it("transitions multi-page TaskDetailSheet query directly to terminal 404 without duplicate fetch and stops polling until re-marked", async () => {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = communityKeys.botTaskDetail("m_blk_exit")
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          error: { code: "not_found", message: "task not found", retryable: false },
        }),
        {
          status: 404,
          headers: {
            "content-type": "application/json",
            "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION),
          },
        },
      ),
    )
    client.setQueryData(key, {
      pages: [makePage({ task: { id: "m_blk_exit", messageId: "m_blk_exit", channelId: "ch_parent" } }), makePage()],
      pageParams: [null, "2026-12-22T01:00:00.000Z|r_1"],
    })
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!
    const fakeObserver = { onQueryUpdate: () => {}, options: { queryKey: key } }
    query.addObserver(fakeObserver as never)
    try {
      const actual = await vi.importActual<typeof import("./bot-task-detail-refresh")>("./bot-task-detail-refresh")
      actual.scheduleBotTaskDetailNewestRefresh(client, "m_blk_exit")
      await vi.advanceTimersByTimeAsync(300)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(invalidateSpy).not.toHaveBeenCalled()
      expect(query.state.status).toBe("error")
      expect(actual.isBotTaskDetailQueryNotFound(query)).toBe(true)

      // Subsequent ordinary refreshes (channel messages, done updates, reconnects) must NOT re-poll a terminal 404 task.
      actual.scheduleBotTaskDetailNewestRefresh(client, "m_blk_exit")
      actual.scheduleBotTaskDetailNewestRefresh(client, "m_blk_exit", { delayMs: 0 })
      await vi.advanceTimersByTimeAsync(600)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(invalidateSpy).not.toHaveBeenCalled()

      // Explicit active re-mark recovery (allowNotFoundRecovery: true) is allowed to invalidate once.
      actual.scheduleBotTaskDetailNewestRefresh(client, "m_blk_exit", { allowNotFoundRecovery: true, delayMs: 0 })
      await vi.advanceTimersByTimeAsync(10)
      expect(invalidateSpy).toHaveBeenCalledWith(
        { queryKey: key, exact: true, refetchType: "active" },
        { cancelRefetch: false },
      )
      actual.cancelBotTaskDetailRefresh(client, "m_blk_exit")
    } finally {
      query.removeObserver(fakeObserver as never)
      fetchSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("marks deleted task source message as terminal 404 without scheduling a doomed refresh", () => {
    const h = setupOpenDetail()
    try {
      handleMessageDelete(
        {
          type: "community:message.delete",
          channelId: "ch_parent",
          messageId: "m_root",
          seq: 1,
          deletedAt: "2026-12-22T01:35:00.000Z",
          lastMessageAt: null,
        } as never,
        h.ctx as never,
      )
      expect(markNotFoundMock).toHaveBeenCalledWith(h.client, "m_root")
      expect(scheduleRefreshMock.mock.calls.some(([, mid]) => mid === "m_root")).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  it("P2-2: useBotTaskDetail skips React Query retries on HTTP 404 so removed tasks transition to error immediately", async () => {
    // Intentionally leave default React Query retries enabled (not retry: false) to verify the hook's 404 retry guard
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } })
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          error: { code: "not_found", message: "task not found", retryable: false },
        }),
        {
          status: 404,
          headers: {
            "content-type": "application/json",
            "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION),
          },
        },
      ),
    )

    function Probe() {
      const { isError, isLoading } = useBotTaskDetail("m_404_no_retry")
      return createElement("div", { "data-testid": "state" }, isError ? "error" : isLoading ? "loading" : "ok")
    }

    const rendered = render(createElement(QueryClientProvider, { client }, createElement(Probe)))
    try {
      await waitFor(() => {
        expect(rendered.getByTestId("state").textContent).toBe("error")
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      rendered.unmount()
      fetchSpy.mockRestore()
      client.clear()
    }

    // Non-404 transient errors still honor QueryClient default retry policy (default 1 retry, or disabled when retry: false)
    for (const { retryOpt, expectedCalls, id } of [
      { retryOpt: 1 as number | false, expectedCalls: 2, id: "m_500_retry_num" },
      { retryOpt: undefined, expectedCalls: 2, id: "m_500_retry_default" },
      { retryOpt: false as number | false, expectedCalls: 1, id: "m_500_retry_false" },
    ]) {
      const retryClient = new QueryClient({
        defaultOptions: { queries: { ...(retryOpt !== undefined ? { retry: retryOpt } : {}), retryDelay: 1 } },
      })
      const errSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } })),
      )
      function RetryProbe() {
        const { isError, isLoading } = useBotTaskDetail(id)
        return createElement("div", { "data-testid": "retry-state" }, isError ? "error" : isLoading ? "loading" : "ok")
      }
      const view = render(createElement(QueryClientProvider, { client: retryClient }, createElement(RetryProbe)))
      try {
        await waitFor(() => {
          expect(view.getByTestId("retry-state").textContent).toBe("error")
        })
        expect(errSpy).toHaveBeenCalledTimes(expectedCalls)
      } finally {
        view.unmount()
        errSpy.mockRestore()
        retryClient.clear()
      }
    }
  })

  it("cancels in-flight fetch on terminal 404, drops armed 404 timers, and clears inactive 404 cache", async () => {
    const actualRefresh = await vi.importActual<typeof import("./bot-task-detail-refresh")>(
      "./bot-task-detail-refresh",
    )
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = communityKeys.botTaskDetail("m_inflight_404")
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}))
    try {
      // 1. In-flight fetch gets cancelled when marked terminal 404
      void client.query({
        queryKey: key,
        queryFn: ({ signal }) => fetch("/api/community/bots/tasks/m_inflight_404", { signal }),
      }).catch(() => undefined)
      await vi.advanceTimersByTimeAsync(0)
      const q = client.getQueryCache().find({ queryKey: key, exact: true })!
      expect(q.state.fetchStatus).toBe("fetching")
      actualRefresh.markBotTaskDetailNotFound(client, "m_inflight_404")
      expect(q.state.status).toBe("error")
      expect(q.state.fetchStatus).toBe("idle")

      // 2. Inactive (0-observer) terminal 404 entry is removed on allowNotFoundRecovery
      expect(q.getObserversCount()).toBe(0)
      actualRefresh.scheduleBotTaskDetailNewestRefresh(client, "m_inflight_404", {
        allowNotFoundRecovery: true,
      })
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeUndefined()

      // 3. Armed refresh timer whose query becomes terminal 404 before firing aborts cleanly
      const activeKey = communityKeys.botTaskDetail("m_timer_404")
      const timerPage = makePage({
        task: { id: "m_timer_404", messageId: "m_timer_404", channelId: "ch_parent" },
      })
      client.setQueryData(activeKey, { pages: [timerPage], pageParams: [null] })
      const unsub = new QueryObserver(client, { queryKey: activeKey, enabled: false }).subscribe(() => {})
      try {
        actualRefresh.scheduleBotTaskDetailNewestRefresh(client, "m_timer_404", { delayMs: 200 })
        const activeQuery = client.getQueryCache().find({ queryKey: activeKey, exact: true })!
        activeQuery.setState({
          ...activeQuery.state,
          status: "error",
          error: new ApiError("task not found", 404),
          fetchStatus: "idle",
        })
        fetchSpy.mockClear()
        await vi.advanceTimersByTimeAsync(300)
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        unsub()
      }

      // 4. P1-1: Ordinary WS event inside 250ms debounce must NOT cancel an armed allowNotFoundRecovery timer
      const recoverKey = communityKeys.botTaskDetail("m_recover_race")
      const recoverPage = makePage({
        task: { id: "m_recover_race", messageId: "m_recover_race", channelId: "ch_parent" },
      })
      client.setQueryData(recoverKey, { pages: [recoverPage], pageParams: [null] })
      const recoverQueryFn = vi.fn(async () => ({ pages: [recoverPage], pageParams: [null] }))
      const unsubRecover = new QueryObserver(client, {
        queryKey: recoverKey,
        queryFn: recoverQueryFn,
        staleTime: Infinity,
      }).subscribe(() => {})
      try {
        const recoverQuery = client.getQueryCache().find({ queryKey: recoverKey, exact: true })!
        recoverQuery.setState({
          ...recoverQuery.state,
          status: "error",
          error: new ApiError("task not found", 404),
          fetchStatus: "idle",
        })
        recoverQueryFn.mockClear()
        // Active bot_task.update arms 250ms recovery timer
        actualRefresh.scheduleBotTaskDetailNewestRefresh(client, "m_recover_race", {
          allowNotFoundRecovery: true,
        })
        // Ordinary WS event arrives 50ms later without allowNotFoundRecovery — must NOT abort the recovery timer
        await vi.advanceTimersByTimeAsync(50)
        actualRefresh.scheduleBotTaskDetailNewestRefresh(client, "m_recover_race")
        await vi.advanceTimersByTimeAsync(250)
        expect(recoverQueryFn).toHaveBeenCalledTimes(1)
        expect(recoverQuery.state.status).toBe("success")
      } finally {
        unsubRecover()
      }
    } finally {
      fetchSpy.mockRestore()
      client.clear()
      vi.useRealTimers()
    }
  })
})

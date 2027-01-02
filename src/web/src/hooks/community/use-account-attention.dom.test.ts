import { singleMessageReadFixture, messageProfilesFixture } from "@/test/community-resource-fixtures"
import { attentionSnapshotScenarioFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, type AccountAttentionSnapshot } from "@alook/shared"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ingestReadStateSnapshot } from "@/lib/community-db/sync"
import { accountAttentionMatchesReadState, reconcileAccountAttention, scheduleAccountAttentionReconcile, useAccountAttention, useAccountAttentionProjection } from "./use-account-attention"
import { reconcileAccountReadState, useAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { communityKeys } from "@/lib/query-keys"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))
beforeEach(() => { apiFetchMock.mockReset() })

const message = {
  id: "message",
  channelId: "channel",
  type: "chat" as const,
  seq: 4,
  authorId: "peer",
  authorName: "Peer",
  authorAvatar: null,
  authorAvatarVersion: 0,
  content: "background message",
  createdAt: "2026-10-24T00:00:00Z",
  replyToId: null,
  clientNonce: null,
  attachments: [],
  embeds: [],
  reactions: [],
}
function snapshot(lastUnreadSeq = 4): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [{ scopeId: "channel", channelId: "channel", serverId: "server", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq, lastAttentionSeq: null, attentionCount: 0 }],
    items: [], limit: 100, truncated: false,
    included: {
      servers: [{ id: "server", name: "Server", discriminator: "0001" }],
      channels: [{ id: "channel", serverId: "server", name: "general", type: "text", parentChannelId: null, parentMessageId: null, creatorId: null, archived: false, lastMessageAt: message.createdAt }],
      dms: [], profiles: [], messages: [],
    },
  })
}

async function mountOwner(value: AccountAttentionSnapshot) {
  const owner = await createCommunityQueryOwner()
  apiFetchMock.mockImplementation(async (path) => {
    if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) return value
    if (path === "/api/community/channels/channel/messages?limit=1") return { messages: [message], profiles: messageProfilesFixture([message]) }
    if (path === "/api/community/messages/message") return singleMessageReadFixture(message)
    throw new Error(`Unexpected content read ${path}`)
  })
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
  }
  const hook = renderHook(() => useAccountAttention(), { wrapper: Wrapper })
  await waitFor(() => {
    if (hook.result.current.error) throw hook.result.current.error
    expect(hook.result.current.data).toEqual({ loaded: true, readRevision: -1, todosTruncated: false })
  })
  return { ...owner, hook }
}

describe("closed-Inbox account attention message hydration", () => {
  it("lets the native shell retry a stale D1 response even when transport retries are disabled", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce({ ...snapshot(), stale: true }).mockResolvedValue(snapshot())
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    vi.useFakeTimers()
    const hook = renderHook(useAccountAttention, { wrapper: Wrapper })
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(apiFetchMock).toHaveBeenCalledOnce()
      expect(owner.registry.collections.attentionScopes.size).toBe(0)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
      expect(owner.client.getQueryData(communityKeys.accountAttention())).toEqual({ loaded: true, readRevision: -1, todosTruncated: false })
      expect(owner.registry.collections.attentionScopes.get("channel")?.lastUnreadSeq).toBe(4)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      vi.useRealTimers()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("retains the configured transport retry policy and recovers through the same native owner", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(snapshot())
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(useAccountAttention, { wrapper: Wrapper })
    try {
      await waitFor(() => expect(hook.result.current.error?.message).toBe("offline"))
      expect(apiFetchMock).toHaveBeenCalledOnce()
      await act(async () => { await hook.result.current.refetch() })
      expect(owner.client.getQueryData(communityKeys.accountAttention())).toEqual({ loaded: true, readRevision: -1, todosTruncated: false })
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("finishes the newer exact read while the cancelled old HTTP remains physically held", async () => {
    const owner = await createCommunityQueryOwner()
    let releaseAttention: ((value: AccountAttentionSnapshot) => void) | undefined
    let oldReleased = false
    const signals: AbortSignal[] = []
    let revision = 0
    apiFetchMock.mockImplementation(async (path: string, options: { signal: AbortSignal }) => {
      if (path.endsWith("/read-state")) return { revision, readStates: [] }
      signals.push(options.signal)
      if (signals.length === 1) return new Promise<AccountAttentionSnapshot>(resolve => {
        releaseAttention = value => { oldReleased = true; resolve(value) }
      })
      const value = snapshot(3)
      value.scopes[0].unreadCount = 3
      return value
    })
    await reconcileAccountReadState(owner.client, { reconcileAttention: false })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(() => ({ shell: useAccountAttention(), consumer: useAccountAttentionProjection() }), { wrapper: Wrapper })
    let settled: Promise<unknown> | undefined
    try {
      await waitFor(() => expect(releaseAttention).toBeTypeOf("function"))
      const original = owner.client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
      hook.rerender()
      revision = 1
      settled = Promise.all([reconcileAccountReadState(owner.client), reconcileAccountReadState(owner.client)]).then(() => null, error => error)
      await waitFor(() => expect(owner.registry.collections.attentionScopes.get("channel")?.unreadCount).toBe(3))
      expect(await settled).toBeNull()
      expect(oldReleased).toBe(false)
      expect(signals).toHaveLength(2)
      expect(signals[0].aborted).toBe(true)
      expect(owner.client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })).toBe(original)
      await act(async () => { releaseAttention!(snapshot(5)); await Promise.resolve() })
      expect(owner.client.getQueryData(communityKeys.accountAttention())).toEqual({ loaded: true, readRevision: 1, todosTruncated: false })
      expect(owner.registry.collections.attentionScopes.get("channel")).toMatchObject({ lastUnreadSeq: 3, unreadCount: 3 })
      expect(accountAttentionMatchesReadState(owner.registry)).toBe(true)
    } finally {
      releaseAttention?.(snapshot())
      hook.unmount()
      await owner.client.cancelQueries()
      await settled
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("keeps the original shell read qualified across read-only consumer renders and auth settlement", async () => {
    const owner = await createCommunityQueryOwner()
    let releaseRead: (() => void) | undefined
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/read-state")) return { revision: 0, readStates: [] }
      return snapshot()
    })
    await reconcileAccountReadState(owner.client, { reconcileAttention: false })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(() => ({ shell: useAccountAttention(), consumer: useAccountAttentionProjection() }), { wrapper: Wrapper })
    try {
      await waitFor(() => expect(hook.result.current.shell.isSuccess).toBe(true))
      const original = owner.client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })
      apiFetchMock.mockClear()
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path.endsWith("/read-state")) {
          await new Promise<void>(resolve => { releaseRead = resolve })
          return { revision: 0, readStates: [] }
        }
        return snapshot()
      })
      const settled = reconcileAccountReadState(owner.client).then(() => null, error => error)
      await waitFor(() => expect(releaseRead).toBeTypeOf("function"))
      await waitFor(() => expect(hook.result.current.consumer.isFetching).toBe(false))
      hook.rerender()
      await act(async () => { releaseRead!(); expect(await settled).toBeNull() })
      expect(owner.client.getQueryCache().find({ queryKey: communityKeys.accountAttention(), exact: true })).toBe(original)
      expect(accountAttentionMatchesReadState(owner.registry)).toBe(true)
      expect(apiFetchMock.mock.calls.map(([path]) => String(path).split("?")[0])).toEqual(["/api/community/users/me/read-state", "/api/community/users/me/attention"])
      expect(owner.registry.collections.attentionScopes.get("channel")?.ordinaryUnread).toBe(true)
    } finally {
      releaseRead?.()
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("hydrates an ID-bearing mention without any Inbox component or message window", async () => {
    const owner = await mountOwner(snapshot())
    const attentionCall = apiFetchMock.mock.calls.find(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/attention"))!
    expect(new Headers(attentionCall[1].headers).get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    scheduleAccountAttentionReconcile(owner.client, { messageId: message.id, channelId: "channel" })
    await waitFor(() => expect(owner.registry.collections.messages.get(message.id)).toMatchObject(message))
    expect(owner.registry.collections.messages.get(message.id)?.content).toBe(message.content)
    expect(apiFetchMock.mock.calls.filter(([path]) => path.includes("/seq/"))).toHaveLength(0)
    expect(apiFetchMock.mock.calls.every(([path]) => !path.endsWith("/read"))).toBe(true)
    owner.hook.unmount()
  })

  it("hydrates a hint-only unread while its account index reconciliation is still held", async () => {
    const owner = await mountOwner(snapshot())
    expect(owner.registry.collections.messages.get(message.id)).toBeUndefined()
    let release!: (value: AccountAttentionSnapshot) => void
    apiFetchMock.mockImplementation(async (path) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) return new Promise((resolve) => { release = resolve })
      if (path === "/api/community/channels/channel/messages?limit=1") return { messages: [message], profiles: messageProfilesFixture([message]) }
      throw new Error(`Unexpected content read ${path}`)
    })
    scheduleAccountAttentionReconcile(owner.client, { channelId: "channel" })
    await waitFor(() => expect(owner.registry.collections.messages.get(message.id)).toMatchObject(message))
    await waitFor(() => expect(release).toBeTypeOf("function"))
    expect(owner.hook.result.current.isFetching).toBe(true)
    expect(apiFetchMock.mock.calls.filter(([path]) => path.includes("/seq/"))).toHaveLength(0)
    release(snapshot())
    await waitFor(() => expect(owner.hook.result.current.isFetching).toBe(false))
    owner.hook.unmount()
  })

  it("hydrates both channels and coalesces a later hint into one trailing attention read without aborting in-flight work", async () => {
    const owner = await mountOwner(snapshot())
    const other = { ...message, id: "other", channelId: "other-channel" }
    const reads: Array<{ signal: AbortSignal; release: (value: AccountAttentionSnapshot) => void }> = []
    apiFetchMock.mockImplementation(async (path, options) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) return new Promise((resolve) => { reads.push({ signal: options.signal, release: resolve }) })
      if (path === "/api/community/channels/channel/messages?limit=1") return { messages: [message], profiles: messageProfilesFixture([message]) }
      if (path === "/api/community/channels/other-channel/messages?limit=1") return { messages: [other], profiles: messageProfilesFixture([other]) }
      throw new Error(`Unexpected content read ${path}`)
    })
    scheduleAccountAttentionReconcile(owner.client, { channelId: "channel" })
    await waitFor(() => expect(reads).toHaveLength(1))
    scheduleAccountAttentionReconcile(owner.client, { channelId: other.channelId })
    expect(reads[0].signal.aborted).toBe(false)
    expect(reads).toHaveLength(1)
    reads[0].release(snapshot())
    await waitFor(() => expect(reads).toHaveLength(2))
    reads[1].release(snapshot())
    await waitFor(() => {
      expect(owner.registry.collections.messages.get(message.id)).toMatchObject(message)
      expect(owner.registry.collections.messages.get(other.id)).toMatchObject(other)
      expect(owner.hook.result.current.isFetching).toBe(false)
    })
    expect(apiFetchMock.mock.calls.filter(([path]) => path.includes("messages?limit=1"))).toHaveLength(2)
    expect(apiFetchMock.mock.calls.every(([path]) => !path.endsWith("/read"))).toBe(true)
    owner.hook.unmount()
  })

  it.each(["missing-scope", "empty-scope"])("hydrates without depending on a potentially lagging index: %s", async (mode) => {
    const value = snapshot(0)
    if (mode === "missing-scope") value.scopes = []
    const owner = await mountOwner(value)
    scheduleAccountAttentionReconcile(owner.client, { channelId: "channel" })
    await waitFor(() => expect(owner.registry.collections.messages.get(message.id)).toMatchObject(message))
    expect(apiFetchMock.mock.calls.every(([path]) => !path.endsWith("/read"))).toBe(true)
    owner.hook.unmount()
  })

  it.each(["no-hint", "inactive"])("does not hydrate an unrelated or retired scope: %s", async (mode) => {
    const owner = await mountOwner(snapshot())
    if (mode === "inactive") owner.runtime.lifecycle.setState((state) => ({ active: false, generation: state.generation + 1 }))
    scheduleAccountAttentionReconcile(owner.client, mode === "no-hint" ? undefined : { channelId: "channel" })
    if (mode !== "inactive") {
      await waitFor(() => expect(apiFetchMock.mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/attention"))).toHaveLength(2))
      await waitFor(() => expect(owner.hook.result.current.isFetching).toBe(false))
    }
    expect(apiFetchMock.mock.calls.filter(([path]) => path.includes("/messages"))).toHaveLength(0)
    owner.hook.unmount()
  })

  it("fires /users/me/attention only once on cold boot when gated behind initial read-state settlement", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/users/me/read-state")) return { revision: 3, readStates: [] }
      if (path.startsWith("/api/community/users/me/attention")) return snapshot()
      throw new Error(`Unexpected path ${path}`)
    })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(() => {
      const readState = useAccountReadState()
      const attention = useAccountAttention({ enabled: !readState.isPending })
      return { readState, attention }
    }, { wrapper: Wrapper })
    try {
      await waitFor(() => expect(hook.result.current.attention.isSuccess).toBe(true))
      expect(hook.result.current.attention.data).toEqual({ loaded: true, readRevision: 3, todosTruncated: false })
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/attention"))).toHaveLength(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("does not refetch /users/me/attention when initial read-state settles at empty revision 0", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/users/me/read-state")) return { revision: 0, readStates: [] }
      if (path.startsWith("/api/community/users/me/attention")) return snapshot()
      throw new Error(`Unexpected path ${path}`)
    })
    try {
      await reconcileAccountReadState(owner.client)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/attention"))).toHaveLength(1)
      expect(accountAttentionMatchesReadState(owner.registry)).toBe(true)
    } finally {
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("does not refetch /users/me/attention when enabling after reconcileAccountReadState already settled matching revision", async () => {
    const owner = await createCommunityQueryOwner()
    let releaseReadState!: (value: { revision: number; readStates: [] }) => void
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/users/me/read-state")) return new Promise((resolve) => { releaseReadState = resolve })
      if (path.startsWith("/api/community/users/me/attention")) return snapshot()
      throw new Error(`Unexpected path ${path}`)
    })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(() => {
      const readState = useAccountReadState()
      const attention = useAccountAttention({ enabled: !readState.isPending })
      return { readState, attention }
    }, { wrapper: Wrapper })
    try {
      await waitFor(() => expect(releaseReadState).toBeTypeOf("function"))
      const reconcile = reconcileAccountReadState(owner.client)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/attention"))).toHaveLength(0)
      await act(async () => {
        releaseReadState({ revision: 5, readStates: [] })
        await reconcile
      })
      await waitFor(() => expect(hook.result.current.attention.isSuccess).toBe(true))
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).startsWith("/api/community/users/me/attention"))).toHaveLength(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("publishes folded readState from /me/attention?includeReadState=1, retries revision races at 0ms, and omits includeReadState post-boot", async () => {
    const owner = await createCommunityQueryOwner()
    let releaseFirst!: (value: unknown) => void
    let call = 0
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/users/me/attention")) {
        call += 1
        if (call === 1) return new Promise((resolve) => { releaseFirst = resolve })
        if (call === 2) {
          return {
            ...snapshot(4),
            readState: {
              revision: 5,
              mode: "full",
              readStates: [{ channelId: "channel", lastReadMessageId: "m-3", lastReadAt: "2026-10-24T00:00:01Z", lastReadSeq: 3 }],
            },
          }
        }
        return snapshot(4)
      }
      throw new Error(`Unexpected path ${path}`)
    })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    vi.useFakeTimers()
    const hook = renderHook(() => useAccountAttention({ includeReadState: true }), { wrapper: Wrapper })
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(releaseFirst).toBeTypeOf("function")
      // Advance local readStateClock to revision 4 while the first /attention call is in-flight
      act(() => {
        ingestReadStateSnapshot(owner.registry, {
          revision: 4,
          readStates: [{ channelId: "channel", lastReadMessageId: "m-2", lastReadAt: "2026-10-24T00:00:00Z", lastReadSeq: 2 }],
        })
      })
      // First response carries older revision 2 -> StaleAttentionReadError("revision") retries at 0ms (no 1,000ms sleep)
      await act(async () => {
        releaseFirst({ ...snapshot(4), readState: { revision: 2, mode: "full", readStates: [] } })
        await vi.advanceTimersByTimeAsync(1)
      })
      if (hook.result.current.error) throw hook.result.current.error
      expect(call).toBe(2)
      expect(hook.result.current.isSuccess).toBe(true)
      expect(hook.result.current.hasEmbeddedReadState).toBe(true)
      expect(hook.result.current.data).toEqual({ loaded: true, readRevision: 5, todosTruncated: false })
      expect(owner.registry.collections.readStateClock.get("account")?.revision).toBe(5)
      expect(owner.registry.collections.readStates.get("channel")?.lastReadSeq).toBe(3)
      expect(owner.client.getQueryData(communityKeys.accountReadStateSnapshot())).toEqual({ revision: 5 })
      expect(apiFetchMock.mock.calls.map(([p]) => p)).toEqual([
        "/api/community/users/me/attention?includeReadState=1",
        "/api/community/users/me/attention?includeReadState=1&sinceReadRevision=4",
      ])
      // Post-boot reconcile omits includeReadState=1 and preserves hasEmbeddedReadState === true
      await act(async () => { await reconcileAccountAttention(owner.registry) })
      expect(apiFetchMock.mock.calls[2]?.[0]).toBe("/api/community/users/me/attention")
      expect(hook.result.current.hasEmbeddedReadState).toBe(true)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      vi.useRealTimers()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("measures attention.sync (surface: inbox) for ok, error, and AbortError", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    const owner = await createCommunityQueryOwner()
    apiFetchMock
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(Object.assign(new Error("down"), { status: 503 }))
      .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    try {
      await reconcileAccountAttention(owner.registry)
      await expect(reconcileAccountAttention(owner.registry)).rejects.toThrow("down")
      await expect(reconcileAccountAttention(owner.registry)).rejects.toMatchObject({ name: "AbortError" })

      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "attention.sync", "inbox", "ok", ""],
        ["operation", "attention.sync", "inbox", "error", "http_503"],
        ["operation", "attention.sync", "inbox", "cancelled", "aborted"],
      ])
    } finally {
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
      analytics.restore()
    }
  })

  it("skips attention subscriptions when observeProjection is false and normalizes embedded readState", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce({
      ...snapshot(4),
      readState: {
        revision: 2,
        mode: "full",
        readStates: [
          { channelId: "channel", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 1 },
          { channelId: "channel-2", lastReadMessageId: "m-9", lastReadAt: "2026-10-24T00:00:01Z", lastReadSeq: 9 },
        ],
      },
    })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    let renders = 0
    const hook = renderHook(() => {
      renders += 1
      return useAccountAttention({ includeReadState: true, observeProjection: false })
    }, { wrapper: Wrapper })
    try {
      await waitFor(() => expect(hook.result.current.isSuccess).toBe(true))
      expect(hook.result.current.scopes).toEqual([])
      expect(hook.result.current.items).toEqual([])
      expect(owner.registry.collections.readStates.get("channel")).toMatchObject({ lastReadAt: "", lastReadSeq: 1 })
      expect(owner.registry.collections.readStates.get("channel-2")).toMatchObject({
        lastReadAt: "2026-10-24T00:00:01Z",
        lastReadSeq: 9,
      })
      const rendersAfterSettle = renders
      act(() => {
        ingestReadStateSnapshot(owner.registry, {
          revision: 3,
          readStates: [{
            channelId: "channel",
            lastReadMessageId: "m-4",
            lastReadAt: "2026-10-24T00:00:02Z",
            lastReadSeq: 4,
          }],
        })
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(renders).toBe(rendersAfterSettle)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("re-projects confirmed attention if snapshot publication fails after embedded readState commit", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValueOnce(snapshot(4))
    await reconcileAccountAttention(owner.registry)
    expect(owner.registry.collections.attentionScopes.get("channel")?.ordinaryUnread).toBe(true)

    const syncMod = await import("@/lib/community-db/sync")
    const publishSpy = vi.spyOn(syncMod, "publishAccountAttentionSnapshot")
      .mockRejectedValueOnce(new Error("publish boom"))
    apiFetchMock.mockResolvedValueOnce({
      ...snapshot(4),
      readState: {
        revision: 5,
        mode: "full",
        readStates: [{
          channelId: "channel",
          lastReadMessageId: "m-4",
          lastReadAt: "2026-10-24T00:00:05Z",
          lastReadSeq: 4,
        }],
      },
    })
    await owner.client.invalidateQueries({ queryKey: communityKeys.accountAttention(), exact: true })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    const hook = renderHook(
      () => useAccountAttention({ includeReadState: true, observeProjection: false }),
      { wrapper: Wrapper },
    )
    try {
      await waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1))
      await waitFor(() => {
        expect(owner.registry.collections.attentionScopes.get("channel")).toBeUndefined()
      })
    } finally {
      publishSpy.mockRestore()
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("defers badge_sync error until attentionReadRetryPolicy exhausts retries", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const { observeBadgeSync } = await import("@/lib/community/analytics/core-message-e2e")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0)
      return 1
    })
    const owner = await createCommunityQueryOwner()
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    try {
      // 1. Stale read on attempt 1 retries and succeeds on attempt 2 -> only outcome "ok" (no premature error)
      observeBadgeSync(owner.client, {
        type: "community:unread.bump", userId: "u_me", channelId: "channel", serverId: "server", isMention: false,
      }, undefined, "reconcile")
      apiFetchMock
        .mockResolvedValueOnce({ ...snapshot(4), stale: true })
        .mockResolvedValueOnce(snapshot(4))
      const retryHook = renderHook(
        () => useAccountAttention({ observeProjection: false }),
        { wrapper: Wrapper },
      )
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          name: "notification.badge_sync",
          target: "reconcile",
          outcome: "ok",
        }))
      })
      const badgeEvents = trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "notification.badge_sync")
      expect(badgeEvents.map((e) => e.outcome)).toEqual(["ok"])
      retryHook.unmount()

      // 2. Terminal error (default retry: false) emits reconcile_failed once
      trackSpy.mockClear()
      observeBadgeSync(owner.client, {
        type: "community:unread.bump", userId: "u_me", channelId: "channel", serverId: "server", isMention: false,
      }, undefined, "reconcile")
      apiFetchMock.mockRejectedValueOnce(new Error("network down"))
      await owner.client.invalidateQueries({ queryKey: communityKeys.accountAttention(), exact: true })
      const failHook = renderHook(
        () => useAccountAttention({ observeProjection: false }),
        { wrapper: Wrapper },
      )
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          name: "notification.badge_sync",
          target: "reconcile",
          outcome: "error",
          errorCode: "reconcile_failed",
        }))
      })
      failHook.unmount()
    } finally {
      rafSpy.mockRestore()
      trackSpy.mockRestore()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("pauses attention error polling while offline and recovers immediately on browser online event", async () => {
    const onLineDesc = Object.getOwnPropertyDescriptor(navigator, "onLine")
    const setOnline = (value: boolean) => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value })
    }
    const owner = await createCommunityQueryOwner()
    vi.useFakeTimers()
    let online = false
    apiFetchMock.mockImplementation(async () => {
      if (!online) throw new Error("network offline")
      return snapshot(6)
    })
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    }
    setOnline(false)
    const hook = renderHook(() => useAccountAttention({ observeProjection: false }), { wrapper: Wrapper })
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const afterInitialFail = apiFetchMock.mock.calls.length
      expect(afterInitialFail).toBe(1)

      // While offline, advancing 30s must NOT amplify /users/me/attention polling
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(apiFetchMock.mock.calls.length).toBe(afterInitialFail)

      // Browser online event resets backoff and triggers immediate recovery
      online = true
      setOnline(true)
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(apiFetchMock.mock.calls.length).toBeGreaterThan(afterInitialFail)
      expect(owner.registry.collections.attentionScopes.get("channel")?.lastUnreadSeq).toBe(6)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      vi.useRealTimers()
      await owner.registry.cleanup()
      owner.client.clear()
      if (onLineDesc) Object.defineProperty(navigator, "onLine", onLineDesc)
      else Reflect.deleteProperty(navigator, "onLine")
    }
  })
})

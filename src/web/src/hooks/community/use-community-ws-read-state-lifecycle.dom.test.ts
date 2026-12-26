import { currentCommunityEventFixture, messageResourceFixture, resourceBundleFixture } from "@/test/community-resource-fixtures"
import { getCapturedRuntime } from "../../test/community-ws/test-harness"
import { act } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatchForContract,
  prepareCommunityDeliveryEvents,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import {
  canonicalRegistry,
  capturedOnMessage,
  capturedQueryClient,
  capturedUseUserWsOptions,
  cleanupCommunityWsHarness,
  flushEffects,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
  unmountHook,
} from "../../test/community-ws/test-harness"
import { FOREGROUND_RECONCILE_DEDUP_WINDOW_MS } from "@/lib/community/ws/foreground-reconcile-runs"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { registerReadSurface, releaseReadSurface, submitReadIntent } from "./read-coordinator"

const emptyAttention = { resources: resourceBundleFixture({ viewerId: "u_me" }), scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
const attentionCalls = () => getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/attention"))
const apiFetchMock = () =>
  getCommunityApiFetchMock() as unknown as ReturnType<
    typeof vi.fn<(...args: unknown[]) => Promise<unknown>>
  >

beforeEach(async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  await resetCommunityWsHarness()
})
afterEach(async () => { await cleanupCommunityWsHarness(); vi.unstubAllGlobals() })

describe("community read-state lifecycle reconciliation", () => {
  it("settles admitted reading through its account owner after the WS hook unmounts without old structural fallback", async () => {
    vi.useFakeTimers()
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch-1" })
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "ch-1", serverId: "s1", seq: 1 })
    let releaseRead!: () => void
    const readGate = new Promise<void>(resolve => { releaseRead = resolve })
    apiFetchMock().mockImplementation(async (url: unknown) => {
      if (typeof url === "string" && url.endsWith("/read")) { await readGate; return { changed: true, revision: 1, targetSeq: 1 } }
      if (url === "/api/community/users/me/read-state") {
        expect(canonicalRegistry!.collections.readStates.get("ch-1")).toMatchObject({ lastReadMessageId: "message-1", lastReadSeq: 1, observedRevision: 1 })
        return { revision: 1, readStates: [{ channelId: "ch-1", lastReadMessageId: "message-1", lastReadAt: "2026-08-27T00:00:00.000Z", lastReadSeq: 1 }] }
      }
      if (typeof url === "string" && url.startsWith("/api/community/users/me/attention")) return emptyAttention
      throw new Error(`unexpected API fetch: ${String(url)}`)
    })
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const lease = registerReadSurface(capturedQueryClient, "u_me", { kind: "timeline", channelId: "ch-1" })
    try {
      await act(async () => { await capturedOnMessage!(currentCommunityEventFixture({ type: "community:message.create", profiles: [{ id: "author-1", name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 }], channelId: "ch-1", message: messageResourceFixture({ id: "message-1", channelId: "ch-1", seq: 1, authorId: "author-1", authorName: "Alice", authorAvatarVersion: 0, content: "hello", createdAt: "2026-08-27T00:00:00.000Z" }) })) })
      expect(canonicalRegistry!.collections.messages.get("message-1")?.createdAt).toBe("2026-08-27T00:00:00.000Z")
      await act(async () => {
        expect(submitReadIntent(lease, { kind: "timeline", channelId: "ch-1", messageId: "message-1", seq: 1 })).toBe(true)
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(getCommunityApiFetchMock()).toHaveBeenCalledWith("/api/community/channels/ch-1/read", expect.anything())
      unmountHook()
      await act(async () => { releaseRead(); await vi.advanceTimersByTimeAsync(0) })
      await vi.waitFor(() => expect(canonicalRegistry!.collections.readStates.get("ch-1")?.lastReadSeq).toBe(1))
      await vi.waitFor(() => expect(attentionCalls()).toHaveLength(1))
      expect(canonicalRegistry!.collections.attentionScopes.get("ch-1")).toBeUndefined()
      expect(capturedQueryClient.getQueryData(communityKeys.accountReadStateSnapshot())).toEqual({ revision: 1 })
      expect(
        invalidate.mock.calls.some(([filters]) =>
          [communityKeys.inbox(), communityKeys.dms()].some(
            (key) => JSON.stringify(filters?.queryKey) === JSON.stringify(key),
          ),
        ),
      ).toBe(false)
    } finally { releaseRead(); releaseReadSurface(lease); await vi.advanceTimersByTimeAsync(0) }
  })

  it("waits for initial cold read-state before fetching attention once on first auth", async () => {
    vi.useFakeTimers()
    await mountHook({ viewerUserId: "u_me" })
    act(() => getCapturedRuntime().ws.actions.setPresence("u_me", "offline"))
    let releaseSnapshot!: (value: unknown) => void
    apiFetchMock().mockImplementationOnce(() => new Promise(resolve => { releaseSnapshot = resolve }))
    let outcome!: Promise<unknown>
    act(() => { outcome = Promise.resolve(capturedUseUserWsOptions!.onAuthenticated!()).then(() => null, error => error) })
    try {
      await vi.waitFor(() => expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(1))
      expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_me")).toBe("online")
      expect(attentionCalls()).toHaveLength(0)
      expect(capturedQueryClient.getQueryState(communityKeys.accountReadStateSnapshot())?.fetchStatus).toBe("fetching")
    } finally {
      releaseSnapshot?.({ revision: 1, readStates: [] })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(await outcome).toBeNull()
    }
    expect(attentionCalls()).toHaveLength(1)
    expect(capturedQueryClient.getQueryData(communityKeys.accountReadStateSnapshot())).toEqual({ revision: 1 })
    expect(canonicalRegistry!.collections.readStateClock.get("account")?.revision).toBe(1)
    expect(canonicalRegistry!.collections.readStates.size).toBe(0)
  })

  it.each(["visibilitychange", "pageshow"] as const)("schedules the connected canonical owner on %s", async eventType => {
    vi.useFakeTimers()
    await mountHook()
    flushEffects()
    await act(async () => {
      // Standalone DOM listeners are folded into the unified foreground recovery path;
      // raw DOM events do not duplicate fetches on top of onForeground().
      if (eventType === "visibilitychange") document.dispatchEvent(new Event(eventType))
      else window.dispatchEvent(new PageTransitionEvent(eventType, { persisted: false }))
      await capturedUseUserWsOptions!.onForeground!()
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await vi.waitFor(() => expect(capturedQueryClient.getQueryData(communityKeys.accountReadStateSnapshot())).toEqual({ revision: 0 }))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryState(communityKeys.accountAttention())?.status).toBe("success"))
    expect(attentionCalls()).toHaveLength(1)
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(1)
    expect(canonicalRegistry!.collections.readStateClock.get("account")?.revision).toBe(0)
  })

  it("avoids double-fetching /me/attention on foreground when core lists cover active attention and still repairs revision mismatch", async () => {
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()

    // Test harness mounts active useAccountAttention(); align read-state clock to 0 so revisions match.
    let readStateRevision = 0
    apiFetchMock().mockImplementation(async (path) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/read-state")) {
        return { revision: readStateRevision, readStates: [] }
      }
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) {
        return emptyAttention
      }
      throw new Error(`unexpected API fetch: ${String(path)}`)
    })

    // First foreground aligns clock at revision 0 -> exactly 1 read-state + 1 attention request.
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
    expect(attentionCalls()).toHaveLength(1)

    // Matching revision on next foreground: still exactly 1 read-state + 1 attention request (no double fetch).
    getCommunityApiFetchMock().mockClear()
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
    expect(attentionCalls()).toHaveLength(1)

    // Revision mismatch: read-state advances to revision 2 AFTER attention settles at revision 0 -> repair fetches attention again.
    getCommunityApiFetchMock().mockClear()
    readStateRevision = 2
    let releaseReadState!: (value: unknown) => void
    apiFetchMock().mockImplementation(async (path) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/read-state")) {
        return new Promise((resolve) => { releaseReadState = resolve })
      }
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) {
        return emptyAttention
      }
      throw new Error(`unexpected API fetch: ${String(path)}`)
    })
    let foreground!: void | Promise<void>
    act(() => { foreground = capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(attentionCalls()).toHaveLength(1))
    await vi.waitFor(() => expect(releaseReadState).toBeTypeOf("function"))
    await act(async () => {
      releaseReadState({ revision: readStateRevision, readStates: [] })
      await foreground
    })
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/read-state"))).toHaveLength(1)
    expect(attentionCalls()).toHaveLength(2)
    expect(canonicalRegistry!.collections.readStateClock.get("account")?.revision).toBe(2)
  })

  it("contains a visible read-state failure while healthy attention still converges", async () => {
    vi.useFakeTimers()
    await mountHook()
    flushEffects()
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "c1", seq: 4 })
    apiFetchMock().mockImplementation(async (path) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/read-state")) {
        throw new Error("snapshot unavailable")
      }
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) {
        return emptyAttention
      }
      throw new Error(`unexpected API fetch: ${String(path)}`)
    })
    await act(async () => {
      await capturedUseUserWsOptions!.onForeground!()
      await vi.advanceTimersByTimeAsync(0)
    })
    await vi.waitFor(() => expect(capturedQueryClient.getQueryState(communityKeys.accountReadStateSnapshot())?.error).toMatchObject({ message: "snapshot unavailable" }))
    await vi.waitFor(() => expect(attentionCalls()).toHaveLength(1))
    expect(canonicalRegistry!.collections.attentionScopes.size).toBe(0)
    expect(capturedQueryClient.getQueryState(communityKeys.accountAttention())?.status).toBe("success")
  })

  it("defers initial WS read-state reconciliation to /me/attention while still reconciling reconnects", async () => {
    vi.useFakeTimers()
    await mountHook({ viewerUserId: "u_me", deferInitialReadStateToAttention: true })
    act(() => getCapturedRuntime().ws.actions.setPresence("u_me", "offline"))
    await act(async () => {
      await capturedUseUserWsOptions!.onAuthenticated!()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_me")).toBe("online")
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(0)

    await act(async () => {
      capturedUseUserWsOptions!.onDisconnect?.()
      await capturedUseUserWsOptions!.onAuthenticated!()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/read-state")).toHaveLength(1)
    expect(attentionCalls()).toHaveLength(1)
  })

  it("deduplicates /me/read-state on sync onAuthenticated+onReconnect, reconciles pong reconnects, retries failures, and never bypasses batch-failure recovery", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_me" })
      flushEffects()

      let failReadStateOnce = false
      apiFetchMock().mockImplementation(async (path) => {
        const url = String(path)
        if (url.startsWith("/api/community/users/me/read-state")) {
          if (failReadStateOnce) {
            failReadStateOnce = false
            throw new Error("transient read-state error")
          }
          return { revision: 1, readStates: [] }
        }
        if (url.startsWith("/api/community/users/me/attention")) return emptyAttention
        if (url === "/api/community/users/me/notifications") return []
        if (url === "/api/community/users/u_me/profile") {
          return { id: "u_me", name: "Me", discriminator: "0001", image: null, avatar: null, avatarVersion: 1, aboutMe: "", bannerColor: null, mutualServers: 0, statusEmoji: null, statusText: null, kind: "human" }
        }
        throw new Error(`unexpected API fetch: ${url}`)
      })
      getCommunityApiFetchMock().mockClear()
      const readStateCalls = () =>
        getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/read-state"))

      // 1. Fresh auth.ok reconnect: onAuthenticated() and onReconnect() invoked synchronously back-to-back without awaiting
      await act(async () => {
        capturedUseUserWsOptions!.onDisconnect?.()
        const authTask = capturedUseUserWsOptions!.onAuthenticated!()
        const reconnectTask = capturedUseUserWsOptions!.onReconnect!({ reconnectDurationMs: 0 })
        await Promise.all([authTask, reconnectTask])
      })
      expect(readStateCalls()).toHaveLength(1)

      // 2. Batch-failure recovery within 3s dedup window NEVER skips /me/read-state
      const opId = await deriveCommunityDeliveryOperationId("batch-conflict-read-state")
      const authorProfile = { id: "author-1", name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 }
      const msg1 = {
        type: "community:message.create" as const,
        profiles: [authorProfile],
        channelId: "ch-batch",
        message: messageResourceFixture({ id: "m-b1", channelId: "ch-batch", seq: 1, authorId: "author-1", authorName: "Alice", authorAvatarVersion: 0, content: "one", createdAt: "2026-08-27T00:00:00.000Z" }),
      }
      const msg2 = {
        type: "community:message.create" as const,
        profiles: [authorProfile],
        channelId: "ch-batch",
        message: messageResourceFixture({ id: "m-b2", channelId: "ch-batch", seq: 2, authorId: "author-1", authorName: "Alice", authorAvatarVersion: 0, content: "two", createdAt: "2026-08-27T00:00:01.000Z" }),
      }
      const prep1 = await prepareCommunityDeliveryEvents([msg1])
      const prep2 = await prepareCommunityDeliveryEvents([msg2])
      if (!prep1.ok || !prep2.ok) throw new Error("invalid batch fixture")
      const frame1 = await encodeCommunityBrowserEventBatchForContract({ operationId: opId, prepared: prep1.prepared, contract: BUSINESS_SCHEMA_VERSION })
      const frame2 = await encodeCommunityBrowserEventBatchForContract({ operationId: opId, prepared: prep2.prepared, contract: BUSINESS_SCHEMA_VERSION })
      if (!frame1.ok || !frame2.ok) throw new Error("invalid batch frame")

      await act(async () => {
        await capturedOnMessage!(frame1.batch)
        await capturedOnMessage!(frame2.batch)
        await vi.advanceTimersByTimeAsync(0)
      })
      await vi.waitFor(() => expect(readStateCalls()).toHaveLength(2))

      // 3. Retained-socket pong reconnect (no onDisconnect, no onAuthenticated) after dedup window elapses -> fetches /me/read-state once
      getCommunityApiFetchMock().mockClear()
      vi.advanceTimersByTime(FOREGROUND_RECONCILE_DEDUP_WINDOW_MS + 1)
      await act(async () => {
        await capturedUseUserWsOptions!.onReconnect!({ reconnectDurationMs: 0 })
      })
      expect(readStateCalls()).toHaveLength(1)

      // 4. Failed onAuthenticated read-state is not cached -> subsequent onReconnect retries /me/read-state
      getCommunityApiFetchMock().mockClear()
      failReadStateOnce = true
      await act(async () => {
        capturedUseUserWsOptions!.onDisconnect?.()
        await Promise.resolve(capturedUseUserWsOptions!.onAuthenticated!()).catch(() => undefined)
        await capturedUseUserWsOptions!.onReconnect!({ reconnectDurationMs: 0 })
      })
      expect(readStateCalls()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

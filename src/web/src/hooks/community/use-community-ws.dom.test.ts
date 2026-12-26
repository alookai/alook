import { getCapturedRuntime, getCommunityApiFetchMock } from "../../test/community-ws/test-harness"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { act, fireEvent } from "@/test/react-dom-harness"
import { ANALYTICS_CONSENT_CHANGE_EVENT } from "@/lib/analytics-consent"
import * as funnel from "@/lib/community/funnel-analytics"
import { QueryObserver } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
/**
 * Root Community WebSocket boundary and transport-ownership tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  capturedConnectionStateChange,
  capturedOnMessage,
  capturedOnReconnect,
  capturedQueryClient,
  capturedUseUserWsOptions,
  cleanupCommunityWsHarness,
  flushEffects,
  getStableReconnectNow,
  getStableSend,
  mountHook,
  mountAdditionalHook,
  resetCommunityWsHarness,
  resetHookInstance,
  setStableSend,
  useUserWsCallCount,
} from "../../test/community-ws/test-harness"
import {
  COMMUNITY_WS_FAILED_AFTER_MS,
} from "@/lib/community/ws/connection-status"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_RUNTIME_RESYNC_EVENT, communityBrowserEventBatchType, deriveCommunityDeliveryOperationId, encodeCommunityBrowserEventBatch, prepareCommunityDeliveryEvents } from "@alook/shared"
import * as schemaLifecycle from "@/lib/business-schema-lifecycle"
import { currentCommunityEventFixture, machineResourceFixture } from "@/test/community-resource-fixtures"
import type { CommunityMachineUpdated } from "@alook/shared"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

describe("useCommunityWs — non-community events bail", () => {
  it("rejects an old v3 batch and admits a current encoded batch", async () => {
    await mountHook()

    const setSpy = vi.spyOn(capturedQueryClient, "setQueryData")
    const events = [{ type: "community:presence.update", userId: "peer", online: true }]
    const prepared = await prepareCommunityDeliveryEvents(events)
    if (!prepared.ok) throw new Error("invalid presence fixture")
    const encoded = await encodeCommunityBrowserEventBatch({ operationDigest: prepared.prepared.digest, operationId: await deriveCommunityDeliveryOperationId("current-presence"),
      events })
    if (!encoded.ok) throw new Error("invalid current fixture")
    expect(encoded.batch.type).toBe(communityBrowserEventBatchType())
    await capturedOnMessage!({ ...encoded.batch, type: "community:events.batch.v3" })
    expect(setSpy).not.toHaveBeenCalled()
    expect(getCapturedRuntime().ws.get().presenceByUserId.has("peer")).toBe(false)
    await capturedOnMessage!(encoded.batch)
    await vi.waitFor(() => expect(getCapturedRuntime().ws.get().presenceByUserId.get("peer")).toBe("online"))


  })
  it("drops malformed current resources without requesting a document upgrade", async () => {
    await mountHook()
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const messages = [...registry.collections.messages.values()]
    const setSpy = vi.spyOn(capturedQueryClient, "setQueryData")
    await capturedOnMessage!({ type: "community:message.create", schemaVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", message: { id: "partial" } })
    await capturedOnMessage!({ type: communityBrowserEventBatchType(), schemaVersion: BUSINESS_SCHEMA_VERSION, events: [] })
    expect([...registry.collections.messages.values()]).toEqual(messages)
    expect(registry.collections.messages.has("partial")).toBe(false)
    expect(setSpy).not.toHaveBeenCalled()
    expect(upgrade).not.toHaveBeenCalled()
    upgrade.mockRestore()
  })
  it("rejects non-community and unknown community-prefixed events", async () => {
    await mountHook()
    const setSpy = vi.spyOn(capturedQueryClient, "setQueryData")
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedOnMessage!({ type: "task.updated", taskId: "t_1" })
    capturedOnMessage!({ type: "community:unknown", serverId: "srv_1" })
    expect(setSpy).not.toHaveBeenCalled()
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

describe("useCommunityWs — public helper contracts", () => {
  it("disables cached transport until account confirmation and retains that owner through later network failure", async () => {
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    let viewer: string | undefined
    registry.bindAuthentication(() => viewer, async () => {})
    await mountHook({ viewerUserId: "u_me" })
    expect(capturedUseUserWsOptions?.viewerUserId).toBeNull()
    await act(async () => { viewer = "u_me"; registry.confirmAuthentication() })
    expect(capturedUseUserWsOptions?.viewerUserId).toBe("u_me")
    viewer = undefined
    await mountHook({ viewerUserId: "u_me" })
    expect(capturedUseUserWsOptions?.viewerUserId).toBe("u_me")
  })
  it.each(["background", "window"] as const)("cancels the real message repair when the root sees %s retirement", async (reason) => {
    await mountHook()
    const key = communityKeys.channelMessages("root-repair")
    capturedQueryClient.setQueryData(key, {
      pages: [{ messages: [{ id: "kept", seq: 2 }], latestSeq: 2 }], pageParams: [{ mode: "newest" }],
    })
    const observer = new QueryObserver(capturedQueryClient, { queryKey: key, queryFn: async () => undefined, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    const before = capturedQueryClient.getQueryData(key)
    const api = getCommunityApiFetchMock() as unknown as ReturnType<
      typeof vi.fn<(...args: unknown[]) => Promise<unknown>>
    >
    const original = api.getMockImplementation()!
    let signal: AbortSignal | undefined
    let release!: (value: unknown) => void
    api.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).includes("/root-repair/messages")) {
        signal = (args[1] as { signal: AbortSignal }).signal
        return new Promise((resolve) => { release = resolve })
      }
      return original(...args)
    })
    try {
      const result = reconcileFocusedMessageQueries(capturedQueryClient, "channel", "root-repair")
      await vi.waitFor(() => expect(signal).toBeDefined())
      await act(async () => {
        if (reason === "background") capturedConnectionStateChange!("suspended")
        else unsubscribe()
        await result
      })
      expect(signal?.aborted).toBe(true)
      release({ messages: [{ id: "late", seq: 3 }], latestSeq: 3 })
      await act(async () => { await Promise.resolve() })
      expect(capturedQueryClient.getQueryData(key)).toBe(before)
    } finally { api.mockImplementation(original); unsubscribe() }
  })

  it("returns void after mounting the single root transport", async () => {
    expect(await mountHook({ viewerUserId: "u_viewer" })).toBeUndefined()
  })

  it("free subscription helpers preserve primary, secondary, and DM slots", async () => {
    const {
      communityWsClaimSecondaryChannel,
      communityWsReleaseSecondaryChannel,
      communityWsSubscribe,
      communityWsUnsubscribe,
    } = await import("./use-community-ws")
    const { useCommunityStore } = await import("@/stores/community")
    const target = { channelId: "ch_contract", dmConversationId: "dm_contract" }

    communityWsSubscribe(getCapturedRuntime(), target)
    expect(getCapturedRuntime().ui.get().subscription).toEqual(target)

    const owner = Symbol("split")
    communityWsClaimSecondaryChannel(getCapturedRuntime(), owner, "ch_parent")
    expect(getCapturedRuntime().ui.get().subscription).toEqual({
      ...target,
      secondaryChannelId: "ch_parent",
    })

    communityWsReleaseSecondaryChannel(getCapturedRuntime(), owner)
    expect(getCapturedRuntime().ui.get().subscription).toEqual(target)

    communityWsUnsubscribe(getCapturedRuntime())
    expect(getCapturedRuntime().ui.get().subscription.channelId).toBeUndefined()
    expect(getCapturedRuntime().ui.get().subscription.secondaryChannelId).toBeUndefined()
    expect(getCapturedRuntime().ui.get().subscription.dmConversationId).toBeUndefined()
  })

  it("ends a typing burst, resets the throttle, and permits an immediate fresh start", async () => {
    const { communityWsEndTyping, communityWsSendTyping } = await import("./use-community-ws")
    const target = { channelId: "ch_typing_contract" }

    communityWsSendTyping(getCapturedRuntime(), target)
    expect(getStableSend()).not.toHaveBeenCalled()

    await mountHook()
    flushEffects()
    const send = getStableSend()
    communityWsEndTyping(getCapturedRuntime(), target)
    expect(send).not.toHaveBeenCalled()
    communityWsSendTyping(getCapturedRuntime(), target)
    communityWsSendTyping(getCapturedRuntime(), target)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenNthCalledWith(1, {
      type: "community:typing.start",
      channelId: "ch_typing_contract",
    })

    communityWsEndTyping(getCapturedRuntime(), target)
    communityWsSendTyping(getCapturedRuntime(), target)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenNthCalledWith(2, {
      type: "community:typing.stop",
      channelId: "ch_typing_contract",
    })
    expect(send).toHaveBeenNthCalledWith(3, {
      type: "community:typing.start",
      channelId: "ch_typing_contract",
    })
  })

  it("sends one interrupt frame through the mounted authenticated transport", async () => {
    const { communityWsInterruptAgent } = await import("./use-community-ws")

    communityWsInterruptAgent(getCapturedRuntime(), "bot_1")
    expect(getStableSend()).not.toHaveBeenCalled()

    await mountHook()
    flushEffects()
    communityWsInterruptAgent(getCapturedRuntime(), "bot_1")

    expect(getStableSend()).toHaveBeenCalledOnce()
    expect(getStableSend()).toHaveBeenCalledWith({
      type: "agent:interrupt",
      agentId: "bot_1",
    })
  })
})

describe("useCommunityWs — connection status publication", () => {
  it("keeps cold start non-blocking and publishes only authenticated replacement outages", async () => {
    vi.useFakeTimers()
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    await mountHook()
    flushEffects()

    capturedConnectionStateChange!("reconnecting")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS * 2)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")

    capturedConnectionStateChange!("authenticated")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")

    capturedConnectionStateChange!("reconnecting")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("reconnecting")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("failed")

    getCapturedRuntime().ws.get().reconnectNow()
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("reconnecting")
    expect(getStableReconnectNow()).toHaveBeenCalledOnce()

    capturedConnectionStateChange!("authenticated")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")
  })

  it("suspends an authenticated outage timer and re-arms on the next visible replacement", async () => {
    vi.useFakeTimers()
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    await mountHook()
    flushEffects()

    capturedConnectionStateChange!("reconnecting")
    capturedConnectionStateChange!("authenticated")
    capturedConnectionStateChange!("reconnecting")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS - 1)
    capturedConnectionStateChange!("suspended")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")

    capturedConnectionStateChange!("reconnecting")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("reconnecting")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("failed")
  })

  it("keeps resume validation quiet until transport failure and clears recovery once", async () => {
    vi.useFakeTimers()
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    await mountHook()
    flushEffects()

    capturedConnectionStateChange!("reconnecting")
    capturedConnectionStateChange!("authenticated")
    capturedConnectionStateChange!("suspended")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS + 1)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")

    capturedConnectionStateChange!("authenticated")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")

    capturedConnectionStateChange!("reconnecting")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("reconnecting")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("failed")

    capturedConnectionStateChange!("authenticated")
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")
    vi.advanceTimersByTime(COMMUNITY_WS_FAILED_AFTER_MS)
    expect(getCapturedRuntime().ws.get().connectionStatus).toBe("connected")
  })
})

describe("useCommunityWs — double-mount detection", () => {
  it("owns exactly one useUserWs call for one hook mount", async () => {
    await mountHook()

    expect(useUserWsCallCount).toBe(1)
    expect(capturedOnMessage).not.toBeNull()
    expect(capturedOnReconnect).not.toBeNull()
    expect(capturedUseUserWsOptions).not.toHaveProperty("capabilities")
  })

  it("emits console.warn when a second instance mounts with a different send", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => { })
    try {
      // First mount publishes the current stable `send` into activeSend.
      await mountHook()
      flushEffects()
      // Simulate a second, independent hook site returning a different `send`
      // by swapping the shared stub before the second mount.
      setStableSend(vi.fn())
      // Reset ref counters so the shim hands out fresh refs (mimics a second
      // hook site — not a re-render of the first).
      await mountAdditionalHook()
      flushEffects()
      expect(
        warnSpy.mock.calls.some((c) =>
          typeof c[0] === "string" && c[0].includes("Multiple instances"),
        ),
      ).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("does NOT warn on a normal re-render (same send identity)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => { })
    try {
      await mountHook()
      flushEffects()
      // Re-mount with the SAME stableSend — should be a no-op for the guard.
      await mountHook()
      flushEffects()
      expect(
        warnSpy.mock.calls.some((c) =>
          typeof c[0] === "string" && c[0].includes("Multiple instances"),
        ),
      ).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

it("requests pending conversion events and inviter joins on current-account authentication and consent changes", async () => {
  const connected = vi.spyOn(funnel, "drainCommunityFunnelEvents").mockResolvedValue(undefined)
  const joined = vi.spyOn(funnel, "drainInvitedHumanJoined").mockResolvedValue(undefined)
  await mountHook({ viewerUserId: "u_me" })
  await act(async () => { await capturedUseUserWsOptions?.onAuthenticated?.() })
  expect(joined).toHaveBeenCalledWith(getCapturedRuntime().lifecycle)
  expect(connected).toHaveBeenCalledExactlyOnceWith(getCapturedRuntime().lifecycle)
  const before = joined.mock.calls.length
  fireEvent(window, new Event(ANALYTICS_CONSENT_CHANGE_EVENT))
  expect(joined).toHaveBeenCalledTimes(before + 1)
  expect(joined).toHaveBeenLastCalledWith(getCapturedRuntime().lifecycle)
  expect(connected).toHaveBeenCalledTimes(2)
  expect(connected).toHaveBeenLastCalledWith(getCapturedRuntime().lifecycle)
})

it.each([false, true])("drains the full machine transition without draining steady metadata; batch=%s", async batch => {
  await mountHook({ viewerUserId: "u_me" })
  const connected = vi.spyOn(funnel, "drainCommunityFunnelEvents").mockResolvedValue(undefined)
  const joined = vi.spyOn(funnel, "drainInvitedHumanJoined").mockResolvedValue(undefined)
  const machine = machineResourceFixture({ id: "machine-transition", status: "offline", daemonVersion: "0.1.62" })
  capturedQueryClient.setQueryData(communityKeys.machines(), { machines: [machine], complete: true, observed: true })
  let sequence = 0
  const deliver = async (event: CommunityMachineUpdated) => {
    if (!batch) return await capturedOnMessage!(currentCommunityEventFixture(event))
    const prepared = await prepareCommunityDeliveryEvents([event])
    if (!prepared.ok) throw new Error("invalid machine fixture")
    const encoded = await encodeCommunityBrowserEventBatch({ operationDigest: prepared.prepared.digest, operationId: await deriveCommunityDeliveryOperationId(`machine-transition-${++sequence}`), events: [event] })
    if (!encoded.ok) throw new Error("invalid machine batch")
    await capturedOnMessage!(encoded.batch)
  }
  try {
    const online = { ...machine, status: "online" as const, daemonVersion: "0.1.63" }
    await act(async () => { await deliver({ type: "community:machine.updated", machine: online }) })
    expect(connected).toHaveBeenCalledOnce()
    expect(joined).toHaveBeenCalledExactlyOnceWith(getCapturedRuntime().lifecycle)
    await act(async () => { await deliver({ type: "community:machine.updated", machine: { ...online, hostname: "renamed" } }) })
    expect(connected).toHaveBeenCalledOnce()
    expect(joined).toHaveBeenCalledOnce()
    await act(async () => { await capturedOnMessage!(currentCommunityEventFixture({ type: "community:machine.status", machineId: machine.id, status: "offline", lastSeenAt: "2026-11-02T00:00:00.000Z" })) })
    expect(connected).toHaveBeenCalledTimes(2)
    expect(joined).toHaveBeenCalledTimes(2)
  } finally {
    connected.mockRestore()
    joined.mockRestore()
  }
})

it("qualifies overlapping full machine updates at their serialized accepted row", async () => {
  await mountHook({ viewerUserId: "u_me" })
  const machine = machineResourceFixture({ id: "overlap-machine", status: "offline", daemonVersion: "0.1.62" })
  capturedQueryClient.setQueryData(communityKeys.machines(), { machines: [machine], complete: true, observed: true })
  const query = capturedQueryClient.getQueryCache().find({ queryKey: communityKeys.machines(), exact: true })!
  expect(query).toBeDefined()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const cancel = vi.spyOn(query, "cancel").mockReturnValue(held)
  const connected = vi.spyOn(funnel, "drainCommunityFunnelEvents").mockResolvedValue(undefined)
  const joined = vi.spyOn(funnel, "drainInvitedHumanJoined").mockResolvedValue(undefined)
  const pending: Promise<unknown>[] = []
  try {
    const online = { ...machine, status: "online" as const, daemonVersion: "0.1.63" }
    await act(async () => {
      pending.push(Promise.resolve(capturedOnMessage!(currentCommunityEventFixture({ type: "community:machine.updated", machine: online }))))
      pending.push(Promise.resolve(capturedOnMessage!(currentCommunityEventFixture({ type: "community:machine.updated", machine: { ...online, hostname: "second metadata" } }))))
      await Promise.resolve()
      expect(capturedQueryClient.getQueryData(communityKeys.machines())).toMatchObject({ machines: [{ status: "offline", daemonVersion: "0.1.62" }] })
      release()
      await Promise.all(pending)
    })
    expect(connected).toHaveBeenCalledOnce()
    expect(joined).toHaveBeenCalledOnce()
    expect(capturedQueryClient.getQueryData(communityKeys.machines())).toMatchObject({ machines: [{ hostname: "second metadata", status: "online", daemonVersion: "0.1.63" }] })
  } finally {
    release()
    await Promise.allSettled(pending)
    cancel.mockRestore()
    connected.mockRestore()
    joined.mockRestore()
  }
})

it("stops draining funnel-events on human messages and repeated bot replies while keeping first owned-bot reply trigger reliable", async () => {
  await mountHook({ viewerUserId: "u_me" })
  let nextResult = false
  const connected = vi.spyOn(funnel, "drainCommunityFunnelEvents").mockImplementation((_lc, opts) => {
    opts?.onResult?.(nextResult)
    return Promise.resolve()
  })
  const joined = vi.spyOn(funnel, "drainInvitedHumanJoined").mockResolvedValue(undefined)
  try {
    const makeMessageEvent = (
      id: string,
      authorId: string,
      kind: "human" | "bot",
      ownerUserId: string | null,
      overrides?: Record<string, unknown>,
      extraProfiles: Array<{ id: string; name: string; discriminator: string; avatar: null; avatarVersion: number; kind: "human" | "bot"; ownerUserId: string | null }> = [],
    ) =>
      currentCommunityEventFixture({
        type: "community:message.create",
        channelId: "ch_funnel",
        message: {
          id,
          channelId: "ch_funnel",
          seq: 1,
          authorId,
          authorName: authorId,
          authorAvatar: null,
          authorAvatarVersion: 0,
          createdAt: "2026-12-13T00:00:00.000Z",
          type: "chat",
          content: "hello",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          ...overrides,
        },
        profiles: [
          { id: authorId, name: authorId, discriminator: "0001", avatar: null, avatarVersion: 0, kind, ownerUserId },
          ...extraProfiles,
        ],
      })

    // 1. Human messages never trigger either funnel drain.
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m1", "u_other", "human", null)) })
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m2", "u_me", "human", null)) })
    expect(connected).not.toHaveBeenCalled()
    expect(joined).not.toHaveBeenCalled()

    // 2. Another user's bot message never triggers either funnel drain.
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m3", "bot_foreign", "bot", "u_other")) })
    expect(connected).not.toHaveBeenCalled()
    expect(joined).not.toHaveBeenCalled()

    // 3. Non-qualifying owned-bot messages (system / interactive request card) do NOT drain or latch.
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m_sys", "bot_mine", "bot", "u_me", { type: "system" })) })
    await act(async () => {
      await capturedOnMessage!(makeMessageEvent("m_card", "bot_mine", "bot", "u_me", {
        approval: {
          friendshipId: "fr_1",
          status: "pending",
          waitingOn: "you",
          otherProfile: { id: "u_other", name: "Other", discriminator: "0002", image: null, avatarVersion: 0 },
          botProfile: { id: "bot_mine", name: "bot_mine", discriminator: "0001", image: null, avatarVersion: 0 },
        },
      }, [
        { id: "u_other", name: "Other", discriminator: "0002", avatar: null, avatarVersion: 0, kind: "human", ownerUserId: null },
      ]))
    })
    expect(connected).not.toHaveBeenCalled()

    // 4. Transient drain failure on first qualifying reply does NOT latch — next reply retries.
    nextResult = false
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m4_fail", "bot_mine", "bot", "u_me")) })
    expect(connected).toHaveBeenCalledTimes(1)
    expect(joined).not.toHaveBeenCalled()

    // 5. Retry succeeds and latches once HTTP drain reports succeeded=true.
    nextResult = true
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m4_ok", "bot_mine", "bot", "u_me")) })
    expect(connected).toHaveBeenCalledTimes(2)
    expect(joined).not.toHaveBeenCalled()

    // 6. Subsequent replies from viewer's own bot do NOT drain again in steady state.
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m5", "bot_mine", "bot", "u_me")) })
    await act(async () => { await capturedOnMessage!(makeMessageEvent("m6", "bot_mine", "bot", "u_me")) })
    expect(connected).toHaveBeenCalledTimes(2)
    expect(joined).not.toHaveBeenCalled()
  } finally {
    connected.mockRestore()
    joined.mockRestore()
  }
})

it("sends community:bot.runtime_resync on <45s foreground resume while authenticated", async () => {
  await mountHook({ viewerUserId: "u_me" })
  const send = getStableSend()
  send.mockClear()

  // Before authentication, foreground resume does not emit runtime_resync
  await act(async () => { await capturedUseUserWsOptions?.onForeground?.() })
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT }))

  // After authentication, <45s foreground resume sends runtime_resync; >=45s long-suspend (willReconnect) skips it
  await act(async () => { capturedUseUserWsOptions?.onAuthenticated?.() })
  send.mockClear()
  await act(async () => { await capturedUseUserWsOptions?.onForeground?.({ willReconnect: true }) })
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT }))

  await act(async () => { await capturedUseUserWsOptions?.onForeground?.() })
  expect(send).toHaveBeenCalledWith({
    type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanupHarness,
  createConnectedMachineDO,
  mockD1Batch,
  mockGetBotBinding,
  mockGetFriendUserIds,
  mockGetProfile,
  mockStubFetch,
  mockWithD1Retry,
  readStubFetchBodies,
  readStubFetchCalls,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import { MachineTelemetryCache } from "./telemetry-cache"

const BOT_BINDING = { machineId: "cm_1", runtime: "codex-cli" }
const IDLE_PROFILE = { statusEmoji: "💤", statusText: "Idle" }
const WORKING_PROFILE = { statusEmoji: "⚡", statusText: "Working on it" }

function expectProfileUpsert(
  botId: string,
  profile: { statusEmoji: string | null; statusText: string | null },
  machineId = "cm_1",
) {
  expect(mockD1Batch).toHaveBeenCalled()
  const statements = mockD1Batch.mock.calls[mockD1Batch.mock.calls.length - 1]![0] as Array<{
    sql: string
    values: unknown[]
  }>
  expect(statements).toContainEqual(expect.objectContaining({
    sql: expect.stringContaining("is_active = 1"),
    values: [botId, profile.statusEmoji, profile.statusText ?? "", botId, machineId, machineId],
  }))
}

describe("WebSocketDurableObject — machine-telemetry lifecycle fencing", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("fences stale in-flight getBotBinding/getProfile reads behind per-agent invalidation generation", async () => {
    const { durable, ws } = createConnectedMachineDO()
    let resolveStaleBinding!: (
      value: { machineId: string; runtime: string; isActive?: boolean } | null,
    ) => void
    mockGetBotBinding.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStaleBinding = resolve
    }))
    mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
    mockGetFriendUserIds.mockResolvedValue([])

    // 1. In-flight agent_activity(idle) starts D1 getBotBinding read while bot is still inactive.
    const staleAct = sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-race",
      state: "idle",
    })
    await Promise.resolve()
    await Promise.resolve()

    // 2. While D1 read is in flight, /push bot:added invalidates telemetryCache for bot-race.
    const pushResp = await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "bot:added", botId: "bot-race" }),
    }))
    expect(pushResp.status).toBe(200)

    // 3. Stale D1 read finally resolves with isActive: false -> MUST NOT populate cache OR emit
    // stale upsert_bot(online: false, state: "offline")!
    mockStubFetch.mockClear()
    resolveStaleBinding({ ...BOT_BINDING, isActive: false })
    await staleAct
    expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])

    // 4. Subsequent agent_activity(running) must bypass cache, re-read D1 (isActive: true), and go online.
    mockStubFetch.mockClear()
    mockGetBotBinding.mockResolvedValueOnce({ ...BOT_BINDING, isActive: true })
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-race",
      state: "running",
    })
    expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
    const runtimeBodies = await readStubFetchBodies<{
      op?: string
      botId?: string
      online?: boolean
      state?: string
    }>("/owned-bot-runtime")
    expect(runtimeBodies).toContainEqual(expect.objectContaining({
      op: "upsert_bot",
      botId: "bot-race",
      online: true,
      state: "working",
    }))

    // 5. !hasTelemetry running frame against a deactivated bot (D1 is_active=1 guard returns
    // meta.changes: 0) does NOT broadcast STATUS_UPDATE or cache the rejected preset.
    mockStubFetch.mockClear()
    mockD1Batch.mockResolvedValueOnce([{ success: true, meta: { changes: 0 } }])
    mockGetBotBinding.mockResolvedValueOnce({ ...BOT_BINDING, isActive: true })
    mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-deact-race",
      state: "running",
    })
    expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)

    // 6. In-flight getBotBinding returning stale isActive: true across /push(bot:removed)
    // must NOT write D1, broadcast status, or emit stale upsert_bot(working).
    let resolveRemovedBinding!: (
      value: { machineId: string; runtime: string; isActive?: boolean } | null,
    ) => void
    mockGetBotBinding.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRemovedBinding = resolve
    }))
    mockD1Batch.mockClear()
    mockStubFetch.mockClear()
    const removedRace = sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-rm-race",
      state: "running",
    })
    await Promise.resolve()
    await Promise.resolve()
    await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "bot:removed", botId: "bot-rm-race" }),
    }))
    mockStubFetch.mockClear()
    resolveRemovedBinding({ ...BOT_BINDING, isActive: true })
    await removedRace
    expect(mockD1Batch).not.toHaveBeenCalled()
    expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
    expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])

    // 7. Non-lifecycle /push(bot:updated) during an in-flight agent_activity(idle) read must NOT
    // drop the terminal idle frame: it still writes Idle to D1, broadcasts STATUS_UPDATE, and
    // sends upsert_bot(idle), while still preventing the stale binding read from poisoning cache.
    let resolveUpdatedBinding!: (
      value: { machineId: string; runtime: string; isActive?: boolean } | null,
    ) => void
    mockGetBotBinding.mockImplementationOnce(() => new Promise((resolve) => {
      resolveUpdatedBinding = resolve
    }))
    mockGetProfile.mockResolvedValueOnce(WORKING_PROFILE)
    mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
    mockD1Batch.mockClear()
    mockStubFetch.mockClear()
    const idleDuringUpdate = sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-upd-race",
      state: "idle",
    })
    await Promise.resolve()
    await Promise.resolve()
    await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "bot:updated", botId: "bot-upd-race" }),
    }))
    mockStubFetch.mockClear()
    resolveUpdatedBinding({ ...BOT_BINDING, isActive: true })
    await idleDuringUpdate
    expectProfileUpsert("bot-upd-race", IDLE_PROFILE)
    expect(await readStubFetchBodies("/community-broadcast")).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-upd-race",
      ...IDLE_PROFILE,
    }))
    expect(await readStubFetchBodies("/owned-bot-runtime")).toContainEqual(expect.objectContaining({
      op: "upsert_bot",
      botId: "bot-upd-race",
      online: true,
      state: "idle",
    }))
    // Stale binding was NOT cached across bot:updated, so next frame re-reads D1.
    const bindingCallsBeforeNext = mockGetBotBinding.mock.calls.length
    mockGetBotBinding.mockResolvedValueOnce({ ...BOT_BINDING, isActive: true })
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-upd-race",
      state: "idle",
    })
    expect(mockGetBotBinding).toHaveBeenCalledTimes(bindingCallsBeforeNext + 1)
  })

  it("enforces MachineTelemetryCache generation fencing across setBotProfile, clear(), and cap rollover", () => {
    const cache = new MachineTelemetryCache({ maxEntries: 2 })
    cache.setBotBinding("m1", "a1", {
      machineId: "m1",
      runtime: "codex-cli",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: true,
      allowRemoteMachines: false,
      machineTimeZone: null,
    })
    cache.setBotProfile("a1", {
      userId: "a1",
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
    })
    const genBefore = cache.getAgentGeneration("a1")
    cache.invalidateAgent("a1")
    cache.setBotProfile("a1", {
      userId: "a1",
      aboutMe: "",
      bannerColor: null,
      statusEmoji: "⚡",
      statusText: "Working",
    }, 1_000, genBefore)
    expect(cache.getBotProfile("a1", 1_000).hit).toBe(false)
    cache.invalidateAgent("a2")
    cache.invalidateAgent("a3") // exceeds maxEntries: 2 -> bumps clearSeq, NOT lifecycleClearSeq
    expect(cache.getAgentGeneration("a1")).toBeGreaterThan(genBefore)
    expect(cache.getAgentLifecycleGeneration("a1")).toBe(0)

    // Lifecycle cap rollover advances lifecycleClearSeq monotonically so eviction never regresses 1 -> 0.
    cache.invalidateAgent("l1", { lifecycle: true })
    const l1Gen = cache.getAgentLifecycleGeneration("l1")
    expect(l1Gen).toBeGreaterThan(0)
    cache.invalidateAgent("l2", { lifecycle: true })
    cache.invalidateAgent("l3", { lifecycle: true })
    expect(cache.getAgentLifecycleGeneration("l1")).toBeGreaterThan(l1Gen)

    const genAfterCap = cache.getAgentGeneration("a3")
    cache.clear()
    expect(cache.getAgentGeneration("a3")).toBeGreaterThan(genAfterCap)
    expect(cache.getAgentLifecycleGeneration("a1")).toBeGreaterThan(0)
  })

  it("skips D1 retry batch and suppresses broadcasts after offline transition", async () => {
    // 1. Late DB.batch completion after latestOfflineSeq advanced must NOT broadcast or cache preset.
    {
      const { durable: offlineDo, ws: offlineWs, getWebSockets } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValueOnce({ ...BOT_BINDING, isActive: true })
      mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      let resolveBatch!: (value: Array<{ success: boolean; meta: { changes: number } }>) => void
      mockD1Batch.mockImplementationOnce(() => new Promise((resolve) => {
        resolveBatch = resolve
      }))
      mockStubFetch.mockClear()
      const lateAct = sendWsJson(offlineDo, offlineWs, {
        type: "agent_activity",
        agentId: "bot-late-batch",
        state: "running",
      })
      await vi.waitFor(() => expect(resolveBatch).toBeDefined())
      getWebSockets.mockReturnValue([])
      const closePromise = offlineDo.webSocketClose(offlineWs as never, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()
      mockStubFetch.mockClear()
      resolveBatch([{ success: true, meta: { changes: 1 } }])
      await lateAct
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
      expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])
      await closePromise
    }

    // 2. Retry callback inside withD1Retry bails early without calling DB.batch when offline/invalidated.
    {
      const { durable: retryDo, ws: retryWs, getWebSockets } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValueOnce({ ...BOT_BINDING, isActive: true })
      mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockD1Batch.mockClear()
      let releaseRetry!: () => void
      mockWithD1Retry.mockImplementationOnce(async (fn: () => Promise<unknown>) => {
        await new Promise<void>((resolve) => { releaseRetry = resolve })
        return fn()
      })
      const retryAct = sendWsJson(retryDo, retryWs, {
        type: "agent_activity",
        agentId: "bot-retry-bail",
        state: "running",
      })
      await vi.waitFor(() => expect(releaseRetry).toBeTypeOf("function"))
      getWebSockets.mockReturnValue([])
      const closePromise = retryDo.webSocketClose(retryWs as never, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()
      mockStubFetch.mockClear()
      releaseRetry()
      await retryAct
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
      await closePromise
    }
  })

  it("maps only starting and running mainActivityState to working while stopping maps to idle", async () => {
    const { durable, ws } = createConnectedMachineDO()
    mockGetBotBinding.mockResolvedValue({ ...BOT_BINDING, isActive: true })
    mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
    mockGetFriendUserIds.mockResolvedValue([])

    const sendState = async (state: "idle" | "starting" | "running" | "stopping") => {
      mockStubFetch.mockClear()
      await sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot-state-map", state })
      return readStubFetchBodies<{ op?: string; state?: string }>("/owned-bot-runtime")
    }

    expect(await sendState("starting")).toEqual([expect.objectContaining({ op: "upsert_bot", state: "working" })])
    expect(await sendState("stopping")).toEqual([expect.objectContaining({ op: "upsert_bot", state: "idle" })])
    // Stopping must also broadcast the idle preset (never active "🌙 Wrapping up").
    const stoppingBroadcasts = await readStubFetchBodies<{
      event?: { type?: string; statusEmoji?: string; statusText?: string }
    }>("/community-broadcast")
    expect(stoppingBroadcasts.some((b) => b.event?.statusText === "Wrapping up")).toBe(false)
    expect(await sendState("running")).toEqual([expect.objectContaining({ op: "upsert_bot", state: "working" })])
    expect(await sendState("idle")).toEqual([expect.objectContaining({ op: "upsert_bot", state: "idle" })])
  })
})

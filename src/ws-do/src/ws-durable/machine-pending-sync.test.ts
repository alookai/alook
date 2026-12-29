import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanupHarness,
  createConnectedMachineDO,
  createMachineDO,
  createMachineSocket,
  makeMachineTransition,
  makeReadyFrame,
  mockClearBotActivityPresetsOnDisconnect,
  mockCreateDb,
  mockD1Batch,
  mockFindCredentialByHash,
  mockGetBotBinding,
  mockGetFriendUserIds,
  mockGetMachineByIdForUser,
  mockGetProfile,
  mockListBotsForMachine,
  mockListServerIdsForUser,
  mockListVisibleServerIdsForBot,
  mockMarkMachineOffline,
  mockReconcileBotActivityFromRunningAgents,
  mockRecordBotModelObservation,
  mockStubFetch,
  mockTouchMachineHeartbeat,
  mockUpsertMachineByMachineId,
  readStubFetchBodies,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import {
  ACTIVE_CLAUDE_BINDING,
  closeWs,
  expectNoMachineKeys,
  expectStatusUpdate,
  flushMicrotasks,
  HANDLE_KEY,
  IDENTITY_KEY,
  IDLE_STATUS,
  interceptStoragePut,
  makeBotRecord,
  makeCredentialRecord,
  makeOfflineRow,
  makeOnlineRow,
  mockBroadcastStatus503,
  mockGate,
  mockOnlineHeartbeat,
  NULL_STATUS,
  okJsonResponse,
  PENDING_SYNC_KEY,
  postForceClose,
  postPushEvent,
  readStatusUpdates,
  sendAgentActivity,
  setupHeartbeatRace,
  setupReadyRace,
  WORKING_STATUS,
} from "../__mocks__/ws-durable-fixtures"

function raceReadyResult(overrides: Record<string, unknown> = {}) {
  return makeMachineTransition({
    machine: {
      id: "cm_1",
      userId: "u_1",
      status: "online",
      lastSeenAt: "2026-12-28T17:00:00.000Z",
      daemonVersion: "0.2.0",
    },
    priorStatus: "offline",
    priorDaemonVersion: "0.1.0",
    ...overrides,
  })
}

function mockReadyOnline(lastSeenAt: string, priorStatus: "online" | "offline" = "offline") {
  mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
    machine: { id: "cm_1", status: "online", lastSeenAt },
    priorStatus,
  }))
}

function clearBotEntry(botUserId: string) {
  return { botUserId, ...NULL_STATUS }
}

function reconciledIdleEntry(botUserId: string) {
  return { botUserId, ...IDLE_STATUS }
}

const PRESERVE_EXISTING_FLAGS = {
  preserveExistingClones: true,
  preserveExistingContextUsage: true,
}

const PRESERVE_IDLE_FLAGS = {
  preserveExistingClones: "idle_only",
  preserveExistingContextUsage: true,
}

function mockNonRuntime503() {
  mockStubFetch.mockImplementation(async (req: Request) => {
    if (new URL(req.url).pathname === "/owned-bot-runtime") {
      return okJsonResponse({ sent: 1 })
    }
    return new Response("room unavailable", { status: 503 })
  })
}

function sendReady(
  durable: ReturnType<typeof createMachineDO>["durable"],
  ws: ReturnType<typeof createMachineSocket>,
  runningAgents: string[] = [],
  extra: Record<string, unknown> = {},
) {
  return sendWsJson(durable, ws, makeReadyFrame({ runningAgents, ...extra }))
}

function postBotRemoved(durable: ReturnType<typeof createMachineDO>["durable"], botId: string) {
  return postPushEvent(durable, { type: "bot:removed", botId, reason: "deleted" })
}

function mockClearPresetsGate() {
  const gate = mockGate<Array<{ botUserId: string; statusEmoji: null; statusText: null }>>()
  mockClearBotActivityPresetsOnDisconnect.mockReset()
  mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(gate.enter)
  return gate
}

function mockBroadcast503Gate() {
  const gate = mockGate()
  mockBroadcastStatus503(gate.enter)
  return gate
}

function pendingStatusesOf(store: Map<string, unknown>) {
  return (store.get(PENDING_SYNC_KEY) as Record<string, unknown> | undefined)?.pendingStatusUpdates
}

async function runAlarmAndExpectStatus(
  durable: ReturnType<typeof createMachineDO>["durable"],
  store: Map<string, unknown>,
  lastSeenAt: string,
  botId: string,
  status: { statusEmoji: string | null; statusText: string | null },
  extra: Record<string, unknown> = {},
) {
  mockStubFetch.mockResolvedValue(okJsonResponse())
  mockOnlineHeartbeat(lastSeenAt)
  mockStubFetch.mockClear()
  await durable.alarm()
  expectStatusUpdate(await readStatusUpdates(), botId, status, extra)
  expect(store.has(PENDING_SYNC_KEY)).toBe(false)
}

describe("WebSocketDurableObject — machine pending sync and force-close fencing", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("broadcasts STATUS_UPDATE(null, null) after superseded disconnect clears D1 presets", async () => {
    // Variant A: ws1 close clears [bot_idle, bot_run] -> superseded by ws2 ready with
    // runningAgents: ["bot_run"] -> ws2 broadcasts null/null ONLY for bot_idle, never clobbering bot_run.
    {
      const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p16-a", true)
      const ws2 = createMachineSocket()
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
      const clearGate = mockClearPresetsGate()
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(
        raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }),
      )
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockListBotsForMachine.mockResolvedValue([
        makeBotRecord("bot_idle", "Idle", "0001"),
        makeBotRecord("bot_run", "Run", "0002"),
      ])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockStubFetch.mockClear()

      setLiveSockets([])
      const close1 = closeWs(durable, ws1)
      await clearGate.waitUntilCalled()

      setLiveSockets([ws2])
      const ready2 = sendReady(durable, ws2, ["bot_run"])
      await flushMicrotasks()
      clearGate.resolve([clearBotEntry("bot_idle"), clearBotEntry("bot_run")])
      await Promise.all([close1, ready2])

      const statusUpdates = await readStatusUpdates()
      expectStatusUpdate(statusUpdates, "bot_idle", NULL_STATUS)
      expect(statusUpdates.some((b) => b.userId === "bot_run")).toBe(false)
      expect(store.has(PENDING_SYNC_KEY)).toBe(false)
    }

    // Variant B: ws1 close clears [bot_idle] -> superseded by ws2 ready -> ws2 immediately closes
    // before reconciling -> ws2's close STILL broadcasts STATUS_UPDATE(bot_idle, null, null).
    {
      const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p16-b", true)
      const ws2 = createMachineSocket()
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T17:10:00.000Z" }))
        .mockResolvedValueOnce(null)
      mockFindCredentialByHash.mockResolvedValue(makeCredentialRecord("epoch-p16-b"))
      const clearGate = mockClearPresetsGate()
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValue([makeBotRecord("bot_idle", "Idle", "0001")])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockStubFetch.mockClear()

      setLiveSockets([])
      const close1 = closeWs(durable, ws1)
      await clearGate.waitUntilCalled()

      setLiveSockets([ws2])
      const ready2 = sendReady(durable, ws2)
      await flushMicrotasks()
      ws2.readyState = WebSocket.CLOSED
      setLiveSockets([])
      const close2 = closeWs(durable, ws2, 1006, "flap")
      await flushMicrotasks()
      clearGate.resolve([clearBotEntry("bot_idle")])
      await Promise.all([close1, ready2, close2])

      expectStatusUpdate(await readStatusUpdates(), "bot_idle", NULL_STATUS)
      expect(store.has(PENDING_SYNC_KEY)).toBe(false)
    }
  })

  it("persists pending online/offline sync across DO eviction and retries offline failure with cap", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 17, 20, 0)
    vi.setSystemTime(startMs)

    // 1. Online hibernation/eviction: fresh DO hydrates onlinePresence + ownedBotRuntime on alarm.
    {
      const { durable, store } = setupHeartbeatRace("hash-evict-on", startMs, true)
      store.set(PENDING_SYNC_KEY, { onlinePresence: true, ownedBotRuntime: true })
      mockOnlineHeartbeat("2026-12-28T17:20:00.000Z")
      mockListBotsForMachine.mockResolvedValue([makeBotRecord("bot_1")])
      mockStubFetch.mockClear()

      await durable.alarm()

      const broadcasts = await readStubFetchBodies<{ type?: string; status?: string }>("/community-broadcast")
      expect(broadcasts).toContainEqual(
        expect.objectContaining({ type: "community:machine.status", status: "online" }),
      )
      const runtime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
      expect(runtime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))
      expect(store.has(PENDING_SYNC_KEY)).toBe(false)
    }

    // 2. Offline failure -> persists offlineLastSeenAt + clearedStatusBotIds -> survives eviction -> succeeds.
    {
      const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-evict-off", true)
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T17:21:00.000Z" }))
        .mockResolvedValueOnce(null)
      mockClearBotActivityPresetsOnDisconnect
        .mockResolvedValueOnce([clearBotEntry("bot-evict")])
        .mockResolvedValueOnce([])
      mockListVisibleServerIdsForBot
        .mockRejectedValueOnce(new Error("D1 unavailable"))
        .mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValue([])
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          return new Response("unavailable", { status: 503 })
        }
        return new Response("ok")
      })

      setLiveSockets([])
      await closeWs(durable, ws)

      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(store.get(PENDING_SYNC_KEY)).toEqual({
        offlineLastSeenAt: "2026-12-28T17:21:00.000Z",
        clearedStatusBotIds: ["bot-evict"],
        offlineRetryCount: 1,
      })

      const { durable: freshDo, store: freshStore } = createMachineDO()
      for (const [key, val] of store.entries()) freshStore.set(key, val)
      mockFindCredentialByHash.mockResolvedValue(makeCredentialRecord("hash-evict-off"))
      mockStubFetch.mockResolvedValue(new Response("ok"))
      mockStubFetch.mockClear()

      await freshDo.alarm()

      const retryRuntime = await readStubFetchBodies<{ op?: string; machineId?: string }>("/owned-bot-runtime")
      expect(retryRuntime).toContainEqual({ op: "offline_machine", machineId: "cm_1" })
      expectStatusUpdate(await readStatusUpdates(), "bot-evict", NULL_STATUS)
      expectNoMachineKeys(freshStore)
    }

    // 3. Offline retry exhaustion cap: after MAX_OFFLINE_SYNC_RETRIES failures, cleans up cleanly.
    {
      const { durable, store } = createMachineDO({ credentialHash: "hash-cap" }, { handle: true })
      store.set(PENDING_SYNC_KEY, {
        offlineLastSeenAt: "2026-12-28T17:22:00.000Z",
        offlineRetryCount: 5,
      })
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(null)
      mockFindCredentialByHash.mockResolvedValue(makeCredentialRecord("hash-cap"))
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValue([])
      mockStubFetch.mockImplementation(async () => new Response("down", { status: 503 }))

      await durable.alarm()

      expectNoMachineKeys(store)
    }
  })

  it("preserves live idle and custom statuses without wiping them to null on alarm or ready", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 10, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-pending-clear", true)
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    store.set(PENDING_SYNC_KEY, {
      clearedStatusBotIds: ["bot-stale", "bot-idle-live", "bot-custom"],
    })
    mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:10:00.000Z" },
      priorStatus: "online",
    }))
    mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
    mockListBotsForMachine.mockResolvedValue([
      makeBotRecord("bot-stale", "Stale", "0001"),
      makeBotRecord("bot-idle-live", "IdleLive", "0002"),
      makeBotRecord("bot-custom", "Custom", "0003"),
    ])
    // Broadcast throws during ready -> ready still finishes HANDLE_KEY and keeps clearedStatusBotIds latched.
    let dbCalls = 0
    mockCreateDb.mockImplementation(() => {
      dbCalls += 1
      if (dbCalls === 2) throw new Error("transient status broadcast throw")
      return {}
    })
    setLiveSockets([ws])
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
    mockCreateDb.mockReturnValue({})

    expect(store.has(HANDLE_KEY)).toBe(true)
    expect(store.get(PENDING_SYNC_KEY)).toEqual({
      clearedStatusBotIds: ["bot-stale", "bot-idle-live", "bot-custom"],
    })

    // P1-1: bot-idle-live writes ("💤", "Idle") via idle activity, and bot-custom preserves custom status ->
    // BOTH MUST clear themselves from pendingClearedStatusBotIds so alarm/ready NEVER wipes them to (null, null).
    mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
    mockGetProfile.mockReset()
    mockGetProfile
      .mockResolvedValueOnce(NULL_STATUS)
      .mockResolvedValueOnce({ statusEmoji: "🎯", statusText: "Focusing" })
    mockD1Batch.mockClear()
    await sendAgentActivity(durable, ws, "bot-idle-live", "idle")
    await sendAgentActivity(durable, ws, "bot-custom", "idle")
    expect(mockGetProfile).toHaveBeenCalledTimes(2)
    expect(mockD1Batch).toHaveBeenCalledTimes(1)
    expect(store.get(PENDING_SYNC_KEY)).toEqual({ clearedStatusBotIds: ["bot-stale"] })

    // First alarm hits a broadcast throw inside flushPendingClearedStatuses -> keeps bot-stale latched.
    mockListVisibleServerIdsForBot.mockResolvedValue([])
    mockTouchMachineHeartbeat.mockResolvedValue(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:10:30.000Z" },
      priorStatus: "online",
    }))
    let alarmDbCalls = 0
    mockCreateDb.mockImplementation(() => {
      alarmDbCalls += 1
      if (alarmDbCalls === 2) throw new Error("transient alarm status broadcast throw")
      return {}
    })
    await durable.alarm()
    mockCreateDb.mockReturnValue({})
    expect(store.get(PENDING_SYNC_KEY)).toEqual({ clearedStatusBotIds: ["bot-stale"] })

    // Next alarm succeeds: broadcasts (null, null) ONLY for bot-stale, NEVER wiping bot-idle-live or bot-custom!
    mockStubFetch.mockClear()
    await durable.alarm()

    const statusUpdates = await readStatusUpdates()
    expectStatusUpdate(statusUpdates, "bot-stale", NULL_STATUS)
    expect(statusUpdates.find((b) => b.userId === "bot-idle-live")).toBeUndefined()
    expect(statusUpdates.find((b) => b.userId === "bot-custom")).toBeUndefined()
    expect(store.has(PENDING_SYNC_KEY)).toBe(false)

    // Real reconcile ("💤", "Idle") broadcasts non-null idle preset without re-latching pendingClearedStatusBotIds.
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([reconciledIdleEntry("bot-reconciled")])
    mockStubFetch.mockClear()
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
    expectStatusUpdate(await readStatusUpdates(), "bot-reconciled", IDLE_STATUS)
    expect(store.has(PENDING_SYNC_KEY)).toBe(false)
  })

  it("handles DO hibernation activity clear, DB.batch failure latching, and storage error resilience", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 12, 0)
    vi.setSystemTime(startMs)
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
    mockGetProfile.mockResolvedValue(NULL_STATUS)

    // 1. DO hibernation: persisted clearedStatusBotIds cleared immediately on idle/running activity ->
    //    restarted DO instance alarm NEVER wipes live bot status.
    const hibDo = setupHeartbeatRace("hash-hib-p13", startMs, true)
    hibDo.store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-hib"] })
    await sendAgentActivity(hibDo.durable, hibDo.ws, "bot-hib", "running")
    expect(hibDo.store.has(PENDING_SYNC_KEY)).toBe(false)

    const restartedDo = createMachineDO({ credentialHash: "hash-hib-p13" }, { handle: true })
    for (const [k, v] of hibDo.store.entries()) restartedDo.store.set(k, v)
    restartedDo.getWebSockets.mockReturnValue([hibDo.ws])
    mockOnlineHeartbeat("2026-12-28T18:12:30.000Z")
    mockStubFetch.mockClear()
    await restartedDo.durable.alarm()
    expect(await readStatusUpdates("bot-hib")).toHaveLength(0)

    // 2. D1 DB.batch failure keeps bot in pendingClearedStatusBotIds.
    const r5Act = setupHeartbeatRace("hash-r5-act", startMs, true)
    r5Act.store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-r5"] })
    mockD1Batch.mockRejectedValueOnce(new Error("D1 batch failure"))
    await sendAgentActivity(r5Act.durable, r5Act.ws, "bot-r5", "running")
    expect(r5Act.store.get(PENDING_SYNC_KEY)).toEqual({ clearedStatusBotIds: ["bot-r5"] })

    // 3. DO storage error during pendingClearedStatusBotIds sync still delivers upsert_bot without throwing.
    const r5StorageDo = setupHeartbeatRace("hash-r5-storage", startMs, true)
    r5StorageDo.store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-r5-storage"] })
    r5StorageDo.storage.delete.mockRejectedValueOnce(new Error("DO storage delete boom"))
    mockStubFetch.mockClear()
    await expect(sendAgentActivity(r5StorageDo.durable, r5StorageDo.ws, "bot-r5-storage", "running"))
      .resolves.toBeUndefined()
    const r5Runtime = await readStubFetchBodies<{ op?: string; botId?: string }>("/owned-bot-runtime")
    expect(r5Runtime).toContainEqual(expect.objectContaining({ op: "upsert_bot", botId: "bot-r5-storage" }))

    // 4. hide_my_bots = 1 (0 visible servers, owner-only direct delivery) with owner UserDO 503:
    //    broadcastBotStatusUpdates returns false -> keeps bot latched in machine_pending_sync for retry!
    const hideDo = setupHeartbeatRace("hash-hide-503", startMs, true)
    hideDo.store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-hidden"] })
    mockListVisibleServerIdsForBot.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockTouchMachineHeartbeat.mockResolvedValue(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:13:00.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockImplementation(async () => new Response("unavailable", { status: 503 }))
    await hideDo.durable.alarm()
    expect(hideDo.store.get(PENDING_SYNC_KEY)).toEqual({ clearedStatusBotIds: ["bot-hidden"] })

    // Next alarm succeeds when owner UserDO recovers -> clears machine_pending_sync!
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    await hideDo.durable.alarm()
    expect(hideDo.store.has(PENDING_SYNC_KEY)).toBe(false)
  })

  it(
    "serializes alarm cleared-status flush on frameQueue and retains deferred activity bots on DB failure",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 15, 0)
    vi.setSystemTime(startMs)
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
    mockGetProfile.mockResolvedValue(NULL_STATUS)
    mockListServerIdsForUser.mockResolvedValue(["srv_1"])
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // (a) Disconnect clears bot-1 + fails broadcast -> reconnect ready defers queued agent_activity(bot-1)
    //     without pre-deleting it -> queued agent_activity hits DB.batch failure -> alarm MUST broadcast
    //     STATUS_UPDATE(bot-1, null, null) and then delete machine_pending_sync from disk!
    {
      const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("hash-r2-p11a", true)
      const ws2 = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        controlHeartbeat: true,
        lastHeartbeatAckAt: startMs,
      })
      let releaseUpsert!: () => void
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T18:14:50.000Z" }))
      mockClearBotActivityPresetsOnDisconnect.mockReset()
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([clearBotEntry("bot-1")])
      mockStubFetch.mockImplementationOnce(async () => new Response("unavailable", { status: 503 }))
      mockListBotsForMachine.mockResolvedValue([makeBotRecord("bot-1", "Bot One", "0001")])
      setLiveSockets([])
      await closeWs(durable, ws1)
      expect(store.get(PENDING_SYNC_KEY)).toEqual(expect.objectContaining({
        clearedStatusBotIds: ["bot-1"],
      }))

      // Reconnect: ws2 ready pauses in upsert so agent_activity(bot-1, running) queues right behind it.
      mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseUpsert = () => resolve(raceReadyResult({
            priorStatus: "offline",
            machine: {
              id: "cm_1",
              userId: "u_1",
              status: "online",
              lastSeenAt: "2026-12-28T18:15:00.000Z",
              daemonVersion: "0.2.0",
            },
          }))
        }),
      )
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockD1Batch.mockRejectedValueOnce(new Error("D1 batch failure"))
      setLiveSockets([ws2])
      const readyPromise = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseUpsert).toBeTypeOf("function"))

      // Queue agent_activity behind ready; DB.batch will fail when it runs.
      const actPromise = sendAgentActivity(durable, ws2, "bot-1", "running")
      releaseUpsert()
      await Promise.all([readyPromise, actPromise])

      // Ready deferred bot-1 without deleting it, and failed DB.batch kept bot-1 latched on disk!
      expect(store.get(PENDING_SYNC_KEY)).toEqual({ clearedStatusBotIds: ["bot-1"] })

      // Next alarm MUST broadcast STATUS_UPDATE(bot-1, null, null) and clear disk key!
      mockOnlineHeartbeat("2026-12-28T18:15:30.000Z")
      mockStubFetch.mockClear()
      await durable.alarm()

      expectStatusUpdate(await readStatusUpdates("bot-1"), "bot-1", NULL_STATUS)
      expect(store.has(PENDING_SYNC_KEY)).toBe(false)
    }

    // (b) agent_activity(running) queued ahead of handleMachineAlarm() on frameQueue succeeds in D1 ->
    //     removes bot-2 from pendingClearedStatusBotIds -> alarm's queued flush emits 0 null/null clears!
    {
      const { durable, store, ws } = setupHeartbeatRace("hash-r2-p11b", startMs, true)
      store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-2"] })
      let releaseBatch!: () => void
      mockD1Batch.mockImplementationOnce(
        (statements: unknown[]) => new Promise((resolve) => {
          releaseBatch = () => resolve(statements.map(() => ({ success: true, meta: { changes: 1 } })))
        }),
      )
      mockOnlineHeartbeat("2026-12-28T18:16:00.000Z")
      mockStubFetch.mockClear()

      const actPromise = sendAgentActivity(durable, ws, "bot-2", "running")
      await vi.waitFor(() => expect(releaseBatch).toBeTypeOf("function"))

      // Alarm starts while agent_activity is mid-D1-batch on frameQueue.
      const alarmPromise = durable.alarm()
      await flushMicrotasks()
      releaseBatch()
      await Promise.all([actPromise, alarmPromise])

      const nullClears = (await readStatusUpdates("bot-2")).filter(
        (b) => b.statusEmoji === null && b.statusText === null,
      )
      expect(nullClears).toHaveLength(0)
      expect(store.has(PENDING_SYNC_KEY)).toBe(false)
    }
  })

  it(
    "preserves clones/context on same-machine ready across back-to-back, retry, alarm, N-1, and hibernation",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 0, 0)
    vi.setSystemTime(startMs)
    const runtimeBodies: Array<{
      op?: string
      bots?: Array<{
        botId: string
        preserveExistingClones?: boolean | "idle_only"
        preserveExistingContextUsage?: boolean
      }>
    }> = []
    const captureRuntimeFetch = (shouldFail: () => boolean = () => false) => {
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          runtimeBodies.push(await req.clone().json() as (typeof runtimeBodies)[number])
          if (shouldFail()) return new Response("unavailable", { status: 503 })
        }
        return new Response("ok")
      })
    }

    // Part 1: back-to-back ready#1 superseded before replace_machine -> ready#2 wipes ghost clones/context.
    {
      const { durable, ws: ws1, getWebSockets } = createConnectedMachineDO()
      const ws2 = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
      captureRuntimeFetch()
      mockListBotsForMachine.mockResolvedValue([makeBotRecord("bot-1")])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])

      const ready1Gate = mockGate<unknown>()
      const readyTransition = makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T17:00:00.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      })
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId
        .mockImplementationOnce(ready1Gate.enter)
        .mockResolvedValue(readyTransition)

      getWebSockets.mockReturnValue([ws1, ws2])
      const p1 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      await ready1Gate.waitUntilCalled()

      const p2 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      ready1Gate.resolve(readyTransition)
      await Promise.all([p1, p2])

      expect(runtimeBodies).toHaveLength(1)
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [
          expect.objectContaining({
            botId: "bot-1",
            ...PRESERVE_IDLE_FLAGS,
          }),
        ],
      }))

      // Steady-state ready#3 preserves idle clones & context.
      runtimeBodies.length = 0
      await sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [
          expect.objectContaining({
            botId: "bot-1",
            ...PRESERVE_IDLE_FLAGS,
          }),
        ],
      }))
    }

    // Part 2: transient replace_machine failure -> live activity -> quota ready#2 -> alarm recovery ->
    // N-1 rolling-deploy socket -> post-hibernation fresh isolate.
    {
      const { durable, ws, getWebSockets } = createConnectedMachineDO()
      getWebSockets.mockReturnValue([ws])
      runtimeBodies.length = 0
      let failRuntime = true
      captureRuntimeFetch(() => failRuntime)
      mockListBotsForMachine.mockResolvedValue([
        makeBotRecord("bot-active", "Active", "0001"),
        makeBotRecord("bot-idle", "Idle", "0002"),
      ])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:00.000Z" },
        priorStatus: "offline",
        priorDaemonVersion: "0.2.0",
      }))

      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect((ws._attachment as { firstReadySeq?: number } | null)?.firstReadySeq).toBeUndefined()

      mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
      mockGetProfile.mockResolvedValue(NULL_STATUS)
      await sendAgentActivity(durable, ws, "bot-active", "running")

      runtimeBodies.length = 0
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:05.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      }))
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-active"], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")).toMatchObject(PRESERVE_EXISTING_FLAGS)
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")).toMatchObject({
        preserveExistingClones: false,
        preserveExistingContextUsage: false,
      })

      runtimeBodies.length = 0
      failRuntime = false
      mockOnlineHeartbeat("2026-12-28T18:00:30.000Z")
      await durable.alarm()
      expect(runtimeBodies).toEqual([expect.objectContaining({ op: "replace_machine" })])

      runtimeBodies.length = 0
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.every((b) => b.preserveExistingClones && b.preserveExistingContextUsage))
        .toBe(true)

      // N-1 rolling-deploy socket (controlHeartbeat: true).
      const legacyWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        authenticated: true,
        controlHeartbeat: true,
      })
      getWebSockets.mockReturnValue([legacyWs])
      runtimeBodies.length = 0
      await sendWsJson(durable, legacyWs, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.every((b) => b.preserveExistingClones && b.preserveExistingContextUsage))
        .toBe(true)

      // Post-hibernation fresh isolate with { controlHeartbeat: true }.
      const { durable: wokenDo, getWebSockets: wokenGetWs } = createConnectedMachineDO()
      const wokenWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        authenticated: true,
        controlHeartbeat: true,
      })
      wokenGetWs.mockReturnValue([wokenWs])
      await sendAgentActivity(wokenDo, wokenWs, "bot-active", "idle")
      runtimeBodies.length = 0
      await sendWsJson(wokenDo, wokenWs, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")).toMatchObject(PRESERVE_IDLE_FLAGS)
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")).toMatchObject(PRESERVE_IDLE_FLAGS)
    }
  })

  it(
    "fences force-close across offline cleanup, ready, recoverClosedReady, alarm, activity, and HANDLE_KEY put",
    async () => {
    // 1. Force-close mid-clearBotActivityPresetsOnDisconnect in offline cleanup.
    {
      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("hash-force-close", true)
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T18:15:00.000Z" }))
      const clearGate = mockClearPresetsGate()
      mockStubFetch.mockResolvedValue(new Response("unavailable", { status: 503 }))

      setLiveSockets([])
      const closePromise = closeWs(durable, ws)
      await clearGate.waitUntilCalled()

      storage.setAlarm.mockClear()
      const fcResp = await postForceClose(durable)
      expect(fcResp.status).toBe(200)
      clearGate.resolve([clearBotEntry("bot-1")])
      await closePromise

      expectNoMachineKeys(store)
      expect(storage.setAlarm).not.toHaveBeenCalled()
    }

    // 2. Force-close mid-handleReadyFrame D1 transition.
    {
      const r2 = setupReadyRace("hash-force-close-ready", false)
      const readyGate = mockGate<unknown>()
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockImplementationOnce(readyGate.enter)
      mockStubFetch.mockResolvedValue(new Response("ok"))
      mockStubFetch.mockClear()
      r2.storage.setAlarm.mockClear()

      r2.setLiveSockets([r2.ws])
      const readyPromise = sendWsJson(r2.durable, r2.ws, makeReadyFrame({ runningAgents: [] }))
      await readyGate.waitUntilCalled()

      await postForceClose(r2.durable)
      readyGate.resolve(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:16:00.000Z" },
        priorStatus: "offline",
      }))
      await readyPromise

      expectNoMachineKeys(r2.store)
      expect(r2.storage.setAlarm).not.toHaveBeenCalled()
      const readyBroadcasts = (await readStubFetchBodies<{ type?: string }>())
        .filter((b) => b.type === "community:machine.updated")
      expect(readyBroadcasts).toHaveLength(0)
    }

    // 3. Force-close while ready awaits listBotsForMachine AND close is queued behind it on frameQueue.
    {
      const r3 = setupReadyRace("hash-fc-listbots", false)
      const listBotsGate = mockGate<Array<ReturnType<typeof makeBotRecord>>>()
      mockReadyOnline("2026-12-28T18:17:00.000Z")
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListBotsForMachine.mockImplementationOnce(listBotsGate.enter)
      mockMarkMachineOffline.mockClear()
      mockStubFetch.mockResolvedValue(new Response("ok"))
      r3.storage.setAlarm.mockClear()

      r3.setLiveSockets([r3.ws])
      const r3Ready = sendWsJson(r3.durable, r3.ws, makeReadyFrame({ runningAgents: [] }))
      await listBotsGate.waitUntilCalled()

      r3.setLiveSockets([])
      const r3Close = closeWs(r3.durable, r3.ws)
      await flushMicrotasks()

      await postForceClose(r3.durable)
      listBotsGate.resolve([])
      await Promise.all([r3Ready, r3Close])

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expectNoMachineKeys(r3.store)
      expect(r3.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 4. Force-close mid-recoverClosedReady when markIdentityOffline rejects + mid-storage.put(IDENTITY_KEY).
    {
      const r4 = setupReadyRace("hash-fc-recover", false)
      const offlineGate = mockGate<unknown>()
      mockReadyOnline("2026-12-28T18:18:00.000Z")
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(async () => {
        r4.setLiveSockets([])
        return []
      })
      mockListBotsForMachine.mockResolvedValueOnce([])
      mockMarkMachineOffline.mockImplementationOnce(offlineGate.enter)
      r4.storage.setAlarm.mockClear()
      r4.setLiveSockets([r4.ws])
      const r4Ready = sendWsJson(r4.durable, r4.ws, makeReadyFrame({ runningAgents: [] }))
      await offlineGate.waitUntilCalled()

      await postForceClose(r4.durable)
      offlineGate.reject(new Error("D1 offline mark boom"))
      await r4Ready

      expect(r4.store.has(IDENTITY_KEY)).toBe(false)
      expect(r4.store.has(PENDING_SYNC_KEY)).toBe(false)
      expect(r4.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 5. Force-close while handleMachineAlarm awaits getMachineByIdForUser.
    {
      const r5 = createMachineDO({ credentialHash: "hash-fc-alarm" }, { handle: true })
      r5.getWebSockets.mockReturnValue([])
      const lookupGate = mockGate<unknown>()
      mockGetMachineByIdForUser.mockImplementationOnce(lookupGate.enter)
      mockMarkMachineOffline.mockClear()
      mockStubFetch.mockClear()
      r5.storage.setAlarm.mockClear()

      const alarmPromise = r5.durable.alarm()
      await lookupGate.waitUntilCalled()

      await postForceClose(r5.durable)
      lookupGate.resolve(makeOnlineRow("2020-01-01T00:00:00.000Z"))
      await alarmPromise

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r5.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 6. Force-close mid-handleActivityFrame blocks DB.batch, pendingClearedStatusBotIds, upsert_bot, model obs.
    {
      const r6 = setupReadyRace("hash-fc-activity", true)
      r6.store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-fc"] })
      const profileGate = mockGate<{ statusEmoji: null; statusText: null }>()
      mockGetBotBinding.mockResolvedValueOnce(ACTIVE_CLAUDE_BINDING)
      mockGetProfile.mockImplementationOnce(profileGate.enter)
      mockD1Batch.mockClear()
      mockRecordBotModelObservation.mockClear()
      mockStubFetch.mockClear()
      r6.setLiveSockets([r6.ws])
      const actPromise = sendAgentActivity(r6.durable, r6.ws, "bot-fc", "running", {
        modelObservation: {
          agentId: "bot-fc",
          backendId: "claude",
          model: "claude-opus-4-6",
          sessionInstanceId: "sess-1",
          source: "response",
          runtimeConfigRevision: 1,
          observedAt: new Date().toISOString(),
        },
      })
      await profileGate.waitUntilCalled()
      await postForceClose(r6.durable)
      profileGate.resolve(NULL_STATUS)
      await actPromise

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockRecordBotModelObservation).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r6.store.has(PENDING_SYNC_KEY)).toBe(false)
    }

    const runForceCloseReadyPut = async (
      hash: string,
      lastSeenAt: string,
      targetKey: string,
      failOffline = false,
    ) => {
      const r = setupReadyRace(hash, false)
      mockReadyOnline(lastSeenAt)
      if (failOffline) {
        mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(async () => {
          r.setLiveSockets([])
          return []
        })
        mockMarkMachineOffline.mockRejectedValueOnce(new Error("D1 offline throw"))
      } else {
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      }
      mockListBotsForMachine.mockResolvedValueOnce([])
      const putGate = interceptStoragePut(r.storage, r.store, targetKey, true)
      r.storage.setAlarm.mockClear()
      r.setLiveSockets([r.ws])
      const readyP = sendReady(r.durable, r.ws)
      await putGate.waitUntilHit()

      await postForceClose(r.durable)
      putGate.release()
      await readyP

      expect(r.store.has(targetKey)).toBe(false)
      expect(r.store.has(PENDING_SYNC_KEY)).toBe(false)
      expect(r.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 7. Force-close mid-storage.put(IDENTITY_KEY) in recoverClosedReady catch deletes IDENTITY_KEY back.
    await runForceCloseReadyPut("hash-fc-put-id", "2026-12-28T18:19:00.000Z", IDENTITY_KEY, true)

    // 8. P2-1: Force-close mid-storage.put(HANDLE_KEY) in handleReadyFrame rolls back HANDLE_KEY.
    await runForceCloseReadyPut("hash-fc-put-handle", "2026-12-28T18:20:00.000Z", HANDLE_KEY, false)
  })

  it("handles transient pending-sync hydration error in ready without escaping webSocketMessage", async () => {
    const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("hash-hydrate-err", true)
    store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-disk-preserved"] })
    mockReadyOnline("2026-12-28T18:25:00.000Z")
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockListBotsForMachine.mockResolvedValueOnce([])
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))

    // Initial hydrate in handleReadyFrame fails once -> next persist inside ready hydrates-and-merges disk key!
    let pendingSyncReads = 0
    const origGet = storage.get.getMockImplementation()
    storage.get.mockImplementation(async (key: string) => {
      if (key === PENDING_SYNC_KEY) {
        pendingSyncReads += 1
        if (pendingSyncReads === 1) throw new Error("transient storage get error")
      }
      return origGet ? origGet(key) : store.get(key)
    })

    setLiveSockets([ws])
    mockStubFetch.mockClear()
    await expect(
      sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] })),
    ).resolves.toBeUndefined()

    // Because persistMachinePendingSync hydrated-and-merged disk clearedStatusBotIds,
    // bot-disk-preserved was NEVER wiped and received STATUS_UPDATE(null, null)!
    expectStatusUpdate(await readStatusUpdates(), "bot-disk-preserved", NULL_STATUS)
    expect(store.has(PENDING_SYNC_KEY)).toBe(false)
  })

  it("keeps pendingClearedStatusBotIds latched when handleActivityFrame status broadcast fails", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 30, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws } = setupHeartbeatRace("hash-bcast-fail", startMs, true)
    store.set(PENDING_SYNC_KEY, { clearedStatusBotIds: ["bot-bcast-fail"] })
    mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
    mockGetProfile.mockResolvedValue(NULL_STATUS)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])
    mockNonRuntime503()

    await sendAgentActivity(durable, ws, "bot-bcast-fail", "idle")

    // D1 batch succeeded, but Room DO broadcast failed -> bot's exact newer D1 status
    // ("💤", "Idle") MUST stay latched in pendingStatusUpdates for alarm retry.
    const expectedPending = { pendingStatusUpdates: { "bot-bcast-fail": IDLE_STATUS } }
    expect(store.get(PENDING_SYNC_KEY)).toEqual(expectedPending)

    // A second same-state agent_activity frame (no-op profile write because cached/D1 status is
    // already Idle) MUST NOT prematurely clear pendingStatusUpdates before alarm retries.
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    await sendAgentActivity(durable, ws, "bot-bcast-fail", "idle")
    expect(store.get(PENDING_SYNC_KEY)).toEqual(expectedPending)

    // Once broadcast recovers, the next alarm retries the persisted Idle status and clears machine_pending_sync.
    await runAlarmAndExpectStatus(durable, store, "2026-12-28T18:30:30.000Z", "bot-bcast-fail", IDLE_STATUS, {
      isBot: true,
    })
  })

  it(
    "retries failed status updates on alarm, keeps active on ready, and clears on bot:removed",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 19, 0, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws } = setupHeartbeatRace("hash-pending-status", startMs, true)
    mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
    mockGetProfile.mockResolvedValue(WORKING_STATUS)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // 1. agent_activity(stopping) fails broadcast -> persists Idle in pendingStatusUpdates.
    mockNonRuntime503()
    await sendAgentActivity(durable, ws, "bot-stop-fail", "stopping")
    expect(store.get(PENDING_SYNC_KEY)).toEqual({
      pendingStatusUpdates: { "bot-stop-fail": IDLE_STATUS },
    })

    // 2. Newer agent_activity(running) succeeds broadcast -> clears pending Idle so alarm won't overwrite Working.
    mockGetProfile.mockResolvedValue(IDLE_STATUS)
    mockStubFetch.mockResolvedValue(okJsonResponse({ sent: 1 }))
    await sendAgentActivity(durable, ws, "bot-stop-fail", "running")
    expect(store.has(PENDING_SYNC_KEY)).toBe(false)

    // 3. machine-ready reconcile fails STATUS_UPDATE broadcast -> persists pendingStatusUpdates -> alarm retries.
    mockUpsertMachineByMachineId.mockResolvedValue(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([reconciledIdleEntry("bot-reconcile")])
    mockBroadcastStatus503()
    await sendReady(durable, ws)
    expect(pendingStatusesOf(store)).toEqual({ "bot-reconcile": IDLE_STATUS })

    // 3b. Ready frame reporting runningAgents drops stale Idle,
    //     but keeps & flushes a pending Working status update (P1-2).
    const makePendingMixed = () => ({
      pendingStatusUpdates: {
        "bot-reconcile": IDLE_STATUS,
        "bot-working-pending": WORKING_STATUS,
      },
    })
    store.set(PENDING_SYNC_KEY, makePendingMixed())
    const keepRunning = setupHeartbeatRace("hash-keep-working", startMs, true)
    keepRunning.store.set(PENDING_SYNC_KEY, makePendingMixed())
    mockStubFetch.mockResolvedValue(okJsonResponse())
    mockStubFetch.mockClear()
    await sendReady(keepRunning.durable, keepRunning.ws, ["bot-reconcile", "bot-working-pending"])
    const readyFlushed = await readStatusUpdates()
    expectStatusUpdate(readyFlushed, "bot-working-pending", WORKING_STATUS, { isBot: true })
    expect(readyFlushed.some((b) => b.userId === "bot-reconcile")).toBe(false)
    expect(keepRunning.store.has(PENDING_SYNC_KEY)).toBe(false)

    // 3c. P1-1: /push bot:removed clears pending Working so alarm never resurrects zombie status.
    const removed = setupHeartbeatRace("hash-bot-removed-clear", startMs, true)
    removed.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: { "bot-zombie": WORKING_STATUS },
      clearedStatusBotIds: ["bot-zombie"],
    })
    mockStubFetch.mockResolvedValue(okJsonResponse())
    await postBotRemoved(removed.durable, "bot-zombie")
    expect(removed.store.has(PENDING_SYNC_KEY)).toBe(false)
    mockOnlineHeartbeat("2026-12-28T19:00:15.000Z")
    mockStubFetch.mockClear()
    await removed.durable.alarm()
    expect(await readStatusUpdates("bot-zombie")).toEqual([])

    // 3d. Re-trigger failed reconcile broadcast and verify heartbeat alarm retries & clears it.
    mockBroadcastStatus503()
    await sendReady(durable, ws, ["bot-reconcile"])
    expect(pendingStatusesOf(store)).toBeUndefined()

    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([reconciledIdleEntry("bot-reconcile-2")])
    await sendReady(durable, ws)
    expect(pendingStatusesOf(store)).toEqual({ "bot-reconcile-2": IDLE_STATUS })

    await runAlarmAndExpectStatus(durable, store, "2026-12-28T19:00:30.000Z", "bot-reconcile-2", IDLE_STATUS, {
      isBot: true,
    })

    // 4. Persisted pendingStatusUpdates survives DO eviction / cold hydration and retries on alarm.
    const cold = setupHeartbeatRace("hash-cold-pending-status", startMs, true)
    cold.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: {
        "bot-cold-hydrated": IDLE_STATUS,
        "": NULL_STATUS,
      },
    })
    await runAlarmAndExpectStatus(
      cold.durable,
      cold.store,
      "2026-12-28T19:01:00.000Z",
      "bot-cold-hydrated",
      IDLE_STATUS,
      { isBot: true },
    )

    // 5. setPendingStatusUpdate bounds pendingStatusUpdates at MAX_PENDING_CLEARED_STATUS_BOT_IDS (64).
    const {
      createMachineRuntimeSyncState,
      MAX_PENDING_CLEARED_STATUS_BOT_IDS,
      setPendingStatusUpdate,
    } = await import("./internal")
    const bounded = createMachineRuntimeSyncState()
    for (let i = 0; i < MAX_PENDING_CLEARED_STATUS_BOT_IDS + 4; i += 1) {
      setPendingStatusUpdate(bounded, `bot-${i}`, IDLE_STATUS)
    }
    expect(bounded.pendingStatusUpdates.size).toBe(MAX_PENDING_CLEARED_STATUS_BOT_IDS)
    expect(bounded.pendingStatusUpdates.has("bot-0")).toBe(false)
    expect(bounded.pendingStatusUpdates.has(`bot-${MAX_PENDING_CLEARED_STATUS_BOT_IDS + 3}`)).toBe(true)
  })

  it("fences bot:removed mid-reconcile and mid-flush broadcast failure via lifecycle generation", async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 10, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: bot:removed arrives while reconcileBotActivityFromRunningAgents is in flight.
    const midReconcile = setupHeartbeatRace("hash-removed-mid-reconcile", startMs, true)
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    const reconcileGate = mockGate<Array<{ botUserId: string; statusEmoji: string; statusText: string }>>()
    mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(reconcileGate.enter)
    mockStubFetch.mockResolvedValue(okJsonResponse())
    mockStubFetch.mockClear()

    const readyA = sendReady(midReconcile.durable, midReconcile.ws)
    await reconcileGate.waitUntilCalled()
    await postBotRemoved(midReconcile.durable, "bot-del-reconcile")
    reconcileGate.resolve([reconciledIdleEntry("bot-del-reconcile"), reconciledIdleEntry("bot-keep-reconcile")])
    await readyA

    const reconcileUpdates = await readStatusUpdates()
    expectStatusUpdate(reconcileUpdates, "bot-keep-reconcile", IDLE_STATUS)
    expect(reconcileUpdates.some((b) => b.userId === "bot-del-reconcile")).toBe(false)
    expect(midReconcile.store.has(PENDING_SYNC_KEY)).toBe(false)

    // Part B: bot:removed arrives while flushPendingClearedStatuses broadcast fails -> never re-queued.
    const midFlush = setupHeartbeatRace("hash-removed-mid-flush", startMs, true)
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
      reconciledIdleEntry("bot-del-bcast"),
      reconciledIdleEntry("bot-keep-bcast"),
    ])
    const bcastGate = mockBroadcast503Gate()

    const readyB = sendReady(midFlush.durable, midFlush.ws)
    await bcastGate.waitUntilCalled()
    await postBotRemoved(midFlush.durable, "bot-del-bcast")
    bcastGate.resolve()
    await readyB

    expect(pendingStatusesOf(midFlush.store)).toEqual({ "bot-keep-bcast": IDLE_STATUS })
  })

  it("drops stale pendingStatusUpdates on offline teardown and non-running ready snapshots", async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 20, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: offline teardown clears pendingStatusUpdates and only flushes (null, null) clears.
    const offline = setupReadyRace("hash-offline-drop-pending", true)
    offline.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: {
        "bot-stale-working": WORKING_STATUS,
        "bot-stale-idle": IDLE_STATUS,
      },
    })
    mockMarkMachineOffline.mockReset()
    mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
    mockClearBotActivityPresetsOnDisconnect.mockReset()
    mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([clearBotEntry("bot-cleared-offline")])
    mockStubFetch.mockResolvedValue(okJsonResponse())
    mockStubFetch.mockClear()

    offline.setLiveSockets([])
    await closeWs(offline.durable, offline.ws)

    const offlineUpdates = await readStatusUpdates()
    expectStatusUpdate(offlineUpdates, "bot-cleared-offline", NULL_STATUS)
    expect(offlineUpdates.some((b) => b.userId === "bot-stale-working")).toBe(false)
    expect(offlineUpdates.some((b) => b.userId === "bot-stale-idle")).toBe(false)
    expect(offline.store.has(PENDING_SYNC_KEY)).toBe(false)

    // Part B: authoritative ready with empty runningAgents drops stale Working, flushes Idle.
    const readyNonRunning = setupHeartbeatRace("hash-ready-drop-stale-working", startMs, true)
    readyNonRunning.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: {
        "bot-stopped-working": WORKING_STATUS,
        "bot-stopped-idle": IDLE_STATUS,
      },
    })
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockStubFetch.mockClear()

    await sendReady(readyNonRunning.durable, readyNonRunning.ws)

    const readyUpdates = await readStatusUpdates()
    expectStatusUpdate(readyUpdates, "bot-stopped-idle", IDLE_STATUS)
    expect(readyUpdates.some((b) => b.userId === "bot-stopped-working")).toBe(false)
    expect(readyNonRunning.store.has(PENDING_SYNC_KEY)).toBe(false)
  })

  it(
    "preserves deferred pending statuses on superseded ready and drops removed pre-existing pending on 503",
    async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 30, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: superseded ready with deferBotIds preserves both pending Idle and clearedStatusBotIds.
    const deferredRace = setupHeartbeatRace("hash-ready-defer-preserve", startMs, true)
    deferredRace.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: { "bot-defer-idle": IDLE_STATUS },
      clearedStatusBotIds: ["bot-defer-cleared"],
    })
    const upsertGate = mockGate<unknown>()
    mockUpsertMachineByMachineId.mockImplementationOnce(upsertGate.enter)
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockGetBotBinding.mockResolvedValue(null)
    mockStubFetch.mockResolvedValue(okJsonResponse())
    mockStubFetch.mockClear()

    const readyPromise = sendReady(deferredRace.durable, deferredRace.ws, ["bot-defer-idle", "bot-defer-cleared"])
    await upsertGate.waitUntilCalled()

    // Newer activity frames bump latestActivitySeqByBotId > readySeq before ready reconciles.
    const act1 = sendAgentActivity(deferredRace.durable, deferredRace.ws, "bot-defer-idle", "idle")
    const act2 = sendAgentActivity(deferredRace.durable, deferredRace.ws, "bot-defer-cleared", "idle")
    upsertGate.resolve(raceReadyResult())
    await Promise.all([readyPromise, act1, act2])

    expect(deferredRace.store.get(PENDING_SYNC_KEY)).toEqual({
      pendingStatusUpdates: { "bot-defer-idle": IDLE_STATUS },
      clearedStatusBotIds: ["bot-defer-cleared"],
    })

    // Part B: pre-existing pendingStatusUpdates + clearedStatusBotIds hit 503 while a lifecycle
    // event (bot:added, which bumps agentLifecycleGenerations without clearing the maps) lands
    // mid-await -> flushPendingClearedStatuses lifecycle guard purges both stale entries.
    const purged = setupHeartbeatRace("hash-preexisting-removed-mid-503", startMs, true)
    purged.store.set(PENDING_SYNC_KEY, {
      pendingStatusUpdates: {
        "bot-pre-removed": IDLE_STATUS,
        "bot-pre-kept": IDLE_STATUS,
      },
      clearedStatusBotIds: ["bot-cleared-removed"],
    })
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    const bcastGate = mockBroadcast503Gate()

    const readyPurge = sendReady(purged.durable, purged.ws)
    await bcastGate.waitUntilCalled()
    await postPushEvent(purged.durable, { type: "bot:added", botId: "bot-pre-removed" })
    await postPushEvent(purged.durable, { type: "bot:added", botId: "bot-cleared-removed" })
    bcastGate.resolve()
    await readyPurge

    expect(purged.store.get(PENDING_SYNC_KEY)).toEqual({
      onlinePresence: true,
      pendingStatusUpdates: { "bot-pre-kept": IDLE_STATUS },
    })
  })

  it("fences bot:removed mid-disconnect clearBotActivityPresetsOnDisconnect via lifecycle seq", async () => {
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])
    const offline = setupReadyRace("hash-removed-mid-disconnect", true)
    mockMarkMachineOffline.mockReset()
    mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
    const clearGate = mockClearPresetsGate()
    mockBroadcastStatus503()
    mockStubFetch.mockClear()

    offline.setLiveSockets([])
    const closePromise = closeWs(offline.durable, offline.ws)
    await clearGate.waitUntilCalled()

    await postBotRemoved(offline.durable, "bot-del-disc")
    clearGate.resolve([clearBotEntry("bot-del-disc"), clearBotEntry("bot-keep-disc")])
    await closePromise

    const statusBodies = await readStatusUpdates()
    expect(statusBodies).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-keep-disc",
    }))
    expect(statusBodies.some((b) => b.userId === "bot-del-disc")).toBe(false)
    expect(offline.store.get(PENDING_SYNC_KEY)).toEqual({
      clearedStatusBotIds: ["bot-keep-disc"],
      offlineLastSeenAt: "2026-07-06T00:00:00.000Z",
      offlineRetryCount: 1,
    })
  })
})

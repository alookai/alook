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

const HANDLE_KEY = "community-machine-handle"
const IDENTITY_KEY = "community-machine-identity"

function makeOfflineRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "cm_1",
    userId: "u_1",
    status: "offline",
    lastSeenAt: "2026-07-06T00:00:00.000Z",
    ...overrides,
  }
}

function makeOnlineRow(lastSeenAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "cm_1",
    userId: "u_1",
    status: "online",
    lastSeenAt,
    availableRuntimes: [],
    ...overrides,
  }
}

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

function setupReadyRace(credentialHash: string, handle = true) {
  const result = createMachineDO({ credentialHash }, { handle })
  const ws = createMachineSocket()
  let liveSockets: Array<ReturnType<typeof createMachineSocket>> = [ws]
  result.getWebSockets.mockImplementation(() => liveSockets)
  return {
    ...result,
    ws,
    setLiveSockets: (next: Array<ReturnType<typeof createMachineSocket>>) => { liveSockets = next },
  }
}

describe("WebSocketDurableObject — machine pending sync, runtimeSynced, and force-close fencing", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("broadcasts STATUS_UPDATE(null, null) after superseded disconnect clears D1 presets", async () => {
    // Variant A: ws1 close clears [bot_idle, bot_run] -> superseded by ws2 ready with
    // runningAgents: ["bot_run"] -> ws2 broadcasts null/null ONLY for bot_idle, never clobbering bot_run.
    {
      const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p16-a", true)
      const ws2 = createMachineSocket()
      let releaseClear!: () => void
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
      mockClearBotActivityPresetsOnDisconnect.mockReset()
      mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseClear = () => resolve([
            { botUserId: "bot_idle", statusEmoji: null, statusText: null },
            { botUserId: "bot_run", statusEmoji: null, statusText: null },
          ])
        }),
      )
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(
        raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }),
      )
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot_idle", name: "Idle", discriminator: "0001", description: "" },
        { id: "bot_run", name: "Run", discriminator: "0002", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockStubFetch.mockClear()

      setLiveSockets([])
      const close1 = durable.webSocketClose(ws1 as unknown as WebSocket, 1006, "drop", false)
      await vi.waitFor(() => expect(releaseClear).toBeTypeOf("function"))

      setLiveSockets([ws2])
      const ready2 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: ["bot_run"] }))
      await Promise.resolve()
      await Promise.resolve()
      releaseClear()
      await Promise.all([close1, ready2])

      const statusUpdates = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update")
      expect(statusUpdates).toContainEqual(expect.objectContaining({
        type: "community:status.update",
        userId: "bot_idle",
        statusEmoji: null,
        statusText: null,
      }))
      expect(statusUpdates.some((b) => b.userId === "bot_run")).toBe(false)
      expect(store.has("machine_pending_sync")).toBe(false)
    }

    // Variant B: ws1 close clears [bot_idle] -> superseded by ws2 ready -> ws2 immediately closes
    // before reconciling -> ws2's close STILL broadcasts STATUS_UPDATE(bot_idle, null, null).
    {
      const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p16-b", true)
      const ws2 = createMachineSocket()
      let releaseClear!: () => void
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T17:10:00.000Z" }))
        .mockResolvedValueOnce(null)
      mockFindCredentialByHash.mockResolvedValue({
        credentialId: "cred_1",
        machineId: "cm_1",
        userId: "u_1",
        credentialHash: "epoch-p16-b",
        doName: "do_1",
      })
      mockClearBotActivityPresetsOnDisconnect.mockReset()
      mockClearBotActivityPresetsOnDisconnect
        .mockImplementationOnce(
          () => new Promise((resolve) => {
            releaseClear = () => resolve([
              { botUserId: "bot_idle", statusEmoji: null, statusText: null },
            ])
          }),
        )
        .mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot_idle", name: "Idle", discriminator: "0001", description: "" },
      ])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockStubFetch.mockClear()

      setLiveSockets([])
      const close1 = durable.webSocketClose(ws1 as unknown as WebSocket, 1006, "drop", false)
      await vi.waitFor(() => expect(releaseClear).toBeTypeOf("function"))

      setLiveSockets([ws2])
      const ready2 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [] }))
      await Promise.resolve()
      await Promise.resolve()
      ws2.readyState = WebSocket.CLOSED
      setLiveSockets([])
      const close2 = durable.webSocketClose(ws2 as unknown as WebSocket, 1006, "flap", false)
      await Promise.resolve()
      await Promise.resolve()
      releaseClear()
      await Promise.all([close1, ready2, close2])

      const statusUpdates = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update")
      expect(statusUpdates).toContainEqual(expect.objectContaining({
        type: "community:status.update",
        userId: "bot_idle",
        statusEmoji: null,
        statusText: null,
      }))
      expect(store.has("machine_pending_sync")).toBe(false)
    }
  })

  it("persists pending online/offline sync across DO eviction and retries offline failure with cap", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 17, 20, 0)
    vi.setSystemTime(startMs)

    // 1. Online hibernation/eviction: fresh DO hydrates onlinePresence + ownedBotRuntime on alarm.
    {
      const { durable, store, getWebSockets } = createMachineDO()
      store.set(IDENTITY_KEY, { userId: "u_1", machineId: "cm_1", credentialHash: "hash-evict-on" })
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })
      store.set("machine_pending_sync", { onlinePresence: true, ownedBotRuntime: true })
      const ws = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        controlHeartbeat: true,
        lastHeartbeatAckAt: startMs,
      })
      getWebSockets.mockReturnValue([ws])
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T17:20:00.000Z" },
        priorStatus: "online",
      }))
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
      ])
      mockStubFetch.mockClear()

      await durable.alarm()

      const broadcasts = await readStubFetchBodies<{ type?: string; status?: string }>("/community-broadcast")
      expect(broadcasts).toContainEqual(
        expect.objectContaining({ type: "community:machine.status", status: "online" }),
      )
      const runtime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
      expect(runtime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))
      expect(store.has("machine_pending_sync")).toBe(false)
    }

    // 2. Offline failure -> persists offlineLastSeenAt + clearedStatusBotIds -> survives eviction -> succeeds.
    {
      const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-evict-off", true)
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T17:21:00.000Z" }))
        .mockResolvedValueOnce(null)
      mockClearBotActivityPresetsOnDisconnect
        .mockResolvedValueOnce([{ botUserId: "bot-evict", statusEmoji: null, statusText: null }])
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
      await durable.webSocketClose(ws as unknown as WebSocket, 1006, "drop", false)

      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(store.get("machine_pending_sync")).toEqual({
        offlineLastSeenAt: "2026-12-28T17:21:00.000Z",
        clearedStatusBotIds: ["bot-evict"],
        offlineRetryCount: 1,
      })

      const { durable: freshDo, store: freshStore } = createMachineDO()
      for (const [key, val] of store.entries()) freshStore.set(key, val)
      mockFindCredentialByHash.mockResolvedValue({
        credentialId: "cred_1",
        machineId: "cm_1",
        userId: "u_1",
        credentialHash: "hash-evict-off",
        doName: "do_1",
      })
      mockStubFetch.mockResolvedValue(new Response("ok"))
      mockStubFetch.mockClear()

      await freshDo.alarm()

      const retryRuntime = await readStubFetchBodies<{ op?: string; machineId?: string }>("/owned-bot-runtime")
      expect(retryRuntime).toContainEqual({ op: "offline_machine", machineId: "cm_1" })
      const retryBroadcasts = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update")
      expect(retryBroadcasts).toContainEqual(expect.objectContaining({
        type: "community:status.update",
        userId: "bot-evict",
        statusEmoji: null,
        statusText: null,
      }))
      expect(freshStore.has(IDENTITY_KEY)).toBe(false)
      expect(freshStore.has(HANDLE_KEY)).toBe(false)
      expect(freshStore.has("machine_pending_sync")).toBe(false)
    }

    // 3. Offline retry exhaustion cap: after MAX_OFFLINE_SYNC_RETRIES failures, cleans up cleanly.
    {
      const { durable, store } = createMachineDO()
      store.set(IDENTITY_KEY, { userId: "u_1", machineId: "cm_1", credentialHash: "hash-cap" })
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })
      store.set("machine_pending_sync", {
        offlineLastSeenAt: "2026-12-28T17:22:00.000Z",
        offlineRetryCount: 5,
      })
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(null)
      mockFindCredentialByHash.mockResolvedValue({
        credentialId: "cred_1",
        machineId: "cm_1",
        userId: "u_1",
        credentialHash: "hash-cap",
        doName: "do_1",
      })
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValue([])
      mockStubFetch.mockImplementation(async () => new Response("down", { status: 503 }))

      await durable.alarm()

      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has("machine_pending_sync")).toBe(false)
    }
  })

  it("preserves live idle and custom statuses without wiping them to null on alarm or ready", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 10, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-pending-clear", true)
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    store.set("machine_pending_sync", {
      clearedStatusBotIds: ["bot-stale", "bot-idle-live", "bot-custom"],
    })
    mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:10:00.000Z" },
      priorStatus: "online",
    }))
    mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
    mockListBotsForMachine.mockResolvedValue([
      { id: "bot-stale", name: "Stale", discriminator: "0001", description: "" },
      { id: "bot-idle-live", name: "IdleLive", discriminator: "0002", description: "" },
      { id: "bot-custom", name: "Custom", discriminator: "0003", description: "" },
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
    expect(store.get("machine_pending_sync")).toEqual({
      clearedStatusBotIds: ["bot-stale", "bot-idle-live", "bot-custom"],
    })

    // P1-1: bot-idle-live writes ("💤", "Idle") via idle activity, and bot-custom preserves custom status ->
    // BOTH MUST clear themselves from pendingClearedStatusBotIds so alarm/ready NEVER wipes them to (null, null).
    mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
    mockGetProfile.mockReset()
    mockGetProfile
      .mockResolvedValueOnce({ statusEmoji: null, statusText: null })
      .mockResolvedValueOnce({ statusEmoji: "🎯", statusText: "Focusing" })
    mockD1Batch.mockClear()
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-idle-live",
      state: "idle",
    })
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-custom",
      state: "idle",
    })
    expect(mockGetProfile).toHaveBeenCalledTimes(2)
    expect(mockD1Batch).toHaveBeenCalledTimes(1)
    expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-stale"] })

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
    expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-stale"] })

    // Next alarm succeeds: broadcasts (null, null) ONLY for bot-stale, NEVER wiping bot-idle-live or bot-custom!
    mockStubFetch.mockClear()
    await durable.alarm()

    const statusUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(statusUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-stale",
      statusEmoji: null,
      statusText: null,
    }))
    expect(statusUpdates.find((b) => b.userId === "bot-idle-live")).toBeUndefined()
    expect(statusUpdates.find((b) => b.userId === "bot-custom")).toBeUndefined()
    expect(store.has("machine_pending_sync")).toBe(false)

    // Real reconcile ("💤", "Idle") broadcasts non-null idle preset without re-latching pendingClearedStatusBotIds.
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
      { botUserId: "bot-reconciled", statusEmoji: "💤", statusText: "Idle" },
    ])
    mockStubFetch.mockClear()
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
    const reconciledUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(reconciledUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-reconciled",
      statusEmoji: "💤",
      statusText: "Idle",
    }))
    expect(store.has("machine_pending_sync")).toBe(false)
  })

  it("handles DO hibernation activity clear, DB.batch failure latching, and storage error resilience", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 12, 0)
    vi.setSystemTime(startMs)
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
    mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })

    // 1. DO hibernation: persisted clearedStatusBotIds cleared immediately on idle/running activity ->
    //    restarted DO instance alarm NEVER wipes live bot status.
    const hibDo = createMachineDO({ credentialHash: "hash-hib-p13" }, { handle: true })
    hibDo.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-hib"] })
    const hibWs = createMachineSocket({
      userId: "u_1",
      machineId: "cm_1",
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    hibDo.getWebSockets.mockReturnValue([hibWs])
    await sendWsJson(hibDo.durable, hibWs, {
      type: "agent_activity",
      agentId: "bot-hib",
      state: "running",
    })
    expect(hibDo.store.has("machine_pending_sync")).toBe(false)

    const restartedDo = createMachineDO({ credentialHash: "hash-hib-p13" }, { handle: true })
    for (const [k, v] of hibDo.store.entries()) restartedDo.store.set(k, v)
    restartedDo.getWebSockets.mockReturnValue([hibWs])
    mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:12:30.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockClear()
    await restartedDo.durable.alarm()
    const hibAlarmStatus = (await readStubFetchBodies<{ type?: string; userId?: string }>())
      .filter((b) => b.type === "community:status.update" && b.userId === "bot-hib")
    expect(hibAlarmStatus).toHaveLength(0)

    // 2. D1 DB.batch failure keeps bot in pendingClearedStatusBotIds.
    const r5Act = createMachineDO({ credentialHash: "hash-r5-act" }, { handle: true })
    r5Act.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-r5"] })
    const r5Ws = createMachineSocket({ userId: "u_1", machineId: "cm_1", controlHeartbeat: true })
    r5Act.getWebSockets.mockReturnValue([r5Ws])
    mockD1Batch.mockRejectedValueOnce(new Error("D1 batch failure"))
    await sendWsJson(r5Act.durable, r5Ws, {
      type: "agent_activity",
      agentId: "bot-r5",
      state: "running",
    })
    expect(r5Act.store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-r5"] })

    // 3. DO storage error during pendingClearedStatusBotIds sync still delivers upsert_bot without throwing.
    const r5StorageDo = createMachineDO({ credentialHash: "hash-r5-storage" }, { handle: true })
    r5StorageDo.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-r5-storage"] })
    const r5StorageWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", controlHeartbeat: true })
    r5StorageDo.getWebSockets.mockReturnValue([r5StorageWs])
    r5StorageDo.storage.delete.mockRejectedValueOnce(new Error("DO storage delete boom"))
    mockStubFetch.mockClear()
    await expect(sendWsJson(r5StorageDo.durable, r5StorageWs, {
      type: "agent_activity",
      agentId: "bot-r5-storage",
      state: "running",
    })).resolves.toBeUndefined()
    const r5Runtime = await readStubFetchBodies<{ op?: string; botId?: string }>("/owned-bot-runtime")
    expect(r5Runtime).toContainEqual(expect.objectContaining({ op: "upsert_bot", botId: "bot-r5-storage" }))

    // 4. hide_my_bots = 1 (0 visible servers, owner-only direct delivery) with owner UserDO 503:
    //    broadcastBotStatusUpdates returns false -> keeps bot latched in machine_pending_sync for retry!
    const hideDo = createMachineDO({ credentialHash: "hash-hide-503" }, { handle: true })
    hideDo.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-hidden"] })
    const hideWs = createMachineSocket({
      userId: "u_1",
      machineId: "cm_1",
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    hideDo.getWebSockets.mockReturnValue([hideWs])
    mockListVisibleServerIdsForBot.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockTouchMachineHeartbeat.mockResolvedValue(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:13:00.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockImplementation(async () => new Response("unavailable", { status: 503 }))
    await hideDo.durable.alarm()
    expect(hideDo.store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-hidden"] })

    // Next alarm succeeds when owner UserDO recovers -> clears machine_pending_sync!
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    await hideDo.durable.alarm()
    expect(hideDo.store.has("machine_pending_sync")).toBe(false)
  })

  it(
    "serializes alarm cleared-status flush on frameQueue and retains deferred activity bots on DB failure",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 15, 0)
    vi.setSystemTime(startMs)
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
    mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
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
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
        { botUserId: "bot-1", statusEmoji: null, statusText: null },
      ])
      mockStubFetch.mockImplementationOnce(async () => new Response("unavailable", { status: 503 }))
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot One", discriminator: "0001", description: "" },
      ])
      setLiveSockets([])
      await durable.webSocketClose(ws1 as unknown as WebSocket, 1006, "drop", false)
      expect(store.get("machine_pending_sync")).toEqual(expect.objectContaining({
        clearedStatusBotIds: ["bot-1"],
      }))

      // Reconnect: ws2 ready pauses in upsert so agent_activity(bot-1, running) queues right behind it.
      mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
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
      const actPromise = sendWsJson(durable, ws2, {
        type: "agent_activity",
        agentId: "bot-1",
        state: "running",
      })
      releaseUpsert()
      await Promise.all([readyPromise, actPromise])

      // Ready deferred bot-1 without deleting it, and failed DB.batch kept bot-1 latched on disk!
      expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-1"] })

      // Next alarm MUST broadcast STATUS_UPDATE(bot-1, null, null) and clear disk key!
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:15:30.000Z" },
        priorStatus: "online",
      }))
      mockStubFetch.mockClear()
      await durable.alarm()

      const alarmStatus = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update" && b.userId === "bot-1")
      expect(alarmStatus).toContainEqual(expect.objectContaining({
        type: "community:status.update",
        userId: "bot-1",
        statusEmoji: null,
        statusText: null,
      }))
      expect(store.has("machine_pending_sync")).toBe(false)
    }

    // (b) agent_activity(running) queued ahead of handleMachineAlarm() on frameQueue succeeds in D1 ->
    //     removes bot-2 from pendingClearedStatusBotIds -> alarm's queued flush emits 0 null/null clears!
    {
      const { durable, store, getWebSockets } = createMachineDO({ credentialHash: "hash-r2-p11b" }, { handle: true })
      store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-2"] })
      const ws = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        controlHeartbeat: true,
        lastHeartbeatAckAt: startMs,
      })
      getWebSockets.mockReturnValue([ws])
      let releaseBatch!: () => void
      mockD1Batch.mockImplementationOnce(
        (statements: unknown[]) => new Promise((resolve) => {
          releaseBatch = () => resolve(statements.map(() => ({ success: true, meta: { changes: 1 } })))
        }),
      )
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:16:00.000Z" },
        priorStatus: "online",
      }))
      mockStubFetch.mockClear()

      const actPromise = sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-2",
        state: "running",
      })
      await vi.waitFor(() => expect(releaseBatch).toBeTypeOf("function"))

      // Alarm starts while agent_activity is mid-D1-batch on frameQueue.
      const alarmPromise = durable.alarm()
      await Promise.resolve()
      await Promise.resolve()
      releaseBatch()
      await Promise.all([actPromise, alarmPromise])

      const nullClears = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter(
        (b) => b.type === "community:status.update"
          && b.userId === "bot-2"
          && b.statusEmoji === null
          && b.statusText === null,
      )
      expect(nullClears).toHaveLength(0)
      expect(store.has("machine_pending_sync")).toBe(false)
    }
  })

  it(
    "wipes ghost clones/context on back-to-back ready#2 and preserves live post-connect/post-hibernation activity",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 0, 0)
    vi.setSystemTime(startMs)
    const runtimeBodies: Array<{
      op?: string
      bots?: Array<{
        botId: string
        preserveExistingClones?: boolean
        preserveExistingContextUsage?: boolean
      }>
    }> = []

    // Part 1: back-to-back ready#1 superseded before replace_machine -> ready#2 wipes ghost clones/context.
    {
      const { durable, ws: ws1, getWebSockets } = createConnectedMachineDO()
      const ws2 = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          runtimeBodies.push(await req.clone().json() as (typeof runtimeBodies)[number])
        }
        return new Response("ok")
      })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot", discriminator: "0001", description: "" },
      ])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])

      let resolveD1Ready1!: (v: unknown) => void
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId
        .mockImplementationOnce(() => new Promise((resolve) => { resolveD1Ready1 = resolve }))
        .mockResolvedValue(makeMachineTransition({
          machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T17:00:00.000Z" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))

      getWebSockets.mockReturnValue([ws1, ws2])
      const p1 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      await vi.waitFor(() => expect(resolveD1Ready1).toBeTypeOf("function"))

      const p2 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      resolveD1Ready1(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T17:00:00.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      }))
      await Promise.all([p1, p2])

      expect(runtimeBodies).toHaveLength(1)
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [expect.objectContaining({
          botId: "bot-1",
          preserveExistingClones: false,
          preserveExistingContextUsage: false,
        })],
      }))
      expect((ws2._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      // Steady-state ready#3 preserves clones & context.
      runtimeBodies.length = 0
      await sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [expect.objectContaining({
          botId: "bot-1",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
        })],
      }))
    }

    // Part 2: transient replace_machine failure -> live activity -> quota ready#2 -> alarm recovery ->
    // N-1 rolling-deploy socket -> post-hibernation fresh isolate.
    {
      const { durable, ws, getWebSockets } = createConnectedMachineDO()
      getWebSockets.mockReturnValue([ws])
      runtimeBodies.length = 0
      let failRuntime = true
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          runtimeBodies.push(await req.clone().json() as (typeof runtimeBodies)[number])
          if (failRuntime) return new Response("unavailable", { status: 503 })
        }
        return new Response("ok")
      })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-active", name: "Active", discriminator: "0001", description: "" },
        { id: "bot-idle", name: "Idle", discriminator: "0002", description: "" },
      ])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:00.000Z" },
        priorStatus: "offline",
        priorDaemonVersion: "0.2.0",
      }))

      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect((ws._attachment as { runtimeSynced?: boolean; firstReadySeq?: number } | null)).toMatchObject({
        runtimeSynced: false,
      })
      expect((ws._attachment as { firstReadySeq?: number } | null)?.firstReadySeq).toBeUndefined()

      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      await sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-active",
        state: "running",
      })

      runtimeBodies.length = 0
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:05.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      }))
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-active"], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")).toMatchObject({
        preserveExistingClones: true,
        preserveExistingContextUsage: true,
      })
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")).toMatchObject({
        preserveExistingClones: false,
        preserveExistingContextUsage: false,
      })

      failRuntime = false
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:00:30.000Z" },
        priorStatus: "online",
      }))
      await durable.alarm()
      expect((ws._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      runtimeBodies.length = 0
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.every((b) => b.preserveExistingClones && b.preserveExistingContextUsage))
        .toBe(true)

      // N-1 rolling-deploy socket (controlHeartbeat: true, runtimeSynced: undefined).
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
      expect((legacyWs._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      // Post-hibernation fresh isolate with { controlHeartbeat: true, runtimeSynced: false }.
      const { durable: wokenDo, getWebSockets: wokenGetWs } = createConnectedMachineDO()
      const wokenWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        authenticated: true,
        controlHeartbeat: true,
        runtimeSynced: false,
      })
      wokenGetWs.mockReturnValue([wokenWs])
      await sendWsJson(wokenDo, wokenWs, {
        type: "agent_activity",
        agentId: "bot-active",
        state: "idle",
      })
      runtimeBodies.length = 0
      await sendWsJson(wokenDo, wokenWs, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")).toMatchObject({
        preserveExistingClones: true,
        preserveExistingContextUsage: true,
      })
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")).toMatchObject({
        preserveExistingClones: false,
        preserveExistingContextUsage: false,
      })
    }
  })

  it(
    "fences force-close across offline cleanup, ready, recoverClosedReady, alarm, activity, and HANDLE_KEY put",
    async () => {
    // 1. Force-close mid-clearBotActivityPresetsOnDisconnect in offline cleanup.
    {
      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("hash-force-close", true)
      let releaseClear!: (bots: Array<{ botUserId: string; statusEmoji: null; statusText: null }>) => void
      mockMarkMachineOffline.mockResolvedValueOnce(
        makeOfflineRow({ lastSeenAt: "2026-12-28T18:15:00.000Z" }),
      )
      mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(
        () => new Promise((resolve) => { releaseClear = resolve }),
      )
      mockStubFetch.mockResolvedValue(new Response("unavailable", { status: 503 }))

      setLiveSockets([])
      const closePromise = durable.webSocketClose(ws as unknown as WebSocket, 1006, "drop", false)
      await vi.waitFor(() => expect(releaseClear).toBeTypeOf("function"))

      storage.setAlarm.mockClear()
      const fcResp = await durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcResp.status).toBe(200)
      releaseClear([{ botUserId: "bot-1", statusEmoji: null, statusText: null }])
      await closePromise

      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has("machine_pending_sync")).toBe(false)
      expect(storage.setAlarm).not.toHaveBeenCalled()
    }

    // 2. Force-close mid-handleReadyFrame D1 transition.
    {
      const r2 = setupReadyRace("hash-force-close-ready", false)
      let releaseReadyD1!: (v: unknown) => void
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockImplementationOnce(
        () => new Promise((resolve) => { releaseReadyD1 = resolve }),
      )
      mockStubFetch.mockResolvedValue(new Response("ok"))
      mockStubFetch.mockClear()
      r2.storage.setAlarm.mockClear()

      r2.setLiveSockets([r2.ws])
      const readyPromise = sendWsJson(r2.durable, r2.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseReadyD1).toBeTypeOf("function"))

      await r2.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releaseReadyD1(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:16:00.000Z" },
        priorStatus: "offline",
      }))
      await readyPromise

      expect(r2.store.has(IDENTITY_KEY)).toBe(false)
      expect(r2.store.has(HANDLE_KEY)).toBe(false)
      expect(r2.store.has("machine_pending_sync")).toBe(false)
      expect(r2.storage.setAlarm).not.toHaveBeenCalled()
      const readyBroadcasts = (await readStubFetchBodies<{ type?: string }>())
        .filter((b) => b.type === "community:machine.updated")
      expect(readyBroadcasts).toHaveLength(0)
    }

    // 3. Force-close while ready awaits listBotsForMachine AND close is queued behind it on frameQueue.
    {
      const r3 = setupReadyRace("hash-fc-listbots", false)
      let releaseListBots!: (
        bots: Array<{ id: string; name: string; discriminator: string; description: string }>,
      ) => void
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:17:00.000Z" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListBotsForMachine.mockImplementationOnce(
        () => new Promise((resolve) => { releaseListBots = resolve }),
      )
      mockMarkMachineOffline.mockClear()
      mockStubFetch.mockResolvedValue(new Response("ok"))
      r3.storage.setAlarm.mockClear()

      r3.setLiveSockets([r3.ws])
      const r3Ready = sendWsJson(r3.durable, r3.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseListBots).toBeTypeOf("function"))

      r3.setLiveSockets([])
      const r3Close = r3.durable.webSocketClose(r3.ws as unknown as WebSocket, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()

      await r3.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releaseListBots([])
      await Promise.all([r3Ready, r3Close])

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(r3.store.has(IDENTITY_KEY)).toBe(false)
      expect(r3.store.has(HANDLE_KEY)).toBe(false)
      expect(r3.store.has("machine_pending_sync")).toBe(false)
      expect(r3.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 4. Force-close mid-recoverClosedReady when markIdentityOffline rejects + mid-storage.put(IDENTITY_KEY).
    {
      const r4 = setupReadyRace("hash-fc-recover", false)
      let rejectMarkOffline!: (err: Error) => void
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:18:00.000Z" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(async () => {
        r4.setLiveSockets([])
        return []
      })
      mockListBotsForMachine.mockResolvedValueOnce([])
      mockMarkMachineOffline.mockImplementationOnce(
        () => new Promise((_, reject) => { rejectMarkOffline = reject }),
      )
      r4.storage.setAlarm.mockClear()
      r4.setLiveSockets([r4.ws])
      const r4Ready = sendWsJson(r4.durable, r4.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(rejectMarkOffline).toBeTypeOf("function"))

      await r4.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      rejectMarkOffline(new Error("D1 offline mark boom"))
      await r4Ready

      expect(r4.store.has(IDENTITY_KEY)).toBe(false)
      expect(r4.store.has("machine_pending_sync")).toBe(false)
      expect(r4.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 5. Force-close while handleMachineAlarm awaits getMachineByIdForUser.
    {
      const r5 = createMachineDO({ credentialHash: "hash-fc-alarm" }, { handle: true })
      r5.getWebSockets.mockReturnValue([])
      let releaseLookup!: (row: unknown) => void
      mockGetMachineByIdForUser.mockImplementationOnce(
        () => new Promise((resolve) => { releaseLookup = resolve }),
      )
      mockMarkMachineOffline.mockClear()
      mockStubFetch.mockClear()
      r5.storage.setAlarm.mockClear()

      const alarmPromise = r5.durable.alarm()
      await vi.waitFor(() => expect(releaseLookup).toBeTypeOf("function"))

      await r5.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releaseLookup(makeOnlineRow("2020-01-01T00:00:00.000Z"))
      await alarmPromise

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r5.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 6. Force-close mid-handleActivityFrame blocks DB.batch, pendingClearedStatusBotIds, upsert_bot, model obs.
    {
      const r6 = setupReadyRace("hash-fc-activity", true)
      r6.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-fc"] })
      let releaseProfile!: (p: { statusEmoji: null; statusText: null }) => void
      mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockImplementationOnce(
        () => new Promise((resolve) => { releaseProfile = resolve }),
      )
      mockD1Batch.mockClear()
      mockRecordBotModelObservation.mockClear()
      mockStubFetch.mockClear()
      r6.setLiveSockets([r6.ws])
      const actPromise = sendWsJson(r6.durable, r6.ws, {
        type: "agent_activity",
        agentId: "bot-fc",
        state: "running",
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
      await vi.waitFor(() => expect(releaseProfile).toBeTypeOf("function"))
      await r6.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releaseProfile({ statusEmoji: null, statusText: null })
      await actPromise

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockRecordBotModelObservation).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r6.store.has("machine_pending_sync")).toBe(false)
    }

    // 7. Force-close mid-storage.put(IDENTITY_KEY) in recoverClosedReady catch deletes IDENTITY_KEY back.
    {
      const r7 = setupReadyRace("hash-fc-put-id", false)
      let releasePutId!: () => void
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:19:00.000Z" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(async () => {
        r7.setLiveSockets([])
        return []
      })
      mockListBotsForMachine.mockResolvedValueOnce([])
      mockMarkMachineOffline.mockRejectedValueOnce(new Error("D1 offline throw"))
      const origPut = r7.storage.put.getMockImplementation()
      r7.storage.put.mockImplementation(async (keyOrEntries, val) => {
        if (keyOrEntries === IDENTITY_KEY) {
          r7.store.set(keyOrEntries, val)
          await new Promise<void>((resolve) => { releasePutId = resolve })
          return
        }
        if (origPut) await origPut(keyOrEntries, val)
        else if (typeof keyOrEntries === "string") r7.store.set(keyOrEntries, val)
      })
      r7.storage.setAlarm.mockClear()
      r7.setLiveSockets([r7.ws])
      const r7Ready = sendWsJson(r7.durable, r7.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releasePutId).toBeTypeOf("function"))

      await r7.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releasePutId()
      await r7Ready

      expect(r7.store.has(IDENTITY_KEY)).toBe(false)
      expect(r7.store.has("machine_pending_sync")).toBe(false)
      expect(r7.storage.setAlarm).not.toHaveBeenCalled()
    }

    // 8. P2-1: Force-close mid-storage.put(HANDLE_KEY) in handleReadyFrame rolls back HANDLE_KEY.
    {
      const r8 = setupReadyRace("hash-fc-put-handle", false)
      let releasePutHandle!: () => void
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:20:00.000Z" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValueOnce([])
      const origPut = r8.storage.put.getMockImplementation()
      r8.storage.put.mockImplementation(async (keyOrEntries, val) => {
        if (keyOrEntries === HANDLE_KEY) {
          r8.store.set(keyOrEntries, val)
          await new Promise<void>((resolve) => { releasePutHandle = resolve })
          return
        }
        if (origPut) await origPut(keyOrEntries, val)
        else if (typeof keyOrEntries === "string") r8.store.set(keyOrEntries, val)
      })
      r8.storage.setAlarm.mockClear()
      r8.setLiveSockets([r8.ws])
      const r8Ready = sendWsJson(r8.durable, r8.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releasePutHandle).toBeTypeOf("function"))

      await r8.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      releasePutHandle()
      await r8Ready

      expect(r8.store.has(HANDLE_KEY)).toBe(false)
      expect(r8.store.has("machine_pending_sync")).toBe(false)
      expect(r8.storage.setAlarm).not.toHaveBeenCalled()
    }
  })

  it("handles transient pending-sync hydration error in ready without escaping webSocketMessage", async () => {
    const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("hash-hydrate-err", true)
    store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-disk-preserved"] })
    mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:25:00.000Z" },
      priorStatus: "offline",
    }))
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockListBotsForMachine.mockResolvedValueOnce([])
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))

    // Initial hydrate in handleReadyFrame fails once -> next persist inside ready hydrates-and-merges disk key!
    let pendingSyncReads = 0
    const origGet = storage.get.getMockImplementation()
    storage.get.mockImplementation(async (key: string) => {
      if (key === "machine_pending_sync") {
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
    const statusUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(statusUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-disk-preserved",
      statusEmoji: null,
      statusText: null,
    }))
    expect(store.has("machine_pending_sync")).toBe(false)
  })

  it("keeps pendingClearedStatusBotIds latched when handleActivityFrame status broadcast fails", async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 18, 30, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-bcast-fail", true)
    ws.serializeAttachment({
      ...(ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-bcast-fail"] })
    mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
    mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])
    mockStubFetch.mockImplementation(async (req: Request) => {
      if (new URL(req.url).pathname === "/owned-bot-runtime") {
        return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      }
      return new Response("room unavailable", { status: 503 })
    })

    setLiveSockets([ws])
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-bcast-fail",
      state: "idle",
    })

    // D1 batch succeeded, but Room DO broadcast failed -> bot's exact newer D1 status
    // ("💤", "Idle") MUST stay latched in pendingStatusUpdates for alarm retry.
    expect(store.get("machine_pending_sync")).toEqual({
      pendingStatusUpdates: {
        "bot-bcast-fail": { statusEmoji: "💤", statusText: "Idle" },
      },
    })

    // A second same-state agent_activity frame (no-op profile write because cached/D1 status is
    // already Idle) MUST NOT prematurely clear pendingStatusUpdates before alarm retries.
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-bcast-fail",
      state: "idle",
    })
    expect(store.get("machine_pending_sync")).toEqual({
      pendingStatusUpdates: {
        "bot-bcast-fail": { statusEmoji: "💤", statusText: "Idle" },
      },
    })

    // Once broadcast recovers, the next alarm retries the persisted Idle status and clears machine_pending_sync.
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:30:30.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockClear()
    await durable.alarm()

    const retryUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
      isBot?: boolean
    }>()).filter((b) => b.type === "community:status.update")
    expect(retryUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-bcast-fail",
      statusEmoji: "💤",
      statusText: "Idle",
      isBot: true,
    }))
    expect(store.has("machine_pending_sync")).toBe(false)
  })

  it(
    "retries failed status updates on alarm, keeps active on ready, and clears on bot:removed",
    async () => {
    vi.useFakeTimers()
    const startMs = Date.UTC(2026, 11, 28, 19, 0, 0)
    vi.setSystemTime(startMs)
    const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-pending-status", true)
    ws.serializeAttachment({
      ...(ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
    mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])
    setLiveSockets([ws])

    // 1. agent_activity(stopping) fails broadcast -> persists Idle in pendingStatusUpdates.
    mockStubFetch.mockImplementation(async (req: Request) => {
      if (new URL(req.url).pathname === "/owned-bot-runtime") {
        return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      }
      return new Response("room unavailable", { status: 503 })
    })
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-stop-fail",
      state: "stopping",
    })
    expect(store.get("machine_pending_sync")).toEqual({
      pendingStatusUpdates: {
        "bot-stop-fail": { statusEmoji: "💤", statusText: "Idle" },
      },
    })

    // 2. Newer agent_activity(running) succeeds broadcast -> clears pending Idle so alarm won't overwrite Working.
    mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    await sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot-stop-fail",
      state: "running",
    })
    expect(store.has("machine_pending_sync")).toBe(false)

    // 3. machine-ready reconcile fails STATUS_UPDATE broadcast -> persists pendingStatusUpdates -> alarm retries.
    mockUpsertMachineByMachineId.mockResolvedValue(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
      { botUserId: "bot-reconcile", statusEmoji: "💤", statusText: "Idle" },
    ])
    mockStubFetch.mockImplementation(async (req: Request) => {
      const path = new URL(req.url).pathname
      const isBroadcast =
        path === "/room/server-broadcast"
        || path === "/community-broadcast"
        || path === "/community-broadcast-batch"
      if (isBroadcast) {
        return new Response("room down", { status: 503 })
      }
      return new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 })
    })
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
    expect((store.get("machine_pending_sync") as Record<string, unknown>)?.pendingStatusUpdates).toEqual({
      "bot-reconcile": { statusEmoji: "💤", statusText: "Idle" },
    })

    // 3b. Ready frame reporting runningAgents drops stale Idle,
    //     but keeps & flushes a pending Working status update (P1-2).
    store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-reconcile": { statusEmoji: "💤", statusText: "Idle" },
        "bot-working-pending": { statusEmoji: "⚡", statusText: "Working on it" },
      },
    })
    const keepRunning = setupReadyRace("hash-keep-working", true)
    keepRunning.ws.serializeAttachment({
      ...(keepRunning.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    keepRunning.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-reconcile": { statusEmoji: "💤", statusText: "Idle" },
        "bot-working-pending": { statusEmoji: "⚡", statusText: "Working on it" },
      },
    })
    keepRunning.setLiveSockets([keepRunning.ws])
    mockStubFetch.mockResolvedValue(
      new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }),
    )
    mockStubFetch.mockClear()
    await sendWsJson(
      keepRunning.durable,
      keepRunning.ws,
      makeReadyFrame({ runningAgents: ["bot-reconcile", "bot-working-pending"] }),
    )
    const readyFlushed = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
      isBot?: boolean
    }>()).filter((b) => b.type === "community:status.update")
    expect(readyFlushed).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-working-pending",
      statusEmoji: "⚡",
      statusText: "Working on it",
      isBot: true,
    }))
    expect(readyFlushed.some((b) => b.userId === "bot-reconcile")).toBe(false)
    expect(keepRunning.store.has("machine_pending_sync")).toBe(false)

    // 3c. P1-1: /push bot:removed clears pending Working so alarm never resurrects zombie status.
    const removed = setupReadyRace("hash-bot-removed-clear", true)
    removed.ws.serializeAttachment({
      ...(removed.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    removed.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-zombie": { statusEmoji: "⚡", statusText: "Working on it" },
      },
      clearedStatusBotIds: ["bot-zombie"],
    })
    removed.setLiveSockets([removed.ws])
    mockStubFetch.mockResolvedValue(
      new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }),
    )
    await removed.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-zombie", reason: "deleted" }),
      }),
    )
    expect(removed.store.has("machine_pending_sync")).toBe(false)
    mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T19:00:15.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockClear()
    await removed.durable.alarm()
    const zombieBodies = (await readStubFetchBodies<{
      type?: string
      userId?: string
    }>()).filter((b) => b.type === "community:status.update" && b.userId === "bot-zombie")
    expect(zombieBodies).toEqual([])

    // 3d. Re-trigger failed reconcile broadcast and verify heartbeat alarm retries & clears it.
    mockStubFetch.mockImplementation(async (req: Request) => {
      const path = new URL(req.url).pathname
      const isBroadcast =
        path === "/room/server-broadcast"
        || path === "/community-broadcast"
        || path === "/community-broadcast-batch"
      if (isBroadcast) {
        return new Response("room down", { status: 503 })
      }
      return new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 })
    })
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-reconcile"] }))
    expect((store.get("machine_pending_sync") as Record<string, unknown>)?.pendingStatusUpdates).toBeUndefined()

    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
      { botUserId: "bot-reconcile-2", statusEmoji: "💤", statusText: "Idle" },
    ])
    await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
    expect((store.get("machine_pending_sync") as Record<string, unknown>)?.pendingStatusUpdates).toEqual({
      "bot-reconcile-2": { statusEmoji: "💤", statusText: "Idle" },
    })

    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }))
    mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T19:00:30.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockClear()
    await durable.alarm()
    const alarmBodies = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
      isBot?: boolean
    }>()).filter((b) => b.type === "community:status.update")
    expect(alarmBodies).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-reconcile-2",
      statusEmoji: "💤",
      statusText: "Idle",
      isBot: true,
    }))
    expect(store.has("machine_pending_sync")).toBe(false)

    // 4. Persisted pendingStatusUpdates survives DO eviction / cold hydration and retries on alarm.
    const cold = setupReadyRace("hash-cold-pending-status", true)
    cold.ws.serializeAttachment({
      ...(cold.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    cold.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-cold-hydrated": { statusEmoji: "💤", statusText: "Idle" },
        "": { statusEmoji: null, statusText: null },
      },
    })
    cold.setLiveSockets([cold.ws])
    mockStubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }))
    mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
      machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T19:01:00.000Z" },
      priorStatus: "online",
    }))
    mockStubFetch.mockClear()
    await cold.durable.alarm()
    const coldBodies = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
      isBot?: boolean
    }>()).filter((b) => b.type === "community:status.update")
    expect(coldBodies).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-cold-hydrated",
      statusEmoji: "💤",
      statusText: "Idle",
      isBot: true,
    }))
    expect(cold.store.has("machine_pending_sync")).toBe(false)

    // 5. setPendingStatusUpdate bounds pendingStatusUpdates at MAX_PENDING_CLEARED_STATUS_BOT_IDS (64).
    const {
      createMachineRuntimeSyncState,
      MAX_PENDING_CLEARED_STATUS_BOT_IDS,
      setPendingStatusUpdate,
    } = await import("./internal")
    const bounded = createMachineRuntimeSyncState()
    for (let i = 0; i < MAX_PENDING_CLEARED_STATUS_BOT_IDS + 4; i += 1) {
      setPendingStatusUpdate(bounded, `bot-${i}`, { statusEmoji: "💤", statusText: "Idle" })
    }
    expect(bounded.pendingStatusUpdates.size).toBe(MAX_PENDING_CLEARED_STATUS_BOT_IDS)
    expect(bounded.pendingStatusUpdates.has("bot-0")).toBe(false)
    expect(bounded.pendingStatusUpdates.has(`bot-${MAX_PENDING_CLEARED_STATUS_BOT_IDS + 3}`)).toBe(true)
  })

  it("fences bot:removed mid-reconcile and mid-flush broadcast failure via lifecycle generation", async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 10, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: bot:removed arrives while reconcileBotActivityFromRunningAgents is in flight.
    const midReconcile = setupReadyRace("hash-removed-mid-reconcile", true)
    midReconcile.ws.serializeAttachment({
      ...(midReconcile.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    midReconcile.setLiveSockets([midReconcile.ws])
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    let releaseReconcile!: () => void
    mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseReconcile = () => resolve([
          { botUserId: "bot-del-reconcile", statusEmoji: "💤", statusText: "Idle" },
          { botUserId: "bot-keep-reconcile", statusEmoji: "💤", statusText: "Idle" },
        ])
      }),
    )
    mockStubFetch.mockResolvedValue(
      new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }),
    )
    mockStubFetch.mockClear()

    const readyA = sendWsJson(midReconcile.durable, midReconcile.ws, makeReadyFrame({ runningAgents: [] }))
    await vi.waitFor(() => expect(releaseReconcile).toBeTypeOf("function"))
    await midReconcile.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-del-reconcile", reason: "deleted" }),
      }),
    )
    releaseReconcile()
    await readyA

    const reconcileUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(reconcileUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-keep-reconcile",
      statusEmoji: "💤",
      statusText: "Idle",
    }))
    expect(reconcileUpdates.some((b) => b.userId === "bot-del-reconcile")).toBe(false)
    expect(midReconcile.store.has("machine_pending_sync")).toBe(false)

    // Part B: bot:removed arrives while flushPendingClearedStatuses broadcast fails -> never re-queued.
    const midFlush = setupReadyRace("hash-removed-mid-flush", true)
    midFlush.ws.serializeAttachment({
      ...(midFlush.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    midFlush.setLiveSockets([midFlush.ws])
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
      { botUserId: "bot-del-bcast", statusEmoji: "💤", statusText: "Idle" },
      { botUserId: "bot-keep-bcast", statusEmoji: "💤", statusText: "Idle" },
    ])
    let releaseBroadcastFail!: () => void
    let broadcastIntercepted = false
    mockStubFetch.mockImplementation(async (req: Request) => {
      const path = new URL(req.url).pathname
      const isBroadcast =
        path === "/room/server-broadcast"
        || path === "/community-broadcast"
        || path === "/community-broadcast-batch"
      if (isBroadcast && !broadcastIntercepted) {
        broadcastIntercepted = true
        await new Promise<void>((resolve) => { releaseBroadcastFail = resolve })
        return new Response("room down", { status: 503 })
      }
      if (isBroadcast) return new Response("room down", { status: 503 })
      return new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 })
    })

    const readyB = sendWsJson(midFlush.durable, midFlush.ws, makeReadyFrame({ runningAgents: [] }))
    await vi.waitFor(() => expect(releaseBroadcastFail).toBeTypeOf("function"))
    await midFlush.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-del-bcast", reason: "deleted" }),
      }),
    )
    releaseBroadcastFail()
    await readyB

    expect(
      (midFlush.store.get("machine_pending_sync") as Record<string, unknown>)?.pendingStatusUpdates,
    ).toEqual({
      "bot-keep-bcast": { statusEmoji: "💤", statusText: "Idle" },
    })
  })

  it("drops stale pendingStatusUpdates on offline teardown and non-running ready snapshots", async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 20, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: offline teardown clears pendingStatusUpdates and only flushes (null, null) clears.
    const offline = setupReadyRace("hash-offline-drop-pending", true)
    offline.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-stale-working": { statusEmoji: "⚡", statusText: "Working on it" },
        "bot-stale-idle": { statusEmoji: "💤", statusText: "Idle" },
      },
    })
    mockMarkMachineOffline.mockReset()
    mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
    mockClearBotActivityPresetsOnDisconnect.mockReset()
    mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
      { botUserId: "bot-cleared-offline", statusEmoji: null, statusText: null },
    ])
    mockStubFetch.mockResolvedValue(
      new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }),
    )
    mockStubFetch.mockClear()

    offline.setLiveSockets([])
    await offline.durable.webSocketClose(offline.ws as unknown as WebSocket, 1006, "drop", false)

    const offlineUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(offlineUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-cleared-offline",
      statusEmoji: null,
      statusText: null,
    }))
    expect(offlineUpdates.some((b) => b.userId === "bot-stale-working")).toBe(false)
    expect(offlineUpdates.some((b) => b.userId === "bot-stale-idle")).toBe(false)
    expect(offline.store.has("machine_pending_sync")).toBe(false)

    // Part B: authoritative ready with empty runningAgents drops stale Working, flushes Idle.
    const readyNonRunning = setupReadyRace("hash-ready-drop-stale-working", true)
    readyNonRunning.ws.serializeAttachment({
      ...(readyNonRunning.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    readyNonRunning.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-stopped-working": { statusEmoji: "⚡", statusText: "Working on it" },
        "bot-stopped-idle": { statusEmoji: "💤", statusText: "Idle" },
      },
    })
    readyNonRunning.setLiveSockets([readyNonRunning.ws])
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockStubFetch.mockClear()

    await sendWsJson(
      readyNonRunning.durable,
      readyNonRunning.ws,
      makeReadyFrame({ runningAgents: [] }),
    )

    const readyUpdates = (await readStubFetchBodies<{
      type?: string
      userId?: string
      statusEmoji?: string | null
      statusText?: string | null
    }>()).filter((b) => b.type === "community:status.update")
    expect(readyUpdates).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-stopped-idle",
      statusEmoji: "💤",
      statusText: "Idle",
    }))
    expect(readyUpdates.some((b) => b.userId === "bot-stopped-working")).toBe(false)
    expect(readyNonRunning.store.has("machine_pending_sync")).toBe(false)
  })

  it(
    "preserves deferred pending statuses on superseded ready and drops removed pre-existing pending on 503",
    async () => {
    const startMs = Date.UTC(2026, 11, 28, 19, 30, 0)
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])

    // Part A: superseded ready with deferBotIds preserves both pending Idle and clearedStatusBotIds.
    const deferred = setupReadyRace("hash-ready-defer-preserve", true)
    deferred.ws.serializeAttachment({
      ...(deferred.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    deferred.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-defer-idle": { statusEmoji: "💤", statusText: "Idle" },
      },
      clearedStatusBotIds: ["bot-defer-cleared"],
    })
    deferred.setLiveSockets([deferred.ws])
    let releaseUpsert!: () => void
    mockUpsertMachineByMachineId.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseUpsert = () => resolve(raceReadyResult())
      }),
    )
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    mockGetBotBinding.mockResolvedValue(null)
    mockStubFetch.mockResolvedValue(
      new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 }),
    )
    mockStubFetch.mockClear()

    const readyPromise = sendWsJson(
      deferred.durable,
      deferred.ws,
      makeReadyFrame({ runningAgents: ["bot-defer-idle", "bot-defer-cleared"] }),
    )
    await vi.waitFor(() => expect(releaseUpsert).toBeTypeOf("function"))

    // Newer activity frames bump latestActivitySeqByBotId > readySeq before ready reconciles.
    const act1 = sendWsJson(deferred.durable, deferred.ws, {
      type: "agent_activity",
      agentId: "bot-defer-idle",
      state: "idle",
    })
    const act2 = sendWsJson(deferred.durable, deferred.ws, {
      type: "agent_activity",
      agentId: "bot-defer-cleared",
      state: "idle",
    })
    releaseUpsert()
    await Promise.all([readyPromise, act1, act2])

    expect(deferred.store.get("machine_pending_sync")).toEqual({
      pendingStatusUpdates: {
        "bot-defer-idle": { statusEmoji: "💤", statusText: "Idle" },
      },
      clearedStatusBotIds: ["bot-defer-cleared"],
    })

    // Part B: pre-existing pendingStatusUpdates + clearedStatusBotIds hit 503 while bot:removed
    // lands mid-await (even if /push hydration fails) -> lifecycle check purges removed bot.
    const purged = setupReadyRace("hash-preexisting-removed-mid-503", true)
    purged.ws.serializeAttachment({
      ...(purged.ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      lastHeartbeatAckAt: startMs,
    })
    purged.store.set("machine_pending_sync", {
      pendingStatusUpdates: {
        "bot-pre-removed": { statusEmoji: "💤", statusText: "Idle" },
        "bot-pre-kept": { statusEmoji: "💤", statusText: "Idle" },
      },
      clearedStatusBotIds: ["bot-cleared-removed"],
    })
    purged.setLiveSockets([purged.ws])
    mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
    mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
    let release503!: () => void
    let intercepted = false
    mockStubFetch.mockImplementation(async (req: Request) => {
      const path = new URL(req.url).pathname
      const isBroadcast =
        path === "/room/server-broadcast"
        || path === "/community-broadcast"
        || path === "/community-broadcast-batch"
      if (isBroadcast && !intercepted) {
        intercepted = true
        await new Promise<void>((resolve) => { release503 = resolve })
        return new Response("room down", { status: 503 })
      }
      if (isBroadcast) return new Response("room down", { status: 503 })
      return new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 })
    })

    const readyPurge = sendWsJson(purged.durable, purged.ws, makeReadyFrame({ runningAgents: [] }))
    await vi.waitFor(() => expect(release503).toBeTypeOf("function"))
    // Simulate /push bot:removed bumping lifecycle gen while storage.get fails for /push hydration.
    const origGet = purged.storage.get.getMockImplementation()
    let failPushHydration = true
    purged.storage.get.mockImplementation(async (key: string) => {
      if (key === "machine_pending_sync" && failPushHydration) {
        throw new Error("transient storage error")
      }
      return origGet ? origGet(key) : purged.store.get(key)
    })
    await purged.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-pre-removed", reason: "deleted" }),
      }),
    )
    await purged.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-cleared-removed", reason: "deleted" }),
      }),
    )
    failPushHydration = false
    release503()
    await readyPurge

    expect(purged.store.get("machine_pending_sync")).toEqual({
      onlinePresence: true,
      pendingStatusUpdates: {
        "bot-pre-kept": { statusEmoji: "💤", statusText: "Idle" },
      },
    })
  })

  it("fences bot:removed mid-disconnect clearBotActivityPresetsOnDisconnect via lifecycle seq", async () => {
    mockListVisibleServerIdsForBot.mockResolvedValue(["srv_1"])
    const offline = setupReadyRace("hash-removed-mid-disconnect", true)
    mockMarkMachineOffline.mockReset()
    mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
    let releaseClear!: () => void
    mockClearBotActivityPresetsOnDisconnect.mockReset()
    mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseClear = () => resolve([
          { botUserId: "bot-del-disc", statusEmoji: null, statusText: null },
          { botUserId: "bot-keep-disc", statusEmoji: null, statusText: null },
        ])
      }),
    )
    mockStubFetch.mockImplementation(async (req: Request) => {
      const path = new URL(req.url).pathname
      const isBroadcast =
        path === "/room/server-broadcast"
        || path === "/community-broadcast"
        || path === "/community-broadcast-batch"
      if (isBroadcast) return new Response("room down", { status: 503 })
      return new Response(JSON.stringify({ sent: 1, ok: true }), { status: 200 })
    })
    mockStubFetch.mockClear()

    offline.setLiveSockets([])
    const closePromise = offline.durable.webSocketClose(
      offline.ws as unknown as WebSocket,
      1006,
      "drop",
      false,
    )
    await vi.waitFor(() => expect(releaseClear).toBeTypeOf("function"))

    await offline.durable.fetch(
      new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot-del-disc", reason: "deleted" }),
      }),
    )
    releaseClear()
    await closePromise

    const statusBodies = (await readStubFetchBodies<{
      type?: string
      userId?: string
    }>()).filter((b) => b.type === "community:status.update")
    expect(statusBodies).toContainEqual(expect.objectContaining({
      type: "community:status.update",
      userId: "bot-keep-disc",
    }))
    expect(statusBodies.some((b) => b.userId === "bot-del-disc")).toBe(false)
    expect(offline.store.get("machine_pending_sync")).toEqual({
      clearedStatusBotIds: ["bot-keep-disc"],
      offlineLastSeenAt: "2026-07-06T00:00:00.000Z",
      offlineRetryCount: 1,
    })
  })
})

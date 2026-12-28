import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CFResponse,
  cleanupHarness,
  createConnectedMachineDO,
  createDO,
  createMachineDO,
  createMachineSocket,
  makeMachineTransition,
  makeReadyFrame,
  mockClearBotActivityPresetsOnDisconnect,
  mockCreateDb,
  mockD1Batch,
  mockFindCredentialByHash,
  mockGetBotBinding,
  mockGetMachineByIdForUser,
  mockGetNextPendingDiagnosticDeadlineForMachine,
  mockGetProfile,
  mockListBotsForMachine,
  mockListServerIdsForUser,
  mockListVisibleServerIdsForBot,
  mockMarkMachineOffline,
  mockMarkMachineOnlineIfOffline,
  mockReconcileBotActivityFromRunningAgents,
  mockRecordBotModelObservation,
  mockStubFetch,
  mockTimeoutPendingDiagnosticReportsForMachine,
  mockTouchMachineHeartbeat,
  mockUpsertMachineByMachineId,
  mockWithD1Retry,
  readSentFrames,
  readStubFetchBodies,
  readStubFetchCalls,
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

function setupNoWsMachineDO(
  identityOverrides: Partial<{ userId: string; machineId: string; credentialHash: string }> = { credentialHash: "hash" },
  opts: { handle?: boolean } = { handle: true },
) {
  const result = createMachineDO(identityOverrides, opts)
  result.getWebSockets.mockReturnValue([])
  return result
}

function setupReadyRace(credentialHash: string, handle = true) {
  const result = createMachineDO({ credentialHash }, { handle })
  const ws = createMachineSocket()
  let liveSockets: unknown[] = [ws]
  result.getWebSockets.mockImplementation(() => liveSockets as any)
  return {
    ...result,
    ws,
    setLiveSockets: (next: unknown[]) => { liveSockets = next },
  }
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("community-machine — webSocketClose presence lifecycle", () => {
    // These tests cover the "graceful daemon quit → immediate offline" fix.
    it("flips status=offline via credential-scoped markMachineOffline and broadcasts on real transition", async () => {
      const { durable, store, ctx } = createMachineDO()
      // Arm a placeholder alarm so we can check deleteAlarm ran.
      await ctx.storage.setAlarm(Date.now() + 90_000)
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
      const ws = createMachineSocket()

      await durable.webSocketClose(ws as any, 1000, "test complete", true)

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      const [, args] = mockMarkMachineOffline.mock.calls[0]!
      expect(args).toMatchObject({ userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64) })
      // Broadcast fired via notifyUserDO → user DO's /broadcast endpoint.
      expect(mockStubFetch).toHaveBeenCalled()
      // Alarm was cleaned up and storage keys deleted.
      expect(ctx.storage.deleteAlarm).toHaveBeenCalled()
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
    })

    it("revoked credential on normal close is terminal local cleanup without a broadcast", async () => {
      const { durable, store, storage } = createMachineDO({ credentialHash: "revoked" }, { handle: true })
      mockMarkMachineOffline.mockResolvedValueOnce(null)
      const ws = createMachineSocket()

      mockStubFetch.mockClear()
      storage.setAlarm.mockClear()
      storage.deleteAlarm.mockClear()
      await durable.webSocketClose(ws as any, 1000, "test complete", true)

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      // No broadcast fired — the guarded UPDATE returned zero rows.
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(storage.setAlarm).not.toHaveBeenCalled()
      expect(storage.deleteAlarm).not.toHaveBeenCalled()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
    })

    it("missing IDENTITY_KEY (never fully accepted) is a clean no-op — no markMachineOffline, no alarm", async () => {
      const { durable, store, storage } = createDO()
      // No identity in storage.
      expect(store.has(IDENTITY_KEY)).toBe(false)
      const ws = createMachineSocket()
      // Clear any setAlarm calls made during createDO setup.
      storage.setAlarm.mockClear()

      await durable.webSocketClose(ws as any, 1000, "test complete", true)

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      // No alarm armed — with no identity there's nothing recoverable to do.
      // HANDLE_KEY is written alongside IDENTITY_KEY, so if identity is gone
      // the alarm has no state to act on either.
      expect(storage.setAlarm).not.toHaveBeenCalled()
    })

    it("keeps online state and DO identity when a replacement socket becomes ready before the old socket closes", async () => {
      const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "same-cmk" }, { handle: true })
      await storage.setAlarm(Date.now() + 90_000)

      const oldSocket = createMachineSocket()
      const newSocket = createMachineSocket()
      getWebSockets.mockReturnValue([oldSocket, newSocket])

      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { daemonVersion: "0.1.7", lastSeenAt: "2026-08-13T08:00:00.000Z" },
        priorLastSeenAt: "2026-08-13T07:59:00.000Z",
        priorDaemonVersion: "0.1.6",
      }))
      await sendWsJson(durable, newSocket, makeReadyFrame({ daemonVersion: "0.1.7" }))
      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)

      mockStubFetch.mockClear()
      storage.deleteAlarm.mockClear()
      await durable.webSocketClose(oldSocket as any, 1001, "replaced", true)

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(storage.deleteAlarm).not.toHaveBeenCalled()
      expect(store.get(IDENTITY_KEY)).toEqual({ userId: "u_1", machineId: "cm_1", credentialHash: "same-cmk" })
      expect(store.get(HANDLE_KEY)).toEqual({ userId: "u_1", machineId: "cm_1" })
    })

    it("does not count the closing socket itself as a live replacement", async () => {
      const { durable, ws: closing } = createConnectedMachineDO({ credentialHash: "credential" })
      mockMarkMachineOffline.mockResolvedValueOnce(null)

      await durable.webSocketClose(closing as any, 1000, "test complete", true)

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
    })

    it("does not let different-user, different-machine, or unauthenticated sockets suppress offline", async () => {
      const { durable, getWebSockets } = createMachineDO({ credentialHash: "credential" })
      const closing = createMachineSocket()
      getWebSockets.mockReturnValue([
        closing,
        createMachineSocket({ machineId: "cm_2" }),
        createMachineSocket({ userId: "u_2" }),
        createMachineSocket({ authenticated: false }),
      ])
      mockMarkMachineOffline.mockResolvedValueOnce(null)

      await durable.webSocketClose(closing as any, 1000, "test complete", true)

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
    })
  })

  describe("community-machine — alarm presence + backfill", () => {
    it("capability-gated heartbeat requires the matching nonce and ignores duplicate/stale acks", async () => {
      vi.spyOn(Date, "now").mockReturnValue(10_000_000)
      const { durable, ws } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { controlHeartbeat: true, lastHeartbeatAckAt: 9_940_000 },
        { handle: true },
      )
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())

      await durable.alarm()

      expect(ws.send).toHaveBeenCalledOnce()
      const [heartbeat] = readSentFrames<{ type: string; nonce: string }>(ws)
      expect(heartbeat!.type).toBe("machine:heartbeat")
      expect((ws._attachment as any).pendingHeartbeatNonce).toBe(heartbeat!.nonce)

      await sendWsJson(durable, ws, { type: "machine_heartbeat_ack", nonce: "stale-nonce" })
      expect((ws._attachment as any).pendingHeartbeatNonce).toBe(heartbeat!.nonce)

      await sendWsJson(durable, ws, { type: "machine_heartbeat_ack", nonce: heartbeat!.nonce })
      expect(ws._attachment).toMatchObject({ lastHeartbeatAckAt: 10_000_000, pendingHeartbeatNonce: undefined })

      await sendWsJson(durable, ws, { type: "machine_heartbeat_ack", nonce: heartbeat!.nonce })
      expect((ws._attachment as any).lastHeartbeatAckAt).toBe(10_000_000)
    })

    it("expires a retained capability socket after the app-level lease and flips D1 once", async () => {
      vi.spyOn(Date, "now").mockReturnValue(20_000_000)
      const { durable, store, ws } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { controlHeartbeat: true, lastHeartbeatAckAt: 19_800_000 },
        { handle: true },
      )
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "now" }))

      await durable.alarm()

      expect(ws.close).toHaveBeenCalledWith(1011, "Heartbeat lease expired")
      expect(mockTouchMachineHeartbeat).not.toHaveBeenCalled()
      expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
    })

    it("forgets an expired retained socket whose credential no longer owns the D1 row", async () => {
      vi.spyOn(Date, "now").mockReturnValue(20_000_000)
      const { durable, store, ws } = createConnectedMachineDO(
        { credentialHash: "revoked-credential" },
        { controlHeartbeat: true, lastHeartbeatAckAt: 19_800_000 },
        { handle: true },
      )
      mockMarkMachineOffline.mockResolvedValueOnce(null)
      mockStubFetch.mockClear()

      await durable.alarm()

      expect(ws.close).toHaveBeenCalledWith(1011, "Heartbeat lease expired")
      expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
    })

    it("fails closed when an authenticated socket lacks the heartbeat capability", async () => {
      const { durable, store, ws } = createConnectedMachineDO({ credentialHash: "hash" }, {}, { handle: true })
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "now" }))

      await durable.alarm()

      expect(ws.close).toHaveBeenCalledWith(1008, "Daemon upgrade required")
      expect(mockTouchMachineHeartbeat).not.toHaveBeenCalled()
      expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
    })

    it("grants newly accepted sockets a 15s ready-frame grace window before failing closed", async () => {
      let nowMs = 10_000_000
      vi.spyOn(Date, "now").mockImplementation(() => nowMs)
      const { durable, store, storage, ws } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { connectedAt: nowMs - 2_000 },
        { handle: true },
      )

      await durable.alarm()

      expect(ws.close).not.toHaveBeenCalled()
      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(storage.setAlarm).toHaveBeenCalledWith(nowMs - 2_000 + 15_000)

      nowMs += 13_000
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "now" }))

      await durable.alarm()

      expect(ws.close).toHaveBeenCalledWith(1008, "Daemon upgrade required")
      expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
      expect(store.has(IDENTITY_KEY)).toBe(false)
    })

    it("prunes expired reset-pending keys on alarm while keeping fresh ones and clears all on offline", async () => {
      const nowMs = 20_000_000
      vi.spyOn(Date, "now").mockReturnValue(nowMs)
      const { durable, store, ws } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { controlHeartbeat: true, lastHeartbeatAckAt: nowMs },
        { handle: true },
      )
      store.set("reset-pending:l_stale", { kind: "session_reset", trigger: "single", createdAt: nowMs - 11 * 60_000 })
      store.set("reset-pending:l_fresh", { kind: "session_reset", trigger: "single", createdAt: nowMs - 60_000 })
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())

      await durable.alarm()

      expect(store.has("reset-pending:l_stale")).toBe(false)
      expect(store.has("reset-pending:l_fresh")).toBe(true)

      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "now" }))
      await durable.webSocketClose(ws as any, 1000, "done", true)

      expect(store.has("reset-pending:l_fresh")).toBe(false)
    })

    it("machine-keyed deadline owner expires D1 without a socket, poll, or daemon reconnect", async () => {
      vi.spyOn(Date, "now").mockReturnValue(30_000_000)
      const { durable, store, getWebSockets } = createDO()
      getWebSockets.mockReturnValue([])
      store.set("community-machine-diagnostic-alarm-hint", { machineId: "cm_1", deadlineAt: 29_999_999 })
      mockGetNextPendingDiagnosticDeadlineForMachine.mockResolvedValueOnce(null)

      await durable.alarm()

      expect(mockTimeoutPendingDiagnosticReportsForMachine).toHaveBeenCalledWith({}, {
        machineId: "cm_1",
        nowMs: 30_000_000,
      })
      expect(store.has("community-machine-diagnostic-alarm-hint")).toBe(false)
    })

    it("current-epoch heartbeat projects an offline row online and broadcasts", async () => {
      // Attach a live authenticated community-machine WS.
      const { durable, storage } = createConnectedMachineDO(
        { credentialHash: "abc" },
        { controlHeartbeat: true, lastHeartbeatAckAt: Date.now() },
      )
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({ priorStatus: "offline" }))

      mockStubFetch.mockClear()
      await durable.alarm()

      expect(mockTouchMachineHeartbeat).toHaveBeenCalledTimes(1)
      expect(mockTouchMachineHeartbeat).toHaveBeenCalledWith({}, "u_1", "cm_1", "abc")
      expect(mockMarkMachineOnlineIfOffline).not.toHaveBeenCalled()
      // Broadcast fired for the offline→online transition.
      expect(mockStubFetch).toHaveBeenCalled()
      // Alarm rescheduled for the next heartbeat tick.
      expect(storage.setAlarm).toHaveBeenCalled()
    })

    it("live-WS + status=online row (steady state): no broadcast fires (double-broadcast regression guard)", async () => {
      const { durable, storage } = createConnectedMachineDO(
        { credentialHash: "abc" },
        { controlHeartbeat: true, lastHeartbeatAckAt: Date.now() },
      )
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())

      mockStubFetch.mockClear()
      await durable.alarm()

      expect(mockTouchMachineHeartbeat).toHaveBeenCalledTimes(1)
      expect(mockMarkMachineOnlineIfOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      // Alarm rescheduled.
      expect(storage.setAlarm).toHaveBeenCalled()
    })

    it("no-live-WS + stale row: markMachineOffline flips + broadcasts + cleans HANDLE_KEY / IDENTITY_KEY", async () => {
      // No live WS.
      const { durable, store, storage } = setupNoWsMachineDO({ credentialHash: "abc" })
      // Stale row — lastSeenAt is more than 120s (mocked threshold) ago.
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(Date.now() - 200_000).toISOString()))
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "now" }))

      mockStubFetch.mockClear()
      await durable.alarm()

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      expect(mockStubFetch).toHaveBeenCalled()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      // Combined machine/diagnostics scheduling explicitly clears the alarm
      // after the terminal offline flip leaves no remaining work.
      expect(storage.deleteAlarm).toHaveBeenCalled()
    })

    it("no-live-WS + stale row + no identity (mid-lifecycle wipe): still broadcasts offline using stored handle so UI sees the transition", async () => {
      const { durable, store, getWebSockets, storage } = createDO()
      getWebSockets.mockReturnValue([])
      // HANDLE_KEY is present (written at accept) but IDENTITY_KEY was
      // wiped mid-lifecycle. The stale-flip branch can't run the
      // credential-scoped UPDATE, but must still broadcast so the UI
      // reflects the transition.
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })
      expect(store.has(IDENTITY_KEY)).toBe(false)
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(Date.now() - 200_000).toISOString()))

      mockStubFetch.mockClear()
      await durable.alarm()

      // DB flip skipped (no identity to scope the credential guard).
      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      // But the UI broadcast MUST still fire — otherwise the machine
      // chip stays green until reload.
      expect(mockStubFetch).toHaveBeenCalled()
      // Storage keys dropped — this DO's presence lifecycle is done.
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(storage.deleteAlarm).toHaveBeenCalled()
    })

    it("no-live-WS + fresh row: reschedules alarm to exact stale moment, no broadcast, no DB flip", async () => {
      const { durable, store, storage } = setupNoWsMachineDO({ credentialHash: "abc" })
      // Fresh row — lastSeenAt is 10s ago.
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(Date.now() - 10_000).toISOString()))

      mockStubFetch.mockClear()
      await durable.alarm()

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      // Storage keys retained; alarm rescheduled precisely to the stale moment.
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(storage.setAlarm).toHaveBeenCalled()
    })
  })

  describe("C2b characterization — machine lifecycle", () => {
    it("arms the exact offline retry when close-time D1 marking rejects", async () => {
      vi.spyOn(Date, "now").mockReturnValue(3_000_000)
      const { durable, storage } = createMachineDO({ credentialHash: "hash" })
      mockMarkMachineOffline.mockRejectedValueOnce(new Error("d1 unavailable"))
      const ws = createMachineSocket()

      await expect(durable.webSocketClose(ws as any, 1006, "", false)).resolves.toBeUndefined()
      expect(storage.setAlarm).toHaveBeenCalledWith(3_120_000)
    })

    it("does nothing when an alarm has no live socket and no stored handle", async () => {
      const { durable, getWebSockets, storage } = createDO()
      getWebSockets.mockReturnValue([])

      await expect(durable.alarm()).resolves.toBeUndefined()

      expect(mockGetMachineByIdForUser).not.toHaveBeenCalled()
      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(storage.setAlarm).not.toHaveBeenCalled()
      expect(storage.delete).not.toHaveBeenCalled()
    })

    it("cleans handle then identity when the stored machine row is missing", async () => {
      const { durable, storage } = setupNoWsMachineDO()
      mockGetMachineByIdForUser.mockResolvedValueOnce(null)

      await durable.alarm()

      expect(storage.delete.mock.calls).toEqual([[HANDLE_KEY], [IDENTITY_KEY]])
      expect(storage.setAlarm).not.toHaveBeenCalled()
    })

    it("reschedules the exact heartbeat when live heartbeat touch rejects", async () => {
      vi.spyOn(Date, "now").mockReturnValue(4_000_000)
      const { durable, storage } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { controlHeartbeat: true, lastHeartbeatAckAt: 4_000_000 },
      )
      mockTouchMachineHeartbeat.mockRejectedValueOnce(new Error("d1 unavailable"))

      await expect(durable.alarm()).resolves.toBeUndefined()
      expect(storage.setAlarm).toHaveBeenCalledWith(4_060_000)
    })

    it("reschedules without broadcasting when current-epoch heartbeat is a guarded no-op", async () => {
      vi.spyOn(Date, "now").mockReturnValue(5_000_000)
      const { durable, storage } = createConnectedMachineDO(
        { credentialHash: "hash" },
        { controlHeartbeat: true, lastHeartbeatAckAt: 5_000_000 },
      )
      mockTouchMachineHeartbeat.mockResolvedValueOnce(null)

      await expect(durable.alarm()).resolves.toBeUndefined()
      expect(storage.setAlarm).toHaveBeenCalledWith(5_060_000)
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("retains lifecycle storage and retries when a stale offline flip rejects", async () => {
      vi.spyOn(Date, "now").mockReturnValue(6_000_000)
      const { durable, store, storage } = setupNoWsMachineDO()
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(5_800_000).toISOString()))
      mockMarkMachineOffline.mockRejectedValueOnce(new Error("d1 unavailable"))

      await expect(durable.alarm()).resolves.toBeUndefined()
      expect(storage.delete).not.toHaveBeenCalled()
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(storage.setAlarm).toHaveBeenCalledWith(6_060_000)
    })

    it("does not broadcast a stale null flip and still cleans lifecycle storage", async () => {
      vi.spyOn(Date, "now").mockReturnValue(7_000_000)
      const { durable, storage } = setupNoWsMachineDO()
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(6_800_000).toISOString()))
      mockMarkMachineOffline.mockResolvedValueOnce(null)
      mockStubFetch.mockClear()

      await durable.alarm()

      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(storage.delete.mock.calls).toEqual([[HANDLE_KEY], [IDENTITY_KEY]])
    })

    it("renews an idle connected bot's server room presence past 30m without disturbing its idle status", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 7, 10, 0, 0)
      vi.setSystemTime(startMs)

      const serverRoom = createDO()
      const { durable, env, ws } = createConnectedMachineDO(
        { userId: "u_owner", machineId: "cm_idle", credentialHash: "hash-idle" },
        { connectedAt: startMs },
        { handle: true },
      )
      const renewCalls: Array<{ atMs: number; userId: string }> = []
      const statusUpdateFrames: string[] = []

      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({
        fetch: vi.fn(async (request: Request) => {
          if (id === "room:server:srv_1") {
            if (new URL(request.url).pathname === "/room/presence-renew") {
              const payload = await request.clone().json() as { userId: string }
              renewCalls.push({ atMs: Date.now() - startMs, userId: payload.userId })
            }
            return serverRoom.durable.fetch(request)
          }
          const body = await request.clone().text()
          if (body.includes("community:status.update")) statusUpdateFrames.push(body)
          return new CFResponse(JSON.stringify({ sent: 1 }))
        }),
      }))

      mockListBotsForMachine.mockResolvedValue([{ id: "bot_idle", name: "IdleBot", discriminator: "0001", description: "" }])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: {
          id: "cm_idle",
          displayName: null,
          platform: "darwin",
          arch: "arm64",
          osRelease: "24.0.0",
          daemonVersion: "1.0.0",
          lastSeenAt: new Date(startMs).toISOString(),
          createdAt: new Date(startMs).toISOString(),
          updatedAt: new Date(startMs).toISOString(),
        },
        priorLastSeenAt: null,
        priorDaemonVersion: "1.0.0",
        priorStatus: "offline",
      }))

      // Initial ready frame transitions machine online with zero running agents (idle bot).
      await sendWsJson(durable, ws, makeReadyFrame({
        hostname: "host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0.0",
        daemonVersion: "1.0.0",
      }))

      // Advance 35 minutes (> 30m ROOM_ENTRY_TTL_MS) with 60s machine heartbeats and zero bot activity.
      for (let minute = 1; minute <= 35; minute++) {
        vi.advanceTimersByTime(60_000)
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_idle", lastSeenAt: new Date(Date.now()).toISOString() },
          priorLastSeenAt: new Date(Date.now() - 60_000).toISOString(),
          priorDaemonVersion: "1.0.0",
        }))
        ws.send.mockClear()
        await durable.alarm()
        const [hb] = readSentFrames<{ type: string; nonce: string }>(ws)
        expect(hb!.type).toBe("machine:heartbeat")
        await sendWsJson(durable, ws, { type: "machine_heartbeat_ack", nonce: hb!.nonce })
      }

      // Throttled to 10-minute intervals: renewed at 10m, 20m, and 30m (not every 60s).
      expect(renewCalls).toEqual([
        { atMs: 10 * 60_000, userId: "bot_idle" },
        { atMs: 20 * 60_000, userId: "bot_idle" },
        { atMs: 30 * 60_000, userId: "bot_idle" },
      ])

      // Past 30m (at t = 35m), a viewer focusing the server still receives bot_idle online in snapshot.
      const focusRes = await serverRoom.durable.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "viewer_1", active: true, includeSnapshot: true }),
      }))
      expect(focusRes.status).toBe(200)
      expect(await focusRes.json()).toEqual({ ok: true, onlineUserIds: ["bot_idle"] })
      expect(statusUpdateFrames).toEqual([])
    })

    it("retries bot presence renewal on the next heartbeat after a transient room failure", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 7, 11, 0, 0)
      vi.setSystemTime(startMs)

      const { durable, env, ws } = createConnectedMachineDO(
        { userId: "u_owner", machineId: "cm_retry", credentialHash: "hash-retry" },
        { controlHeartbeat: true, lastHeartbeatAckAt: startMs, presenceRenewedAt: startMs - 10 * 60_000 },
        { handle: true },
      )
      let attempts = 0
      ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        fetch: vi.fn(async () => {
          attempts++
          return attempts === 1
            ? new CFResponse("unavailable", { status: 503 })
            : new CFResponse(JSON.stringify({ ok: true }), { status: 200 })
        }),
      }))
      mockListBotsForMachine.mockResolvedValue([{ id: "bot_retry", name: "RetryBot", discriminator: "0002", description: "" }])
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      mockTouchMachineHeartbeat.mockResolvedValue(makeMachineTransition({
        machine: { id: "cm_retry", lastSeenAt: new Date(startMs).toISOString() },
        priorLastSeenAt: new Date(startMs - 60_000).toISOString(),
        priorDaemonVersion: "1.0.0",
      }))

      // First heartbeat renewal gets 503 -> does not advance presenceRenewedAt.
      await durable.alarm()
      expect(attempts).toBe(1)
      expect((ws._attachment as any).presenceRenewedAt).toBe(startMs - 10 * 60_000)

      // Ack and advance 60s -> retries and stamps presenceRenewedAt on success.
      const [hb] = readSentFrames<{ nonce: string }>(ws)
      await sendWsJson(durable, ws, { type: "machine_heartbeat_ack", nonce: hb!.nonce })
      vi.advanceTimersByTime(60_000)
      await durable.alarm()
      expect(attempts).toBe(2)
      expect((ws._attachment as any).presenceRenewedAt).toBe(startMs + 60_000)
    })
  })

  describe("community-machine — ready vs webSocketClose race", () => {
    beforeEach(() => {
      mockUpsertMachineByMachineId.mockReset()
      mockMarkMachineOffline.mockReset()
      mockReconcileBotActivityFromRunningAgents.mockReset().mockResolvedValue([])
      mockStubFetch.mockClear()
    })

    const readyPayload = makeReadyFrame({
      hostname: "host",
      platform: "darwin",
      arch: "arm64",
      daemonVersion: "0.1.88",
    })

    const raceReadyResult = (overrides: Parameters<typeof makeMachineTransition>[0] = {}) => makeMachineTransition({
      machine: { daemonVersion: "0.1.88", lastSeenAt: "2026-12-09T10:00:00.000Z", ...overrides.machine },
      priorLastSeenAt: null,
      priorDaemonVersion: "0.1.87",
      priorStatus: "offline",
      ...overrides,
    })

    it("recovers D1 offline and avoids stranding HANDLE_KEY when webSocketClose fires during D1 ready", async () => {
      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("epoch-race")
      await storage.setAlarm(Date.now() + 60_000)

      let dbStatus: "online" | "offline" = "offline"
      let resolveReady!: (value: unknown) => void
      let readyEntered!: () => void
      const readyStarted = new Promise<void>((resolve) => { readyEntered = resolve })
      mockUpsertMachineByMachineId.mockImplementationOnce(() => {
        readyEntered()
        return new Promise((resolve) => { resolveReady = resolve })
      })
      mockMarkMachineOffline.mockImplementation(async () => {
        if (dbStatus !== "online") return null
        dbStatus = "offline"
        return makeOfflineRow({ lastSeenAt: "2026-12-09T10:00:01.000Z" })
      })

      const readyPromise = sendWsJson(durable, ws, readyPayload)
      await readyStarted

      // Socket closes before D1 ready commits: close bumps latestOfflineSeq and queues
      // behind ready on frameQueue so D1 transitions stay strictly serialized.
      setLiveSockets([])
      const closePromise = durable.webSocketClose(ws as never, 1001, "going away", true)
      await Promise.resolve()
      await Promise.resolve()

      // Now D1 ready commits status='online' and handleReadyFrame resumes ->
      // abortIfOfflineSuperseded runs recoverClosedReady inline, then queued close sees stale_epoch.
      dbStatus = "online"
      resolveReady(raceReadyResult())
      await Promise.all([readyPromise, closePromise])

      expect(dbStatus).toBe("offline")
      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(2)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(await storage.getAlarm()).toBeNull()

      const broadcasts = await readStubFetchBodies<{ type: string; status?: string }>()
      expect(broadcasts.some((b) => b.type === "community:machine.updated")).toBe(false)
      expect(broadcasts.some((b) => b.type === "community:machine.status" && b.status === "offline")).toBe(true)
    })

    it("retains IDENTITY_KEY and retry alarm on transient recovery error so the alarm later flips D1 offline", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 9, 10, 0, 0)
      vi.setSystemTime(startMs)

      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("epoch-transient")

      let resolveReady!: (value: unknown) => void
      let readyEntered!: () => void
      const readyStarted = new Promise<void>((resolve) => { readyEntered = resolve })
      mockUpsertMachineByMachineId.mockImplementationOnce(() => {
        readyEntered()
        return new Promise((resolve) => { resolveReady = resolve })
      })
      // Transient D1 outage fails both recovery close and queued close; alarm expire succeeds later.
      mockMarkMachineOffline
        .mockRejectedValueOnce(new Error("D1 unavailable"))
        .mockRejectedValueOnce(new Error("D1 unavailable"))
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: new Date(startMs + 120_000).toISOString() }))

      const readyPromise = sendWsJson(durable, ws, readyPayload)
      await readyStarted

      setLiveSockets([])
      const closePromise = durable.webSocketClose(ws as never, 1006, "network drop", false)
      await Promise.resolve()
      await Promise.resolve()

      resolveReady(raceReadyResult({
        machine: { lastSeenAt: new Date(startMs).toISOString() },
        priorDaemonVersion: "0.1.88",
      }))
      await Promise.all([readyPromise, closePromise])

      expect(store.get(IDENTITY_KEY)).toEqual({ userId: "u_1", machineId: "cm_1", credentialHash: "epoch-transient" })
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(await storage.getAlarm()).not.toBeNull()
      expect(mockStubFetch).not.toHaveBeenCalled()

      // Once offline threshold elapses and D1 recovers, the alarm flips D1 offline using IDENTITY_KEY.
      vi.advanceTimersByTime(120_000)
      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(startMs).toISOString()))
      await durable.alarm()

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(3)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(await storage.getAlarm()).toBeNull()
      expect(mockStubFetch).toHaveBeenCalled()
    })

    it("preserves stale_epoch safety without broadcasting or writing HANDLE_KEY when close happens during ready and credential is rotated", async () => {
      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("epoch-rotated")
      await storage.setAlarm(Date.now() + 60_000)

      let resolveReady!: (value: unknown) => void
      let readyEntered!: () => void
      const readyStarted = new Promise<void>((resolve) => { readyEntered = resolve })
      mockUpsertMachineByMachineId.mockImplementationOnce(() => {
        readyEntered()
        return new Promise((resolve) => { resolveReady = resolve })
      })
      // Both close and recovery get stale_epoch (credential rotated to a newer DO).
      mockMarkMachineOffline.mockResolvedValue(null)

      const readyPromise = sendWsJson(durable, ws, readyPayload)
      await readyStarted

      setLiveSockets([])
      const closePromise = durable.webSocketClose(ws as never, 1001, "rotated", true)
      await Promise.resolve()
      await Promise.resolve()

      resolveReady(raceReadyResult({ priorDaemonVersion: "0.1.88" }))
      await Promise.all([readyPromise, closePromise])

      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(await storage.getAlarm()).toBeNull()
    })

    it("does not write HANDLE_KEY or publish online when webSocketClose fires during post-ready bot reconciliation", async () => {
      const { durable, store, storage, ws, setLiveSockets } = setupReadyRace("epoch-reconcile")

      let dbStatus: "online" | "offline" = "online"
      mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult())
      let resolveReconcile!: (value: Array<{ botUserId: string; statusEmoji: string; statusText: string }>) => void
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(() => new Promise((resolve) => { resolveReconcile = resolve }))
      mockMarkMachineOffline.mockImplementation(async () => {
        if (dbStatus !== "online") return null
        dbStatus = "offline"
        return makeOfflineRow({ lastSeenAt: "2026-12-09T10:00:01.000Z" })
      })

      const readyPromise = sendWsJson(durable, ws, readyPayload)
      await vi.waitFor(() => expect(resolveReconcile).toBeTypeOf("function"))

      // Close fires during post-ready bot reconciliation: bumps latestOfflineSeq and queues behind ready.
      setLiveSockets([])
      const closePromise = durable.webSocketClose(ws as never, 1000, "closed", true)
      await Promise.resolve()
      await Promise.resolve()

      resolveReconcile([])
      await Promise.all([readyPromise, closePromise])

      // Ready recovers offline once; queued close sees stale_epoch -> no HANDLE_KEY, no online broadcast,
      // and exactly one offline status broadcast.
      expect(dbStatus).toBe("offline")
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      const broadcasts = await readStubFetchBodies<{ type: string; status?: string }>()
      expect(broadcasts.some((b) => b.type === "community:machine.updated")).toBe(false)
      expect(broadcasts.filter((b) => b.type === "community:machine.status" && b.status === "offline")).toHaveLength(1)
      expect(await storage.getAlarm()).toBeNull()
    })

    it("completes ready normally when a replacement socket reconnects before ready finishes", async () => {
      const { durable, store, storage, ws: oldWs, setLiveSockets } = setupReadyRace("epoch-reconnect")
      const newWs = createMachineSocket()

      let resolveReady!: (value: unknown) => void
      let readyEntered!: () => void
      const readyStarted = new Promise<void>((resolve) => { readyEntered = resolve })
      mockUpsertMachineByMachineId.mockImplementationOnce(() => {
        readyEntered()
        return new Promise((resolve) => { resolveReady = resolve })
      })
      mockMarkMachineOffline.mockResolvedValueOnce(null)

      const readyPromise = sendWsJson(durable, oldWs, readyPayload)
      await readyStarted

      // Old socket closes (queued behind ready), then same-credential replacement reconnects before ready finishes.
      setLiveSockets([])
      const closePromise = durable.webSocketClose(oldWs as never, 1001, "replaced", true)
      await Promise.resolve()
      await Promise.resolve()
      setLiveSockets([newWs])
      store.set(IDENTITY_KEY, { userId: "u_1", machineId: "cm_1", credentialHash: "epoch-reconnect" })
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })

      resolveReady(raceReadyResult())
      await Promise.all([readyPromise, closePromise])

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(await storage.getAlarm()).not.toBeNull()
    })

    it("clears a stranded HANDLE_KEY on close when IDENTITY_KEY is missing and no replacement socket is live", async () => {
      const { durable, store, storage, getWebSockets } = createDO()
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([])
      const ws = createMachineSocket()

      await durable.webSocketClose(ws as any, 1000, "closed", true)

      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(await storage.getAlarm()).toBeNull()
      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
    })

    it("preserves a replacement socket's identity when an older close returns stale_epoch after reconnect", async () => {
      const { durable, store, ws: oldWs, setLiveSockets } = setupReadyRace("epoch-swap")
      const newWs = createMachineSocket()

      let resolveClose!: (value: unknown) => void
      mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => { resolveClose = resolve }))

      const closePromise = durable.webSocketClose(oldWs as never, 1001, "drop", false)
      await vi.waitFor(() => expect(resolveClose).toBeTypeOf("function"))

      // Replacement socket connects while old close is awaiting D1.
      setLiveSockets([newWs])
      store.set(IDENTITY_KEY, { userId: "u_1", machineId: "cm_1", credentialHash: "epoch-swap" })
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })

      resolveClose(null)
      await closePromise

      expect(store.has(IDENTITY_KEY)).toBe(true)
      expect(store.has(HANDLE_KEY)).toBe(true)
    })

    it("flips D1 offline on alarm when only IDENTITY_KEY remains without HANDLE_KEY", async () => {
      const { durable, store, storage } = setupNoWsMachineDO({ credentialHash: "epoch-id-only" }, { handle: false })
      expect(store.has(HANDLE_KEY)).toBe(false)

      mockGetMachineByIdForUser.mockResolvedValueOnce(makeOnlineRow(new Date(Date.now() - 200_000).toISOString()))
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-09T10:05:00.000Z" }))

      await durable.alarm()

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(await storage.getAlarm()).toBeNull()
      expect(mockStubFetch).toHaveBeenCalled()
    })

    it("skips disconnect preset cleanup and STATUS_UPDATE(null, null) when a fast replacement socket connects mid-transition", async () => {
      // Case 1: replacement socket attaches while transitionMachineSessionEpoch is in flight -> D1 clear never called.
      {
        const { durable, ws: oldWs, setLiveSockets } = setupReadyRace("epoch-f403-before", false)
        const newWs = createMachineSocket()
        newWs.serializeAttachment({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          controlHeartbeat: true,
        })
        let resolveOffline!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveOffline = () => resolve(makeOfflineRow({ lastSeenAt: "2026-12-11T13:00:00.000Z" }))
        }))
        mockClearBotActivityPresetsOnDisconnect.mockClear()
        mockStubFetch.mockClear()

        const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
        await vi.waitFor(() => expect(resolveOffline).toBeTypeOf("function"))
        setLiveSockets([newWs])
        resolveOffline()
        await closePromise

        expect(mockClearBotActivityPresetsOnDisconnect).not.toHaveBeenCalled()
      }

      // Case 2: replacement socket attaches while clearBotActivityPresetsOnDisconnect is in flight ->
      // no STATUS_UPDATE(null, null) broadcast, and telemetryCache is invalidated so immediate reconnect resync writes D1 + broadcasts.
      {
        const { durable, ws: oldWs, setLiveSockets } = setupReadyRace("epoch-f403-during", false)
        const newWs = createMachineSocket()
        newWs.serializeAttachment({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          controlHeartbeat: true,
        })
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })

        // Prime telemetryCache with running status on oldWs.
        mockD1Batch.mockClear()
        await sendWsJson(durable, oldWs, { type: "agent_activity", agentId: "bot_1", state: "running" })
        expect(mockD1Batch).toHaveBeenCalledTimes(1)

        mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-11T13:00:00.000Z" }))
        let resolveClear!: () => void
        mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(() => new Promise((resolve) => {
          resolveClear = () => resolve([{ botUserId: "bot_1", statusEmoji: null, statusText: null }])
        }))
        mockD1Batch.mockClear()
        mockStubFetch.mockClear()

        const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
        await vi.waitFor(() => expect(resolveClear).toBeTypeOf("function"))
        setLiveSockets([newWs])
        resolveClear()
        await closePromise

        const extractStatusEvents = async () => (await readStubFetchCalls<{ type?: string; event?: { type?: string } }>())
          .filter((call) => call.url.endsWith("/room/server-broadcast") || call.url.endsWith("/community-broadcast"))
          .map((call) => call.body.event ?? call.body)
          .filter((ev) => ev?.type === "community:status.update")

        expect(await extractStatusEvents()).toEqual([])

        // Reconnected socket immediately resyncs running -> must miss invalidated cache,
        // write D1 via prepareActivityProfileUpsert, and broadcast STATUS_UPDATE.
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
        mockStubFetch.mockClear()
        await sendWsJson(durable, newWs, { type: "agent_activity", agentId: "bot_1", state: "running" })
        const stmts = mockD1Batch.mock.calls[0]?.[0] as Array<{ sql: string; values: unknown[] }>
        expect(stmts).toEqual([
          expect.objectContaining({
            sql: expect.stringContaining("community_user_profile"),
            values: ["bot_1", "⚡", "Working on it", "bot_1", "cm_1", "cm_1"],
          }),
        ])
        expect(await extractStatusEvents()).toContainEqual(expect.objectContaining({
          type: "community:status.update",
          userId: "bot_1",
          statusEmoji: "⚡",
          statusText: "Working on it",
        }))
      }
    })

    it("clears owned bot clones to [] on owner DO when machine transitions offline", async () => {
      const { durable } = createMachineDO()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-13T10:00:00.000Z" }))
      mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
        { botUserId: "bot_1", statusEmoji: null, statusText: null },
      ])
      mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }] as any)
      mockListServerIdsForUser.mockResolvedValue(["srv_1"])
      const ws = createMachineSocket()

      await durable.webSocketClose(ws as any, 1000, "daemon quit", true)

      const runtimeClears = (await readStubFetchCalls<{ op?: string; machineId?: string }>("/owned-bot-runtime"))
        .filter((call) => call.body.op === "offline_machine")
        .map((call) => ({ target: call.targetUserId, op: call.body.op, machineId: call.body.machineId }))

      expect(runtimeClears).toEqual([{ target: "u_1", op: "offline_machine", machineId: "cm_1" }])

      // Disconnect preset cleanup error is logged and does not prevent offline presence broadcast.
      const { durable: errDurable } = createMachineDO()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-13T10:01:00.000Z" }))
      mockClearBotActivityPresetsOnDisconnect.mockRejectedValueOnce(new Error("preset_clear_boom"))
      mockListBotsForMachine.mockResolvedValueOnce([])
      mockStubFetch.mockClear()
      await errDurable.webSocketClose(createMachineSocket() as never, 1000, "daemon quit", true)
      const errClears = (await readStubFetchCalls<{ op?: string }>("/owned-bot-runtime"))
        .filter((call) => call.body.op === "offline_machine")
      expect(errClears).toHaveLength(1)
    })

    it("guards publishMachinePresence(offline) across socket-1 close while socket-2 sends ready", async () => {
      // Case A: socket-1 close held during D1 transition while socket-2 connects and sends ready ->
      // frameQueue serializes ready behind close so close cannot clobber socket-2 offline in D1,
      // socket-1 skips offline cleanup, socket-2 flips D1 back online, and a later socket-2 close
      // still sees D1 online and runs full offline cleanup.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p01-a", false)
        const ws2 = createMachineSocket()
        let dbStatus: "online" | "offline" = "online"
        const d1Log: string[] = []
        let resolveCloseD1!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          d1Log.push("close1:start")
          resolveCloseD1 = () => {
            dbStatus = "offline"
            d1Log.push("close1:commit_offline")
            resolve(makeOfflineRow({ lastSeenAt: "2026-12-28T10:00:00.000Z" }))
          }
        }))
        mockUpsertMachineByMachineId.mockImplementationOnce(async () => {
          d1Log.push(`ready2:start(${dbStatus})`)
          const priorStatus = dbStatus
          dbStatus = "online"
          d1Log.push("ready2:commit_online")
          return raceReadyResult({ priorStatus })
        })
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }] as never)
        mockStubFetch.mockClear()

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop", false)
        await vi.waitFor(() => expect(resolveCloseD1).toBeTypeOf("function"))

        // Same-credential socket-2 connects and sends ready while socket-1 close is awaiting D1.
        // Because close1 owns frameQueue, ready2 MUST wait until close1's D1 transition finishes.
        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        await Promise.resolve()
        await Promise.resolve()
        expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()

        resolveCloseD1()
        await Promise.all([close1, ready2])

        expect(d1Log).toEqual([
          "close1:start",
          "close1:commit_offline",
          "ready2:start(offline)",
          "ready2:commit_online",
        ])
        expect(dbStatus).toBe("online")
        const runtimeOps = (await readStubFetchCalls<{ op?: string }>("/owned-bot-runtime"))
          .map((call) => call.body.op)
        expect(runtimeOps).toContain("replace_machine")
        expect(runtimeOps).not.toContain("offline_machine")
        expect(store.has(IDENTITY_KEY)).toBe(true)
        expect(store.has(HANDLE_KEY)).toBe(true)

        // Subsequent socket-2 close sees D1 online (not stale_epoch) and executes full offline cleanup.
        mockMarkMachineOffline.mockImplementationOnce(async () => {
          if (dbStatus !== "online") return null
          dbStatus = "offline"
          return makeOfflineRow({ lastSeenAt: "2026-12-28T10:00:05.000Z" })
        })
        mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
          { botUserId: "bot_1", statusEmoji: null, statusText: null },
        ])
        mockStubFetch.mockClear()
        setLiveSockets([])
        await durable.webSocketClose(ws2 as never, 1006, "drop-2", false)
        expect(dbStatus).toBe("offline")
        const close2Ops = (await readStubFetchCalls<{ op?: string }>("/owned-bot-runtime"))
          .map((call) => call.body.op)
        expect(close2Ops).toContain("offline_machine")
        expect(store.has(IDENTITY_KEY)).toBe(false)
      }

      // Case B: socket-1 close reaches publishMachinePresence(notifyUserDO) and yields; socket-2 connects + sends ready
      // mid-yield -> shouldContinue aborts before offline_machine and before bot presence offline fanout.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p01-b", false)
        const ws2 = createMachineSocket()
        mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T10:00:01.000Z" }))
        mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([])
        mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult({ priorStatus: "offline" }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }] as never)
        mockStubFetch.mockClear()

        let releaseOfflineStatus!: () => void
        let heldOfflineStatus = false
        mockStubFetch.mockImplementation(async (req: Request) => {
          const cloned = req.clone()
          const text = await cloned.text().catch(() => "")
          if (!heldOfflineStatus && text.includes("community:machine.status") && text.includes('"offline"')) {
            heldOfflineStatus = true
            await new Promise<void>((resolve) => { releaseOfflineStatus = resolve })
          }
          return new Response("ok")
        })

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop", false)
        await vi.waitFor(() => expect(heldOfflineStatus).toBe(true))

        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        releaseOfflineStatus()
        await Promise.all([close1, ready2])

        const runtimeOps = (await readStubFetchCalls<{ op?: string }>("/owned-bot-runtime"))
          .map((call) => call.body.op)
        expect(runtimeOps).toContain("replace_machine")
        expect(runtimeOps).not.toContain("offline_machine")
        expect(store.has(IDENTITY_KEY)).toBe(true)
        expect(store.has(HANDLE_KEY)).toBe(true)
      }

      // Case C: socket-2 connects, sends ready (latestReadySeq > offlineSeq), AND closes before socket-1 resumes ->
      // even with no live socket, latestReadySeq > offlineSeq prevents socket-1 from clobbering or wiping keys.
      {
        const { durable, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p01-c", false)
        const ws2 = createMachineSocket()
        let resolveCloseD1!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveCloseD1 = () => resolve(makeOfflineRow({ lastSeenAt: "2026-12-28T10:00:02.000Z" }))
        }))
        mockUpsertMachineByMachineId.mockResolvedValueOnce(raceReadyResult({ priorStatus: "offline" }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }] as never)

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop", false)
        await vi.waitFor(() => expect(resolveCloseD1).toBeTypeOf("function"))

        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        setLiveSockets([])
        mockStubFetch.mockClear()

        resolveCloseD1()
        await close1
        // close1 aborted without touching User DO / presence; now let queued ready2 finish.
        expect(mockStubFetch).not.toHaveBeenCalled()
        await ready2
      }

      // Case D (P1-3): s1 closes -> D1 flips offline -> same-credential s2 connects UN-READY
      // (controlHeartbeat: undefined) -> s1 resumes -> MUST NOT bail on un-ready s2, MUST run full
      // offline cleanup (preset clear + offline_machine + presence offline) while keeping DO keys
      // alive for s2 -> s2 disconnects before ready (stale_epoch) -> local keys cleaned cleanly.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-p13-unready", true)
        const ws2 = createMachineSocket()
        let resolveCloseD1!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveCloseD1 = () => resolve(makeOfflineRow({ lastSeenAt: "2026-12-28T10:00:03.000Z" }))
        }))
        mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
          { botUserId: "bot_1", statusEmoji: null, statusText: null },
        ])
        mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }] as never)
        mockStubFetch.mockClear()

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop", false)
        await vi.waitFor(() => expect(resolveCloseD1).toBeTypeOf("function"))

        // Same-credential ws2 connects (authenticated, NOT ready yet: controlHeartbeat undefined).
        setLiveSockets([ws2])

        // ws1 D1 offline write resolves: ws2 is un-ready so ws1 MUST run full offline cleanup
        // without wiping ws2's DO identity/handle keys.
        resolveCloseD1()
        await close1

        expect(mockClearBotActivityPresetsOnDisconnect).toHaveBeenCalledWith(expect.anything(), "cm_1")
        const runtimeOps = (await readStubFetchCalls<{ op?: string; machineId?: string }>("/owned-bot-runtime"))
          .map((call) => call.body)
        expect(runtimeOps).toContainEqual({ op: "offline_machine", machineId: "cm_1" })
        expect(store.has(IDENTITY_KEY)).toBe(true)
        expect(store.has(HANDLE_KEY)).toBe(true)

        // Now ws2 disconnects BEFORE ever sending ready -> D1 already offline (stale_epoch) ->
        // local identity/handle keys are cleared cleanly with zero stranded online state.
        setLiveSockets([])
        mockMarkMachineOffline.mockResolvedValueOnce(null)
        await durable.webSocketClose(ws2 as never, 1006, "drop-before-ready", false)
        expect(store.has(IDENTITY_KEY)).toBe(false)
        expect(store.has(HANDLE_KEY)).toBe(false)
      }

      // Case E: socket connects mid-alarm while storage.get(IDENTITY_KEY) yields ->
      // markIdentityOffline bails synchronously before bumping latestOfflineSeq or touching D1.
      {
        const { durable, storage, setLiveSockets } = setupReadyRace("epoch-alarm-mid-connect", true)
        const wsNew = createMachineSocket()
        setLiveSockets([])
        const origGet = storage.get.getMockImplementation()!
        storage.get.mockImplementation(async (key: string) => {
          const val = await origGet(key)
          if (key === IDENTITY_KEY) setLiveSockets([wsNew])
          return val
        })
        mockGetMachineByIdForUser.mockResolvedValueOnce(
          makeOnlineRow(new Date(Date.now() - 200_000).toISOString()),
        )
        mockMarkMachineOffline.mockClear()
        await durable.alarm()
        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      }

      // Case F: ws1 close commits D1 offline -> ws2 sends ready -> ws2 immediately closes
      // before ready2 runs. close1 bails on latestReadySeq, ready2 bails on latestOfflineSeq,
      // and close2 sees stale_epoch with pendingOfflineLastSeenAt set -> verifies active
      // credential and completes full offline cleanup (preset clear + STATUS_UPDATE +
      // MACHINE_STATUS(offline) + offline_machine + PRESENCE_UPDATE(false)).
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-close-ready-close", true)
        const ws2 = createMachineSocket()
        let dbStatus: "online" | "offline" = "online"
        let resolveClose1D1!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveClose1D1 = () => {
            dbStatus = "offline"
            resolve(makeOfflineRow({ lastSeenAt: "2026-12-28T13:55:00.000Z" }))
          }
        }))
        mockMarkMachineOffline.mockImplementationOnce(async () => {
          if (dbStatus !== "online") return null
          dbStatus = "offline"
          return makeOfflineRow({ lastSeenAt: "2026-12-28T13:55:01.000Z" })
        })
        mockFindCredentialByHash.mockResolvedValueOnce({
          credentialId: "cred_1",
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "epoch-close-ready-close",
          doName: "do_1",
        })
        mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
          { botUserId: "bot_1", statusEmoji: null, statusText: null },
        ])
        mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }] as never)
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])
        mockUpsertMachineByMachineId.mockClear()
        mockStubFetch.mockClear()

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop-1", false)
        await vi.waitFor(() => expect(resolveClose1D1).toBeTypeOf("function"))

        // ws2 connects, sends ready (latestReadySeq = 2), and immediately closes (latestOfflineSeq = 3)
        // before close1's D1 transition even resumes.
        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        await Promise.resolve()
        await Promise.resolve()
        setLiveSockets([])
        const close2 = durable.webSocketClose(ws2 as never, 1006, "drop-2", false)
        await Promise.resolve()
        await Promise.resolve()

        resolveClose1D1()
        await Promise.all([close1, ready2, close2])

        expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()
        expect(mockFindCredentialByHash).toHaveBeenCalledWith(expect.anything(), "epoch-close-ready-close")
        expect(mockClearBotActivityPresetsOnDisconnect).toHaveBeenCalledWith(expect.anything(), "cm_1")
        const bodies = await readStubFetchBodies<{
          type?: string
          status?: string
          lastSeenAt?: string
          userId?: string
          statusEmoji?: string | null
          statusText?: string | null
          op?: string
          machineId?: string
          online?: boolean
        }>()
        expect(bodies).toContainEqual(expect.objectContaining({
          type: "community:status.update",
          userId: "bot_1",
          statusEmoji: null,
          statusText: null,
        }))
        expect(bodies).toContainEqual(expect.objectContaining({
          type: "community:machine.status",
          machineId: "cm_1",
          status: "offline",
          lastSeenAt: "2026-12-28T13:55:00.000Z",
        }))
        expect(bodies).toContainEqual({ op: "offline_machine", machineId: "cm_1" })
        expect(bodies).toContainEqual({ userId: "bot_1", online: false })
        expect(store.has(IDENTITY_KEY)).toBe(false)
        expect(store.has(HANDLE_KEY)).toBe(false)
      }

      // Case G: same ws1 close -> ws2 ready -> ws2 close trace, but credential was revoked in D1 ->
      // findCredentialByHash returns null -> close2 clears pendingOfflineLastSeenAt and skips broadcast.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-revoked-pending", true)
        const ws2 = createMachineSocket()
        let resolveClose1D1!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveClose1D1 = () => resolve(makeOfflineRow({ lastSeenAt: "2026-12-28T13:56:00.000Z" }))
        }))
        mockMarkMachineOffline.mockResolvedValueOnce(null)
        mockFindCredentialByHash.mockResolvedValueOnce(null)
        mockClearBotActivityPresetsOnDisconnect.mockClear()
        mockStubFetch.mockClear()

        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop-1", false)
        await vi.waitFor(() => expect(resolveClose1D1).toBeTypeOf("function"))

        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        await Promise.resolve()
        await Promise.resolve()
        setLiveSockets([])
        const close2 = durable.webSocketClose(ws2 as never, 1006, "drop-2", false)
        await Promise.resolve()
        await Promise.resolve()

        resolveClose1D1()
        await Promise.all([close1, ready2, close2])

        expect(mockClearBotActivityPresetsOnDisconnect).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(store.has(IDENTITY_KEY)).toBe(false)
        expect(store.has(HANDLE_KEY)).toBe(false)
      }

      // Case H: offline machine -> ws1 ready1 flips D1 offline -> online and yields on
      // reconcileBotActivityFromRunningAgents -> ws1 closes (close1) & ws2 connects + queues
      // ready2 -> ready1 aborts via abortIfOfflineSuperseded() else branch restoring
      // pendingOnlinePresenceBroadcast = true -> close1 bails without clearing it -> ready2
      // sees D1 already online, inherits pendingOnlinePresenceBroadcast, and broadcasts
      // MACHINE_UPDATED(online) + online bot presence.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-ready-handoff", true)
        const ws2 = createMachineSocket()
        let releaseReconcile!: () => void
        mockUpsertMachineByMachineId.mockReset()
        mockUpsertMachineByMachineId
          .mockResolvedValueOnce(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
          .mockResolvedValueOnce(raceReadyResult({ priorStatus: "online", priorDaemonVersion: "0.1.88" }))
        mockReconcileBotActivityFromRunningAgents.mockReset()
        mockReconcileBotActivityFromRunningAgents
          .mockImplementationOnce(() => new Promise((resolve) => {
            releaseReconcile = () => resolve([])
          }))
          .mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([{ id: "bot_1" }] as never)
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])
        mockMarkMachineOffline.mockClear()
        mockStubFetch.mockClear()

        const ready1 = sendWsJson(durable, ws1, readyPayload)
        await vi.waitFor(() => expect(releaseReconcile).toBeTypeOf("function"))

        // ws1 closes while ready1 is yielded, then ws2 connects and queues ready2.
        setLiveSockets([])
        const close1 = durable.webSocketClose(ws1 as never, 1006, "drop-1", false)
        await Promise.resolve()
        await Promise.resolve()
        setLiveSockets([ws2])
        const ready2 = sendWsJson(durable, ws2, readyPayload)
        await Promise.resolve()
        await Promise.resolve()

        releaseReconcile()
        await Promise.all([ready1, close1, ready2])

        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        const bodies = await readStubFetchBodies<{
          type?: string
          machine?: { id?: string; status?: string }
          userId?: string
          online?: boolean
        }>()
        expect(bodies).toContainEqual(expect.objectContaining({
          type: "community:machine.updated",
          machine: expect.objectContaining({ id: "cm_1", status: "online" }),
        }))
        expect(bodies).toContainEqual({ userId: "bot_1", online: true })
        expect(store.has(IDENTITY_KEY)).toBe(true)
        expect(store.has(HANDLE_KEY)).toBe(true)
      }
    })

    it("emits replace_machine(online) to User DO on heartbeat recovery when priorStatus is offline", async () => {
      const { durable, ws, setLiveSockets } = setupReadyRace("epoch-hb-recover", true)
      ws.serializeAttachment({
        type: "community-machine",
        machineId: "cm_1",
        userId: "u_1",
        authenticated: true,
        controlHeartbeat: true,
        lastHeartbeatAckAt: Date.now(),
      })
      setLiveSockets([ws])
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T10:05:00.000Z" },
        priorStatus: "offline",
      }))
      // First alarm (priorStatus: "offline") hits transient listBotsForMachine failure ->
      // latches pendingOnlinePresenceBroadcast = true so the next steady-state alarm retries!
      mockListBotsForMachine.mockRejectedValueOnce(new Error("D1_ALARM_TEMP"))
      mockStubFetch.mockClear()
      await durable.alarm()

      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T14:25:30.000Z" },
        priorStatus: "online",
      }))
      mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }] as never)
      mockStubFetch.mockClear()

      await durable.alarm()

      const runtimeCalls = await readStubFetchCalls<{
        op?: string
        machineId?: string
        bots?: Array<Record<string, unknown>>
      }>("/owned-bot-runtime")
      expect(runtimeCalls).toContainEqual(expect.objectContaining({
        targetUserId: "u_1",
        body: {
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "bot_1",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
            {
              botId: "bot_2",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
          ],
        },
      }))
    })

    it("transitions machine offline idempotently on webSocketError and respects live replacements", async () => {
      // 1. webSocketError triggers full offline cleanup and a subsequent webSocketClose is a clean no-op.
      {
        const { durable, store, ws, setLiveSockets } = setupReadyRace("epoch-ws-err", true)
        mockMarkMachineOffline
          .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T14:30:00.000Z" }))
          .mockResolvedValueOnce(null)
        mockClearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
          { botUserId: "bot_1", statusEmoji: null, statusText: null },
        ])
        mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }] as never)
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])
        mockStubFetch.mockClear()

        setLiveSockets([])
        await durable.webSocketError(ws as never, new Error("transport_reset"))

        expect(ws.close).toHaveBeenCalledWith(1011, "Internal error")
        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        const bodies = await readStubFetchBodies<{ type?: string; op?: string; machineId?: string }>()
        expect(bodies).toContainEqual(expect.objectContaining({
          type: "community:machine.status",
          machineId: "cm_1",
          status: "offline",
        }))
        expect(bodies).toContainEqual({ op: "offline_machine", machineId: "cm_1" })
        expect(store.has(IDENTITY_KEY)).toBe(false)
        expect(store.has(HANDLE_KEY)).toBe(false)

        // Redundant webSocketClose after webSocketError must not double-broadcast or touch D1.
        mockStubFetch.mockClear()
        await durable.webSocketClose(ws as never, 1011, "Internal error", false)
        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        expect(mockStubFetch).not.toHaveBeenCalled()
      }

      // 2. When a live replacement socket is already attached, webSocketError on old ws1 keeps online state.
      {
        const { durable, store, ws: ws1, setLiveSockets } = setupReadyRace("epoch-ws-err-rep", true)
        const ws2 = createMachineSocket()
        setLiveSockets([ws1, ws2])
        mockMarkMachineOffline.mockClear()
        mockStubFetch.mockClear()

        await durable.webSocketError(ws1 as never, new Error("old_socket_err"))

        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(store.has(IDENTITY_KEY)).toBe(true)
      }
    })

    it("stamps controlHeartbeat on live ws1 across cross-socket ready overlap and skips closed ws2 ready", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 28, 14, 40, 0)
      vi.setSystemTime(startMs)

      const { durable, ws: ws1, setLiveSockets } = setupReadyRace("epoch-cross-ready", true)
      ws1.serializeAttachment({
        type: "community-machine",
        machineId: "cm_1",
        userId: "u_1",
        authenticated: true,
        connectedAt: startMs,
      })
      const ws2 = createMachineSocket()
      let resolveReady1!: (value: unknown) => void
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockImplementationOnce(
        () => new Promise((resolve) => { resolveReady1 = resolve }),
      )

      setLiveSockets([ws1])
      const ready1 = sendWsJson(durable, ws1, readyPayload)
      await vi.waitFor(() => expect(resolveReady1).toBeTypeOf("function"))

      // Cross-socket ws2 sends ready (bumping latestReadySeq > ready1) and stays open while
      // ready1 resolves -> ready1 stamps controlHeartbeat on ws1 and defers presence to ws2;
      // then ws2 closes right after ws1 attachment is written (before ready2 enters frameQueue),
      // so ready2 flushes 0ms online handover for live ws1 without a 2nd D1 ready call.
      setLiveSockets([ws1, ws2])
      const ready2 = sendWsJson(durable, ws2, readyPayload)
      await Promise.resolve()
      await Promise.resolve()

      const origAttach = ws1.serializeAttachment.bind(ws1)
      ws1.serializeAttachment = vi.fn((next: unknown) => {
        origAttach(next)
        if ((next as { controlHeartbeat?: boolean } | null)?.controlHeartbeat === true) {
          queueMicrotask(() => {
            ws2.readyState = WebSocket.CLOSED
            setLiveSockets([ws1])
          })
        }
      })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
      ])
      resolveReady1(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
      await Promise.all([ready1, ready2])

      // ws1 MUST have controlHeartbeat: true so 15s grace alarm does NOT kill ws1 with 1008,
      // closed ws2's ready MUST NOT issue a 2nd D1 ready call, AND pending online presence +
      // owned-bot-runtime MUST flush immediately (0ms handover) for live ws1.
      expect((ws1._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)
      const handoverBroadcasts = await readStubFetchBodies<{ type?: string; status?: string }>(
        "/community-broadcast",
      )
      expect(handoverBroadcasts).toContainEqual(
        expect.objectContaining({ type: "community:machine.status", status: "online" }),
      )
      const handoverRuntime = await readStubFetchBodies<{ op?: string; bots?: Array<{ botId?: string }> }>(
        "/owned-bot-runtime",
      )
      expect(handoverRuntime).toContainEqual(
        expect.objectContaining({
          op: "replace_machine",
          bots: [expect.objectContaining({ botId: "bot_1", online: true, state: "idle" })],
        }),
      )

      vi.advanceTimersByTime(20_000)
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
      await durable.alarm()
      expect(ws1.close).not.toHaveBeenCalled()
    })

    it("recovers pendingOnlinePresenceBroadcast and listBotsForMachine error on alarm", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 4, 20, 0, 0, 0)
      vi.setSystemTime(startMs)
      const { durable, ws: ws1, setLiveSockets } = setupReadyRace("epoch-alarm-recover", true)
      ws1.serializeAttachment({
        type: "community-machine",
        machineId: "cm_1",
        userId: "u_1",
        authenticated: true,
        connectedAt: startMs,
      })
      const ws2 = createMachineSocket()
      let resolveReady1!: (value: unknown) => void
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId.mockImplementationOnce(
        () => new Promise((resolve) => { resolveReady1 = resolve }),
      )

      setLiveSockets([ws1])
      const ready1 = sendWsJson(durable, ws1, readyPayload)
      await vi.waitFor(() => expect(resolveReady1).toBeTypeOf("function"))
      setLiveSockets([ws1, ws2])
      const ready2 = sendWsJson(durable, ws2, readyPayload)
      await Promise.resolve()
      await Promise.resolve()

      // Simulate transient D1 error on listBotsForMachine during ws2 handover flush:
      // pendingOnlinePresenceBroadcast + pendingOwnedBotRuntimeSync MUST stay pending for alarm.
      const origAttach = ws1.serializeAttachment.bind(ws1)
      ws1.serializeAttachment = vi.fn((next: unknown) => {
        origAttach(next)
        if ((next as { controlHeartbeat?: boolean } | null)?.controlHeartbeat === true) {
          queueMicrotask(() => {
            ws2.readyState = WebSocket.CLOSED
            setLiveSockets([ws1])
          })
        }
      })
      mockListBotsForMachine.mockRejectedValueOnce(new Error("D1_TEMP_ERROR"))
      resolveReady1(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
      await Promise.all([ready1, ready2])

      mockStubFetch.mockClear()
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
      ])
      vi.advanceTimersByTime(20_000)
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
      await durable.alarm()

      const alarmBroadcasts = await readStubFetchBodies<{ type?: string; status?: string }>(
        "/community-broadcast",
      )
      expect(alarmBroadcasts).toContainEqual(
        expect.objectContaining({ type: "community:machine.status", status: "online" }),
      )
      const alarmRuntime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
      expect(alarmRuntime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))
    })

    it("excludes CLOSING errored socket from liveness and dedupes concurrent error+close", async () => {
      const { durable, ws: ws1, setLiveSockets } = setupReadyRace("epoch-closing-err", true)
      const ws2 = createMachineSocket()
      setLiveSockets([ws1, ws2])

      // Put ws1 in CLOSING state (readyState = 2) with stale authenticated: true; closing ws2
      // MUST NOT treat CLOSING ws1 as a live replacement, so machine transitions offline.
      ws1.readyState = 2
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
      setLiveSockets([ws1])
      await durable.webSocketClose(ws2 as unknown as WebSocket, 1000, "closed", true)
      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)

      // Concurrent webSocketError + webSocketClose on a fresh live socket runs offline once.
      const { durable: d2, ws: ws3, setLiveSockets: setLive2 } = setupReadyRace("epoch-err-close", true)
      setLive2([ws3])
      mockMarkMachineOffline.mockReset()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow())
      const errP = d2.webSocketError(ws3 as unknown as WebSocket, new Error("reset"))
      const closeP = d2.webSocketClose(ws3 as unknown as WebSocket, 1011, "reset", false)
      setLive2([])
      await Promise.all([errP, closeP])
      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)

      // Unauthenticated user socket webSocketError syncs user auth alarm and closes 1011.
      const userWs = createMachineSocket()
      userWs.serializeAttachment({ type: "user", authenticated: false, connectedAt: Date.now() })
      await d2.webSocketError(userWs as unknown as WebSocket, new Error("user_err"))
      expect(userWs.close).toHaveBeenCalledWith(1011, "Internal error")
    })

    it("completes pre-D1 queued and retrying ws1 ready when ws2 sends ready and closes", async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 28, 16, 0, 0)
      vi.setSystemTime(startMs)

      // 1. Pre-D1 queued on frameQueue: ws0 holds frameQueue while ws1 queues ready1, then ws2
      //    queues ready2 (bumping latestReadySeq) and disconnects (webSocketClose bumping latestOfflineSeq).
      {
        const { durable, ws: ws0, setLiveSockets } = setupReadyRace("epoch-pred1-queue", true)
        const ws1 = createMachineSocket()
        ws1.serializeAttachment({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          connectedAt: startMs,
        })
        const ws2 = createMachineSocket()
        let releaseGate!: () => void
        const gateReady0 = new Promise<unknown>((resolve) => {
          releaseGate = () => resolve(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
        })
        mockUpsertMachineByMachineId.mockReset()
        mockUpsertMachineByMachineId
          .mockReturnValueOnce(gateReady0)
          .mockResolvedValueOnce(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
        ])

        setLiveSockets([ws0, ws1])
        const p0 = sendWsJson(durable, ws0, readyPayload)
        await vi.waitFor(() => expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1))
        const p1 = sendWsJson(durable, ws1, readyPayload)
        setLiveSockets([ws0, ws1, ws2])
        const p2 = sendWsJson(durable, ws2, readyPayload)
        ws2.readyState = WebSocket.CLOSED
        setLiveSockets([ws0, ws1])
        const pClose2 = durable.webSocketClose(ws2 as unknown as WebSocket, 1006, "dropped", false)

        // Release ws0 so ready1 enters handleReadyFrame AFTER ws2 bumped latestReadySeq & closed.
        ws0.readyState = WebSocket.CLOSED
        setLiveSockets([ws1])
        releaseGate()
        await Promise.all([p0, p1, p2, pClose2])

        expect((ws1._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(
          expect.anything(),
          "cm_1",
          expect.any(Array),
        )
        const broadcasts = await readStubFetchBodies<{ type?: string; machine?: { status?: string } }>(
          "/community-broadcast",
        )
        expect(broadcasts.some((b) =>
          (b.type === "community:machine.updated" && b.machine?.status === "online")
          || b.type === "community:machine.status",
        )).toBe(true)
        const runtime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
        expect(runtime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))

        vi.advanceTimersByTime(20_000)
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
        await durable.alarm()
        expect(ws1.close).not.toHaveBeenCalled()
      }

      // 1b. Pre-D1 queued while ws2 stays OPEN/live during ws1's ready1: ws1 MUST still commit D1
      //     and stamp controlHeartbeat: true so it survives the 20s alarm even if ws2 closes right after.
      {
        const { durable, ws: ws0, setLiveSockets } = setupReadyRace("epoch-pred1-live-ws2", true)
        const ws1 = createMachineSocket()
        ws1.serializeAttachment({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          connectedAt: startMs,
        })
        const ws2 = createMachineSocket()
        let releaseGate!: () => void
        const gateReady0 = new Promise<unknown>((resolve) => {
          releaseGate = () => resolve(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
        })
        mockUpsertMachineByMachineId.mockReset()
        mockUpsertMachineByMachineId
          .mockReturnValueOnce(gateReady0)
          .mockResolvedValueOnce(raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" }))
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
        ])
        mockStubFetch.mockClear()

        setLiveSockets([ws0, ws1])
        const p0 = sendWsJson(durable, ws0, readyPayload)
        await vi.waitFor(() => expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1))
        const p1 = sendWsJson(durable, ws1, readyPayload)
        setLiveSockets([ws0, ws1, ws2])
        const p2 = sendWsJson(durable, ws2, readyPayload)

        // Close ws2 right after ws1 writes controlHeartbeat (while ws2 stayed OPEN through ws1 pre-D1).
        const origAttach = ws1.serializeAttachment.bind(ws1)
        ws1.serializeAttachment = vi.fn((next: unknown) => {
          origAttach(next)
          if ((next as { controlHeartbeat?: boolean } | null)?.controlHeartbeat === true) {
            queueMicrotask(() => {
              ws2.readyState = WebSocket.CLOSED
              setLiveSockets([ws1])
            })
          }
        })
        ws0.readyState = WebSocket.CLOSED
        setLiveSockets([ws1, ws2])
        releaseGate()
        await Promise.all([p0, p1, p2])

        expect((ws1._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
        expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
        const runtime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
        expect(runtime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))

        vi.advanceTimersByTime(20_000)
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
        await durable.alarm()
        expect(ws1.close).not.toHaveBeenCalled()
      }

      // 2. Retrying D1: ws1's initial ready fails attempt 1 transiently; ws2 sends ready2 and closes
      //    before ws1 retries -> closed ws2 MUST NOT supersede ws1, so ws1 commits D1 online and
      //    stamps controlHeartbeat: true cleanly.
      {
        vi.useRealTimers()
        const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
        mockWithD1Retry.mockImplementation(
          async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
            withD1Retry(fn, { ...opts, baseDelayMs: 0 }),
        )
        const { durable, ws: ws1, setLiveSockets } = setupReadyRace("epoch-pred1-retry", true)
        ws1.serializeAttachment({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          connectedAt: startMs,
        })
        const ws2 = createMachineSocket()
        let attempt = 0
        let ws2ReadyPromise: Promise<void> | undefined
        mockUpsertMachineByMachineId.mockReset()
        mockUpsertMachineByMachineId.mockImplementation(async () => {
          attempt += 1
          if (attempt === 1) {
            setLiveSockets([ws1, ws2])
            ws2ReadyPromise = sendWsJson(durable, ws2, readyPayload)
            ws2.readyState = WebSocket.CLOSED
            setLiveSockets([ws1])
            throw new Error("D1_ERROR: database is locked: SQLITE_BUSY")
          }
          return raceReadyResult({ priorStatus: "offline", priorDaemonVersion: "0.1.88" })
        })
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot_1", name: "Bot", discriminator: "0001", description: "" },
        ])
        mockStubFetch.mockClear()

        setLiveSockets([ws1])
        await sendWsJson(durable, ws1, readyPayload)
        await ws2ReadyPromise
        expect((ws1._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
        expect(attempt).toBe(2)
        const retryRuntime = await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")
        expect(retryRuntime).toContainEqual(expect.objectContaining({ op: "replace_machine" }))
        const nowAfterRetry = Date.now()
        vi.useFakeTimers()
        vi.setSystemTime(nowAfterRetry + 20_000)
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
        await durable.alarm()
        expect(ws1.close).not.toHaveBeenCalled()
      }
    })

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

        // ws2 connects and queues ready with bot_run active while ws1 is inside clearBotActivityPresetsOnDisconnect.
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

      // 1. Online hibernation/eviction: fresh DO instance hydrates persisted onlinePresence +
      //    ownedBotRuntime from storage on alarm, flushes both, and deletes machine_pending_sync.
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

      // 2. Offline failure -> persists offlineLastSeenAt + arms retry alarm -> survives eviction
      //    into fresh DO instance -> succeeds on retry and cleans up storage.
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

        // Failed offline_machine + status broadcast MUST keep IDENTITY_KEY, HANDLE_KEY, and persisted retry state.
        expect(store.has(IDENTITY_KEY)).toBe(true)
        expect(store.has(HANDLE_KEY)).toBe(true)
        expect(store.get("machine_pending_sync")).toEqual({
          offlineLastSeenAt: "2026-12-28T17:21:00.000Z",
          clearedStatusBotIds: ["bot-evict"],
          offlineRetryCount: 1,
        })

        // Simulate DO eviction: boot brand-new DO instance from the persisted storage map.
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

    it(
      "flushes latched pendingClearedStatusBotIds on alarm skipping newer activity and survives ready broadcast throw",
      async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 28, 18, 10, 0)
      vi.setSystemTime(startMs)
      const { durable, store, ws, setLiveSockets } = setupReadyRace("hash-pending-clear", true)
      mockStubFetch.mockResolvedValue(new Response("ok"))
      store.set("machine_pending_sync", {
        clearedStatusBotIds: ["bot-idle", "bot-active"],
      })
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:10:00.000Z" },
        priorStatus: "online",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-idle", name: "Idle", discriminator: "0001", description: "" },
        { id: "bot-active", name: "Active", discriminator: "0002", description: "" },
      ])
      // Throw inside broadcastBotStatusUpdates during ready -> ready MUST still finish HANDLE_KEY & runtime sync,
      // and pendingClearedStatusBotIds MUST stay latched in machine_pending_sync.
      let dbCalls = 0
      mockCreateDb.mockImplementation(() => {
        dbCalls += 1
        // Call 1: handleReadyFrame's own createDb; Call 2: broadcastBotStatusUpdates's createDb.
        if (dbCalls === 2) throw new Error("transient status broadcast throw")
        return {}
      })
      setLiveSockets([ws])
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
      mockCreateDb.mockReturnValue({})

      expect(store.has(HANDLE_KEY)).toBe(true)
      expect(store.get("machine_pending_sync")).toEqual({
        clearedStatusBotIds: ["bot-idle", "bot-active"],
      })

      // Live agent_activity: bot-active transitions running (must skip clear),
      // while bot-idle emits idle (MUST NOT suppress STATUS_UPDATE(null, null)!).
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      await sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-active",
        state: "running",
      })
      await sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-idle",
        state: "idle",
      })

      // First alarm hits a broadcast throw inside flushPendingMachineOnlineSync -> keeps bot-idle latched.
      mockListVisibleServerIdsForBot.mockResolvedValue([])
      mockTouchMachineHeartbeat.mockResolvedValue(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:10:30.000Z" },
        priorStatus: "online",
      }))
      let alarmDbCalls = 0
      mockCreateDb.mockImplementation(() => {
        alarmDbCalls += 1
        // Call 1: alarm touchMachineHeartbeat; Call 2: broadcastBotStatusUpdates inside flushPendingMachineOnlineSync.
        if (alarmDbCalls === 2) throw new Error("transient alarm status broadcast throw")
        return {}
      })
      await durable.alarm()
      mockCreateDb.mockReturnValue({})
      expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-idle"] })

      // Next alarm succeeds: skips bot-active, broadcasts null/null for bot-idle, and deletes key.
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
        userId: "bot-idle",
        statusEmoji: null,
        statusText: null,
      }))
      expect(statusUpdates.find((b) => b.userId === "bot-active")).toBeUndefined()
      expect(store.has("machine_pending_sync")).toBe(false)

      // P2-3 + P1-2 on ready: failed activityChanges broadcast latches bot-reconciled, and concurrent
      // idle agent_activity during ready MUST NOT suppress its STATUS_UPDATE(null, null) on next ready!
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([
        { botUserId: "bot-reconciled", statusEmoji: null as unknown as string, statusText: null as unknown as string },
      ])
      mockListVisibleServerIdsForBot.mockRejectedValueOnce(new Error("D1 unavailable"))
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
      expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-reconciled"] })

      let releaseReady!: (v: unknown) => void
      mockUpsertMachineByMachineId.mockImplementationOnce(
        () => new Promise((resolve) => { releaseReady = resolve }),
      )
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListVisibleServerIdsForBot.mockResolvedValue([])
      mockStubFetch.mockClear()
      const readyPromise = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseReady).toBeTypeOf("function"))
      // Concurrent idle activity arrives while ready is in flight!
      const idlePromise = sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-reconciled",
        state: "idle",
      })
      releaseReady(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:11:00.000Z" },
        priorStatus: "online",
      }))
      await Promise.all([readyPromise, idlePromise])
      const reconciledUpdates = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update")
      expect(reconciledUpdates).toContainEqual(expect.objectContaining({
        type: "community:status.update",
        userId: "bot-reconciled",
        statusEmoji: null,
        statusText: null,
      }))
      expect(store.has("machine_pending_sync")).toBe(false)

      // P1-3: ready reconciles stale bot-r3, running agent_activity arrives mid-flight before broadcast fails ->
      // pendingClearedStatusSeq MUST be stamped with readySeq (not ingressSeq), so alarm skips bot-r3!
      let releaseReconcile!: (v: Array<{ botUserId: string; statusEmoji: string; statusText: string }>) => void
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(
        () => new Promise((resolve) => { releaseReconcile = resolve }),
      )
      mockListVisibleServerIdsForBot.mockRejectedValueOnce(new Error("D1 unavailable"))
      const r3Ready = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseReconcile).toBeTypeOf("function"))

      // Running activity arrives while ready is awaiting reconcile (bumps ingressSeq > readySeq).
      // Hold getBotBinding so we first verify alarm skips bot-r3 via pendingClearedStatusSeq=readySeq
      // before handleActivityFrame itself runs and clears pendingClearedStatusBotIds.
      let releaseBinding!: (v: { machineId: string; runtime: string; isActive: boolean }) => void
      mockGetBotBinding.mockImplementationOnce(
        () => new Promise((resolve) => { releaseBinding = resolve }),
      )
      const r3Running = sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-r3",
        state: "running",
      })
      releaseReconcile([
        { botUserId: "bot-r3", statusEmoji: null as unknown as string, statusText: null as unknown as string },
      ])
      await r3Ready
      await vi.waitFor(() => expect(releaseBinding).toBeTypeOf("function"))
      expect(store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-r3"] })

      mockListVisibleServerIdsForBot.mockResolvedValue([])
      mockStubFetch.mockClear()
      await durable.alarm()
      const r3AlarmStatus = (await readStubFetchBodies<{
        type?: string
        userId?: string
        statusEmoji?: string | null
        statusText?: string | null
      }>()).filter((b) => b.type === "community:status.update" && b.userId === "bot-r3")
      expect(r3AlarmStatus).toHaveLength(0)
      expect(store.has("machine_pending_sync")).toBe(false)
      releaseBinding({ machineId: "cm_1", runtime: "claude", isActive: true })
      await r3Running

      // P1-3 (R4): DO hibernation scenario — persisted clearedStatusBotIds is cleared immediately when
      // handleActivityFrame(bot-hib, "running") runs, so a fresh hibernated DO alarm never erases its running pill.
      const hibDo = createMachineDO({ credentialHash: "hash-hib-p13" }, { handle: true })
      hibDo.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-hib"] })
      const hibWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        controlHeartbeat: true,
        lastHeartbeatAckAt: startMs,
      })
      hibDo.getWebSockets.mockReturnValue([hibWs])
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      await sendWsJson(hibDo.durable, hibWs, {
        type: "agent_activity",
        agentId: "bot-hib",
        state: "running",
      })
      expect(hibDo.store.has("machine_pending_sync")).toBe(false)

      // Boot fresh DO instance simulating DO hibernation/eviction from persisted storage, then fire alarm.
      const restartedDo = createMachineDO({ credentialHash: "hash-hib-p13" }, { handle: true })
      for (const [k, v] of hibDo.store.entries()) restartedDo.store.set(k, v)
      restartedDo.getWebSockets.mockReturnValue([hibWs])
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:12:00.000Z" },
        priorStatus: "online",
      }))
      mockStubFetch.mockClear()
      await restartedDo.durable.alarm()
      const hibAlarmStatus = (await readStubFetchBodies<{ type?: string; userId?: string }>())
        .filter((b) => b.type === "community:status.update" && b.userId === "bot-hib")
      expect(hibAlarmStatus).toHaveLength(0)
      expect(restartedDo.store.has("machine_pending_sync")).toBe(false)

      // P1-1 + P1-4 (R5): (a) D1 DB.batch failure keeps bot in pendingClearedStatusBotIds;
      // (b) DO storage error on pendingClearedStatusBotIds still delivers upsert_bot without throwing.
      const r5Act = createMachineDO({ credentialHash: "hash-r5-act" }, { handle: true })
      r5Act.store.set("machine_pending_sync", { clearedStatusBotIds: ["bot-r5"] })
      const r5Ws = createMachineSocket({ userId: "u_1", machineId: "cm_1", controlHeartbeat: true })
      r5Act.getWebSockets.mockReturnValue([r5Ws])
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      mockD1Batch.mockRejectedValueOnce(new Error("D1 batch failure"))
      await sendWsJson(r5Act.durable, r5Ws, {
        type: "agent_activity",
        agentId: "bot-r5",
        state: "running",
      })
      expect(r5Act.store.get("machine_pending_sync")).toEqual({ clearedStatusBotIds: ["bot-r5"] })

      // Next running frame for bot-r5-storage succeeds D1 write, but storage.delete throws ->
      // upsert_bot MUST still deliver without rejecting webSocketMessage!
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
    })

    it(
      "prevents in-flight offline cleanup and in-flight ready from resurrecting pending sync after force-close",
      async () => {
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

      // Admin force-close wipes DO storage while runMarkIdentityOffline is suspended.
      storage.setAlarm.mockClear()
      const fcResp = await durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcResp.status).toBe(200)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has("machine_pending_sync")).toBe(false)

      // Resume suspended offline cleanup -> forceCloseGen guard MUST bail without re-persisting or arming alarm.
      releaseClear([{ botUserId: "bot-1", statusEmoji: null, statusText: null }])
      await closePromise

      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has("machine_pending_sync")).toBe(false)
      expect(storage.setAlarm).not.toHaveBeenCalled()

      // P1-4: force-close racing in-flight handleReadyFrame -> zero resurrected pending sync, HANDLE_KEY, or broadcast.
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

      const fcReadyResp = await r2.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcReadyResp.status).toBe(200)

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

      // P1-1 + P1-2: force-close while ready awaits listBotsForMachine AND close is queued behind it ->
      // neither ready nor queued close calls recoverClosedReady/markMachineOffline, persists sync, or arms alarm.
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
      mockStubFetch.mockClear()
      r3.storage.setAlarm.mockClear()

      r3.setLiveSockets([r3.ws])
      const r3Ready = sendWsJson(r3.durable, r3.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releaseListBots).toBeTypeOf("function"))

      // Socket drops and queues markIdentityOffline behind r3Ready on frameQueue, THEN /force-close fires.
      r3.setLiveSockets([])
      const r3Close = r3.durable.webSocketClose(r3.ws as unknown as WebSocket, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()

      const fcR3 = await r3.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcR3.status).toBe(200)

      releaseListBots([])
      await Promise.all([r3Ready, r3Close])

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(r3.store.has(IDENTITY_KEY)).toBe(false)
      expect(r3.store.has(HANDLE_KEY)).toBe(false)
      expect(r3.store.has("machine_pending_sync")).toBe(false)
      expect(r3.storage.setAlarm).not.toHaveBeenCalled()

      // P1-1 (R4): force-close mid-recoverClosedReady when markIdentityOffline rejects ->
      // catch block MUST NOT resurrect IDENTITY_KEY, machine_pending_sync, or arm an alarm.
      const r4 = setupReadyRace("hash-fc-recover", false)
      let rejectMarkOffline!: (err: Error) => void
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:18:00.000Z" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(async () => {
        // Socket closes before listBotsForMachine -> isReadyEpochStillLive returns false -> recoverClosedReady runs.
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

      const fcR4 = await r4.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcR4.status).toBe(200)
      rejectMarkOffline(new Error("D1 offline mark boom"))
      await r4Ready

      expect(r4.store.has(IDENTITY_KEY)).toBe(false)
      expect(r4.store.has(HANDLE_KEY)).toBe(false)
      expect(r4.store.has("machine_pending_sync")).toBe(false)
      expect(r4.storage.setAlarm).not.toHaveBeenCalled()

      // P1-2 (R4): force-close while handleMachineAlarm awaits getMachineByIdForUser ->
      // alarm exits cleanly without calling markIdentityOffline, publishMachinePresence, or storage.setAlarm.
      const r5 = setupNoWsMachineDO({ credentialHash: "hash-fc-alarm" }, { handle: true })
      let releaseLookup!: (row: unknown) => void
      mockGetMachineByIdForUser.mockImplementationOnce(
        () => new Promise((resolve) => { releaseLookup = resolve }),
      )
      mockMarkMachineOffline.mockClear()
      mockStubFetch.mockClear()
      r5.storage.setAlarm.mockClear()

      const alarmPromise = r5.durable.alarm()
      await vi.waitFor(() => expect(releaseLookup).toBeTypeOf("function"))

      const fcR5 = await r5.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcR5.status).toBe(200)
      releaseLookup(makeOnlineRow("2020-01-01T00:00:00.000Z"))
      await alarmPromise

      expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r5.storage.setAlarm).not.toHaveBeenCalled()
      expect(r5.store.has(IDENTITY_KEY)).toBe(false)
      expect(r5.store.has("machine_pending_sync")).toBe(false)

      // P1-2 (R5): force-close mid-handleActivityFrame prevents DB.batch, pendingClearedStatusBotIds mutation,
      // upsert_bot, and recordBotModelObservation / BOT_MODEL_CHANGED.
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
      const fcR6 = await r6.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcR6.status).toBe(200)
      releaseProfile({ statusEmoji: null, statusText: null })
      await actPromise

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockRecordBotModelObservation).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(r6.store.has("machine_pending_sync")).toBe(false)

      // P1-3 (R5): force-close arriving while storage.put(IDENTITY_KEY) awaits inside recoverClosedReady's catch
      // MUST delete IDENTITY_KEY back, not poison machineIdentityCache, and not arm an alarm.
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
        if (origPut) {
          await origPut(keyOrEntries, val)
        } else if (typeof keyOrEntries === "string") {
          r7.store.set(keyOrEntries, val)
        }
      })
      r7.storage.setAlarm.mockClear()
      r7.setLiveSockets([r7.ws])
      const r7Ready = sendWsJson(r7.durable, r7.ws, makeReadyFrame({ runningAgents: [] }))
      await vi.waitFor(() => expect(releasePutId).toBeTypeOf("function"))

      const fcR7 = await r7.durable.fetch(new Request("http://internal/force-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }))
      expect(fcR7.status).toBe(200)
      releasePutId()
      await r7Ready

      expect(r7.store.has(IDENTITY_KEY)).toBe(false)
      expect(r7.store.has("machine_pending_sync")).toBe(false)
      expect(r7.storage.setAlarm).not.toHaveBeenCalled()
    })
  })
})

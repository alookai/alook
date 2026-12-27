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
  mockGetBotBinding,
  mockGetMachineByIdForUser,
  mockGetNextPendingDiagnosticDeadlineForMachine,
  mockGetProfile,
  mockListBotsForMachine,
  mockListServerIdsForUser,
  mockMarkMachineOffline,
  mockMarkMachineOnlineIfOffline,
  mockReconcileBotActivityFromRunningAgents,
  mockStubFetch,
  mockTimeoutPendingDiagnosticReportsForMachine,
  mockTouchMachineHeartbeat,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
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

      // Socket closes before D1 ready commits: close sees offline (stale_epoch)
      // and deletes both IDENTITY_KEY and HANDLE_KEY.
      setLiveSockets([])
      await durable.webSocketClose(ws as any, 1001, "going away", true)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(store.has(HANDLE_KEY)).toBe(false)

      // Now D1 ready commits status='online' and handleReadyFrame resumes.
      dbStatus = "online"
      resolveReady(raceReadyResult())
      await readyPromise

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
      // First close sees offline (stale_epoch), recovery close throws transiently, alarm expire succeeds.
      mockMarkMachineOffline
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("D1 unavailable"))
        .mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: new Date(startMs + 120_000).toISOString() }))

      const readyPromise = sendWsJson(durable, ws, readyPayload)
      await readyStarted

      setLiveSockets([])
      await durable.webSocketClose(ws as any, 1006, "network drop", false)

      resolveReady(raceReadyResult({
        machine: { lastSeenAt: new Date(startMs).toISOString() },
        priorDaemonVersion: "0.1.88",
      }))
      await readyPromise

      expect(store.get(IDENTITY_KEY)).toEqual({ userId: "u_1", machineId: "cm_1", credentialHash: "epoch-transient" })
      expect(store.has(HANDLE_KEY)).toBe(false)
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
      await durable.webSocketClose(ws as any, 1001, "rotated", true)

      resolveReady(raceReadyResult({ priorDaemonVersion: "0.1.88" }))
      await readyPromise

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

      // Close runs after D1 ready committed, flipping D1 offline and clearing local keys.
      setLiveSockets([])
      await durable.webSocketClose(ws as any, 1000, "closed", true)
      expect(dbStatus).toBe("offline")
      mockStubFetch.mockClear()

      resolveReconcile([])
      await readyPromise

      // Ready resumes to a closed socket: no HANDLE_KEY, no online broadcast, no duplicate offline broadcast.
      expect(store.has(HANDLE_KEY)).toBe(false)
      expect(store.has(IDENTITY_KEY)).toBe(false)
      expect(mockStubFetch).not.toHaveBeenCalled()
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

      // Old socket closes and wipes local keys, then same-credential replacement reconnects.
      setLiveSockets([])
      await durable.webSocketClose(oldWs as any, 1001, "replaced", true)
      setLiveSockets([newWs])
      store.set(IDENTITY_KEY, { userId: "u_1", machineId: "cm_1", credentialHash: "epoch-reconnect" })
      store.set(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })

      resolveReady(raceReadyResult())
      await readyPromise

      expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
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

      const closePromise = durable.webSocketClose(oldWs as any, 1001, "drop", false)
      await Promise.resolve()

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
        let resolveOffline!: () => void
        mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
          resolveOffline = () => resolve(makeOfflineRow({ lastSeenAt: "2026-12-11T13:00:00.000Z" }))
        }))
        mockClearBotActivityPresetsOnDisconnect.mockClear()
        mockStubFetch.mockClear()

        const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
        await Promise.resolve()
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
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })

        // Prime telemetryCache with running status on oldWs.
        await sendWsJson(durable, oldWs, { type: "agent_activity", agentId: "bot_1", state: "running" })
        expect(mockUpdateProfile).toHaveBeenCalledTimes(1)

        mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-11T13:00:00.000Z" }))
        let resolveClear!: () => void
        mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(() => new Promise((resolve) => {
          resolveClear = () => resolve([{ botUserId: "bot_1", statusEmoji: null, statusText: null }])
        }))
        mockUpdateProfile.mockClear()
        mockStubFetch.mockClear()

        const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
        for (let i = 0; i < 4; i++) await Promise.resolve()
        setLiveSockets([newWs])
        resolveClear()
        await closePromise

        const extractStatusEvents = async () => (await readStubFetchCalls<{ type?: string; event?: { type?: string } }>())
          .filter((call) => call.url.endsWith("/room/server-broadcast") || call.url.endsWith("/community-broadcast"))
          .map((call) => call.body.event ?? call.body)
          .filter((ev) => ev?.type === "community:status.update")

        expect(await extractStatusEvents()).toEqual([])

        // Reconnected socket immediately resyncs running -> must miss invalidated cache, write D1, and broadcast STATUS_UPDATE.
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
        mockStubFetch.mockClear()
        await sendWsJson(durable, newWs, { type: "agent_activity", agentId: "bot_1", state: "running" })
        expect(mockUpdateProfile).toHaveBeenCalledWith(expect.anything(), "bot_1", { statusEmoji: "⚡", statusText: "Working on it" })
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
      mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }] as any)
      const ws = createMachineSocket()

      await durable.webSocketClose(ws as any, 1000, "daemon quit", true)

      const runtimeClears = (await readStubFetchCalls<{ op?: string; machineId?: string }>("/owned-bot-runtime"))
        .filter((call) => call.body.op === "offline_machine")
        .map((call) => ({ target: call.targetUserId, op: call.body.op, machineId: call.body.machineId }))

      expect(runtimeClears).toEqual([{ target: "u_1", op: "offline_machine", machineId: "cm_1" }])
    })
  })
})

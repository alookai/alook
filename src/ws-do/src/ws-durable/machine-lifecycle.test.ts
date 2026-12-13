import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  cleanupHarness,
  createDO,
  mockClearBotActivityPresetsOnDisconnect,
  mockGetBotBinding,
  mockGetMachineByIdForUser,
  mockGetProfile,
  mockListBotsForMachine,
  mockListServerIdsForUser,
  mockMarkMachineOffline,
  mockMarkMachineOnlineIfOffline,
  mockReconcileBotActivityFromRunningAgents,
  mockStubFetch,
  mockTouchMachineHeartbeat,
  mockTimeoutPendingDiagnosticReportsForMachine,
  mockGetNextPendingDiagnosticDeadlineForMachine,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
  resetHarness,
  createMachineDO,
  createMachineSocket,
} from "./test-harness"

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("community-machine — webSocketClose presence lifecycle", () => {
      // These tests cover the "graceful daemon quit → immediate offline" fix.
      it("flips status=offline via credential-scoped markMachineOffline and broadcasts on real transition", async () => {
        const { durable, store, ctx } = createMachineDO()
        // Arm a placeholder alarm so we can check deleteAlarm ran.
        await ctx.storage.setAlarm(Date.now() + 90_000)
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "2026-07-06T00:00:00.000Z",
        })

        const ws = createMachineSocket()

        await durable.webSocketClose(ws as any, 1000, "test complete", true)

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        const [, args] = mockMarkMachineOffline.mock.calls[0]!
        expect(args).toMatchObject({
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "0".repeat(64),
        })
        // Broadcast fired via notifyUserDO → user DO's /broadcast endpoint.
        expect(mockStubFetch).toHaveBeenCalled()
        // Alarm was cleaned up and storage keys deleted.
        expect(ctx.storage.deleteAlarm).toHaveBeenCalled()
        expect(store.has("community-machine-identity")).toBe(false)
        expect(store.has("community-machine-handle")).toBe(false)
      })

      it("revoked credential on normal close is terminal local cleanup without a broadcast", async () => {
        const { durable, store, ctx } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "revoked",
        })
        mockMarkMachineOffline.mockResolvedValueOnce(null)

        const ws = createMachineSocket()

        mockStubFetch.mockClear()
        ;(ctx.storage.setAlarm as any).mockClear?.()
        ;(ctx.storage.deleteAlarm as any).mockClear?.()
        await durable.webSocketClose(ws as any, 1000, "test complete", true)

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        // No broadcast fired — the guarded UPDATE returned zero rows.
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(ctx.storage.setAlarm).not.toHaveBeenCalled()
        expect(ctx.storage.deleteAlarm).not.toHaveBeenCalled()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
      })

      it("missing IDENTITY_KEY (never fully accepted) is a clean no-op — no markMachineOffline, no alarm", async () => {
        const { durable, store, ctx } = createDO()
        // No identity in storage.
        expect(store.has("community-machine-identity")).toBe(false)

        const ws = createMachineSocket()

          // Clear any setAlarm calls made during createDO setup.
          ; (ctx.storage.setAlarm as any).mockClear?.()

        await durable.webSocketClose(ws as any, 1000, "test complete", true)

        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        // No alarm armed — with no identity there's nothing recoverable to do.
        // HANDLE_KEY is written alongside IDENTITY_KEY, so if identity is gone
        // the alarm has no state to act on either.
        expect(ctx.storage.setAlarm).not.toHaveBeenCalled()
      })

      it("keeps online state and DO identity when a replacement socket becomes ready before the old socket closes", async () => {
        const { durable, store, getWebSockets, ctx } = createMachineDO({ credentialHash: "same-cmk" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        await ctx.storage.setAlarm(Date.now() + 90_000)

        const oldSocket = createMachineSocket()
        const newSocket = createMachineSocket()
        getWebSockets.mockReturnValue([oldSocket, newSocket])

        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.7",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-08-13T08:00:00.000Z",
          },
          priorLastSeenAt: "2026-08-13T07:59:00.000Z",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.6",
          priorStatus: "online",
        })
        await durable.webSocketMessage(
          newSocket as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            daemonVersion: "0.1.7",
          }),
        )
        expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)

        mockStubFetch.mockClear()
        ;(ctx.storage.deleteAlarm as any).mockClear?.()
        await durable.webSocketClose(oldSocket as any, 1001, "replaced", true)

        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(ctx.storage.deleteAlarm).not.toHaveBeenCalled()
        expect(store.get("community-machine-identity")).toEqual({
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "same-cmk",
        })
        expect(store.get("community-machine-handle")).toEqual({
          userId: "u_1",
          machineId: "cm_1",
        })
      })

      it("does not count the closing socket itself as a live replacement", async () => {
        const { durable, store, getWebSockets } = createMachineDO({ credentialHash: "credential" })
        const closing = createMachineSocket()
        getWebSockets.mockReturnValue([closing])
        mockMarkMachineOffline.mockResolvedValueOnce(null)

        await durable.webSocketClose(closing as any, 1000, "test complete", true)

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      })

      it("does not let different-user, different-machine, or unauthenticated sockets suppress offline", async () => {
        const { durable, store, getWebSockets } = createMachineDO({ credentialHash: "credential" })
        const closing = createMachineSocket()
        const otherMachine = createMachineSocket({ machineId: "cm_2" })
        const otherUser = createMachineSocket({ userId: "u_2" })
        const unauthenticated = createMachineSocket({ authenticated: false })
        getWebSockets.mockReturnValue([closing, otherMachine, otherUser, unauthenticated])
        mockMarkMachineOffline.mockResolvedValueOnce(null)

        await durable.webSocketClose(closing as any, 1000, "test complete", true)

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
      })
    })

  describe("community-machine — alarm presence + backfill", () => {
      it("capability-gated heartbeat requires the matching nonce and ignores duplicate/stale acks", async () => {
        vi.spyOn(Date, "now").mockReturnValue(10_000_000)
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 9_940_000 })
        getWebSockets.mockReturnValue([ws])
        mockTouchMachineHeartbeat.mockResolvedValueOnce({
          machine: { id: "cm_1", status: "online", lastSeenAt: "now" },
          priorLastSeenAt: "before",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.0",
          priorStatus: "online",
        })

        await durable.alarm()

        expect(ws.send).toHaveBeenCalledOnce()
        const heartbeat = JSON.parse(ws.send.mock.calls[0]![0] as string) as {
          type: string
          nonce: string
        }
        expect(heartbeat.type).toBe("machine:heartbeat")
        expect((ws._attachment as any).pendingHeartbeatNonce).toBe(heartbeat.nonce)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "machine_heartbeat_ack",
          nonce: "stale-nonce",
        }))
        expect((ws._attachment as any).pendingHeartbeatNonce).toBe(heartbeat.nonce)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "machine_heartbeat_ack",
          nonce: heartbeat.nonce,
        }))
        expect(ws._attachment).toMatchObject({
          lastHeartbeatAckAt: 10_000_000,
          pendingHeartbeatNonce: undefined,
        })

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "machine_heartbeat_ack",
          nonce: heartbeat.nonce,
        }))
        expect((ws._attachment as any).lastHeartbeatAckAt).toBe(10_000_000)
      })

      it("expires a retained capability socket after the app-level lease and flips D1 once", async () => {
        vi.spyOn(Date, "now").mockReturnValue(20_000_000)
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 19_800_000 })
        getWebSockets.mockReturnValue([ws])
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "now",
        })

        await durable.alarm()

        expect(ws.close).toHaveBeenCalledWith(1011, "Heartbeat lease expired")
        expect(mockTouchMachineHeartbeat).not.toHaveBeenCalled()
        expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
      })

      it("forgets an expired retained socket whose credential no longer owns the D1 row", async () => {
        vi.spyOn(Date, "now").mockReturnValue(20_000_000)
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "revoked-credential",
        })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 19_800_000 })
        getWebSockets.mockReturnValue([ws])
        mockMarkMachineOffline.mockResolvedValueOnce(null)
        mockStubFetch.mockClear()

        await durable.alarm()

        expect(ws.close).toHaveBeenCalledWith(1011, "Heartbeat lease expired")
        expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
      })

      it("fails closed when an authenticated socket lacks the heartbeat capability", async () => {
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          status: "offline",
          lastSeenAt: "now",
        })

        await durable.alarm()

        expect(ws.close).toHaveBeenCalledWith(1008, "Daemon upgrade required")
        expect(mockTouchMachineHeartbeat).not.toHaveBeenCalled()
        expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
      })

      it("grants newly accepted sockets a 15s ready-frame grace window before failing closed", async () => {
        let nowMs = 10_000_000
        vi.spyOn(Date, "now").mockImplementation(() => nowMs)
        const { durable, store, getWebSockets, storage } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        const ws = createMachineSocket({ connectedAt: nowMs - 2_000 })
        getWebSockets.mockReturnValue([ws])

        await durable.alarm()

        expect(ws.close).not.toHaveBeenCalled()
        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        expect(store.has("community-machine-identity")).toBe(true)
        expect(storage.setAlarm).toHaveBeenCalledWith(nowMs - 2_000 + 15_000)

        nowMs += 13_000
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          status: "offline",
          lastSeenAt: "now",
        })

        await durable.alarm()

        expect(ws.close).toHaveBeenCalledWith(1008, "Daemon upgrade required")
        expect(mockMarkMachineOffline).toHaveBeenCalledOnce()
        expect(store.has("community-machine-identity")).toBe(false)
      })

      it("prunes expired reset-pending keys on alarm while keeping fresh ones and clears all on offline", async () => {
        const nowMs = 20_000_000
        vi.spyOn(Date, "now").mockReturnValue(nowMs)
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        store.set("reset-pending:l_stale", {
          kind: "session_reset",
          trigger: "single",
          createdAt: nowMs - 11 * 60_000,
        })
        store.set("reset-pending:l_fresh", {
          kind: "session_reset",
          trigger: "single",
          createdAt: nowMs - 60_000,
        })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: nowMs })
        getWebSockets.mockReturnValue([ws])
        mockTouchMachineHeartbeat.mockResolvedValueOnce({
          machine: { id: "cm_1", status: "online", lastSeenAt: "now" },
          priorLastSeenAt: "before",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.0",
          priorStatus: "online",
        })

        await durable.alarm()

        expect(store.has("reset-pending:l_stale")).toBe(false)
        expect(store.has("reset-pending:l_fresh")).toBe(true)

        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "now",
        })
        await durable.webSocketClose(ws as any, 1000, "done", true)

        expect(store.has("reset-pending:l_fresh")).toBe(false)
      })

      it("machine-keyed deadline owner expires D1 without a socket, poll, or daemon reconnect", async () => {
        vi.spyOn(Date, "now").mockReturnValue(30_000_000)
        const { durable, store, getWebSockets } = createDO()
        getWebSockets.mockReturnValue([])
        store.set("community-machine-diagnostic-alarm-hint", {
          machineId: "cm_1",
          deadlineAt: 29_999_999,
        })
        mockGetNextPendingDiagnosticDeadlineForMachine.mockResolvedValueOnce(null)

        await durable.alarm()

        expect(mockTimeoutPendingDiagnosticReportsForMachine).toHaveBeenCalledWith({}, {
          machineId: "cm_1",
          nowMs: 30_000_000,
        })
        expect(store.has("community-machine-diagnostic-alarm-hint")).toBe(false)
      })

      it("current-epoch heartbeat projects an offline row online and broadcasts", async () => {
        const { durable, store, getWebSockets, ctx } = createMachineDO({ credentialHash: "abc" })

        // Attach a live authenticated community-machine WS.
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: Date.now() })
        getWebSockets.mockReturnValue([ws])

        mockTouchMachineHeartbeat.mockResolvedValueOnce({
          machine: { id: "cm_1", status: "online", lastSeenAt: "now" },
          priorLastSeenAt: "earlier",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.0",
          priorStatus: "offline",
        })

        mockStubFetch.mockClear()
        await durable.alarm()

        expect(mockTouchMachineHeartbeat).toHaveBeenCalledTimes(1)
        expect(mockTouchMachineHeartbeat).toHaveBeenCalledWith({}, "u_1", "cm_1", "abc")
        expect(mockMarkMachineOnlineIfOffline).not.toHaveBeenCalled()
        // Broadcast fired for the offline→online transition.
        expect(mockStubFetch).toHaveBeenCalled()
        // Alarm rescheduled for the next heartbeat tick.
        expect(ctx.storage.setAlarm).toHaveBeenCalled()
      })

      it("live-WS + status=online row (steady state): no broadcast fires (double-broadcast regression guard)", async () => {
        const { durable, store, getWebSockets, ctx } = createMachineDO({ credentialHash: "abc" })

        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: Date.now() })
        getWebSockets.mockReturnValue([ws])

        mockTouchMachineHeartbeat.mockResolvedValueOnce({
          machine: { id: "cm_1", status: "online", lastSeenAt: "now" },
          priorLastSeenAt: "earlier",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.0",
          priorStatus: "online",
        })

        mockStubFetch.mockClear()
        await durable.alarm()

        expect(mockTouchMachineHeartbeat).toHaveBeenCalledTimes(1)
        expect(mockMarkMachineOnlineIfOffline).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        // Alarm rescheduled.
        expect(ctx.storage.setAlarm).toHaveBeenCalled()
      })

      it("no-live-WS + stale row: markMachineOffline flips + broadcasts + cleans HANDLE_KEY / IDENTITY_KEY", async () => {
        const { durable, store, getWebSockets, ctx } = createDO()
        // No live WS.
        getWebSockets.mockReturnValue([])
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "abc",
        })
        // Stale row — lastSeenAt is more than 120s (mocked threshold) ago.
        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(Date.now() - 200_000).toISOString(),
          availableRuntimes: [],
        })
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "now",
        })

        mockStubFetch.mockClear()
        await durable.alarm()

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        expect(mockStubFetch).toHaveBeenCalled()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
        // Combined machine/diagnostics scheduling explicitly clears the alarm
        // after the terminal offline flip leaves no remaining work.
        expect(ctx.storage.deleteAlarm).toHaveBeenCalled()
      })

      it("no-live-WS + stale row + no identity (mid-lifecycle wipe): still broadcasts offline using stored handle so UI sees the transition", async () => {
        const { durable, store, getWebSockets, ctx } = createDO()
        getWebSockets.mockReturnValue([])
        // HANDLE_KEY is present (written at accept) but IDENTITY_KEY was
        // wiped mid-lifecycle. The stale-flip branch can't run the
        // credential-scoped UPDATE, but must still broadcast so the UI
        // reflects the transition.
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        expect(store.has("community-machine-identity")).toBe(false)

        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(Date.now() - 200_000).toISOString(),
          availableRuntimes: [],
        })

        mockStubFetch.mockClear()
        await durable.alarm()

        // DB flip skipped (no identity to scope the credential guard).
        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        // But the UI broadcast MUST still fire — otherwise the machine
        // chip stays green until reload.
        expect(mockStubFetch).toHaveBeenCalled()
        // Storage keys dropped — this DO's presence lifecycle is done.
        expect(store.has("community-machine-handle")).toBe(false)
        expect(ctx.storage.deleteAlarm).toHaveBeenCalled()
      })

      it("no-live-WS + fresh row: reschedules alarm to exact stale moment, no broadcast, no DB flip", async () => {
        const { durable, store, getWebSockets, ctx } = createDO()
        getWebSockets.mockReturnValue([])
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "abc",
        })
        // Fresh row — lastSeenAt is 10s ago.
        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(Date.now() - 10_000).toISOString(),
          availableRuntimes: [],
        })

        mockStubFetch.mockClear()
        await durable.alarm()

        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        // Storage keys retained; alarm rescheduled precisely to the stale moment.
        expect(store.has("community-machine-handle")).toBe(true)
        expect(store.has("community-machine-identity")).toBe(true)
        expect(ctx.storage.setAlarm).toHaveBeenCalled()
      })
    })

  describe("C2b characterization — machine lifecycle", () => {
      it("arms the exact offline retry when close-time D1 marking rejects", async () => {
        vi.spyOn(Date, "now").mockReturnValue(3_000_000)
        const { durable, store, storage } = createMachineDO({ credentialHash: "hash" })
        mockMarkMachineOffline.mockRejectedValueOnce(new Error("d1 unavailable"))
        const ws = createMachineSocket()

        await expect(
          durable.webSocketClose(ws as any, 1006, "", false),
        ).resolves.toBeUndefined()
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
        const { durable, getWebSockets, store, storage } = createDO()
        getWebSockets.mockReturnValue([])
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        mockGetMachineByIdForUser.mockResolvedValueOnce(null)

        await durable.alarm()

        expect(storage.delete.mock.calls).toEqual([
          ["community-machine-handle"],
          ["community-machine-identity"],
        ])
        expect(storage.setAlarm).not.toHaveBeenCalled()
      })

      it("reschedules the exact heartbeat when live heartbeat touch rejects", async () => {
        vi.spyOn(Date, "now").mockReturnValue(4_000_000)
        const { durable, getWebSockets, store, storage } = createMachineDO({ credentialHash: "hash" })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 4_000_000 })
        getWebSockets.mockReturnValue([ws])
        mockTouchMachineHeartbeat.mockRejectedValueOnce(new Error("d1 unavailable"))

        await expect(durable.alarm()).resolves.toBeUndefined()
        expect(storage.setAlarm).toHaveBeenCalledWith(4_060_000)
      })

      it("reschedules without broadcasting when current-epoch heartbeat is a guarded no-op", async () => {
        vi.spyOn(Date, "now").mockReturnValue(5_000_000)
        const { durable, getWebSockets, store, storage } = createMachineDO({ credentialHash: "hash" })
        const ws = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 5_000_000 })
        getWebSockets.mockReturnValue([ws])
        mockTouchMachineHeartbeat.mockResolvedValueOnce(null)

        await expect(durable.alarm()).resolves.toBeUndefined()
        expect(storage.setAlarm).toHaveBeenCalledWith(5_060_000)
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("retains lifecycle storage and retries when a stale offline flip rejects", async () => {
        vi.spyOn(Date, "now").mockReturnValue(6_000_000)
        const { durable, getWebSockets, store, storage } = createDO()
        getWebSockets.mockReturnValue([])
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(5_800_000).toISOString(),
          availableRuntimes: [],
        })
        mockMarkMachineOffline.mockRejectedValueOnce(new Error("d1 unavailable"))

        await expect(durable.alarm()).resolves.toBeUndefined()
        expect(storage.delete).not.toHaveBeenCalled()
        expect(store.has("community-machine-handle")).toBe(true)
        expect(store.has("community-machine-identity")).toBe(true)
        expect(storage.setAlarm).toHaveBeenCalledWith(6_060_000)
      })

      it("does not broadcast a stale null flip and still cleans lifecycle storage", async () => {
        vi.spyOn(Date, "now").mockReturnValue(7_000_000)
        const { durable, getWebSockets, store, storage } = createDO()
        getWebSockets.mockReturnValue([])
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "hash",
        })
        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(6_800_000).toISOString(),
          availableRuntimes: [],
        })
        mockMarkMachineOffline.mockResolvedValueOnce(null)
        mockStubFetch.mockClear()

        await durable.alarm()

        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(storage.delete.mock.calls).toEqual([
          ["community-machine-handle"],
          ["community-machine-identity"],
        ])
      })

      it("renews an idle connected bot's server room presence past 30m without disturbing its idle status", async () => {
        vi.useFakeTimers()
        const startMs = Date.UTC(2026, 11, 7, 10, 0, 0)
        vi.setSystemTime(startMs)

        const serverRoom = createDO()
        const { durable, env, store, getWebSockets } = createDO()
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
            if (body.includes("community:status.update")) {
              statusUpdateFrames.push(body)
            }
            return new (globalThis.Response as any)(JSON.stringify({ sent: 1 }))
          }),
        }))

        store.set("community-machine-handle", { userId: "u_owner", machineId: "cm_idle" })
        store.set("community-machine-identity", {
          userId: "u_owner",
          machineId: "cm_idle",
          credentialHash: "hash-idle",
        })
        const ws = createMachineSocket({ machineId: "cm_idle", userId: "u_owner", connectedAt: startMs })
        getWebSockets.mockReturnValue([ws])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot_idle", name: "IdleBot", discriminator: "0001", description: "" },
        ])
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])

        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: "cm_idle",
            hostname: "host",
            displayName: null,
            platform: "darwin",
            arch: "arm64",
            osRelease: "24.0.0",
            daemonVersion: "1.0.0",
            lastSeenAt: new Date(startMs).toISOString(),
            status: "online",
            availableRuntimes: [],
            createdAt: new Date(startMs).toISOString(),
            updatedAt: new Date(startMs).toISOString(),
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "1.0.0",
          priorStatus: "offline",
        })

        // Initial ready frame transitions machine online with zero running agents (idle bot).
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready",
          hostname: "host",
          platform: "darwin",
          arch: "arm64",
          osRelease: "24.0.0",
          daemonVersion: "1.0.0",
          capabilities: ["control-heartbeat-v1"],
          runtimeReport: [],
          runningAgents: [],
        }))

        // Advance 35 minutes (> 30m ROOM_ENTRY_TTL_MS) with 60s machine heartbeats and zero bot activity.
        for (let minute = 1; minute <= 35; minute++) {
          vi.advanceTimersByTime(60_000)
          mockTouchMachineHeartbeat.mockResolvedValueOnce({
            machine: {
              id: "cm_idle",
              status: "online",
              lastSeenAt: new Date(Date.now()).toISOString(),
            },
            priorLastSeenAt: new Date(Date.now() - 60_000).toISOString(),
            priorAvailableRuntimes: [],
            priorDaemonVersion: "1.0.0",
            priorStatus: "online",
          })
          ws.send.mockClear()
          await durable.alarm()
          const hb = JSON.parse(ws.send.mock.calls[0]![0] as string) as { type: string; nonce: string }
          expect(hb.type).toBe("machine:heartbeat")
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "machine_heartbeat_ack",
            nonce: hb.nonce,
          }))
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

        const { durable, env, store, getWebSockets } = createDO()
        let attempts = 0
        ;(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mockImplementation((name: string) => name)
        ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockImplementation(() => ({
          fetch: vi.fn(async () => {
            attempts++
            if (attempts === 1) return new (globalThis.Response as any)("unavailable", { status: 503 })
            return new (globalThis.Response as any)(JSON.stringify({ ok: true }), { status: 200 })
          }),
        }))

        store.set("community-machine-handle", { userId: "u_owner", machineId: "cm_retry" })
        store.set("community-machine-identity", {
          userId: "u_owner",
          machineId: "cm_retry",
          credentialHash: "hash-retry",
        })
        const ws = createMachineSocket({ machineId: "cm_retry", userId: "u_owner", controlHeartbeat: true, lastHeartbeatAckAt: startMs, presenceRenewedAt: startMs - 10 * 60_000 })
        getWebSockets.mockReturnValue([ws])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot_retry", name: "RetryBot", discriminator: "0002", description: "" },
        ])
        mockListServerIdsForUser.mockResolvedValue(["srv_1"])

        mockTouchMachineHeartbeat.mockResolvedValue({
          machine: { id: "cm_retry", status: "online", lastSeenAt: new Date(startMs).toISOString() },
          priorLastSeenAt: new Date(startMs - 60_000).toISOString(),
          priorAvailableRuntimes: [],
          priorDaemonVersion: "1.0.0",
          priorStatus: "online",
        })

        // First heartbeat renewal gets 503 -> does not advance presenceRenewedAt.
        await durable.alarm()
        expect(attempts).toBe(1)
        expect((ws._attachment as any).presenceRenewedAt).toBe(startMs - 10 * 60_000)

        // Ack and advance 60s -> retries and stamps presenceRenewedAt on success.
        const hb = JSON.parse(ws.send.mock.calls[0]![0] as string) as { nonce: string }
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "machine_heartbeat_ack", nonce: hb.nonce }))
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

      const readyFrame = JSON.stringify({
        type: "ready",
        hostname: "host",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "0.1.88",
        capabilities: ["control-heartbeat-v1"],
        runtimeReport: [],
        runningAgents: [],
      })

      it("recovers D1 offline and avoids stranding HANDLE_KEY when webSocketClose fires during D1 ready", async () => {
        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-race" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        await storage.setAlarm(Date.now() + 60_000)

        const ws = createMachineSocket()
        let liveSockets: unknown[] = [ws]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let dbStatus: "online" | "offline" = "offline"
        let resolveReady!: (value: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(
          () => new Promise((resolve) => { resolveReady = resolve }),
        )
        mockMarkMachineOffline.mockImplementation(async () => {
          if (dbStatus !== "online") return null
          dbStatus = "offline"
          return {
            id: "cm_1",
            userId: "u_1",
            status: "offline",
            lastSeenAt: "2026-12-09T10:00:01.000Z",
          }
        })

        const readyPromise = durable.webSocketMessage(ws as any, readyFrame)
        await Promise.resolve()

        // Socket closes before D1 ready commits: close sees offline (stale_epoch)
        // and deletes both IDENTITY_KEY and HANDLE_KEY.
        liveSockets = []
        await durable.webSocketClose(ws as any, 1001, "going away", true)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(store.has("community-machine-handle")).toBe(false)

        // Now D1 ready commits status='online' and handleReadyFrame resumes.
        dbStatus = "online"
        resolveReady({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.88",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-12-09T10:00:00.000Z",
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.87",
          priorStatus: "offline",
        })
        await readyPromise

        expect(dbStatus).toBe("offline")
        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(2)
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(await storage.getAlarm()).toBeNull()

        const broadcasts = await Promise.all(
          mockStubFetch.mock.calls.map(([req]) => (req as Request).clone().json() as Promise<{ type: string; status?: string }>),
        )
        expect(broadcasts.some((b) => b.type === "community:machine.updated")).toBe(false)
        expect(broadcasts.some((b) => b.type === "community:machine.status" && b.status === "offline")).toBe(true)
      })

      it("retains IDENTITY_KEY and retry alarm on transient recovery error so the alarm later flips D1 offline", async () => {
        vi.useFakeTimers()
        const startMs = Date.UTC(2026, 11, 9, 10, 0, 0)
        vi.setSystemTime(startMs)

        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-transient" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        const ws = createMachineSocket()
        let liveSockets: unknown[] = [ws]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let resolveReady!: (value: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(
          () => new Promise((resolve) => { resolveReady = resolve }),
        )
        // First close sees offline (stale_epoch), recovery close throws transiently, alarm expire succeeds.
        mockMarkMachineOffline
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error("D1 unavailable"))
          .mockResolvedValueOnce({
            id: "cm_1",
            userId: "u_1",
            status: "offline",
            lastSeenAt: new Date(startMs + 120_000).toISOString(),
          })

        const readyPromise = durable.webSocketMessage(ws as any, readyFrame)
        await Promise.resolve()

        liveSockets = []
        await durable.webSocketClose(ws as any, 1006, "network drop", false)

        resolveReady({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.88",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: new Date(startMs).toISOString(),
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.88",
          priorStatus: "offline",
        })
        await readyPromise

        expect(store.get("community-machine-identity")).toEqual({
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "epoch-transient",
        })
        expect(store.has("community-machine-handle")).toBe(false)
        expect(await storage.getAlarm()).not.toBeNull()
        expect(mockStubFetch).not.toHaveBeenCalled()

        // Once offline threshold elapses and D1 recovers, the alarm flips D1 offline using IDENTITY_KEY.
        vi.advanceTimersByTime(120_000)
        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(startMs).toISOString(),
          availableRuntimes: [],
        })
        await durable.alarm()

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(3)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(store.has("community-machine-handle")).toBe(false)
        expect(await storage.getAlarm()).toBeNull()
        expect(mockStubFetch).toHaveBeenCalled()
      })

      it("preserves stale_epoch safety without broadcasting or writing HANDLE_KEY when close happens during ready and credential is rotated", async () => {
        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-rotated" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        await storage.setAlarm(Date.now() + 60_000)

        const ws = createMachineSocket()
        let liveSockets: unknown[] = [ws]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let resolveReady!: (value: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(
          () => new Promise((resolve) => { resolveReady = resolve }),
        )
        // Both close and recovery get stale_epoch (credential rotated to a newer DO).
        mockMarkMachineOffline.mockResolvedValue(null)

        const readyPromise = durable.webSocketMessage(ws as any, readyFrame)
        await Promise.resolve()

        liveSockets = []
        await durable.webSocketClose(ws as any, 1001, "rotated", true)

        resolveReady({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.88",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-12-09T10:00:00.000Z",
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.88",
          priorStatus: "offline",
        })
        await readyPromise

        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(await storage.getAlarm()).toBeNull()
      })

      it("does not write HANDLE_KEY or publish online when webSocketClose fires during post-ready bot reconciliation", async () => {
        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-reconcile" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        const ws = createMachineSocket()
        let liveSockets: unknown[] = [ws]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let dbStatus: "online" | "offline" = "online"
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.88",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-12-09T10:00:00.000Z",
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.87",
          priorStatus: "offline",
        })
        let resolveReconcile!: (value: Array<{ botUserId: string; statusEmoji: string; statusText: string }>) => void
        mockReconcileBotActivityFromRunningAgents.mockImplementationOnce(
          () => new Promise((resolve) => { resolveReconcile = resolve }),
        )
        mockMarkMachineOffline.mockImplementation(async () => {
          if (dbStatus !== "online") return null
          dbStatus = "offline"
          return {
            id: "cm_1",
            userId: "u_1",
            status: "offline",
            lastSeenAt: "2026-12-09T10:00:01.000Z",
          }
        })

        const readyPromise = durable.webSocketMessage(ws as any, readyFrame)
        await vi.waitFor(() => expect(resolveReconcile).toBeTypeOf("function"))

        // Close runs after D1 ready committed, flipping D1 offline and clearing local keys.
        liveSockets = []
        await durable.webSocketClose(ws as any, 1000, "closed", true)
        expect(dbStatus).toBe("offline")
        mockStubFetch.mockClear()

        resolveReconcile([])
        await readyPromise

        // Ready resumes to a closed socket: no HANDLE_KEY, no online broadcast, no duplicate offline broadcast.
        expect(store.has("community-machine-handle")).toBe(false)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(await storage.getAlarm()).toBeNull()
      })

      it("completes ready normally when a replacement socket reconnects before ready finishes", async () => {
        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-reconnect" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        const oldWs = createMachineSocket()
        const newWs = createMachineSocket()
        let liveSockets: unknown[] = [oldWs]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let resolveReady!: (value: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(
          () => new Promise((resolve) => { resolveReady = resolve }),
        )
        mockMarkMachineOffline.mockResolvedValueOnce(null)

        const readyPromise = durable.webSocketMessage(oldWs as any, readyFrame)
        await Promise.resolve()

        // Old socket closes and wipes local keys, then same-credential replacement reconnects.
        liveSockets = []
        await durable.webSocketClose(oldWs as any, 1001, "replaced", true)
        liveSockets = [newWs]
        store.set("community-machine-identity", { userId: "u_1", machineId: "cm_1", credentialHash: "epoch-reconnect" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        resolveReady({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.88",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-12-09T10:00:00.000Z",
          },
          priorLastSeenAt: null,
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.87",
          priorStatus: "offline",
        })
        await readyPromise

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        expect(store.has("community-machine-identity")).toBe(true)
        expect(store.has("community-machine-handle")).toBe(true)
        expect(await storage.getAlarm()).not.toBeNull()
      })

      it("clears a stranded HANDLE_KEY on close when IDENTITY_KEY is missing and no replacement socket is live", async () => {
        const { durable, store, storage, getWebSockets } = createDO()
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        getWebSockets.mockReturnValue([])

        const ws = createMachineSocket()
        await durable.webSocketClose(ws as any, 1000, "closed", true)

        expect(store.has("community-machine-handle")).toBe(false)
        expect(await storage.getAlarm()).toBeNull()
        expect(mockMarkMachineOffline).not.toHaveBeenCalled()
      })

      it("preserves a replacement socket's identity when an older close returns stale_epoch after reconnect", async () => {
        const { durable, store, getWebSockets } = createMachineDO({ credentialHash: "epoch-swap" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        const oldWs = createMachineSocket()
        const newWs = createMachineSocket()
        let liveSockets: unknown[] = [oldWs]
        getWebSockets.mockImplementation(() => liveSockets as any)

        let resolveClose!: (value: unknown) => void
        mockMarkMachineOffline.mockImplementationOnce(
          () => new Promise((resolve) => { resolveClose = resolve }),
        )

        const closePromise = durable.webSocketClose(oldWs as any, 1001, "drop", false)
        await Promise.resolve()

        // Replacement socket connects while old close is awaiting D1.
        liveSockets = [newWs]
        store.set("community-machine-identity", { userId: "u_1", machineId: "cm_1", credentialHash: "epoch-swap" })
        store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

        resolveClose(null)
        await closePromise

        expect(store.has("community-machine-identity")).toBe(true)
        expect(store.has("community-machine-handle")).toBe(true)
      })

      it("flips D1 offline on alarm when only IDENTITY_KEY remains without HANDLE_KEY", async () => {
        const { durable, store, storage, getWebSockets } = createMachineDO({ credentialHash: "epoch-id-only" })
        getWebSockets.mockReturnValue([])
        expect(store.has("community-machine-handle")).toBe(false)

        mockGetMachineByIdForUser.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "online",
          lastSeenAt: new Date(Date.now() - 200_000).toISOString(),
          availableRuntimes: [],
        })
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "2026-12-09T10:05:00.000Z",
        })

        await durable.alarm()

        expect(mockMarkMachineOffline).toHaveBeenCalledTimes(1)
        expect(store.has("community-machine-identity")).toBe(false)
        expect(store.has("community-machine-handle")).toBe(false)
        expect(await storage.getAlarm()).toBeNull()
        expect(mockStubFetch).toHaveBeenCalled()
      })

      it("skips disconnect preset cleanup and STATUS_UPDATE(null, null) when a fast replacement socket connects mid-transition", async () => {
        // Case 1: replacement socket attaches while transitionMachineSessionEpoch is in flight -> D1 clear never called.
        {
          const { durable, getWebSockets } = createMachineDO({ credentialHash: "epoch-f403-before" })
          const oldWs = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
          const newWs = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
          let liveSockets = [oldWs]
          getWebSockets.mockImplementation(() => liveSockets)

          let resolveOffline!: () => void
          mockMarkMachineOffline.mockImplementationOnce(() => new Promise((resolve) => {
            resolveOffline = () => resolve({
              id: "cm_1", userId: "u_1", status: "offline", lastSeenAt: "2026-12-11T13:00:00.000Z",
            })
          }))
          mockClearBotActivityPresetsOnDisconnect.mockClear()
          mockStubFetch.mockClear()

          const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
          await Promise.resolve()
          liveSockets = [newWs]
          resolveOffline()
          await closePromise

          expect(mockClearBotActivityPresetsOnDisconnect).not.toHaveBeenCalled()
        }

        // Case 2: replacement socket attaches while clearBotActivityPresetsOnDisconnect is in flight ->
        // no STATUS_UPDATE(null, null) broadcast, and telemetryCache is invalidated so immediate reconnect resync writes D1 + broadcasts.
        {
          const { durable, getWebSockets } = createMachineDO({ credentialHash: "epoch-f403-during" })
          const oldWs = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
          const newWs = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
          let liveSockets = [oldWs]
          getWebSockets.mockImplementation(() => liveSockets)
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
          mockListServerIdsForUser.mockResolvedValue(["srv_1"])
          mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })

          // Prime telemetryCache with running status on oldWs.
          await durable.webSocketMessage(
            oldWs as never,
            JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
          )
          expect(mockUpdateProfile).toHaveBeenCalledTimes(1)

          mockMarkMachineOffline.mockResolvedValueOnce({
            id: "cm_1", userId: "u_1", status: "offline", lastSeenAt: "2026-12-11T13:00:00.000Z",
          })
          let resolveClear!: () => void
          mockClearBotActivityPresetsOnDisconnect.mockImplementationOnce(() => new Promise((resolve) => {
            resolveClear = () => resolve([{ botUserId: "bot_1", statusEmoji: null, statusText: null }])
          }))
          mockUpdateProfile.mockClear()
          mockStubFetch.mockClear()

          const closePromise = durable.webSocketClose(oldWs as never, 1006, "dropped", false)
          for (let i = 0; i < 4; i++) await Promise.resolve()
          liveSockets = [newWs]
          resolveClear()
          await closePromise

          const extractStatusEvents = async () => (await Promise.all(
            mockStubFetch.mock.calls.map(async ([req]) => {
              const r = req as Request
              if (!r.url.endsWith("/room/server-broadcast") && !r.url.endsWith("/community-broadcast")) return null
              const parsed = JSON.parse(await r.clone().text()) as { type?: string; event?: { type?: string } }
              return parsed.event ?? parsed
            }),
          )).filter((ev) => ev?.type === "community:status.update")

          expect(await extractStatusEvents()).toEqual([])

          // Reconnected socket immediately resyncs running -> must miss invalidated cache, write D1, and broadcast STATUS_UPDATE.
          mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
          mockStubFetch.mockClear()
          await durable.webSocketMessage(
            newWs as never,
            JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
          )
          expect(mockUpdateProfile).toHaveBeenCalledWith(
            expect.anything(),
            "bot_1",
            { statusEmoji: "⚡", statusText: "Working on it" },
          )
          expect(await extractStatusEvents()).toContainEqual(expect.objectContaining({
            type: "community:status.update",
            userId: "bot_1",
            statusEmoji: "⚡",
            statusText: "Working on it",
            isBot: true,
          }))
        }
      })

      it("clears owned bot clones to [] on owner DO when machine transitions offline", async () => {
        const { durable } = createMachineDO()
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "2026-12-13T10:00:00.000Z",
        })
        mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }])

        const ws = createMachineSocket()
        await durable.webSocketClose(ws as any, 1000, "daemon quit", true)

        const cloneClears = (await Promise.all(
          mockStubFetch.mock.calls.map(async ([req]) => {
            const r = req as Request
            if (!r.url.endsWith("/community-broadcast")) return null
            const body = JSON.parse(await r.clone().text()) as { type?: string; botId?: string; clones?: unknown[] }
            if (body.type !== "community:bot.clones_update") return null
            return { target: r.headers.get(INTERNAL_USER_TARGET_HEADER), botId: body.botId, clones: body.clones }
          }),
        )).filter(Boolean)

        expect(cloneClears).toEqual(expect.arrayContaining([
          { target: "u_1", botId: "bot_1", clones: [] },
          { target: "u_1", botId: "bot_2", clones: [] },
        ]))
      })
    })
})

import {
  CONTROL_HEARTBEAT_CAPABILITY,
  EmailApproveSendCommandSchema,
  EmailConnectCommandSchema,
  ImConfigSyncCommandSchema,
  ImQrStartCommandSchema,
  LocalClonesTeardownRemoteCommandSchema,
  MachineAccountsManageCommandSchema,
  MachineTunnelReqFrameSchema,
  PiiCommandSchema,
} from "@alook/shared"
import {
  OWNER_BOT_CERT_CAPABILITY,
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
} from "@alook/shared/owner-auth"
import { z } from "zod"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  mockAssertMachineCapacity,
  CFResponse,
  cleanupHarness,
  createDO,
  mockClearBotActivityPresetsOnDisconnect,
  mockFindCredentialByHash,
  mockGetBotBinding,
  mockGetFriendUserIds,
  mockGetMachineByIdForUser,
  mockGetProfile,
  mockHashCredential,
  mockListBotsForMachine,
  mockListServerIdsForUser,
  mockStubFetch,
  mockUpsertMachineByMachineId,
  readStubFetchCalls,
  resetHarness,
  createConnectedMachineDO,
  createMachineDO,
  createMachineSocket,
  createUserSocket,
} from "./test-harness"

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("forwards preview input only to PII-capable machines without persisting it", async () => {
    const { durable, getWebSockets, storage, store } = createDO()
    const supported = createMockWebSocket()
    const legacy = createMockWebSocket()
    supported.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", pii: true })
    legacy.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner" })
    getWebSockets.mockReturnValue([supported, legacy])
    const command = { type: "pii:manage", botId: "bot", requestId: "preview", operation: { action: "preview", text: "private-input-fixture", expectedRevision: 1 } }
    const response = await durable.fetch(new Request("http://internal/pii", { method: "POST", body: JSON.stringify(command) }))
    expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
    expect(JSON.parse(supported.send.mock.calls[0]![0] as string)).toEqual(command)
    expect(legacy.send).not.toHaveBeenCalled()
    expect(storage.put).not.toHaveBeenCalled()
    expect(JSON.stringify([...store])).not.toContain(command.operation.text)
  })

  it("forwards accounts:manage to at most one authenticated accounts-capable socket without persisting OAuth codes", async () => {
    const { durable, getWebSockets, storage, store } = createDO()
    const legacy = createMockWebSocket()
    const unauthed = createMockWebSocket()
    const supported1 = createMockWebSocket()
    const supported2 = createMockWebSocket()
    legacy.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner" })
    unauthed.serializeAttachment({ type: "community-machine", authenticated: false, machineId: "machine", userId: "owner", accounts: true })
    supported1.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", accounts: true })
    supported2.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", accounts: true })
    getWebSockets.mockReturnValue([legacy, unauthed, supported1, supported2])

    const command = {
      type: "accounts:manage",
      requestId: "req_code",
      operation: { type: "login_submit_code", poolId: "claude", flowId: "flow_1", code: "SECRET_OAUTH_CODE" },
    }
    const response = await durable.fetch(new Request("http://internal/accounts", { method: "POST", body: JSON.stringify(command) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
    expect(JSON.parse(supported1.send.mock.calls[0]![0] as string)).toEqual(command)
    expect(supported2.send).not.toHaveBeenCalled()
    expect(legacy.send).not.toHaveBeenCalled()
    expect(unauthed.send).not.toHaveBeenCalled()
    expect(storage.put).not.toHaveBeenCalled()
    expect(JSON.stringify([...store])).not.toContain("SECRET_OAUTH_CODE")

    const bad = await durable.fetch(new Request("http://internal/accounts", {
      method: "POST",
      body: JSON.stringify({ ...command, extra: true }),
    }))
    expect(bad.status).toBe(400)

    // Reactive-only pools (devin/opencode) require accountsReactive capability; accounts-v1-only sockets return unsupported
    const devinCmd = {
      type: "accounts:manage",
      requestId: "req_devin",
      operation: { type: "login_start", poolId: "devin" },
    }
    const oldRes = await durable.fetch(new Request("http://internal/accounts", { method: "POST", body: JSON.stringify(devinCmd) }))
    expect(await oldRes.json()).toEqual({ sent: 0, unsupported: 3 })

    supported2.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", accounts: true, accountsReactive: true })
    const newRes = await durable.fetch(new Request("http://internal/accounts", { method: "POST", body: JSON.stringify(devinCmd) }))
    expect(await newRes.json()).toEqual({ sent: 1, unsupported: 2 })
    expect(JSON.parse(supported2.send.mock.calls[0]![0] as string)).toEqual(devinCmd)
  })

  it("forwards the fixed Refresh command only to authenticated Refresh-capable daemon sockets", async () => {
    const { durable, getWebSockets } = createDO()
    const supported = createMockWebSocket(), legacy = createMockWebSocket(), unauthed = createMockWebSocket()
    supported.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", machineRefresh: true })
    legacy.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner" })
    unauthed.serializeAttachment({ type: "community-machine", authenticated: false, machineId: "machine", userId: "owner", machineRefresh: true })
    getWebSockets.mockReturnValue([supported, legacy, unauthed])
    const command = { type: "machine:refresh" }
    const response = await durable.fetch(new Request("http://internal/refresh", { method: "POST", body: JSON.stringify(command) }))
    expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
    expect(supported.send).toHaveBeenCalledWith(JSON.stringify(command))
    expect(legacy.send).not.toHaveBeenCalled()
    expect(unauthed.send).not.toHaveBeenCalled()
    expect((await durable.fetch(new Request("http://internal/refresh", { method: "POST", body: JSON.stringify({ ...command, env: {} }) }))).status).toBe(400)
  })

  describe("machine Stop dispatch", () => {
    it("sends only to authenticated stop-capable machines without force-closing or clearing state", async () => {
      const { durable, store, getWebSockets } = createDO()
      const identity = { userId: "u_1", machineId: "cm_1", credentialHash: "epoch" }
      store.set("community-machine-identity", identity)
      const supported = createMockWebSocket()
      const legacy = createMockWebSocket()
      const unauthed = createMockWebSocket()
      const user = createMockWebSocket()
      supported.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "cm_1", userId: "u_1", machineStop: true })
      legacy.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "cm_1", userId: "u_1" })
      unauthed.serializeAttachment({ type: "community-machine", authenticated: false, machineId: "cm_1", userId: "u_1", machineStop: true })
      user.serializeAttachment({ type: "user", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, userId: "u_1" })
      getWebSockets.mockReturnValue([supported, legacy, unauthed, user])
      const response = await durable.fetch(new Request("http://internal/stop", { method: "POST" }))
      expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
      expect(supported.send).toHaveBeenCalledWith(JSON.stringify({ type: "machine:stop" }))
      expect(supported.close).not.toHaveBeenCalled()
      for (const socket of [legacy, unauthed, user]) expect(socket.send).not.toHaveBeenCalled()
      expect(store.get("community-machine-identity")).toEqual(identity)
    })

    it("does not count a thrown send as dispatch success", async () => {
      const { durable, getWebSockets } = createDO()
      const socket = createMockWebSocket()
      socket.serializeAttachment({ type: "community-machine", authenticated: true, machineStop: true })
      socket.send.mockImplementation(() => { throw new Error("socket closed") })
      getWebSockets.mockReturnValue([socket])
      const response = await durable.fetch(new Request("http://internal/stop", { method: "POST" }))
      expect(await response.json()).toEqual({ sent: 0, unsupported: 0 })
    })
  })

  describe("community-machine — session.error overlay + optimistic clear", () => {
    beforeEach(() => {
          mockFindCredentialByHash.mockReset()
          mockGetMachineByIdForUser.mockReset()
          mockStubFetch.mockClear()
        })

    it("forceClose closes attachments and clears identity+overlay", async () => {
          const { durable, ctx, store, getWebSockets } = createMachineDO()
          store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          store.set("community-machine-runtime-error", {
            requested: "unknown-runtime",
            available: [],
            at: "2026-07-06T00:00:00.000Z",
          })
          store.set("reset-pending:l_orphan", {
            kind: "session_reset",
            trigger: "single",
            createdAt: Date.now(),
          })
          mockGetMachineByIdForUser.mockResolvedValue({
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [],
          })

          const ws = createMachineSocket()
          getWebSockets.mockReturnValue([ws])

          const req = new Request("http://internal/force-close", { method: "POST" })
          const res = await durable.fetch(req)
          expect(res.status).toBe(200)
          expect(ws.send).toHaveBeenCalled()
          expect(ws.close).toHaveBeenCalledWith(1008, "Revoked")

          // Cached identity + handle + overlay + pending restarts all cleared.
          expect(store.get("community-machine-identity")).toBeUndefined()
          expect(store.get("community-machine-handle")).toBeUndefined()
          expect(store.get("community-machine-runtime-error")).toBeUndefined()
          expect(store.get("reset-pending:l_orphan")).toBeUndefined()
        })
  })

  describe("C2b characterization — machine control", () => {
      const auth = {
        credentialId: "cred_1",
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "f".repeat(64),
        doName: "do_1",
      }

      beforeEach(() => {
        mockHashCredential.mockReset().mockImplementation(async (bearer: string) => `hash:${bearer}`)
        mockFindCredentialByHash.mockReset()
      })


      it("rejects offline admission at capacity before accepting a socket", async () => {
        const { queries } = await import("@alook/shared/db")
        mockFindCredentialByHash.mockResolvedValue(auth)
        mockGetMachineByIdForUser.mockResolvedValue({ id: "cm_1", status: "offline" })
        mockAssertMachineCapacity.mockRejectedValue(new queries.productPlan.MachineLimitReachedError({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 2, onlineCount: 1 }))
        const { durable, ctx } = createDO()
        const request = () => new Request("http://internal/", { headers: { Upgrade: "websocket", Authorization: "Bearer cmk_secret" } })
        expect((await durable.fetch(request())).status).toBe(409)
        expect(ctx.acceptWebSocket).not.toHaveBeenCalled()
        expect(mockAssertMachineCapacity).toHaveBeenCalledWith({}, "u_1", "online")
        mockAssertMachineCapacity.mockRejectedValue(new Error("entitlement unavailable"))
        expect((await durable.fetch(request())).status).toBe(503)
        mockGetMachineByIdForUser.mockResolvedValue(null)
        expect((await durable.fetch(request())).status).toBe(401)
      })
      it("checks offline allowance once and skips quota queries for an existing online connection", async () => {
        mockFindCredentialByHash.mockResolvedValue(auth)
        mockGetMachineByIdForUser.mockResolvedValue({ id: "cm_1", status: "offline" })
        const { durable } = createDO()
        const request = () => new Request("http://internal/", { headers: { Upgrade: "websocket", Authorization: "Bearer cmk_secret" } })
        expect((await durable.fetch(request())).status).toBe(101)
        expect(mockAssertMachineCapacity).toHaveBeenCalledOnce()
        mockGetMachineByIdForUser.mockResolvedValue({ id: "cm_1", status: "online" })
        expect((await durable.fetch(request())).status).toBe(101)
        expect(mockAssertMachineCapacity).toHaveBeenCalledOnce()
      })

      it("accepts cmk credentials in exact lookup, socket, attachment, storage, and alarm order", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1_000_000)
        mockFindCredentialByHash.mockResolvedValue(auth)
        const { durable, ctx, storage } = createDO()

        const response = await durable.fetch(new Request("http://internal/", {
          headers: {
            Upgrade: "websocket",
            Authorization: "Bearer cmk_secret",
          },
        })) as unknown as CFResponse

        expect(response.status).toBe(101)
        expect(mockHashCredential).toHaveBeenCalledWith("cmk_secret")
        expect(mockFindCredentialByHash).toHaveBeenCalledWith({}, "hash:cmk_secret")
        expect(ctx.acceptWebSocket).toHaveBeenCalledTimes(1)
        expect(ctx.setWebSocketAutoResponse).toHaveBeenCalledWith(
          expect.objectContaining({
            request: '{"type":"ping"}',
            response: '{"type":"pong"}',
          }),
        )
        const server = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0]![0]
        expect(server.serializeAttachment).toHaveBeenCalledWith({
          type: "community-machine",
          machineId: "cm_1",
          userId: "u_1",
          authenticated: true,
          connectedAt: 1_000_000,
        })
        expect(storage.put.mock.calls).toEqual([
          ["community-machine-identity", {
            userId: "u_1",
            machineId: "cm_1",
            credentialHash: "f".repeat(64),
          }],
          ["community-machine-handle", { userId: "u_1", machineId: "cm_1" }],
        ])
        expect(storage.setAlarm).toHaveBeenCalledTimes(1)
        const scheduledAt = storage.setAlarm.mock.calls[0]![0] as number
        expect(scheduledAt).toBeGreaterThanOrEqual(1_055_000)
        expect(scheduledAt).toBeLessThanOrEqual(1_065_000)
        const order = [
          mockHashCredential.mock.invocationCallOrder[0],
          mockFindCredentialByHash.mock.invocationCallOrder[0],
          (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
          server.serializeAttachment.mock.invocationCallOrder[0],
          storage.put.mock.invocationCallOrder[0],
          storage.put.mock.invocationCallOrder[1],
          storage.getAlarm.mock.invocationCallOrder[0],
          storage.setAlarm.mock.invocationCallOrder[0],
        ]
        expect(order).toEqual([...order].sort((a, b) => a - b))
      })

      it("returns 503 before accepting or persisting when cmk auth lookup throws", async () => {
        mockFindCredentialByHash.mockRejectedValue(new Error("d1 unavailable"))
        const { durable, ctx, storage } = createDO()

        const response = await durable.fetch(new Request("http://internal/", {
          headers: { Upgrade: "websocket", Authorization: "Bearer cmk_secret" },
        }))

        expect(response.status).toBe(503)
        expect(ctx.acceptWebSocket).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
        expect(storage.setAlarm).not.toHaveBeenCalled()
      })

      it("returns 401 before accepting or persisting a revoked cmk credential", async () => {
        mockFindCredentialByHash.mockResolvedValue(null)
        const { durable, ctx, storage } = createDO()

        const response = await durable.fetch(new Request("http://internal/", {
          headers: { Upgrade: "websocket", Authorization: "Bearer cmk_revoked" },
        }))

        expect(response.status).toBe(401)
        expect(ctx.acceptWebSocket).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
        expect(storage.setAlarm).not.toHaveBeenCalled()
      })

      it("retains an existing heartbeat alarm that fires earlier than the requested target", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1_000_000)
        mockFindCredentialByHash.mockResolvedValue(auth)
        const { durable, storage } = createDO()
        await storage.setAlarm(1_030_000)
        storage.setAlarm.mockClear()

        const response = await durable.fetch(new Request("http://internal/", {
          headers: { Upgrade: "websocket", Authorization: "Bearer cmk_secret" },
        }))

        expect(response.status).toBe(101)
        expect(storage.getAlarm).toHaveBeenCalledTimes(1)
        expect(storage.setAlarm).not.toHaveBeenCalled()
        expect(await storage.getAlarm()).toBe(1_030_000)
      })

      it("sets a null or later alarm to the exact heartbeat target", async () => {
        vi.spyOn(Date, "now").mockReturnValue(2_000_000)
        mockFindCredentialByHash.mockResolvedValue(auth)
        const first = createDO()

        await first.durable.fetch(new Request("http://internal/", {
          headers: { Upgrade: "websocket", Authorization: "Bearer cmk_first" },
        }))
        expect(first.storage.setAlarm).toHaveBeenCalledTimes(1)
        const firstAlarm = first.storage.setAlarm.mock.calls[0]![0] as number
        expect(firstAlarm).toBeGreaterThanOrEqual(2_055_000)
        expect(firstAlarm).toBeLessThanOrEqual(2_065_000)

        const second = createDO()
        await second.storage.setAlarm(2_120_000)
        second.storage.setAlarm.mockClear()
        await second.durable.fetch(new Request("http://internal/", {
          headers: { Upgrade: "websocket", Authorization: "Bearer cmk_second" },
        }))
        expect(second.storage.setAlarm).toHaveBeenCalledTimes(1)
        const secondAlarm = second.storage.setAlarm.mock.calls[0]![0] as number
        expect(secondAlarm).toBeGreaterThanOrEqual(2_055_000)
        expect(secondAlarm).toBeLessThanOrEqual(2_065_000)
      })

      it("rejects malformed model and provider switch JSON before forwarding or storage", async () => {
        const { durable, getWebSockets, storage } = createDO()

        const model = await durable.fetch(new Request("http://internal/push-model-switch", {
          method: "POST",
          body: "{",
        }))
        const provider = await durable.fetch(new Request("http://internal/push-provider-switch", {
          method: "POST",
          body: "{",
        }))

        expect([model.status, provider.status]).toEqual([400, 400])
        expect(getWebSockets).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
      })

      it("rejects model and provider switches with missing required fields before forwarding or storage", async () => {
        const { durable, getWebSockets, storage } = createDO()
        const request = (path: string) => new Request(`http://internal${path}`, {
          method: "POST",
          body: JSON.stringify({ agentId: "a_1", launchId: "l_1" }),
        })

        const model = await durable.fetch(request("/push-model-switch"))
        const provider = await durable.fetch(request("/push-provider-switch"))

        expect([model.status, provider.status]).toEqual([400, 400])
        expect(getWebSockets).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
      })

      it("rejects invalid model and provider from/to values before forwarding or storage", async () => {
        const { durable, getWebSockets, storage } = createDO()
        const model = await durable.fetch(new Request("http://internal/push-model-switch", {
          method: "POST",
          body: JSON.stringify({ agentId: "a_1", config: {}, launchId: "l_1", from: 1, to: null }),
        }))
        const provider = await durable.fetch(new Request("http://internal/push-provider-switch", {
          method: "POST",
          body: JSON.stringify({ agentId: "a_1", config: {}, launchId: "l_2", from: "", to: "next" }),
        }))

        expect([model.status, provider.status]).toEqual([400, 400])
        expect(getWebSockets).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
      })

      it("stamps and forwards a revisioned runtime config update without restart attribution", async () => {
        const { durable, getWebSockets, storage } = createDO()
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        const config = {
          version: 1,
          runtime: "codex",
          model: { kind: "default" },
          mode: { kind: "default" },
          reasoningEffort: "xhigh",
          runtimeConfigRevision: 9,
        }

        const response = await durable.fetch(new Request("http://internal/push-runtime-config-update", {
          method: "POST",
          body: JSON.stringify({ agentId: "a_1", config }),
        }))

        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toEqual({ sent: 1 })
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
          type: "agent:runtime_config_update",
          agentId: "a_1",
          config,
        }))
        expect(storage.put).not.toHaveBeenCalled()
      })

      it("rejects malformed runtime config update bodies before touching sockets", async () => {
        const { durable, getWebSockets } = createDO()
        const response = await durable.fetch(new Request("http://internal/push-runtime-config-update", {
          method: "POST",
          body: JSON.stringify({ agentId: "a_1", config: {}, extra: true }),
        }))

        expect(response.status).toBe(400)
        expect(getWebSockets).not.toHaveBeenCalled()
      })

      it("rejects malformed runtime config update JSON before touching sockets", async () => {
        const { durable, getWebSockets } = createDO()
        const response = await durable.fetch(new Request("http://internal/push-runtime-config-update", {
          method: "POST",
          body: "{",
        }))

        expect(response.status).toBe(400)
        await expect(response.json()).resolves.toEqual({ sent: 0 })
        expect(getWebSockets).not.toHaveBeenCalled()
      })

      it("returns the forward-wake send count when optimistic overlay clearing rejects", async () => {
        const { durable, getWebSockets, storage } = createDO()
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        storage.get.mockRejectedValueOnce(new Error("storage unavailable"))
        const body = JSON.stringify({ type: "agent:wake", agentId: "a_1" })

        const response = await durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          body,
        }))

        await expect(response.json()).resolves.toEqual({ attempted: 1, sent: 1 })
        expect(ws.send).toHaveBeenCalledWith(body)
      })

      it("forwards each agent:wake command in /forward-agent-wake-batch on live daemon sockets and clears error overlay once", async () => {
        const { durable, getWebSockets, storage } = createDO()
        const daemonWs = createMachineSocket()
        const unauthWs = createMachineSocket({ authenticated: false })
        const userWs = createUserSocket({ userId: "u_1" })
        getWebSockets.mockReturnValue([daemonWs, unauthWs, userWs])
        const commands = [
          { type: "agent:wake", agentId: "bot_1", launchId: "wake_1" },
          { type: "agent:wake", agentId: "bot_2", launchId: "wake_2" },
        ]

        const response = await durable.fetch(new Request("http://internal/forward-agent-wake-batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commands }),
        }))

        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toEqual({ attempted: 1, sent: 1 })
        expect(daemonWs.send).toHaveBeenCalledTimes(2)
        expect(JSON.parse(daemonWs.send.mock.calls[0]![0] as string)).toEqual(commands[0])
        expect(JSON.parse(daemonWs.send.mock.calls[1]![0] as string)).toEqual(commands[1])
        expect(unauthWs.send).not.toHaveBeenCalled()
        expect(userWs.send).not.toHaveBeenCalled()
        expect(storage.get).toHaveBeenCalledTimes(1)
      })

      it("rejects malformed /forward-agent-wake-batch payloads with 400 and does not count mid-batch socket failures", async () => {
        const { durable, getWebSockets } = createDO()
        const badRes = await durable.fetch(new Request("http://internal/forward-agent-wake-batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commands: [{ type: "agent:reset" }] }),
        }))
        expect(badRes.status).toBe(400)

        const brokenWs = createMachineSocket()
        brokenWs.send.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
          throw new Error("socket closed")
        })
        getWebSockets.mockReturnValue([brokenWs])

        const res = await durable.fetch(new Request("http://internal/forward-agent-wake-batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            commands: [
              { type: "agent:wake", agentId: "bot_1" },
              { type: "agent:wake", agentId: "bot_2" },
            ],
          }),
        }))
        expect(res.status).toBe(200)
        await expect(res.json()).resolves.toEqual({ attempted: 0, sent: 0 })
      })

      it("forwards agent:event frames in /push-batch and rejects invalid, unknown-key, >64 command, or >512 KiB payloads with 400", async () => {
        const { durable, getWebSockets } = createDO()
        const daemonWs = createMachineSocket()
        getWebSockets.mockReturnValue([daemonWs])

        const validCmd = { type: "agent:event", agentId: "bot_1", launchId: "ev_1", prompt: "hi 1" }
        const invalidPayloads = [
          { commands: [] },
          { commands: [{ type: "bot:removed", botId: "bot_1" }] },
          { commands: [validCmd], extra: true },
          { commands: Array.from({ length: 65 }, (_, i) => ({ ...validCmd, launchId: `ev_${i}` })) },
          { commands: [{ ...validCmd, prompt: "x".repeat(520 * 1024) }] },
        ]
        for (const payload of invalidPayloads) {
          const badRes = await durable.fetch(new Request("http://internal/push-batch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }))
          expect(badRes.status).toBe(400)
        }
        expect(daemonWs.send).not.toHaveBeenCalled()

        const commands = [
          validCmd,
          { type: "agent:event", agentId: "bot_2", launchId: "ev_2", prompt: "hi 2" },
        ]
        const okRes = await durable.fetch(new Request("http://internal/push-batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commands }),
        }))
        expect(okRes.status).toBe(200)
        await expect(okRes.json()).resolves.toEqual({ sent: 1 })
        expect(daemonWs.send).toHaveBeenCalledTimes(2)
        expect(JSON.parse(daemonWs.send.mock.calls[0]![0] as string)).toEqual(commands[0])
        expect(JSON.parse(daemonWs.send.mock.calls[1]![0] as string)).toEqual(commands[1])
      })

      it("strictly parses and forwards only the exact diagnostics HostCommand", async () => {
        const { durable, getWebSockets } = createDO()
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        const payload = {
          type: "diagnostics:collect",
          reportId: "dbr_0123456789abcdef",
          agentId: "bot_1",
          fromMs: 1_700_000_000_000,
          deadlineAt: 1_700_087_000_000,
        }

        const response = await durable.fetch(new Request("http://internal/forward-diagnostics-collect", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }))

        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toEqual({ attempted: 1, sent: 1 })
        expect(ws.send).toHaveBeenCalledOnce()
        expect(JSON.parse(ws.send.mock.calls[0]![0] as string)).toEqual(payload)
      })

      it("registers a strict machine-keyed diagnostic deadline without forwarding a command", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
        const { durable, getWebSockets, store, storage } = createDO()
        getWebSockets.mockReturnValue([])

        const response = await durable.fetch(new Request(
          "http://internal/register-diagnostic-deadline?machineId=cm_1",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deadlineAt: 1_700_087_000_000 }),
          },
        ))

        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toEqual({ registered: true })
        expect(store.get("community-machine-diagnostic-alarm-hint")).toEqual({
          machineId: "cm_1",
          deadlineAt: 1_700_087_000_000,
        })
        expect(storage.setAlarm).toHaveBeenCalledWith(1_700_087_000_000)
      })

      it.each([
        ["malformed JSON", "{"],
        ["missing field", JSON.stringify({ type: "diagnostics:collect", agentId: "bot_1" })],
        ["unknown field", JSON.stringify({
          type: "diagnostics:collect",
          reportId: "dbr_0123456789abcdef",
          agentId: "bot_1",
          fromMs: 1_700_000_000_000,
          deadlineAt: 1_700_087_000_000,
          machineId: "cm_injected",
        })],
      ])("rejects diagnostics %s before reading sockets", async (_label, body) => {
        const { durable, getWebSockets } = createDO()

        const response = await durable.fetch(new Request("http://internal/forward-diagnostics-collect", {
          method: "POST",
          body,
        }))

        expect(response.status).toBe(400)
        expect(getWebSockets).not.toHaveBeenCalled()
      })

      it("best-effort force-close still closes sockets when send fails and counts successful closes", async () => {
        const { durable, getWebSockets } = createDO()
        const sendFails = createMockWebSocket()
        const closeFails = createMockWebSocket()
        const completes = createMockWebSocket()
        for (const ws of [sendFails, closeFails, completes]) {
          ws.serializeAttachment({
            type: "community-machine",
            machineId: "cm_1",
            userId: "u_1",
            authenticated: true,
          })
        }
        sendFails.send.mockImplementation(() => { throw new Error("send failed") })
        closeFails.close.mockImplementation(() => { throw new Error("close failed") })
        getWebSockets.mockReturnValue([sendFails, closeFails, completes])

        const response = await durable.fetch(new Request("http://internal/force-close", { method: "POST" }))

        await expect(response.json()).resolves.toEqual({ closed: 2 })
        expect(sendFails.close).toHaveBeenCalledWith(1008, "Revoked")
        expect(closeFails.close).toHaveBeenCalledWith(1008, "Revoked")
        expect(completes.close).toHaveBeenCalledWith(1008, "Revoked")
      })
    })
})


describe("on-demand model discovery dispatch", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())
  it("sends only to authenticated capable daemon sockets", async () => {
    const { durable, getWebSockets } = createDO()
    const sockets = [true, false, true].map((modelDiscovery, index) => {
      const socket = createMockWebSocket()
      socket.serializeAttachment({ type: "community-machine", authenticated: index !== 2, machineId: "machine", userId: "owner", modelDiscovery })
      return socket
    })
    getWebSockets.mockReturnValue(sockets)
    const response = await durable.fetch(new Request("http://internal/discover-models", { method: "POST", body: JSON.stringify({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request" }) }))
    expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
    expect(JSON.parse(String(sockets[0]!.send.mock.calls[0]![0]))).toEqual({
      type: "runtime:discover_models",
      runtimeId: "codex",
      requestId: "request",
    })
    expect(sockets[1].send).not.toHaveBeenCalled()
    expect(sockets[2].send).not.toHaveBeenCalled()
  })
  it("returns a fingerprint-matched cached wait result without dispatching to a daemon", async () => {
    const { durable, store, getWebSockets, storage } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", modelDiscovery: true })
    getWebSockets.mockReturnValue([socket])
    const observedAt = Date.now()
    const catalogFingerprint = "a".repeat(64)
    store.set("model-discovery-cache:codex", { observedAt, catalogFingerprint })
    const response = await durable.fetch(new Request("http://internal/discover-models?wait=1&cache=1", { method: "POST", headers: { "x-model-catalog-fingerprint": catalogFingerprint }, body: JSON.stringify({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request" }) }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ sent: 0, unsupported: 0, cached: true, observedAt: new Date(observedAt).toISOString(), catalogFingerprint })
    expect(socket.send).not.toHaveBeenCalled()
    expect(storage.put).not.toHaveBeenCalled()
  })
  it("returns an unavailable wait response on pending overload without sending or leaking storage details", async () => {
    const { durable, getWebSockets, storage } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner", modelDiscovery: true })
    getWebSockets.mockReturnValue([socket])
    const entries = new Map(Array.from({ length: 16 }, (_, i) => [`model-discovery-wait:${i}`, { runtimeId: "codex", expiresAt: Date.now() + 45_000 }]))
    Object.assign(storage, { transaction: async (run: (txn: { list: () => Promise<typeof entries> }) => Promise<unknown>) => run({ list: async () => entries }) })
    const response = await durable.fetch(new Request("http://internal/discover-models?wait=1", { method: "POST", body: JSON.stringify({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request" }) }))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: "model discovery unavailable" })
    expect(socket.send).not.toHaveBeenCalled()
    expect(storage.put).not.toHaveBeenCalled()
  })
  it("rejects extra command fields without socket delivery", async () => {
    const { durable, getWebSockets } = createDO()
    const socket = createMockWebSocket()
    getWebSockets.mockReturnValue([socket])
    const response = await durable.fetch(new Request("http://internal/discover-models", { method: "POST", body: JSON.stringify({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request", agentId: "bot" }) }))
    expect(response.status).toBe(400)
    expect(socket.send).not.toHaveBeenCalled()
  })

  it("includes reason=machine_deleted and deletedBotIds in AUTH_REJECTED when force-close specifies deletion", async () => {
    const { durable, getWebSockets } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "machine", userId: "owner" })
    getWebSockets.mockReturnValue([socket])

    const response = await durable.fetch(new Request("http://internal/force-close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "machine_deleted", deletedBotIds: ["bot_a", "bot_b"] }),
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ closed: 1 })
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "error",
      code: "AUTH_REJECTED",
      reason: "machine_deleted",
      deletedBotIds: ["bot_a", "bot_b"],
    }))
  })

  it("invalidates telemetryCache on /push bot:added so disable -> re-enable within 30s keeps bot online", async () => {
    const { durable, store, getWebSockets } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "cm_1",
      userId: "u_1",
    })
    getWebSockets.mockReturnValue([socket])
    store.set("community-machine-identity", {
      userId: "u_1",
      machineId: "cm_1",
      credentialHash: "hash-live",
    })
    store.set("community-machine-handle", { userId: "u_1", machineId: "cm_1" })

    // 1. Mixed-version N↔N+1 safety: if JSON app ping reaches webSocketMessage (e.g. older ws-do before auto-response),
    //    it is parsed as JSON and ignored without closing the machine socket.
    await durable.webSocketMessage(socket as never, '{"type":"ping"}')
    expect(socket.close).not.toHaveBeenCalled()

    // 2. Bot is disabled: agent_activity(idle) caches isActive: false for 30s.
    mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "codex-cli", isActive: false } as never)
    mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
    await durable.webSocketMessage(
      socket as never,
      JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "idle" }),
    )
    expect(mockGetBotBinding).toHaveBeenCalledTimes(1)

    // 2. Within 30s, bot is re-enabled via /push bot:added -> must invalidate telemetryCache!
    const pushResp = await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "bot:added",
        botId: "bot_1",
        name: "Helper",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      }),
    }))
    expect(pushResp.status).toBe(200)

    // 3. Daemon sends agent_activity(running) -> must re-read D1 (isActive: true) and emit upsert_bot(online: true).
    mockStubFetch.mockClear()
    mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "codex-cli", isActive: true } as never)
    mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
    await durable.webSocketMessage(
      socket as never,
      JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
    )
    expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
    const runtimeCalls = await readStubFetchCalls<{
      op?: string
      botId?: string
      online?: boolean
      state?: string
    }>("/owned-bot-runtime")
    expect(runtimeCalls).toContainEqual(expect.objectContaining({
      targetUserId: "u_1",
      body: expect.objectContaining({
        op: "upsert_bot",
        botId: "bot_1",
        online: true,
        state: "working",
      }),
    }))
  })

  it("evicts stale same-credential machine sockets on reconnect without AUTH_REJECTED or false offline", async () => {
    const { durable, acceptWebSocket, getWebSockets, store } = createDO()
    const accepted: ReturnType<typeof createMockWebSocket>[] = []
    acceptWebSocket.mockImplementation((ws: unknown) => {
      accepted.push(ws as ReturnType<typeof createMockWebSocket>)
    })
    getWebSockets.mockImplementation(() => accepted)
    mockHashCredential.mockResolvedValue("hash-same")
    mockFindCredentialByHash.mockResolvedValue({
      credentialId: "cred_1",
      userId: "u_1",
      machineId: "cm_1",
      credentialHash: "hash-same",
      doName: "cm_1",
    })
    mockGetMachineByIdForUser.mockResolvedValue({
      id: "cm_1",
      userId: "u_1",
      status: "online",
      displayName: "Mac",
    } as never)

    const req1 = new Request("http://internal/ws", {
      headers: { Upgrade: "websocket", Authorization: "Bearer cmk_live_token" },
    })
    expect((await durable.fetch(req1)).status).toBe(101)
    expect(accepted).toHaveLength(1)
    const ws1 = accepted[0]!
    ws1.serializeAttachment({
      ...(ws1.deserializeAttachment() as Record<string, unknown>),
      accounts: true,
      machineRefresh: true,
      lastHeartbeatAckAt: 1_000,
    })
    // Record ws1 as latestReadySocket and add an unrelated user socket that must remain untouched.
    await durable.webSocketMessage(
      ws1 as never,
      JSON.stringify({
        type: "ready",
        capabilities: [CONTROL_HEARTBEAT_CAPABILITY],
        runtimeReport: [],
        runningAgents: [],
      }),
    )
    ws1.send.mockClear()
    ws1.close.mockClear()
    const unrelatedUserWs = createMockWebSocket()
    unrelatedUserWs.serializeAttachment({ type: "user", authenticated: true, userId: "u_1" })
    accepted.push(unrelatedUserWs)

    const req2 = new Request("http://internal/ws", {
      headers: { Upgrade: "websocket", Authorization: "Bearer cmk_live_token" },
    })
    expect((await durable.fetch(req2)).status).toBe(101)
    expect(accepted).toHaveLength(3)
    const ws2 = accepted[2]!
    ws2.serializeAttachment({
      ...(ws2.deserializeAttachment() as Record<string, unknown>),
      accounts: true,
      machineRefresh: true,
      lastHeartbeatAckAt: 2_000,
    })

    // Old socket is evicted with 1000 (not 1008/AUTH_REJECTED) and marked unauthenticated immediately;
    // unrelated sockets are untouched.
    expect(ws1.close).toHaveBeenCalledWith(1000, "Superseded")
    expect(ws1.send).not.toHaveBeenCalled()
    expect((ws1.deserializeAttachment() as { authenticated: boolean }).authenticated).toBe(false)
    expect(unrelatedUserWs.close).not.toHaveBeenCalled()

    // Subsequent webSocketClose on evicted ws1 does NOT mark machine offline or clear identity.
    await durable.webSocketClose(ws1 as never, 1000, "Superseded", true)
    expect(store.get("community-machine-identity")).toEqual({
      userId: "u_1",
      machineId: "cm_1",
      credentialHash: "hash-same",
    })

    // Both singleSocket (/accounts) and multi-socket (/refresh) commands go ONLY to ws2.
    const accRes = await durable.fetch(new Request("http://internal/accounts", {
      method: "POST",
      body: JSON.stringify({
        type: "accounts:manage",
        requestId: "req_1",
        operation: { type: "list" },
      }),
    }))
    expect(await accRes.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(ws1.send).not.toHaveBeenCalled()
    expect(ws2.send).toHaveBeenCalledTimes(1)

    const refRes = await durable.fetch(new Request("http://internal/refresh", {
      method: "POST",
      body: JSON.stringify({ type: "machine:refresh" }),
    }))
    expect(await refRes.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(ws1.send).not.toHaveBeenCalled()
    expect(ws2.send).toHaveBeenCalledTimes(2)
  })

  it("prefers newer/latest-ready socket for singleSocket commands when multiple sockets exist", async () => {
    const { durable, getWebSockets } = createDO()
    const stale = createMockWebSocket()
    const fresh = createMockWebSocket()
    stale.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "cm_1",
      userId: "u_1",
      accounts: true,
      connectedAt: 1_000,
      lastHeartbeatAckAt: 1_500,
    })
    fresh.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "cm_1",
      userId: "u_1",
      accounts: true,
      connectedAt: 2_000,
      lastHeartbeatAckAt: 2_500,
    })
    getWebSockets.mockReturnValue([stale, fresh])

    const res = await durable.fetch(new Request("http://internal/accounts", {
      method: "POST",
      body: JSON.stringify({
        type: "accounts:manage",
        requestId: "req_fresh",
        operation: { type: "list" },
      }),
    }))
    expect(await res.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(fresh.send).toHaveBeenCalledTimes(1)
    expect(stale.send).not.toHaveBeenCalled()
  })

  it("clears pendingTunnels with 503 MACHINE_OFFLINE when evicting a superseded socket", async () => {
    const { durable, acceptWebSocket, getWebSockets } = createDO()
    const accepted: ReturnType<typeof createMockWebSocket>[] = []
    acceptWebSocket.mockImplementation((ws: unknown) => {
      accepted.push(ws as ReturnType<typeof createMockWebSocket>)
    })
    getWebSockets.mockImplementation(() => accepted)
    mockHashCredential.mockResolvedValue("hash-evict-tunnel")
    mockFindCredentialByHash.mockResolvedValue({
      credentialId: "cred_evict",
      userId: "u_1",
      machineId: "cm_1",
      credentialHash: "hash-evict-tunnel",
      doName: "cm_1",
    })
    mockGetMachineByIdForUser.mockResolvedValue({
      id: "cm_1",
      userId: "u_1",
      status: "online",
      displayName: "Mac",
    } as never)

    const wsReq = () => new Request("http://internal/ws", {
      headers: { Upgrade: "websocket", Authorization: "Bearer cmk_evict_tunnel" },
    })
    expect((await durable.fetch(wsReq())).status).toBe(101)
    const ws1 = accepted[0]!
    ws1.serializeAttachment({
      ...(ws1.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      remoteComputer: true,
    })

    const makeTunnelBody = (requestId: string) => JSON.stringify({
      type: "machine:tunnel_req",
      requestId,
      kind: "rpc",
      agentId: "bot_1",
      sourceMachineId: "cm_caller",
      sourcePubKey: "A".repeat(43),
      envelope: { epk: "A".repeat(43), iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" },
    })
    const tunnelPromise = durable.fetch(new Request("http://internal/tunnel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeTunnelBody("req_evict_1"),
    }))
    await vi.waitFor(() => expect(ws1.send).toHaveBeenCalledTimes(1))

    // Superseding reconnect evicts ws1 and MUST fast-fail the in-flight tunnel immediately (no 30s timeout).
    expect((await durable.fetch(wsReq())).status).toBe(101)
    expect(ws1.close).toHaveBeenCalledWith(1000, "Superseded")

    const tunnelRes = await tunnelPromise
    expect(tunnelRes.status).toBe(503)
    expect(await tunnelRes.json()).toMatchObject({
      type: "machine:tunnel_res",
      requestId: "req_evict_1",
      status: 503,
      code: "MACHINE_OFFLINE",
    })
  })

  it("treats pre-ready sockets as offline (503 / unsupported: 0) instead of 409 UPGRADE_REQUIRED", async () => {
    const { durable, acceptWebSocket, getWebSockets } = createDO()
    const accepted: ReturnType<typeof createMockWebSocket>[] = []
    acceptWebSocket.mockImplementation((ws: unknown) => {
      accepted.push(ws as ReturnType<typeof createMockWebSocket>)
    })
    getWebSockets.mockImplementation(() => accepted)
    mockHashCredential.mockResolvedValue("hash-preready")
    mockFindCredentialByHash.mockResolvedValue({
      credentialId: "cred_pre",
      userId: "u_1",
      machineId: "cm_1",
      credentialHash: "hash-preready",
      doName: "cm_1",
    })
    mockGetMachineByIdForUser.mockResolvedValue({
      id: "cm_1",
      userId: "u_1",
      status: "online",
      displayName: "Mac",
    } as never)

    const upgradeRes = await durable.fetch(new Request("http://internal/ws", {
      headers: { Upgrade: "websocket", Authorization: "Bearer cmk_preready" },
    }))
    expect(upgradeRes.status).toBe(101)
    const ws = accepted[0]!

    const makeTunnelBody = (requestId: string) => JSON.stringify({
      type: "machine:tunnel_req",
      requestId,
      kind: "rpc",
      agentId: "bot_1",
      sourceMachineId: "cm_caller",
      sourcePubKey: "A".repeat(43),
      envelope: { epk: "A".repeat(43), iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" },
    })
    // Before `ready` completes (controlHeartbeat === undefined, connectedAt set), capabilities are not yet known.
    const tunnelPre = await durable.fetch(new Request("http://internal/tunnel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeTunnelBody("req_pre_1"),
    }))
    expect(tunnelPre.status).toBe(503)
    expect(await tunnelPre.json()).toMatchObject({ code: "MACHINE_OFFLINE" })

    const refreshPre = await durable.fetch(new Request("http://internal/refresh", {
      method: "POST",
      body: JSON.stringify({ type: "machine:refresh" }),
    }))
    expect(await refreshPre.json()).toEqual({ sent: 0, unsupported: 0 })

    const stopPre = await durable.fetch(new Request("http://internal/stop", { method: "POST" }))
    expect(await stopPre.json()).toEqual({ sent: 0, unsupported: 0 })

    // Once ready completes WITHOUT remoteComputer / machineRefresh, the same socket IS reported unsupported.
    ws.serializeAttachment({
      ...(ws.deserializeAttachment() as Record<string, unknown>),
      controlHeartbeat: true,
      remoteComputer: false,
      machineRefresh: false,
    })
    const tunnelReady = await durable.fetch(new Request("http://internal/tunnel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeTunnelBody("req_pre_2"),
    }))
    expect(tunnelReady.status).toBe(409)
    expect(await tunnelReady.json()).toMatchObject({ code: "UPGRADE_REQUIRED" })

    const refreshReady = await durable.fetch(new Request("http://internal/refresh", {
      method: "POST",
      body: JSON.stringify({ type: "machine:refresh" }),
    }))
    expect(await refreshReady.json()).toEqual({ sent: 0, unsupported: 1 })
  })

  it("forwards /push bot:added and agent:event frames with seedMemoryMd verbatim to machine sockets", async () => {
    const { durable, getWebSockets } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({
      type: "community-machine",
      authenticated: true,
      machineId: "cm_1",
      userId: "u_1",
    })
    getWebSockets.mockReturnValue([socket])

    const seedMemoryMd = "## Red Lines\n\n1. Read memory first.\n"
    const botAddedFrame = {
      type: "bot:added",
      botId: "bot_seeded",
      name: "Helper",
      discriminator: "0001",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
      seedMemoryMd,
    }
    const agentEventFrame = {
      type: "agent:event",
      agentId: "bot_seeded",
      config: { v: 1, runtime: "claude-code" },
      launchId: "launch_1",
      prompt: "Read `memory.md` in your workspace first.",
      seedMemoryMd,
    }

    const res1 = await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(botAddedFrame),
    }))
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ sent: 1 })

    const res2 = await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(agentEventFrame),
    }))
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ sent: 1 })

    expect(socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string))).toEqual([
      botAddedFrame,
      agentEventFrame,
    ])
  })

  it("P2-2: clears wakeTyping and emits TYPING_STOP on <60s fast-reconnect socket eviction", async () => {
    const { durable, getWebSockets } = createDO()
    const existingWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
    getWebSockets.mockReturnValue([existingWs])
    const typingBodies: Array<Record<string, unknown>> = []
    mockStubFetch.mockImplementation(async (req: Request) => {
      if (new URL(req.url).pathname === "/room/typing") {
        typingBodies.push((await req.json()) as Record<string, unknown>)
      }
      return new Response("ok")
    })
    try {
      await durable.fetch(new Request("http://internal/forward-agent-wake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "agent:wake",
          agentId: "bot_2",
          launchId: "l_bot_2",
          unreadNotice: { channelId: "ch_2", channel: "/s/c", latestSeq: 1 },
        }),
      }))
      typingBodies.length = 0
      mockHashCredential.mockResolvedValueOnce("cred_hash")
      mockFindCredentialByHash.mockResolvedValueOnce({
        credentialId: "cred_1",
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "cred_hash",
        doName: "do_1",
      })
      mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "cm_1", status: "online" })

      const upgradeRes = await durable.fetch(new Request("http://internal/ws", {
        headers: { Upgrade: "websocket", Authorization: "Bearer cmk_live_token" },
      }))
      expect(upgradeRes.status).toBe(101)
      expect(existingWs.close).toHaveBeenCalledWith(1000, "Superseded")
      expect(typingBodies).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({ type: "community:typing.stop", channelId: "ch_2", userId: "bot_2" }),
      }))
    } finally {
      mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
    }
  })

  describe("ownerAuth N-1 daemon compatibility", () => {
    const sampleOwnerAuth = {
      v: 1 as const,
      alg: "ed25519" as const,
      keyId: "B".repeat(22),
      pubKey: "A".repeat(43),
      ownerUserId: "u_1",
      machineId: "cm_1",
      scope: "pii:manage" as const,
      nonce: "D".repeat(24),
      iat: 1_700_000_000_000,
      exp: 1_700_000_060_000,
      payloadHash: "a".repeat(64),
      sig: "C".repeat(86),
    }

    it("records ownerSig and ownerSigEnforced from ready capabilities on socket attachment", async () => {
      mockUpsertMachineByMachineId.mockResolvedValueOnce({
        machine: { id: "cm_1", userId: "u_1", status: "online", availableRuntimes: [] },
        priorStatus: "offline",
        priorAvailableRuntimes: [],
        priorDaemonVersion: "",
      })
      const { durable, ws } = createConnectedMachineDO({ userId: "u_1", machineId: "cm_1" })
      const pinnedRootKeyId = "P".repeat(22)
      await durable.webSocketMessage(
        ws as never,
        JSON.stringify({
          type: "ready",
          runtimeReport: [],
          capabilities: [
            CONTROL_HEARTBEAT_CAPABILITY,
            OWNER_SIG_VERIFY_CAPABILITY,
            OWNER_SIG_ENFORCED_CAPABILITY,
            OWNER_BOT_CERT_CAPABILITY,
          ],
          pinnedRootKeyId,
          runningAgents: [],
        }),
      )
      const attachment = ws.deserializeAttachment() as {
        ownerSig?: boolean
        ownerSigEnforced?: boolean
        ownerBotCert?: boolean
      }
      expect(attachment.ownerSig).toBe(true)
      expect(attachment.ownerSigEnforced).toBe(true)
      expect(attachment.ownerBotCert).toBe(true)
      const readyMeta = mockUpsertMachineByMachineId.mock.calls.at(-1)?.[3] as {
        metadata?: string
      } | undefined
      const meta = readyMeta?.metadata ? JSON.parse(readyMeta.metadata) : null
      expect(meta?.ownerSecurity?.pinnedRootKeyId).toBe(pinnedRootKeyId)
      expect(meta?.ownerSecurity?.ownerBotCert).toBe(true)

      // P1-3b: steady-state online HostReady with changed pinnedRootKeyId broadcasts community:machine.updated
      const nextRootKeyId = "Q".repeat(22)
      const prevMeta = JSON.stringify({
        ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true, pinnedRootKeyId },
      })
      const nextMeta = JSON.stringify({
        ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true, pinnedRootKeyId: nextRootKeyId },
      })
      mockStubFetch.mockClear()
      mockUpsertMachineByMachineId.mockResolvedValueOnce({
        machine: { id: "cm_1", userId: "u_1", status: "online", availableRuntimes: [], metadata: nextMeta },
        priorStatus: "online",
        priorAvailableRuntimes: [],
        priorDaemonVersion: "",
        priorMetadata: prevMeta,
      })
      await durable.webSocketMessage(
        ws as never,
        JSON.stringify({
          type: "ready",
          runtimeReport: [],
          capabilities: [
            CONTROL_HEARTBEAT_CAPABILITY,
            OWNER_SIG_VERIFY_CAPABILITY,
            OWNER_SIG_ENFORCED_CAPABILITY,
          ],
          pinnedRootKeyId: nextRootKeyId,
          runningAgents: [],
        }),
      )
      const pushedBodies = await Promise.all(
        mockStubFetch.mock.calls.map(async (call) => {
          const arg = call[0]
          if (arg instanceof Request) return arg.clone().text()
          return String((call[1] as { body?: unknown } | undefined)?.body ?? "")
        }),
      )
      expect(pushedBodies.some((body) => body.includes("community:machine.updated"))).toBe(true)
    })

    it("strips ownerAuth for N-1/pre-ready daemons while forwarding intact to modern daemons", async () => {
      const { durable, getWebSockets } = createDO()
      const preReady = createMockWebSocket()
      const legacy = createMockWebSocket()
      const modern = createMockWebSocket()
      preReady.serializeAttachment({ type: "community-machine", authenticated: true, machineId: "cm_1", userId: "u_1" })
      legacy.serializeAttachment({
        type: "community-machine", authenticated: true, machineId: "cm_1", userId: "u_1",
        pii: true, imConnector: true, ownerSig: false,
      })
      modern.serializeAttachment({
        type: "community-machine", authenticated: true, machineId: "cm_1", userId: "u_1",
        pii: true, imConnector: true, ownerSig: true,
      })
      getWebSockets.mockReturnValue([preReady, legacy, modern])

      const piiCmd = {
        type: "pii:manage",
        botId: "bot_1",
        requestId: "req_pii_1",
        operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
        ownerAuth: sampleOwnerAuth,
      }
      const piiRes = await durable.fetch(new Request("http://internal/pii", {
        method: "POST", body: JSON.stringify(piiCmd),
      }))
      expect(piiRes.status).toBe(200)
      expect(await piiRes.json()).toEqual({ sent: 2, unsupported: 1 })
      expect(JSON.parse(legacy.send.mock.calls[0]![0] as string)).toEqual({
        type: "pii:manage", botId: "bot_1", requestId: "req_pii_1",
        operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
      })
      expect(JSON.parse(modern.send.mock.calls[0]![0] as string)).toEqual(piiCmd)

      const botAddedCmd = {
        type: "bot:added", botId: "bot_2", name: "Maia", discriminator: "6751",
        ownerName: "gus", ownerDiscriminator: "1813",
        seedMemoryMd: 'mentions "type":"owner:rebind" in prose',
        ownerAuth: { ...sampleOwnerAuth, scope: "bot:bind" },
      }
      const pushRes = await durable.fetch(new Request("http://internal/push", {
        method: "POST", body: JSON.stringify(botAddedCmd),
      }))
      expect(pushRes.status).toBe(200)
      expect(await pushRes.json()).toEqual({ sent: 3 })
      expect(JSON.parse(preReady.send.mock.calls[0]![0] as string).ownerAuth).toBeUndefined()
      const legacyPush = JSON.parse(legacy.send.mock.calls[1]![0] as string)
      expect(legacyPush.ownerAuth).toBeUndefined()
      expect(legacyPush.seedMemoryMd).toBe(botAddedCmd.seedMemoryMd)
      expect(JSON.parse(modern.send.mock.calls[1]![0] as string)).toEqual(botAddedCmd)

      // Frames without ownerAuth & non-JSON frames pass through to all sockets intact
      await durable.fetch(new Request("http://internal/push", {
        method: "POST", body: JSON.stringify({ type: "machine:update" }),
      }))
      await durable.fetch(new Request("http://internal/push", { method: "POST", body: "not-json-frame" }))
      expect(legacy.send).toHaveBeenCalledTimes(4)
      expect(modern.send).toHaveBeenCalledTimes(4)
    })

    it(
      "Quadrant 1: strips ownerAuth from every control frame for N-1 daemons so N-1 strict schemas parse",
      async () => {
      const { durable, store, getWebSockets } = createDO()
      store.set("community-machine-identity", {
        userId: "u_1", machineId: "cm_legacy", credentialHash: "hash-q1",
      })
      const nMinus1 = createMockWebSocket()
      nMinus1.serializeAttachment({
        type: "community-machine", authenticated: true, machineId: "cm_legacy", userId: "u_1",
        controlHeartbeat: true, pii: true, accounts: true, imConnector: true,
        emailConnector: true, remoteComputer: true, ownerSig: false,
      })
      getWebSockets.mockReturnValue([nMinus1])

      const omitAuth = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) => {
        const { ownerAuth: _omit, ...rest } = schema.shape
        return z.strictObject(rest)
      }

      const dispatches: Array<[string, Record<string, unknown>, z.ZodType]> = [
        [
          "/pii",
          {
            type: "pii:manage", botId: "bot_1", requestId: "q1_pii",
            operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
            ownerAuth: { ...sampleOwnerAuth, scope: "pii:manage" },
          },
          omitAuth(PiiCommandSchema),
        ],
        [
          "/accounts",
          {
            type: "accounts:manage", requestId: "q1_acc",
            operation: { type: "switch", poolId: "claude", accountId: null, expectedRevision: 0 },
            ownerAuth: { ...sampleOwnerAuth, scope: "accounts:manage" },
          },
          omitAuth(MachineAccountsManageCommandSchema),
        ],
        [
          "/im",
          {
            type: "im:config_sync", botId: "bot_1", triggerId: "tr_1", provider: "wechat",
            action: "upsert", accessPolicy: "anyone",
            ownerAuth: { ...sampleOwnerAuth, scope: "im:policy" },
          },
          omitAuth(ImConfigSyncCommandSchema),
        ],
        [
          "/im",
          {
            type: "im:qr_start", requestId: "q1_qr", botId: "bot_1", triggerId: "tr_1", provider: "wechat",
            ownerAuth: { ...sampleOwnerAuth, scope: "im:qr_start" },
          },
          omitAuth(ImQrStartCommandSchema),
        ],
        [
          "/im",
          {
            type: "email:connect", requestId: "q1_econ", botId: "bot_1", triggerId: "tr_2", provider: "gmail",
            accountEmail: "owner@example.com", appPassword: "abcdefghijklmnop",
            ownerAuth: { ...sampleOwnerAuth, scope: "email:connect" },
          },
          omitAuth(EmailConnectCommandSchema),
        ],
        [
          "/im",
          {
            type: "email:approve_send", requestId: "q1_eapp", botId: "bot_1", approvalId: "ap_1",
            decision: "approve", digest: "a".repeat(64),
            ownerAuth: { ...sampleOwnerAuth, scope: "email:approve_send" },
          },
          omitAuth(EmailApproveSendCommandSchema),
        ],
        [
          "/push",
          {
            type: "bot:added", botId: "bot_9", name: "Maia", discriminator: "6751",
            ownerName: "gus", ownerDiscriminator: "1813",
            ownerAuth: { ...sampleOwnerAuth, scope: "bot:bind" },
          },
          z.strictObject({
            type: z.literal("bot:added"), botId: z.string(), name: z.string(),
            discriminator: z.string(), ownerName: z.string(), ownerDiscriminator: z.string(),
          }),
        ],
        [
          "/push",
          {
            type: "local_clones:teardown_remote", agentId: "bot_9",
            ownerAuth: { ...sampleOwnerAuth, scope: "local_clones:teardown_remote" },
          },
          omitAuth(LocalClonesTeardownRemoteCommandSchema),
        ],
      ]

      for (const [path, body, legacySchema] of dispatches) {
        expect(legacySchema.safeParse(body).success).toBe(false)
        const callIdx = nMinus1.send.mock.calls.length
        const res = await durable.fetch(new Request(`http://internal${path}`, {
          method: "POST", body: JSON.stringify(body),
        }))
        expect(res.status).toBe(200)
        const wire = JSON.parse(nMinus1.send.mock.calls[callIdx]![0] as string) as Record<string, unknown>
        expect(wire.ownerAuth).toBeUndefined()
        expect(legacySchema.safeParse(wire).success).toBe(true)
      }

      // Remote tunnel carries ownerAuth inside E2EE ciphertext envelope (not top-level), so N-1 frame stays strict.
      const tunnelFrame = {
        type: "machine:tunnel_req" as const, requestId: "q1_tun_1", kind: "rpc" as const,
        agentId: "bot_1", sourceMachineId: "cm_src", sourcePubKey: "A".repeat(43),
        envelope: { epk: "A".repeat(43), iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" },
      }
      const tunnelIdx = nMinus1.send.mock.calls.length
      const tunnelPending = durable.fetch(new Request("http://internal/tunnel", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tunnelFrame),
      }))
      await vi.waitFor(() => expect(nMinus1.send.mock.calls.length).toBeGreaterThan(tunnelIdx))
      expect(
        MachineTunnelReqFrameSchema.safeParse(JSON.parse(nMinus1.send.mock.calls[tunnelIdx]![0] as string)).success,
      ).toBe(true)
      await durable.webSocketMessage(nMinus1 as never, JSON.stringify({
        type: "machine:tunnel_res", requestId: "q1_tun_1", status: 200,
        envelope: { epk: "A".repeat(43), iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" },
      }))
      expect((await tunnelPending).status).toBe(200)
    })

    it(
      "Quadrant 4: serves mixed fleet under same owner (2 pinned + 1 N-1 legacy) without cross-contamination",
      async () => {
      const fleetOwner = "u_mixed_fleet"
      const mkFleetNode = async (machineId: string, capabilities: string[]) => {
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: { id: machineId, userId: fleetOwner, status: "online", availableRuntimes: [] },
          priorStatus: "offline", priorAvailableRuntimes: [], priorDaemonVersion: "",
        })
        const node = createConnectedMachineDO({ userId: fleetOwner, machineId })
        await node.durable.webSocketMessage(node.ws as never, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities, runningAgents: [],
        }))
        node.ws.send.mockClear()
        return node
      }

      const pinnedCaps = [
        CONTROL_HEARTBEAT_CAPABILITY, "pii-v1", OWNER_SIG_VERIFY_CAPABILITY, OWNER_SIG_ENFORCED_CAPABILITY,
      ]
      const desktop = await mkFleetNode("cm_desktop_1", pinnedCaps)
      const remoteSsh = await mkFleetNode("cm_remote_2", pinnedCaps)
      const legacyN1 = await mkFleetNode("cm_legacy_3", [CONTROL_HEARTBEAT_CAPABILITY, "pii-v1"])

      const sendSignedPii = async (node: Awaited<ReturnType<typeof mkFleetNode>>, machineId: string) => {
        const res = await node.durable.fetch(new Request("http://internal/pii", {
          method: "POST",
          body: JSON.stringify({
            type: "pii:manage", botId: "bot_fleet", requestId: `req_${machineId}`,
            operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
            ownerAuth: { ...sampleOwnerAuth, ownerUserId: fleetOwner, machineId, scope: "pii:manage" as const },
          }),
        }))
        expect(res.status).toBe(200)
        return JSON.parse(node.ws.send.mock.calls[0]![0] as string) as Record<string, unknown>
      }

      const wireDesktop = await sendSignedPii(desktop, "cm_desktop_1")
      const wireRemote = await sendSignedPii(remoteSsh, "cm_remote_2")
      const wireLegacy = await sendSignedPii(legacyN1, "cm_legacy_3")

      expect(wireDesktop.ownerAuth).toMatchObject({ ownerUserId: fleetOwner, machineId: "cm_desktop_1" })
      expect(wireRemote.ownerAuth).toMatchObject({ ownerUserId: fleetOwner, machineId: "cm_remote_2" })
      expect(wireLegacy.ownerAuth).toBeUndefined()
      expect(PiiCommandSchema.omit({ ownerAuth: true }).safeParse(wireLegacy).success).toBe(true)
    })

    it(
      "R2 P1-2: broadcasts community:machine.updated when machineBotCertExpiresAt or machineBotKeyId changes on an already-online machine",
      async () => {
        const ownerId = "u_bot_cert_live_refresh"
        const machineId = "cm_online_pinned_1"
        const rootKeyId = "R".repeat(22)
        const botKeyId1 = "B".repeat(22)
        const botKeyId2 = "C".repeat(22)
        const exp1 = 1_800_000_000_000
        const exp2 = 1_801_000_000_000
        const caps = [
          CONTROL_HEARTBEAT_CAPABILITY, OWNER_SIG_VERIFY_CAPABILITY,
          OWNER_SIG_ENFORCED_CAPABILITY, OWNER_BOT_CERT_CAPABILITY,
        ]
        const mkMeta = (extra?: Record<string, unknown>) => JSON.stringify({
          ownerSecurity: {
            ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true, ownerBotCert: true,
            pinnedRootKeyId: rootKeyId, ...extra,
          },
        })
        const node = createConnectedMachineDO({ userId: ownerId, machineId })

        const hasMachineUpdated = async () => {
          const bodies = await Promise.all(
            mockStubFetch.mock.calls.map(async (call) => {
              const arg = call[0]
              if (arg instanceof Request) return arg.clone().text()
              return String((call[1] as { body?: unknown } | undefined)?.body ?? "")
            }),
          )
          return bodies.some((body) => body.includes("community:machine.updated"))
        }

        // 1. Steady-state ready with newly installed bot cert (expiresAt + keyId added) -> broadcasts MACHINE_UPDATED.
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: machineId, userId: ownerId, status: "online", availableRuntimes: [], daemonVersion: "27.1.102",
            metadata: mkMeta({ machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp1 }),
          },
          priorStatus: "online", priorAvailableRuntimes: [], priorDaemonVersion: "27.1.102",
          priorMetadata: mkMeta(),
        })
        mockStubFetch.mockClear()
        await node.durable.webSocketMessage(node.ws as never, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: caps, runningAgents: [], daemonVersion: "27.1.102",
          pinnedRootKeyId: rootKeyId, machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp1,
        }))
        expect(await hasMachineUpdated()).toBe(true)

        // 2. Steady-state ready with renewed machineBotCertExpiresAt -> broadcasts MACHINE_UPDATED.
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: machineId, userId: ownerId, status: "online", availableRuntimes: [], daemonVersion: "27.1.102",
            metadata: mkMeta({ machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp2 }),
          },
          priorStatus: "online", priorAvailableRuntimes: [], priorDaemonVersion: "27.1.102",
          priorMetadata: mkMeta({ machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp1 }),
        })
        mockStubFetch.mockClear()
        await node.durable.webSocketMessage(node.ws as never, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: caps, runningAgents: [], daemonVersion: "27.1.102",
          pinnedRootKeyId: rootKeyId, machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp2,
        }))
        expect(await hasMachineUpdated()).toBe(true)

        // 3. Steady-state ready with rotated machineBotKeyId -> broadcasts MACHINE_UPDATED.
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: machineId, userId: ownerId, status: "online", availableRuntimes: [], daemonVersion: "27.1.102",
            metadata: mkMeta({ machineBotKeyId: botKeyId2, machineBotCertExpiresAt: exp2 }),
          },
          priorStatus: "online", priorAvailableRuntimes: [], priorDaemonVersion: "27.1.102",
          priorMetadata: mkMeta({ machineBotKeyId: botKeyId1, machineBotCertExpiresAt: exp2 }),
        })
        mockStubFetch.mockClear()
        await node.durable.webSocketMessage(node.ws as never, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: caps, runningAgents: [], daemonVersion: "27.1.102",
          pinnedRootKeyId: rootKeyId, machineBotKeyId: botKeyId2, machineBotCertExpiresAt: exp2,
        }))
        expect(await hasMachineUpdated()).toBe(true)

        // 4. Identical metadata -> no redundant MACHINE_UPDATED broadcast.
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: {
            id: machineId, userId: ownerId, status: "online", availableRuntimes: [], daemonVersion: "27.1.102",
            metadata: mkMeta({ machineBotKeyId: botKeyId2, machineBotCertExpiresAt: exp2 }),
          },
          priorStatus: "online", priorAvailableRuntimes: [], priorDaemonVersion: "27.1.102",
          priorMetadata: mkMeta({ machineBotKeyId: botKeyId2, machineBotCertExpiresAt: exp2 }),
        })
        mockStubFetch.mockClear()
        await node.durable.webSocketMessage(node.ws as never, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: caps, runningAgents: [], daemonVersion: "27.1.102",
          pinnedRootKeyId: rootKeyId, machineBotKeyId: botKeyId2, machineBotCertExpiresAt: exp2,
        }))
        expect(await hasMachineUpdated()).toBe(false)
      },
    )
  })
})

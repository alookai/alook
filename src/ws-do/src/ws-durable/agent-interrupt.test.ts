import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  cleanupHarness,
  createDO,
  mockGetActiveDoNamesForMachine,
  mockGetBotBindingWithOwner,
  mockLogWarn,
  mockStubFetch,
  resetHarness,
} from "./test-harness"

const request = { type: "agent:interrupt", agentId: "bot_1" }
const binding = {
  machineId: "machine_1",
  runtime: "codex",
  ownerUserId: "owner_1",
  name: "Bot",
  discriminator: "0001",
}

describe("agent running-turn interrupt WS routing", () => {
  beforeEach(resetHarness)
  afterEach(cleanupHarness)

  function userSocket(userId = "owner_1") {
    const ws = createMockWebSocket()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId, authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
    return ws
  }

  it("does not forward a non-owner request", async () => {
    const { durable } = createDO()
    const ws = userSocket("other_1")
    mockGetBotBindingWithOwner.mockResolvedValue(binding)

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))

    expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
    expect(mockStubFetch).not.toHaveBeenCalled()
  })

  it("does not forward a control request for an inactive bot", async () => {
    const { durable } = createDO()
    const ws = userSocket()
    mockGetBotBindingWithOwner.mockResolvedValue({ ...binding, isActive: false })

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))

    expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
    expect(mockStubFetch).not.toHaveBeenCalled()
  })

  it("logs a binding lookup failure without forwarding", async () => {
    const { durable } = createDO()
    const ws = userSocket()
    mockGetBotBindingWithOwner.mockRejectedValue(new Error("D1 unavailable"))

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))

    expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
    expect(mockStubFetch).not.toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalledWith("agent interrupt routing failed", {
      agentId: "bot_1",
      err: "Error: D1 unavailable",
    })
  })

  it("forwards an owner request unchanged through the existing internal push", async () => {
    const { durable, env } = createDO()
    const ws = userSocket()
    mockGetBotBindingWithOwner.mockResolvedValue(binding)
    mockGetActiveDoNamesForMachine.mockResolvedValue(["do_1"])

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))

    expect(env.WS_DO.idFromName).toHaveBeenCalledWith("community-machine:do_1")
    const forwarded = mockStubFetch.mock.calls[0]![0] as Request
    expect(forwarded.url).toBe("http://internal/push")
    await expect(forwarded.json()).resolves.toEqual(request)
    expect(ws.send).not.toHaveBeenCalled()
  })

  it("continues to an active DO after a stale DO rejects", async () => {
    const { durable, env } = createDO()
    const ws = userSocket()
    mockGetBotBindingWithOwner.mockResolvedValue(binding)
    mockGetActiveDoNamesForMachine.mockResolvedValue(["stale", "active"])
    mockStubFetch.mockRejectedValueOnce(new Error("stale DO"))

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))

    expect(env.WS_DO.idFromName).toHaveBeenNthCalledWith(1, "community-machine:stale")
    expect(env.WS_DO.idFromName).toHaveBeenNthCalledWith(2, "community-machine:active")
    expect(mockStubFetch).toHaveBeenCalledTimes(2)
    const forwarded = mockStubFetch.mock.calls[1]![0] as Request
    await expect(forwarded.json()).resolves.toEqual(request)
  })

  it("enforces per-socket per-agent cooldown against rapid agent:interrupt floods", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-22T02:00:00Z"))
    try {
      const { durable } = createDO()
      const ws = userSocket()
      mockGetBotBindingWithOwner.mockResolvedValue({ ...binding, isActive: true })
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do_1"])

      for (let i = 0; i < 30; i += 1) {
        await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))
      }

      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(1)
      expect(mockStubFetch).toHaveBeenCalledTimes(1)

      // Distinct agentId on the same socket is allowed immediately
      await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "agent:interrupt", agentId: "bot_2" }))
      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(2)
      expect(mockStubFetch).toHaveBeenCalledTimes(2)

      // After cooldown window, bot_1 is allowed again
      vi.advanceTimersByTime(500)
      await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))
      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(3)
      expect(mockStubFetch).toHaveBeenCalledTimes(3)

      // Rotating fake agentIds hits the per-socket sliding-window cap (6 / 2s) and cannot evict real bot cooldowns
      for (let i = 0; i < 80; i += 1) {
        await durable.webSocketMessage(
          ws as unknown as WebSocket,
          JSON.stringify({ type: "agent:interrupt", agentId: `fake_bot_${i}` }),
        )
      }
      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(6)
      expect(mockStubFetch).toHaveBeenCalledTimes(6)

      // bot_1 is still within its 500ms cooldown and cannot be bypassed via fake agentId rotation
      await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))
      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(6)

      // Once the 2s socket window clears, normal interrupts resume
      vi.advanceTimersByTime(2_100)
      await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(request))
      expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(7)
      expect(mockStubFetch).toHaveBeenCalledTimes(7)
    } finally {
      vi.useRealTimers()
    }
  })

  it("blocks agent:interrupt on sdk.write aac:* sockets while forwarding browser sockets", async () => {
    const { durable } = createDO()
    mockGetBotBindingWithOwner.mockResolvedValue({ ...binding, isActive: true })
    mockGetActiveDoNamesForMachine.mockResolvedValue(["do_1"])

    const sdkWriteWs = createMockWebSocket()
    sdkWriteWs.serializeAttachment({
      communityContract: BUSINESS_SCHEMA_VERSION,
      type: "user",
      userId: "owner_1",
      authenticated: true,
      sessionId: "aac:code_rw",
      sessionValidUntil: Date.now() + 60_000,
    })

    await durable.webSocketMessage(sdkWriteWs as unknown as WebSocket, JSON.stringify(request))
    expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    expect(mockStubFetch).not.toHaveBeenCalled()

    // Positive control: normal browser session forwards identical frame to machine DO
    const browserWs = userSocket("owner_1")
    await durable.webSocketMessage(browserWs as unknown as WebSocket, JSON.stringify(request))
    expect(mockGetBotBindingWithOwner).toHaveBeenCalledTimes(1)
    expect(mockStubFetch).toHaveBeenCalledTimes(1)
  })
})

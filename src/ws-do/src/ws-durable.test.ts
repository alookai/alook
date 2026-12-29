import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMockWebSocket } from "./__mocks__/cf"
import {
  isWebSocketOpen,
  safeCloseWebSocket,
  safeSendWebSocket,
} from "./ws-durable/internal"
import {
  cleanupHarness,
  createDO,
  mockGetBotBinding,
  mockLogWarn,
  mockUpdateProfile,
  resetHarness,
  sendWsJson,
} from "./ws-durable/test-harness"

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("C2c characterization — machine frames", () => {
    function machineWs() {
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        type: "community-machine",
        machineId: "cm_1",
        userId: "u_1",
        authenticated: true,
      })
      return ws
    }

    it("drops inbound frames before parsing when the cached identity is missing", async () => {
      const { durable, storage } = createDO()

      await sendWsJson(durable, machineWs(), { type: "agent_activity", agentId: "bot_1", state: "running" })

      expect(storage.get).toHaveBeenCalledWith("community-machine-identity")
      expect(mockGetBotBinding).not.toHaveBeenCalled()
      expect(mockUpdateProfile).not.toHaveBeenCalled()
      expect(mockLogWarn).toHaveBeenCalledWith("community machine message with no cached identity")
    })
  })

  describe("safe WebSocket I/O helpers", () => {
    it("isWebSocketOpen allows undefined readyState and OPEN (1) while rejecting CONNECTING/CLOSING/CLOSED", () => {
      const missingReadyState = {} as unknown as WebSocket
      expect(isWebSocketOpen(missingReadyState)).toBe(true)
      expect(isWebSocketOpen(createMockWebSocket(WebSocket.OPEN) as unknown as WebSocket)).toBe(true)
      expect(isWebSocketOpen(createMockWebSocket(WebSocket.CONNECTING) as unknown as WebSocket)).toBe(false)
      expect(isWebSocketOpen(createMockWebSocket(WebSocket.CLOSING) as unknown as WebSocket)).toBe(false)
      expect(isWebSocketOpen(createMockWebSocket(WebSocket.CLOSED) as unknown as WebSocket)).toBe(false)
    })

    it("safeSendWebSocket skips non-open sockets and catches send() throws on OPEN sockets", () => {
      const openWs = createMockWebSocket(WebSocket.OPEN)
      expect(safeSendWebSocket(openWs as unknown as WebSocket, '{"ok":true}')).toBe(true)
      expect(openWs.send).toHaveBeenCalledWith('{"ok":true}')

      const closedWs = createMockWebSocket(WebSocket.CLOSED)
      expect(safeSendWebSocket(closedWs as unknown as WebSocket, '{"ok":true}')).toBe(false)
      expect(closedWs.send).not.toHaveBeenCalled()

      const throwingWs = createMockWebSocket(WebSocket.OPEN)
      throwingWs.send.mockImplementation(() => {
        throw new TypeError("Can't call WebSocket send() after close().")
      })
      expect(safeSendWebSocket(throwingWs as unknown as WebSocket, '{"ok":true}')).toBe(false)
      expect(throwingWs.send).toHaveBeenCalledTimes(1)
    })

    it("safeCloseWebSocket preserves undefined-arg branching, completes CLOSING (2) handshakes, and catches throws", () => {
      const noArgsWs = createMockWebSocket(WebSocket.OPEN)
      expect(safeCloseWebSocket(noArgsWs as unknown as WebSocket)).toBe(true)
      expect(noArgsWs.close).toHaveBeenCalledWith()

      const codeOnlyWs = createMockWebSocket(WebSocket.OPEN)
      expect(safeCloseWebSocket(codeOnlyWs as unknown as WebSocket, 1000)).toBe(true)
      expect(codeOnlyWs.close).toHaveBeenCalledWith(1000)

      const closingWs = createMockWebSocket(WebSocket.CLOSING)
      expect(safeCloseWebSocket(closingWs as unknown as WebSocket, 1000, "Peer closing")).toBe(true)
      expect(closingWs.close).toHaveBeenCalledWith(1000, "Peer closing")

      const throwingWs = createMockWebSocket(WebSocket.CLOSED)
      throwingWs.close.mockImplementation(() => {
        throw new TypeError("Already closed")
      })
      expect(safeCloseWebSocket(throwingWs as unknown as WebSocket, 1008, "Revoked")).toBe(false)
    })
  })
})

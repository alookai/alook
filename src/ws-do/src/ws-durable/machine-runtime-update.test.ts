import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, CONTROL_HEARTBEAT_CAPABILITY, RUNTIME_UPDATE_CAPABILITY } from "@alook/shared"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  cleanupHarness,
  createDO,
  mockStubFetch,
  mockTouchMachineHeartbeat,
  mockUpsertMachineByMachineId,
  resetHarness,
} from "./test-harness"

const identity = { userId: "owner", machineId: "machine-1", credentialHash: "a".repeat(64) }

function setup(capabilities: { runtimeUpdate?: boolean } = {}) {
  const state = createDO()
  state.store.set("community-machine-identity", identity)
  const socket = createMockWebSocket()
  socket.serializeAttachment({
    type: "community-machine",
    authenticated: true,
    ...identity,
    ...(capabilities.runtimeUpdate ? { runtimeUpdate: true } : {}),
  })
  state.getWebSockets.mockReturnValue([socket])
  return { ...state, socket }
}

describe("machine runtime update WS-DO control and uplink broadcast", () => {
  beforeEach(() => {
    resetHarness()
    mockTouchMachineHeartbeat.mockResolvedValue({ machine: { id: "machine-1" } })
    mockUpsertMachineByMachineId.mockResolvedValue({
      machine: {
        id: "machine-1",
        hostname: "host",
        displayName: "host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24",
        daemonVersion: "0.1.95",
        lastSeenAt: "2026-12-14T10:00:00.000Z",
        status: "online",
        availableRuntimes: [{ id: "claude", version: "2.1.0", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T10:00:00.000Z",
      },
      priorAvailableRuntimes: [{ id: "claude", version: "2.1.0", status: "healthy" }],
      priorDaemonVersion: "0.1.95",
      priorStatus: "online",
    })
    mockStubFetch.mockClear()
  })

  afterEach(() => cleanupHarness())

  it("forwards machine:update_runtime only to sockets advertising runtimeUpdate capability", async () => {
    const supported = setup({ runtimeUpdate: true })
    const res1 = await supported.durable.fetch(new Request("http://internal/runtime-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "machine:update_runtime", requestId: "req_1", runtimeId: "claude" }),
    }))
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ sent: 1, unsupported: 0 })
    expect(supported.socket.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "machine:update_runtime", requestId: "req_1", runtimeId: "claude" }),
    )

    const legacy = setup({ runtimeUpdate: false })
    const res2 = await legacy.durable.fetch(new Request("http://internal/runtime-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "machine:update_runtime", requestId: "req_2", runtimeId: "claude" }),
    }))
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ sent: 0, unsupported: 1 })
    expect(legacy.socket.send).not.toHaveBeenCalled()
  })

  it("rejects malformed or extra-field /runtime-update payloads with 400", async () => {
    const { durable } = setup({ runtimeUpdate: true })
    for (const payload of [
      { type: "machine:update_runtime", requestId: "req_1", runtimeId: "claude", command: "evil" },
      { type: "machine:update_runtime", requestId: "req_1", runtimeId: "unknown-runtime" },
      { type: "machine:update_runtime", requestId: "", runtimeId: "claude" },
    ]) {
      const res = await durable.fetch(new Request("http://internal/runtime-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }))
      expect(res.status).toBe(400)
    }
  })

  it("broadcasts valid runtime_update_status uplink frames with authenticated machineId to owner only", async () => {
    const { durable, socket, env } = setup({ runtimeUpdate: true })
    await durable.webSocketMessage(socket as any, JSON.stringify({
      type: "runtime_update_status",
      requestId: "req_1",
      runtimeId: "claude",
      status: "succeeded",
      previousVersion: "2.0.0",
      newVersion: "2.1.0",
    }))
    expect(mockTouchMachineHeartbeat).toHaveBeenCalledWith(expect.anything(), "owner", "machine-1", identity.credentialHash)
    expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:owner")
    expect(mockStubFetch).toHaveBeenCalledTimes(1)
    const request = mockStubFetch.mock.calls[0][0] as Request
    expect(await request.json()).toEqual({
      type: "community:runtime.update_status",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      requestId: "req_1",
      machineId: "machine-1",
      runtimeId: "claude",
      status: "succeeded",
      previousVersion: "2.0.0",
      newVersion: "2.1.0",
    })
  })

  it("drops runtime_update_status frames from stale epochs or with malformed/oversized payloads", async () => {
    mockTouchMachineHeartbeat.mockResolvedValueOnce(null)
    const { durable, socket } = setup({ runtimeUpdate: true })
    await durable.webSocketMessage(socket as any, JSON.stringify({
      type: "runtime_update_status",
      requestId: "req_stale",
      runtimeId: "claude",
      status: "updating",
    }))
    expect(mockStubFetch).not.toHaveBeenCalled()

    await durable.webSocketMessage(socket as any, JSON.stringify({
      type: "runtime_update_status",
      requestId: "req_bad",
      runtimeId: "claude",
      status: "failed",
      errorMessage: "x".repeat(301),
    }))
    expect(mockStubFetch).not.toHaveBeenCalled()
  })

  it("records runtimeUpdate capability and publishes MACHINE_UPDATED when installMethod/updateCapability change on ready", async () => {
    const { durable, socket } = setup()
    await durable.webSocketMessage(socket as any, JSON.stringify({
      type: "ready",
      capabilities: [CONTROL_HEARTBEAT_CAPABILITY, RUNTIME_UPDATE_CAPABILITY],
      runtimeReport: [{ id: "claude", version: "2.1.0", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
      runningAgents: [],
      hostname: "host",
      platform: "darwin",
      arch: "arm64",
      osRelease: "24",
      daemonVersion: "0.1.95",
    }))
    const state = socket.deserializeAttachment() as { runtimeUpdate?: boolean }
    expect(state.runtimeUpdate).toBe(true)
    expect(mockStubFetch).toHaveBeenCalled()
  })
})

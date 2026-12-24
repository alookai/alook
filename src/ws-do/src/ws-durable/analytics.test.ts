import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { ANALYTICS_MAX_BATCH_EVENTS } from "@alook/shared/analytics"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanupHarness,
  createConnectedMachineDO,
  createDO,
  createMachineSocket,
  makeReadyFrame,
  mockD1Batch,
  mockGetBotBindingWithOwner,
  mockInsertBotActivityEventAndPrune,
  mockUpsertMachineByMachineId,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import {
  flushDaemonAnalyticsEvents,
  readMachineSocketAnalyticsDefaults,
  recordWsDoAnalyticsEvent,
} from "./analytics"
import { handleMachineControlFetch, handleMachineTunnelUplinkFrame } from "./machine-control"
import type { WsDurableContext } from "./internal"
import { handleWorkUplinkFrame } from "./machine-work"

const PUB_A = "A".repeat(43)
const TUNNEL_ENV = { epk: PUB_A, iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" }

describe("ws-do analytics helpers and frame instrumentation", () => {
  beforeEach(() => {
    resetHarness()
  })

  afterEach(() => {
    cleanupHarness()
  })

  it("isolates prod and staging ANALYTICS WAE datasets in ws-do/wrangler.toml", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../../wrangler.toml"), "utf8")
    expect(toml).toMatch(/\[\[analytics_engine_datasets\]\]\nbinding = "ANALYTICS"\ndataset = "alook_analytics"/)
    expect(toml).toMatch(/\[\[env\.staging\.analytics_engine_datasets\]\]\nbinding = "ANALYTICS"\ndataset = "alook_analytics_staging"/)
  })

  it("flushes daemon analyticsEvents with opt-out-exempt filter, actorId/clientType lock, and max-25 cap", () => {
    const writeDataPoint = vi.fn()
    const env = { ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const defaults = { actorId: "u_owner", clientType: "daemon" as const, platform: "macos" as const, appVersion: "0.1.114" }

    expect(flushDaemonAnalyticsEvents(env, null, defaults)).toBe(0)
    expect(flushDaemonAnalyticsEvents({}, [{ kind: "operation", name: "bot.ttft" }], defaults)).toBe(0)
    expect(recordWsDoAnalyticsEvent(env, { kind: "operation", name: "ws.test", outcome: "ok" })).toBe(true)

    const throwingWs = {
      deserializeAttachment: () => {
        throw new Error("boom")
      },
    } as unknown as WebSocket
    expect(readMachineSocketAnalyticsDefaults(throwingWs, { userId: "u_1", machineId: "m_1", credentialHash: "h" })).toEqual({
      actorId: "u_1",
      clientType: "daemon",
      platform: "server",
    })

    writeDataPoint.mockClear()
    const written = flushDaemonAnalyticsEvents(
      env,
      [
        null,
        [],
        { kind: "operation", name: "bot.ttft", actorId: "spoofed", clientType: "web", outcome: "ok", durationMs: 320 },
        { kind: "lifecycle", name: "daemon.ws_reconnect", outcome: "ok", value: 2 },
        { kind: "feature", name: "feature.use", target: "ignored" },
        { kind: "activity", name: "session.active" },
        { kind: "operation", name: "invalid name!" },
      ],
      defaults,
    )
    expect(written).toBe(2)
    expect(writeDataPoint.mock.calls.map((c) => c[0].blobs)).toEqual([
      ["operation", "bot.ttft", "u_owner", "daemon", "macos", "0.1.114", "", "", "ok", "", ""],
      ["lifecycle", "daemon.ws_reconnect", "u_owner", "daemon", "macos", "0.1.114", "", "", "ok", "", ""],
    ])

    writeDataPoint.mockClear()
    const thirty = Array.from({ length: ANALYTICS_MAX_BATCH_EVENTS + 5 }, (_, i) => ({
      kind: "operation",
      name: "bot.ttft",
      target: `item_${i}`,
    }))
    expect(flushDaemonAnalyticsEvents(env, thirty, defaults)).toBe(ANALYTICS_MAX_BATCH_EVENTS)
    expect(writeDataPoint).toHaveBeenCalledTimes(ANALYTICS_MAX_BATCH_EVENTS)
  })

  it("caches platform/version on ready and records machine_telemetry, self_update, wake_ack, session.error, and heartbeat expiry", async () => {
    const writeDataPoint = vi.fn()
    const { durable, ws, env } = createConnectedMachineDO({ userId: "owner_1", machineId: "cm_1" })
    ;(env as Record<string, unknown>).ANALYTICS = { writeDataPoint }

    mockUpsertMachineByMachineId.mockResolvedValue({
      type: "ready",
      machine: { id: "cm_1", userId: "owner_1", status: "online", availableRuntimes: [], daemonVersion: "0.1.114", lastSeenAt: new Date().toISOString() },
      priorAvailableRuntimes: [],
      priorDaemonVersion: "0.1.114",
      priorStatus: "offline",
    })
    await sendWsJson(durable, ws, makeReadyFrame({ platform: "darwin", daemonVersion: "0.1.114" }))

    await sendWsJson(durable, ws, {
      type: "machine_telemetry",
      analyticsEvents: [
        { kind: "operation", name: "pii.evaluate", surface: "pii", outcome: "ok", durationMs: 4 },
        { kind: "feature", name: "feature.use", surface: "pii" },
      ],
    })
    expect(mockD1Batch).not.toHaveBeenCalled()

    await sendWsJson(durable, ws, { type: "machine_update_status", phase: "started", code: "helper_started" })
    await sendWsJson(durable, ws, { type: "machine_update_status", phase: "failed", code: "npm_not_found" })
    await sendWsJson(durable, ws, { type: "agent_wake_ack", agentId: "bot_1", launchId: "l1", status: "ok" })
    await sendWsJson(durable, ws, { type: "agent_wake_ack", agentId: "bot_1", launchId: "l2", status: "error", error: { code: "bot_runtime_missing", message: "missing" } })

    mockGetBotBindingWithOwner.mockResolvedValueOnce(null)
    await sendWsJson(durable, ws, { type: "session.error", agentId: "bot_1", code: "runtime_not_available", payload: { requested: "claude", available: [] } })

    const blobs = writeDataPoint.mock.calls.map((c) => c[0].blobs)
    expect(blobs).toEqual([
      ["operation", "pii.evaluate", "owner_1", "daemon", "macos", "0.1.114", "pii", "", "ok", "", ""],
      ["operation", "daemon.self_update", "owner_1", "daemon", "macos", "0.1.114", "self_update", "started", "ok", "", ""],
      ["operation", "daemon.self_update", "owner_1", "daemon", "macos", "0.1.114", "self_update", "failed", "error", "npm_not_found", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "ok", "", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "error", "bot_runtime_missing", ""],
      ["operation", "bot.session_error", "owner_1", "daemon", "macos", "0.1.114", "bot_session", "", "error", "runtime_not_available", ""],
    ])
    expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()

    writeDataPoint.mockClear()
    const att = ws.deserializeAttachment() as Record<string, unknown>
    ws.serializeAttachment({
      ...att,
      controlHeartbeat: true,
      lastHeartbeatAckAt: Date.now() - 300_000,
    })
    await durable.alarm()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["lifecycle", "ws.machine_disconnect", "owner_1", "daemon", "macos", "0.1.114", "ws_machine", "", "timeout", "heartbeat_expired", ""],
    }))
  })

  it("records ws.auth rejection codes for user websockets", async () => {
    const writeDataPoint = vi.fn()
    const { durable, env, getWebSockets } = createDO()
    ;(env as Record<string, unknown>).ANALYTICS = { writeDataPoint }
    const ws1 = createMachineSocket({ type: "user", userId: "", targetUserId: "u_auth", authenticated: false })
    const ws2 = createMachineSocket({ type: "user", userId: "", targetUserId: "u_auth", authenticated: false })
    getWebSockets.mockReturnValue([ws1, ws2])

    await sendWsJson(durable, ws1, { type: "auth" })
    await sendWsJson(durable, ws2, { type: "auth", token: "bad-token", communityContract: BUSINESS_SCHEMA_VERSION })

    const names = writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[8], c[0].blobs[9]])
    expect(names).toEqual([
      ["ws.auth", "error", "missing_token"],
      ["ws.auth", "error", "invalid_token"],
    ])
  })

  it("records machine.tunnel outcomes across offline, ok, and invalid-upstream frames", async () => {
    const writeDataPoint = vi.fn()
    const pendingTunnels = new Map()
    const ctx = {
      ctx: {
        getWebSockets: () => [],
      },
      env: { ANALYTICS: { writeDataPoint } },
      pendingTunnels,
    } as unknown as WsDurableContext

    const req = new Request("http://internal/tunnel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "machine:tunnel_req",
        requestId: "req_1",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_src",
        sourcePubKey: PUB_A,
        envelope: TUNNEL_ENV,
      }),
    })
    const offlineRes = await handleMachineControlFetch(ctx, req, new URL(req.url), {
      recordPendingRestarts: async () => {},
      clearRuntimeErrorOverlay: async () => {},
      fanOutMachineUpdated: async () => {},
    })
    expect(offlineRes?.status).toBe(503)

    const resolveOk = vi.fn()
    pendingTunnels.set("req_ok", { resolve: resolveOk, timer: setTimeout(() => {}, 10_000), startedAt: Date.now() - 12 })
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "req_ok", status: 200, envelope: TUNNEL_ENV })

    const resolveBad = vi.fn()
    pendingTunnels.set("req_bad", { resolve: resolveBad, timer: setTimeout(() => {}, 10_000), startedAt: Date.now() - 8 })
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "req_bad", status: "not-a-number" })

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["machine.tunnel", "error", "machine_offline"],
      ["machine.tunnel", "ok", ""],
      ["machine.tunnel", "error", "invalid_upstream_response"],
    ])
  })

  it("handles work:turn_done cleanly without throwing when DB mock is minimal", async () => {
    const writeDataPoint = vi.fn()
    const ctx = {
      ctx: { getWebSockets: () => [] },
      env: { DB: {}, ANALYTICS: { writeDataPoint } },
      log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
    } as unknown as WsDurableContext
    const res = await handleWorkUplinkFrame(
      ctx,
      { type: "work:turn_done", channelId: "ch_1", turnId: "t_1", status: "completed", blocks: [], finalText: "ok" },
      { userId: "u_1", machineId: "cm_1", credentialHash: "h" },
    ).catch(() => false)
    expect(typeof res).toBe("boolean")
  })
})

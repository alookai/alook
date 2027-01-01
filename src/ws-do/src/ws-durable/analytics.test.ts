import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_PUBLIC_MAX_VALUE,
  DAEMON_INBOX_PULL_EVENT,
  DAEMON_MESSAGE_SEND_EVENT,
} from "@alook/shared/analytics"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import wsDoPkg from "../../package.json"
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
    expect(flushDaemonAnalyticsEvents({}, [{
      kind: "operation", name: "bot.ttft", surface: "bot_wake", target: "cold", outcome: "ok",
    }], defaults)).toBe(0)
    expect(recordWsDoAnalyticsEvent(env, { kind: "operation", name: "ws.test", outcome: "ok" })).toBe(true)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "ws.test", "", "api", "server", wsDoPkg.version, "", "", "ok", "", ""],
    }))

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
        {
          kind: "operation",
          name: "bot.ttft",
          surface: "bot_wake",
          target: "cold",
          actorId: "spoofed",
          clientType: "web",
          platform: "web",
          outcome: "ok",
          durationMs: 320,
        },
        { kind: "lifecycle", name: "daemon.ws_reconnect", outcome: "ok", value: 2 },
        {
          kind: "operation",
          name: "daemon.agent_turn",
          surface: "agy",
          target: "bot_turn",
          outcome: "ok",
          endReason: "usage_unavailable",
          durationMs: 410,
        },
        { kind: "operation", name: "daemon.agent_turn", surface: "agy", outcome: "ok", endReason: "raw_pii_text" },
        { kind: "operation", name: "bot.ttft", surface: "bot_wake", target: "cold", outcome: "ok", value: 1.5 },
        {
          kind: "operation",
          name: "bot.ttft",
          surface: "bot_wake",
          target: "cold",
          outcome: "ok",
          value: ANALYTICS_PUBLIC_MAX_VALUE + 1,
        },
        { kind: "feature", name: "feature.use", target: "ignored" },
        { kind: "activity", name: "session.active" },
        { kind: "operation", name: "invalid name!" },
        {
          kind: "operation",
          name: DAEMON_INBOX_PULL_EVENT,
          surface: "main",
          target: "cloud",
          outcome: "ok",
          durationMs: 38,
        },
        {
          kind: "operation",
          name: DAEMON_MESSAGE_SEND_EVENT,
          surface: "clone",
          target: "local",
          outcome: "error",
          errorCode: "channel_not_aligned",
          durationMs: 2,
        },
        {
          kind: "operation",
          name: DAEMON_MESSAGE_SEND_EVENT,
          surface: "main",
          target: "community",
          outcome: "error",
          errorCode: "raw_pii_leak",
        },
      ],
      defaults,
    )
    expect(written).toBe(5)
    expect(writeDataPoint.mock.calls.map((c) => c[0].blobs)).toEqual([
      ["operation", "bot.ttft", "u_owner", "daemon", "macos", "0.1.114", "bot_wake", "cold", "ok", "", ""],
      ["lifecycle", "daemon.ws_reconnect", "u_owner", "daemon", "macos", "0.1.114", "", "", "ok", "", ""],
      [
        "operation",
        "daemon.agent_turn",
        "u_owner",
        "daemon",
        "macos",
        "0.1.114",
        "agy",
        "bot_turn",
        "ok",
        "",
        "",
        "usage_unavailable",
      ],
      ["operation", DAEMON_INBOX_PULL_EVENT, "u_owner", "daemon", "macos", "0.1.114", "main", "cloud", "ok", "", ""],
      [
        "operation",
        DAEMON_MESSAGE_SEND_EVENT,
        "u_owner",
        "daemon",
        "macos",
        "0.1.114",
        "clone",
        "local",
        "error",
        "channel_not_aligned",
        "",
      ],
    ])
    expect(writeDataPoint.mock.calls[3]?.[0].doubles).toEqual([38, 1])
    expect(writeDataPoint.mock.calls[4]?.[0].doubles).toEqual([2, 1])

    writeDataPoint.mockClear()
    const thirty = Array.from({ length: ANALYTICS_MAX_BATCH_EVENTS + 5 }, (_, i) => ({
      kind: "operation",
      name: "bot.ttft",
      surface: i % 2 === 0 ? "bot_wake" : "local_clone",
      target: i % 2 === 0 ? "cold" : "warm",
      outcome: "ok",
    }))
    expect(flushDaemonAnalyticsEvents(env, thirty, defaults)).toBe(ANALYTICS_MAX_BATCH_EVENTS)
    expect(writeDataPoint).toHaveBeenCalledTimes(ANALYTICS_MAX_BATCH_EVENTS)
  })

  it("caches platform/version on ready and records machine_telemetry, self_update, wake_ack, session.error, and heartbeat expiry", async () => {
    const writeDataPoint = vi.fn()
    const { durable, ws, env } = createConnectedMachineDO({ userId: "owner_1", machineId: "cm_1" })
    env.ANALYTICS = { writeDataPoint } as unknown as AnalyticsEngineDataset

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
    await sendWsJson(durable, ws, { type: "agent_wake_ack", agentId: "bot_1", launchId: "l3", status: "error", error: { code: "BAD CODE!", message: "dirty" } })
    await sendWsJson(durable, ws, { type: "agent_wake_ack", agentId: "bot_1", launchId: "l4", status: "error", error: { code: "12345", message: "numeric" } })

    mockGetBotBindingWithOwner.mockResolvedValueOnce(null)
    await sendWsJson(durable, ws, { type: "session.error", agentId: "bot_1", code: "runtime_not_available", payload: { requested: "claude", available: [] } })

    const blobs = writeDataPoint.mock.calls.map((c) => c[0].blobs)
    expect(blobs).toEqual([
      ["operation", "pii.evaluate", "owner_1", "daemon", "macos", "0.1.114", "pii", "", "ok", "", ""],
      ["operation", "daemon.self_update", "owner_1", "daemon", "macos", "0.1.114", "self_update", "started", "ok", "", ""],
      ["operation", "daemon.self_update", "owner_1", "daemon", "macos", "0.1.114", "self_update", "failed", "error", "npm_not_found", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "ok", "", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "error", "bot_runtime_missing", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "error", "bad_code", ""],
      ["operation", "bot.wake_ack", "owner_1", "daemon", "macos", "0.1.114", "bot_wake", "", "error", "wake_error", ""],
      ["operation", "bot.session_error", "owner_1", "daemon", "macos", "0.1.114", "bot_session", "", "error", "runtime_not_available", ""],
    ])
    expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()

    writeDataPoint.mockClear()
    const att = ws.deserializeAttachment() as Record<string, unknown>
    ws.serializeAttachment({
      ...att,
      daemonVersion: "0.1.114-dev+invalid space very long version string",
      controlHeartbeat: true,
      lastHeartbeatAckAt: Date.now() - 300_000,
    })
    await durable.alarm()
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["lifecycle", "ws.machine_disconnect", "owner_1", "daemon", "macos", "", "ws_machine", "", "timeout", "heartbeat_expired", ""],
    }))
  })

  it("records ws.auth rejection codes for user websockets", async () => {
    const writeDataPoint = vi.fn()
    const { durable, env, getWebSockets } = createDO()
    env.ANALYTICS = { writeDataPoint } as unknown as AnalyticsEngineDataset
    const ws1 = createMachineSocket({ type: "user", userId: "", targetUserId: "u_auth", authenticated: false })
    const ws2 = createMachineSocket({ type: "user", userId: "", targetUserId: "u_auth", authenticated: false })
    getWebSockets.mockReturnValue([ws1, ws2])

    await sendWsJson(durable, ws1, { type: "auth" }, { allowInvalid: true })
    await sendWsJson(durable, ws2, { type: "auth", token: "bad-token", communityContract: BUSINESS_SCHEMA_VERSION })

    const names = writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[5], c[0].blobs[8], c[0].blobs[9]])
    expect(names).toEqual([
      ["ws.auth", wsDoPkg.version, "error", "missing_token"],
      ["ws.auth", wsDoPkg.version, "error", "invalid_token"],
    ])
  })

  it("records machine.tunnel outcomes across offline, ok, invalid-upstream, and dirty error codes", async () => {
    const writeDataPoint = vi.fn()
    const pendingTunnels = new Map()
    const sockets: WebSocket[] = []
    const ctx = {
      ctx: {
        getWebSockets: () => sockets,
      },
      env: { ANALYTICS: { writeDataPoint } },
      pendingTunnels,
    } as unknown as WsDurableContext
    const hooks = {
      recordPendingRestarts: async () => {},
      clearRuntimeErrorOverlay: async () => {},
      fanOutMachineUpdated: async () => {},
    }
    const makeTunnelReq = (requestId: string) =>
      new Request("http://internal/tunnel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "machine:tunnel_req",
          requestId,
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_src",
          sourcePubKey: PUB_A,
          envelope: TUNNEL_ENV,
        }),
      })

    const offlineReq = makeTunnelReq("req_offline")
    const offlineRes = await handleMachineControlFetch(ctx, offlineReq, new URL(offlineReq.url), hooks)
    expect(offlineRes?.status).toBe(503)

    const liveWs = createMachineSocket({
      type: "community-machine",
      machineId: "cm_1",
      userId: "u_1",
      authenticated: true,
      remoteComputer: true,
    })
    sockets.push(liveWs as unknown as WebSocket)

    const okReq = makeTunnelReq("req_ok")
    const okPromise = handleMachineControlFetch(ctx, okReq, new URL(okReq.url), hooks)
    await vi.waitFor(() => expect(pendingTunnels.has("req_ok")).toBe(true))
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "req_ok", status: 200, envelope: TUNNEL_ENV })
    expect((await okPromise)?.status).toBe(200)

    const badReq = makeTunnelReq("req_bad")
    const badPromise = handleMachineControlFetch(ctx, badReq, new URL(badReq.url), hooks)
    await vi.waitFor(() => expect(pendingTunnels.has("req_bad")).toBe(true))
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "req_bad", status: "not-a-number" })
    expect((await badPromise)?.status).toBe(502)

    const dirtyReq = makeTunnelReq("req_dirty")
    const dirtyPromise = handleMachineControlFetch(ctx, dirtyReq, new URL(dirtyReq.url), hooks)
    await vi.waitFor(() => expect(pendingTunnels.has("req_dirty")).toBe(true))
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "req_dirty", status: 500, error: "boom", code: "12345" })
    expect((await dirtyPromise)?.status).toBe(500)

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[5], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["machine.tunnel", wsDoPkg.version, "error", "machine_offline"],
      ["machine.tunnel", wsDoPkg.version, "ok", ""],
      ["machine.tunnel", wsDoPkg.version, "error", "invalid_upstream_response"],
      ["machine.tunnel", wsDoPkg.version, "error", "http_500"],
    ])
  })
})

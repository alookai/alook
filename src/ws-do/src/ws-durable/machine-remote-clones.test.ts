import { describe, expect, it, vi, beforeEach } from "vitest"
import { CONTROL_HEARTBEAT_CAPABILITY, REMOTE_CLONES_CAPABILITY, type MachineTunnelResFrame } from "@alook/shared"

const mockGetBotOwnedBy = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockGetActiveDoNamesForMachine = vi.fn()
const mockTransitionEpoch = vi.fn()
const mockReconcile = vi.fn(async () => [])
const mockListBotsForMachine = vi.fn(async () => [])

vi.mock("@alook/shared/db", () => ({
  createDb: () => ({}),
  withD1Retry: (fn: () => Promise<unknown>) => fn(),
  queries: {
    communityBot: {
      getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      listBotsForMachine: (...args: unknown[]) => mockListBotsForMachine(...args),
    },
    communityMachine: {
      getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
      getActiveDoNamesForMachine: (...args: unknown[]) => mockGetActiveDoNamesForMachine(...args),
      reconcileBotActivityFromRunningAgents: (...args: unknown[]) => mockReconcile(...args),
      toSummary: (row: unknown) => row,
    },
    communityMachineSession: {
      transitionMachineSessionEpoch: (...args: unknown[]) => mockTransitionEpoch(...args),
    },
  },
}))

import { handleMachineTunnel } from "../routes/community-machine-lifecycle"
import { clearPendingTunnels, handleMachineControlFetch, handleMachineTunnelUplinkFrame } from "./machine-control"
import { clearLocalMachineLifecycle } from "./machine-lifecycle"
import { handleReadyFrame } from "./machine-ready"
import { handleWebSocketError } from "./user-auth"

const PUB_A = "A".repeat(43)
const PUB_B = "B".repeat(43)
const ENV = { epk: PUB_A, iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" }

function makeSocket(attachment: Record<string, unknown>) {
  const sent: unknown[] = []
  let state = { ...attachment }
  return {
    sent,
    deserializeAttachment: () => state,
    serializeAttachment: (next: Record<string, unknown>) => { state = next },
    send: vi.fn((data: string) => { sent.push(JSON.parse(data)) }),
    close: vi.fn(),
  }
}

function makeContext(sockets: ReturnType<typeof makeSocket>[], stubFetch?: (req: Request) => Promise<Response>) {
  const pendingTunnels = new Map<string, { resolve: (res: MachineTunnelResFrame) => void; timer: ReturnType<typeof setTimeout> }>()
  return {
    ctx: {
      getWebSockets: () => sockets,
      storage: { get: vi.fn(), put: vi.fn(), delete: vi.fn(), getAlarm: vi.fn(), setAlarm: vi.fn() },
    },
    env: {
      DB: {},
      WS_DO: {
        idFromName: (n: string) => n,
        get: () => ({ fetch: stubFetch ?? (async () => Response.json({ type: "machine:tunnel_res", requestId: "w_1", status: 200, envelope: ENV })) }),
      },
    },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    pendingTunnels,
  } as any
}

const hooks = { recordPendingRestarts: vi.fn(), clearRuntimeErrorOverlay: vi.fn(), fanOutMachineUpdated: vi.fn() }

describe("ws-do bidirectional E2EE machine tunnel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetActiveDoNamesForMachine.mockResolvedValue(["do_A"])
    mockGetMachineByIdForUser.mockImplementation(async (_db: unknown, _owner: string, id: string) =>
      id === "cm_A"
        ? { id: "cm_A", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A, hostFingerprint: "a".repeat(64) }) }
        : { id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_B, hostFingerprint: "b".repeat(64) }) },
    )
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", isActive: true, allowRemoteMachines: true, machineId: "cm_A" })
  })

  it("gates POST /tunnel on remoteClones capability (409), offline (503), concurrency cap (64), duplicate id (409), close fast-fail, and roundtrips", async () => {
    const makeReq = (requestId: string) => new Request("http://internal/tunnel", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "machine:tunnel_req", requestId, kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: PUB_A, envelope: ENV }),
    })

    const oldWs = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true, remoteClones: false })
    expect((await handleMachineControlFetch(makeContext([oldWs]), makeReq("r1"), new URL("http://internal/tunnel"), hooks))?.status).toBe(409)
    expect((await handleMachineControlFetch(makeContext([]), makeReq("r2"), new URL("http://internal/tunnel"), hooks))?.status).toBe(503)

    const ws = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true, remoteClones: true })
    const ctx = makeContext([ws])
    const p1 = handleMachineControlFetch(ctx, makeReq("r_ok"), new URL("http://internal/tunnel"), hooks)
    await new Promise((r) => setTimeout(r, 10))
    // Duplicate requestId rejected 409
    expect((await handleMachineControlFetch(ctx, makeReq("r_ok"), new URL("http://internal/tunnel"), hooks))?.status).toBe(409)
    await handleMachineTunnelUplinkFrame(ctx, { type: "machine:tunnel_res", requestId: "r_ok", status: 200, envelope: ENV }, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    const rOk = await p1
    expect(rOk?.status).toBe(200)
    await expect(rOk?.json()).resolves.toMatchObject({ status: 200, envelope: ENV })

    // Close fast-fail via clearLocalMachineLifecycle and unconditional /force-close (no stored identity)
    const pClose = handleMachineControlFetch(ctx, makeReq("r_close"), new URL("http://internal/tunnel"), hooks)
    await new Promise((r) => setTimeout(r, 10))
    await clearLocalMachineLifecycle(ctx)
    expect((await pClose)?.status).toBe(503)

    const pForce = handleMachineControlFetch(ctx, makeReq("r_force"), new URL("http://internal/tunnel"), hooks)
    await new Promise((r) => setTimeout(r, 10))
    ctx.ctx.storage.get.mockResolvedValueOnce(undefined)
    await handleMachineControlFetch(ctx, new Request("http://internal/force-close", { method: "POST" }), new URL("http://internal/force-close"), hooks)
    expect((await pForce)?.status).toBe(503)

    // Concurrency cap (64)
    for (let i = 0; i < 64; i++) ctx.pendingTunnels.set(`cap_${i}`, { resolve: vi.fn(), timer: setTimeout(() => {}, 60_000) })
    expect((await handleMachineControlFetch(ctx, makeReq("r_over"), new URL("http://internal/tunnel"), hooks))?.status).toBe(503)
    clearPendingTunnels(ctx)
  })

  it("handleMachineTunnel skips MACHINE_OFFLINE/UPGRADE_REQUIRED but returns non-offline 503 and E2EE_KEY_MISMATCH 409 immediately", async () => {
    mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do_1", "do_2"])
    let call = 0
    const makeEnv = (firstRes: Response) => ({
      DB: {},
      WS_DO: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async () => {
            call++
            return call === 1 ? firstRes : Response.json({ status: 200 })
          },
        }),
      },
    }) as any
    const res = await handleMachineTunnel({
      request: new Request("http://internal/community-machine/by-id/cm_B/tunnel", { method: "POST", body: "{}" }),
      env: makeEnv(Response.json({ error: "busy", code: "TOO_MANY_CONCURRENT_REQUESTS" }, { status: 503 })),
      url: new URL("http://internal/community-machine/by-id/cm_B/tunnel"),
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    })
    expect(res?.status).toBe(503)
    await expect(res?.json()).resolves.toMatchObject({ code: "TOO_MANY_CONCURRENT_REQUESTS" })
    expect(call).toBe(1)

    // 409 E2EE_KEY_MISMATCH must return immediately without polling do_2
    call = 0
    mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do_1", "do_2"])
    const keyMismatch = await handleMachineTunnel({
      request: new Request("http://internal/community-machine/by-id/cm_B/tunnel", { method: "POST", body: "{}" }),
      env: makeEnv(Response.json({ error: "key mismatch", code: "E2EE_KEY_MISMATCH" }, { status: 409 })),
      url: new URL("http://internal/community-machine/by-id/cm_B/tunnel"),
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    })
    expect(keyMismatch?.status).toBe(409)
    await expect(keyMismatch?.json()).resolves.toMatchObject({ code: "E2EE_KEY_MISMATCH" })
    expect(call).toBe(1)

    // TimeoutError from stub.fetch immediately returns 504 TUNNEL_TIMEOUT without falling through to do_2 or 503
    let timeoutCalls = 0
    mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do_1", "do_2"])
    const timeoutRes = await handleMachineTunnel({
      request: new Request("http://internal/community-machine/by-id/cm_B/tunnel", { method: "POST", body: "{}" }),
      env: {
        DB: {},
        WS_DO: {
          idFromName: (n: string) => n,
          get: () => ({
            fetch: vi.fn(async () => {
              timeoutCalls++
              const err = new Error("timed out")
              err.name = "TimeoutError"
              throw err
            }),
          }),
        },
      } as any,
      url: new URL("http://internal/community-machine/by-id/cm_B/tunnel"),
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    })
    expect(timeoutRes?.status).toBe(504)
    await expect(timeoutRes?.json()).resolves.toMatchObject({ code: "TUNNEL_TIMEOUT" })
    expect(timeoutCalls).toBe(1)
  })

  it("enforces owner isolation, allowRemoteMachines, teardown push, and sourcePubKey match on uplink wake", async () => {
    const ws = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true, remoteClones: true })
    const wakeFrame = { type: "machine:tunnel_req", requestId: "w_1", kind: "wake", agentId: "bot_1", sourceMachineId: "cm_B", sourcePubKey: PUB_B, envelope: ENV }

    // Cross-owner / disabled -> 403 + teardown_remote pushed back
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, allowRemoteMachines: false, machineId: "cm_A" })
    await handleMachineTunnelUplinkFrame(makeContext([ws]), wakeFrame, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(ws.sent[0]).toMatchObject({ type: "local_clones:teardown_remote", agentId: "bot_1" })
    expect(ws.sent[1]).toMatchObject({ type: "machine:tunnel_res", requestId: "w_1", status: 403, code: "REMOTE_MACHINES_DISABLED" })

    // sourcePubKey mismatch -> 409 E2EE_KEY_MISMATCH
    ws.sent.length = 0
    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A }) })
    await handleMachineTunnelUplinkFrame(makeContext([ws]), wakeFrame, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(ws.sent[0]).toMatchObject({ type: "machine:tunnel_res", requestId: "w_1", status: 409, code: "E2EE_KEY_MISMATCH" })

    // Same physical host -> teardown_remote + 400 SAME_HOST_FORBIDDEN + hint
    ws.sent.length = 0
    mockGetMachineByIdForUser.mockImplementationOnce(async () => ({ id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_B, hostFingerprint: "a".repeat(64) }) }))
      .mockImplementationOnce(async () => ({ id: "cm_A", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A, hostFingerprint: "a".repeat(64) }) }))
    await handleMachineTunnelUplinkFrame(makeContext([ws]), wakeFrame, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(ws.sent[0]).toMatchObject({ type: "local_clones:teardown_remote", agentId: "bot_1" })
    expect(ws.sent[1]).toMatchObject({
      type: "machine:tunnel_res",
      requestId: "w_1",
      status: 400,
      code: "SAME_HOST_FORBIDDEN",
      hint: "This machine is on the same physical computer as you — it's the same as your local clones. Use your local group chat (/.local/clones without --machine) instead.",
    })

    // Machine A 409 E2EE_KEY_MISMATCH must NOT attach unauthenticated targetPubKey auto-overrides
    ws.sent.length = 0
    const mismatchStub = vi.fn(async () => Response.json({ type: "machine:tunnel_res", requestId: "w_1", status: 409, code: "E2EE_KEY_MISMATCH", error: "mismatch" }))
    await handleMachineTunnelUplinkFrame(makeContext([ws], mismatchStub), wakeFrame, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(ws.sent[0]).toMatchObject({ type: "machine:tunnel_res", requestId: "w_1", status: 409, code: "E2EE_KEY_MISMATCH" })
    expect(ws.sent[0]).not.toHaveProperty("targetPubKey")

    // Happy path forwards to Machine A DO /tunnel and returns response to Machine B
    ws.sent.length = 0
    const stubFetch = vi.fn(async () => Response.json({ type: "machine:tunnel_res", requestId: "w_1", status: 200, envelope: ENV }))
    await handleMachineTunnelUplinkFrame(makeContext([ws], stubFetch), wakeFrame, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(stubFetch).toHaveBeenCalledTimes(1)
    expect(ws.sent[0]).toMatchObject({ type: "machine:tunnel_res", requestId: "w_1", status: 200, envelope: ENV })
  })

  it("persists ready.e2eePubKey and ready.hostFingerprint in community_machine.metadata via transitionMachineSessionEpoch", async () => {
    const ws = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true })
    const ctx = makeContext([ws])
    ctx.ctx.storage.get.mockResolvedValue({ userId: "owner_1", machineId: "cm_B", credentialHash: "h" })
    mockTransitionEpoch.mockResolvedValueOnce({
      type: "transitioned",
      machine: { id: "cm_B", status: "online", availableRuntimes: [] },
      priorAvailableRuntimes: [], priorDaemonVersion: "1.0.0", priorStatus: "online",
    })
    const fp = "f".repeat(64)
    await handleReadyFrame(ctx, {
      type: "ready", runtimeReport: [], capabilities: [CONTROL_HEARTBEAT_CAPABILITY, REMOTE_CLONES_CAPABILITY],
      runningAgents: [], e2eePubKey: PUB_B, hostFingerprint: fp,
    }, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws as any)
    expect(mockTransitionEpoch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: "ready",
      metadata: expect.objectContaining({ metadata: JSON.stringify({ e2eePubKey: PUB_B, hostFingerprint: fp }) }),
    }))
  })

  it("fast-fails pendingTunnels on stale_epoch ready rejection and webSocketError", async () => {
    const ws1 = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true, remoteClones: true })
    const ctx1 = makeContext([ws1])
    const p1 = handleMachineControlFetch(ctx1, new Request("http://internal/tunnel", {
      method: "POST",
      body: JSON.stringify({ type: "machine:tunnel_req", requestId: "stale_req", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: PUB_A, envelope: ENV }),
    }), new URL("http://internal/tunnel"))
    await new Promise((r) => setTimeout(r, 10))
    mockTransitionEpoch.mockResolvedValueOnce({ type: "stale_epoch" })
    await handleReadyFrame(ctx1, {
      type: "ready", runtimeReport: [], capabilities: [CONTROL_HEARTBEAT_CAPABILITY, REMOTE_CLONES_CAPABILITY],
      runningAgents: [], e2eePubKey: PUB_B,
    }, { userId: "owner_1", machineId: "cm_B", credentialHash: "h" }, ws1 as any)
    expect((await p1)!.status).toBe(503)

    const ws2 = makeSocket({ type: "community-machine", machineId: "cm_B", userId: "owner_1", authenticated: true, remoteClones: true })
    const ctx2 = makeContext([ws2])
    const p2 = handleMachineControlFetch(ctx2, new Request("http://internal/tunnel", {
      method: "POST",
      body: JSON.stringify({ type: "machine:tunnel_req", requestId: "err_req", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: PUB_A, envelope: ENV }),
    }), new URL("http://internal/tunnel"))
    await new Promise((r) => setTimeout(r, 10))
    await handleWebSocketError(ctx2, ws2 as any, new Error("socket boom"))
    expect((await p2)!.status).toBe(503)
  })
})

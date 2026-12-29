import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerCommand, LocalTriggerResultFrame } from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const mocks = vi.hoisted(() => ({ bot: vi.fn(), epoch: vi.fn() }))

vi.mock("@alook/shared/db", async (original) => ({
  ...(await original<typeof import("@alook/shared/db")>()),
  createDb: () => ({}),
  queries: {
    communityBot: { getBotOwnedBy: mocks.bot },
    communityMachineSession: { transitionMachineSessionEpoch: mocks.epoch },
  },
}))

import { clearPendingTunnels, handleMachineControlFetch, type MachineControlHooks } from "./machine-control"
import { handleCommunityMachineMessage } from "./machine-frames"
import { waitForEmailConnect } from "./machine-im"
import { handleLocalTriggersResultFrame, waitForLocalTriggers } from "./machine-local-triggers"
import { failAllMachineRpcWaiters } from "./machine-rpc-waiter"

const identity: CommunityMachineIdentity = { userId: "owner", machineId: "machine-1", credentialHash: "synthetic-hash" }
const makeCtx = () =>
  ({ env: { DB: {} }, log: { warn: vi.fn() }, ctx: { storage: {} } }) as unknown as WsDurableContext
const context = makeCtx()
const command: LocalTriggerCommand = {
  type: "local_triggers:manage",
  botId: "bot-1",
  requestId: "lt_req_1",
  operation: { action: "list" },
}
const okFrame: LocalTriggerResultFrame = {
  type: "local_triggers_result",
  botId: "bot-1",
  requestId: "lt_req_1",
  result: { status: "complete", triggers: [] },
}

describe("machine local triggers sync RPC", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.bot.mockResolvedValue({ machineId: "machine-1" })
    mocks.epoch.mockResolvedValue({ type: "transitioned" })
  })

  it("ignores unrelated frames and returns offline/unsupported immediately when dispatch sends 0", async () => {
    expect(await handleLocalTriggersResultFrame(context, null, identity)).toBe(false)
    expect(await handleLocalTriggersResultFrame(context, { type: "pii_result" }, identity)).toBe(false)
    await expect(waitForLocalTriggers(context, command, () => ({ sent: 0, unsupported: 0 }))).resolves.toEqual({
      ok: false,
      code: "machine_offline",
    })
    await expect(waitForLocalTriggers(context, command, () => ({ sent: 0, unsupported: 1 }))).resolves.toEqual({
      ok: false,
      code: "unsupported",
    })
  })

  it("resolves verified result frames and drops invalid, mismatched, stale-epoch, or DB-error frames", async () => {
    const waiting = waitForLocalTriggers(context, command, () => ({ sent: 1, unsupported: 0 }), 5_000)
    expect(await handleLocalTriggersResultFrame(context, okFrame, identity)).toBe(true)
    await expect(waiting).resolves.toEqual({ ok: true, frame: okFrame })
    expect(mocks.bot).toHaveBeenCalledWith({}, "bot-1", "owner")
    expect(mocks.epoch).toHaveBeenCalledWith({}, { type: "renew", epoch: identity })

    expect(await handleLocalTriggersResultFrame(context, { ...okFrame, requestId: "" }, identity)).toBe(true)
    const timed = waitForLocalTriggers(
      context,
      { ...command, requestId: "lt_req_to" },
      () => ({ sent: 1, unsupported: 0 }),
      40,
    )
    const frameTo = { ...okFrame, requestId: "lt_req_to" }

    mocks.bot.mockResolvedValueOnce({ machineId: "other-machine" })
    expect(await handleLocalTriggersResultFrame(context, frameTo, identity)).toBe(true)
    mocks.bot.mockResolvedValueOnce({ machineId: "machine-1" })
    mocks.epoch.mockResolvedValueOnce({ type: "stale_epoch" })
    expect(await handleLocalTriggersResultFrame(context, frameTo, identity)).toBe(true)
    mocks.bot.mockRejectedValueOnce(new Error("db down"))
    expect(await handleLocalTriggersResultFrame(context, frameTo, identity)).toBe(true)
    expect(context.log.warn).toHaveBeenCalledWith("local triggers result frame unavailable", { machineId: "machine-1" })
    await expect(timed).resolves.toEqual({ ok: false, code: "timeout" })
  })

  it("routes POST /local-triggers through machine-control and local_triggers_result via machine-frames", async () => {
    const sent: string[] = []
    const ws = {
      readyState: 1,
      send: vi.fn((payload: string) => { sent.push(payload) }),
      deserializeAttachment: () => ({
        type: "community-machine",
        authenticated: true,
        localTriggers: true,
        ...identity,
      }),
    }
    const ctrlCtx = {
      env: { DB: {} },
      log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      ctx: { getWebSockets: () => [ws], storage: { get: vi.fn(async () => identity) } },
    } as unknown as WsDurableContext
    const ctrlHooks = {} as MachineControlHooks

    const badReq = new Request("https://do.internal/local-triggers", {
      method: "POST",
      body: JSON.stringify({ type: "bad" }),
    })
    expect((await handleMachineControlFetch(ctrlCtx, badReq, new URL(badReq.url), ctrlHooks))?.status).toBe(400)

    const goodReq = new Request("https://do.internal/local-triggers", { method: "POST", body: JSON.stringify(command) })
    const pendingRes = handleMachineControlFetch(ctrlCtx, goodReq, new URL(goodReq.url), ctrlHooks)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(JSON.parse(sent[0]!)).toEqual(command)

    await handleCommunityMachineMessage(ctrlCtx, ws as unknown as WebSocket, okFrame, {} as never)
    const res = await pendingRes
    expect(res?.status).toBe(200)
    await expect(res?.json()).resolves.toEqual({ ok: true, frame: okFrame })
  })

  it("isolates RPC waiters per DO instance and fast-fails only the disconnecting DO", async () => {
    const ctxA = makeCtx()
    const ctxB = makeCtx()
    const dup = { ...command, requestId: "lt_dup" }
    const first = waitForLocalTriggers(ctxB, dup, () => ({ sent: 1, unsupported: 0 }), 12_000)
    const secondB = waitForLocalTriggers(ctxB, dup, () => ({ sent: 1, unsupported: 0 }), 12_000)
    const emailB = waitForEmailConnect(
      ctxB,
      {
        type: "email:connect",
        botId: "bot-1",
        triggerId: "trg-1",
        requestId: "em-1",
        provider: "gmail",
        accountEmail: "bot@example.com",
        appPassword: "pass",
      },
      () => ({ sent: 1, unsupported: 0 }),
    )
    const aliveA = waitForLocalTriggers(ctxA, command, () => ({ sent: 1, unsupported: 0 }), 12_000)
    await expect(first).resolves.toEqual({ ok: false, code: "timeout" })

    // Disconnect on DO B must fail DO B's waiters without disturbing DO A in the same isolate.
    clearPendingTunnels(ctxB)
    await expect(secondB).resolves.toEqual({ ok: false, code: "machine_offline" })
    await expect(emailB).resolves.toEqual({ ok: false, code: "machine_offline" })

    expect(await handleLocalTriggersResultFrame(ctxA, okFrame, identity)).toBe(true)
    await expect(aliveA).resolves.toEqual({ ok: true, frame: okFrame })
    failAllMachineRpcWaiters(ctxA)
  })
})

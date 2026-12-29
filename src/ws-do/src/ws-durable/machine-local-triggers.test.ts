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

import {
  handleLocalTriggersResultFrame,
  waitForLocalTriggers,
} from "./machine-local-triggers"

const identity: CommunityMachineIdentity = {
  userId: "owner",
  machineId: "machine-1",
  credentialHash: "synthetic-hash",
}
const context = {
  env: { DB: {} },
  log: { warn: vi.fn() },
} as unknown as WsDurableContext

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

  it("returns false for unrelated frames", async () => {
    expect(await handleLocalTriggersResultFrame(context, null, identity)).toBe(false)
    expect(await handleLocalTriggersResultFrame(context, { type: "pii_result" }, identity)).toBe(false)
  })

  it("returns machine_offline or unsupported immediately when dispatch sends 0", async () => {
    await expect(
      waitForLocalTriggers(command, () => ({ sent: 0, unsupported: 0 })),
    ).resolves.toEqual({ ok: false, code: "machine_offline" })

    await expect(
      waitForLocalTriggers(command, () => ({ sent: 0, unsupported: 1 })),
    ).resolves.toEqual({ ok: false, code: "unsupported" })
  })

  it("resolves pending waiter once a verified local_triggers_result frame arrives", async () => {
    const waiting = waitForLocalTriggers(command, () => ({ sent: 1, unsupported: 0 }), 5_000)
    expect(await handleLocalTriggersResultFrame(context, okFrame, identity)).toBe(true)
    await expect(waiting).resolves.toEqual({ ok: true, frame: okFrame })
    expect(mocks.bot).toHaveBeenCalledWith({}, "bot-1", "owner")
    expect(mocks.epoch).toHaveBeenCalledWith({}, { type: "renew", epoch: identity })
  })

  it("ignores invalid frames, mismatched bot bindings, stale epochs, and logs cleanly on DB errors", async () => {
    expect(await handleLocalTriggersResultFrame(context, { ...okFrame, requestId: "" }, identity)).toBe(true)
    expect(mocks.bot).not.toHaveBeenCalled()

    const waiting = waitForLocalTriggers(
      { ...command, requestId: "lt_req_timeout" },
      () => ({ sent: 1, unsupported: 0 }),
      40,
    )

    mocks.bot.mockResolvedValueOnce({ machineId: "other-machine" })
    expect(
      await handleLocalTriggersResultFrame(
        context,
        { ...okFrame, requestId: "lt_req_timeout" },
        identity,
      ),
    ).toBe(true)

    mocks.bot.mockResolvedValueOnce({ machineId: "machine-1" })
    mocks.epoch.mockResolvedValueOnce({ type: "stale_epoch" })
    expect(
      await handleLocalTriggersResultFrame(
        context,
        { ...okFrame, requestId: "lt_req_timeout" },
        identity,
      ),
    ).toBe(true)

    mocks.bot.mockRejectedValueOnce(new Error("db down"))
    expect(
      await handleLocalTriggersResultFrame(
        context,
        { ...okFrame, requestId: "lt_req_timeout" },
        identity,
      ),
    ).toBe(true)
    expect(context.log.warn).toHaveBeenCalledWith("local triggers result frame unavailable", {
      machineId: "machine-1",
    })

    await expect(waiting).resolves.toEqual({ ok: false, code: "timeout" })
  })
})

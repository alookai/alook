import { COMMUNITY_BROWSER_EVENT_MAX_BYTES, encodeCommunityBrowserEvent } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const mocks = vi.hoisted(() => ({ epoch: vi.fn(), notify: vi.fn(), encodeOverride: null as null | ((e: unknown) => { ok: boolean }) }))
vi.mock("@alook/shared", async (original) => {
  const actual = await original<typeof import("@alook/shared")>()
  return {
    ...actual,
    encodeCommunityBrowserEvent: (event: unknown) =>
      mocks.encodeOverride ? mocks.encodeOverride(event) : actual.encodeCommunityBrowserEvent(event),
  }
})
vi.mock("@alook/shared/db", async (original) => ({
  ...(await original<typeof import("@alook/shared/db")>()),
  createDb: () => ({}),
  queries: { communityMachineSession: { transitionMachineSessionEpoch: mocks.epoch } },
}))
vi.mock("./presence-typing", () => ({ notifyUserDO: mocks.notify }))

import { handleAccountsResultFrame } from "./machine-accounts"

const identity: CommunityMachineIdentity = {
  userId: "owner_1",
  machineId: "mach_1",
  credentialHash: "synthetic-hash",
}
const context = { env: { DB: {} }, log: { warn: vi.fn() } } as unknown as WsDurableContext
const snapshot = {
  revision: 2,
  pools: [
    {
      poolId: "claude" as const,
      activeAccountId: "acct_1",
      autoSwitchEnabled: true,
      switchThresholdPercent: 10,
      accounts: [{ id: "acct_1", label: "Work", isDefault: true, order: 0, status: "ready" as const }],
    },
  ],
}
const solicitedFrame = {
  type: "accounts_result",
  requestId: "req_1",
  snapshot,
}

describe("machine accounts_result uplink", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.encodeOverride = null
    mocks.epoch.mockResolvedValue({ type: "transitioned" })
  })

  it("ignores non-accounts_result frames", async () => {
    expect(await handleAccountsResultFrame(context, { type: "other" }, identity)).toBe(false)
    expect(await handleAccountsResultFrame(context, null, identity)).toBe(false)
    expect(mocks.epoch).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("renews epoch, preserves email, strips unknown N+1 fields, and relays solicited result to owner", async () => {
    const nPlus1Frame = {
      ...solicitedFrame,
      futureTopField: "strip-me",
      snapshot: {
        ...snapshot,
        futureSnapField: 123,
        pools: [
          {
            ...snapshot.pools[0]!,
            futurePoolField: true,
            accounts: [
              {
                ...snapshot.pools[0]!.accounts[0]!,
                email: "owner@example.com",
                accessToken: "must-strip",
                futureSummaryField: "strip-me",
              },
            ],
          },
        ],
      },
    }
    expect(await handleAccountsResultFrame(context, nPlus1Frame, identity)).toBe(true)
    expect(mocks.epoch).toHaveBeenCalledWith({}, { type: "renew", epoch: identity })
    expect(mocks.notify).toHaveBeenCalledWith(context, "owner_1", {
      type: "community:machine_accounts",
      machineId: "mach_1",
      requestId: "req_1",
      snapshot: {
        ...snapshot,
        pools: [
          {
            ...snapshot.pools[0]!,
            accounts: [{ ...snapshot.pools[0]!.accounts[0]!, email: "owner@example.com" }],
          },
        ],
      },
    })
  })

  it("relays unsolicited pushes without requestId (e.g. auto_switched event) across all 5 pools including devin and opencode", async () => {
    const fivePoolSnapshot = {
      revision: 5,
      pools: (["claude", "codex", "agy", "devin", "opencode"] as const).map((poolId) => ({
        poolId,
        activeAccountId: poolId === "devin" ? "acct_2" : "acct_1",
        autoSwitchEnabled: true,
        switchThresholdPercent: 10,
        accounts: [{ id: "acct_1", label: "Default", isDefault: true, order: 0, status: "ready" as const }],
      })),
    }
    const unsolicited = {
      type: "accounts_result",
      snapshot: fivePoolSnapshot,
      event: {
        kind: "auto_switched",
        poolId: "devin",
        fromAccountId: "acct_1",
        toAccountId: "acct_2",
        reason: "rate_limited",
      },
    }
    expect(await handleAccountsResultFrame(context, unsolicited, identity)).toBe(true)
    expect(mocks.notify).toHaveBeenCalledWith(context, "owner_1", {
      type: "community:machine_accounts",
      machineId: "mach_1",
      snapshot: fivePoolSnapshot,
      event: unsolicited.event,
    })
    expect(mocks.notify.mock.calls[0]![2]).not.toHaveProperty("requestId")
  })

  it("degrades oversized >64 KiB snapshots by stripping quota details instead of silently dropping the reply", async () => {
    const fatQuota = {
      status: "available" as const,
      sourceEpoch: "A".repeat(22),
      planName: "P".repeat(60),
      freshForSeconds: 300,
      limits: Array.from({ length: 8 }, (_, idx) => ({
        bucket: {
          limitId: `limit-${idx}-${"x".repeat(40)}`,
          product: { kind: "reported" as const, id: `prod-${idx}`, displayName: "D".repeat(50) },
          model: { kind: "reported" as const, id: `model-${idx}-${"m".repeat(40)}` },
          window: { kind: "rolling" as const, durationSeconds: 3600 * (idx + 1), displayName: "W".repeat(50) },
        },
        usedPercent: 50,
        resetsAt: "2026-12-22T12:00:00.000Z",
      })),
    }
    const oversizedSnapshot = {
      revision: 9,
      pools: (["claude", "codex", "agy"] as const).map((poolId) => ({
        poolId,
        activeAccountId: "acct_0",
        autoSwitchEnabled: true,
        switchThresholdPercent: 10,
        accounts: Array.from({ length: 20 }, (_, i) => ({
          id: `acct_${i}`,
          label: `Account ${i}`,
          email: `acct${i}@example.com`,
          isDefault: i === 0,
          order: i,
          status: "ready" as const,
          quota: fatQuota,
        })),
      })),
    }
    const fullCheck = encodeCommunityBrowserEvent({
      type: "community:machine_accounts",
      machineId: "mach_1",
      requestId: "req_big",
      snapshot: oversizedSnapshot,
    })
    expect(fullCheck).toMatchObject({ ok: false, reason: "oversized" })

    expect(
      await handleAccountsResultFrame(
        context,
        { type: "accounts_result", requestId: "req_big", snapshot: oversizedSnapshot },
        identity,
      ),
    ).toBe(true)

    expect(context.log.warn).toHaveBeenCalledWith(
      "machine accounts event oversized; degraded snapshot",
      { machineId: "mach_1", stage: 1 },
    )
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    const relayed = mocks.notify.mock.calls[0]![2] as {
      snapshot: { pools: Array<{ accounts: Array<{ email?: string; quota?: unknown }> }> }
    }
    expect(relayed.snapshot.pools).toHaveLength(3)
    expect(relayed.snapshot.pools[0]!.accounts[0]).not.toHaveProperty("quota")
    expect(relayed.snapshot.pools[0]!.accounts[0]?.email).toBe("acct0@example.com")
    const degradedEncoded = encodeCommunityBrowserEvent(relayed)
    expect(degradedEncoded.ok).toBe(true)
    if (degradedEncoded.ok) expect(degradedEncoded.byteLength).toBeLessThan(COMMUNITY_BROWSER_EVENT_MAX_BYTES)

    // Stage 2 & Stage 3 stress test: 5 pools x 32 accounts with 64-char CJK labels + 5 loginFlows (> 80 KiB even without quotas)
    mocks.notify.mockClear()
    const cjkLabel = "\u8d26".repeat(64)
    const extremeSnapshot = {
      revision: 12,
      pools: (["claude", "codex", "agy", "devin", "opencode"] as const).map((poolId) => ({
        poolId,
        activeAccountId: `acct_1_${"k".repeat(40)}`,
        autoSwitchEnabled: true,
        switchThresholdPercent: 10,
        loginFlow: {
          flowId: `flow_${poolId}`,
          status: "awaiting_code" as const,
          verificationUrl: `https://auth.example.com/${"u".repeat(1800)}`,
          userCode: "ABCD-1234",
          error: "e".repeat(250),
        },
        accounts: Array.from({ length: 32 }, (_, i) => ({
          id: `acct_${i}_${"k".repeat(40)}`,
          label: cjkLabel,
          email: `acct_${i}@example.com`,
          isDefault: i === 0,
          order: i,
          status: "ready" as const,
          cooldownUntil: "2026-12-22T12:00:00.000Z",
        })),
      })),
    }
    expect(encodeCommunityBrowserEvent({
      type: "community:machine_accounts",
      machineId: "mach_1",
      requestId: "req_extreme",
      snapshot: extremeSnapshot,
    })).toMatchObject({ ok: false, reason: "oversized" })

    expect(
      await handleAccountsResultFrame(
        context,
        { type: "accounts_result", requestId: "req_extreme", snapshot: extremeSnapshot },
        identity,
      ),
    ).toBe(true)
    const extremeRelayed = mocks.notify.mock.calls[0]![2] as {
      snapshot: { pools: Array<{ loginFlow?: unknown; accounts: Array<{ id: string; isDefault: boolean; label: string }> }> }
    }
    expect(encodeCommunityBrowserEvent(extremeRelayed).ok).toBe(true)
    for (const pool of extremeRelayed.snapshot.pools) {
      expect(pool.loginFlow).toBeUndefined()
      expect(pool.accounts.some((a) => a.isDefault)).toBe(true)
      expect(pool.accounts.some((a) => a.id.startsWith("acct_1_"))).toBe(true)
      expect(pool.accounts[0]).not.toHaveProperty("email")
    }

    // Stage 3 fallback: if even Stage 2 exceeds wire budget, retain only default + active accounts per pool
    mocks.notify.mockClear()
    mocks.encodeOverride = () => ({ ok: false })
    try {
      expect(
        await handleAccountsResultFrame(
          context,
          { type: "accounts_result", requestId: "req_stage3", snapshot: extremeSnapshot },
          identity,
        ),
      ).toBe(true)
    } finally {
      mocks.encodeOverride = null
    }
    expect(context.log.warn).toHaveBeenCalledWith(
      "machine accounts event oversized; degraded snapshot",
      { machineId: "mach_1", stage: 3 },
    )
    const stage3Relayed = mocks.notify.mock.calls[0]![2] as {
      snapshot: { pools: Array<{ accounts: Array<{ id: string; isDefault: boolean }> }> }
    }
    for (const pool of stage3Relayed.snapshot.pools) {
      expect(pool.accounts.length).toBeLessThanOrEqual(2)
      expect(pool.accounts.some((a) => a.isDefault)).toBe(true)
    }
    expect(encodeCommunityBrowserEvent(stage3Relayed).ok).toBe(true)
  })

  it("drops stale epochs without notifying owner", async () => {
    mocks.epoch.mockResolvedValueOnce({ type: "stale_epoch" })
    expect(await handleAccountsResultFrame(context, solicitedFrame, identity)).toBe(true)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("rejects invalid schemas (reserved ids, duplicate pools, negative revision) without touching DB or notifying", async () => {
    await handleAccountsResultFrame(context, { type: "accounts_result", snapshot: { revision: -1, pools: [] } }, identity)
    await handleAccountsResultFrame(
      context,
      { type: "accounts_result", snapshot: { revision: 1, pools: [snapshot.pools[0], snapshot.pools[0]] } },
      identity,
    )
    await handleAccountsResultFrame(
      context,
      {
        type: "accounts_result",
        snapshot: {
          revision: 1,
          pools: [{ ...snapshot.pools[0], accounts: [{ ...snapshot.pools[0]!.accounts[0], id: "CON" }] }],
        },
      },
      identity,
    )
    expect(mocks.epoch).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("contains owner notification failures without leaking payload or raw exceptions", async () => {
    mocks.notify.mockRejectedValueOnce(new Error("SENSITIVE_EXCEPTION"))
    expect(
      await handleAccountsResultFrame(
        context,
        { ...solicitedFrame, error: { code: "LOGIN_FAILED", message: "SENSITIVE_DETAIL" } },
        identity,
      ),
    ).toBe(true)
    expect(context.log.warn).toHaveBeenCalledWith("machine accounts result unavailable", {
      machineId: "mach_1",
    })
    expect(JSON.stringify(vi.mocked(context.log.warn).mock.calls)).not.toContain("SENSITIVE_")
  })

  it("serializes concurrent same-revision accounts_result frames per machine without reordering", async () => {
    let releaseFirstEpoch!: () => void
    const firstEpochGate = new Promise<void>((resolve) => {
      releaseFirstEpoch = resolve
    })
    const delivered: Array<{ requestId?: string; revision: number }> = []

    mocks.epoch
      .mockImplementationOnce(async () => {
        await firstEpochGate
        return { type: "ok" }
      })
      .mockResolvedValue({ type: "ok" })
    mocks.notify.mockImplementation(
      async (_ctx: unknown, _uid: unknown, ev: { requestId?: string; snapshot: { revision: number } }) => {
        delivered.push({ requestId: ev.requestId, revision: ev.snapshot.revision })
      },
    )

    const partialFrame = { type: "accounts_result", snapshot }
    const finalFrame = { type: "accounts_result", requestId: "req_final", snapshot }
    const first = handleAccountsResultFrame(context, partialFrame, identity)
    const second = handleAccountsResultFrame(context, finalFrame, identity)

    // Another machine is NOT blocked by mach_1's slow first frame
    const otherIdentity = { ...identity, machineId: "mach_other" }
    await handleAccountsResultFrame(
      context,
      { type: "accounts_result", requestId: "req_other", snapshot },
      otherIdentity,
    )
    expect(delivered).toEqual([{ requestId: "req_other", revision: snapshot.revision }])

    releaseFirstEpoch()
    await Promise.all([first, second])
    expect(delivered).toEqual([
      { requestId: "req_other", revision: snapshot.revision },
      { requestId: undefined, revision: snapshot.revision },
      { requestId: "req_final", revision: snapshot.revision },
    ])
  })

  it("recovers queue after a prior frame throws and isolates same machineId across DO instances", async () => {
    const doA = {
      ctx: { storage: {} },
      env: { DB: {} },
      log: { warn: vi.fn() },
    } as unknown as WsDurableContext
    const doB = {
      ctx: { storage: {} },
      env: { DB: {} },
      log: { warn: vi.fn() },
    } as unknown as WsDurableContext

    // 1. Prior frame throws out of catch (e.g. log.warn throws) -> next frame on same DO still delivers
    mocks.notify.mockRejectedValueOnce(new Error("notify_fail"))
    vi.mocked(doA.log.warn).mockImplementationOnce(() => {
      throw new Error("logger_boom")
    })
    const failed = handleAccountsResultFrame(
      doA,
      { type: "accounts_result", requestId: "req_fail", snapshot },
      identity,
    )
    const recovered = handleAccountsResultFrame(
      doA,
      { type: "accounts_result", requestId: "req_ok", snapshot },
      identity,
    )
    await expect(failed).rejects.toThrow("logger_boom")
    await expect(recovered).resolves.toBe(true)
    expect(mocks.notify).toHaveBeenLastCalledWith(doA, "owner_1", expect.objectContaining({
      requestId: "req_ok",
    }))

    // 2. Same machineId on distinct DO contexts does NOT share a queue
    let releaseDoA!: () => void
    const doAGate = new Promise<void>((resolve) => {
      releaseDoA = resolve
    })
    const order: string[] = []
    mocks.epoch
      .mockImplementationOnce(async () => {
        await doAGate
        return { type: "ok" }
      })
      .mockResolvedValue({ type: "ok" })
    mocks.notify.mockImplementation(async (_ctx: unknown, _uid: unknown, ev: { requestId?: string }) => {
      order.push(ev.requestId ?? "none")
    })

    const slowOnA = handleAccountsResultFrame(
      doA,
      { type: "accounts_result", requestId: "req_do_a", snapshot },
      identity,
    )
    await handleAccountsResultFrame(
      doB,
      { type: "accounts_result", requestId: "req_do_b", snapshot },
      identity,
    )
    expect(order).toEqual(["req_do_b"])
    releaseDoA()
    await slowOnA
    expect(order).toEqual(["req_do_b", "req_do_a"])
  })
})

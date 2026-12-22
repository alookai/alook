import { COMMUNITY_BROWSER_EVENT_MAX_BYTES, encodeCommunityBrowserEvent } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const mocks = vi.hoisted(() => ({ epoch: vi.fn(), notify: vi.fn() }))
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
    mocks.epoch.mockResolvedValue({ type: "transitioned" })
  })

  it("ignores non-accounts_result frames", async () => {
    expect(await handleAccountsResultFrame(context, { type: "other" }, identity)).toBe(false)
    expect(await handleAccountsResultFrame(context, null, identity)).toBe(false)
    expect(mocks.epoch).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("renews epoch, strips N+1 unknown fields, and relays solicited accounts_result only to the owner", async () => {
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
                accessToken: "must-strip",
                email: "future@example.com",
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
      snapshot,
    })
  })

  it("relays unsolicited pushes without requestId (e.g. auto_switched event)", async () => {
    const unsolicited = {
      type: "accounts_result",
      snapshot,
      event: {
        kind: "auto_switched",
        poolId: "claude",
        fromAccountId: "acct_1",
        toAccountId: "acct_2",
        reason: "quota threshold reached",
      },
    }
    expect(await handleAccountsResultFrame(context, unsolicited, identity)).toBe(true)
    expect(mocks.notify).toHaveBeenCalledWith(context, "owner_1", {
      type: "community:machine_accounts",
      machineId: "mach_1",
      snapshot,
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
      "machine accounts event oversized; stripped quota details",
      { machineId: "mach_1" },
    )
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    const relayed = mocks.notify.mock.calls[0]![2] as { snapshot: { pools: Array<{ accounts: Array<{ quota?: unknown }> }> } }
    expect(relayed.snapshot.pools).toHaveLength(3)
    expect(relayed.snapshot.pools[0]!.accounts[0]).not.toHaveProperty("quota")
    const degradedEncoded = encodeCommunityBrowserEvent(relayed)
    expect(degradedEncoded.ok).toBe(true)
    if (degradedEncoded.ok) expect(degradedEncoded.byteLength).toBeLessThan(COMMUNITY_BROWSER_EVENT_MAX_BYTES)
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
})

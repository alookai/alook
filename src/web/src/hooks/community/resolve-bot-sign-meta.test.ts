import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { communityKeys } from "@/lib/query-keys"
import { botWebhookSummaryFixture } from "@/test/community-resource-fixtures"
import {
  OwnerEgressDeniedError,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"

const mocks = vi.hoisted(() => ({
  botsQueryFn: vi.fn(),
  listWebhooks: vi.fn(),
  getOwnerSecurityInventory: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => mocks.trackAnalyticsEvent(...args),
}))

vi.mock("@/lib/community/bots/bots", () => ({
  botsOptions: () => ({
    queryKey: communityKeys.bots(),
    queryFn: () => mocks.botsQueryFn(),
  }),
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: {
    getOwnerSecurityInventory: (...args: unknown[]) => mocks.getOwnerSecurityInventory(...args),
  },
  webSdk: {
    bots: {
      listWebhooks: (...args: unknown[]) => mocks.listWebhooks(...args),
    },
  },
}))

import { resolveBotForOwnerSign, resolveBotWebhookForOwnerSign } from "./resolve-bot-sign-meta"

const sampleWebhook = botWebhookSummaryFixture({
  name: "Gmail Inbox",
  provider: "gmail",
  category: "email",
  hasOutboundCredentials: true,
  allowedSenders: ["boss@example.com"],
  requireMentionInGroups: false,
  machineName: "MacBook",
  accountEmail: "owner@example.com",
  folderOrLabel: "INBOX",
  outboundPolicy: "approval_required",
  readScope: "allowed_senders",
  eventFilter: null,
  instruction: "Summarize",
})

const enableSigning = () => {
  rememberActiveOwnerUserId("u_active")
  setAccountProtectionEnabled("u_active", true)
}

describe("resolveBotForOwnerSign & resolveBotWebhookForOwnerSign (cold-cache ensureQueryData)", () => {
  beforeEach(() => {
    mocks.botsQueryFn.mockReset()
    mocks.listWebhooks.mockReset()
    mocks.getOwnerSecurityInventory.mockReset()
    mocks.trackAnalyticsEvent.mockReset()
    resetOwnerStubForTest()
  })

  afterEach(() => {
    resetOwnerStubForTest()
  })

  it("skips network fetch when explicitly unpinned or warm, and fetches on cold unknown protection", async () => {
    const client = new QueryClient()

    // Cold cache + explicitly unpinned -> 0 network fetches.
    rememberActiveOwnerUserId("u_unpinned")
    setAccountProtectionEnabled("u_unpinned", false)
    expect(await resolveBotForOwnerSign(client, "bot_1")).toBeUndefined()
    expect(await resolveBotWebhookForOwnerSign(client, "bot_1", "wh_1")).toBeUndefined()
    expect(mocks.botsQueryFn).not.toHaveBeenCalled()
    expect(mocks.listWebhooks).not.toHaveBeenCalled()

    // Cold cache + unknown protection with NO active owner -> 0 extra network fetches (isolated unit tests).
    resetOwnerStubForTest()
    expect(await resolveBotForOwnerSign(client, "bot_1")).toBeUndefined()
    expect(mocks.botsQueryFn).not.toHaveBeenCalled()
    expect(mocks.getOwnerSecurityInventory).not.toHaveBeenCalled()

    // P0-2: Cold cache + active owner + unknown protection (Desktop Main Computer before /inventory resolves)
    // probes /inventory; if protected, fetches /bots and returns verified machineId.
    const coldProtectedClient = new QueryClient()
    rememberActiveOwnerUserId("u_cold_primary")
    mocks.getOwnerSecurityInventory.mockResolvedValueOnce({ inventory: { rootKeyId: "rk_primary" } })
    mocks.botsQueryFn.mockResolvedValueOnce({ bots: [{ id: "bot_1", machineId: "cm_primary" }] })
    expect((await resolveBotForOwnerSign(coldProtectedClient, "bot_1"))?.machineId).toBe("cm_primary")
    expect(mocks.getOwnerSecurityInventory).toHaveBeenCalledTimes(1)
    expect(mocks.botsQueryFn).toHaveBeenCalledTimes(1)
    mocks.botsQueryFn.mockReset()

    // P0-2: Cold cache + active owner + unprotected /inventory -> caches false and skips /bots fetch.
    const coldUnprotectedClient = new QueryClient()
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u_cold_unprotected")
    mocks.getOwnerSecurityInventory.mockResolvedValueOnce({ inventory: { rootKeyId: null } })
    expect(await resolveBotForOwnerSign(coldUnprotectedClient, "bot_1")).toBeUndefined()
    expect(mocks.botsQueryFn).not.toHaveBeenCalled()

    // P0-2: Cold cache + active owner + /inventory 503 -> fails closed with OwnerEgressDeniedError.
    const coldErrClient = new QueryClient()
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u_cold_err")
    mocks.getOwnerSecurityInventory.mockRejectedValueOnce(new Error("503 unavailable"))
    await expect(resolveBotForOwnerSign(coldErrClient, "bot_1")).rejects.toThrow(OwnerEgressDeniedError)
    expect(mocks.botsQueryFn).not.toHaveBeenCalled()

    // Cold cache + explicitly protected -> fetches metadata.
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u_protected")
    setAccountProtectionEnabled("u_protected", true)
    mocks.botsQueryFn.mockResolvedValueOnce({ bots: [{ id: "bot_1", machineId: "cm_cold" }] })
    expect((await resolveBotForOwnerSign(client, "bot_1"))?.machineId).toBe("cm_cold")
    expect(mocks.botsQueryFn).toHaveBeenCalledTimes(1)
    mocks.botsQueryFn.mockReset()

    // Warm cache + signing active -> synchronous cache hit, 0 network fetches.
    enableSigning()
    client.setQueryData(communityKeys.bots(), { bots: [{ id: "bot_1", machineId: "cm_warm" }] })
    client.setQueryData(communityKeys.botWebhooks("bot_1"), { webhooks: [sampleWebhook] })
    expect((await resolveBotForOwnerSign(client, "bot_1"))?.machineId).toBe("cm_warm")
    expect((await resolveBotWebhookForOwnerSign(client, "bot_1", "wh_1"))?.id).toBe("wh_1")
    expect(mocks.botsQueryFn).not.toHaveBeenCalled()
    expect(mocks.listWebhooks).not.toHaveBeenCalled()
  })

  it("fetches via ensureQueryData on cold cache when owner signing is active", async () => {
    const client = new QueryClient()
    enableSigning()
    mocks.botsQueryFn.mockResolvedValueOnce({
      bots: [{ id: "bot_1", machineId: "cm_cold", allowRemoteMachines: true }],
    })
    mocks.listWebhooks.mockResolvedValueOnce({ webhooks: [sampleWebhook] })

    const bot = await resolveBotForOwnerSign(client, "bot_1")
    expect(bot?.machineId).toBe("cm_cold")
    expect(bot?.allowRemoteMachines).toBe(true)
    expect(mocks.botsQueryFn).toHaveBeenCalledTimes(1)

    // P1-1: warm cache miss for newly created bot forces refetch and fails closed if still absent
    mocks.botsQueryFn.mockResolvedValueOnce({ bots: [{ id: "bot_1", machineId: "cm_cold" }] })
    await expect(resolveBotForOwnerSign(client, "bot_missing")).rejects.toThrow(OwnerEgressDeniedError)
    expect(mocks.botsQueryFn).toHaveBeenCalledTimes(2)

    const webhook = await resolveBotWebhookForOwnerSign(client, "bot_1", "wh_1")
    expect(webhook?.id).toBe("wh_1")
    expect(webhook?.accountEmail).toBe("owner@example.com")
    expect(mocks.listWebhooks).toHaveBeenCalledTimes(1)

    // Second lookup hits freshly seeded TanStack Query cache (0 extra calls).
    expect((await resolveBotForOwnerSign(client, "bot_1"))?.machineId).toBe("cm_cold")
    expect((await resolveBotWebhookForOwnerSign(client, "bot_1", "wh_1"))?.id).toBe("wh_1")
    expect(mocks.botsQueryFn).toHaveBeenCalledTimes(2)
    expect(mocks.listWebhooks).toHaveBeenCalledTimes(1)
  })

  it("fails closed with OwnerEgressDeniedError + 0-PII telemetry when cold metadata fetch fails while signing is active", async () => {
    const client = new QueryClient()
    enableSigning()
    mocks.botsQueryFn.mockRejectedValueOnce(new Error("network down"))
    mocks.listWebhooks.mockRejectedValueOnce(new Error("network down"))

    await expect(resolveBotForOwnerSign(client, "bot_1")).rejects.toThrow(OwnerEgressDeniedError)
    await expect(resolveBotWebhookForOwnerSign(client, "bot_1", "wh_1")).rejects.toThrow(OwnerEgressDeniedError)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "owner_auth.sign_meta_fetch",
      outcome: "error",
      target: "bot",
      errorCode: "sign_meta_unavailable",
    }))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "owner_auth.sign_meta_fetch",
      outcome: "error",
      target: "webhook",
      errorCode: "sign_meta_unavailable",
    }))
  })

  it("P1-1: trusts persisted '1' fail-closed on cold start and still probes /inventory for stale '0'", async () => {
    const client = new QueryClient()
    const memStore = new Map<string, string>([
      ["alook:owner-account-protection:u-hint-on", "1"],
      ["alook:owner-account-protection:u-stale-zero", "0"],
    ])
    vi.stubGlobal("localStorage", {
      get length() { return memStore.size },
      key: (i: number) => [...memStore.keys()][i] ?? null,
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => { memStore.set(k, v) },
      removeItem: (k: string) => { memStore.delete(k) },
    })
    try {
      rememberActiveOwnerUserId("u-hint-on")
      const neverSettling = new Promise<never>(() => {})
      mocks.getOwnerSecurityInventory.mockReturnValueOnce(neverSettling)
      mocks.botsQueryFn.mockResolvedValueOnce({ bots: [{ id: "bot_1", name: "Alpha" }] })
      expect(await resolveBotForOwnerSign(client, "bot_1")).toEqual({ id: "bot_1", name: "Alpha" })

      // Stale "0" in localStorage does NOT fail-open: still probes /inventory
      rememberActiveOwnerUserId("u-stale-zero")
      mocks.getOwnerSecurityInventory.mockResolvedValueOnce({
        inventory: { rootKeyId: "R".repeat(22), revocationRev: 0, trustedDevices: [] },
      })
      mocks.botsQueryFn.mockResolvedValueOnce({ bots: [{ id: "bot_2", name: "Beta" }] })
      expect(await resolveBotForOwnerSign(client, "bot_2")).toEqual({ id: "bot_2", name: "Beta" })
      expect(mocks.getOwnerSecurityInventory).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

import React from "react"
import { QueryClient, QueryClientProvider as TanStackQueryClientProvider } from "@tanstack/react-query"
import { COMMUNITY_BOT_DESCRIPTION_MAX } from "@alook/shared"
import type { OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
  type CommunityDbRegistry,
} from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { ApiError } from "@/lib/errors"
import {
  onOwnerAuthRequired,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setDesktopRole,
  setDeviceCertHint,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"
import {
  resetBotProfileBackfillForTest,
  useBotProfileOwnerAuthBackfill,
} from "./use-bot-profile-owner-auth-backfill"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  isDesktop: vi.fn(() => false),
  botsUpdate: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  getStoredDeviceAuth: vi.fn(),
  isStoredDeviceCertUnexpired: vi.fn(),
  signEnvelopeWithDeviceCert: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri(),
    isDesktop: () => mocks.isDesktop(),
  }
})

vi.mock("@/lib/alook-sdk", () => ({
  webSdk: {
    bots: {
      update: (...args: unknown[]) => mocks.botsUpdate(...args),
    },
  },
}))

vi.mock("@/lib/analytics-foundation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/analytics-foundation")>()
  return {
    ...actual,
    trackAnalyticsEvent: (...args: unknown[]) => mocks.trackAnalyticsEvent(...args),
  }
})

vi.mock("@/lib/owner-auth/device-auth", () => ({
  getStoredDeviceAuth: (...args: unknown[]) => mocks.getStoredDeviceAuth(...args),
  isStoredDeviceCertUnexpired: (...args: unknown[]) => mocks.isStoredDeviceCertUnexpired(...args),
  signEnvelopeWithDeviceCert: (...args: unknown[]) => mocks.signEnvelopeWithDeviceCert(...args),
}))

const SAMPLE_PROOF: OwnerAuthEnvelope = {
  v: 1,
  alg: "ed25519",
  keyId: "A".repeat(22),
  pubKey: "B".repeat(43),
  ownerUserId: "viewer_1",
  machineId: "mach_1",
  scope: "bot:bind",
  nonce: "n".repeat(22),
  iat: 1_750_000_000_000,
  exp: 1_750_000_120_000,
  payloadHash: "a".repeat(64),
  sig: "S".repeat(86),
}

function makeValidStoredCert(ownerUserId = "viewer_1", scopes: "all_delegatable" | string[] = "all_delegatable") {
  return {
    deviceId: "dev_1",
    deviceKeyId: "D".repeat(22),
    devicePubKey: "P".repeat(43),
    deviceLabel: "Chrome on Mac",
    ownerUserId,
    ownerRootPubKey: "R".repeat(43),
    minRevocationRev: 0,
    cert: {
      v: 1,
      ownerUserId,
      issuerKeyId: "I".repeat(22),
      deviceKeyId: "D".repeat(22),
      devicePubKey: "P".repeat(43),
      deviceLabel: "Chrome on Mac",
      allowedScopes: scopes,
      issuedAt: Date.now() - 1000,
      enrolledAt: Date.now() - 1000,
      expiresAt: Date.now() + 86_400_000,
      maxLifetimeExp: Date.now() + 86_400_000 * 30,
      issuerSig: "S".repeat(86),
    },
  }
}

type BotListEntry = BotsResourceResponse["bots"][number]

function makeBot(id: string, overrides: Partial<BotListEntry> = {}): BotListEntry {
  return {
    id,
    machineId: "mach_1",
    runtime: "claude",
    modelName: "claude-sonnet-4-6",
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    isActive: true,
    allowRemoteMachines: true,
    needsProfileOwnerAuthBackfill: true,
    ...overrides,
  }
}

function seedProfile(registry: CommunityDbRegistry, id: string, name: string, aboutMe?: string) {
  writeCommunityProfilePatches([
    {
      id,
      identityAbout: {
        name,
        discriminator: "0001",
        kind: "bot",
        ...(aboutMe !== undefined ? { aboutMe } : {}),
      },
      avatar: { avatar: null, avatarVersion: 1 },
    },
  ], registry)
}

function createTestHarness(accountId = "viewer_1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, accountId)
  const unregister = registerCommunityDbRegistry(registry)
  rememberActiveOwnerUserId(accountId)

  function Provider({ children }: { children?: React.ReactNode }) {
    return React.createElement(
      TanStackQueryClientProvider,
      { client },
      React.createElement(CommunityDbProvider, { registry }, children),
    )
  }

  return {
    client,
    registry,
    Provider,
    cleanup: () => {
      unregister()
      void registry.cleanup()
    },
  }
}

function BackfillProbe({ viewerId, onlineAccount = true }: { viewerId: string; onlineAccount?: boolean }) {
  useBotProfileOwnerAuthBackfill(viewerId, onlineAccount)
  return null
}

function renderProbe(Provider: React.ComponentType<{ children?: React.ReactNode }>, viewerId = "viewer_1") {
  return render(React.createElement(Provider, null, React.createElement(BackfillProbe, { viewerId })))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetOwnerStubForTest()
  resetBotProfileBackfillForTest()
  mocks.isTauri.mockReturnValue(false)
  mocks.isDesktop.mockReturnValue(false)
  mocks.getStoredDeviceAuth.mockResolvedValue(makeValidStoredCert("viewer_1"))
  mocks.isStoredDeviceCertUnexpired.mockReturnValue(true)
  mocks.signEnvelopeWithDeviceCert.mockResolvedValue(SAMPLE_PROOF)
  mocks.botsUpdate.mockResolvedValue({ bot: { id: "bot_1" }, applied: true })
})

describe("useBotProfileOwnerAuthBackfill", () => {
  it("skips restored_idb and unhydrated profiles, then heals with hydrated bio + setQueryData on network", async () => {
    const h = createTestHarness("viewer_1")
    const authRequiredSpy = vi.fn()
    const unsubAuth = onOwnerAuthRequired(authRequiredSpy)
    const view = renderProbe(h.Provider)

    // 1. restored_idb must NEVER trigger backfill or device-auth import
    act(() => {
      h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        source: "restored_idb",
        bots: [makeBot("bot_1")],
      })
    })
    await act(async () => { await Promise.resolve() })
    expect(mocks.getStoredDeviceAuth).not.toHaveBeenCalled()
    expect(mocks.botsUpdate).not.toHaveBeenCalled()

    // 2. network load WITHOUT hydrated aboutMe must wait (never send empty bio before hydration)
    seedProfile(h.registry, "bot_1", "Alpha Bot")
    act(() => {
      h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        source: "network",
        bots: [makeBot("bot_1")],
      })
    })
    await waitFor(() => expect(mocks.getStoredDeviceAuth).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(mocks.botsUpdate).not.toHaveBeenCalled()

    // 3. Hydrate aboutMe -> signs trimmed bio, sends exact raw bio, clears flag via setQueryData
    act(() => {
      seedProfile(h.registry, "bot_1", "Alpha Bot", "  Helpful bio  ")
    })
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(1))

    expect(mocks.signEnvelopeWithDeviceCert).toHaveBeenCalledWith({
      ownerUserId: "viewer_1",
      scope: "bot:bind",
      machineId: "mach_1",
      payload: { type: "bot:updated", botId: "bot_1", name: "Alpha Bot", description: "Helpful bio" },
    })
    expect(mocks.botsUpdate).toHaveBeenCalledWith(
      "bot_1",
      {
        name: "Alpha Bot",
        description: "  Helpful bio  ",
        profileOwnerAuthBackfill: true,
        ownerAuth: SAMPLE_PROOF,
      },
      expect.objectContaining({ authenticationAccount: "viewer_1" }),
    )
    expect(
      h.client.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots[0]?.needsProfileOwnerAuthBackfill,
    ).toBe(false)
    expect(h.client.getQueryState(communityKeys.bots())?.isInvalidated).toBe(false)
    expect(authRequiredSpy).not.toHaveBeenCalled()
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "operation",
        name: "owner_auth.bot_profile_backfill",
        surface: "web_boot",
        target: "device_cert",
        outcome: "ok",
        value: 1,
      }),
    )

    unsubAuth()
    view.unmount()
    h.cleanup()
  })

  it("falls back to name-only signing when hydrated bio exceeds COMMUNITY_BOT_DESCRIPTION_MAX", async () => {
    const h = createTestHarness("viewer_1")
    seedProfile(h.registry, "bot_big", "BigBio", "x".repeat(COMMUNITY_BOT_DESCRIPTION_MAX + 5))
    h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      source: "network",
      bots: [makeBot("bot_big")],
    })
    const view = renderProbe(h.Provider)
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(1))

    expect(mocks.signEnvelopeWithDeviceCert).toHaveBeenCalledWith({
      ownerUserId: "viewer_1",
      scope: "bot:bind",
      machineId: "mach_1",
      payload: { type: "bot:updated", botId: "bot_big", name: "BigBio" },
    })
    expect(mocks.botsUpdate).toHaveBeenCalledWith(
      "bot_big",
      { name: "BigBio", profileOwnerAuthBackfill: true, ownerAuth: SAMPLE_PROOF },
      expect.anything(),
    )
    view.unmount()
    h.cleanup()
  })

  it("skips unpaired Web silently with outcome ok and heals immediately once paired later in session", async () => {
    const h = createTestHarness("viewer_1")
    mocks.getStoredDeviceAuth.mockResolvedValue(null)
    seedProfile(h.registry, "bot_1", "Alpha", "Bio")
    h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      source: "network",
      bots: [makeBot("bot_1")],
    })
    const authRequiredSpy = vi.fn()
    const unsub = onOwnerAuthRequired(authRequiredSpy)

    const view = renderProbe(h.Provider)
    await waitFor(() =>
      expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
        kind: "operation",
        name: "owner_auth.bot_profile_backfill",
        surface: "web_boot",
        target: "skipped_no_cert",
        outcome: "ok",
      }),
    )
    expect(mocks.botsUpdate).not.toHaveBeenCalled()
    expect(authRequiredSpy).not.toHaveBeenCalled()

    // Pair later in the same session -> setDeviceCertHint flips false -> true and wakes hook without polling
    mocks.getStoredDeviceAuth.mockResolvedValue(makeValidStoredCert("viewer_1"))
    act(() => { setDeviceCertHint("viewer_1", true) })
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(1))
    expect(
      h.client.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots[0]?.needsProfileOwnerAuthBackfill,
    ).toBe(false)

    unsub()
    view.unmount()
    h.cleanup()
  })

  it("silently skips Primary Desktop with 0 IPC/dialogs and heals Secondary Desktop via IDB cert", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    const h = createTestHarness("viewer_1")
    seedProfile(h.registry, "bot_1", "Alpha", "Bio")
    h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      source: "network",
      bots: [makeBot("bot_1")],
    })

    const view = renderProbe(h.Provider)
    await waitFor(() =>
      expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
        kind: "operation",
        name: "owner_auth.bot_profile_backfill",
        surface: "web_boot",
        target: "skipped_primary_desktop",
        outcome: "ok",
      }),
    )
    expect(mocks.getStoredDeviceAuth).not.toHaveBeenCalled()
    expect(mocks.botsUpdate).not.toHaveBeenCalled()

    // Transition to secondary_desktop -> wakes hook and heals silently via IDB cert
    act(() => { setDesktopRole("viewer_1", "secondary_desktop") })
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(1))

    view.unmount()
    h.cleanup()
  })

  it("enforces single-flight sequential concurrency=1 across multi-mount and max-1-attempt on errors", async () => {
    const h = createTestHarness("viewer_1")
    seedProfile(h.registry, "bot_1", "First", "Bio 1")
    seedProfile(h.registry, "bot_2", "Second", "Bio 2")
    let activeCalls = 0
    let maxConcurrent = 0
    let resolveFirst!: () => void
    mocks.botsUpdate.mockImplementation((botId: string) => {
      activeCalls += 1
      maxConcurrent = Math.max(maxConcurrent, activeCalls)
      if (botId === "bot_1") {
        return new Promise((resolve) => {
          resolveFirst = () => {
            activeCalls -= 1
            resolve({ bot: { id: "bot_1" }, applied: true })
          }
        })
      }
      activeCalls -= 1
      return Promise.reject(
        new ApiError("forbidden", 403, undefined, "/api/community/bots/bot_2", { serverCode: "OWNER_SIG_INVALID" }),
      )
    })
    h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      source: "network",
      bots: [makeBot("bot_1"), makeBot("bot_2")],
    })

    // Mount two probes concurrently -> single-flight deduplicates
    const view = render(
      React.createElement(
        h.Provider,
        null,
        React.createElement(BackfillProbe, { viewerId: "viewer_1" }),
        React.createElement(BackfillProbe, { viewerId: "viewer_1" }),
      ),
    )
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(1))
    expect(mocks.botsUpdate).toHaveBeenCalledWith("bot_1", expect.anything(), expect.anything())

    act(() => { resolveFirst() })
    await waitFor(() => expect(mocks.botsUpdate).toHaveBeenCalledTimes(2))
    expect(maxConcurrent).toBe(1)

    // Replica-lag refetch returning needsProfileOwnerAuthBackfill: true again must NOT retry bot_1 or bot_2
    act(() => {
      h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        source: "network",
        bots: [makeBot("bot_1"), makeBot("bot_2")],
      })
    })
    await act(async () => { await Promise.resolve() })
    expect(mocks.botsUpdate).toHaveBeenCalledTimes(2)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "operation",
        name: "owner_auth.bot_profile_backfill",
        surface: "web_boot",
        target: "device_cert",
        outcome: "error",
      }),
    )

    // Account storage reset clears session cap
    notifyAccountStorageReset()
    view.unmount()
    h.cleanup()
  })

  it("aborts cleanly on account switch and handles sign_failed without retry storms", async () => {
    const h = createTestHarness("viewer_1")
    seedProfile(h.registry, "bot_1", "First", "Bio 1")
    mocks.signEnvelopeWithDeviceCert.mockResolvedValueOnce(null)
    h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      source: "network",
      bots: [makeBot("bot_1")],
    })

    const view = renderProbe(h.Provider)
    await waitFor(() =>
      expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "owner_auth.bot_profile_backfill",
          outcome: "error",
          errorCode: "sign_failed",
        }),
      ),
    )
    expect(mocks.botsUpdate).not.toHaveBeenCalled()

    // Now test mid-flight account switch abort
    resetBotProfileBackfillForTest()
    let capturedSignal: AbortSignal | undefined
    mocks.signEnvelopeWithDeviceCert.mockResolvedValue(SAMPLE_PROOF)
    mocks.botsUpdate.mockImplementation((_id: string, _body: unknown, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      return new Promise(() => {})
    })
    act(() => {
      h.client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        source: "network",
        bots: [makeBot("bot_2")],
      })
      seedProfile(h.registry, "bot_2", "Second", "Bio 2")
    })
    await waitFor(() => expect(capturedSignal).toBeDefined())
    expect(capturedSignal?.aborted).toBe(false)

    act(() => {
      rememberActiveOwnerUserId("viewer_2")
      view.rerender(
        React.createElement(h.Provider, null, React.createElement(BackfillProbe, { viewerId: "viewer_2" })),
      )
    })
    expect(capturedSignal?.aborted).toBe(true)

    view.unmount()
    h.cleanup()
  })
})

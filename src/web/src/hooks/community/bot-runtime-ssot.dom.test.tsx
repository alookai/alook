import { BOT_ACTIVITY_PRESETS } from "@alook/shared"
import { onlineManager } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { profileResourceFixture } from "@/test/community-resource-fixtures"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync"
import {
  communityUserProfilePatch,
  retireCommunityProfile,
  writeCommunityProfilePatches,
} from "@/lib/community/social/profile-seed"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import {
  useCanonicalCommunityProfile,
  useCanonicalProfilesByUserId,
  useCanonicalProfilesProjection,
  useDmProjection,
} from "@/lib/community-db/projections"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import { canonicalChannelMembershipRow } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"
import {
  applyLiveBotRuntimeToProfile,
  deriveBotRuntimeState,
  resolveOwnedBotOnlineState,
} from "@/lib/community/bots/bot-activity-status"
import { useActiveSessions } from "@/hooks/community/use-active-sessions"
import { useBotWorkingBadgeState } from "@/hooks/community/use-bot-clones"
import { recordSettledChannelTitle, useResolvedChannelTitles } from "@/hooks/community/use-channel-title-hydration"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { webSdk } from "@/lib/alook-sdk"
import { botProfilePatch } from "@/lib/community/bots/bots"
import { loadAndSeedProfiles, seedBotActivityFromPatches } from "@/lib/community/account-cache-lifecycle"
import { applyTypingIndicator } from "@/lib/community/messages/typing"
import { dispatchCommunityWsEvent } from "@/lib/community/ws/registry"
import {
  applyBotFollowUpdateToCache,
  useDmFollowingBots,
  useServerFollowingBots,
} from "@/hooks/community/use-channel-following-bots"
import { useRunningOwnedBots } from "@/hooks/community/use-running-owned-bots"
import { EMPTY_WS_STORE, useCommunityWsSelector } from "@/stores/community/ws-store"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"

async function createBotRuntimeFixture(userId = "u_me") {
  const { client: qc, registry, runtime } = await createCommunityQueryOwner(userId, {
    defaultOptions: { queries: { retry: false } },
  })
  const wrapper = ({ children }: { children?: ReactNode }) =>
    createElement(CommunityTestProvider, { client: qc, registry, userId, retainOwner: true }, children)

  const renderRail = (testId: string, typingScope: string) =>
    render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId, retainOwner: true },
        createElement(
          "div",
          { "data-testid": testId },
          createElement(ComposerAccessoryRail, {
            typingScope,
            scrollCount: 0,
            scrollMode: "scroll",
            onScroll: () => {},
          }),
        ),
      ),
    )

  const wsCtx = (
    sub: Record<string, string>,
    matchesFocus: (ev: { channelId?: string }) => boolean = () => true,
  ) => ({
    deliveryMode: "single" as const,
    queryClient: qc,
    communityStore: runtime.ui,
    wsStore: runtime.ws,
    sub,
    viewerUserIdRef: { current: userId },
    matchesFocus,
  })

  const seedServerFollowing = (
    serverId: string,
    channels: Record<string, Array<{ id: string; name: string; discriminator: string; lastActivityAt?: string }>>,
  ) => {
    const mapped = Object.fromEntries(
      Object.entries(channels).map(([chId, bots]) => [
        chId,
        bots.map((b) => ({
          id: b.id,
          name: b.name,
          discriminator: b.discriminator,
          avatar: null,
          lastActivityAt: b.lastActivityAt ?? "2026-12-11T10:00:00.000Z",
        })),
      ]),
    )
    qc.setQueryData(communityKeys.serverFollowingBots(serverId), { channels: mapped })
  }

  return { qc, registry, runtime, wrapper, renderRail, wsCtx, seedServerFollowing }
}

const makeProfilePatch = (
  id: string,
  overrides: Parameters<typeof profileResourceFixture>[0],
) => communityUserProfilePatch(id, profileResourceFixture({ id, ...overrides }))

describe("bot runtime single-source-of-truth & typing derivation", () => {
  it("derives all five runtime states with offline dominance and preserves custom statuses", () => {
    expect(deriveBotRuntimeState({
      presence: "online",
      statusEmoji: BOT_ACTIVITY_PRESETS.starting.emoji,
      statusText: BOT_ACTIVITY_PRESETS.starting.text,
    })).toEqual({
      state: "starting",
      isWorking: true,
      canStop: false,
      statusEmoji: BOT_ACTIVITY_PRESETS.starting.emoji,
      statusText: BOT_ACTIVITY_PRESETS.starting.text,
    })
    expect(deriveBotRuntimeState({ presence: "online", statusEmoji: "⚡", statusText: "Working on it" })).toEqual({
      state: "running",
      isWorking: true,
      canStop: true,
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
    expect(deriveBotRuntimeState({
      presence: "online",
      statusEmoji: BOT_ACTIVITY_PRESETS.stopping.emoji,
      statusText: BOT_ACTIVITY_PRESETS.stopping.text,
    })).toEqual({
      state: "stopping",
      isWorking: true,
      canStop: false,
      statusEmoji: BOT_ACTIVITY_PRESETS.stopping.emoji,
      statusText: BOT_ACTIVITY_PRESETS.stopping.text,
    })
    expect(deriveBotRuntimeState({
      presence: "online",
      statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
      statusText: BOT_ACTIVITY_PRESETS.idle.text,
    })).toEqual({
      state: "idle",
      isWorking: false,
      canStop: false,
      statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
      statusText: BOT_ACTIVITY_PRESETS.idle.text,
    })
    // Offline AND unknown/undefined presence fail closed even if stale working status lingers.
    for (const presence of [undefined, "offline"] as const) {
      expect(deriveBotRuntimeState({ presence, statusEmoji: "⚡", statusText: "Working on it" })).toEqual({
        state: "offline",
        isWorking: false,
        canStop: false,
        statusEmoji: null,
        statusText: null,
      })
    }

    // readCommunityProfile suppresses stale bot activity presets when offline OR presence is undefined,
    // while keeping custom owner-authored statuses intact.
    for (const presence of [undefined, "offline"] as const) {
      const offlineWorkingBot = readCommunityProfile(
        { id: "bot_1", kind: "bot", name: "Alli", presence, statusEmoji: "⚡", statusText: "Working on it" },
        "bot_1",
      )
      expect(offlineWorkingBot.presence).toBe("offline")
      expect(offlineWorkingBot.statusEmoji).toBeNull()
      expect(offlineWorkingBot.statusText).toBeNull()

      const offlineCustomBot = readCommunityProfile(
        { id: "bot_2", kind: "bot", name: "Alli", presence, statusEmoji: "🎨", statusText: "Designing" },
        "bot_2",
      )
      expect(offlineCustomBot.presence).toBe("offline")
      expect(offlineCustomBot.statusEmoji).toBe("🎨")
      expect(offlineCustomBot.statusText).toBe("Designing")
    }
  })

  it("derives bottom typing indicator for followed working bots across multiple channels, deduplicates with ephemeral typing, and clears immediately on idle/offline/unfollow", async () => {
    const { qc, registry, runtime, seedServerFollowing } = await createBotRuntimeFixture()

    writeCommunityProfilePatches([
      makeProfilePatch("bot_alli", { name: "Alli", discriminator: "6011", kind: "bot", statusEmoji: "💤", statusText: "Idle" }),
    ], registry)
    runtime.ws.actions.setPresence("bot_alli", "online")

    // Bot follows both ch_a and ch_b.
    const alliEntry = { id: "bot_alli", name: "Alli", discriminator: "6011" }
    seedServerFollowing("srv_1", { ch_a: [alliEntry], ch_b: [alliEntry] })

    const view = render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId: "u_me", retainOwner: true },
        createElement(
          "div",
          null,
          createElement("div", { "data-testid": "rail-a" }, createElement(ComposerAccessoryRail, {
            typingScope: "ch:ch_a",
            scrollCount: 0,
            scrollMode: "scroll",
            onScroll: () => {},
          })),
          createElement("div", { "data-testid": "rail-b" }, createElement(ComposerAccessoryRail, {
            typingScope: "ch:ch_b",
            scrollCount: 0,
            scrollMode: "scroll",
            onScroll: () => {},
          })),
        ),
      ),
    )

    // Idle initially -> neither channel shows typing.
    expect(screen.getByTestId("rail-a").textContent).toBe("")
    expect(screen.getByTestId("rail-b").textContent).toBe("")

    // STATUS_UPDATE(running) lights up BOTH followed channels simultaneously with unchanged "is typing" copy.
    act(() => {
      projectCommunityWsEventToDb(qc, {
        type: "community:status.update",
        userId: "bot_alli",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId("rail-a").textContent).toContain("Alli")
      expect(screen.getByTestId("rail-a").textContent).toContain("is typing")
      expect(screen.getByTestId("rail-b").textContent).toContain("Alli")
      expect(screen.getByTestId("rail-b").textContent).toContain("is typing")
    })

    // Rolling-upgrade compat: if a legacy daemon also sends ephemeral typing for bot_alli in ch_a,
    // deduplicate by userId so "Alli" appears only once.
    act(() => {
      applyTypingIndicator(qc, "ch:ch_a", "bot_alli", "Alli", 30_000)
    })
    await waitFor(() => {
      const text = screen.getByTestId("rail-a").textContent ?? ""
      expect(text.match(/Alli/g)?.length).toBe(1)
    })

    // Unfollowing ch_b clears ch_b immediately while ch_a remains lit.
    act(() => {
      applyBotFollowUpdateToCache(qc, {
        type: "community:bot_follow.update",
        channelId: "ch_b",
        serverId: "srv_1",
        botId: "bot_alli",
        state: "unfollowed",
        updatedAt: "2026-12-11T10:01:00.000Z",
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId("rail-b").textContent).toBe("")
      expect(screen.getByTestId("rail-a").textContent).toContain("Alli")
    })

    // Offline presence extinguishes ch_a's derived followed indicator (ephemeral clear happens on server TYPING_STOP).
    act(() => {
      runtime.ws.actions.setPresence("bot_alli", "offline")
    })
    // Re-following ch_b while offline keeps ch_b off.
    act(() => {
      applyBotFollowUpdateToCache(qc, {
        type: "community:bot_follow.update",
        channelId: "ch_b",
        serverId: "srv_1",
        botId: "bot_alli",
        state: "following",
        updatedAt: "2026-12-11T10:02:00.000Z",
        bot: { name: "Alli", discriminator: "6011", avatar: null, running: true },
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId("rail-b").textContent).toBe("")
    })

    view.unmount()
    qc.clear()
  })

  it("renders stateless 30s wake TYPING_START in 1:1 DM past 8s and clears on expiry or typing.stop", async () => {
    vi.useFakeTimers()
    const { qc, renderRail, wsCtx } = await createBotRuntimeFixture()

    try {
      const view = renderRail("dm-rail", "dm:dm_1")
      const dmContext = wsCtx({ dmConversationId: "dm_1" }, (ev) => ev.channelId === "dm_1")
      const startBotTyping = () =>
        act(() => {
          dispatchCommunityWsEvent({
            type: "community:typing.start",
            channelId: "dm_1",
            userId: "bot_dm",
            name: "Alli",
            isBot: true,
            ttlMs: 30_000,
          }, dmContext)
        })

      startBotTyping()
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
      expect(screen.getByTestId("dm-rail").textContent).toContain("is typing")

      // Still visible past the 8s human timeout (proving 30s ttlMs prevents premature drop).
      act(() => { vi.advanceTimersByTime(10_000) })
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")

      // Expires at exact 30_000ms TTL.
      act(() => { vi.advanceTimersByTime(20_000) })
      expect(screen.getByTestId("dm-rail").textContent).toBe("")

      // Explicit typing.stop, PRESENCE_UPDATE(online: false), and PRESENCE_SNAPSHOT omitting bot all clear immediately.
      for (const clearEvent of [
        { type: "community:typing.stop" as const, channelId: "dm_1", userId: "bot_dm" },
        { type: "community:presence.update" as const, userId: "bot_dm", online: false },
        { type: "community:presence.snapshot" as const, onlineUserIds: [], scope: "direct" as const, scopeUserIds: ["bot_dm"], botStatuses: [] },
      ]) {
        startBotTyping()
        expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
        act(() => { dispatchCommunityWsEvent(clearEvent, dmContext) })
        expect(screen.getByTestId("dm-rail").textContent).toBe("")
      }

      view.unmount()
    } finally {
      vi.useRealTimers()
      qc.clear()
    }
  })

  it("seeds statusEmoji and statusText into canonical profiles via botProfilePatch", async () => {
    const patch = botProfilePatch({
      id: "bot_seed",
      name: "Alli",
      image: null,
      avatarVersion: 1,
      description: "Designer",
      runtime: "agy",
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
    expect(patch.status).toEqual({ statusEmoji: "⚡", statusText: "Working on it" })
  })

  it("lights up channel header, sidebar, and bottom typing on cold entry without any full ProfileRow (no MemberList or ProfileCard opened)", async () => {
    const { qc, registry, wrapper, renderRail, wsCtx, seedServerFollowing } = await createBotRuntimeFixture()

    // Cold entry: NO row for bot_cold in collections.profiles (neither MemberList nor ProfileCard was ever opened).
    expect(registry.collections.profiles.get("bot_cold")).toBeUndefined()
    seedServerFollowing("srv_cold", {
      ch_cold: [{ id: "bot_cold", name: "Coder", discriminator: "3041", lastActivityAt: "2026-12-11T15:00:00.000Z" }],
    })

    const hooks = renderHook(() => ({ server: useServerFollowingBots("srv_cold") }), { wrapper })
    const railView = renderRail("cold-rail", "ch:ch_cold")
    const ctx = wsCtx({ channelId: "ch_cold" }, (ev) => ev.channelId === "ch_cold")

    // Initially idle/absent.
    expect(hooks.result.current.server.ch_cold?.[0]?.running).toBe(false)
    expect(railView.getByTestId("cold-rail").textContent).toBe("")

    // Server focus returns PRESENCE_SNAPSHOT with botStatuses while collections.profiles still has NO row for bot_cold.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["bot_cold"],
        scope: "server",
        serverId: "srv_cold",
        botStatuses: [{ userId: "bot_cold", statusEmoji: "⚡", statusText: "Working on it" }],
      }, ctx)
    })

    await waitFor(() => {
      expect(registry.collections.profiles.get("bot_cold")).toBeUndefined()
      expect(hooks.result.current.server.ch_cold?.[0]?.running).toBe(true)
      expect(railView.getByTestId("cold-rail").textContent).toContain("Coder")
      expect(railView.getByTestId("cold-rail").textContent).toContain("is typing")
    })

    // Switching back later when bot_cold finished (empty botStatuses in srv_cold) clears the pending status too.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["bot_cold"],
        scope: "server",
        serverId: "srv_cold",
        scopeUserIds: ["bot_cold"],
        botStatuses: [],
      }, ctx)
    })

    await waitFor(() => {
      expect(hooks.result.current.server.ch_cold?.[0]?.running).toBe(false)
      expect(railView.getByTestId("cold-rail").textContent).toBe("")
    })

    hooks.unmount()
    railView.unmount()
    qc.clear()
  })

  it("promotes cold-entry pending bot status to a full ProfileRow without flicker and retires cleanly", async () => {
    const { qc, registry, runtime, wrapper } = await createBotRuntimeFixture()
    const observed: boolean[] = []

    const { result, unmount } = renderHook(() => {
      const single = useCanonicalCommunityProfile("bot_promote")
      const map = useCanonicalProfilesByUserId(["bot_promote"])
      const working = deriveBotRuntimeState(single).isWorking && deriveBotRuntimeState(map.get("bot_promote")).isWorking
      if (observed.length === 0 || observed[observed.length - 1] !== working) observed.push(working)
      return { single, working }
    }, { wrapper })

    // Step 1: cold-entry live botActivityById + online presence before full profile row exists.
    act(() => {
      runtime.ws.actions.setPresence("bot_promote", "online")
      runtime.ws.actions.setBotActivity("bot_promote", "⚡", "Working on it")
    })

    await waitFor(() => {
      expect(result.current.working).toBe(true)
      expect(registry.collections.profiles.get("bot_promote")).toBeUndefined()
    })

    // Step 2: promote to full ProfileRow -> must stay continuously true with zero false flicker!
    observed.length = 0
    await act(async () => {
      await writeCommunityProfilePatches([
        makeProfilePatch("bot_promote", { name: "PromoBot", discriminator: "7777", kind: "bot", statusEmoji: "💤", statusText: "Idle" }),
      ], registry)
    })

    await waitFor(() => {
      expect(registry.collections.profiles.get("bot_promote")?.name).toBe("PromoBot")
      expect(result.current.working).toBe(true)
    })
    expect(observed).not.toContain(false)

    // Step 3: retireCommunityProfile clears profile, presence, and live botActivityById cleanly.
    await act(async () => {
      await retireCommunityProfile("bot_promote", registry)
    })

    await waitFor(() => {
      expect(registry.collections.profiles.get("bot_promote")).toBeUndefined()
      expect(runtime.ws.get().botActivityById.has("bot_promote")).toBe(false)
      expect(result.current.working).toBe(false)
    })

    unmount()
    qc.clear()
  })

  it("wipes in-memory botActivityById across account switches so mounted hooks clear immediately", async () => {
    const { qc, runtime, wrapper } = await createBotRuntimeFixture("u_acct_a")

    act(() => {
      runtime.ws.actions.setPresence("bot_acct_switch", "online")
      runtime.ws.actions.setBotActivity("bot_acct_switch", "⚡", "Working on it")
    })

    const { result, unmount } = renderHook(() => ({
      single: useCanonicalCommunityProfile("bot_acct_switch"),
      map: useCanonicalProfilesByUserId(["bot_acct_switch"]),
    }), { wrapper })

    expect(result.current.single).toMatchObject({ statusEmoji: "⚡", statusText: "Working on it", presence: "online" })
    expect(result.current.map.get("bot_acct_switch")).toMatchObject({ statusEmoji: "⚡", statusText: "Working on it", presence: "online" })

    // Switching account epoch atomically clears botActivityById and presenceByUserId.
    act(() => {
      runtime.ws.actions.activateProfileAccount("u_acct_b")
    })
    expect(runtime.ws.get().botActivityById.size).toBe(0)
    await waitFor(() => {
      expect(result.current.single).toBeUndefined()
      expect(result.current.map.has("bot_acct_switch")).toBe(false)
    })

    unmount()
    qc.clear()
  })

  it("fails closed across all UI surfaces when bot presence is undefined even with an active preset", async () => {
    const { qc, registry, wrapper, renderRail, seedServerFollowing } = await createBotRuntimeFixture()

    await writeCommunityProfilePatches([
      makeProfilePatch("bot_undef_pres", {
        name: "ColdBot",
        discriminator: "3030",
        kind: "bot",
        ownerUserId: "u_me",
        statusEmoji: "⚡",
        statusText: "Working on it",
      }),
    ], registry)
    // Intentionally leave runtime.ws.presenceByUserId empty (presence === undefined).
    seedServerFollowing("srv_undef", {
      ch_undef: [{ id: "bot_undef_pres", name: "ColdBot", discriminator: "3030", lastActivityAt: "2026-12-11T15:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.bots(), {
      bots: [{ id: "bot_undef_pres", machineId: "m_1", runtime: "codex-cli", isActive: true }],
    })

    const hooks = renderHook(() => ({
      server: useServerFollowingBots("srv_undef"),
      owned: useRunningOwnedBots(),
      profile: useCanonicalCommunityProfile("bot_undef_pres"),
    }), { wrapper })
    const rail = renderRail("undef-rail", "ch:ch_undef")

    expect(hooks.result.current.profile?.presence).toBeUndefined()
    expect(deriveBotRuntimeState(hooks.result.current.profile)).toEqual({
      state: "offline",
      isWorking: false,
      canStop: false,
      statusEmoji: null,
      statusText: null,
    })
    expect(readCommunityProfile(hooks.result.current.profile, "bot_undef_pres")).toMatchObject({
      presence: "offline",
      statusEmoji: null,
      statusText: null,
    })
    expect(hooks.result.current.server.ch_undef?.[0]?.running).toBe(false)
    expect(hooks.result.current.owned.runningBots).toEqual([])
    expect(rail.getByTestId("undef-rail").textContent).toBe("")

    hooks.unmount()
    rail.unmount()
    qc.clear()
  })

  it("isolates 1:1 DM indicators from bots working in a server and keeps useRunningOwnedBots intact across server switches", async () => {
    const { qc, registry, runtime, wrapper, renderRail, wsCtx, seedServerFollowing } = await createBotRuntimeFixture()

    await writeCommunityProfilePatches([
      makeProfilePatch("bot_owned_a", {
        name: "OwnedBotA",
        discriminator: "1001",
        kind: "bot",
        ownerUserId: "u_me",
        statusEmoji: "⚡",
        statusText: "Working on it",
      }),
    ], registry)
    runtime.ws.actions.setPresence("bot_owned_a", "online")

    // Bot follows server channel ch_srv_a, NOT 1:1 DM dm_1.
    seedServerFollowing("srv_a", {
      ch_srv_a: [{ id: "bot_owned_a", name: "OwnedBotA", discriminator: "1001" }],
    })
    qc.setQueryData(communityKeys.dmFollowingBots(), { channels: {} })
    qc.setQueryData(communityKeys.bots(), {
      bots: [{ id: "bot_owned_a", machineId: "m_1", runtime: "codex-cli", isActive: true }],
    })

    const hooks = renderHook(() => ({
      dmFollowing: useDmFollowingBots(),
      ownedRunning: useRunningOwnedBots(),
    }), { wrapper })
    const dmRail = renderRail("dm-isolated-rail", "dm:dm_1")

    // 1:1 DM must NOT light up when bot is only working in Server A (not following dm_1).
    expect(hooks.result.current.dmFollowing.dm_1 ?? []).toEqual([])
    expect(dmRail.getByTestId("dm-isolated-rail").textContent).toBe("")
    expect(hooks.result.current.ownedRunning.runningBots.map((b) => b.id)).toEqual(["bot_owned_a"])

    // Switching to Server B dispatches a server-scoped PRESENCE_SNAPSHOT that does NOT include bot_owned_a.
    // Owned bot running status in Server A must stay intact!
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: [],
        scope: "server",
        serverId: "srv_b",
        scopeUserIds: ["bot_other_b"],
        botStatuses: [],
      }, wsCtx({}, () => false))
    })

    await waitFor(() => {
      expect(hooks.result.current.ownedRunning.runningBots.map((b) => b.id)).toEqual(["bot_owned_a"])
    })

    hooks.unmount()
    dmRail.unmount()
    qc.clear()
  })

  it("clears non-owned bot (kind: undefined) on server-switch PRESENCE_SNAPSHOT and offline readCommunityProfile without polluting humans", async () => {
    const { qc, registry, runtime, wrapper, renderRail, wsCtx, seedServerFollowing } = await createBotRuntimeFixture()
    seedServerFollowing("srv_a", { ch_a: [{ id: "bot_bob", name: "BobBot", discriminator: "0007" }] })

    // Both teammate bot and human have kind: undefined (owner-scoped isBot gating on GET /members).
    writeCommunityProfilePatches([
      makeProfilePatch("bot_bob", { name: "BobBot", discriminator: "0007", kind: undefined, statusEmoji: "⚡", statusText: "Working on it" }),
      makeProfilePatch("human_peer", { name: "Lin", discriminator: "0008", kind: undefined, statusEmoji: "🔥", statusText: "In the zone" }),
    ], registry)
    runtime.ws.actions.setPresence("bot_bob", "online")
    runtime.ws.actions.setPresence("human_peer", "online")

    const hooks = renderHook(() => ({
      server: useServerFollowingBots("srv_a"),
      profiles: useCanonicalProfilesByUserId(["bot_bob", "human_peer"]),
    }), { wrapper })
    const rail = renderRail("teammate-rail", "ch:ch_a")

    expect(hooks.result.current.server.ch_a?.[0]?.running).toBe(true)
    expect(rail.getByTestId("teammate-rail").textContent).toContain("BobBot")

    const ctx = wsCtx({ serverId: "srv_a", channelId: "ch_a" })

    // Returning to srv_a: bot_bob became Idle (botStatuses: []), scopeUserIds lists ONLY bots.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["bot_bob", "human_peer"],
        scope: "server",
        serverId: "srv_a",
        scopeUserIds: ["bot_bob"],
        botStatuses: [],
      }, ctx)
    })

    await waitFor(() => {
      expect(hooks.result.current.server.ch_a?.[0]?.running).toBe(false)
      expect(rail.getByTestId("teammate-rail").textContent).toBe("")
      expect(readCommunityProfile(hooks.result.current.profiles.get("bot_bob"), "bot_bob")).toMatchObject({
        presence: "online",
        statusEmoji: null,
        statusText: null,
      })
    })
    // Human peer never enters botActivityById and keeps its custom status untouched.
    expect(runtime.ws.get().botActivityById.has("human_peer")).toBe(false)
    expect(readCommunityProfile(hooks.result.current.profiles.get("human_peer"), "human_peer")).toMatchObject({
      presence: "online",
      statusEmoji: "🔥",
      statusText: "In the zone",
    })

    // Human peer (kind: undefined) receiving STATUS_UPDATE("🔥", "In the zone") WITHOUT isBot never enters botActivityById,
    // and subsequent HTTP update to "☕ Coffee" is never overwritten.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:status.update",
        userId: "human_peer",
        statusEmoji: "🔥",
        statusText: "In the zone",
      }, ctx)
    })
    expect(runtime.ws.get().botActivityById.has("human_peer")).toBe(false)
    act(() => {
      writeCommunityProfilePatches([
        makeProfilePatch("human_peer", { name: "Lin", discriminator: "0008", kind: undefined, statusEmoji: "☕", statusText: "Coffee" }),
      ], registry)
    })
    await waitFor(() => {
      expect(readCommunityProfile(hooks.result.current.profiles.get("human_peer"), "human_peer")).toMatchObject({
        presence: "online",
        statusEmoji: "☕",
        statusText: "Coffee",
      })
    })
    expect(runtime.ws.get().botActivityById.has("human_peer")).toBe(false)

    // Non-owned bot (kind: undefined) receiving STATUS_UPDATE with isBot: true DOES update botActivityById.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:status.update",
        userId: "bot_bob",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      }, ctx)
    })
    await waitFor(() => {
      expect(hooks.result.current.server.ch_a?.[0]?.running).toBe(true)
    })

    // Teammate bot goes offline via PRESENCE_SNAPSHOT -> readCommunityProfile hides active preset.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["human_peer"],
        scope: "server",
        serverId: "srv_a",
        scopeUserIds: ["bot_bob"],
        botStatuses: [],
      }, ctx)
    })
    await waitFor(() => {
      expect(readCommunityProfile(hooks.result.current.profiles.get("bot_bob"), "bot_bob")).toMatchObject({
        presence: "offline",
        statusEmoji: null,
        statusText: null,
      })
    })

    rail.unmount()
    hooks.unmount()
    qc.clear()
  })

  it("clears botActivityById on PRESENCE_UPDATE(online: false) so reconnect does not resurrect stale running", async () => {
    const { qc, runtime, wrapper, wsCtx, seedServerFollowing } = await createBotRuntimeFixture()
    seedServerFollowing("srv_drop", { ch_drop: [{ id: "bot_drop", name: "DropBot", discriminator: "0009" }] })
    runtime.ws.actions.setPresence("bot_drop", "online")
    runtime.ws.actions.setBotActivity("bot_drop", "⚡", "Working on it")

    const hook = renderHook(() => useServerFollowingBots("srv_drop"), { wrapper })
    expect(hook.result.current.ch_drop?.[0]?.running).toBe(true)
    const ctx = wsCtx({ channelId: "ch_drop" })

    // Disconnect arrives WITHOUT STATUS_UPDATE(null, null), then bot reconnects Idle.
    act(() => {
      dispatchCommunityWsEvent({ type: "community:presence.update", userId: "bot_drop", online: false }, ctx)
    })
    expect(runtime.ws.get().botActivityById.get("bot_drop")).toBeNull()
    act(() => {
      dispatchCommunityWsEvent({ type: "community:presence.update", userId: "bot_drop", online: true }, ctx)
    })
    await waitFor(() => {
      expect(hook.result.current.ch_drop?.[0]?.running).toBe(false)
    })

    hook.unmount()
    qc.clear()
  })

  it("self-heals stale botActivityById on authoritative HTTP loadAndSeedProfiles while blocking stale in-flight HTTP behind newer WS", async () => {
    const { qc, registry, runtime } = await createBotRuntimeFixture()
    const idleHealPatch = () => [
      makeProfilePatch("bot_heal", { name: "HealBot", discriminator: "1111", kind: "bot", statusEmoji: "💤", statusText: "Idle" }),
    ]

    // Case 1: Missed STATUS_UPDATE(Idle) left bot_heal stuck at running; fresh HTTP profile read returns Idle and self-heals.
    runtime.ws.actions.setPresence("bot_heal", "online")
    runtime.ws.actions.setBotActivity("bot_heal", "⚡", "Working on it")
    await loadAndSeedProfiles(async () => ({ id: "bot_heal" }), idleHealPatch, registry)
    expect(runtime.ws.get().botActivityById.get("bot_heal")).toBeNull()

    // Case 2: In-flight HTTP started before WS STATUS_UPDATE(running); resolving stale HTTP Idle must NOT roll back live WS running.
    let resolveInFlight!: (v: { id: string }) => void
    const inFlight = loadAndSeedProfiles(
      () => new Promise<{ id: string }>((resolve) => { resolveInFlight = resolve }),
      idleHealPatch,
      registry,
    )
    // Wait a tick for loadAndSeedProfiles to capture overlaySnapshot and enter load().
    await new Promise((r) => setTimeout(r, 0))
    runtime.ws.actions.setBotActivity("bot_heal", "⚡", "Working on it")
    resolveInFlight({ id: "bot_heal" })
    await inFlight

    expect(runtime.ws.get().botActivityById.get("bot_heal")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    qc.clear()
  })

  it("seedBotActivityFromPatches honors presenceByUserId==='offline' fallback and sync-ws-project updates tracked non-owned bots without isBot", async () => {
    const { qc, registry, runtime } = await createBotRuntimeFixture()

    // Case 1: Offline bot hydrated via member/roster patch (no presence field on patch, presenceByUserId === "offline")
    // must seed null rather than reviving a stale active preset.
    runtime.ws.actions.setPresence("bot_off_member", "offline")
    seedBotActivityFromPatches(registry, runtime.ws.actions.beginPresenceSnapshot(), [
      makeProfilePatch("bot_off_member", { name: "OfflineBot", discriminator: "2222", kind: "bot", statusEmoji: "⚡", statusText: "Working on it" }),
      makeProfilePatch("human_member", { name: "HumanMember", discriminator: "2223", kind: undefined, statusEmoji: "🔥", statusText: "In the zone" }),
    ])
    expect(runtime.ws.get().botActivityById.get("bot_off_member")).toBeNull()
    expect(runtime.ws.get().botActivityById.has("human_member")).toBe(false)

    // Case 2: Non-owned bot (kind: undefined) already tracked in botActivityById self-heals on member patch Idle,
    // and also updates on legacy/owner STATUS_UPDATE without isBot.
    runtime.ws.actions.setPresence("bot_teammate_tracked", "online")
    runtime.ws.actions.setBotActivity("bot_teammate_tracked", "⚡", "Working on it")
    seedBotActivityFromPatches(registry, runtime.ws.actions.beginPresenceSnapshot(), [
      makeProfilePatch("bot_teammate_tracked", { name: "TeammateBot", discriminator: "2224", kind: undefined, statusEmoji: "💤", statusText: "Idle" }),
    ])
    expect(runtime.ws.get().botActivityById.get("bot_teammate_tracked")).toBeNull()

    projectCommunityWsEventToDb(qc, {
      type: "community:status.update",
      userId: "bot_teammate_tracked",
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
    expect(runtime.ws.get().botActivityById.get("bot_teammate_tracked")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    qc.clear()
  })

  it("uses botRuntimeById as SSOT for owned bots across custom status, idle-main with working clone, and offline states", async () => {
    const { qc, registry, runtime, wrapper, renderRail, seedServerFollowing } = await createBotRuntimeFixture()

    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
      "online",
      { botId: "b1", machineId: "m1", online: false, state: "offline", clones: [] },
    )).toEqual({ state: "offline", isWorking: false, canStop: false, statusEmoji: null, statusText: null })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "🎨", statusText: "Designing" },
      "online",
      { botId: "b1", machineId: "m1", online: false, state: "offline", clones: [] },
    )).toEqual({ state: "offline", isWorking: false, canStop: false, statusEmoji: "🎨", statusText: "Designing" })
    expect(deriveBotRuntimeState(
      { presence: "offline", statusEmoji: "🎨", statusText: "Designing" },
      "offline",
      { botId: "b1", machineId: "m1", online: true, state: "working", clones: [] },
    )).toEqual({ state: "running", isWorking: true, canStop: true, statusEmoji: "🎨", statusText: "Designing" })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji, statusText: BOT_ACTIVITY_PRESETS.idle.text },
      "online",
      { botId: "b1", machineId: "m1", online: true, state: "working", clones: [] },
    )).toEqual({ state: "running", isWorking: true, canStop: true, statusEmoji: null, statusText: null })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: BOT_ACTIVITY_PRESETS.starting.emoji, statusText: BOT_ACTIVITY_PRESETS.starting.text },
      "online",
      { botId: "b1", machineId: "m1", online: true, state: "working", clones: [] },
    )).toMatchObject({ state: "starting", isWorking: true, canStop: false })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: BOT_ACTIVITY_PRESETS.stopping.emoji, statusText: BOT_ACTIVITY_PRESETS.stopping.text },
      "online",
      { botId: "b1", machineId: "m1", online: true, state: "working", clones: [] },
    )).toMatchObject({ state: "stopping", isWorking: true, canStop: false })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
      "online",
      { botId: "b1", machineId: "m1", online: true, state: "idle", clones: [] },
    )).toEqual({ state: "idle", isWorking: false, canStop: false, statusEmoji: null, statusText: null })
    expect(deriveBotRuntimeState(
      { presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
      "online",
      {
        botId: "b1",
        machineId: "m1",
        online: true,
        state: "idle",
        clones: [{ id: "ch_side", purpose: "Task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
      },
    )).toEqual({ state: "running", isWorking: true, canStop: false, statusEmoji: "⚡", statusText: "Working on it" })

    expect(resolveOwnedBotOnlineState({ isActive: false }, "online", {
      botId: "b1", machineId: "m1", online: true, state: "idle", clones: [],
    })).toEqual({ online: false, statusKnown: true })
    expect(resolveOwnedBotOnlineState({ isActive: undefined }, "online")).toEqual({
      online: false, statusKnown: false,
    })
    expect(resolveOwnedBotOnlineState({ isActive: true }, "offline", {
      botId: "b1", machineId: "m1", online: true, state: "idle", clones: [],
    })).toEqual({ online: true, statusKnown: true })
    expect(resolveOwnedBotOnlineState({ isActive: true, presence: "online" }, undefined)).toEqual({
      online: true, statusKnown: true,
    })

    await writeCommunityProfilePatches([
      makeProfilePatch("bot_custom", {
        name: "CustomBot", discriminator: "1010", kind: "bot", ownerUserId: "u_me",
        statusEmoji: "🎨", statusText: "Designing",
      }),
      makeProfilePatch("bot_clone_only", {
        name: "CloneOnlyBot", discriminator: "2020", kind: "bot", ownerUserId: "u_me",
        statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji, statusText: BOT_ACTIVITY_PRESETS.idle.text,
      }),
      makeProfilePatch("bot_no_status", {
        name: "NoStatusBot", discriminator: "3031", kind: "bot", ownerUserId: "u_me",
        statusEmoji: null, statusText: null,
      }),
    ], registry)
    runtime.ws.actions.setPresence("bot_custom", "online")
    runtime.ws.actions.setPresence("bot_clone_only", "online")
    runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "bot_custom", machineId: "m_1", online: true, state: "working", clones: [] },
      {
        botId: "bot_clone_only",
        machineId: "m_1",
        online: true,
        state: "idle",
        clones: [{ id: "ch_side_1", purpose: "Parallel task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
      },
      { botId: "bot_no_status", machineId: "m_1", online: true, state: "working", clones: [] },
    ])
    qc.setQueryData(communityKeys.bots(), {
      bots: [
        { id: "bot_custom", machineId: "m_1", runtime: "codex-cli", isActive: true },
        { id: "bot_clone_only", machineId: "m_1", runtime: "codex-cli", isActive: true },
        { id: "bot_no_status", machineId: "m_1", runtime: "codex-cli", isActive: true },
        { id: "bot_inactive", machineId: "m_1", runtime: "codex-cli", isActive: false },
      ],
    })
    seedServerFollowing("srv_ssot", {
      ch_ssot: [
        { id: "bot_custom", name: "CustomBot", discriminator: "1010" },
        { id: "bot_clone_only", name: "CloneOnlyBot", discriminator: "2020" },
      ],
    })
    qc.setQueryData(communityKeys.dmFollowingBots(), {
      channels: {
        dm_ssot: [
          {
            id: "bot_clone_only",
            name: "CloneOnlyBot",
            discriminator: "2020",
            avatar: null,
            lastActivityAt: "2026-12-11T10:00:00.000Z",
          },
        ],
      },
    })

    const hooks = renderHook(() => ({
      ownedRunning: useRunningOwnedBots(),
      serverFollowing: useServerFollowingBots("srv_ssot"),
      dmFollowing: useDmFollowingBots(),
      customBadge: useBotWorkingBadgeState("bot_custom"),
      cloneOnlyBadge: useBotWorkingBadgeState("bot_clone_only"),
    }), { wrapper })
    const rail = renderRail("ssot-rail", "ch:ch_ssot")
    const dmRail = renderRail("ssot-dm-rail", "dm:dm_ssot")

    expect(hooks.result.current.ownedRunning.runningBots.map((b) => b.id)).toEqual([
      "bot_custom",
      "bot_clone_only",
      "bot_no_status",
    ])
    expect(hooks.result.current.ownedRunning.runningBots.find((b) => b.id === "bot_no_status")).toMatchObject({
      activityEmoji: "⚡",
      activityText: "Working",
    })
    expect(hooks.result.current.customBadge).toMatchObject({
      isWorking: true, statusEmoji: "🎨", statusLabel: "Designing", ownedByViewer: true,
    })
    expect(hooks.result.current.cloneOnlyBadge).toMatchObject({
      isWorking: true, statusEmoji: null, statusLabel: "Working", activeTaskCount: 1, ownedByViewer: true,
    })
    expect(hooks.result.current.serverFollowing.ch_ssot?.find((b) => b.id === "bot_custom")?.running).toBe(true)
    expect(hooks.result.current.serverFollowing.ch_ssot?.find((b) => b.id === "bot_clone_only")?.running).toBe(true)
    expect(hooks.result.current.dmFollowing.dm_ssot?.find((b) => b.id === "bot_clone_only")?.running).toBe(true)
    expect(rail.getByTestId("ssot-rail").textContent).toContain("CustomBot")
    expect(rail.getByTestId("ssot-rail").textContent).toContain("CloneOnlyBot")
    expect(dmRail.getByTestId("ssot-dm-rail").textContent).toContain("CloneOnlyBot")

    // Revoking the deleted sidechat removes bot_clone_only across running list, badge, following, and typing.
    act(() => {
      runtime.ws.actions.revokeChannelAccess(null, "ch_side_1")
    })
    await waitFor(() => {
      expect(hooks.result.current.ownedRunning.runningBots.map((b) => b.id)).toEqual([
        "bot_custom",
        "bot_no_status",
      ])
      expect(hooks.result.current.cloneOnlyBadge.isWorking).toBe(false)
      expect(hooks.result.current.serverFollowing.ch_ssot?.find((b) => b.id === "bot_clone_only")?.running).toBe(false)
      expect(hooks.result.current.dmFollowing.dm_ssot?.find((b) => b.id === "bot_clone_only")?.running).toBe(false)
      expect(rail.getByTestId("ssot-rail").textContent).not.toContain("CloneOnlyBot")
      expect(dmRail.getByTestId("ssot-dm-rail").textContent).not.toContain("CloneOnlyBot")
    })

    hooks.unmount()
    rail.unmount()
    dmRail.unmount()
    qc.clear()
  })

  it(
    "P1-6 & P2-4: makes botRuntimeById SSOT across projections and resolves missing hydrated owned bots offline",
    async () => {
    // Unit assertions for ownedRuntimeHydrated = true when ownedRuntime is absent.
    expect(
      deriveBotRuntimeState(
        { presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
        "online",
        undefined,
        true,
      ),
    ).toEqual({ state: "offline", isWorking: false, canStop: false, statusEmoji: null, statusText: null })
    expect(
      deriveBotRuntimeState(
        { presence: "online", statusEmoji: "🎨", statusText: "Designing" },
        "online",
        undefined,
        true,
      ),
    ).toEqual({ state: "offline", isWorking: false, canStop: false, statusEmoji: "🎨", statusText: "Designing" })
    expect(resolveOwnedBotOnlineState({ isActive: true, presence: "online" }, "online", undefined, true)).toEqual({
      online: false,
      statusKnown: true,
    })
    expect(
      applyLiveBotRuntimeToProfile(
        { id: "b_idb", name: "IdbBot", presence: "online", statusEmoji: "⚡", statusText: "Working on it" },
        "b_idb",
        "online",
        { statusEmoji: "⚡", statusText: "Working on it" },
        undefined,
        true,
      ),
    ).toMatchObject({ presence: "offline", statusEmoji: null, statusText: null })

    const { qc, registry, runtime, wrapper, seedServerFollowing } = await createBotRuntimeFixture()
    try {
      await writeCommunityCollectionChanges(registry, "profiles", [
        {
          ...profileResourceFixture({
            id: "bot_owned_stale",
            name: "OwnedStale",
            discriminator: "1111",
            kind: "bot",
            ownerUserId: "u_me",
            statusEmoji: "⚡",
            statusText: "Working on it",
          }),
          presence: "online",
        },
        {
          ...profileResourceFixture({
            id: "bot_other_live",
            name: "OtherLive",
            discriminator: "2222",
            kind: "bot",
            ownerUserId: "u_other",
            statusEmoji: "⚡",
            statusText: "Working on it",
          }),
          presence: "online",
        },
      ])
      await writeCommunityCollectionChanges(registry, "channels", [
        {
          id: "dm_owned_stale",
          type: "dm",
          serverId: null,
          categoryId: null,
          name: null,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "u_me",
          position: 0,
          archived: false,
          muted: false,
          tags: [],
          pending: false,
          createdAt: "2026-12-28T00:00:00.000Z",
          lastMessageAt: "2026-12-28T00:00:00.000Z",
          messageCount: 1,
        },
      ])
      await writeCommunityCollectionChanges(registry, "channelMemberships", [
        canonicalChannelMembershipRow("dm_owned_stale", "u_me", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_owned_stale", "bot_owned_stale", "access", { source: "explicit" }),
      ])
      qc.setQueryData(communityKeys.bots(), {
        bots: [{ id: "bot_owned_stale", machineId: "m_1", runtime: "codex-cli", isActive: true }],
      })
      seedServerFollowing("srv_p24", {
        ch_p24: [
          { id: "bot_owned_stale", name: "OwnedStale", discriminator: "1111" },
          { id: "bot_other_live", name: "OtherLive", discriminator: "2222" },
        ],
      })

      // 1. P1-2 & P2-4: After empty bot.runtime_snapshot (botRuntimeHydrated === true), missing owned bot
      // resolves offline/idle across ALL surfaces EVEN WHEN stale ws.presenceByUserId is "online",
      // while non-owned bot remains online/working.
      runtime.ws.actions.setPresence("bot_owned_stale", "online")
      runtime.ws.actions.applyBotRuntimeSnapshot([])

      const hooks = renderHook(() => ({
        dms: useDmProjection(),
        allProfiles: useCanonicalProfilesByUserId(),
        scopedProfiles: useCanonicalProfilesByUserId(["bot_owned_stale", "bot_other_live"]),
        singleOwned: useCanonicalCommunityProfile("bot_owned_stale"),
        badgeOwned: useBotWorkingBadgeState("bot_owned_stale"),
        runningOwned: useRunningOwnedBots(),
        following: useServerFollowingBots("srv_p24"),
      }), { wrapper })
      try {
        await waitFor(() => {
          expect(hooks.result.current.dms?.find((d) => d.id === "dm_owned_stale")?.status).toBe("offline")
        })
        expect(hooks.result.current.allProfiles.get("bot_owned_stale")).toMatchObject({
          presence: "offline",
          statusEmoji: null,
          statusText: null,
        })
        expect(hooks.result.current.scopedProfiles.get("bot_owned_stale")).toMatchObject({
          presence: "offline",
          statusEmoji: null,
          statusText: null,
        })
        expect(hooks.result.current.singleOwned).toMatchObject({
          presence: "offline",
          statusEmoji: null,
          statusText: null,
        })
        expect(hooks.result.current.badgeOwned.isWorking).toBe(false)
        expect(hooks.result.current.runningOwned.runningBots).toEqual([])
        expect(
          hooks.result.current.following.ch_p24?.find((b) => b.id === "bot_owned_stale")?.running,
        ).toBe(false)
        expect(
          hooks.result.current.following.ch_p24?.find((b) => b.id === "bot_other_live")?.running,
        ).toBe(true)

        // 2. P1-6: botRuntimeById overrides conflicting presenceByUserId & botActivityById across all projections.
        act(() => {
          runtime.ws.actions.setPresence("bot_owned_stale", "offline")
          runtime.ws.actions.setBotActivity("bot_owned_stale", "⚡", "Working on it")
          runtime.ws.actions.applyBotRuntimeUpdate([
            { botId: "bot_owned_stale", machineId: "m_1", online: true, state: "idle", clones: [] },
          ])
        })
        await waitFor(() => {
          expect(hooks.result.current.dms?.find((d) => d.id === "dm_owned_stale")?.status).toBe("online")
          expect(hooks.result.current.singleOwned).toMatchObject({
            presence: "online",
            statusEmoji: null,
            statusText: null,
          })
          expect(hooks.result.current.scopedProfiles.get("bot_owned_stale")).toMatchObject({
            presence: "online",
            statusEmoji: null,
            statusText: null,
          })
        })
      } finally {
        hooks.unmount()
      }
    } finally {
      qc.clear()
    }
  })

  it(
    "P1-8: resolves sidechat titles across collapsed DM events and cold-start deduplicated hydration",
    async () => {
    const { qc, registry, runtime, wrapper } = await createBotRuntimeFixture()
    const channelGetSpy = vi.spyOn(webSdk.channels, "get").mockImplementation(async (id: string) => {
      if (id === "ch_cold_fail") throw new Error("not found")
      return { id, name: `Hydrated ${id}` } as never
    })
    try {
      await writeCommunityProfilePatches([
        makeProfilePatch("bot_side", {
          name: "SideBot",
          discriminator: "7070",
          kind: "bot",
          ownerUserId: "u_me",
        }),
      ], registry)
      qc.setQueryData(communityKeys.bots(), {
        bots: [{ id: "bot_side", machineId: "m_1", runtime: "codex-cli", isActive: true }],
      })

      // 1. Collapsed DM folder: parent DM is NOT in collections.channels; placeholder "New chat"
      // on child_create MUST NOT pollute channelTitleById, while real titles populate & update it.
      projectCommunityWsEventToDb(qc, {
        type: "community:channel.child_create",
        parentChannelId: "dm_collapsed",
        channel: {
          id: "ch_placeholder_create",
          type: "thread",
          serverId: null,
          categoryId: null,
          name: "New chat",
          topic: "",
          parentChannelId: "dm_collapsed",
          parentMessageId: null,
          creatorId: "u_me",
          position: 0,
          archived: false,
          createdAt: "2026-12-28T00:00:00.000Z",
          lastMessageAt: "2026-12-28T00:00:00.000Z",
          messageCount: 1,
        },
      })
      expect(runtime.ws.get().channelTitleById.has("ch_placeholder_create")).toBe(false)

      // Seed an IDB channel row with literal "New chat" placeholder (P1-3) — MUST still hydrate!
      await writeCommunityCollectionChanges(registry, "channels", [
        {
          id: "ch_idb_new_chat",
          type: "thread",
          serverId: null,
          categoryId: null,
          name: "New chat",
          topic: "",
          parentChannelId: "dm_collapsed",
          parentMessageId: null,
          creatorId: "u_me",
          position: 0,
          archived: false,
          muted: false,
          tags: [],
          pending: false,
          createdAt: "2026-12-28T00:00:00.000Z",
          lastMessageAt: "2026-12-28T00:00:00.000Z",
          messageCount: 1,
        },
      ])

      projectCommunityWsEventToDb(qc, {
        type: "community:channel.child_create",
        parentChannelId: "dm_collapsed",
        channel: {
          id: "ch_collapsed",
          type: "thread",
          serverId: null,
          categoryId: null,
          name: "Initial Topic",
          topic: "",
          parentChannelId: "dm_collapsed",
          parentMessageId: null,
          creatorId: "u_me",
          position: 0,
          archived: false,
          createdAt: "2026-12-28T00:00:00.000Z",
          lastMessageAt: "2026-12-28T00:00:00.000Z",
          messageCount: 1,
        },
      })
      expect(runtime.ws.get().channelTitleById.get("ch_collapsed")).toBe("Initial Topic")

      projectCommunityWsEventToDb(qc, {
        type: "community:channel.child_update",
        parentChannelId: "dm_collapsed",
        channelId: "ch_collapsed",
        changes: { name: "Renamed Collapsed Topic" },
      })
      expect(runtime.ws.get().channelTitleById.get("ch_collapsed")).toBe("Renamed Collapsed Topic")

      // 2. Active working clones include channelTitleById, missing cold start, IDB "New chat", and failing 404.
      runtime.ws.actions.applyBotRuntimeSnapshot([
        {
          botId: "bot_side",
          machineId: "m_1",
          online: true,
          state: "idle",
          clones: [
            { id: "ch_collapsed", purpose: "New chat", status: "working", createdAt: "2026-12-28T00:00:01.000Z" },
            { id: "ch_cold_1", purpose: "New chat", status: "working", createdAt: "2026-12-28T00:00:02.000Z" },
            { id: "ch_idb_new_chat", purpose: "New chat", status: "working", createdAt: "2026-12-28T00:00:03.000Z" },
            { id: "ch_cold_fail", purpose: "New chat", status: "working", createdAt: "2026-12-28T00:00:04.000Z" },
          ],
        },
      ])

      // Mount BOTH useActiveSessions and useBotWorkingBadgeState simultaneously to verify deduplication.
      const hooks = renderHook(() => ({
        sessions: useActiveSessions({ enabled: true }),
        badge: useBotWorkingBadgeState("bot_side"),
      }), { wrapper })
      try {
        await waitFor(() => {
          const purposes = hooks.result.current.badge.tasks.map((t) => t.purpose)
          expect(purposes).toEqual([
            "Renamed Collapsed Topic",
            "Hydrated ch_cold_1",
            "Hydrated ch_idb_new_chat",
            "New chat",
          ])
        })
        const sessionPurposes = hooks.result.current.sessions.botGroups[0]?.tasks.map((t) => t.purpose)
        expect(sessionPurposes).toEqual([
          "Renamed Collapsed Topic",
          "Hydrated ch_cold_1",
          "Hydrated ch_idb_new_chat",
          "New chat",
        ])

        // Deduplicated: each missing/placeholder ID fetched ONCE total, ch_collapsed fetched 0 times.
        const fetchedIds = channelGetSpy.mock.calls.map(([id]) => id)
        expect(fetchedIds.filter((id) => id === "ch_cold_1")).toHaveLength(1)
        expect(fetchedIds.filter((id) => id === "ch_idb_new_chat")).toHaveLength(1)
        expect(fetchedIds.filter((id) => id === "ch_cold_fail")).toHaveLength(1)
        expect(fetchedIds).not.toContain("ch_collapsed")

        // channel.update also keeps tracked channelTitleById entries fresh.
        act(() => {
          projectCommunityWsEventToDb(qc, {
            type: "community:channel.update",
            serverId: null,
            channelId: "ch_collapsed",
            changes: { name: "Updated Via Channel Update" },
          })
        })
        expect(runtime.ws.get().channelTitleById.get("ch_collapsed")).toBe("Updated Via Channel Update")

        // Delete event removes cached title cleanly.
        act(() => {
          projectCommunityWsEventToDb(qc, {
            type: "community:channel.delete",
            serverId: null,
            channelId: "ch_collapsed",
            parentChannelId: "dm_collapsed",
          })
        })
        expect(runtime.ws.get().channelTitleById.has("ch_collapsed")).toBe(false)

        // Account switch while a cold title fetch is in flight drops the stale write,
        // resets tracker on the new epoch, and >8 missing IDs continue hydrating in bounded batches (P2-3).
        let resolveStale!: (value: { id: string; name: string }) => void
        channelGetSpy.mockImplementationOnce(() => (
          new Promise((resolve) => {
            resolveStale = resolve as (value: { id: string; name: string }) => void
          }) as never
        ))
        act(() => {
          runtime.ws.actions.applyBotRuntimeUpdate([
            {
              botId: "bot_side",
              machineId: "m_1",
              online: true,
              state: "idle",
              clones: [
                {
                  id: "ch_stale_inflight",
                  purpose: "New chat",
                  status: "working",
                  createdAt: "2026-12-28T00:00:04.000Z",
                },
              ],
            },
          ])
        })
        await waitFor(() => expect(resolveStale).toBeDefined())
        act(() => {
          runtime.ws.actions.activateProfileAccount("u_other_account")
        })
        await act(async () => {
          resolveStale({ id: "ch_stale_inflight", name: "Stale Account Title" })
          await Promise.resolve()
        })
        expect(runtime.ws.get().channelTitleById.has("ch_stale_inflight")).toBe(false)

        // New epoch hydrates 10 missing IDs across two bounded batches (8 + 2) without looping.
        channelGetSpy.mockClear()
        const tenClones = Array.from({ length: 10 }, (_, idx) => ({
          id: `ch_batch_${idx + 1}`,
          purpose: "New chat",
          status: "working" as const,
          createdAt: `2026-12-28T00:01:${String(idx).padStart(2, "0")}.000Z`,
        }))
        act(() => {
          runtime.ws.actions.applyBotRuntimeSnapshot([
            { botId: "bot_side", machineId: "m_1", online: true, state: "idle", clones: tenClones },
          ])
        })
        await waitFor(() => {
          expect(runtime.ws.get().channelTitleById.get("ch_batch_10")).toBe("Hydrated ch_batch_10")
        })
        expect(channelGetSpy).toHaveBeenCalledTimes(10)

        // Settled LRU eviction helper bounds settled set size (P2-4).
        const settled = new Set<string>()
        recordSettledChannelTitle(settled, "a", 2)
        recordSettledChannelTitle(settled, "b", 2)
        recordSettledChannelTitle(settled, "c", 2)
        expect([...settled]).toEqual(["b", "c"])

        // Follow-up #11: channel.update with literal "New chat" clears placeholder from channelTitleById.
        act(() => {
          runtime.ws.actions.setChannelTitle("ch_upd_placeholder", "Real Topic")
          projectCommunityWsEventToDb(qc, {
            type: "community:channel.update",
            serverId: null,
            channelId: "ch_upd_placeholder",
            changes: { name: "New chat" },
          })
        })
        expect(runtime.ws.get().channelTitleById.has("ch_upd_placeholder")).toBe(false)

        // Follow-up #10: concurrent renders adding missing IDs while fetches are in-flight
        // never exceed 8 concurrent webSdk.channels.get calls and still resolve all 12.
        const deferred = new Map<string, () => void>()
        let inFlightNow = 0
        let peakInFlight = 0
        channelGetSpy.mockReset()
        channelGetSpy.mockImplementation((channelId: string) => {
          inFlightNow += 1
          peakInFlight = Math.max(peakInFlight, inFlightNow)
          return new Promise((resolve) => {
            deferred.set(channelId, () => {
              inFlightNow -= 1
              resolve({ id: channelId, name: `Conc ${channelId}` })
            })
          })
        })
        const firstSix = Array.from({ length: 6 }, (_, idx) => ({
          id: `ch_conc_${idx + 1}`,
          purpose: "New chat",
          status: "working" as const,
          createdAt: `2026-12-28T00:02:${String(idx).padStart(2, "0")}.000Z`,
        }))
        const allTwelve = Array.from({ length: 12 }, (_, idx) => ({
          id: `ch_conc_${idx + 1}`,
          purpose: "New chat",
          status: "working" as const,
          createdAt: `2026-12-28T00:02:${String(idx).padStart(2, "0")}.000Z`,
        }))
        act(() => {
          runtime.ws.actions.applyBotRuntimeSnapshot([
            { botId: "bot_side", machineId: "m_1", online: true, state: "idle", clones: firstSix },
          ])
        })
        await waitFor(() => expect(deferred.size).toBe(6))
        // Add 6 more while first 6 are still in-flight -> only 2 additional slots may start (total 8).
        act(() => {
          runtime.ws.actions.applyBotRuntimeSnapshot([
            { botId: "bot_side", machineId: "m_1", online: true, state: "idle", clones: allTwelve },
          ])
        })
        await waitFor(() => expect(deferred.size).toBe(8))
        expect(peakInFlight).toBe(8)
        // Resolve the first 8 -> remaining 4 hydrate cleanly without exceeding 8 concurrent.
        await act(async () => {
          for (const finish of [...deferred.values()]) finish()
          deferred.clear()
          await Promise.resolve()
        })
        await waitFor(() => expect(deferred.size).toBe(4))
        expect(peakInFlight).toBe(8)
        await act(async () => {
          for (const finish of [...deferred.values()]) finish()
          deferred.clear()
          await Promise.resolve()
        })
        await waitFor(() => {
          expect(runtime.ws.get().channelTitleById.get("ch_conc_12")).toBe("Conc ch_conc_12")
        })
        expect(channelGetSpy).toHaveBeenCalledTimes(12)

        // P1-4: Two-caller wake-up — Caller B blocked at availableSlots === 0 wakes when Caller A frees a slot;
        // Caller C unmounting while blocked cleans up its waiter without ever fetching.
        deferred.clear()
        channelGetSpy.mockClear()
        const callerAIds = Array.from({ length: 8 }, (_, idx) => `ch_wait_a_${idx + 1}`)
        const callerA = renderHook(() => useResolvedChannelTitles(callerAIds, true), { wrapper })
        const callerB = renderHook(() => useResolvedChannelTitles(["ch_wait_b_1"], true), { wrapper })
        const callerC = renderHook(() => useResolvedChannelTitles(["ch_wait_c_1"], true), { wrapper })
        try {
          await waitFor(() => expect(deferred.size).toBe(8))
          expect(deferred.has("ch_wait_b_1")).toBe(false)
          expect(deferred.has("ch_wait_c_1")).toBe(false)
          callerC.unmount()
          // Free 1 slot in Caller A -> Caller B wakes up automatically and fetches ch_wait_b_1.
          await act(async () => {
            deferred.get("ch_wait_a_1")?.()
            deferred.delete("ch_wait_a_1")
            await Promise.resolve()
          })
          await waitFor(() => expect(deferred.has("ch_wait_b_1")).toBe(true))
          expect(deferred.has("ch_wait_c_1")).toBe(false)
          await act(async () => {
            for (const finish of [...deferred.values()]) finish()
            deferred.clear()
            await Promise.resolve()
          })
          await waitFor(() => {
            expect(callerB.result.current.get("ch_wait_b_1")?.name).toBe("Conc ch_wait_b_1")
          })
        } finally {
          callerA.unmount()
          callerB.unmount()
        }

        // R2-P2-8: Bot idle status.update clears 30s wake typing (while active status keeps typing).
        act(() => {
          applyTypingIndicator(qc, "dm:dm_wake_clear", "bot_side", "SideBot", 30_000)
          projectCommunityWsEventToDb(qc, {
            type: "community:status.update",
            userId: "bot_side",
            isBot: true,
            statusEmoji: "⚡",
            statusText: "Working on it",
          })
        })
        expect(runtime.ui.get().typingByScope.get("dm:dm_wake_clear")?.has("bot_side")).toBe(true)
        act(() => {
          projectCommunityWsEventToDb(qc, {
            type: "community:status.update",
            userId: "bot_side",
            isBot: true,
            statusEmoji: null,
            statusText: null,
          })
        })
        expect(runtime.ui.get().typingByScope.get("dm:dm_wake_clear")).toBeUndefined()

        // Preview / Storybook profiles must NEVER trigger HTTP channel title hydration.
        channelGetSpy.mockClear()
        const previewProfiles = new Map([
          ["bot_side", { id: "bot_side", name: "SideBot", kind: "bot" as const, ownerUserId: "u_me" }],
        ])
        const previewWrapper = ({ children }: { children?: ReactNode }) => (
          <CommunityPreviewProfileOwner profiles={previewProfiles}>
            {wrapper({ children })}
          </CommunityPreviewProfileOwner>
        )
        const previewHook = renderHook(() => useBotWorkingBadgeState("bot_side"), { wrapper: previewWrapper })
        await Promise.resolve()
        expect(channelGetSpy).not.toHaveBeenCalled()
        previewHook.unmount()

        // R3-P2-1: Transient 5xx / offline errors retry on reconnect/online (never tight-loop),
        // permanent 404 settles, and stale in-flight GET cannot overwrite WS rename or delete.
        channelGetSpy.mockReset()
        const transientDeferred = new Map<string, { resolve: (v: { id: string; name?: string | null }) => void }>()
        let ch500Calls = 0
        let chNetCalls = 0
        let ch404Calls = 0
        channelGetSpy.mockImplementation((channelId: string) => {
          if (channelId === "ch_r3_500") {
            ch500Calls += 1
            if (ch500Calls === 1) return Promise.reject({ status: 500 })
            return Promise.resolve({ id: channelId, name: "Recovered 500" })
          }
          if (channelId === "ch_r3_net") {
            chNetCalls += 1
            if (chNetCalls === 1) return Promise.reject(new TypeError("Failed to fetch"))
            return Promise.resolve({ id: channelId, name: "Recovered Online" })
          }
          if (channelId === "ch_r3_404") {
            ch404Calls += 1
            return Promise.reject({ status: 404 })
          }
          return new Promise((resolve) => {
            transientDeferred.set(channelId, { resolve })
          })
        })

        act(() => {
          runtime.ws.actions.markAccessConnected()
          runtime.ws.actions.applyBotRuntimeSnapshot([
            {
              botId: "bot_side",
              machineId: "m_1",
              online: true,
              state: "idle",
              clones: [
                {
                  id: "ch_r3_clone_rename",
                  purpose: "New chat",
                  status: "working",
                  createdAt: "2026-12-28T00:05:00.000Z",
                },
              ],
            },
          ])
        })
        const r3Ids = ["ch_r3_500", "ch_r3_net", "ch_r3_404", "ch_r3_rename", "ch_r3_delete"]
        const r3Hook = renderHook(() => useResolvedChannelTitles(r3Ids, true), { wrapper })
        try {
          await waitFor(() => {
            expect(ch500Calls).toBe(1)
            expect(chNetCalls).toBe(1)
            expect(ch404Calls).toBe(1)
            expect(transientDeferred.has("ch_r3_rename")).toBe(true)
            expect(transientDeferred.has("ch_r3_delete")).toBe(true)
          })
          // No tight retry loop after transient failures.
          await act(async () => { await Promise.resolve() })
          expect(ch500Calls).toBe(1)
          expect(chNetCalls).toBe(1)

          // WS rename arrives for DM/sidechat and tracked clone even though channelTitleById never held "New chat".
          act(() => {
            projectCommunityWsEventToDb(qc, {
              type: "community:channel.update",
              serverId: null,
              channelId: "ch_r3_rename",
              changes: { name: "Fresh WS Name" },
            })
            projectCommunityWsEventToDb(qc, {
              type: "community:channel.update",
              serverId: "srv_1",
              channelId: "ch_r3_clone_rename",
              changes: { name: "Clone WS Name" },
            })
            projectCommunityWsEventToDb(qc, {
              type: "community:channel.delete",
              serverId: null,
              channelId: "ch_r3_delete",
            })
          })
          expect(runtime.ws.get().channelTitleById.get("ch_r3_rename")).toBe("Fresh WS Name")
          expect(runtime.ws.get().channelTitleById.get("ch_r3_clone_rename")).toBe("Clone WS Name")

          // Stale in-flight GET resolutions must NOT overwrite WS rename or resurrect deleted channel.
          await act(async () => {
            transientDeferred.get("ch_r3_rename")?.resolve({ id: "ch_r3_rename", name: "Old HTTP Name" })
            transientDeferred.get("ch_r3_delete")?.resolve({ id: "ch_r3_delete", name: "Zombie Name" })
            await Promise.resolve()
          })
          expect(runtime.ws.get().channelTitleById.get("ch_r3_rename")).toBe("Fresh WS Name")
          expect(runtime.ws.get().channelTitleById.has("ch_r3_delete")).toBe(false)

          // WS disconnect + reconnect clears failed set and retries 500 + net without re-fetching permanent 404.
          act(() => {
            runtime.ws.actions.markAccessDisconnected()
            runtime.ws.actions.markAccessConnected()
          })
          await waitFor(() => {
            expect(runtime.ws.get().channelTitleById.get("ch_r3_500")).toBe("Recovered 500")
            expect(runtime.ws.get().channelTitleById.get("ch_r3_net")).toBe("Recovered Online")
          })
          expect(ch404Calls).toBe(1)

          // onlineManager offline -> online also retries transient failures cleanly.
          let onlineRetryCalls = 0
          channelGetSpy.mockImplementation((channelId: string) => {
            if (channelId === "ch_r3_online") {
              onlineRetryCalls += 1
              if (onlineRetryCalls === 1) return Promise.reject(new DOMException("Aborted", "AbortError"))
              return Promise.resolve({ id: channelId, name: "Recovered After Online" })
            }
            return Promise.resolve({ id: channelId, name: null })
          })
          const onlineHook = renderHook(() => useResolvedChannelTitles(["ch_r3_online"], true), { wrapper })
          try {
            await waitFor(() => expect(onlineRetryCalls).toBe(1))
            await act(async () => {
              onlineManager.setOnline(false)
              onlineManager.setOnline(true)
              await Promise.resolve()
            })
            await waitFor(() => {
              expect(runtime.ws.get().channelTitleById.get("ch_r3_online")).toBe("Recovered After Online")
            })
          } finally {
            onlineManager.setOnline(true)
            onlineHook.unmount()
          }
        } finally {
          r3Hook.unmount()
        }
      } finally {
        hooks.unmount()
      }
    } finally {
      channelGetSpy.mockRestore()
      qc.clear()
    }
  })

  it(
    "R3-P1-1: applyLiveBotRuntimeToProfile clears persisted active status for offline non-owned bots",
    () => {
      const offlineActive = applyLiveBotRuntimeToProfile(
        {
          id: "bot_non_owned",
          name: "OtherBot",
          discriminator: "1234",
          kind: "bot",
          presence: "online",
          statusEmoji: "⚡",
          statusText: "Working",
        },
        "bot_non_owned",
        "offline",
        undefined,
      )
      expect(offlineActive).toMatchObject({
        id: "bot_non_owned",
        presence: "offline",
        statusEmoji: null,
        statusText: null,
      })

      const offlineCustom = applyLiveBotRuntimeToProfile(
        {
          id: "bot_custom",
          name: "CustomBot",
          discriminator: "5678",
          kind: "bot",
          presence: "online",
          statusEmoji: "🎨",
          statusText: "Designing",
        },
        "bot_custom",
        "offline",
        undefined,
      )
      expect(offlineCustom).toMatchObject({
        id: "bot_custom",
        presence: "offline",
        statusEmoji: "🎨",
        statusText: "Designing",
      })

      // R3-P1-1 (review): Humans with custom status matching a bot preset keep their status offline.
      const offlineHumanWithPreset = applyLiveBotRuntimeToProfile(
        {
          id: "u_human_preset",
          name: "Alice",
          discriminator: "0001",
          kind: "human",
          presence: "online",
          statusEmoji: "⚡",
          statusText: "Working",
        },
        "u_human_preset",
        "offline",
        undefined,
      )
      expect(offlineHumanWithPreset).toMatchObject({
        id: "u_human_preset",
        presence: "offline",
        statusEmoji: "⚡",
        statusText: "Working",
      })
    },
  )

  it("reads frozen EMPTY_WS_STORE safely through useCommunityWsSelector when store is null or disabled", async () => {
    const { qc, runtime } = await createBotRuntimeFixture()
    runtime.ws.actions.applyBotRuntimeSnapshot([])
    expect(runtime.ws.get().botRuntimeHydrated).toBe(true)

    const { result, unmount } = renderHook(() => ({
      fromNull: useCommunityWsSelector(null, (s) => s.botRuntimeHydrated),
      disabled: useCommunityWsSelector(runtime.ws, (s) => s.botRuntimeHydrated, { enabled: false }),
      enabled: useCommunityWsSelector(runtime.ws, (s) => s.botRuntimeHydrated),
    }))

    expect(Object.isFrozen(EMPTY_WS_STORE)).toBe(true)
    expect(Object.isFrozen(EMPTY_WS_STORE.state)).toBe(true)
    expect(result.current).toEqual({ fromNull: false, disabled: false, enabled: true })

    unmount()
    qc.clear()
  })

  it(
    "revoking a clone's channel access aligns canonical profiles, ws-store, and all surfaces to idle",
    async () => {
      const now = "2026-12-29T10:00:00.000Z"
      const revokedRuntime = {
        botId: "bot_revoked_clone",
        machineId: "m_1",
        online: true,
        state: "idle" as const,
        clones: [
          {
            id: "ch_revoked_clone",
            purpose: "Private channel task",
            status: "working" as const,
            createdAt: now,
          },
        ],
      }

      // Direct unit check on applyLiveBotRuntimeToProfile with channelAccessScopes.
      const baseProfile = {
        id: "bot_revoked_clone",
        name: "RevokedCloneBot",
        discriminator: "4321",
        kind: "bot" as const,
        ownerUserId: "u_me",
        presence: "online" as const,
        statusEmoji: "⚡",
        statusText: "Working on it",
      }
      const revokedScopes = new Map([["ch_revoked_clone", { revoked: true }]])
      expect(
        applyLiveBotRuntimeToProfile(
          baseProfile,
          "bot_revoked_clone",
          "online",
          { statusEmoji: "⚡", statusText: "Working on it" },
          revokedRuntime,
          false,
          revokedScopes,
        ),
      ).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })

      const { qc, registry, runtime, wrapper } = await createBotRuntimeFixture()
      try {
        await writeCommunityCollectionChanges(registry, "profiles", [
          {
            ...profileResourceFixture({
              id: "bot_revoked_clone",
              name: "RevokedCloneBot",
              discriminator: "4321",
              kind: "bot",
              ownerUserId: "u_me",
              statusEmoji: "⚡",
              statusText: "Working on it",
            }),
            presence: "online",
          },
        ])
        qc.setQueryData(communityKeys.bots(), {
          bots: [
            {
              id: "bot_revoked_clone",
              machineId: "m_1",
              runtime: "claude",
              modelName: "claude-sonnet-4-6",
              reasoningEffort: null,
              runtimeConfigRevision: 1,
              isActive: true,
            },
          ],
          observed: true,
        })

        act(() => {
          runtime.ws.actions.applyBotRuntimeSnapshot([revokedRuntime])
          runtime.ws.actions.setBotActivity("bot_revoked_clone", "⚡", "Working on it")
        })

        const hooks = renderHook(
          () => ({
            projection: useCanonicalProfilesProjection(["bot_revoked_clone"]),
            single: useCanonicalCommunityProfile("bot_revoked_clone"),
            badge: useBotWorkingBadgeState("bot_revoked_clone"),
            runningOwned: useRunningOwnedBots(),
          }),
          { wrapper },
        )

        try {
          await waitFor(() => {
            expect(hooks.result.current.projection.data.get("bot_revoked_clone")?.statusText).toBe("Working on it")
            expect(hooks.result.current.single?.statusText).toBe("Working on it")
            expect(hooks.result.current.badge.isWorking).toBe(true)
            expect(hooks.result.current.runningOwned.runningBots.map((b) => b.id)).toEqual(["bot_revoked_clone"])
          })
          expect(runtime.ws.get().botActivityById.get("bot_revoked_clone")).toEqual({
            statusEmoji: "⚡",
            statusText: "Working on it",
          })

          // Unrelated channel scope change keeps working state intact.
          act(() => {
            runtime.ws.actions.observeChannelScope("srv_1", "ch_unrelated")
          })
          expect(hooks.result.current.projection.data.get("bot_revoked_clone")?.statusText).toBe("Working on it")
          expect(hooks.result.current.single?.statusText).toBe("Working on it")

          // Revoking the clone's bound channel aligns MemberList/Friends, single profile, DM badge,
          // Combo Live, and ws-store to idle immediately.
          act(() => {
            runtime.ws.actions.revokeChannelAccess("srv_1", "ch_revoked_clone")
          })
          await waitFor(() => {
            const projected = hooks.result.current.projection.data.get("bot_revoked_clone")
            expect(projected).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })
            expect(deriveBotRuntimeState(projected).state).toBe("idle")
            expect(hooks.result.current.single).toMatchObject({
              presence: "online",
              statusEmoji: null,
              statusText: null,
            })
            expect(hooks.result.current.badge.isWorking).toBe(false)
            expect(hooks.result.current.runningOwned.runningBots).toEqual([])
            expect(runtime.ws.get().botActivityById.get("bot_revoked_clone")).toBeNull()
          })

          // Reverse order: subsequent runtime update while channel is already revoked also suppresses activity.
          act(() => {
            runtime.ws.actions.setBotActivity("bot_revoked_clone", "⚡", "Working on it")
            runtime.ws.actions.applyBotRuntimeUpdate([revokedRuntime])
          })
          expect(runtime.ws.get().botActivityById.get("bot_revoked_clone")).toBeNull()
          expect(hooks.result.current.projection.data.get("bot_revoked_clone")).toMatchObject({
            statusEmoji: null,
            statusText: null,
          })
        } finally {
          hooks.unmount()
        }
      } finally {
        qc.clear()
      }
    },
  )
})

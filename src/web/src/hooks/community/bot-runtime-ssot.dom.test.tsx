import { BOT_ACTIVITY_PRESETS } from "@alook/shared"
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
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
import { useCanonicalCommunityProfile, useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { applyTypingIndicator } from "@/lib/community/messages/typing"
import { applyBotFollowUpdateToCache, useChannelFollowingBots } from "@/hooks/community/use-channel-following-bots"
import { useRunningOwnedBots } from "@/hooks/community/use-running-owned-bots"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"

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
    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_alli", profileResourceFixture({
        id: "bot_alli",
        name: "Alli",
        discriminator: "6011",
        kind: "bot",
        statusEmoji: "💤",
        statusText: "Idle",
      })),
    ], registry)
    runtime.ws.actions.setPresence("bot_alli", "online")

    // Bot follows both ch_a and ch_b.
    qc.setQueryData(communityKeys.channelFollowingBots("ch_a"), {
      bots: [{ id: "bot_alli", name: "Alli", discriminator: "6011", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_1"), {
      channels: {
        ch_a: [{ id: "bot_alli", name: "Alli", discriminator: "6011", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
        ch_b: [{ id: "bot_alli", name: "Alli", discriminator: "6011", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
      },
    })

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
    const { vi } = await import("vitest")
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")

    vi.useFakeTimers()
    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    try {
      const view = render(
        createElement(
          CommunityTestProvider,
          { client: qc, registry, userId: "u_me", retainOwner: true },
          createElement("div", { "data-testid": "dm-rail" }, createElement(ComposerAccessoryRail, {
            typingScope: "dm:dm_1",
            scrollCount: 0,
            scrollMode: "scroll",
            onScroll: () => {},
          })),
        ),
      )

      const dmContext = {
        deliveryMode: "single" as const,
        queryClient: qc,
        communityStore: runtime.ui,
        wsStore: runtime.ws,
        sub: { dmConversationId: "dm_1" },
        viewerUserIdRef: { current: "u_me" },
        matchesFocus: (ev: { channelId?: string }) => ev.channelId === "dm_1",
      }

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
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
      expect(screen.getByTestId("dm-rail").textContent).toContain("is typing")

      // Still visible past the 8s human timeout (proving 30s ttlMs prevents premature drop).
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")

      // Expires at exact 30_000ms TTL.
      act(() => {
        vi.advanceTimersByTime(20_000)
      })
      expect(screen.getByTestId("dm-rail").textContent).toBe("")

      // Explicit typing.stop clears immediately.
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
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
      act(() => {
        dispatchCommunityWsEvent({
          type: "community:typing.stop",
          channelId: "dm_1",
          userId: "bot_dm",
        }, dmContext)
      })
      expect(screen.getByTestId("dm-rail").textContent).toBe("")

      // PRESENCE_UPDATE(online: false) clears stateless 30s wake-typing immediately.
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
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
      act(() => {
        dispatchCommunityWsEvent({
          type: "community:presence.update",
          userId: "bot_dm",
          online: false,
        }, dmContext)
      })
      expect(screen.getByTestId("dm-rail").textContent).toBe("")

      // PRESENCE_SNAPSHOT omitting bot clears stateless 30s wake-typing immediately.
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
      expect(screen.getByTestId("dm-rail").textContent).toContain("Alli")
      act(() => {
        dispatchCommunityWsEvent({
          type: "community:presence.snapshot",
          onlineUserIds: [],
          scope: "direct",
          scopeUserIds: ["bot_dm"],
          botStatuses: [],
        }, dmContext)
      })
      expect(screen.getByTestId("dm-rail").textContent).toBe("")

      view.unmount()
    } finally {
      vi.useRealTimers()
      qc.clear()
    }
  })

  it("seeds statusEmoji and statusText into canonical profiles via botProfilePatch", async () => {
    const { botProfilePatch } = await import("@/lib/community/bots/bots")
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
    expect(patch.status).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
  })

  it("lights up channel header, sidebar, and bottom typing on cold entry without any full ProfileRow (no MemberList or ProfileCard opened)", async () => {
    const { renderHook } = await import("@/test/react-dom-harness")
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    const {
      useChannelFollowingBots,
      useServerFollowingBots,
    } = await import("@/hooks/community/use-channel-following-bots")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    // Cold entry: NO row for bot_cold in collections.profiles (neither MemberList nor ProfileCard was ever opened).
    expect(registry.collections.profiles.get("bot_cold")).toBeUndefined()

    qc.setQueryData(communityKeys.channelFollowingBots("ch_cold"), {
      bots: [{ id: "bot_cold", name: "Coder", discriminator: "3041", avatar: null, lastActivityAt: "2026-12-11T15:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_cold"), {
      channels: {
        ch_cold: [{ id: "bot_cold", name: "Coder", discriminator: "3041", avatar: null, lastActivityAt: "2026-12-11T15:00:00.000Z" }],
      },
    })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const hooks = renderHook(() => ({
      channel: useChannelFollowingBots("ch_cold"),
      server: useServerFollowingBots("srv_cold"),
    }), { wrapper })

    const railView = render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId: "u_me", retainOwner: true },
        createElement("div", { "data-testid": "cold-rail" }, createElement(ComposerAccessoryRail, {
          typingScope: "ch:ch_cold",
          scrollCount: 0,
          scrollMode: "scroll",
          onScroll: () => {},
        })),
      ),
    )

    const wsCtx = {
      deliveryMode: "single" as const,
      queryClient: qc,
      communityStore: runtime.ui,
      wsStore: runtime.ws,
      sub: { channelId: "ch_cold" },
      viewerUserIdRef: { current: "u_me" },
      matchesFocus: (ev: { channelId?: string }) => ev.channelId === "ch_cold",
    }

    // Initially idle/absent.
    expect(hooks.result.current.channel.bots[0]?.running).toBe(false)
    expect(hooks.result.current.server.ch_cold?.[0]?.running).toBe(false)
    expect(railView.getByTestId("cold-rail").textContent).toBe("")

    // Server focus returns PRESENCE_SNAPSHOT with botStatuses while collections.profiles still has NO row for bot_cold.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["bot_cold"],
        scope: "server",
        serverId: "srv_cold",
        botStatuses: [
          { userId: "bot_cold", statusEmoji: "⚡", statusText: "Working on it" },
        ],
      }, wsCtx)
    })

    await waitFor(() => {
      expect(registry.collections.profiles.get("bot_cold")).toBeUndefined()
      expect(hooks.result.current.channel.bots[0]?.running).toBe(true)
      expect(hooks.result.current.channel.runningCount).toBe(1)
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
      }, wsCtx)
    })

    await waitFor(() => {
      expect(hooks.result.current.channel.bots[0]?.running).toBe(false)
      expect(hooks.result.current.server.ch_cold?.[0]?.running).toBe(false)
      expect(railView.getByTestId("cold-rail").textContent).toBe("")
    })

    hooks.unmount()
    railView.unmount()
    qc.clear()
  })

  it("promotes cold-entry pending bot status to a full ProfileRow without flicker and retires cleanly", async () => {
    const { renderHook } = await import("@/test/react-dom-harness")
    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    const observed: boolean[] = []
    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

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
        communityUserProfilePatch("bot_promote", profileResourceFixture({
          id: "bot_promote",
          name: "PromoBot",
          discriminator: "7777",
          kind: "bot",
          statusEmoji: "💤",
          statusText: "Idle",
        })),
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
    const { renderHook } = await import("@/test/react-dom-harness")
    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_acct_a", {
      defaultOptions: { queries: { retry: false } },
    })

    act(() => {
      runtime.ws.actions.setPresence("bot_acct_switch", "online")
      runtime.ws.actions.setBotActivity("bot_acct_switch", "⚡", "Working on it")
    })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_acct_a", retainOwner: true }, children)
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
    const { renderHook } = await import("@/test/react-dom-harness")
    const { useServerFollowingBots } = await import("@/hooks/community/use-channel-following-bots")
    const { client: qc, registry } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    await writeCommunityProfilePatches([
      communityUserProfilePatch("bot_undef_pres", profileResourceFixture({
        id: "bot_undef_pres",
        name: "ColdBot",
        discriminator: "3030",
        kind: "bot",
        ownerUserId: "u_me",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
    ], registry)
    // Intentionally leave runtime.ws.presenceByUserId empty (presence === undefined).
    qc.setQueryData(communityKeys.channelFollowingBots("ch_undef"), {
      bots: [{ id: "bot_undef_pres", name: "ColdBot", discriminator: "3030", avatar: null, lastActivityAt: "2026-12-11T15:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_undef"), {
      channels: {
        ch_undef: [{ id: "bot_undef_pres", name: "ColdBot", discriminator: "3030", avatar: null, lastActivityAt: "2026-12-11T15:00:00.000Z" }],
      },
    })
    qc.setQueryData(communityKeys.bots(), {
      bots: [{ id: "bot_undef_pres", machineId: "m_1", runtime: "codex-cli", isActive: true }],
    })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const hooks = renderHook(() => ({
      channel: useChannelFollowingBots("ch_undef"),
      server: useServerFollowingBots("srv_undef"),
      owned: useRunningOwnedBots(),
      profile: useCanonicalCommunityProfile("bot_undef_pres"),
    }), { wrapper })

    const rail = render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId: "u_me", retainOwner: true },
        createElement("div", { "data-testid": "undef-rail" }, createElement(ComposerAccessoryRail, {
          typingScope: "ch:ch_undef",
          scrollCount: 0,
          scrollMode: "scroll",
          onScroll: () => {},
        })),
      ),
    )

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
    expect(hooks.result.current.channel.bots[0]?.running).toBe(false)
    expect(hooks.result.current.channel.runningCount).toBe(0)
    expect(hooks.result.current.server.ch_undef?.[0]?.running).toBe(false)
    expect(hooks.result.current.owned.runningBots).toEqual([])
    expect(rail.getByTestId("undef-rail").textContent).toBe("")

    hooks.unmount()
    rail.unmount()
    qc.clear()
  })

  it("isolates 1:1 DM indicators from bots working in a server and keeps useRunningOwnedBots intact across server switches", async () => {
    const { renderHook } = await import("@/test/react-dom-harness")
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    await writeCommunityProfilePatches([
      communityUserProfilePatch("bot_owned_a", profileResourceFixture({
        id: "bot_owned_a",
        name: "OwnedBotA",
        discriminator: "1001",
        kind: "bot",
        ownerUserId: "u_me",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
    ], registry)
    runtime.ws.actions.setPresence("bot_owned_a", "online")

    // Bot follows server channel ch_srv_a, NOT 1:1 DM dm_1.
    qc.setQueryData(communityKeys.channelFollowingBots("ch_srv_a"), {
      bots: [{ id: "bot_owned_a", name: "OwnedBotA", discriminator: "1001", avatar: null, lastActivityAt: "2026-12-11T15:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.channelFollowingBots("dm_1"), { bots: [] })
    qc.setQueryData(communityKeys.bots(), {
      bots: [{ id: "bot_owned_a", machineId: "m_1", runtime: "codex-cli", isActive: true }],
    })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const hooks = renderHook(() => ({
      dmFollowing: useChannelFollowingBots("dm_1"),
      ownedRunning: useRunningOwnedBots(),
    }), { wrapper })

    const dmRail = render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId: "u_me", retainOwner: true },
        createElement("div", { "data-testid": "dm-isolated-rail" }, createElement(ComposerAccessoryRail, {
          typingScope: "dm:dm_1",
          scrollCount: 0,
          scrollMode: "scroll",
          onScroll: () => {},
        })),
      ),
    )

    // 1:1 DM must NOT light up when bot is only working in Server A (not following dm_1).
    expect(hooks.result.current.dmFollowing.runningCount).toBe(0)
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
      }, {
        deliveryMode: "single",
        queryClient: qc,
        communityStore: runtime.ui,
        wsStore: runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "u_me" },
        matchesFocus: () => false,
      })
    })

    await waitFor(() => {
      expect(hooks.result.current.ownedRunning.runningBots.map((b) => b.id)).toEqual(["bot_owned_a"])
    })

    hooks.unmount()
    dmRail.unmount()
    qc.clear()
  })

  it("clears non-owned bot (kind: undefined) on server-switch PRESENCE_SNAPSHOT and offline readCommunityProfile without polluting humans", async () => {
    const { renderHook } = await import("@/test/react-dom-harness")
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { useChannelFollowingBots, useServerFollowingBots } = await import("@/hooks/community/use-channel-following-bots")
    const { useCanonicalProfilesByUserId } = await import("@/lib/community-db/projections")
    const { readCommunityProfile } = await import("@/lib/community/social/profile-read")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })
    qc.setQueryData(communityKeys.channelFollowingBots("ch_a"), {
      bots: [{ id: "bot_bob", name: "BobBot", discriminator: "0007", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
    })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_a"), {
      channels: {
        ch_a: [{ id: "bot_bob", name: "BobBot", discriminator: "0007", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
      },
    })
    // Both teammate bot and human have kind: undefined (owner-scoped isBot gating on GET /members).
    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_bob", profileResourceFixture({
        id: "bot_bob",
        name: "BobBot",
        discriminator: "0007",
        kind: undefined,
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
      communityUserProfilePatch("human_peer", profileResourceFixture({
        id: "human_peer",
        name: "Lin",
        discriminator: "0008",
        kind: undefined,
        statusEmoji: "🔥",
        statusText: "In the zone",
      })),
    ], registry)
    runtime.ws.actions.setPresence("bot_bob", "online")
    runtime.ws.actions.setPresence("human_peer", "online")

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const hooks = renderHook(() => ({
      channel: useChannelFollowingBots("ch_a"),
      server: useServerFollowingBots("srv_a"),
      profiles: useCanonicalProfilesByUserId(["bot_bob", "human_peer"]),
    }), { wrapper })

    const rail = render(
      createElement(
        CommunityTestProvider,
        { client: qc, registry, userId: "u_me", retainOwner: true },
        createElement("div", { "data-testid": "teammate-rail" }, createElement(ComposerAccessoryRail, {
          typingScope: "ch:ch_a",
          scrollCount: 0,
          scrollMode: "scroll",
          onScroll: () => {},
        })),
      ),
    )

    expect(hooks.result.current.channel.bots[0]?.running).toBe(true)
    expect(hooks.result.current.server.ch_a?.[0]?.running).toBe(true)
    expect(rail.getByTestId("teammate-rail").textContent).toContain("BobBot")

    const wsCtx = {
      deliveryMode: "single" as const,
      queryClient: qc,
      communityStore: runtime.ui,
      wsStore: runtime.ws,
      sub: { serverId: "srv_a", channelId: "ch_a" },
      viewerUserIdRef: { current: "u_me" },
      matchesFocus: () => true,
    }

    // Returning to srv_a: bot_bob became Idle (botStatuses: []), scopeUserIds lists ONLY bots.
    act(() => {
      dispatchCommunityWsEvent({
        type: "community:presence.snapshot",
        onlineUserIds: ["bot_bob", "human_peer"],
        scope: "server",
        serverId: "srv_a",
        scopeUserIds: ["bot_bob"],
        botStatuses: [],
      }, wsCtx)
    })

    await waitFor(() => {
      expect(hooks.result.current.channel.bots[0]?.running).toBe(false)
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
      }, wsCtx)
    })
    expect(runtime.ws.get().botActivityById.has("human_peer")).toBe(false)
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("human_peer", profileResourceFixture({
          id: "human_peer",
          name: "Lin",
          discriminator: "0008",
          kind: undefined,
          statusEmoji: "☕",
          statusText: "Coffee",
        })),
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
      }, wsCtx)
    })
    await waitFor(() => {
      expect(hooks.result.current.channel.bots[0]?.running).toBe(true)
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
      }, wsCtx)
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
    const { renderHook } = await import("@/test/react-dom-harness")
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { useChannelFollowingBots } = await import("@/hooks/community/use-channel-following-bots")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })
    qc.setQueryData(communityKeys.channelFollowingBots("ch_drop"), {
      bots: [{ id: "bot_drop", name: "DropBot", discriminator: "0009", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" }],
    })
    runtime.ws.actions.setPresence("bot_drop", "online")
    runtime.ws.actions.setBotActivity("bot_drop", "⚡", "Working on it")

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)
    const hook = renderHook(() => useChannelFollowingBots("ch_drop"), { wrapper })
    expect(hook.result.current.bots[0]?.running).toBe(true)

    const wsCtx = {
      deliveryMode: "single" as const,
      queryClient: qc,
      communityStore: runtime.ui,
      wsStore: runtime.ws,
      sub: { channelId: "ch_drop" },
      viewerUserIdRef: { current: "u_me" },
      matchesFocus: () => true,
    }

    // Disconnect arrives WITHOUT STATUS_UPDATE(null, null), then bot reconnects Idle.
    act(() => {
      dispatchCommunityWsEvent({ type: "community:presence.update", userId: "bot_drop", online: false }, wsCtx)
    })
    expect(runtime.ws.get().botActivityById.get("bot_drop")).toBeNull()
    act(() => {
      dispatchCommunityWsEvent({ type: "community:presence.update", userId: "bot_drop", online: true }, wsCtx)
    })
    await waitFor(() => {
      expect(hook.result.current.bots[0]?.running).toBe(false)
    })

    hook.unmount()
    qc.clear()
  })

  it("self-heals stale botActivityById on authoritative HTTP loadAndSeedProfiles while blocking stale in-flight HTTP behind newer WS", async () => {
    const { loadAndSeedProfiles } = await import("@/lib/community/account-cache-lifecycle")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    // Case 1: Missed STATUS_UPDATE(Idle) left bot_heal stuck at running; fresh HTTP profile read returns Idle and self-heals.
    runtime.ws.actions.setPresence("bot_heal", "online")
    runtime.ws.actions.setBotActivity("bot_heal", "⚡", "Working on it")
    await loadAndSeedProfiles(
      async () => ({ id: "bot_heal" }),
      () => [communityUserProfilePatch("bot_heal", profileResourceFixture({
        id: "bot_heal",
        name: "HealBot",
        discriminator: "1111",
        kind: "bot",
        statusEmoji: "💤",
        statusText: "Idle",
      }))],
      registry,
    )
    expect(runtime.ws.get().botActivityById.get("bot_heal")).toBeNull()

    // Case 2: In-flight HTTP started before WS STATUS_UPDATE(running); resolving stale HTTP Idle must NOT roll back live WS running.
    let resolveInFlight!: (v: { id: string }) => void
    const inFlight = loadAndSeedProfiles(
      () => new Promise<{ id: string }>((resolve) => { resolveInFlight = resolve }),
      () => [communityUserProfilePatch("bot_heal", profileResourceFixture({
        id: "bot_heal",
        name: "HealBot",
        discriminator: "1111",
        kind: "bot",
        statusEmoji: "💤",
        statusText: "Idle",
      }))],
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
    const { seedBotActivityFromPatches } = await import("@/lib/community/account-cache-lifecycle")
    const { projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })

    // Case 1: Offline bot hydrated via member/roster patch (no presence field on patch, presenceByUserId === "offline")
    // must seed null rather than reviving a stale active preset.
    runtime.ws.actions.setPresence("bot_off_member", "offline")
    const snap1 = runtime.ws.actions.beginPresenceSnapshot()
    seedBotActivityFromPatches(registry, snap1, [
      communityUserProfilePatch("bot_off_member", profileResourceFixture({
        id: "bot_off_member",
        name: "OfflineBot",
        discriminator: "2222",
        kind: "bot",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
      communityUserProfilePatch("human_member", profileResourceFixture({
        id: "human_member",
        name: "HumanMember",
        discriminator: "2223",
        kind: undefined,
        statusEmoji: "🔥",
        statusText: "In the zone",
      })),
    ])
    expect(runtime.ws.get().botActivityById.get("bot_off_member")).toBeNull()
    expect(runtime.ws.get().botActivityById.has("human_member")).toBe(false)

    // Case 2: Non-owned bot (kind: undefined) already tracked in botActivityById self-heals on member patch Idle,
    // and also updates on legacy/owner STATUS_UPDATE without isBot.
    runtime.ws.actions.setPresence("bot_teammate_tracked", "online")
    runtime.ws.actions.setBotActivity("bot_teammate_tracked", "⚡", "Working on it")
    const snap2 = runtime.ws.actions.beginPresenceSnapshot()
    seedBotActivityFromPatches(registry, snap2, [
      communityUserProfilePatch("bot_teammate_tracked", profileResourceFixture({
        id: "bot_teammate_tracked",
        name: "TeammateBot",
        discriminator: "2224",
        kind: undefined,
        statusEmoji: "💤",
        statusText: "Idle",
      })),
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
})

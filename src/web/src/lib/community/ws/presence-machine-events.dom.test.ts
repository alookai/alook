import { currentCommunityEventFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { act } from "react"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CommunityBotAuditEvent,
  CommunityMachineCreated,
  CommunityMachineQuotaUpdated,
  CommunityMachineStatus,
  CommunityMachineSummary,
  CommunityMachineUpdated,
  CommunityMachineRemoved,
  CommunityPresenceUpdate,
  CommunityStatusUpdate,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import type { MachinesResponse } from "@/hooks/community/use-machines"
import {
  capturedOnMessage,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  mountHook,
  resetCommunityWsHarness,
  capturedUseUserWsOptions,
} from "../../../test/community-ws/test-harness"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

describe("useCommunityWs — presence", () => {
  it("refreshes only active owner bot lists, including a first read racing confirmation", async () => {
    const { QueryClient, QueryObserver } = await import("@tanstack/react-query")
    const { handleBotModelChanged } = await import("./presence-machine-events")
    const queryKey = communityKeys.bots()
    const createView = (initial: boolean) => {
      const queryClient = new QueryClient()
      const response = { bots: [{ id: "bot", runtimeConfigRevision: 2, modelName: "chosen" }] }
      const read = vi.fn(async () => response)
      if (initial) read.mockImplementationOnce(() => new Promise(() => {}))
      else queryClient.setQueryData(queryKey, { bots: [{ id: "bot", runtimeConfigRevision: 1 }] })
      queryClient.setQueryData(communityKeys.friends(), { friends: [] })
      const observer = new QueryObserver(queryClient, { queryKey, queryFn: read, staleTime: Infinity })
      const unsubscribe = observer.subscribe(() => {})
      return { queryClient, read, response, unsubscribe }
    }
    const views = [createView(false), createView(true)]
    try {
      for (const view of views) {
        const event = { type: "community:bot.model_changed", botId: "bot", runtimeConfigRevision: 2 } as const
        const before = view.read.mock.calls.length
        await handleBotModelChanged(event, view)
        expect(view.queryClient.getQueryData(queryKey)).toEqual(view.response)
        await handleBotModelChanged({ ...event, runtimeConfigRevision: 1 }, view)
        expect(view.read).toHaveBeenCalledTimes(before + 1)
        expect(view.queryClient.getQueryState(communityKeys.friends())?.isInvalidated).toBe(false)
      }
    } finally {
      for (const view of views) {
        view.unsubscribe()
        view.queryClient.clear()
      }
    }
  })

  it("presence.update persists the known user fact without rewriting transport snapshots", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([communityUserProfilePatch("u_pres", profileResourceFixture({ id: "u_pres" }))], registry)
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedQueryClient.setQueryData(communityKeys.friendsPresence(), {
      online: ["friend_existing"],
    })
    const event: CommunityPresenceUpdate = {
      type: "community:presence.update",
      userId: "u_pres",
      online: true,
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_pres")).toBe("online")
    expect(registry.collections.profiles.get("u_pres")?.id).toBe("u_pres")
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toEqual({
      online: ["friend_existing"],
    })
    const patchedSnapshot = capturedQueryClient.getQueryData(communityKeys.friendsPresence())
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toBe(patchedSnapshot)
    expect(spy).not.toHaveBeenCalled()
  })

  it("keeps the cached viewer value until WebSocket authentication confirms online", async () => {
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([communityUserProfilePatch("u_me", profileResourceFixture({ id: "u_me" }))], registry)
    getCapturedRuntime().ws.actions.setPresence("u_me", "offline")
    await mountHook({ viewerUserId: "u_me" })
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_me")).toBe("offline")
    expect(capturedUseUserWsOptions?.onAuthenticated).toEqual(expect.any(Function))
    await act(async () => { await capturedUseUserWsOptions!.onAuthenticated!() })
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_me")).toBe("online")
  })

  it("applies an exact offline delta without mutating presence query snapshots", async () => {
    await mountHook()

    capturedQueryClient.setQueryData(communityKeys.friendsPresence(), {
      online: ["friend_non_member"],
    })
    const store = getCapturedRuntime().ws.get()
    getCapturedRuntime().ws.actions.setPresence("friend_non_member", "online")

    const offline: CommunityPresenceUpdate = {
      type: "community:presence.update",
      userId: "friend_non_member",
      online: false,
    }
    capturedOnMessage!(currentCommunityEventFixture(offline))
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("friend_non_member"))
      .toBe("offline")
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence()))
      .toEqual({ online: ["friend_non_member"] })
  })

  it("does not create a friends presence cache from a live delta alone", async () => {
    await mountHook()
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.update",
      userId: "u_pres",
      online: true,
    } satisfies CommunityPresenceUpdate))

    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toBeUndefined()
  })

  it("presence.snapshot seeds all online users in one frame", async () => {
    await mountHook()
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["snap-1", "snap-2", "snap-3"],
    }))

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("snap-1")).toBe("online")
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("snap-2")).toBe("online")
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("snap-3")).toBe("online")
  })

  it("presence.snapshot applies botStatuses and clears stale bot activity strictly within its server scope without clobbering other servers or custom statuses", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const { deriveBotRuntimeState } = await import("@/lib/community/bots/bot-activity-status")

    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_srv_a", profileResourceFixture({
        id: "bot_srv_a",
        name: "AlphaA",
        kind: "bot",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
      communityUserProfilePatch("bot_srv_b_stale", profileResourceFixture({
        id: "bot_srv_b_stale",
        name: "BetaStale",
        kind: "bot",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
      communityUserProfilePatch("bot_srv_b_custom", profileResourceFixture({
        id: "bot_srv_b_custom",
        name: "BetaCustom",
        kind: "bot",
        statusEmoji: "🎨",
        statusText: "Designing",
      })),
    ], registry)
    getCapturedRuntime().ws.actions.setPresence("bot_srv_a", "online")
    getCapturedRuntime().ws.actions.setBotActivity("bot_srv_a", "⚡", "Working on it")
    getCapturedRuntime().ws.actions.setPresence("bot_srv_b_stale", "online")
    getCapturedRuntime().ws.actions.setBotActivity("bot_srv_b_stale", "⚡", "Working on it")
    getCapturedRuntime().ws.actions.setPresence("bot_srv_b_custom", "online")

    capturedQueryClient.setQueryData(communityKeys.serverFollowingBots("srv_b"), {
      channels: {
        ch_b: [
          { id: "bot_srv_b_stale", name: "BetaStale", discriminator: "0001", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" },
          { id: "bot_srv_b_custom", name: "BetaCustom", discriminator: "0002", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" },
          { id: "bot_srv_b_new", name: "BetaNew", discriminator: "0003", avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z" },
        ],
      },
    })

    // Switching back to srv_b: bot_srv_b_new started running, bot_srv_b_stale went offline/idle,
    // bot_srv_b_custom has an owner custom status, and bot_srv_a belongs to srv_a (untouched).
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["bot_srv_b_new", "bot_srv_b_custom"],
      scope: "server",
      serverId: "srv_b",
      scopeUserIds: ["bot_srv_b_stale", "bot_srv_b_custom", "bot_srv_b_new"],
      botStatuses: [
        { userId: "bot_srv_b_new", statusEmoji: "⚡", statusText: "Working on it" },
      ],
    }))

    // Server A bot is completely untouched.
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_srv_a")).toBe("online")
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_srv_a")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    // Server B stale bot is cleared from live botActivityById and marked offline.
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_srv_b_stale")).toBe("offline")
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_srv_b_stale")).toBeNull()

    // Server B custom status bot keeps its custom status intact in profiles (never touched by PRESENCE_SNAPSHOT).
    expect(registry.collections.profiles.get("bot_srv_b_custom")?.statusEmoji).toBe("🎨")
    expect(registry.collections.profiles.get("bot_srv_b_custom")?.statusText).toBe("Designing")

    // Server B newly running bot is online and recorded in pure in-memory ws-store.botActivityById (even without ProfileRow).
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_srv_b_new")).toBe("online")
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_srv_b_new")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
  })

  it("presence.snapshot with scope direct and empty onlineUserIds still clears stale owned/direct bot activity", async () => {
    await mountHook()

    getCapturedRuntime().ws.actions.setPresence("bot_dm_stale", "online")
    getCapturedRuntime().ws.actions.setBotActivity("bot_dm_stale", "🛠️", "Cooking")
    getCapturedRuntime().ws.actions.setPresence("bot_other_srv", "online")
    getCapturedRuntime().ws.actions.setBotActivity("bot_other_srv", "⚡", "Working on it")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: [],
      scope: "direct",
      scopeUserIds: ["bot_dm_stale"],
      botStatuses: [],
    }))

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_dm_stale")).toBe("offline")
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_dm_stale")).toBeNull()
    // Bot outside direct scopeUserIds stays untouched.
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_other_srv")).toBe("online")
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_other_srv")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
  })

  it("derives running false across channel, server, and DM following-bots when a bot goes offline without mutating relation caches", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_offline_a", profileResourceFixture({
        id: "bot_offline_a",
        name: "Alpha",
        discriminator: "0001",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
      communityUserProfilePatch("bot_online_b", profileResourceFixture({
        id: "bot_online_b",
        name: "Beta",
        discriminator: "0002",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
    ], registry)
    getCapturedRuntime().ws.actions.setPresence("bot_offline_a", "online")
    getCapturedRuntime().ws.actions.setPresence("bot_online_b", "online")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.update",
      userId: "bot_offline_a",
      online: false,
    } satisfies CommunityPresenceUpdate))

    const { deriveBotRuntimeState } = await import("@/lib/community/bots/bot-activity-status")
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_offline_a")).toBe("offline")
    expect(deriveBotRuntimeState(
      registry.collections.profiles.get("bot_offline_a"),
      getCapturedRuntime().ws.get().presenceByUserId.get("bot_offline_a"),
    )).toMatchObject({ state: "offline", isWorking: false, canStop: false })
    expect(deriveBotRuntimeState(
      registry.collections.profiles.get("bot_online_b"),
      getCapturedRuntime().ws.get().presenceByUserId.get("bot_online_b"),
    )).toMatchObject({ state: "running", isWorking: true, canStop: true })
  })

  it("clears IDB-restored ProfileRow presence='online' when PRESENCE_SNAPSHOT omits bot with empty presenceByUserId", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    await writeCommunityCollectionChanges(registry, "profiles", [{
      ...profileResourceFixture({
        id: "bot_idb_stale",
        name: "RestoredBot",
        discriminator: "1234",
        kind: "bot",
        statusEmoji: "⚡",
        statusText: "Working on it",
      }),
      presence: "online",
    }])
    // Simulate cold reload where IDB restored ProfileRow.presence="online" but live presenceByUserId is empty.
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_idb_stale")).toBeUndefined()

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: [],
      scope: "server",
      serverId: "srv_idb",
      scopeUserIds: ["bot_idb_stale"],
      botStatuses: [],
    }))

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_idb_stale")).toBe("offline")
    const { readCommunityProfile } = await import("@/lib/community/social/profile-read")
    const { deriveBotRuntimeState } = await import("@/lib/community/bots/bot-activity-status")
    const merged = {
      ...registry.collections.profiles.get("bot_idb_stale")!,
      presence: getCapturedRuntime().ws.get().presenceByUserId.get("bot_idb_stale"),
    }
    expect(readCommunityProfile(merged, "bot_idb_stale")).toMatchObject({
      presence: "offline",
      statusEmoji: null,
      statusText: null,
    })
    expect(deriveBotRuntimeState(merged)).toMatchObject({ state: "offline", isWorking: false, canStop: false })
  })

  it("advances live presence revisions on WS PRESENCE_SNAPSHOT so stale in-flight HTTP seedPresence cannot clobber it", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_race", profileResourceFixture({
        id: "bot_race",
        name: "RaceBot",
        discriminator: "2026",
        kind: "bot",
        statusEmoji: "💤",
        statusText: "Idle",
      })),
    ], registry)

    // In-flight HTTP GET /bots starts BEFORE WS PRESENCE_SNAPSHOT arrives.
    const staleHttpSnapshot = getCapturedRuntime().ws.actions.beginPresenceSnapshot()

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["bot_race"],
      scope: "direct",
      scopeUserIds: ["bot_race"],
      botStatuses: [{ userId: "bot_race", statusEmoji: "⚡", statusText: "Working on it" }],
    }))

    // Older HTTP response lands afterwards with stale offline presence.
    getCapturedRuntime().ws.actions.seedPresence(staleHttpSnapshot, [["bot_race", "offline"]])

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_race")).toBe("online")
    const { deriveBotRuntimeState } = await import("@/lib/community/bots/bot-activity-status")
    expect(deriveBotRuntimeState(
      getCapturedRuntime().ws.get().botActivityById.get("bot_race"),
      getCapturedRuntime().ws.get().presenceByUserId.get("bot_race"),
    )).toMatchObject({ state: "running", isWorking: true, canStop: true })
  })

  it("never touches human profiles in collections.profiles during PRESENCE_SNAPSHOT cleanup while clearing live botActivityById", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([
      communityUserProfilePatch("human_zone", profileResourceFixture({
        id: "human_zone",
        name: "Gus",
        discriminator: "1813",
        kind: undefined,
        statusEmoji: "🔥",
        statusText: "In the zone",
      })),
      communityUserProfilePatch("human_cook", profileResourceFixture({
        id: "human_cook",
        name: "Lin",
        discriminator: "0901",
        kind: undefined,
        statusEmoji: "🛠️",
        statusText: "Cooking",
      })),
    ], registry)

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["bot_cold_known"],
      scope: "server",
      serverId: "srv_human_safe",
      scopeUserIds: ["bot_cold_known"],
      botStatuses: [{ userId: "bot_cold_known", statusEmoji: "⚡", statusText: "Working on it" }],
    }))
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_cold_known")).toEqual({
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      { id: "srv_human_safe:human_zone", serverId: "srv_human_safe", memberId: "m_hz", userId: "human_zone", role: "member", viewer: false },
      { id: "srv_human_safe:human_cook", serverId: "srv_human_safe", memberId: "m_hc", userId: "human_cook", role: "member", viewer: false },
    ])

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["human_zone", "human_cook", "bot_cold_known"],
      scope: "server",
      serverId: "srv_human_safe",
      scopeUserIds: ["bot_cold_known"],
      botStatuses: [],
    }))

    expect(registry.collections.profiles.get("human_zone")).toMatchObject({
      statusEmoji: "🔥",
      statusText: "In the zone",
    })
    expect(registry.collections.profiles.get("human_cook")).toMatchObject({
      statusEmoji: "🛠️",
      statusText: "Cooking",
    })
    expect(getCapturedRuntime().ws.get().botActivityById.has("human_zone")).toBe(false)
    expect(getCapturedRuntime().ws.get().botActivityById.has("human_cook")).toBe(false)
    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_cold_known")).toBeNull()
  })

  it("advances presenceRevisionsByUserId for offline bots already seeded offline so stale HTTP online cannot clobber WS snapshot", async () => {
    await mountHook()
    const olderHttpOnline = getCapturedRuntime().ws.actions.beginPresenceSnapshot()
    const seededOffline = getCapturedRuntime().ws.actions.beginPresenceSnapshot()
    getCapturedRuntime().ws.actions.seedPresence(seededOffline, [["bot_seeded_off", "offline"]])
    expect(getCapturedRuntime().ws.get().presenceRevisionsByUserId.has("bot_seeded_off")).toBe(false)

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: [],
      scope: "direct",
      scopeUserIds: ["bot_seeded_off"],
      botStatuses: [],
    }))

    expect(getCapturedRuntime().ws.get().presenceRevisionsByUserId.has("bot_seeded_off")).toBe(true)
    getCapturedRuntime().ws.actions.seedPresence(olderHttpOnline, [["bot_seeded_off", "online"]])
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("bot_seeded_off")).toBe("offline")
  })

  it("keeps in-flight HTTP profile hydration promoting cold bots cleanly while ws-store botActivityById stays authoritative", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const { beginCommunityProfileSeed } = await import("@/lib/community/social/profile-seed")
    const { applyLiveBotRuntimeToProfile } = await import("@/lib/community/bots/bot-activity-status")

    const inFlightSnapshot = beginCommunityProfileSeed(registry)

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: ["bot_midflight"],
      scope: "server",
      serverId: "srv_midflight",
      scopeUserIds: ["bot_midflight"],
      botStatuses: [{ userId: "bot_midflight", statusEmoji: "⚡", statusText: "Working on it" }],
    }))

    await writeCommunityProfilePatches([
      communityUserProfilePatch("bot_midflight", profileResourceFixture({
        id: "bot_midflight",
        name: "MidflightBot",
        discriminator: "4242",
        kind: "bot",
        statusEmoji: "💤",
        statusText: "Idle",
      })),
    ], registry, { snapshot: inFlightSnapshot })

    const row = registry.collections.profiles.get("bot_midflight")
    expect(row).toMatchObject({ id: "bot_midflight", name: "MidflightBot", discriminator: "4242", kind: "bot" })
    const wsState = getCapturedRuntime().ws.get()
    expect(applyLiveBotRuntimeToProfile(row, "bot_midflight", wsState.presenceByUserId.get("bot_midflight"), wsState.botActivityById.get("bot_midflight"))).toMatchObject({
      name: "MidflightBot",
      presence: "online",
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
  })

  it("clears direct-scope botActivityById cleanly without touching human profiles and advances presence revisions", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!

    writeCommunityProfilePatches([
      communityUserProfilePatch("human_dm_peer", profileResourceFixture({
        id: "human_dm_peer",
        name: "HumanPeer",
        discriminator: "3333",
        kind: undefined,
        statusEmoji: "🔥",
        statusText: "In the zone",
      })),
    ], registry)
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    await writeCommunityCollectionChanges(registry, "friendships", [
      { id: "f_human_dm_peer", userId: "human_dm_peer", kind: "accepted" },
    ])
    getCapturedRuntime().ws.actions.setBotActivity("bot_dm_1", "⚡", "Working on it")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.snapshot",
      onlineUserIds: [],
      scope: "direct",
      scopeUserIds: ["bot_dm_1"],
      botStatuses: [],
    }))

    expect(getCapturedRuntime().ws.get().botActivityById.get("bot_dm_1")).toBeNull()
    expect(getCapturedRuntime().ws.get().botActivityById.has("human_dm_peer")).toBe(false)
    expect(registry.collections.profiles.get("human_dm_peer")).toMatchObject({ statusEmoji: "🔥", statusText: "In the zone" })
    expect(getCapturedRuntime().ws.get().presenceRevisionsByUserId.has("bot_dm_1")).toBe(true)
    expect(getCapturedRuntime().ws.get().presenceRevisionsByUserId.has("human_dm_peer")).toBe(true)
  })

})
describe("useCommunityWs — status.update", () => {
  it("does not create a durable status track in Zustand", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event: CommunityStatusUpdate = {
      type: "community:status.update",
      userId: "u_status",
      statusEmoji: "🎧",
      statusText: "Vibing",
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(getCapturedRuntime().ws.get()).not.toHaveProperty("profilesByUserId")
    expect(getCapturedRuntime().ws.get().presenceByUserId.has("u_status")).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it("projects active, idle, and cleared (null) bot status updates into canonical profiles without mutating relation caches", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_live", profileResourceFixture({
        id: "bot_live",
        name: "Alli",
        discriminator: "6011",
        statusEmoji: "💤",
        statusText: "Idle",
      })),
    ], registry)
    getCapturedRuntime().ws.actions.setPresence("bot_live", "online")

    const { deriveBotRuntimeState } = await import("@/lib/community/bots/bot-activity-status")

    // Transition Idle -> Running
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:status.update",
      userId: "bot_live",
      statusEmoji: "⚡",
      statusText: "Working on it",
    }))
    expect(deriveBotRuntimeState(
      registry.collections.profiles.get("bot_live"),
      getCapturedRuntime().ws.get().presenceByUserId.get("bot_live"),
    )).toMatchObject({ state: "running", isWorking: true, canStop: true })

    // Transition Running -> null/null (cleared status must NOT stay stuck on running)
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:status.update",
      userId: "bot_live",
      statusEmoji: null,
      statusText: null,
    }))
    expect(deriveBotRuntimeState(
      registry.collections.profiles.get("bot_live"),
      getCapturedRuntime().ws.get().presenceByUserId.get("bot_live"),
    )).toMatchObject({ state: "idle", isWorking: false, canStop: false })
  })
})

describe("useCommunityWs — bot audit events", () => {
  it("accepts and stores a live daemon-accepted turn interrupt", async () => {
    await mountHook()
    const event: CommunityBotAuditEvent = {
      type: "community:bot.audit_event",
      botId: "bot_stop",
      id: "audit_stop",
      kind: "turn_interrupt",
      payload: { status: "accepted" },
      sessionId: "session_1",
      launchId: "launch_1",
      createdAt: "2026-09-01T15:00:00.000Z",
    }

    capturedOnMessage!(currentCommunityEventFixture(event))

    expect(capturedQueryClient.getQueryData<{ pages: { events: unknown[] }[] }>(communityKeys.botAuditLog("bot_stop"))?.pages[0].events).toEqual([{
      id: "audit_stop",
      kind: "turn_interrupt",
      payload: { status: "accepted" },
      sessionId: "session_1",
      launchId: "launch_1",
      createdAt: "2026-09-01T15:00:00.000Z",
    }])
  })
})

describe("useCommunityWs — machines", () => {
  const dispatchMachine = async (event: unknown) => { await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(event)) }) }
  const machine = (id: string, status: "online" | "offline" = "offline"): CommunityMachineSummary => ({
    id, hostname: id, displayName: id, platform: "darwin", arch: "arm64",
    osRelease: "24", daemonVersion: "0.1", lastSeenAt: null, status,
    availableRuntimes: [], createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:00.000Z",
  })
  const capacity = {
    plan: { id: "house", displayName: "House" }, isFounder: true,
    limit: 10, ownedCount: 1, onlineCount: 0,
  }
  const readCache = () => capturedQueryClient.getQueryData<MachinesResponse>(communityKeys.machines())

  it("runtime catalog results preserve unrelated machines and legacy or other runtimes", async () => {
    await mountHook()
    const original = {
      ...machine("m1"), availableRuntimes: ["legacy", { id: "agy", status: "healthy" }, { id: "codex", status: "healthy" }],
    }
    const other = machine("m2")
    const originalCapacity = { ...capacity, ownedCount: 2 }
    capturedQueryClient.setQueryData(communityKeys.machines(), { machines: [original, other], machineCapacity: originalCapacity })
    const key = communityKeys.runtimeModels("m1", "codex")
    capturedQueryClient.setQueryData(key, { requestId: "current", status: "pending" })
    const catalog = { updateMode: "live_next_turn", models: [{ id: "native-model", supportedReasoningEfforts: [] }] }
    await dispatchMachine({ type: "community:runtime.models", machineId: "m1", runtimeId: "codex", requestId: "current", result: { status: "complete", catalog } })
    expect(capturedQueryClient.getQueryData(key)).toEqual({ requestId: "current", status: "complete", catalog })
    expect(readCache()).toEqual({
      machines: [{ ...original, availableRuntimes: ["legacy", { id: "agy", status: "healthy" }, { id: "codex", status: "healthy", reasoning: catalog }] }, other],
      machineCapacity: originalCapacity,
    })
  })

  it("runtime catalog results complete the request without inventing a missing machine snapshot", async () => {
    await mountHook()
    const key = communityKeys.runtimeModels("m1", "codex")
    capturedQueryClient.setQueryData(key, { requestId: "current", status: "pending" })
    await dispatchMachine({ type: "community:runtime.models", machineId: "m1", runtimeId: "codex", requestId: "current", result: { status: "complete", catalog: null } })
    expect(capturedQueryClient.getQueryData(key)).toEqual({ requestId: "current", status: "complete", catalog: null })
    expect(readCache()).toBeUndefined()
  })

  it.each(["created", "updated"] as const)("machine.%s upserts without double-counting and preserves the allowance", async (kind) => {
    await mountHook()
    const original = machine("existing")
    capturedQueryClient.setQueryData(communityKeys.machines(), { machines: [original], machineCapacity: capacity })
    const inserted = machine("new", "online")
    const dispatch = async (value: CommunityMachineSummary) => {
      await dispatchMachine(kind === "created"
        ? { type: "community:machine.created", tokenId: "cmt_live", machine: value } satisfies CommunityMachineCreated
        : { type: "community:machine.updated", machine: value } satisfies CommunityMachineUpdated)
    }
    await dispatch(inserted)
    expect(readCache()).toEqual({ machines: [inserted, original], machineCapacity: { ...capacity, ownedCount: 2, onlineCount: 1 } })
    await dispatch(inserted)
    expect(readCache()?.machines).toHaveLength(2)
    const replacement = { ...inserted, status: "offline" as const, displayName: "Renamed" }
    await dispatch(replacement)
    expect(readCache()).toEqual({ machines: [replacement, original], machineCapacity: { ...capacity, ownedCount: 2 } })
    if (kind === "created") {
      expect(getCapturedRuntime().ui.get().acceptedMachinePairing).toEqual({ tokenId: "cmt_live", machineId: "new" })
    }
  })

  it("status changes online usage; removal alone frees owned slots and tolerates replay", async () => {
    await mountHook()
    const offline = machine("offline")
    const online = machine("online", "online")
    capturedQueryClient.setQueryData(communityKeys.machines(), {
      machines: [offline, online], machineCapacity: { ...capacity, ownedCount: 2, onlineCount: 1 },
    })
    const status: CommunityMachineStatus = {
      type: "community:machine.status", machineId: "online", status: "offline", lastSeenAt: "2026-07-03T01:00:00.000Z",
    }
    await dispatchMachine(status)
    expect(readCache()).toEqual({
      machines: [offline, { ...online, status: "offline", lastSeenAt: status.lastSeenAt }],
      machineCapacity: { ...capacity, ownedCount: 2 },
    })
    await dispatchMachine({ ...status, machineId: "unknown", status: "online" })
    expect(readCache()?.machineCapacity).toEqual({ ...capacity, ownedCount: 2 })
    capturedQueryClient.setQueryData(communityKeys.machineAccounts("online"), {
      snapshot: { revision: 1, pools: [] },
    })
    const removed: CommunityMachineRemoved = { type: "community:machine.removed", machineId: "online" }
    await dispatchMachine(removed)
    await dispatchMachine(removed)
    expect(readCache()).toEqual({ machines: [offline], machineCapacity: capacity })
    expect(capturedQueryClient.getQueryData(communityKeys.machineAccounts("online"))).toBeUndefined()
  })

  it("ignores status/removal without a snapshot and bootstraps update without inventing allowance", async () => {
    await mountHook()
    await dispatchMachine({ type: "community:machine.status", machineId: "new", status: "online", lastSeenAt: "2026-07-03T01:00:00.000Z" } satisfies CommunityMachineStatus)
    await dispatchMachine({ type: "community:machine.removed", machineId: "new" } satisfies CommunityMachineRemoved)
    expect(readCache()).toBeUndefined()
    const event: CommunityMachineUpdated = { type: "community:machine.updated", machine: machine("new") }
    await dispatchMachine(event)
    expect(readCache()).toEqual({ machines: [event.machine], complete: false })
  })

  it("machine.created publishes its exact accepted pairing receipt", async () => {
    await mountHook()
    const created: CommunityMachineCreated = {
      type: "community:machine.created",
      tokenId: "cmt_abc",
      machine: {
        id: "m_1",
        hostname: "h",
        displayName: "d",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24",
        daemonVersion: "0.1",
        lastSeenAt: null,
        status: "online",
        availableRuntimes: [],
        createdAt: "2026-07-03T00:00:00.000Z",
        updatedAt: "2026-07-03T00:00:00.000Z",
      },
    }
    await dispatchMachine(created)
    expect(
      capturedQueryClient.getQueryData<{ machines: { id: string }[] }>(communityKeys.machines())?.machines,
    ).toHaveLength(1)
    const { useCommunityStore } = await import("@/stores/community")
    expect(getCapturedRuntime().ui.get().acceptedMachinePairing).toEqual({ tokenId: "cmt_abc", machineId: "m_1" })
  })

  it("machine.status patches lastSeenAt/status only", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.machines(), {
      machines: [
        {
          id: "m_1",
          hostname: "h",
          displayName: "d",
          platform: "darwin",
          arch: "arm64",
          osRelease: "24",
          daemonVersion: "0.1",
          lastSeenAt: null,
          status: "online",
          availableRuntimes: [],
          createdAt: "",
          updatedAt: "",
        },
      ],
    })
    const status: CommunityMachineStatus = {
      type: "community:machine.status",
      machineId: "m_1",
      status: "offline",
      lastSeenAt: "2026-07-03T00:00:00.000Z",
    }
    await dispatchMachine(status)
    const cache = capturedQueryClient.getQueryData<{ machines: { status: string; lastSeenAt: string | null }[] }>(
      communityKeys.machines(),
    )
    expect(cache?.machines[0].status).toBe("offline")
    expect(cache?.machines[0].lastSeenAt).toBe("2026-07-03T00:00:00.000Z")
  })

  it("machine.quota_updated patches machineObservations in place, preserving dailyHistory and machineCapacity with 0 refetch", async () => {
    await mountHook()
    const obsKey = [...communityKeys.machines(), "observations"]
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const capacity = { plan: { id: "pro", displayName: "Pro" }, isFounder: false, limit: 5, ownedCount: 1, onlineCount: 1 }
    const history = [{ day: "2026-12-18", planName: "Max", observedAt: "2026-12-18T00:00:00.000Z", limits: [] }]

    const quotaEvent: CommunityMachineQuotaUpdated = {
      type: "community:machine.quota_updated",
      machineId: "m_1",
      observedAt: "2026-12-18T10:00:00.000Z",
      quota: {
        agentBackendId: "claude",
        observation: {
          status: "available",
          sourceEpoch: "A".repeat(22),
          planName: "Max",
          freshForSeconds: 300,
          limits: [{
            bucket: {
              limitId: "five-hour",
              product: { kind: "reported", id: "claude", displayName: "Claude" },
              model: { kind: "not_applicable" },
              window: { kind: "rolling", durationSeconds: 18_000, displayName: "5h limit" },
            },
            usedPercent: 97,
            resetsAt: "2026-12-18T12:00:00.000Z",
          }],
        },
      },
    }
    await dispatchMachine(quotaEvent)
    expect(capturedQueryClient.getQueryData(obsKey)).toBeUndefined()

    capturedQueryClient.setQueryData(obsKey, {
      machineCapacity: capacity,
      quotas: [{
        machineId: "m_1",
        quota: [{
          scope: { kind: "machine_backend", machineId: "m_1", agentBackendId: "claude" },
          capability: "supported",
          runtimeState: "healthy",
          snapshot: { status: "available", observedAt: "2026-12-18T09:00:00.000Z", planName: "Max", limits: [] },
          dailyHistory: history,
        }],
      }],
    })

    await dispatchMachine(quotaEvent)
    const updated = capturedQueryClient.getQueryData<{
      machineCapacity: typeof capacity
      quotas: Array<{ machineId: string; quota: Array<{ scope: { agentBackendId: string }; snapshot: { status: string; limits?: Array<{ usedPercent: number }> }; dailyHistory?: typeof history }> }>
    }>(obsKey)
    expect(updated?.machineCapacity).toEqual(capacity)
    expect(updated?.quotas[0]?.quota[0]?.dailyHistory).toEqual(history)
    expect(updated?.quotas[0]?.quota[0]?.snapshot).toMatchObject({
      status: "available",
      observedAt: "2026-12-18T10:00:00.000Z",
      limits: [expect.objectContaining({ usedPercent: 97 })],
    })

    await dispatchMachine({
      type: "community:machine.quota_updated",
      machineId: "m_1",
      observedAt: "2026-12-18T10:05:00.000Z",
      quota: {
        agentBackendId: "claude",
        observation: { status: "error", sourceEpoch: "A".repeat(22), code: "network", retryable: true },
      },
    } satisfies CommunityMachineQuotaUpdated)
    const stale = capturedQueryClient.getQueryData<typeof updated>(obsKey)
    expect(stale?.quotas[0]?.quota[0]?.snapshot).toMatchObject({
      status: "stale",
      limits: [expect.objectContaining({ usedPercent: 97 })],
    })

    // Appending a 2nd backend to an existing machine with an error (no prior snapshot) records status: "error"
    await dispatchMachine({
      type: "community:machine.quota_updated",
      machineId: "m_1",
      observedAt: "2026-12-18T10:06:00.000Z",
      quota: {
        agentBackendId: "codex-cli",
        observation: { status: "error", sourceEpoch: "B".repeat(22), code: "unavailable", retryable: false },
      },
    } satisfies CommunityMachineQuotaUpdated)
    const withSecondBackend = capturedQueryClient.getQueryData<typeof updated>(obsKey)
    expect(withSecondBackend?.quotas[0]?.quota).toHaveLength(2)
    expect(withSecondBackend?.quotas[0]?.quota[1]?.snapshot).toEqual({ status: "error", code: "unavailable" })

    // Appending a brand-new machine row preserves existing machine rows
    await dispatchMachine({
      ...quotaEvent,
      machineId: "m_2",
    })
    const withSecondMachine = capturedQueryClient.getQueryData<typeof updated>(obsKey)
    expect(withSecondMachine?.quotas.map((row) => row.machineId)).toEqual(["m_1", "m_2"])

    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("exits Desktop cleanly when remote MACHINE_REMOVED targets THIS owned local machine", async () => {
    const mode = await import("@alook/shared")
    const localDaemon = await import("@/lib/community/desktop-local-daemon")
    const bridge = await import("@/lib/community/notifications/desktop-local-bridge")
    localDaemon.resetDesktopLocalDaemonForTest()

    const isTauriSpy = vi.spyOn(mode, "isTauri").mockReturnValue(true)
    const isDesktopSpy = vi.spyOn(mode, "isDesktop").mockReturnValue(true)
    const invokeSpy = vi.spyOn(mode, "tauriInvoke").mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") {
        return {
          status: "known",
          machines: [{
            machineId: "cm_local00001",
            ownerUserId: "u_me",
            running: false,
            busy: false,
            hasLaunchRecord: true,
          }],
        }
      }
      if (cmd === "daemon_cleanup_deleted_local_machine") return { outcome: "cleaned" }
      return undefined
    })
    const snapshotSpy = vi.spyOn(bridge, "getSyncedDesktopAccountSnapshot").mockReturnValue({
      userId: "u_me",
      authGeneration: 7,
    })

    try {
      await mountHook({ viewerUserId: "u_me" })
      capturedQueryClient.setQueryData(communityKeys.machines(), {
        machines: [{ id: "cm_local00001", hostname: "Mac", status: "offline" }],
        complete: true,
        observed: true,
      })

      const { handleMachineRemoved } = await import("./presence-machine-events")
      await handleMachineRemoved(
        { type: "community:machine.removed", machineId: "cm_remote9999" },
        { queryClient: capturedQueryClient },
      )
      expect(invokeSpy).not.toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", expect.anything())

      await handleMachineRemoved(
        { type: "community:machine.removed", machineId: "cm_local00001" },
        { queryClient: capturedQueryClient },
      )
      await vi.waitFor(() => {
        expect(invokeSpy).toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", {
          machineId: "cm_local00001",
          expectedOwnerUserId: "u_me",
          authGeneration: 7,
        })
      })
    } finally {
      localDaemon.resetDesktopLocalDaemonForTest()
      snapshotSpy.mockRestore()
      invokeSpy.mockRestore()
      isDesktopSpy.mockRestore()
      isTauriSpy.mockRestore()
    }
  })

  it("applies community:bot.sidechat_runtime snapshot and update events via handleBotSidechatRuntime", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { handleBotRuntimeSnapshot, handleBotSidechatRuntime } = await import("./presence-machine-events")
    const { getCommunityRuntime } = await import("@/stores/community/runtime")

    handleBotRuntimeSnapshot(
      {
        type: "community:bot.runtime_snapshot",
        bots: [{
          botId: "bot_sc_1",
          machineId: "m_1",
          online: true,
          state: "working",
          clones: [{
            id: "c_sc_1",
            purpose: "Audit",
            status: "working",
            createdAt: "2026-12-25T00:00:00.000Z",
          }],
        }],
        snapshotAt: "2026-12-25T00:00:00.000Z",
      },
      { queryClient: capturedQueryClient },
    )

    handleBotSidechatRuntime(
      {
        type: "community:bot.sidechat_runtime",
        mode: "snapshot",
        bots: [{
          botId: "bot_sc_1",
          bindings: [{
            cloneId: "c_sc_1",
            dmChannelId: "ch_sc_1",
            dmChannelRef: "/.dm/gus#1813/#3",
            origin: "owner",
          }],
        }],
      },
      { queryClient: capturedQueryClient },
    )
    expect(getCommunityRuntime(capturedQueryClient).ws.get().botRuntimeById.get("bot_sc_1")?.clones[0]).toMatchObject({
      id: "c_sc_1",
      dmChannelId: "ch_sc_1",
      dmChannelRef: "/.dm/gus#1813/#3",
      origin: "owner",
    })

    handleBotSidechatRuntime(
      {
        type: "community:bot.sidechat_runtime",
        mode: "update",
        bots: [],
        removedBotIds: ["bot_sc_1"],
      },
      { queryClient: capturedQueryClient },
    )
    expect(getCommunityRuntime(capturedQueryClient).ws.get().botRuntimeById.get("bot_sc_1")?.clones[0]?.dmChannelId).toBeUndefined()
  })
})

import { applyLiveBotRuntimeToProfile, deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { loadAndSeedProfiles, seedBotActivityFromPatches } from "@/lib/community/account-cache-lifecycle"
import { serverMembershipKey } from "@/lib/community-db/schema"
import { currentCommunityEventFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import {
  beginCommunityProfileSeed,
  communityUserProfilePatch,
  writeCommunityProfilePatches,
} from "@/lib/community/social/profile-seed"
import { act } from "react"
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
import { applyTypingIndicator } from "@/lib/community/messages/typing"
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

const wsState = () => getCapturedRuntime().ws.get()
const wsActions = () => getCapturedRuntime().ws.actions
const presenceOf = (userId: string) => wsState().presenceByUserId.get(userId)
const botActivityOf = (userId: string) => wsState().botActivityById.get(userId)
const profileOf = (id: string) => getCommunityDbRegistry(capturedQueryClient)!.collections.profiles.get(id)
const botRuntimeOf = (userId: string) => deriveBotRuntimeState(profileOf(userId), presenceOf(userId))

const WORKING_ACTIVITY = { statusEmoji: "⚡", statusText: "Working on it" }
const RUNTIME_OFFLINE = { state: "offline", isWorking: false, canStop: false }
const RUNTIME_RUNNING = { state: "running", isWorking: true, canStop: true }
const RUNTIME_IDLE = { state: "idle", isWorking: false, canStop: false }

const emitEvent = (event: unknown) => capturedOnMessage!(currentCommunityEventFixture(event))
const emitPresenceUpdate = (userId: string, online: boolean) =>
  emitEvent({ type: "community:presence.update", userId, online } satisfies CommunityPresenceUpdate)
const emitStatusUpdate = (userId: string, statusEmoji: string | null, statusText: string | null) =>
  emitEvent({ type: "community:status.update", userId, statusEmoji, statusText } satisfies CommunityStatusUpdate)
const workingStatus = (userId: string) => ({ userId, ...WORKING_ACTIVITY })

function emitScopedSnapshot(
  scope: "server" | "direct",
  onlineUserIds: string[],
  scopeUserIds: string[],
  botStatuses: Array<{ userId: string; statusEmoji: string | null; statusText: string | null }> = [],
  serverId?: string,
) {
  emitEvent({
    type: "community:presence.snapshot",
    onlineUserIds,
    scope,
    ...(serverId !== undefined ? { serverId } : {}),
    scopeUserIds,
    botStatuses,
  })
}

function seedProfiles(
  profiles: Array<Parameters<typeof profileResourceFixture>[0] & { id: string }>,
  options?: Parameters<typeof writeCommunityProfilePatches>[2],
) {
  const registry = getCommunityDbRegistry(capturedQueryClient)!
  const patches = profiles.map((p) => communityUserProfilePatch(p.id, profileResourceFixture(p)))
  return writeCommunityProfilePatches(patches, registry, options)
}

const statusProfile = (
  id: string,
  name: string,
  statusEmoji: string | null,
  statusText: string | null,
  extra?: Parameters<typeof profileResourceFixture>[0],
) => ({ id, name, statusEmoji, statusText, ...extra })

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
    seedProfiles([{ id: "u_pres" }])
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedQueryClient.setQueryData(communityKeys.friendsPresence(), { online: ["friend_existing"] })
    emitPresenceUpdate("u_pres", true)
    expect(presenceOf("u_pres")).toBe("online")
    expect(profileOf("u_pres")?.id).toBe("u_pres")
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toEqual({ online: ["friend_existing"] })
    const patchedSnapshot = capturedQueryClient.getQueryData(communityKeys.friendsPresence())
    emitPresenceUpdate("u_pres", true)
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toBe(patchedSnapshot)
    expect(spy).not.toHaveBeenCalled()
  })

  it("keeps the cached viewer value until WebSocket authentication confirms online", async () => {
    seedProfiles([{ id: "u_me" }])
    wsActions().setPresence("u_me", "offline")
    await mountHook({ viewerUserId: "u_me" })
    expect(presenceOf("u_me")).toBe("offline")
    expect(capturedUseUserWsOptions?.onAuthenticated).toEqual(expect.any(Function))
    await act(async () => { await capturedUseUserWsOptions!.onAuthenticated!() })
    expect(presenceOf("u_me")).toBe("online")
  })

  it("applies an exact offline delta without mutating presence query snapshots", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.friendsPresence(), { online: ["friend_non_member"] })
    wsActions().setPresence("friend_non_member", "online")

    emitPresenceUpdate("friend_non_member", false)
    expect(presenceOf("friend_non_member")).toBe("offline")
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toEqual({ online: ["friend_non_member"] })
  })

  it("does not create a friends presence cache from a live delta alone", async () => {
    await mountHook()
    emitPresenceUpdate("u_pres", true)
    expect(capturedQueryClient.getQueryData(communityKeys.friendsPresence())).toBeUndefined()
  })

  it("presence.snapshot seeds all online users in one frame", async () => {
    await mountHook()
    emitEvent({ type: "community:presence.snapshot", onlineUserIds: ["snap-1", "snap-2", "snap-3"] })
    expect(presenceOf("snap-1")).toBe("online")
    expect(presenceOf("snap-2")).toBe("online")
    expect(presenceOf("snap-3")).toBe("online")
  })

  it("presence.snapshot applies botStatuses and clears stale bot activity strictly within its server scope without clobbering other servers or custom statuses", async () => {
    await mountHook()
    seedProfiles([
      statusProfile("bot_srv_a", "AlphaA", "⚡", "Working on it", { kind: "bot" }),
      statusProfile("bot_srv_b_stale", "BetaStale", "⚡", "Working on it", { kind: "bot" }),
      statusProfile("bot_srv_b_custom", "BetaCustom", "🎨", "Designing", { kind: "bot" }),
    ])
    wsActions().setPresence("bot_srv_a", "online")
    wsActions().setBotActivity("bot_srv_a", "⚡", "Working on it")
    wsActions().setPresence("bot_srv_b_stale", "online")
    wsActions().setBotActivity("bot_srv_b_stale", "⚡", "Working on it")
    wsActions().setPresence("bot_srv_b_custom", "online")

    const makeFollowingBot = (id: string, name: string, discriminator: string) => ({
      id, name, discriminator, avatar: null, lastActivityAt: "2026-12-11T10:00:00.000Z",
    })
    capturedQueryClient.setQueryData(communityKeys.serverFollowingBots("srv_b"), {
      channels: {
        ch_b: [
          makeFollowingBot("bot_srv_b_stale", "BetaStale", "0001"),
          makeFollowingBot("bot_srv_b_custom", "BetaCustom", "0002"),
          makeFollowingBot("bot_srv_b_new", "BetaNew", "0003"),
        ],
      },
    })

    // Switching back to srv_b: bot_srv_b_new started running, bot_srv_b_stale went offline/idle,
    // bot_srv_b_custom has an owner custom status, and bot_srv_a belongs to srv_a (untouched).
    emitScopedSnapshot(
      "server",
      ["bot_srv_b_new", "bot_srv_b_custom"],
      ["bot_srv_b_stale", "bot_srv_b_custom", "bot_srv_b_new"],
      [workingStatus("bot_srv_b_new")],
      "srv_b",
    )

    // Server A bot is completely untouched.
    expect(presenceOf("bot_srv_a")).toBe("online")
    expect(botActivityOf("bot_srv_a")).toEqual(WORKING_ACTIVITY)

    // Server B stale bot is cleared from live botActivityById and marked offline.
    expect(presenceOf("bot_srv_b_stale")).toBe("offline")
    expect(botActivityOf("bot_srv_b_stale")).toBeNull()

    // Server B custom status bot keeps its custom status intact in profiles (never touched by PRESENCE_SNAPSHOT).
    expect(profileOf("bot_srv_b_custom")?.statusEmoji).toBe("🎨")
    expect(profileOf("bot_srv_b_custom")?.statusText).toBe("Designing")

    // Server B newly running bot is online and recorded in pure in-memory ws-store.botActivityById (even without ProfileRow).
    expect(presenceOf("bot_srv_b_new")).toBe("online")
    expect(botActivityOf("bot_srv_b_new")).toEqual(WORKING_ACTIVITY)
  })

  it("presence.snapshot with scope direct and empty onlineUserIds still clears stale owned/direct bot activity", async () => {
    await mountHook()
    wsActions().setPresence("bot_dm_stale", "online")
    wsActions().setBotActivity("bot_dm_stale", "🛠️", "Cooking")
    wsActions().setPresence("bot_other_srv", "online")
    wsActions().setBotActivity("bot_other_srv", "⚡", "Working on it")

    emitScopedSnapshot("direct", [], ["bot_dm_stale"])

    expect(presenceOf("bot_dm_stale")).toBe("offline")
    expect(botActivityOf("bot_dm_stale")).toBeNull()
    // Bot outside direct scopeUserIds stays untouched.
    expect(presenceOf("bot_other_srv")).toBe("online")
    expect(botActivityOf("bot_other_srv")).toEqual(WORKING_ACTIVITY)
  })

  it("derives running false across channel, server, and DM following-bots when a bot goes offline without mutating relation caches", async () => {
    await mountHook()
    seedProfiles([
      statusProfile("bot_offline_a", "Alpha", "⚡", "Working on it", { discriminator: "0001" }),
      statusProfile("bot_online_b", "Beta", "⚡", "Working on it", { discriminator: "0002" }),
    ])
    wsActions().setPresence("bot_offline_a", "online")
    wsActions().setPresence("bot_online_b", "online")

    emitPresenceUpdate("bot_offline_a", false)

    expect(presenceOf("bot_offline_a")).toBe("offline")
    expect(botRuntimeOf("bot_offline_a")).toMatchObject(RUNTIME_OFFLINE)
    expect(botRuntimeOf("bot_online_b")).toMatchObject(RUNTIME_RUNNING)
  })

  it("clears IDB-restored ProfileRow presence='online' when PRESENCE_SNAPSHOT omits bot with empty presenceByUserId", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const restored = profileResourceFixture(
      statusProfile("bot_idb_stale", "RestoredBot", "⚡", "Working on it", { discriminator: "1234", kind: "bot" }),
    )
    await writeCommunityCollectionChanges(registry, "profiles", [{ ...restored, presence: "online" }])
    // Simulate cold reload where IDB restored ProfileRow.presence="online" but live presenceByUserId is empty.
    expect(presenceOf("bot_idb_stale")).toBeUndefined()

    emitScopedSnapshot("server", [], ["bot_idb_stale"], [], "srv_idb")

    expect(presenceOf("bot_idb_stale")).toBe("offline")
    const merged = { ...profileOf("bot_idb_stale")!, presence: presenceOf("bot_idb_stale") }
    expect(readCommunityProfile(merged, "bot_idb_stale")).toMatchObject({
      presence: "offline", statusEmoji: null, statusText: null,
    })
    expect(deriveBotRuntimeState(merged)).toMatchObject(RUNTIME_OFFLINE)
  })

  it("advances live presence revisions on WS PRESENCE_SNAPSHOT so stale in-flight HTTP seedPresence cannot clobber it", async () => {
    await mountHook()
    seedProfiles([statusProfile("bot_race", "RaceBot", "💤", "Idle", { discriminator: "2026", kind: "bot" })])

    // In-flight HTTP GET /bots starts BEFORE WS PRESENCE_SNAPSHOT arrives.
    const staleHttpSnapshot = wsActions().beginPresenceSnapshot()
    emitScopedSnapshot("direct", ["bot_race"], ["bot_race"], [workingStatus("bot_race")])

    // Older HTTP response lands afterwards with stale offline presence.
    wsActions().seedPresence(staleHttpSnapshot, [["bot_race", "offline"]])

    expect(presenceOf("bot_race")).toBe("online")
    expect(deriveBotRuntimeState(botActivityOf("bot_race"), presenceOf("bot_race"))).toMatchObject(RUNTIME_RUNNING)
  })

  it("never touches human profiles in collections.profiles during PRESENCE_SNAPSHOT cleanup while clearing live botActivityById", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    seedProfiles([
      statusProfile("human_zone", "Gus", "🔥", "In the zone", { discriminator: "1813", kind: undefined }),
      statusProfile("human_cook", "Lin", "🛠️", "Cooking", { discriminator: "0901", kind: undefined }),
    ])

    emitScopedSnapshot(
      "server", ["bot_cold_known"], ["bot_cold_known"], [workingStatus("bot_cold_known")], "srv_human_safe",
    )
    expect(botActivityOf("bot_cold_known")).toEqual(WORKING_ACTIVITY)

    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      { id: "srv_human_safe:human_zone", serverId: "srv_human_safe", memberId: "m_hz", userId: "human_zone", role: "member", viewer: false },
      { id: "srv_human_safe:human_cook", serverId: "srv_human_safe", memberId: "m_hc", userId: "human_cook", role: "member", viewer: false },
    ])

    emitScopedSnapshot(
      "server", ["human_zone", "human_cook", "bot_cold_known"], ["bot_cold_known"], [], "srv_human_safe",
    )

    expect(profileOf("human_zone")).toMatchObject({ statusEmoji: "🔥", statusText: "In the zone" })
    expect(profileOf("human_cook")).toMatchObject({ statusEmoji: "🛠️", statusText: "Cooking" })
    expect(wsState().botActivityById.has("human_zone")).toBe(false)
    expect(wsState().botActivityById.has("human_cook")).toBe(false)
    expect(botActivityOf("bot_cold_known")).toBeNull()
  })

  it("advances presenceRevisionsByUserId for offline bots already seeded offline so stale HTTP online cannot clobber WS snapshot", async () => {
    await mountHook()
    const olderHttpOnline = wsActions().beginPresenceSnapshot()
    const seededOffline = wsActions().beginPresenceSnapshot()
    wsActions().seedPresence(seededOffline, [["bot_seeded_off", "offline"]])
    expect(wsState().presenceRevisionsByUserId.has("bot_seeded_off")).toBe(false)

    emitScopedSnapshot("direct", [], ["bot_seeded_off"])

    expect(wsState().presenceRevisionsByUserId.has("bot_seeded_off")).toBe(true)
    wsActions().seedPresence(olderHttpOnline, [["bot_seeded_off", "online"]])
    expect(presenceOf("bot_seeded_off")).toBe("offline")
  })

  it("keeps in-flight HTTP profile hydration promoting cold bots cleanly while ws-store botActivityById stays authoritative", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const inFlightSnapshot = beginCommunityProfileSeed(registry)

    emitScopedSnapshot(
      "server", ["bot_midflight"], ["bot_midflight"], [workingStatus("bot_midflight")], "srv_midflight",
    )

    await seedProfiles(
      [statusProfile("bot_midflight", "MidflightBot", "💤", "Idle", { discriminator: "4242", kind: "bot" })],
      { snapshot: inFlightSnapshot },
    )

    const row = profileOf("bot_midflight")
    expect(row).toMatchObject({ id: "bot_midflight", name: "MidflightBot", discriminator: "4242", kind: "bot" })
    const liveProfile = applyLiveBotRuntimeToProfile(
      row, "bot_midflight", presenceOf("bot_midflight"), botActivityOf("bot_midflight"),
    )
    expect(liveProfile).toMatchObject({ name: "MidflightBot", presence: "online", ...WORKING_ACTIVITY })
  })

  it("clears direct-scope botActivityById cleanly without touching human profiles and advances presence revisions", async () => {
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    seedProfiles([
      statusProfile("human_dm_peer", "HumanPeer", "🔥", "In the zone", { discriminator: "3333", kind: undefined }),
    ])
    await writeCommunityCollectionChanges(registry, "friendships", [
      { id: "f_human_dm_peer", userId: "human_dm_peer", kind: "accepted" },
    ])
    wsActions().setBotActivity("bot_dm_1", "⚡", "Working on it")

    emitScopedSnapshot("direct", [], ["bot_dm_1"])

    expect(botActivityOf("bot_dm_1")).toBeNull()
    expect(wsState().botActivityById.has("human_dm_peer")).toBe(false)
    expect(profileOf("human_dm_peer")).toMatchObject({ statusEmoji: "🔥", statusText: "In the zone" })
    expect(wsState().presenceRevisionsByUserId.has("bot_dm_1")).toBe(true)
    expect(wsState().presenceRevisionsByUserId.has("human_dm_peer")).toBe(true)
  })

  it(
    "blocks older seedBotActivity after offline update when botActivityById is null without extra broadcasts",
    async () => {
    await mountHook()
    seedProfiles([statusProfile("bot_null_off", "NullOffBot", null, null, { kind: "bot" })])
    wsActions().setPresence("bot_null_off", "online")
    wsActions().setBotActivity("bot_null_off", null, null)
    expect(botActivityOf("bot_null_off")).toBeNull()

    const staleSeedBeforeOffline = wsActions().beginPresenceSnapshot()
    emitPresenceUpdate("bot_null_off", false)
    wsActions().seedBotActivity(staleSeedBeforeOffline, [workingStatus("bot_null_off")])
    expect(botActivityOf("bot_null_off")).toBeNull()

    let notifications = 0
    const sub = getCapturedRuntime().ws.subscribe(() => {
      notifications += 1
    })
    try {
      const staleSeedWhileOffline = wsActions().beginPresenceSnapshot()
      emitPresenceUpdate("bot_null_off", false)
      expect(notifications).toBe(0)
      wsActions().seedBotActivity(staleSeedWhileOffline, [workingStatus("bot_null_off")])
      expect(botActivityOf("bot_null_off")).toBeNull()
      expect(notifications).toBe(0)
    } finally {
      sub.unsubscribe()
    }
  })

  it(
    "R9 B-P1-1: server presence.snapshot clears stale botActivityById for online hidden bot, spares cross/friend/own",
    async () => {
    await mountHook({ viewerUserId: "u_me" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await seedProfiles([
      statusProfile("bot_hid_on", "HidOnBot", "⚡", "Working on it", { kind: "bot" }),
      statusProfile("bot_cross_on", "CrossOnBot", "⚡", "Working on it", { kind: "bot" }),
      statusProfile("bot_fr_on", "FriendOnBot", "⚡", "Working on it", { kind: "bot" }),
      statusProfile("bot_own_on", "OwnOnBot", "⚡", "Working on it", { kind: "bot", ownerUserId: "u_me" }),
    ])
    const mkMem = (serverId: string, memberId: string, userId: string) => ({
      id: `${serverId}:${userId}`, serverId, memberId, userId, role: "member" as const, viewer: false,
    })
    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      mkMem("srv_a", "m1", "bot_hid_on"),
      mkMem("srv_a", "m2", "bot_cross_on"),
      mkMem("srv_b", "m3", "bot_cross_on"),
      mkMem("srv_a", "m4", "bot_fr_on"),
      mkMem("srv_a", "m5", "bot_own_on"),
    ])
    await writeCommunityCollectionChanges(registry, "friendships", [
      { id: "fr_bot", userId: "bot_fr_on", kind: "accepted" },
    ])
    capturedQueryClient.setQueryData(communityKeys.members("srv_b"), {
      pages: [{ members: [{ id: "m3", userId: "bot_cross_on", isBot: true }] }],
    })
    for (const id of ["bot_hid_on", "bot_cross_on", "bot_fr_on", "bot_own_on"]) {
      wsActions().setBotActivity(id, "⚡", "Working on it")
    }

    // All 4 bots are ONLINE in srv_a, but botStatuses is [] (e.g. hidden on srv_a):
    emitScopedSnapshot(
      "server",
      ["bot_hid_on", "bot_cross_on", "bot_fr_on", "bot_own_on"],
      [],
      [],
      "srv_a",
    )

    expect(botActivityOf("bot_hid_on")).toBeNull()
    expect(botActivityOf("bot_cross_on")).toEqual(WORKING_ACTIVITY)
    expect(botActivityOf("bot_fr_on")).toEqual(WORKING_ACTIVITY)
    expect(botActivityOf("bot_own_on")).toEqual(WORKING_ACTIVITY)
  })

})
describe("useCommunityWs — status.update", () => {
  it("does not create a durable status track in Zustand", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitStatusUpdate("u_status", "🎧", "Vibing")
    expect(wsState()).not.toHaveProperty("profilesByUserId")
    expect(wsState().presenceByUserId.has("u_status")).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it("projects active, idle, and cleared (null) bot status updates into canonical profiles without mutating relation caches", async () => {
    await mountHook()
    seedProfiles([statusProfile("bot_live", "Alli", "💤", "Idle", { discriminator: "6011" })])
    wsActions().setPresence("bot_live", "online")

    // Transition Idle -> Running
    emitStatusUpdate("bot_live", "⚡", "Working on it")
    expect(botRuntimeOf("bot_live")).toMatchObject(RUNTIME_RUNNING)

    // Transition Running -> null/null (cleared status must NOT stay stuck on running)
    emitStatusUpdate("bot_live", null, null)
    expect(botRuntimeOf("bot_live")).toMatchObject(RUNTIME_IDLE)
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
  const machine = (
    id: string,
    status: "online" | "offline" = "offline",
    overrides?: Partial<CommunityMachineSummary>,
  ): CommunityMachineSummary => ({
    id, hostname: id, displayName: id, platform: "darwin", arch: "arm64",
    osRelease: "24", daemonVersion: "0.1", lastSeenAt: null, status,
    availableRuntimes: [], createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:00.000Z",
    ...overrides,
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
      machine: machine("m_1", "online", { hostname: "h", displayName: "d" }),
    }
    await dispatchMachine(created)
    expect(readCache()?.machines).toHaveLength(1)
    expect(getCapturedRuntime().ui.get().acceptedMachinePairing).toEqual({ tokenId: "cmt_abc", machineId: "m_1" })
  })

  it("machine.status patches lastSeenAt/status only", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.machines(), {
      machines: [machine("m_1", "online", { hostname: "h", displayName: "d", createdAt: "", updatedAt: "" })],
    })
    const status: CommunityMachineStatus = {
      type: "community:machine.status",
      machineId: "m_1",
      status: "offline",
      lastSeenAt: "2026-07-03T00:00:00.000Z",
    }
    await dispatchMachine(status)
    const cache = readCache()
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

  it("clears presence/activity and invalidates active bots on cross-tab removedBotIds and machine.removed", async () => {
    const { QueryObserver } = await import("@tanstack/react-query")
    await mountHook({ viewerUserId: "u_me" })

    let botsFetches = 0
    const botsObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.bots(),
      queryFn: async () => {
        botsFetches += 1
        return { bots: [] }
      },
      staleTime: Infinity,
    })
    const unsubBots = botsObserver.subscribe(() => undefined)
    let tasksFetches = 0
    const tasksObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.botTasks(),
      queryFn: async () => {
        tasksFetches += 1
        return { tasks: [] }
      },
      staleTime: Infinity,
    })
    let friendsFetches = 0
    const friendsObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.friends(),
      queryFn: async () => {
        friendsFetches += 1
        return { friends: [] }
      },
      staleTime: Infinity,
    })
    let dmsFetches = 0
    const dmsObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.dms(),
      queryFn: async () => {
        dmsFetches += 1
        return { ids: [] }
      },
      staleTime: Infinity,
    })
    let profileFetches = 0
    const profileObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.profile("bot_del"),
      queryFn: async () => {
        profileFetches += 1
        return { id: "bot_del" }
      },
      staleTime: Infinity,
    })
    const unsubTasks = tasksObserver.subscribe(() => undefined)
    const unsubFriends = friendsObserver.subscribe(() => undefined)
    const unsubDms = dmsObserver.subscribe(() => undefined)
    const unsubProfile = profileObserver.subscribe(() => undefined)
    try {
      await vi.waitFor(() => {
        expect(botsObserver.getCurrentResult().isSuccess).toBe(true)
        expect(tasksObserver.getCurrentResult().isSuccess).toBe(true)
        expect(friendsObserver.getCurrentResult().isSuccess).toBe(true)
        expect(dmsObserver.getCurrentResult().isSuccess).toBe(true)
        expect(profileObserver.getCurrentResult().isSuccess).toBe(true)
      })
      expect(botsFetches).toBe(1)
      expect(tasksFetches).toBe(1)

      const registry = getCommunityDbRegistry(capturedQueryClient)!
      const staleProfile = profileResourceFixture(
        statusProfile("bot_del", "DeletedBot", "⚡", "Working on it", { discriminator: "9999", kind: "bot" }),
      )
      await writeCommunityCollectionChanges(registry, "profiles", [{ ...staleProfile, presence: "online" }])
      wsActions().setPresence("bot_del", "online")
      wsActions().setBotActivity("bot_del", "⚡", "Working on it")
      wsActions().applyBotRuntimeSnapshot([
        { botId: "bot_del", machineId: "m_1", online: true, state: "working", clones: [] },
      ])
      wsActions().applyBotContextUsage([{ botId: "bot_del", contextUsage: { used: 1000, limit: 10_000 } }])
      applyTypingIndicator(capturedQueryClient, "dm:dm_bot_del", "bot_del", "DeletedBot")
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_bot_del")?.has("bot_del")).toBe(true)

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [],
        removedBotIds: ["bot_del"],
      })

      // P0-2: writes explicit offline/idle tombstone instead of forgetting presence (so stale IDB profile is masked).
      expect(presenceOf("bot_del")).toBe("offline")
      expect(botActivityOf("bot_del")).toBeNull()
      expect(wsState().botRuntimeById.has("bot_del")).toBe(false)
      expect(wsState().botContextUsageById.has("bot_del")).toBe(false)
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_bot_del")?.has("bot_del")).toBeFalsy()
      const projectedAfterRemove = applyLiveBotRuntimeToProfile(
        profileOf("bot_del"),
        "bot_del",
        presenceOf("bot_del"),
        botActivityOf("bot_del"),
      )
      expect(projectedAfterRemove).toMatchObject({
        presence: "offline",
        statusEmoji: null,
        statusText: null,
      })
      await vi.waitFor(() => {
        expect(botsFetches).toBe(2)
        expect(tasksFetches).toBe(2)
        expect(friendsFetches).toBe(2)
        expect(dmsFetches).toBe(2)
        expect(profileFetches).toBe(2)
      })

      capturedQueryClient.setQueryData(communityKeys.machines(), {
        machines: [machine("m_del", "online")],
      })
      await dispatchMachine({ type: "community:machine.removed", machineId: "m_del" } satisfies CommunityMachineRemoved)
      await vi.waitFor(() => expect(botsFetches).toBe(3))
    } finally {
      unsubBots()
      unsubTasks()
      unsubFriends()
      unsubDms()
      unsubProfile()
    }
  })

  it(
    "P1-6 & P1-7: syncs presence/activity/typing from bot.runtime events and invalidates bots() on drift",
    async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { QueryObserver } = await import("@tanstack/react-query")
    let botsFetches = 0
    const botsObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.bots(),
      queryFn: async () => {
        botsFetches += 1
        return {
          bots: [
            { id: "bot_known", isActive: true, lastRefreshContextAt: null },
            { id: "bot_paused", isActive: false, lastRefreshContextAt: null },
          ],
        }
      },
      staleTime: Infinity,
    })
    const unsubBots = botsObserver.subscribe(() => undefined)
    try {
      await vi.waitFor(() => expect(botsObserver.getCurrentResult().isSuccess).toBe(true))
      expect(botsFetches).toBe(1)

      // Known active bot transitions online -> offline -> clears typing, presence, and activity without refetching.
      wsActions().setPresence("bot_known", "online")
      wsActions().setBotActivity("bot_known", "⚡", "Working on it")
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot")

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [{ botId: "bot_known", machineId: "m_1", online: false, state: "offline", clones: [] }],
      })
      expect(presenceOf("bot_known")).toBe("offline")
      expect(botActivityOf("bot_known")).toBeNull()
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_known")?.has("bot_known")).toBeFalsy()
      expect(botsFetches).toBe(1)

      // Known bot transitions online + idle with no working clones -> writes online + clears stale active status.
      wsActions().setBotActivity("bot_known", "⚡", "Working on it")
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [{ botId: "bot_known", machineId: "m_1", online: true, state: "idle", clones: [] }],
      })
      expect(presenceOf("bot_known")).toBe("online")
      expect(botActivityOf("bot_known")).toBeNull()

      // Custom-status bot: transitioning main working -> idle while a channel-bound clone keeps working
      // preserves wake typing on that clone's channel, then clears it when the clone goes idle.
      const workingClone = {
        id: "dm_known",
        purpose: "Task",
        status: "working" as const,
        createdAt: "2026-12-28T00:00:00.000Z",
      }
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [
          {
            botId: "bot_known",
            machineId: "m_1",
            online: true,
            state: "working",
            clones: [workingClone],
          },
        ],
      })
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot", 30_000)
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [
          {
            botId: "bot_known",
            machineId: "m_1",
            online: true,
            state: "idle",
            clones: [workingClone],
          },
        ],
      })
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_known")?.has("bot_known")).toBe(true)

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [
          {
            botId: "bot_known",
            machineId: "m_1",
            online: true,
            state: "idle",
            clones: [{ ...workingClone, status: "idle" }],
          },
        ],
      })
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_known")?.has("bot_known")).toBeFalsy()

      // Already-idle bot receiving an idle metadata update does not wipe a freshly arrived wake typing indicator.
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot", 30_000)
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [{ botId: "bot_known", machineId: "m_1", online: true, state: "idle", clones: [] }],
      })
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_known")?.has("bot_known")).toBe(true)

      // Subsequent snapshot dropping bot_known marks it offline + clears typing/activity
      // AND invalidates botTasks/friends/dms/profile(bot_known) (P2-1).
      let droppedTasks = 0
      let droppedFriends = 0
      let droppedDms = 0
      let droppedProfile = 0
      const tasksObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.botTasks(),
        queryFn: async () => {
          droppedTasks += 1
          return { tasks: [] }
        },
        staleTime: Infinity,
      })
      const friendsObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.friends(),
        queryFn: async () => {
          droppedFriends += 1
          return { friends: [] }
        },
        staleTime: Infinity,
      })
      const dmsObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.dms(),
        queryFn: async () => {
          droppedDms += 1
          return { ids: [] }
        },
        staleTime: Infinity,
      })
      const profObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.profile("bot_known"),
        queryFn: async () => {
          droppedProfile += 1
          return { id: "bot_known" }
        },
        staleTime: Infinity,
      })
      const unsubDropped = [
        tasksObs.subscribe(() => undefined),
        friendsObs.subscribe(() => undefined),
        dmsObs.subscribe(() => undefined),
        profObs.subscribe(() => undefined),
      ]
      try {
        await vi.waitFor(() => {
          expect(tasksObs.getCurrentResult().isSuccess).toBe(true)
          expect(friendsObs.getCurrentResult().isSuccess).toBe(true)
          expect(dmsObs.getCurrentResult().isSuccess).toBe(true)
          expect(profObs.getCurrentResult().isSuccess).toBe(true)
          expect(droppedTasks).toBe(1)
          expect(droppedFriends).toBe(1)
          expect(droppedDms).toBe(1)
          expect(droppedProfile).toBe(1)
        })
        applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot")
        await dispatchMachine({
          type: "community:bot.runtime_snapshot",
          bots: [{ botId: "bot_cross_tab_new", machineId: "m_1", online: true, state: "idle", clones: [] }],
        })
        expect(presenceOf("bot_known")).toBe("offline")
        expect(botActivityOf("bot_known")).toBeNull()
        expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_known")?.has("bot_known")).toBeFalsy()
        // P1-7 & P2-1: unknown bot + dropped bot invalidate bots(), botTasks(), friends(), dms(), profile().
        await vi.waitFor(() => {
          expect(botsFetches).toBe(2)
          expect(droppedTasks).toBe(2)
          expect(droppedFriends).toBe(2)
          expect(droppedDms).toBe(2)
          expect(droppedProfile).toBe(2)
        })
      } finally {
        for (const unsub of unsubDropped) unsub()
      }

      // P1-7: cached isActive === false bot coming online invalidates communityKeys.bots().
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [{ botId: "bot_paused", machineId: "m_1", online: true, state: "idle", clones: [] }],
      })
      await vi.waitFor(() => expect(botsFetches).toBe(3))
    } finally {
      unsubBots()
    }
  })

  it("P2-5: monotonically updates cached lastRefreshContextAt on session_reset and nap audit events", async () => {
    await mountHook({ viewerUserId: "u_me" })
    capturedQueryClient.setQueryData(communityKeys.bots(), {
      bots: [
        { id: "bot_awake", machineId: "m_1", lastRefreshContextAt: "2026-09-01T10:00:00.000Z" },
        { id: "bot_other", machineId: "m_1", lastRefreshContextAt: "2026-09-01T08:00:00.000Z" },
      ],
    })

    await dispatchMachine({
      type: "community:bot.audit_event",
      botId: "bot_awake",
      id: "audit_reset_1",
      kind: "session_reset",
      payload: { trigger: "owner_reset" },
      createdAt: "2026-09-01T15:00:00.000Z",
    } satisfies CommunityBotAuditEvent)

    const readAwake = (id: string) =>
      capturedQueryClient.getQueryData<{ bots: Array<{ id: string; lastRefreshContextAt?: string | null }> }>(
        communityKeys.bots(),
      )?.bots.find((b) => b.id === id)?.lastRefreshContextAt

    expect(readAwake("bot_awake")).toBe("2026-09-01T15:00:00.000Z")
    expect(readAwake("bot_other")).toBe("2026-09-01T08:00:00.000Z")

    // Older out-of-order session_reset must not regress lastRefreshContextAt.
    await dispatchMachine({
      type: "community:bot.audit_event",
      botId: "bot_awake",
      id: "audit_reset_old",
      kind: "session_reset",
      payload: { trigger: "idle_timeout" },
      createdAt: "2026-09-01T12:00:00.000Z",
    } satisfies CommunityBotAuditEvent)
    expect(readAwake("bot_awake")).toBe("2026-09-01T15:00:00.000Z")

    // Newer nap audit event also advances lastRefreshContextAt.
    await dispatchMachine({
      type: "community:bot.audit_event",
      botId: "bot_awake",
      id: "audit_nap_2",
      kind: "nap",
      payload: { trigger: "nap" },
      createdAt: "2026-09-01T18:00:00.000Z",
    } satisfies CommunityBotAuditEvent)
    expect(readAwake("bot_awake")).toBe("2026-09-01T18:00:00.000Z")
  })

  it(
    "P1-5: Hide My Bots empty member.update evicts inactive server ProfileCard and masks + refetches active card",
    async () => {
    await mountHook({ viewerUserId: "u_viewer" })
    const { QueryObserver } = await import("@tanstack/react-query")

    const botCard = (id: string, ownedByViewer: boolean) => ({
      id,
      name: "HiddenBot",
      discriminator: "1234",
      image: null,
      avatarVersion: 1,
      aboutMe: "Secret bot bio",
      bannerColor: "#112233",
      statusEmoji: "⚡",
      statusText: "Working",
      mutualServers: 2,
      kind: "bot" as const,
      runtime: "codex-cli",
      ownedByViewer,
      ownerProfile: { id: "u_owner", handle: "Owner#0001" },
    })

    // 1. Inactive cached ProfileCard (closed within 5m stale window) is removed immediately.
    const inactiveKey = communityKeys.profile("bot_inactive", "srv_hide")
    capturedQueryClient.setQueryData(inactiveKey, botCard("bot_inactive", false))
    await dispatchMachine({
      type: "community:member.update",
      serverId: "srv_hide",
      memberId: "mem_1",
      userId: "bot_inactive",
      changes: {},
    })
    expect(capturedQueryClient.getQueryData(inactiveKey)).toBeUndefined()

    // 2. Active non-owner ProfileCard is masked to human in-place AND triggers active refetch.
    let activeFetches = 0
    const activeKey = communityKeys.profile("bot_open", "srv_hide")
    let resolveRefetch!: (value: unknown) => void
    const activeObserver = new QueryObserver(capturedQueryClient, {
      queryKey: activeKey,
      queryFn: async () => {
        activeFetches += 1
        if (activeFetches === 1) return botCard("bot_open", false)
        return new Promise((resolve) => { resolveRefetch = resolve })
      },
      staleTime: 5 * 60 * 1000,
    })
    let ownedFetches = 0
    const ownedKey = communityKeys.profile("bot_own", "srv_hide")
    const ownedObserver = new QueryObserver(capturedQueryClient, {
      queryKey: ownedKey,
      queryFn: async () => {
        ownedFetches += 1
        return botCard("bot_own", true)
      },
      staleTime: 5 * 60 * 1000,
    })
    const unsubActive = activeObserver.subscribe(() => undefined)
    const unsubOwned = ownedObserver.subscribe(() => undefined)
    try {
      await vi.waitFor(() => {
        expect(activeObserver.getCurrentResult().isSuccess).toBe(true)
        expect(ownedObserver.getCurrentResult().isSuccess).toBe(true)
      })
      expect(activeFetches).toBe(1)

      await dispatchMachine({
        type: "community:member.update",
        serverId: "srv_hide",
        memberId: "mem_2",
        userId: "bot_open",
        changes: {},
      })
      // Immediately masked before HTTP refetch settles — zero bot identity/owner/activity leak!
      const maskedNow = capturedQueryClient.getQueryData<Record<string, unknown>>(activeKey)
      expect(maskedNow).toMatchObject({
        id: "bot_open",
        kind: "human",
        aboutMe: "",
        statusEmoji: null,
        statusText: null,
      })
      expect(maskedNow).not.toHaveProperty("ownerProfile")
      expect(maskedNow).not.toHaveProperty("runtime")
      await vi.waitFor(() => expect(activeFetches).toBe(2))
      resolveRefetch({ ...maskedNow, statusEmoji: "🎧", statusText: "Listening" })

      // Owner's own bot stays kind: "bot" while still invalidating active card.
      await dispatchMachine({
        type: "community:member.update",
        serverId: "srv_hide",
        memberId: "mem_3",
        userId: "bot_own",
        changes: {},
      })
      expect(capturedQueryClient.getQueryData<{ kind: string }>(ownedKey)?.kind).toBe("bot")
      await vi.waitFor(() => expect(ownedFetches).toBe(2))

      // 3. P1-1: Deferred in-flight pre-hide profile fetch resolving AFTER member.update
      // is cancelled and MUST NOT overwrite the masked human profile.
      const raceKey = communityKeys.profile("bot_inflight", "srv_hide")
      capturedQueryClient.setQueryData(raceKey, botCard("bot_inflight", false))
      let resolvePreHide!: (value: unknown) => void
      let preHideSignal: AbortSignal | undefined
      let raceCalls = 0
      const raceObserver = new QueryObserver(capturedQueryClient, {
        queryKey: raceKey,
        queryFn: ({ signal }) => {
          raceCalls += 1
          if (raceCalls === 1) {
            preHideSignal = signal
            return new Promise((resolve) => { resolvePreHide = resolve })
          }
          return Promise.resolve({
            id: "bot_inflight",
            name: "HiddenBot",
            discriminator: "1234",
            image: null,
            avatarVersion: 1,
            aboutMe: "",
            bannerColor: "#112233",
            statusEmoji: "☕",
            statusText: "Away",
            mutualServers: 2,
            kind: "human" as const,
          })
        },
        staleTime: 0,
      })
      const unsubRace = raceObserver.subscribe(() => undefined)
      try {
        await vi.waitFor(() => expect(raceCalls).toBe(1))
        await dispatchMachine({
          type: "community:member.update",
          serverId: "srv_hide",
          memberId: "mem_4",
          userId: "bot_inflight",
          changes: {},
        })
        expect(preHideSignal?.aborted).toBe(true)
        await vi.waitFor(() => expect(raceCalls).toBe(2))
        // Stale pre-hide bot payload resolves AFTER member.update — must NOT overwrite human card.
        resolvePreHide(botCard("bot_inflight", false))
        await Promise.resolve()
        const finalCard = capturedQueryClient.getQueryData<Record<string, unknown>>(raceKey)
        expect(finalCard).toMatchObject({ id: "bot_inflight", kind: "human", aboutMe: "" })
        expect(finalCard).not.toHaveProperty("ownerProfile")
      } finally {
        unsubRace()
      }
    } finally {
      unsubActive()
      unsubOwned()
    }
  })

  it(
    "R2-P1-16 & #13: unhide refreshes masked members/cards, hide clears surfaces, and member.join propagates kind",
    async () => {
    await mountHook({ viewerUserId: "u_viewer" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!

    // Seed channels for srv_hidden and srv_visible so server-scoped cleanup knows channel ownership.
    getCapturedRuntime().ws.actions.observeChannelScope("srv_hidden", "ch_hidden")
    getCapturedRuntime().ws.actions.observeChannelScope("srv_visible", "ch_visible")

    // Seed global bot profile (already kind: "bot" because visible in srv_visible).
    projectCommunityWsEventToDb(capturedQueryClient, {
      type: "community:member.join",
      serverId: "srv_visible",
      member: {
        id: "mem_vis_bot",
        userId: "bot_x",
        name: "CrossBot",
        discriminator: "4321",
        avatar: null,
        avatarVersion: 1,
        role: "member",
        joinedAt: "2026-12-28T00:00:00.000Z",
        kind: "bot",
      },
    })
    expect(registry.collections.profiles.get("bot_x")?.kind).toBe("bot")

    // Hidden bot joining srv_hidden with kind: "human" must preserve global kind: "bot".
    const srvVisibleMembersKey = communityKeys.members("srv_visible")
    const srvHiddenMembersKey = communityKeys.members("srv_hidden")
    capturedQueryClient.setQueryData(srvVisibleMembersKey, {
      pages: [{
        members: [{ id: "mem_vis_bot", userId: "bot_x", isBot: true }],
        hasMore: false,
        limit: 50,
        liveRevision: 1,
      }],
      pageParams: [null],
    })
    capturedQueryClient.setQueryData(srvHiddenMembersKey, {
      pages: [{ members: [{ id: "mem_hid_bot", userId: "bot_x" }], hasMore: false, limit: 50, liveRevision: 1 }],
      pageParams: [null],
    })
    capturedQueryClient.setQueryData(communityKeys.profile("bot_x", "srv_hidden"), {
      id: "bot_x", name: "CrossBot", discriminator: "4321", image: null, avatarVersion: 1,
      aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, mutualServers: 2, kind: "human",
    })
    projectCommunityWsEventToDb(capturedQueryClient, {
      type: "community:member.join",
      serverId: "srv_hidden",
      member: {
        id: "mem_hid_bot",
        userId: "bot_x",
        name: "CrossBot",
        discriminator: "4321",
        avatar: null,
        avatarVersion: 1,
        role: "member",
        joinedAt: "2026-12-28T00:00:01.000Z",
        kind: "human",
      },
    })
    expect(registry.collections.profiles.get("bot_x")?.kind).toBe("bot")

    // 1. Unhide (true -> false): profile.update { kind: "bot" } arrives when prevKind is ALREADY "bot".
    // Must invalidate masked srv_hidden members + profile(bot_x), without needlessly invalidating srv_visible!
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    try {
      projectCommunityWsEventToDb(capturedQueryClient, {
        type: "community:profile.update",
        userId: "bot_x",
        name: "CrossBot",
        discriminator: "4321",
        aboutMe: "Helper",
        bannerColor: null,
        kind: "bot",
        ownerUserId: "u_owner",
      })
      const readInvalidatedKeys = () =>
        invalidateSpy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown }).queryKey))
      const invalidatedKeys = readInvalidatedKeys()
      expect(invalidatedKeys).toContain(JSON.stringify(srvHiddenMembersKey))
      expect(invalidatedKeys).toContain(JSON.stringify(["community", "profile", "bot_x"]))
      expect(invalidatedKeys).not.toContain(JSON.stringify(srvVisibleMembersKey))

      // 2. Hide (false -> true) scoped to srv_hidden clears typing in ch_hidden and invalidates
      // permissions/posters/bans for srv_hidden while leaving srv_visible untouched.
      invalidateSpy.mockClear()
      applyTypingIndicator(capturedQueryClient, "ch:ch_hidden", "bot_x", "CrossBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_visible", "bot_x", "CrossBot", 30_000)
      capturedQueryClient.setQueryData(communityKeys.bans("srv_hidden"), { bans: [] })
      capturedQueryClient.setQueryData(communityKeys.bans("srv_visible"), { bans: [] })
      capturedQueryClient.setQueryData(communityKeys.channelPermissions("ch_hidden"), { permissions: [] })
      capturedQueryClient.setQueryData(communityKeys.channelPosters("ch_hidden"), { posters: [] })
      capturedQueryClient.setQueryData(communityKeys.channelPosters("ch_visible"), { posters: [] })

      projectCommunityWsEventToDb(capturedQueryClient, {
        type: "community:member.update",
        serverId: "srv_hidden",
        memberId: "",
        userId: "bot_x",
        changes: {},
      })
      expect(getCapturedRuntime().ui.get().typingByScope.get("ch:ch_hidden")).toBeUndefined()
      expect(getCapturedRuntime().ui.get().typingByScope.get("ch:ch_visible")?.has("bot_x")).toBe(true)
      const hideKeys = readInvalidatedKeys()
      expect(hideKeys).toContain(JSON.stringify(communityKeys.bans("srv_hidden")))
      expect(hideKeys).toContain(JSON.stringify(communityKeys.channelPermissions("ch_hidden")))
      expect(hideKeys).toContain(JSON.stringify(communityKeys.channelPosters("ch_hidden")))
      expect(hideKeys).not.toContain(JSON.stringify(communityKeys.bans("srv_visible")))
      expect(hideKeys).not.toContain(JSON.stringify(communityKeys.channelPosters("ch_visible")))

      // 3. Global hide via profile.update { kind: "human" } clears remaining typing & server surfaces.
      invalidateSpy.mockClear()
      projectCommunityWsEventToDb(capturedQueryClient, {
        type: "community:profile.update",
        userId: "bot_x",
        name: "CrossBot",
        discriminator: "4321",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
      expect(getCapturedRuntime().ui.get().typingByScope.get("ch:ch_visible")).toBeUndefined()
      const globalHideKeys = readInvalidatedKeys()
      expect(globalHideKeys).toContain(JSON.stringify(communityKeys.bans("srv_visible")))
      expect(globalHideKeys).toContain(JSON.stringify(communityKeys.channelPosters("ch_visible")))
    } finally {
      invalidateSpy.mockRestore()
    }
  })

  it(
    "P1-1: cold profile.update { kind: human } cleans up cached bot members/cards/typing while human->human is a no-op",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
      const readInvalidatedKeys = () =>
        invalidateSpy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown }).queryKey))
      try {
        // 1. Cold profiles (prevKind === undefined) with cached serverMembers bot + bans/posters -> runs cleanup.
        const srvMembersKey = communityKeys.members("srv_cold")
        capturedQueryClient.setQueryData(srvMembersKey, {
          pages: [{ members: [{ id: "m_cold", userId: "bot_cold_1", isBot: true }], hasMore: false, limit: 50 }],
          pageParams: [null],
        })
        capturedQueryClient.setQueryData(communityKeys.bans("srv_cold"), { bans: [] })
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_cold_1",
          name: "ColdBot1",
          discriminator: "0001",
          aboutMe: "",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        const cold1Keys = readInvalidatedKeys()
        expect(cold1Keys).toContain(JSON.stringify(srvMembersKey))
        expect(cold1Keys).toContain(JSON.stringify(communityKeys.bans("srv_cold")))
        expect(cold1Keys).toContain(JSON.stringify(["community", "profile", "bot_cold_1"]))
        const maskedPages = capturedQueryClient.getQueryData<{
          pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }>
        }>(srvMembersKey)
        expect(maskedPages?.pages[0]?.members[0]?.isBot).toBe(false)

        // 2. Cold profiles with ONLY a cached bot ProfileCard -> invalidates card & server surfaces.
        invalidateSpy.mockClear()
        capturedQueryClient.setQueryData(communityKeys.profile("bot_cold_2", "srv_cold"), {
          id: "bot_cold_2",
          name: "ColdBot2",
          discriminator: "0002",
          image: null,
          avatarVersion: 1,
          aboutMe: "",
          bannerColor: null,
          statusEmoji: null,
          statusText: null,
          mutualServers: 1,
          kind: "bot",
        })
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_cold_2",
          name: "ColdBot2",
          discriminator: "0002",
          aboutMe: "",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(readInvalidatedKeys()).toContain(JSON.stringify(["community", "profile", "bot_cold_2"]))

        // 3. Cold profiles with ONLY cached channelMembers bot -> masks & invalidates.
        invalidateSpy.mockClear()
        const chMembersKey = communityKeys.channelMembers("ch_cold", "access")
        capturedQueryClient.setQueryData(chMembersKey, {
          serverId: "srv_cold",
          relation: "access",
          members: [{ id: "m_ch", userId: "bot_cold_3", isBot: true }],
        })
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_cold_3",
          name: "ColdBot3",
          discriminator: "0003",
          aboutMe: "",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(readInvalidatedKeys()).toContain(JSON.stringify(chMembersKey))

        // 4. Cold profiles with ONLY typingByScope -> clears typing & invalidates profile.
        invalidateSpy.mockClear()
        applyTypingIndicator(capturedQueryClient, "dm:dm_cold", "bot_cold_4", "ColdBot4", 30_000)
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_cold_4",
          name: "ColdBot4",
          discriminator: "0004",
          aboutMe: "",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_cold")).toBeUndefined()
        expect(readInvalidatedKeys()).toContain(JSON.stringify(["community", "profile", "bot_cold_4"]))

        // 5. Ordinary cold human (no cached bot state) and warm human->human trigger ZERO invalidations.
        invalidateSpy.mockClear()
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "u_ordinary_human",
          name: "Alice",
          discriminator: "0005",
          aboutMe: "hi",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(invalidateSpy).not.toHaveBeenCalled()
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "u_ordinary_human",
          name: "Alice Updated",
          discriminator: "0005",
          aboutMe: "hi again",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(invalidateSpy).not.toHaveBeenCalled()
      } finally {
        invalidateSpy.mockRestore()
      }
    },
  )

  it(
    "R3-P0-1 & R3-P0-2: profile.update scrubs/evicts cards, strips addRestrictedReason, and retires IDB",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const { QueryObserver } = await import("@tanstack/react-query")
      const { projectDirectoryWindow } = await import("@/lib/community/directory-window-persistence")
      const { canonicalChannelMembershipRow, serverMembershipSchema } = await import("@/lib/community-db/schema")
      const registry = getCommunityDbRegistry(capturedQueryClient)!

      // Seed bot_p0 in canonical profiles + serverMemberships + Group DM channelMemberships.
      await writeCommunityCollectionChanges(registry, "profiles", [
        profileResourceFixture(
          statusProfile("bot_p0", "HiddenBot", "⚡", "Working", { discriminator: "7777", kind: "bot" }),
        ),
      ])
      await writeCommunityCollectionChanges(registry, "serverMemberships", [
        serverMembershipSchema.parse({
          id: "srv_p0:bot_p0",
          serverId: "srv_p0",
          userId: "bot_p0",
          memberId: "mem_p0",
          role: "member",
          viewer: false,
        }),
      ])
      await writeCommunityCollectionChanges(registry, "channelMemberships", [
        canonicalChannelMembershipRow("gdm_p0", "bot_p0", "access", { source: "explicit" }),
      ])

      const retireAuxiliaryDisk = vi
        .fn()
        .mockRejectedValueOnce(new Error("idb busy"))
        .mockResolvedValue(undefined)
      registry.bindAuthentication(
        () => "u_me",
        async () => undefined,
        async () => undefined,
        retireAuxiliaryDisk,
      )
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

      // Seed an inactive profile card + an active profile card whose refetch fails (offline).
      const inactiveCardKey = communityKeys.profile("bot_p0", "srv_inactive")
      const activeCardKey = communityKeys.profile("bot_p0", "srv_p0")
      const botCard = {
        id: "bot_p0",
        name: "HiddenBot",
        discriminator: "7777",
        image: null,
        avatarVersion: 1,
        aboutMe: "Secret bot bio",
        bannerColor: "#112233",
        statusEmoji: "⚡",
        statusText: "Working",
        mutualServers: 2,
        kind: "bot" as const,
        ownerProfile: { id: "u_bob", name: "Bob", discriminator: "0001", image: null, avatarVersion: 1 },
        runtime: { state: "working" as const, machineName: "Bob-Mac" },
      }
      capturedQueryClient.setQueryData(inactiveCardKey, botCard)
      let activeCardCalls = 0
      const activeObs = new QueryObserver(capturedQueryClient, {
        queryKey: activeCardKey,
        queryFn: async () => {
          activeCardCalls += 1
          if (activeCardCalls === 1) return botCard
          throw new Error("offline")
        },
        retry: false,
        staleTime: Infinity,
      })
      const unsubActive = activeObs.subscribe(() => undefined)

      // Seed addable-members cache with addRestrictedReason.
      const addableKey = communityKeys.channelAddableMembers("ch_priv_p0")
      capturedQueryClient.setQueryData(addableKey, {
        serverId: "srv_p0",
        relation: "access",
        members: [
          {
            id: "mem_p0",
            userId: "bot_p0",
            isBot: true,
            statusEmoji: "⚡",
            statusText: "Working",
            addRestrictedReason: "owner_not_in_channel",
          },
          { id: "mem_other", userId: "u_other" },
        ],
      })

      try {
        await vi.waitFor(() => expect(activeObs.getCurrentResult().isSuccess).toBe(true))

        // 1. P0-1 & P0-2 via community:profile.update { kind: "human" }.
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_p0",
          name: "HiddenBot",
          discriminator: "7777",
          aboutMe: "",
          bannerColor: "#112233",
          kind: "human",
          ownerUserId: null,
        })

        // Inactive card evicted immediately.
        expect(capturedQueryClient.getQueryState(inactiveCardKey)).toBeUndefined()
        // Active card synchronously scrubbed to fail-closed human (no runtime/ownerProfile/aboutMe/status).
        const scrubbed = capturedQueryClient.getQueryData<Record<string, unknown>>(activeCardKey)
        expect(scrubbed).toEqual({
          id: "bot_p0",
          name: "HiddenBot",
          discriminator: "7777",
          image: null,
          avatarVersion: 1,
          aboutMe: "",
          bannerColor: "#112233",
          statusEmoji: null,
          statusText: null,
          mutualServers: 2,
          kind: "human",
        })
        expect(scrubbed?.runtime).toBeUndefined()
        expect(scrubbed?.ownerProfile).toBeUndefined()
        // Even after offline refetch fails, active card stays scrubbed as human.
        await vi.waitFor(() => expect(activeCardCalls).toBe(2))
        expect(capturedQueryClient.getQueryData<Record<string, unknown>>(activeCardKey)?.kind).toBe("human")

        // addRestrictedReason stripped from cached addable-members + IDB auxiliary scope retired.
        const maskedAddable = capturedQueryClient.getQueryData<{
          members: Array<Record<string, unknown>>
        }>(addableKey)
        const maskedBotEntry = maskedAddable?.members.find((m) => m.userId === "bot_p0")
        expect(maskedBotEntry).toMatchObject({ userId: "bot_p0", isBot: false })
        expect("addRestrictedReason" in (maskedBotEntry ?? {})).toBe(false)
        expect(retireAuxiliaryDisk).toHaveBeenCalledWith([
          { kind: "server-member", serverId: "srv_p0", memberId: "mem_p0" },
          { kind: "user-visibility", id: "bot_p0" },
          { kind: "channel-member", channelId: "gdm_p0", userId: "bot_p0", relation: "access" },
        ])
        await vi.waitFor(() => {
          expect(consoleErrorSpy).toHaveBeenCalledWith("Directory cache retirement failed", expect.any(Error))
        })

        // 2. P0-2 IDB directory window projection scrubs addable, Group DM channel-members, and server members
        // while preserving human custom statuses and visible bots.
        const profilesForProjection = [
          profileResourceFixture(statusProfile("bot_human_prof", "H", null, null, { kind: "human" })),
          profileResourceFixture(statusProfile("bot_visible", "V", "⚡", "Working", { kind: "bot" })),
          profileResourceFixture(statusProfile("u_human", "Alice", "🚀", "Shipping", { kind: "human" })),
        ]
        const projected = projectDirectoryWindow(
          {
            kind: "addable",
            channelId: "ch_priv_p0",
            data: {
              serverId: "srv_p0",
              relation: "access",
              members: [
                { id: "m_h", userId: "bot_human_prof", isBot: true, addRestrictedReason: "owner_not_in_channel" },
                { id: "m_f", userId: "bot_flag_false", isBot: false, addRestrictedReason: "owner_not_in_channel" },
                { id: "m_v", userId: "bot_visible", isBot: true, addRestrictedReason: "owner_not_in_channel" },
              ],
            },
          },
          { profiles: profilesForProjection },
        )
        expect(projected.kind).toBe("addable")
        if (projected.kind === "addable") {
          expect(projected.data.members.find((m) => m.userId === "bot_human_prof")).toEqual({
            id: "m_h",
            userId: "bot_human_prof",
            isBot: false,
            statusEmoji: undefined,
            statusText: undefined,
          })
          expect(projected.data.members.find((m) => m.userId === "bot_flag_false")).toEqual({
            id: "m_f",
            userId: "bot_flag_false",
            isBot: false,
          })
          expect(projected.data.members.find((m) => m.userId === "bot_visible")).toMatchObject({
            userId: "bot_visible",
            isBot: true,
            addRestrictedReason: "owner_not_in_channel",
          })
        }

        const projectedGdm = projectDirectoryWindow(
          {
            kind: "channel-members",
            channelId: "gdm_p0",
            data: {
              serverId: null,
              relation: "access",
              creatorIds: ["u_human"],
              members: [
                {
                  id: "bot_human_prof",
                  userId: "bot_human_prof",
                  isBot: true,
                  statusEmoji: "⚡",
                  statusText: "Working",
                },
                { id: "u_human", userId: "u_human", statusEmoji: "🚀", statusText: "Shipping" },
              ],
            },
          },
          { profiles: profilesForProjection },
        )
        expect(projectedGdm.kind).toBe("channel-members")
        if (projectedGdm.kind === "channel-members") {
          expect(projectedGdm.data.members).toEqual([
            {
              id: "bot_human_prof",
              userId: "bot_human_prof",
              isBot: false,
              statusEmoji: undefined,
              statusText: undefined,
            },
            { id: "u_human", userId: "u_human", statusEmoji: "🚀", statusText: "Shipping" },
          ])
        }

        const projectedMembers = projectDirectoryWindow(
          {
            kind: "members",
            serverId: "srv_p0",
            data: {
              pages: [{
                members: [
                  { id: "m_h", userId: "bot_human_prof", isBot: true, statusEmoji: "⚡", statusText: "Working" },
                  { id: "m_v", userId: "bot_visible", isBot: true, statusEmoji: "⚡", statusText: "Working" },
                ],
                hasMore: false,
                limit: 50,
                liveRevision: 1,
              }],
              pageParams: [null],
            },
          },
          { profiles: profilesForProjection },
        )
        expect(projectedMembers.kind).toBe("members")
        if (projectedMembers.kind === "members") {
          expect(projectedMembers.data.pages[0]?.members).toEqual([
            { id: "m_h", userId: "bot_human_prof", isBot: false, statusEmoji: undefined, statusText: undefined },
            { id: "m_v", userId: "bot_visible", isBot: true, statusEmoji: "⚡", statusText: "Working" },
          ])
        }

        // 3. P0-1: Cross-server cold member.update masks addable-members using data.serverId even when channel
        // is absent from collections.channels, cancels pre-hide in-flight fetch, and leaves srv_s2 untouched.
        const coldS1Key = communityKeys.channelAddableMembers("ch_cold_s1")
        const coldS2Key = communityKeys.channelAddableMembers("ch_cold_s2")
        const s1Entry = {
          id: "m_s1",
          userId: "bot_cross_s1",
          isBot: true,
          statusEmoji: "⚡",
          statusText: "Working",
          addRestrictedReason: "owner_not_in_channel",
        }
        const s2Entry = { ...s1Entry, id: "m_s2" }
        capturedQueryClient.setQueryData(coldS1Key, { serverId: "srv_s1", relation: "access", members: [s1Entry] })
        capturedQueryClient.setQueryData(coldS2Key, { serverId: "srv_s2", relation: "access", members: [s2Entry] })
        let preHideSignal: AbortSignal | undefined
        let coldFetchCount = 0
        const coldObs = new QueryObserver(capturedQueryClient, {
          queryKey: coldS1Key,
          queryFn: ({ signal }) => {
            coldFetchCount += 1
            if (coldFetchCount === 1) {
              preHideSignal = signal
              return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
              })
            }
            return Promise.resolve({
              serverId: "srv_s1",
              relation: "access",
              members: [{ id: "m_s1", userId: "bot_cross_s1" }],
            })
          },
          retry: false,
          staleTime: 0,
        })
        const unsubCold = coldObs.subscribe(() => undefined)
        try {
          await vi.waitFor(() => expect(preHideSignal).toBeDefined())
          expect(preHideSignal?.aborted).toBe(false)
          projectCommunityWsEventToDb(capturedQueryClient, {
            type: "community:member.update",
            serverId: "srv_s1",
            memberId: "",
            userId: "bot_cross_s1",
            changes: {},
          })
          // Pre-hide fetch aborted via { cancelRefetch: true }.
          expect(preHideSignal?.aborted).toBe(true)
          const nextS1 = capturedQueryClient.getQueryData<{ members: Array<Record<string, unknown>> }>(coldS1Key)
          expect(nextS1?.members[0]).toMatchObject({ userId: "bot_cross_s1", isBot: false })
          expect("addRestrictedReason" in (nextS1?.members[0] ?? {})).toBe(false)
          // Unrelated srv_s2 remains untouched.
          const nextS2 = capturedQueryClient.getQueryData<{ members: Array<Record<string, unknown>> }>(coldS2Key)
          expect(nextS2?.members[0]).toMatchObject({
            userId: "bot_cross_s1",
            isBot: true,
            addRestrictedReason: "owner_not_in_channel",
          })
        } finally {
          unsubCold()
        }

        // 4. P1-2: Warm prevKind === "human" race (global GET flipped profiles first) still scrubs cached
        // server-scoped bot card and addable-members when community:profile.update { kind: "human" } arrives.
        await writeCommunityCollectionChanges(registry, "profiles", [
          profileResourceFixture(statusProfile("bot_warm_race", "RaceBot", null, null, { kind: "human" })),
        ])
        const raceCardKey = communityKeys.profile("bot_warm_race", "srv_race")
        const raceAddableKey = communityKeys.channelAddableMembers("ch_race")
        capturedQueryClient.setQueryData(raceCardKey, { ...botCard, id: "bot_warm_race", name: "RaceBot" })
        capturedQueryClient.setQueryData(raceAddableKey, {
          serverId: "srv_race",
          relation: "access",
          members: [{
            id: "m_race",
            userId: "bot_warm_race",
            isBot: true,
            addRestrictedReason: "owner_not_in_channel",
          }],
        })
        projectCommunityWsEventToDb(capturedQueryClient, {
          type: "community:profile.update",
          userId: "bot_warm_race",
          name: "RaceBot",
          discriminator: "8888",
          aboutMe: "",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        })
        expect(capturedQueryClient.getQueryState(raceCardKey)).toBeUndefined()
        const maskedRaceAddable = capturedQueryClient.getQueryData<{
          members: Array<Record<string, unknown>>
        }>(raceAddableKey)
        expect(maskedRaceAddable?.members[0]).toMatchObject({ userId: "bot_warm_race", isBot: false })
        expect("addRestrictedReason" in (maskedRaceAddable?.members[0] ?? {})).toBe(false)
      } finally {
        consoleErrorSpy.mockRestore()
        unsubActive()
      }
    },
  )

  it(
    "R4-P1-1: prevents cold-cache HTTP seeds and D1-fallback presence snapshots from resurrecting ghost Working",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const registry = getCommunityDbRegistry(capturedQueryClient)!

      // Path A & B: Cold cache (bot_cold_a absent from profiles & botActivityById).
      // End-to-end loadAndSeedProfiles: while HTTP is in-flight, bot goes offline then reconnects idle;
      // stale HTTP resolves with Working -> writeCommunityProfilePatches writes stale Working to profiles,
      // but seedBotActivity writes null sentinel so applyLiveBotRuntimeToProfile NEVER resurrects Working!
      let resolveColdHttp!: () => void
      const coldHttp = loadAndSeedProfiles(
        () => new Promise<void>((r) => { resolveColdHttp = r }),
        () => [{
          ...communityUserProfilePatch(
            "bot_cold_a",
            profileResourceFixture(statusProfile("bot_cold_a", "ColdBotA", "⚡", "Working", { kind: "bot" })),
          ),
          presence: "online" as const,
        }],
        registry,
      )
      await Promise.resolve()
      emitPresenceUpdate("bot_cold_a", false)
      emitPresenceUpdate("bot_cold_a", true)
      resolveColdHttp()
      await coldHttp
      expect(botActivityOf("bot_cold_a")).toBeNull()
      expect(
        applyLiveBotRuntimeToProfile(
          profileOf("bot_cold_a"),
          "bot_cold_a",
          presenceOf("bot_cold_a"),
          botActivityOf("bot_cold_a"),
        ),
      ).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })

      // In-flight live status.update(Building, isBot: true) is NOT overwritten by an older rejected HTTP seed.
      let resolveLiveHttp!: () => void
      const liveHttp = loadAndSeedProfiles(
        () => new Promise<void>((r) => { resolveLiveHttp = r }),
        () => [{
          ...communityUserProfilePatch(
            "bot_live_b",
            profileResourceFixture(statusProfile("bot_live_b", "LiveBotB", "⚡", "Working", { kind: "bot" })),
          ),
          presence: "online" as const,
        }],
        registry,
      )
      await Promise.resolve()
      emitPresenceUpdate("bot_live_b", true)
      emitEvent({
        type: "community:status.update",
        userId: "bot_live_b",
        statusEmoji: "🚀",
        statusText: "Building",
        isBot: true,
      } satisfies CommunityStatusUpdate)
      resolveLiveHttp()
      await liveHttp
      expect(
        applyLiveBotRuntimeToProfile(
          profileOf("bot_live_b"),
          "bot_live_b",
          presenceOf("bot_live_b"),
          botActivityOf("bot_live_b"),
        ),
      ).toMatchObject({ presence: "online", statusEmoji: "🚀", statusText: "Building" })

      // Fresh post-offline seed with stale patch.presence === "online" respects live offline presence.
      emitPresenceUpdate("bot_cold_post", false)
      const postOfflineSnapshot = wsActions().beginPresenceSnapshot()
      seedBotActivityFromPatches(registry, postOfflineSnapshot, [{
        id: "bot_cold_post",
        presence: "online",
        identityAbout: { kind: "bot" },
        status: WORKING_ACTIVITY,
      }])
      expect(botActivityOf("bot_cold_post")).toBeNull()

      // Path C (1): IDB-restored profile carries stale Working; presence.snapshot arrives with
      // botStatuses === undefined (D1 fallback). Offline bot gets botActivityById = null so
      // subsequent idle reconnect does NOT resurrect IDB Working.
      await writeCommunityCollectionChanges(registry, "profiles", [
        profileResourceFixture(statusProfile("bot_idb_c1", "IdbBot1", "⚡", "Working", { kind: "bot" })),
      ])
      await writeCommunityCollectionChanges(registry, "serverMemberships", [{
        id: serverMembershipKey("srv_c", "bot_idb_c1"),
        serverId: "srv_c",
        userId: "bot_idb_c1",
        memberId: "mem_c1",
        role: "member",
        viewer: false,
      }])
      emitEvent({
        type: "community:presence.snapshot",
        onlineUserIds: [],
        scope: "server",
        serverId: "srv_c",
        scopeUserIds: ["bot_idb_c1"],
      })
      expect(botActivityOf("bot_idb_c1")).toBeNull()
      emitPresenceUpdate("bot_idb_c1", true)
      const projectedC1 = applyLiveBotRuntimeToProfile(
        profileOf("bot_idb_c1"),
        "bot_idb_c1",
        presenceOf("bot_idb_c1"),
        botActivityOf("bot_idb_c1"),
      )
      expect(projectedC1).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })

      // Path C (2): Offline bot covered via serverMemberships (omitted from scopeUserIds) with botStatuses: [].
      await writeCommunityCollectionChanges(registry, "profiles", [
        profileResourceFixture(statusProfile("bot_idb_c2", "IdbBot2", "⚡", "Working", { kind: "bot" })),
      ])
      await writeCommunityCollectionChanges(registry, "serverMemberships", [{
        id: serverMembershipKey("srv_c2", "bot_idb_c2"),
        serverId: "srv_c2",
        userId: "bot_idb_c2",
        memberId: "mem_c2",
        role: "member",
        viewer: false,
      }])
      emitScopedSnapshot("server", [], [], [], "srv_c2")
      expect(botActivityOf("bot_idb_c2")).toBeNull()
    },
  )

  it(
    "R4-P2-1: late machine.created (offline, lastSeenAt: null) does not overwrite an already-online machine",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const baseMachine = machine("mach_race", "online", {
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      })
      capturedQueryClient.setQueryData<MachinesResponse>(communityKeys.machines(), {
        machines: [baseMachine],
        complete: true,
        observed: true,
      })

      await dispatchMachine({
        type: "community:machine.created",
        tokenId: "tok_late",
        machine: {
          ...baseMachine,
          status: "offline",
          lastSeenAt: null,
          availableRuntimes: [],
        },
      } satisfies CommunityMachineCreated)

      const after = capturedQueryClient.getQueryData<MachinesResponse>(communityKeys.machines())?.machines[0]
      expect(after).toMatchObject({
        id: "mach_race",
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      })

      // Also guard against older non-null lastSeenAt on both online and offline existing machines.
      await dispatchMachine({
        type: "community:machine.created",
        tokenId: "tok_older_online",
        machine: {
          ...baseMachine,
          status: "offline",
          lastSeenAt: "2026-12-28T00:30:00.000Z",
          availableRuntimes: [{ id: "codex", status: "healthy" }],
        },
      } satisfies CommunityMachineCreated)
      expect(capturedQueryClient.getQueryData<MachinesResponse>(communityKeys.machines())?.machines[0]).toMatchObject({
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      })

      capturedQueryClient.setQueryData<MachinesResponse>(communityKeys.machines(), {
        machines: [machine("mach_off", "offline", { lastSeenAt: "2026-12-28T02:00:00.000Z" })],
        complete: true,
        observed: true,
      })
      await dispatchMachine({
        type: "community:machine.created",
        tokenId: "tok_older_off",
        machine: machine("mach_off", "offline", { lastSeenAt: "2026-12-28T01:00:00.000Z" }),
      } satisfies CommunityMachineCreated)
      expect(capturedQueryClient.getQueryData<MachinesResponse>(communityKeys.machines())?.machines[0]).toMatchObject({
        status: "offline",
        lastSeenAt: "2026-12-28T02:00:00.000Z",
      })
    },
  )

  it(
    "clears non-clone channel typing when main transitions working to idle while a clone keeps working",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const now = "2026-12-29T10:00:00.000Z"

      emitEvent({
        type: "community:bot.runtime_snapshot",
        bots: [
          {
            botId: "bot_main_and_clone",
            machineId: "mach_1",
            online: true,
            state: "working",
            clones: [
              { id: "ch_side_b", purpose: "Side channel task", status: "working", createdAt: now },
              { id: "ch_side_idle", purpose: "Finished side task", status: "idle", createdAt: now },
            ],
          },
          {
            botId: "bot_synth_clone",
            machineId: "mach_1",
            online: true,
            state: "working",
            clones: [
              { id: "c_0123456789abcdef", purpose: "Local task", status: "working", createdAt: now },
            ],
          },
        ],
      })

      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "u_other", "Bob", 30_000)
      applyTypingIndicator(capturedQueryClient, "dm:dm_main", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_side_b", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_side_idle", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "bot_synth_clone", "BetaBot", 30_000)

      emitEvent({
        type: "community:bot.runtime_update",
        bots: [
          {
            botId: "bot_main_and_clone",
            machineId: "mach_1",
            online: true,
            state: "idle",
            clones: [
              { id: "ch_side_b", purpose: "Side channel task", status: "working", createdAt: now },
              { id: "ch_side_idle", purpose: "Finished side task", status: "idle", createdAt: now },
            ],
          },
          {
            botId: "bot_synth_clone",
            machineId: "mach_1",
            online: true,
            state: "idle",
            clones: [
              { id: "c_0123456789abcdef", purpose: "Local task", status: "working", createdAt: now },
            ],
          },
        ],
      })

      const typing = getCapturedRuntime().ui.get().typingByScope
      expect(typing.get("ch:ch_general")?.has("bot_main_and_clone")).toBe(false)
      expect(typing.get("ch:ch_general")?.has("bot_synth_clone")).toBe(false)
      expect(typing.get("ch:ch_general")?.get("u_other")).toBe("Bob")
      expect(typing.get("dm:dm_main")).toBeUndefined()
      expect(typing.get("ch:ch_side_idle")).toBeUndefined()
      expect(typing.get("ch:ch_side_b")?.get("bot_main_and_clone")).toBe("AlphaBot")
    },
  )
})

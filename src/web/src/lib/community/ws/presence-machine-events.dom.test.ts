import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { applyLiveBotRuntimeToProfile, deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { loadAndSeedProfiles, seedBotActivityFromPatches } from "@/lib/community/account-cache-lifecycle"
import {
  canonicalChannelMembershipRow,
  serverMembershipKey,
  serverMembershipSchema,
} from "@/lib/community-db/schema"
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
const registryOf = () => getCommunityDbRegistry(capturedQueryClient)!
const presenceOf = (userId: string) => wsState().presenceByUserId.get(userId)
const botActivityOf = (userId: string) => wsState().botActivityById.get(userId)
const profileOf = (id: string) => registryOf().collections.profiles.get(id)
const botRuntimeOf = (userId: string) => deriveBotRuntimeState(profileOf(userId), presenceOf(userId))
const typingOf = (scope: string) => getCapturedRuntime().ui.get().typingByScope.get(scope)
const liveProfileOf = (id: string) =>
  applyLiveBotRuntimeToProfile(profileOf(id), id, presenceOf(id), botActivityOf(id))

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
const setBotOnlineWorking = (id: string) => {
  wsActions().setPresence(id, "online")
  wsActions().setBotActivity(id, "⚡", "Working on it")
}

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
  const registry = registryOf()
  const patches = profiles.map((p) => communityUserProfilePatch(p.id, profileResourceFixture(p)))
  return writeCommunityProfilePatches(patches, registry, options)
}

async function seedRawProfiles(
  profiles: Array<Parameters<typeof profileResourceFixture>[0] & { id: string; presence?: "online" | "offline" }>,
) {
  await writeCommunityCollectionChanges(
    registryOf(),
    "profiles",
    profiles.map(({ presence, ...p }) => ({
      ...profileResourceFixture(p),
      ...(presence !== undefined ? { presence } : {}),
    })),
  )
}

async function seedServerMemberships(
  rows: Array<{ serverId: string; memberId: string; userId: string }>,
) {
  await writeCommunityCollectionChanges(
    registryOf(),
    "serverMemberships",
    rows.map(({ serverId, memberId, userId }) =>
      serverMembershipSchema.parse({
        id: serverMembershipKey(serverId, userId),
        serverId,
        memberId,
        userId,
        role: "member",
        viewer: false,
      }),
    ),
  )
}

const statusProfile = (
  id: string,
  name: string,
  statusEmoji: string | null,
  statusText: string | null,
  extra?: Parameters<typeof profileResourceFixture>[0],
) => ({ id, name, statusEmoji, statusText, ...extra })

function observeQuery<T>(
  queryKey: readonly unknown[],
  dataOrFn: T | ((call: number, ctx: { signal: AbortSignal }) => T | Promise<T>),
  options: { staleTime?: number; retry?: boolean } = {},
) {
  let calls = 0
  const observer = new QueryObserver(capturedQueryClient, {
    queryKey,
    queryFn: async ({ signal }) => {
      calls += 1
      return typeof dataOrFn === "function"
        ? (dataOrFn as (call: number, ctx: { signal: AbortSignal }) => T | Promise<T>)(calls, { signal })
        : dataOrFn
    },
    staleTime: options.staleTime ?? Infinity,
    ...(options.retry !== undefined ? { retry: options.retry } : {}),
  })
  const unsubscribe = observer.subscribe(() => undefined)
  return {
    observer,
    unsubscribe,
    get calls() {
      return calls
    },
    isSuccess: () => observer.getCurrentResult().isSuccess,
  }
}

function makeHumanProfileCard(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: "HiddenBot",
    discriminator: "1234",
    image: null,
    avatarVersion: 1,
    aboutMe: "",
    bannerColor: "#112233",
    statusEmoji: null,
    statusText: null,
    mutualServers: 2,
    kind: "human" as const,
    ...overrides,
  }
}

function makeBotProfileCard(id: string, overrides: Record<string, unknown> = {}) {
  return {
    ...makeHumanProfileCard(id, {
      aboutMe: "Secret bot bio",
      statusEmoji: "⚡",
      statusText: "Working",
      kind: "bot" as const,
    }),
    runtime: "codex-cli",
    ownerProfile: { id: "u_owner", handle: "Owner#0001" },
    ...overrides,
  }
}

function makeBotRuntimeEntry(
  botId: string,
  overrides: {
    machineId?: string
    online?: boolean
    state?: "working" | "idle" | "offline"
    clones?: Array<{ id: string; purpose: string; status: "working" | "idle"; createdAt: string }>
  } = {},
) {
  return {
    botId,
    machineId: "m_1",
    online: true,
    state: "idle" as const,
    clones: [],
    ...overrides,
  }
}

function projectProfileUpdate(
  userId: string,
  name: string,
  kind: "human" | "bot",
  overrides: Record<string, unknown> = {},
) {
  projectCommunityWsEventToDb(capturedQueryClient, {
    type: "community:profile.update",
    userId,
    name,
    discriminator: "0001",
    aboutMe: "",
    bannerColor: null,
    kind,
    ownerUserId: null,
    ...overrides,
  })
}

function setMembersPage(serverId: string, members: Array<Record<string, unknown>>, liveRevision?: number) {
  capturedQueryClient.setQueryData(communityKeys.members(serverId), {
    pages: [{
      members,
      hasMore: false,
      limit: 50,
      ...(liveRevision !== undefined ? { liveRevision } : {}),
    }],
    pageParams: [null],
  })
}

function setAddableMembers(channelId: string, serverId: string, members: Array<Record<string, unknown>>) {
  capturedQueryClient.setQueryData(communityKeys.channelAddableMembers(channelId), {
    serverId,
    relation: "access",
    members,
  })
}

function readInvalidatedKeys(spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }) {
  return spy.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown }).queryKey))
}

function readAddableMember(channelId: string, indexOrUserId: number | string) {
  const data = capturedQueryClient.getQueryData<{ members: Array<Record<string, unknown>> }>(
    communityKeys.channelAddableMembers(channelId),
  )
  return typeof indexOrUserId === "number"
    ? data?.members[indexOrUserId]
    : data?.members.find((m) => m.userId === indexOrUserId)
}

describe("useCommunityWs — presence", () => {
  it("refreshes only active owner bot lists, including a first read racing confirmation", async () => {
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
    setBotOnlineWorking("bot_srv_a")
    setBotOnlineWorking("bot_srv_b_stale")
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
    await seedRawProfiles([
      {
        ...statusProfile("bot_idb_stale", "RestoredBot", "⚡", "Working on it", { discriminator: "1234", kind: "bot" }),
        presence: "online",
      },
    ])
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
    seedProfiles([
      statusProfile("human_zone", "Gus", "🔥", "In the zone", { discriminator: "1813", kind: undefined }),
      statusProfile("human_cook", "Lin", "🛠️", "Cooking", { discriminator: "0901", kind: undefined }),
    ])

    emitScopedSnapshot(
      "server", ["bot_cold_known"], ["bot_cold_known"], [workingStatus("bot_cold_known")], "srv_human_safe",
    )
    expect(botActivityOf("bot_cold_known")).toEqual(WORKING_ACTIVITY)

    await seedServerMemberships([
      { serverId: "srv_human_safe", memberId: "m_hz", userId: "human_zone" },
      { serverId: "srv_human_safe", memberId: "m_hc", userId: "human_cook" },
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
    expect(liveProfileOf("bot_midflight")).toMatchObject({
      name: "MidflightBot",
      presence: "online",
      ...WORKING_ACTIVITY,
    })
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
    await seedServerMemberships([
      { serverId: "srv_a", memberId: "m1", userId: "bot_hid_on" },
      { serverId: "srv_a", memberId: "m2", userId: "bot_cross_on" },
      { serverId: "srv_b", memberId: "m3", userId: "bot_cross_on" },
      { serverId: "srv_a", memberId: "m4", userId: "bot_fr_on" },
      { serverId: "srv_a", memberId: "m5", userId: "bot_own_on" },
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
    type ObsData = {
      machineCapacity: typeof capacity
      quotas: Array<{
        machineId: string
        quota: Array<{
          scope: { agentBackendId: string }
          snapshot: { status: string; limits?: Array<{ usedPercent: number }> }
          dailyHistory?: typeof history
        }>
      }>
    }
    const readObs = () => capturedQueryClient.getQueryData<ObsData>(obsKey)
    const dispatchQuota = (
      machineId: string,
      observedAt: string,
      agentBackendId: CommunityMachineQuotaUpdated["quota"]["agentBackendId"],
      observation: CommunityMachineQuotaUpdated["quota"]["observation"],
    ) =>
      dispatchMachine({
        type: "community:machine.quota_updated",
        machineId,
        observedAt,
        quota: { agentBackendId, observation },
      } satisfies CommunityMachineQuotaUpdated)

    const availableObs: CommunityMachineQuotaUpdated["quota"]["observation"] = {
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
    }
    await dispatchQuota("m_1", "2026-12-18T10:00:00.000Z", "claude", availableObs)
    expect(readObs()).toBeUndefined()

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

    await dispatchQuota("m_1", "2026-12-18T10:00:00.000Z", "claude", availableObs)
    const updated = readObs()
    expect(updated?.machineCapacity).toEqual(capacity)
    expect(updated?.quotas[0]?.quota[0]?.dailyHistory).toEqual(history)
    expect(updated?.quotas[0]?.quota[0]?.snapshot).toMatchObject({
      status: "available",
      observedAt: "2026-12-18T10:00:00.000Z",
      limits: [expect.objectContaining({ usedPercent: 97 })],
    })

    await dispatchQuota("m_1", "2026-12-18T10:05:00.000Z", "claude", {
      status: "error",
      sourceEpoch: "A".repeat(22),
      code: "network",
      retryable: true,
    })
    expect(readObs()?.quotas[0]?.quota[0]?.snapshot).toMatchObject({
      status: "stale",
      limits: [expect.objectContaining({ usedPercent: 97 })],
    })

    // Appending a 2nd backend to an existing machine with an error (no prior snapshot) records status: "error"
    await dispatchQuota("m_1", "2026-12-18T10:06:00.000Z", "codex-cli", {
      status: "error",
      sourceEpoch: "B".repeat(22),
      code: "unavailable",
      retryable: false,
    })
    const withSecondBackend = readObs()
    expect(withSecondBackend?.quotas[0]?.quota).toHaveLength(2)
    expect(withSecondBackend?.quotas[0]?.quota[1]?.snapshot).toEqual({ status: "error", code: "unavailable" })

    // Appending a brand-new machine row preserves existing machine rows
    await dispatchQuota("m_2", "2026-12-18T10:00:00.000Z", "claude", availableObs)
    expect(readObs()?.quotas.map((row) => row.machineId)).toEqual(["m_1", "m_2"])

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
    await mountHook({ viewerUserId: "u_me" })

    const botsObs = observeQuery(communityKeys.bots(), { bots: [] })
    const tasksObs = observeQuery(communityKeys.botTasks(), { tasks: [] })
    const friendsObs = observeQuery(communityKeys.friends(), { friends: [] })
    const dmsObs = observeQuery(communityKeys.dms(), { ids: [] })
    const profileObs = observeQuery(communityKeys.profile("bot_del"), { id: "bot_del" })
    const observers = [botsObs, tasksObs, friendsObs, dmsObs, profileObs]
    try {
      await vi.waitFor(() => {
        for (const obs of observers) {
          expect(obs.isSuccess()).toBe(true)
        }
      })
      expect(botsObs.calls).toBe(1)
      expect(tasksObs.calls).toBe(1)

      await seedRawProfiles([
        {
          ...statusProfile("bot_del", "DeletedBot", "⚡", "Working on it", { discriminator: "9999", kind: "bot" }),
          presence: "online",
        },
      ])
      setBotOnlineWorking("bot_del")
      wsActions().applyBotRuntimeSnapshot([makeBotRuntimeEntry("bot_del", { state: "working" })])
      wsActions().applyBotContextUsage([{ botId: "bot_del", contextUsage: { used: 1000, limit: 10_000 } }])
      applyTypingIndicator(capturedQueryClient, "dm:dm_bot_del", "bot_del", "DeletedBot")
      expect(typingOf("dm:dm_bot_del")?.has("bot_del")).toBe(true)

      await dispatchMachine({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["bot_del"] })

      // P0-2: writes explicit offline/idle tombstone instead of forgetting presence (so stale IDB profile is masked).
      expect(presenceOf("bot_del")).toBe("offline")
      expect(botActivityOf("bot_del")).toBeNull()
      expect(wsState().botRuntimeById.has("bot_del")).toBe(false)
      expect(wsState().botContextUsageById.has("bot_del")).toBe(false)
      expect(typingOf("dm:dm_bot_del")?.has("bot_del")).toBeFalsy()
      expect(liveProfileOf("bot_del")).toMatchObject({
        presence: "offline",
        statusEmoji: null,
        statusText: null,
      })
      await vi.waitFor(() => {
        for (const obs of observers) {
          expect(obs.calls).toBe(2)
        }
      })

      capturedQueryClient.setQueryData(communityKeys.machines(), {
        machines: [machine("m_del", "online")],
      })
      await dispatchMachine({ type: "community:machine.removed", machineId: "m_del" } satisfies CommunityMachineRemoved)
      await vi.waitFor(() => expect(botsObs.calls).toBe(3))
    } finally {
      for (const obs of observers) {
        obs.unsubscribe()
      }
    }
  })

  it(
    "P1-6 & P1-7: syncs presence/activity/typing from bot.runtime events and invalidates bots() on drift",
    async () => {
    await mountHook({ viewerUserId: "u_me" })
    const botsObs = observeQuery(communityKeys.bots(), {
      bots: [
        { id: "bot_known", isActive: true, lastRefreshContextAt: null },
        { id: "bot_paused", isActive: false, lastRefreshContextAt: null },
      ],
    })
    try {
      await vi.waitFor(() => expect(botsObs.isSuccess()).toBe(true))
      expect(botsObs.calls).toBe(1)

      // Known active bot transitions online -> offline -> clears typing, presence, and activity without refetching.
      setBotOnlineWorking("bot_known")
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot")

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_known", { online: false, state: "offline" })],
      })
      expect(presenceOf("bot_known")).toBe("offline")
      expect(botActivityOf("bot_known")).toBeNull()
      expect(typingOf("dm:dm_known")?.has("bot_known")).toBeFalsy()
      expect(botsObs.calls).toBe(1)

      // Known bot transitions online + idle with no working clones -> writes online + clears stale active status.
      wsActions().setBotActivity("bot_known", "⚡", "Working on it")
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_known")],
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
        bots: [makeBotRuntimeEntry("bot_known", { state: "working", clones: [workingClone] })],
      })
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot", 30_000)
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_known", { clones: [workingClone] })],
      })
      expect(typingOf("dm:dm_known")?.has("bot_known")).toBe(true)

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_known", { clones: [{ ...workingClone, status: "idle" }] })],
      })
      expect(typingOf("dm:dm_known")?.has("bot_known")).toBeFalsy()

      // Already-idle bot receiving an idle metadata update does not wipe a freshly arrived wake typing indicator.
      applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot", 30_000)
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_known")],
      })
      expect(typingOf("dm:dm_known")?.has("bot_known")).toBe(true)

      // Subsequent snapshot dropping bot_known marks it offline + clears typing/activity
      // AND invalidates botTasks/friends/dms/profile(bot_known) (P2-1).
      const droppedObservers = [
        observeQuery(communityKeys.botTasks(), { tasks: [] }),
        observeQuery(communityKeys.friends(), { friends: [] }),
        observeQuery(communityKeys.dms(), { ids: [] }),
        observeQuery(communityKeys.profile("bot_known"), { id: "bot_known" }),
      ]
      try {
        await vi.waitFor(() => {
          for (const obs of droppedObservers) {
            expect(obs.isSuccess()).toBe(true)
            expect(obs.calls).toBe(1)
          }
        })
        applyTypingIndicator(capturedQueryClient, "dm:dm_known", "bot_known", "KnownBot")
        await dispatchMachine({
          type: "community:bot.runtime_snapshot",
          bots: [makeBotRuntimeEntry("bot_cross_tab_new")],
        })
        expect(presenceOf("bot_known")).toBe("offline")
        expect(botActivityOf("bot_known")).toBeNull()
        expect(typingOf("dm:dm_known")?.has("bot_known")).toBeFalsy()
        // P1-7 & P2-1: unknown bot + dropped bot invalidate bots(), botTasks(), friends(), dms(), profile().
        await vi.waitFor(() => {
          expect(botsObs.calls).toBe(2)
          for (const obs of droppedObservers) {
            expect(obs.calls).toBe(2)
          }
        })
      } finally {
        for (const obs of droppedObservers) {
          obs.unsubscribe()
        }
      }

      // P1-7: cached isActive === false bot coming online invalidates communityKeys.bots().
      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [makeBotRuntimeEntry("bot_paused")],
      })
      await vi.waitFor(() => expect(botsObs.calls).toBe(3))
    } finally {
      botsObs.unsubscribe()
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
    const emitAudit = (
      id: string,
      kind: "session_reset" | "nap",
      trigger: string,
      createdAt: string,
    ) =>
      dispatchMachine({
        type: "community:bot.audit_event",
        botId: "bot_awake",
        id,
        kind,
        payload: { trigger },
        createdAt,
      } satisfies CommunityBotAuditEvent)
    const readAwake = (id: string) =>
      capturedQueryClient.getQueryData<{ bots: Array<{ id: string; lastRefreshContextAt?: string | null }> }>(
        communityKeys.bots(),
      )?.bots.find((b) => b.id === id)?.lastRefreshContextAt

    await emitAudit("audit_reset_1", "session_reset", "owner_reset", "2026-09-01T15:00:00.000Z")
    expect(readAwake("bot_awake")).toBe("2026-09-01T15:00:00.000Z")
    expect(readAwake("bot_other")).toBe("2026-09-01T08:00:00.000Z")

    // Older out-of-order session_reset must not regress lastRefreshContextAt.
    await emitAudit("audit_reset_old", "session_reset", "idle_timeout", "2026-09-01T12:00:00.000Z")
    expect(readAwake("bot_awake")).toBe("2026-09-01T15:00:00.000Z")

    // Newer nap audit event also advances lastRefreshContextAt.
    await emitAudit("audit_nap_2", "nap", "nap", "2026-09-01T18:00:00.000Z")
    expect(readAwake("bot_awake")).toBe("2026-09-01T18:00:00.000Z")
  })

  it(
    "P1-5: Hide My Bots empty member.update evicts inactive server ProfileCard and masks + refetches active card",
    async () => {
    await mountHook({ viewerUserId: "u_viewer" })
    const dispatchEmptyMemberUpdate = (memberId: string, userId: string) =>
      dispatchMachine({ type: "community:member.update", serverId: "srv_hide", memberId, userId, changes: {} })

    // 1. Inactive cached ProfileCard (closed within 5m stale window) is removed immediately.
    const inactiveKey = communityKeys.profile("bot_inactive", "srv_hide")
    capturedQueryClient.setQueryData(inactiveKey, makeBotProfileCard("bot_inactive", { ownedByViewer: false }))
    await dispatchEmptyMemberUpdate("mem_1", "bot_inactive")
    expect(capturedQueryClient.getQueryData(inactiveKey)).toBeUndefined()

    // 2. Active non-owner ProfileCard is masked to human in-place AND triggers active refetch.
    const activeKey = communityKeys.profile("bot_open", "srv_hide")
    let resolveRefetch!: (value: unknown) => void
    const activeObs = observeQuery(
      activeKey,
      (call) => (
        call === 1
          ? makeBotProfileCard("bot_open", { ownedByViewer: false })
          : new Promise((resolve) => { resolveRefetch = resolve })
      ),
      { staleTime: 5 * 60 * 1000 },
    )
    const ownedKey = communityKeys.profile("bot_own", "srv_hide")
    const ownedObs = observeQuery(
      ownedKey,
      () => makeBotProfileCard("bot_own", { ownedByViewer: true }),
      { staleTime: 5 * 60 * 1000 },
    )
    try {
      await vi.waitFor(() => {
        expect(activeObs.isSuccess()).toBe(true)
        expect(ownedObs.isSuccess()).toBe(true)
      })
      expect(activeObs.calls).toBe(1)

      await dispatchEmptyMemberUpdate("mem_2", "bot_open")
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
      await vi.waitFor(() => expect(activeObs.calls).toBe(2))
      resolveRefetch({ ...maskedNow, statusEmoji: "🎧", statusText: "Listening" })

      // Owner's own bot stays kind: "bot" while still invalidating active card.
      await dispatchEmptyMemberUpdate("mem_3", "bot_own")
      expect(capturedQueryClient.getQueryData<{ kind: string }>(ownedKey)?.kind).toBe("bot")
      await vi.waitFor(() => expect(ownedObs.calls).toBe(2))

      // 3. P1-1: Deferred in-flight pre-hide profile fetch resolving AFTER member.update
      // is cancelled and MUST NOT overwrite the masked human profile.
      const raceKey = communityKeys.profile("bot_inflight", "srv_hide")
      capturedQueryClient.setQueryData(raceKey, makeBotProfileCard("bot_inflight", { ownedByViewer: false }))
      let resolvePreHide!: (value: unknown) => void
      let preHideSignal: AbortSignal | undefined
      const raceObs = observeQuery(
        raceKey,
        (call, { signal }) => {
          if (call === 1) {
            preHideSignal = signal
            return new Promise((resolve) => { resolvePreHide = resolve })
          }
          return makeHumanProfileCard("bot_inflight", { statusEmoji: "☕", statusText: "Away" })
        },
        { staleTime: 0 },
      )
      try {
        await vi.waitFor(() => expect(raceObs.calls).toBe(1))
        await dispatchEmptyMemberUpdate("mem_4", "bot_inflight")
        expect(preHideSignal?.aborted).toBe(true)
        await vi.waitFor(() => expect(raceObs.calls).toBe(2))
        // Stale pre-hide bot payload resolves AFTER member.update — must NOT overwrite human card.
        resolvePreHide(makeBotProfileCard("bot_inflight", { ownedByViewer: false }))
        await Promise.resolve()
        const finalCard = capturedQueryClient.getQueryData<Record<string, unknown>>(raceKey)
        expect(finalCard).toMatchObject({ id: "bot_inflight", kind: "human", aboutMe: "" })
        expect(finalCard).not.toHaveProperty("ownerProfile")
      } finally {
        raceObs.unsubscribe()
      }
    } finally {
      activeObs.unsubscribe()
      ownedObs.unsubscribe()
    }
  })

  it(
    "R2-P1-16 & #13: unhide refreshes masked members/cards, hide clears surfaces, and member.join propagates kind",
    async () => {
    await mountHook({ viewerUserId: "u_viewer" })
    const registry = registryOf()

    // Seed channels for srv_hidden and srv_visible so server-scoped cleanup knows channel ownership.
    wsActions().observeChannelScope("srv_hidden", "ch_hidden")
    wsActions().observeChannelScope("srv_visible", "ch_visible")

    const joinBot = (serverId: string, id: string, kind: "bot" | "human", joinedAt: string) =>
      projectCommunityWsEventToDb(capturedQueryClient, {
        type: "community:member.join",
        serverId,
        member: {
          id,
          userId: "bot_x",
          name: "CrossBot",
          discriminator: "4321",
          avatar: null,
          avatarVersion: 1,
          role: "member",
          joinedAt,
          kind,
        },
      })

    // Seed global bot profile (already kind: "bot" because visible in srv_visible).
    joinBot("srv_visible", "mem_vis_bot", "bot", "2026-12-28T00:00:00.000Z")
    expect(registry.collections.profiles.get("bot_x")?.kind).toBe("bot")

    // Hidden bot joining srv_hidden with kind: "human" must preserve global kind: "bot".
    const srvVisibleMembersKey = communityKeys.members("srv_visible")
    const srvHiddenMembersKey = communityKeys.members("srv_hidden")
    setMembersPage("srv_visible", [{ id: "mem_vis_bot", userId: "bot_x", isBot: true }], 1)
    setMembersPage("srv_hidden", [{ id: "mem_hid_bot", userId: "bot_x" }], 1)
    capturedQueryClient.setQueryData(
      communityKeys.profile("bot_x", "srv_hidden"),
      makeHumanProfileCard("bot_x", { name: "CrossBot", discriminator: "4321", bannerColor: null }),
    )
    joinBot("srv_hidden", "mem_hid_bot", "human", "2026-12-28T00:00:01.000Z")
    expect(registry.collections.profiles.get("bot_x")?.kind).toBe("bot")

    // 1. Unhide (true -> false): profile.update { kind: "bot" } arrives when prevKind is ALREADY "bot".
    // Must invalidate masked srv_hidden members + profile(bot_x), without needlessly invalidating srv_visible!
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    try {
      projectProfileUpdate("bot_x", "CrossBot", "bot", {
        discriminator: "4321",
        aboutMe: "Helper",
        ownerUserId: "u_owner",
      })
      const invalidatedKeys = readInvalidatedKeys(invalidateSpy)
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
      expect(typingOf("ch:ch_hidden")).toBeUndefined()
      expect(typingOf("ch:ch_visible")?.has("bot_x")).toBe(true)
      const hideKeys = readInvalidatedKeys(invalidateSpy)
      expect(hideKeys).toContain(JSON.stringify(communityKeys.bans("srv_hidden")))
      expect(hideKeys).toContain(JSON.stringify(communityKeys.channelPermissions("ch_hidden")))
      expect(hideKeys).toContain(JSON.stringify(communityKeys.channelPosters("ch_hidden")))
      expect(hideKeys).not.toContain(JSON.stringify(communityKeys.bans("srv_visible")))
      expect(hideKeys).not.toContain(JSON.stringify(communityKeys.channelPosters("ch_visible")))

      // 3. Global hide via profile.update { kind: "human" } clears remaining typing & server surfaces.
      invalidateSpy.mockClear()
      projectProfileUpdate("bot_x", "CrossBot", "human", { discriminator: "4321" })
      expect(typingOf("ch:ch_visible")).toBeUndefined()
      const globalHideKeys = readInvalidatedKeys(invalidateSpy)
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
      try {
        // 1. Cold profiles (prevKind === undefined) with cached serverMembers bot + bans/posters -> runs cleanup.
        const srvMembersKey = communityKeys.members("srv_cold")
        setMembersPage("srv_cold", [{ id: "m_cold", userId: "bot_cold_1", isBot: true }])
        capturedQueryClient.setQueryData(communityKeys.bans("srv_cold"), { bans: [] })
        projectProfileUpdate("bot_cold_1", "ColdBot1", "human", { discriminator: "0001" })
        const cold1Keys = readInvalidatedKeys(invalidateSpy)
        expect(cold1Keys).toContain(JSON.stringify(srvMembersKey))
        expect(cold1Keys).toContain(JSON.stringify(communityKeys.bans("srv_cold")))
        expect(cold1Keys).toContain(JSON.stringify(["community", "profile", "bot_cold_1"]))
        const maskedPages = capturedQueryClient.getQueryData<{
          pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }>
        }>(srvMembersKey)
        expect(maskedPages?.pages[0]?.members[0]?.isBot).toBe(false)

        // 2. Cold profiles with ONLY a cached bot ProfileCard -> invalidates card & server surfaces.
        invalidateSpy.mockClear()
        capturedQueryClient.setQueryData(
          communityKeys.profile("bot_cold_2", "srv_cold"),
          makeBotProfileCard("bot_cold_2", {
            name: "ColdBot2",
            discriminator: "0002",
            aboutMe: "",
            bannerColor: null,
            statusEmoji: null,
            statusText: null,
            mutualServers: 1,
          }),
        )
        projectProfileUpdate("bot_cold_2", "ColdBot2", "human", { discriminator: "0002" })
        expect(readInvalidatedKeys(invalidateSpy)).toContain(JSON.stringify(["community", "profile", "bot_cold_2"]))

        // 3. Cold profiles with ONLY cached channelMembers bot -> masks & invalidates.
        invalidateSpy.mockClear()
        const chMembersKey = communityKeys.channelMembers("ch_cold", "access")
        capturedQueryClient.setQueryData(chMembersKey, {
          serverId: "srv_cold",
          relation: "access",
          members: [{ id: "m_ch", userId: "bot_cold_3", isBot: true }],
        })
        projectProfileUpdate("bot_cold_3", "ColdBot3", "human", { discriminator: "0003" })
        expect(readInvalidatedKeys(invalidateSpy)).toContain(JSON.stringify(chMembersKey))

        // 4. Cold profiles with ONLY typingByScope -> clears typing & invalidates profile.
        invalidateSpy.mockClear()
        applyTypingIndicator(capturedQueryClient, "dm:dm_cold", "bot_cold_4", "ColdBot4", 30_000)
        projectProfileUpdate("bot_cold_4", "ColdBot4", "human", { discriminator: "0004" })
        expect(typingOf("dm:dm_cold")).toBeUndefined()
        expect(readInvalidatedKeys(invalidateSpy)).toContain(JSON.stringify(["community", "profile", "bot_cold_4"]))

        // 5. Ordinary cold human (no cached bot state) and warm human->human trigger ZERO invalidations.
        invalidateSpy.mockClear()
        projectProfileUpdate("u_ordinary_human", "Alice", "human", { discriminator: "0005", aboutMe: "hi" })
        expect(invalidateSpy).not.toHaveBeenCalled()
        projectProfileUpdate("u_ordinary_human", "Alice Updated", "human", {
          discriminator: "0005",
          aboutMe: "hi again",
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
      const { projectDirectoryWindow } = await import("@/lib/community/directory-window-persistence")
      const registry = registryOf()

      // Seed bot_p0 in canonical profiles + serverMemberships + Group DM channelMemberships.
      await seedRawProfiles([
        statusProfile("bot_p0", "HiddenBot", "⚡", "Working", { discriminator: "7777", kind: "bot" }),
      ])
      await seedServerMemberships([{ serverId: "srv_p0", memberId: "mem_p0", userId: "bot_p0" }])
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
      const botCard = makeBotProfileCard("bot_p0", {
        discriminator: "7777",
        ownerProfile: { id: "u_bob", name: "Bob", discriminator: "0001", image: null, avatarVersion: 1 },
        runtime: { state: "working" as const, machineName: "Bob-Mac" },
      })
      capturedQueryClient.setQueryData(inactiveCardKey, botCard)
      const activeObs = observeQuery(
        activeCardKey,
        (call) => {
          if (call === 1) return botCard
          throw new Error("offline")
        },
        { retry: false },
      )

      // Seed addable-members cache with addRestrictedReason.
      const workStatus = { statusEmoji: "⚡", statusText: "Working" }
      const clearedStatus = { statusEmoji: undefined, statusText: undefined }
      const restricted = "owner_not_in_channel"
      setAddableMembers("ch_priv_p0", "srv_p0", [
        { id: "mem_p0", userId: "bot_p0", isBot: true, ...workStatus, addRestrictedReason: restricted },
        { id: "mem_other", userId: "u_other" },
      ])

      try {
        await vi.waitFor(() => expect(activeObs.isSuccess()).toBe(true))

        // 1. P0-1 & P0-2 via community:profile.update { kind: "human" }.
        projectProfileUpdate("bot_p0", "HiddenBot", "human", { discriminator: "7777", bannerColor: "#112233" })

        // Inactive card evicted immediately.
        expect(capturedQueryClient.getQueryState(inactiveCardKey)).toBeUndefined()
        // Active card synchronously scrubbed to fail-closed human (no runtime/ownerProfile/aboutMe/status).
        const scrubbed = capturedQueryClient.getQueryData<Record<string, unknown>>(activeCardKey)
        expect(scrubbed).toEqual(makeHumanProfileCard("bot_p0", { discriminator: "7777" }))
        expect(scrubbed?.runtime).toBeUndefined()
        expect(scrubbed?.ownerProfile).toBeUndefined()
        // Even after offline refetch fails, active card stays scrubbed as human.
        await vi.waitFor(() => expect(activeObs.calls).toBe(2))
        expect(capturedQueryClient.getQueryData<Record<string, unknown>>(activeCardKey)?.kind).toBe("human")

        // addRestrictedReason stripped from cached addable-members + IDB auxiliary scope retired.
        const maskedBotEntry = readAddableMember("ch_priv_p0", "bot_p0")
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
                { id: "m_h", userId: "bot_human_prof", isBot: true, addRestrictedReason: restricted },
                { id: "m_f", userId: "bot_flag_false", isBot: false, addRestrictedReason: restricted },
                { id: "m_v", userId: "bot_visible", isBot: true, addRestrictedReason: restricted },
              ],
            },
          },
          { profiles: profilesForProjection },
        )
        expect(projected.kind).toBe("addable")
        if (projected.kind === "addable") {
          expect(projected.data.members.find((m) => m.userId === "bot_human_prof")).toEqual({
            id: "m_h", userId: "bot_human_prof", isBot: false, ...clearedStatus,
          })
          expect(projected.data.members.find((m) => m.userId === "bot_flag_false")).toEqual({
            id: "m_f", userId: "bot_flag_false", isBot: false,
          })
          expect(projected.data.members.find((m) => m.userId === "bot_visible")).toMatchObject({
            userId: "bot_visible", isBot: true, addRestrictedReason: restricted,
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
                { id: "bot_human_prof", userId: "bot_human_prof", isBot: true, ...workStatus },
                { id: "u_human", userId: "u_human", statusEmoji: "🚀", statusText: "Shipping" },
              ],
            },
          },
          { profiles: profilesForProjection },
        )
        expect(projectedGdm.kind).toBe("channel-members")
        if (projectedGdm.kind === "channel-members") {
          expect(projectedGdm.data.members).toEqual([
            { id: "bot_human_prof", userId: "bot_human_prof", isBot: false, ...clearedStatus },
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
                  { id: "m_h", userId: "bot_human_prof", isBot: true, ...workStatus },
                  { id: "m_v", userId: "bot_visible", isBot: true, ...workStatus },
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
            { id: "m_h", userId: "bot_human_prof", isBot: false, ...clearedStatus },
            { id: "m_v", userId: "bot_visible", isBot: true, ...workStatus },
          ])
        }

        // 3. P0-1: Cross-server cold member.update masks addable-members using data.serverId even when channel
        // is absent from collections.channels, cancels pre-hide in-flight fetch, and leaves srv_s2 untouched.
        const coldS1Key = communityKeys.channelAddableMembers("ch_cold_s1")
        const s1Entry = {
          id: "m_s1", userId: "bot_cross_s1", isBot: true, ...workStatus, addRestrictedReason: restricted,
        }
        setAddableMembers("ch_cold_s1", "srv_s1", [s1Entry])
        setAddableMembers("ch_cold_s2", "srv_s2", [{ ...s1Entry, id: "m_s2" }])
        let preHideSignal: AbortSignal | undefined
        const coldObs = observeQuery(
          coldS1Key,
          (call, { signal }) => {
            if (call === 1) {
              preHideSignal = signal
              return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
              })
            }
            return { serverId: "srv_s1", relation: "access", members: [{ id: "m_s1", userId: "bot_cross_s1" }] }
          },
          { retry: false, staleTime: 0 },
        )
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
          const nextS1 = readAddableMember("ch_cold_s1", 0)
          expect(nextS1).toMatchObject({ userId: "bot_cross_s1", isBot: false })
          expect("addRestrictedReason" in (nextS1 ?? {})).toBe(false)
          // Unrelated srv_s2 remains untouched.
          expect(readAddableMember("ch_cold_s2", 0)).toMatchObject({
            userId: "bot_cross_s1", isBot: true, addRestrictedReason: restricted,
          })
        } finally {
          coldObs.unsubscribe()
        }

        // 4. P1-2: Warm prevKind === "human" race (global GET flipped profiles first) still scrubs cached
        // server-scoped bot card and addable-members when community:profile.update { kind: "human" } arrives.
        await seedRawProfiles([statusProfile("bot_warm_race", "RaceBot", null, null, { kind: "human" })])
        const raceCardKey = communityKeys.profile("bot_warm_race", "srv_race")
        capturedQueryClient.setQueryData(raceCardKey, { ...botCard, id: "bot_warm_race", name: "RaceBot" })
        setAddableMembers("ch_race", "srv_race", [
          { id: "m_race", userId: "bot_warm_race", isBot: true, addRestrictedReason: restricted },
        ])
        projectProfileUpdate("bot_warm_race", "RaceBot", "human", { discriminator: "8888" })
        expect(capturedQueryClient.getQueryState(raceCardKey)).toBeUndefined()
        const maskedRaceEntry = readAddableMember("ch_race", 0)
        expect(maskedRaceEntry).toMatchObject({ userId: "bot_warm_race", isBot: false })
        expect("addRestrictedReason" in (maskedRaceEntry ?? {})).toBe(false)
      } finally {
        consoleErrorSpy.mockRestore()
        activeObs.unsubscribe()
      }
    },
  )

  it(
    "R4-P1-1: prevents cold-cache HTTP seeds and D1-fallback presence snapshots from resurrecting ghost Working",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const registry = registryOf()
      const startPendingSeed = (id: string, name: string) => {
        let resolve!: () => void
        const promise = loadAndSeedProfiles(
          () => new Promise<void>((r) => { resolve = r }),
          () => [{
            ...communityUserProfilePatch(
              id,
              profileResourceFixture(statusProfile(id, name, "⚡", "Working", { kind: "bot" })),
            ),
            presence: "online" as const,
          }],
          registry,
        )
        return { promise, resolve: () => resolve() }
      }

      // Path A & B: Cold cache (bot_cold_a absent from profiles & botActivityById).
      // End-to-end loadAndSeedProfiles: while HTTP is in-flight, bot goes offline then reconnects idle;
      // stale HTTP resolves with Working -> writeCommunityProfilePatches writes stale Working to profiles,
      // but seedBotActivity writes null sentinel so applyLiveBotRuntimeToProfile NEVER resurrects Working!
      const coldHttp = startPendingSeed("bot_cold_a", "ColdBotA")
      await Promise.resolve()
      emitPresenceUpdate("bot_cold_a", false)
      emitPresenceUpdate("bot_cold_a", true)
      coldHttp.resolve()
      await coldHttp.promise
      expect(botActivityOf("bot_cold_a")).toBeNull()
      expect(liveProfileOf("bot_cold_a")).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })

      // In-flight live status.update(Building, isBot: true) is NOT overwritten by an older rejected HTTP seed.
      const liveHttp = startPendingSeed("bot_live_b", "LiveBotB")
      await Promise.resolve()
      emitPresenceUpdate("bot_live_b", true)
      emitEvent({
        type: "community:status.update",
        userId: "bot_live_b",
        statusEmoji: "🚀",
        statusText: "Building",
        isBot: true,
      } satisfies CommunityStatusUpdate)
      liveHttp.resolve()
      await liveHttp.promise
      expect(liveProfileOf("bot_live_b")).toMatchObject({
        presence: "online",
        statusEmoji: "🚀",
        statusText: "Building",
      })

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
      await seedRawProfiles([statusProfile("bot_idb_c1", "IdbBot1", "⚡", "Working", { kind: "bot" })])
      await seedServerMemberships([{ serverId: "srv_c", memberId: "mem_c1", userId: "bot_idb_c1" }])
      emitEvent({
        type: "community:presence.snapshot",
        onlineUserIds: [],
        scope: "server",
        serverId: "srv_c",
        scopeUserIds: ["bot_idb_c1"],
      })
      expect(botActivityOf("bot_idb_c1")).toBeNull()
      emitPresenceUpdate("bot_idb_c1", true)
      expect(liveProfileOf("bot_idb_c1")).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })

      // Path C (2): Offline bot covered via serverMemberships (omitted from scopeUserIds) with botStatuses: [].
      await seedRawProfiles([statusProfile("bot_idb_c2", "IdbBot2", "⚡", "Working", { kind: "bot" })])
      await seedServerMemberships([{ serverId: "srv_c2", memberId: "mem_c2", userId: "bot_idb_c2" }])
      emitScopedSnapshot("server", [], [], [], "srv_c2")
      expect(botActivityOf("bot_idb_c2")).toBeNull()
    },
  )

  it(
    "R4-P2-1: late machine.created (offline, lastSeenAt: null) does not overwrite an already-online machine",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const seedMachines = (machines: CommunityMachineSummary[]) =>
        capturedQueryClient.setQueryData<MachinesResponse>(communityKeys.machines(), {
          machines, complete: true, observed: true,
        })
      const dispatchCreated = (tokenId: string, next: CommunityMachineSummary) =>
        dispatchMachine({ type: "community:machine.created", tokenId, machine: next } satisfies CommunityMachineCreated)
      const firstMachine = () => readCache()?.machines[0]

      const baseMachine = machine("mach_race", "online", {
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      })
      seedMachines([baseMachine])

      await dispatchCreated("tok_late", {
        ...baseMachine, status: "offline", lastSeenAt: null, availableRuntimes: [],
      })
      expect(firstMachine()).toMatchObject({
        id: "mach_race",
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      })

      // Also guard against older non-null lastSeenAt on both online and offline existing machines.
      await dispatchCreated("tok_older_online", {
        ...baseMachine,
        status: "offline",
        lastSeenAt: "2026-12-28T00:30:00.000Z",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      })
      expect(firstMachine()).toMatchObject({
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      })

      seedMachines([machine("mach_off", "offline", { lastSeenAt: "2026-12-28T02:00:00.000Z" })])
      await dispatchCreated("tok_older_off", machine("mach_off", "offline", { lastSeenAt: "2026-12-28T01:00:00.000Z" }))
      expect(firstMachine()).toMatchObject({ status: "offline", lastSeenAt: "2026-12-28T02:00:00.000Z" })
    },
  )

  it(
    "clears non-clone channel typing when main transitions working to idle while a clone keeps working",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const now = "2026-12-29T10:00:00.000Z"
      const mainClones = [
        { id: "ch_side_b", purpose: "Side channel task", status: "working" as const, createdAt: now },
        { id: "ch_side_idle", purpose: "Finished side task", status: "idle" as const, createdAt: now },
      ]
      const synthClones = [
        { id: "c_0123456789abcdef", purpose: "Local task", status: "working" as const, createdAt: now },
      ]
      const emitRuntime = (
        type: "community:bot.runtime_snapshot" | "community:bot.runtime_update",
        state: "working" | "idle",
      ) =>
        emitEvent({
          type,
          bots: [
            makeBotRuntimeEntry("bot_main_and_clone", { machineId: "mach_1", state, clones: mainClones }),
            makeBotRuntimeEntry("bot_synth_clone", { machineId: "mach_1", state, clones: synthClones }),
          ],
        })

      emitRuntime("community:bot.runtime_snapshot", "working")

      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "u_other", "Bob", 30_000)
      applyTypingIndicator(capturedQueryClient, "dm:dm_main", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_side_b", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_side_idle", "bot_main_and_clone", "AlphaBot", 30_000)
      applyTypingIndicator(capturedQueryClient, "ch:ch_general", "bot_synth_clone", "BetaBot", 30_000)

      emitRuntime("community:bot.runtime_update", "idle")

      expect(typingOf("ch:ch_general")?.has("bot_main_and_clone")).toBe(false)
      expect(typingOf("ch:ch_general")?.has("bot_synth_clone")).toBe(false)
      expect(typingOf("ch:ch_general")?.get("u_other")).toBe("Bob")
      expect(typingOf("dm:dm_main")).toBeUndefined()
      expect(typingOf("ch:ch_side_idle")).toBeUndefined()
      expect(typingOf("ch:ch_side_b")?.get("bot_main_and_clone")).toBe("AlphaBot")
    },
  )

  it(
    "P1-3b: handleMachineUpdated invalidates /machines on steady-state ownerSecurity update or pinnedRootKeyId mismatch",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      const {
        rememberActiveOwnerUserId,
        resetOwnerStubForTest,
        setAccountProtectionEnabled,
      } = await import("@/lib/owner-auth/egress-stub")
      const { ownerSecurityServerQueryOptions } = await import("@/hooks/community/use-owner-auth-host-gate")
      resetOwnerStubForTest()
      rememberActiveOwnerUserId("u_me")
      setAccountProtectionEnabled("u_me", true)
      const oldRoot = "OLDROOTKEYID1234567890"
      const newRoot = "NEWROOTKEYID0987654321"
      capturedQueryClient.setQueryData(ownerSecurityServerQueryOptions("u_me").queryKey, {
        inventory: { rootKeyId: newRoot, rootPubKey: "A".repeat(43), revocationRev: 0, trustedDevices: [] },
        revocationList: null,
      })
      const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
      try {
        // 1. Steady-state online machine re-bound via CLI (status/version/runtimes unchanged, ownerSigEnforced already true)
        const base = machine("mach_rebind", "online", {
          daemonVersion: "1.2.0",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
          ownerSecurity: {
            ownerSig: true,
            ownerSigEnforced: true,
            ownerMsgSig: true,
            pinnedRootKeyId: oldRoot,
          },
        })
        capturedQueryClient.setQueryData<MachinesResponse>(communityKeys.machines(), {
          machines: [base], complete: true, observed: true,
        })
        const { ownerSecurity: _baseSec, ...wsBase } = base
        await dispatchMachine({
          type: "community:machine.updated",
          machine: wsBase,
        })
        expect(readInvalidatedKeys(invalidateSpy)).toContain(JSON.stringify(communityKeys.machines()))

        // 2. Routine runtime status change on a machine whose pinnedRootKeyId ALREADY matches does NOT refetch /machines
        invalidateSpy.mockClear()
        const matched = {
          ...base,
          ownerSecurity: {
            ownerSig: true,
            ownerSigEnforced: true,
            ownerMsgSig: true,
            pinnedRootKeyId: newRoot,
          },
        }
        capturedQueryClient.setQueryData<MachinesResponse>(communityKeys.machines(), {
          machines: [matched], complete: true, observed: true,
        })
        const { ownerSecurity: _matchedSec, ...wsMatched } = matched
        await dispatchMachine({
          type: "community:machine.updated",
          machine: { ...wsMatched, availableRuntimes: [{ id: "codex", status: "healthy" }] },
        })
        expect(readInvalidatedKeys(invalidateSpy)).not.toContain(JSON.stringify(communityKeys.machines()))
      } finally {
        invalidateSpy.mockRestore()
        resetOwnerStubForTest()
      }
    },
  )
})

import { applyLiveBotRuntimeToProfile, deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { currentCommunityEventFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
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
    const unsubTasks = tasksObserver.subscribe(() => undefined)
    try {
      await vi.waitFor(() => {
        expect(botsObserver.getCurrentResult().isSuccess).toBe(true)
        expect(tasksObserver.getCurrentResult().isSuccess).toBe(true)
      })
      expect(botsFetches).toBe(1)
      expect(tasksFetches).toBe(1)

      wsActions().setPresence("bot_del", "online")
      wsActions().setBotActivity("bot_del", "⚡", "Working on it")
      wsActions().applyBotRuntimeSnapshot([
        { botId: "bot_del", machineId: "m_1", online: true, state: "working", clones: [] },
      ])
      wsActions().applyBotContextUsage([{ botId: "bot_del", contextUsage: { used: 1000, limit: 10_000 } }])

      await dispatchMachine({
        type: "community:bot.runtime_update",
        bots: [],
        removedBotIds: ["bot_del"],
      })

      expect(presenceOf("bot_del")).toBeUndefined()
      expect(wsState().botActivityById.has("bot_del")).toBe(false)
      expect(wsState().botRuntimeById.has("bot_del")).toBe(false)
      expect(wsState().botContextUsageById.has("bot_del")).toBe(false)
      await vi.waitFor(() => {
        expect(botsFetches).toBe(2)
        expect(tasksFetches).toBe(2)
      })

      capturedQueryClient.setQueryData(communityKeys.machines(), {
        machines: [machine("m_del", "online")],
      })
      await dispatchMachine({ type: "community:machine.removed", machineId: "m_del" } satisfies CommunityMachineRemoved)
      await vi.waitFor(() => expect(botsFetches).toBe(3))
    } finally {
      unsubBots()
      unsubTasks()
    }
  })
})

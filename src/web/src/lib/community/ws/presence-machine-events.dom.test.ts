import { currentCommunityEventFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { act } from "react"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CommunityBotAuditEvent,
  CommunityMachineCreated,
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
    const { useCommunityWsStore } = await import("@/stores/community/ws")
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
    const { useCommunityWsStore } = await import("@/stores/community/ws")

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

  it("clears running flag across channel, server sidebar, and DM sidebar following-bots caches when a bot goes offline", async () => {
    await mountHook()
    const botA = {
      id: "bot_offline_a",
      name: "Alpha",
      discriminator: "0001",
      avatar: null,
      running: true,
      lastActivityAt: "2026-12-07T10:00:00.000Z",
    }
    const botB = {
      id: "bot_online_b",
      name: "Beta",
      discriminator: "0002",
      avatar: null,
      running: true,
      lastActivityAt: "2026-12-07T10:01:00.000Z",
    }
    const chKey = communityKeys.channelFollowingBots("ch_pres")
    const srvKey = communityKeys.serverFollowingBots("srv_pres")
    const dmKey = communityKeys.dmFollowingBots()
    capturedQueryClient.setQueryData(chKey, { bots: [botA, botB] })
    capturedQueryClient.setQueryData(srvKey, { channels: { ch_pres: [botA, botB] } })
    capturedQueryClient.setQueryData(dmKey, { channels: { dm_pres: [botA] } })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:presence.update",
      userId: "bot_offline_a",
      online: false,
    } satisfies CommunityPresenceUpdate))

    const chBots = capturedQueryClient.getQueryData<{ bots: Array<{ id: string; running: boolean }> }>(chKey)?.bots
    expect(chBots?.find((b) => b.id === "bot_offline_a")?.running).toBe(false)
    expect(chBots?.find((b) => b.id === "bot_online_b")?.running).toBe(true)

    const srvBots = capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ id: string; running: boolean }>> }>(srvKey)?.channels.ch_pres
    expect(srvBots?.find((b) => b.id === "bot_offline_a")?.running).toBe(false)
    expect(srvBots?.find((b) => b.id === "bot_online_b")?.running).toBe(true)

    const dmBots = capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ id: string; running: boolean }>> }>(dmKey)?.channels.dm_pres
    expect(dmBots?.find((b) => b.id === "bot_offline_a")?.running).toBe(false)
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
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    expect(getCapturedRuntime().ws.get()).not.toHaveProperty("profilesByUserId")
    expect(getCapturedRuntime().ws.get().presenceByUserId.has("u_status")).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it("flips cached following-bot running state on active, idle, and cleared (null) status updates", async () => {
    await mountHook()
    const key = communityKeys.channelFollowingBots("ch_live")
    capturedQueryClient.setQueryData(key, {
      bots: [{
        id: "bot_live",
        name: "Alli",
        discriminator: "6011",
        avatar: null,
        running: false,
        lastActivityAt: "2026-12-04T10:00:00.000Z",
      }],
    })

    // Transition Idle -> Running
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:status.update",
      userId: "bot_live",
      statusEmoji: "⚡",
      statusText: "Working on it",
    }))
    const afterStart = capturedQueryClient.getQueryData<{ bots: Array<{ running: boolean; lastActivityAt: string }> }>(key)
    expect(afterStart?.bots[0]?.running).toBe(true)
    expect(afterStart?.bots[0]?.lastActivityAt).not.toBe("2026-12-04T10:00:00.000Z")

    // Transition Running -> null/null (cleared status must NOT stay stuck on running)
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:status.update",
      userId: "bot_live",
      statusEmoji: null,
      statusText: null,
    }))
    const afterClear = capturedQueryClient.getQueryData<{ bots: Array<{ running: boolean }> }>(key)
    expect(afterClear?.bots[0]?.running).toBe(false)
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

    const { useCommunityWsStore } = await import("@/stores/community/ws")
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
      const { useCommunityStore } = await import("@/stores/community")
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
    const removed: CommunityMachineRemoved = { type: "community:machine.removed", machineId: "online" }
    await dispatchMachine(removed)
    await dispatchMachine(removed)
    expect(readCache()).toEqual({ machines: [offline], machineCapacity: capacity })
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
})

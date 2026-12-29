import { WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  broadcastToUsers: vi.fn(async () => undefined),
  broadcastToUserSafe: vi.fn(async () => undefined),
  broadcastSplitBotProfileUpdate: vi.fn(async () => undefined),
  broadcastDeliveriesSafe: vi.fn(async () => undefined),
  buildBotFollowUpdateEvent: vi.fn((args: unknown) => args),
  fanOutStatusUpdate: vi.fn(async () => undefined),
  fanOutToChannel: vi.fn(async () => undefined),
  fanOutToServerMembers: vi.fn(async () => undefined),
  fanOutToUsers: vi.fn(async () => undefined),
  getProfileAudience: vi.fn<() => Promise<string[]>>(async () => []),
  pushBotEventToMachine: vi.fn(async () => ({ sent: 1 })),
  fanOutRemoteLocalClonesTeardown: vi.fn(async () => undefined),
  forceCloseCommunityMachinesByDoNames: vi.fn(async () => undefined),
  offlineMachineOwnedBotRuntime: vi.fn(async () => undefined),
  syncServerRoomPresence: vi.fn(async () => undefined),
  listMemberUserIds: vi.fn<() => Promise<string[]>>(),
  listServerIdsForUsers: vi.fn<() => Promise<Map<string, string[]>>>(async () => new Map()),
  listDirectPresencePeersForUsers: vi.fn<
    () => Promise<Map<string, { friendIds?: string[]; allPeerIds: string[] }>>
  >(async () => new Map()),
  listActiveFriendshipsForBot: vi.fn<
    () => Promise<
      Array<{
        id: string
        requesterId: string
        addresseeId: string
        status: string
        needsOwnerApproval: string | null
        peerUserId: string
        peerIsBot: boolean
        peerOwnerUserId: string | null
      }>
    >
  >(async () => []),
  buildCancelledCardBroadcastsForFriendships: vi.fn<
    () => Promise<Array<{ userId: string; event: Record<string, unknown> }>>
  >(async () => []),
  listBotServerMemberships: vi.fn<() => Promise<string[]>>(async () => []),
  listBotScheduleEventIds: vi.fn<() => Promise<string[]>>(async () => []),
  listGroupDmChannelIdsForUser: vi.fn<() => Promise<string[]>>(async () => []),
  getFriendUserIds: vi.fn<() => Promise<string[]>>(),
  getVisibleBotCoMemberUserIds: vi.fn<() => Promise<string[]>>(),
  listBotChannelFollowTargets: vi.fn<() => Promise<Array<{ channelId: string; serverId: string | null }>>>(),
  getBotOwnedBy: vi.fn(),
  listBotsForMachine: vi.fn<() => Promise<Array<{ id: string }>>>(async () => []),
  listBotsBoundToMachine: vi.fn<() => Promise<Array<{ id: string }>>>(async () => []),
  getBotPresenceStates: vi.fn(),
  clearBotActivityPresetOnDeactivate: vi.fn<
    () => Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>>
  >(async () => []),
  clearBotActivityPresetsOnDisconnect: vi.fn<
    () => Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>>
  >(async () => []),
  getMachineByIdForUser: vi.fn(),
  syncOwnerScheduleAlarm: vi.fn(async () => undefined),
  getUserInternal: vi.fn(),
  getUserPublic: vi.fn(),
  getProfile: vi.fn(),
  isBotHidden: vi.fn(),
}))

vi.mock("./broadcast", () => ({
  broadcastToUsers: mocks.broadcastToUsers,
}))

vi.mock("./bot-push", () => ({
  pushBotEventToMachine: mocks.pushBotEventToMachine,
  fanOutRemoteLocalClonesTeardown: mocks.fanOutRemoteLocalClonesTeardown,
}))

vi.mock("./machine-disconnect", () => ({
  forceCloseCommunityMachinesByDoNames: mocks.forceCloseCommunityMachinesByDoNames,
}))

vi.mock("./actor-egress", () => ({
  createActorEgress: () => ({ isBotHidden: mocks.isBotHidden }),
}))

vi.mock("./daemon-im-audit", () => ({
  syncOwnerScheduleAlarm: mocks.syncOwnerScheduleAlarm,
}))

vi.mock("./presence", () => ({
  offlineMachineOwnedBotRuntime: mocks.offlineMachineOwnedBotRuntime,
  syncServerRoomPresence: mocks.syncServerRoomPresence,
}))

vi.mock("./fanout", () => ({
  broadcastDeliveriesSafe: mocks.broadcastDeliveriesSafe,
  broadcastSplitBotProfileUpdate: mocks.broadcastSplitBotProfileUpdate,
  broadcastToUserSafe: mocks.broadcastToUserSafe,
  buildBotFollowUpdateEvent: mocks.buildBotFollowUpdateEvent,
  fanOutStatusUpdate: mocks.fanOutStatusUpdate,
  fanOutToChannel: mocks.fanOutToChannel,
  fanOutToServerMembers: mocks.fanOutToServerMembers,
  fanOutToUsers: mocks.fanOutToUsers,
  getProfileAudience: mocks.getProfileAudience,
  trackLifetime: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  withD1Retry: async <T,>(fn: () => Promise<T>) => fn(),
  queries: {
    user: {
      getUserInternal: mocks.getUserInternal,
      getUserPublic: mocks.getUserPublic,
    },
    communityUserProfile: {
      getProfile: mocks.getProfile,
    },
    communityMember: {
      listMemberUserIds: mocks.listMemberUserIds,
      listServerIdsForUsers: mocks.listServerIdsForUsers,
      getVisibleBotCoMemberUserIds: mocks.getVisibleBotCoMemberUserIds,
    },
    communityBot: {
      getBotOwnedBy: mocks.getBotOwnedBy,
      listBotServerMemberships: mocks.listBotServerMemberships,
      listBotChannelFollowTargets: mocks.listBotChannelFollowTargets,
      listBotScheduleEventIds: mocks.listBotScheduleEventIds,
      listBotsForMachine: mocks.listBotsForMachine,
      listBotsBoundToMachine: mocks.listBotsBoundToMachine,
    },
    communityGroupDm: {
      listGroupDmChannelIdsForUser: mocks.listGroupDmChannelIdsForUser,
    },
    communityMachine: {
      getBotPresenceStates: mocks.getBotPresenceStates,
      clearBotActivityPresetOnDeactivate: mocks.clearBotActivityPresetOnDeactivate,
      clearBotActivityPresetsOnDisconnect: mocks.clearBotActivityPresetsOnDisconnect,
      getMachineByIdForUser: mocks.getMachineByIdForUser,
    },
    communityFriendship: {
      getFriendUserIds: mocks.getFriendUserIds,
      listDirectPresencePeersForUsers: mocks.listDirectPresencePeersForUsers,
      listActiveFriendshipsForBot: mocks.listActiveFriendshipsForBot,
      buildCancelledCardBroadcastsForFriendships: mocks.buildCancelledCardBroadcastsForFriendships,
    },
  },
}))

import {
  buildBotSoftDeleteFanoutTasks,
  snapshotBotSoftDeleteTargets,
  fanOutBotActivation,
  fanOutBotActivationFollowUpdates,
  fanOutBotDeactivation,
  fanOutBotPresenceUpdate,
  fanOutBotsPresenceUpdate,
  fanOutMachineDisconnect,
  fanOutMaskedBotProfileToViewerIfHidden,
  fanOutServerAddableMembersInvalidation,
  fanOutServerBotVisibilityToggle,
} from "./bot-fanout"

const sampleBot = {
  id: "bot_1",
  name: "Helper",
  discriminator: "0001",
  aboutMe: "",
  bannerColor: null,
  ownerUserId: "u_owner",
  status: { statusEmoji: null, statusText: null },
}

const deps = {
  db: {} as never,
  env: {} as never,
}

describe("fanOutServerBotVisibilityToggle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("emits server-scoped MEMBER_UPDATE invalidation to keepGlobalVisible co-members/friends and masked PROFILE_UPDATE to hiddenOnly when Hide My Bots turns ON", async () => {
    mocks.listMemberUserIds.mockResolvedValue(["u_owner", "bot_1", "u_friend", "u_comember", "u_stranger"])
    mocks.getFriendUserIds.mockResolvedValue(["u_friend"])
    mocks.getVisibleBotCoMemberUserIds.mockResolvedValue(["u_comember"])

    await fanOutServerBotVisibilityToggle(deps, "srv_a", [sampleBot], true)

    expect(mocks.broadcastSplitBotProfileUpdate).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastSplitBotProfileUpdate).toHaveBeenCalledWith(deps, sampleBot, {
      visible: [],
      hiddenOnly: ["u_stranger"],
    })
    expect(mocks.broadcastToUsers).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_friend", "u_comember"], {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv_a",
      memberId: "",
      userId: "bot_1",
      changes: {},
    })
  })

  it("skips empty hiddenOnly or serverScopedOnly fanout branches cleanly", async () => {
    mocks.listMemberUserIds.mockResolvedValue(["u_owner", "bot_1", "u_friend"])
    mocks.getFriendUserIds.mockResolvedValue(["u_friend"])
    mocks.getVisibleBotCoMemberUserIds.mockResolvedValue([])

    await fanOutServerBotVisibilityToggle(deps, "srv_a", [sampleBot], true)
    expect(mocks.broadcastSplitBotProfileUpdate).not.toHaveBeenCalled()
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_friend"], {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv_a",
      memberId: "",
      userId: "bot_1",
      changes: {},
    })

    vi.clearAllMocks()
    mocks.listMemberUserIds.mockResolvedValue(["u_owner", "bot_1", "u_stranger"])
    mocks.getFriendUserIds.mockResolvedValue([])
    mocks.getVisibleBotCoMemberUserIds.mockResolvedValue([])

    await fanOutServerBotVisibilityToggle(deps, "srv_a", [sampleBot], true)
    expect(mocks.broadcastSplitBotProfileUpdate).toHaveBeenCalledWith(deps, sampleBot, {
      visible: [],
      hiddenOnly: ["u_stranger"],
    })
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
  })

  it("fans out visible profile update when Hide My Bots turns OFF and returns early for empty bots/members", async () => {
    await fanOutServerBotVisibilityToggle(deps, "srv_a", [], true)
    expect(mocks.listMemberUserIds).not.toHaveBeenCalled()

    mocks.listMemberUserIds.mockResolvedValueOnce([])
    await fanOutServerBotVisibilityToggle(deps, "srv_a", [sampleBot], false)
    expect(mocks.broadcastSplitBotProfileUpdate).not.toHaveBeenCalled()

    mocks.listMemberUserIds.mockResolvedValueOnce(["u_owner", "u_member"])
    await fanOutServerBotVisibilityToggle(deps, "srv_a", [sampleBot], false)
    expect(mocks.broadcastSplitBotProfileUpdate).toHaveBeenCalledWith(
      deps,
      { ...sampleBot, serverId: "srv_a" },
      {
        visible: ["u_owner", "u_member"],
        hiddenOnly: [],
      },
    )
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
  })

  it("fanOutServerAddableMembersInvalidation skips empty recipients and isolates errors", async () => {
    mocks.listMemberUserIds.mockResolvedValueOnce(["u_owner"])
    await fanOutServerAddableMembersInvalidation(deps, "srv_a", "u_owner")
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()

    mocks.listMemberUserIds.mockResolvedValueOnce(["u_owner", "u_peer"])
    await fanOutServerAddableMembersInvalidation(deps, "srv_a", "u_owner")
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_peer"], {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv_a",
      memberId: "",
      changes: {},
    })

    vi.clearAllMocks()
    mocks.listMemberUserIds.mockRejectedValueOnce(new Error("d1_err"))
    await expect(
      fanOutServerAddableMembersInvalidation(deps, "srv_a", "u_owner"),
    ).resolves.toBeUndefined()
  })

  it("fanOutMaskedBotProfileToViewerIfHidden skips non-bots/owners and swallows lookup errors safely", async () => {
    mocks.getUserInternal.mockResolvedValueOnce(null)
    await fanOutMaskedBotProfileToViewerIfHidden(deps, "u_viewer", "bot_missing")
    expect(mocks.isBotHidden).not.toHaveBeenCalled()

    await fanOutMaskedBotProfileToViewerIfHidden(deps, "u_owner", {
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      isBot: true,
      ownerUserId: "u_owner",
    })
    expect(mocks.isBotHidden).not.toHaveBeenCalled()

    mocks.isBotHidden.mockRejectedValueOnce(new Error("boom"))
    await expect(
      fanOutMaskedBotProfileToViewerIfHidden(deps, "u_viewer", {
        id: "bot_1",
        name: "Helper",
        discriminator: "0001",
        isBot: true,
        ownerUserId: "u_owner",
      }),
    ).resolves.toBeUndefined()
  })

  it("buildBotSoftDeleteFanoutTasks skips OwnerScheduleDO sync when bot had 0 schedules", async () => {
    const emptyTasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot: {
        priorMemberships: [],
        priorFollows: [],
        priorGroupDmChannelIds: [],
        priorDirectPeers: [],
        priorScheduleEventIds: [],
      },
    })
    for (const task of emptyTasks) await task()
    expect(mocks.syncOwnerScheduleAlarm).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    const scheduledTasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot: {
        priorMemberships: ["srv_1", "srv_2"],
        priorFollows: [],
        priorGroupDmChannelIds: [],
        priorDirectPeers: [],
        priorScheduleEventIds: ["sch_1", "sch_2"],
      },
    })
    for (const task of scheduledTasks) await task()
    expect(mocks.syncOwnerScheduleAlarm).toHaveBeenCalledWith(deps.env, "u_owner", {
      eventId: "sch_1",
      eventIds: ["sch_1", "sch_2"],
      reason: "deleted",
    })
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(
      deps.env,
      ["srv_1", "srv_2"],
      ["bot_1"],
      false,
    )
  })

  it("fanOutBotActivationFollowUpdates catches transient D1 errors without throwing", async () => {
    mocks.listBotChannelFollowTargets.mockRejectedValueOnce(new Error("d1 timeout"))
    await expect(
      fanOutBotActivationFollowUpdates(deps, {
        bot: {
          id: "bot_1",
          name: "Helper",
          discriminator: "0001",
          image: null,
          avatarVersion: 1,
          ownerUserId: "u_owner",
        },
        active: false,
      }),
    ).resolves.toBeUndefined()
    expect(mocks.broadcastDeliveriesSafe).not.toHaveBeenCalled()
  })
})

describe("fanOutBotPresenceUpdate", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("fans out PRESENCE_UPDATE only to direct peers and syncs Server Room DOs", async () => {
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["bot_1", { allPeerIds: ["u_owner", "u_peer"] }]]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1", "srv_2"]]]))

    await fanOutBotPresenceUpdate(deps, "bot_1", true, "u_owner")

    expect(mocks.getProfileAudience).not.toHaveBeenCalled()
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_owner", "u_peer"], {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "bot_1",
      online: true,
    })
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(
      deps.env,
      ["srv_1", "srv_2"],
      ["bot_1"],
      true,
    )

    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))

    await fanOutBotPresenceUpdate(deps, "bot_1", false, null)

    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(
      deps.env,
      ["srv_1"],
      ["bot_1"],
      false,
    )

    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())

    await fanOutBotPresenceUpdate(deps, "bot_1", false, "u_owner")

    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_owner"], {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "bot_1",
      online: false,
    })
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()
  })

  it("batches multi-bot deliveries + grouped room syncs, respects shouldBroadcast, and catches errors", async () => {
    await fanOutBotsPresenceUpdate(deps, ["", ""], false, "u_owner")
    expect(mocks.listDirectPresencePeersForUsers).not.toHaveBeenCalled()

    // Duplicate + empty botIds deduplicate cleanly to the single-bot path.
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["bot_1", { allPeerIds: ["u_peer"] }]]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))
    await fanOutBotsPresenceUpdate(deps, ["bot_1", "", "bot_1"], true, "u_owner")
    expect(mocks.listDirectPresencePeersForUsers).toHaveBeenCalledWith(deps.db, ["bot_1"])
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_peer", "u_owner"], {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "bot_1",
      online: true,
    })
    vi.clearAllMocks()

    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([
        ["bot_1", { allPeerIds: ["u_peer"] }],
        ["bot_2", { allPeerIds: [] }],
      ]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(
      new Map([
        ["bot_1", ["srv_1", "srv_2"]],
        ["bot_2", ["srv_1"]],
      ]),
    )
    await fanOutBotsPresenceUpdate(deps, ["bot_1", "bot_2"], false, "u_owner")
    expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledWith(deps, [
      { userId: "u_peer", event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_1", online: false } },
      { userId: "u_owner", event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_1", online: false } },
      { userId: "u_owner", event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_2", online: false } },
    ])
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(deps.env, ["srv_1"], ["bot_1", "bot_2"], false)
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(deps.env, ["srv_2"], ["bot_1"], false)

    // Multi-bot with zero peers and zero servers skips both deliveries and room sync
    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())
    await fanOutBotsPresenceUpdate(deps, ["bot_1", "bot_2"], false, null)
    expect(mocks.broadcastDeliveriesSafe).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    // shouldBroadcast returning false aborts before sending any broadcast or room sync
    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))
    await fanOutBotsPresenceUpdate(deps, ["bot_1"], false, "u_owner", {
      shouldBroadcast: async () => false,
    })
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    // Lookup failure logs warning without throwing and signals false to callers
    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockRejectedValueOnce(new Error("d1 timeout"))
    await expect(fanOutBotsPresenceUpdate(deps, ["bot_1"], false, "u_owner")).resolves.toBe(false)
  })
})

describe("unified lifecycle fanout exits", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listBotChannelFollowTargets.mockResolvedValue([])
    mocks.listDirectPresencePeersForUsers.mockResolvedValue(new Map())
    mocks.listServerIdsForUsers.mockResolvedValue(new Map())
    mocks.clearBotActivityPresetOnDeactivate.mockResolvedValue([])
    mocks.clearBotActivityPresetsOnDisconnect.mockResolvedValue([])
  })

  it("buildBotSoftDeleteFanoutTasks prepends remote-clones teardown when requested", async () => {
    const tasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot: {
        priorMemberships: [],
        priorFollows: [],
        priorGroupDmChannelIds: [],
        priorDirectPeers: [],
        priorScheduleEventIds: [],
      },
      teardownRemoteLocalClones: { hostMachineId: "m_host" },
    })
    for (const task of tasks) await task()
    expect(mocks.fanOutRemoteLocalClonesTeardown).toHaveBeenCalledWith(
      deps.env,
      deps.db,
      "u_owner",
      "bot_1",
      "m_host",
      { includeHostMachine: false },
    )
  })

  it("fanOutBotDeactivation enforces isStillInactive, handles machineId=null presence, and fails open on errors", async () => {
    const botBase = {
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      image: null,
      avatarVersion: 1,
      ownerUserId: "u_owner",
      machineId: null as string | null,
      isActive: false,
    }

    // String botId: missing or still active skips all fanout
    mocks.getBotOwnedBy.mockResolvedValueOnce(null)
    await fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: "bot_missing", route: "test" })
    mocks.getBotOwnedBy.mockResolvedValueOnce({ ...botBase, isActive: true })
    await fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: "bot_1", route: "test" })
    expect(mocks.pushBotEventToMachine).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // machineId === null skips bot:removed push, STILL broadcasts offline presence & runtime & status clear
    mocks.getBotOwnedBy.mockResolvedValue({ ...botBase, machineId: null, isActive: false })
    mocks.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([
      { botUserId: "bot_1", statusEmoji: null, statusText: null },
    ])
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))
    await fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: "bot_1", route: "test" })
    expect(mocks.pushBotEventToMachine).not.toHaveBeenCalled()
    expect(mocks.fanOutStatusUpdate).toHaveBeenCalledWith(deps, "bot_1", null, null, "u_owner")
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(deps.env, ["srv_1"], ["bot_1"], false)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(deps, "u_owner", {
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [],
      removedBotIds: ["bot_1"],
    })

    // isStillInactive race guard: bot reactivated mid-flight aborts status/presence/runtime broadcasts
    vi.clearAllMocks()
    mocks.getBotOwnedBy
      .mockResolvedValueOnce({ ...botBase, machineId: "m_1", isActive: false })
      .mockResolvedValueOnce({ ...botBase, machineId: "m_1", isActive: true })
    mocks.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([
      { botUserId: "bot_1", statusEmoji: null, statusText: null },
    ])
    await fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: "bot_1", route: "test" })
    expect(mocks.pushBotEventToMachine).toHaveBeenCalledWith(deps.env, "m_1", {
      type: "bot:removed",
      botId: "bot_1",
    })
    expect(mocks.fanOutStatusUpdate).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    // Preset clear failure fails open; unexpected outer lookup error is swallowed
    vi.clearAllMocks()
    mocks.getBotOwnedBy.mockResolvedValue({ ...botBase, machineId: null, isActive: false })
    mocks.clearBotActivityPresetOnDeactivate.mockRejectedValueOnce(new Error("d1_busy"))
    await fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: botBase, route: "test" })
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(deps, "u_owner", {
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [],
      removedBotIds: ["bot_1"],
    })

    vi.clearAllMocks()
    mocks.getBotOwnedBy.mockRejectedValueOnce(new Error("fatal_d1"))
    await expect(
      fanOutBotDeactivation(deps, { ownerId: "u_owner", bot: "bot_1", route: "test" }),
    ).resolves.toBeUndefined()
  })

  it("fanOutBotActivation resolves owner/online state, emits follow updates, and isolates transient errors", async () => {
    await fanOutBotActivation(deps, { ownerId: "u_owner", bots: [] })
    expect(mocks.getUserPublic).not.toHaveBeenCalled()

    mocks.getUserPublic.mockResolvedValueOnce({ name: "Alice", discriminator: "0001" })
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
    mocks.listBotChannelFollowTargets.mockResolvedValueOnce([{ channelId: "ch_1", serverId: "srv_1" }])
    const onlineResult = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      bots: [
        { id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1", description: "bio" },
        { id: "bot_2", name: "B", discriminator: "0002", machineId: null },
      ],
      emitFollowUpdates: true,
    })
    expect(onlineResult).toEqual(new Set(["bot_1"]))
    expect(mocks.pushBotEventToMachine).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(deps, "u_owner", {
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
    })
    expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledTimes(1)

    // Error resilience: owner lookup, push, and presence lookup failures never reject
    vi.clearAllMocks()
    mocks.getUserPublic.mockRejectedValueOnce(new Error("owner_err"))
    mocks.getBotPresenceStates.mockRejectedValueOnce(new Error("presence_err"))
    await expect(
      fanOutBotActivation(deps, {
        ownerId: "u_owner",
        bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
      }),
    ).resolves.toBeNull()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mocks.pushBotEventToMachine.mockRejectedValueOnce(new Error("push_err"))
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
    await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledTimes(1)
  })

  it("fanOutBotActivation aborts online presence broadcast if bot goes offline during lookup", async () => {
    // 1. Machine disconnects / bot deactivates before initial post-push D1 read -> no runtime or presence broadcast
    mocks.getBotPresenceStates.mockResolvedValueOnce({ onlineBotUserIds: new Set() })
    const res1 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res1).toEqual(new Set())
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    // 2. Bot goes offline AFTER initial read while peer/server queries run -> aborts presence + runtime, returns empty
    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set() })
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["bot_1", { allPeerIds: ["u_peer"] }]]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))
    const res2 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res2).toEqual(new Set())
    expect(mocks.getBotPresenceStates).toHaveBeenCalledTimes(2)
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).not.toHaveBeenCalled()

    // 3. Multi-bot activation: sibling bot_2 goes offline mid-flight -> bot_1 STILL broadcasts & returns online
    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1", "bot_2"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([
        ["bot_1", { allPeerIds: ["u_peer_1"] }],
        ["bot_2", { allPeerIds: ["u_peer_2"] }],
      ]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(
      new Map([
        ["bot_1", ["srv_1"]],
        ["bot_2", ["srv_2"]],
      ]),
    )
    const res3 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [
        { id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" },
        { id: "bot_2", name: "B", discriminator: "0002", machineId: "m_2" },
      ],
    })
    expect(res3).toEqual(new Set(["bot_1"]))
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_peer_1", "u_owner"], {
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "bot_1",
      online: true,
    })
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(deps.env, ["srv_1"], ["bot_1"], true)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(deps, "u_owner", {
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
    })

    // 4. Transient D1 error during re-check fails closed: aborts presence + runtime and returns null
    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockRejectedValueOnce(new Error("recheck_err"))
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())
    const res4 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res4).toBeNull()
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // 5. Presence peer lookup throws (skipping filterStillOnline) -> fail-closed null, NO stale BOT_RUNTIME_UPDATE
    vi.clearAllMocks()
    mocks.getBotPresenceStates.mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
    mocks.listDirectPresencePeersForUsers.mockRejectedValueOnce(new Error("peer_d1_boom"))
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())
    const res5 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res5).toBeNull()
    expect(mocks.getBotPresenceStates).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // 6. Post-fanout TOCTOU: bot goes offline DURING presence RPCs -> NO stale BOT_RUNTIME_UPDATE, returns empty
    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set() })
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["bot_1", { allPeerIds: ["u_peer"] }]]),
    )
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map([["bot_1", ["srv_1"]]]))
    const res6 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res6).toEqual(new Set())
    expect(mocks.getBotPresenceStates).toHaveBeenCalledTimes(3)
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // 7. Post-fanout multi-bot partial TOCTOU + final lookup failure
    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1", "bot_2"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1", "bot_2"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())
    const res7 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [
        { id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" },
        { id: "bot_2", name: "B", discriminator: "0002", machineId: "m_2" },
      ],
    })
    expect(res7).toEqual(new Set(["bot_1"]))
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(deps, "u_owner", {
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
    })

    vi.clearAllMocks()
    mocks.getBotPresenceStates
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      .mockRejectedValueOnce(new Error("final_recheck_err"))
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    mocks.listServerIdsForUsers.mockResolvedValueOnce(new Map())
    const res8 = await fanOutBotActivation(deps, {
      ownerId: "u_owner",
      owner: { name: "Alice", discriminator: "0001" },
      bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
    })
    expect(res8).toBeNull()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
  })

  it(
    "fanOutBotActivation freshlyCreated fast path batches owner presence+runtime in 1 RPC with TOCTOU parity",
    async () => {
      // 1. Online (partial multi-bot): pushes bot:added, skips peer/server D1 reads, batches owner deliveries
      vi.clearAllMocks()
      mocks.getBotPresenceStates.mockResolvedValueOnce({ onlineBotUserIds: new Set(["bot_1"]) })
      const online = await fanOutBotActivation(deps, {
        ownerId: "u_owner",
        owner: { name: "Alice", discriminator: "0001" },
        bots: [
          { id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" },
          { id: "bot_2", name: "B", discriminator: "0002", machineId: "m_2" },
        ],
        freshlyCreated: true,
      })
      expect(online).toEqual(new Set(["bot_1"]))
      expect(mocks.pushBotEventToMachine).toHaveBeenCalledTimes(2)
      expect(mocks.listDirectPresencePeersForUsers).not.toHaveBeenCalled()
      expect(mocks.listServerIdsForUsers).not.toHaveBeenCalled()
      expect(mocks.getBotPresenceStates).toHaveBeenCalledTimes(1)
      expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
      expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
      expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledTimes(1)
      expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledWith(deps, [
        { userId: "u_owner", event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_1", online: true } },
        {
          userId: "u_owner",
          event: {
            type: WS_EVENTS.BOT_RUNTIME_UPDATE,
            bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
          },
        },
      ])

      // 2. Offline: returns empty set and emits zero broadcasts
      vi.clearAllMocks()
      mocks.getBotPresenceStates.mockResolvedValueOnce({ onlineBotUserIds: new Set() })
      const offline = await fanOutBotActivation(deps, {
        ownerId: "u_owner",
        owner: { name: "Alice", discriminator: "0001" },
        bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
        freshlyCreated: true,
      })
      expect(offline).toEqual(new Set())
      expect(mocks.getBotPresenceStates).toHaveBeenCalledTimes(1)
      expect(mocks.broadcastDeliveriesSafe).not.toHaveBeenCalled()

      // 3. D1 lookup error: fails closed with null and emits zero broadcasts
      vi.clearAllMocks()
      mocks.getBotPresenceStates.mockRejectedValueOnce(new Error("presence_d1_err"))
      const failed = await fanOutBotActivation(deps, {
        ownerId: "u_owner",
        owner: { name: "Alice", discriminator: "0001" },
        bots: [{ id: "bot_1", name: "A", discriminator: "0001", machineId: "m_1" }],
        freshlyCreated: true,
      })
      expect(failed).toBeNull()
      expect(mocks.broadcastDeliveriesSafe).not.toHaveBeenCalled()
    },
  )

  it("buildBotSoftDeleteFanoutTasks emits follow unfollows by default and respects skipOwnerDeliveries", async () => {
    const snapshot = {
      priorMemberships: ["srv_1"],
      priorFollows: [{ channelId: "ch_1", serverId: "srv_1" }],
      priorGroupDmChannelIds: [],
      priorDirectPeers: ["u_peer"],
      priorScheduleEventIds: [],
    }
    const defaultTasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot,
    })
    for (const task of defaultTasks) await task()
    expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledWith(
      deps,
      expect.arrayContaining([
        expect.objectContaining({
          userId: "u_owner",
          event: expect.objectContaining({
            type: WS_EVENTS.BOT_FOLLOW_UPDATE,
            channelId: "ch_1",
            state: "unfollowed",
          }),
        }),
      ]),
    )

    vi.clearAllMocks()
    const skippedTasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot,
      skipOwnerDeliveries: true,
    })
    for (const task of skippedTasks) await task()
    expect(mocks.broadcastDeliveriesSafe).not.toHaveBeenCalled()
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(deps.env, ["srv_1"], ["bot_1"], false)
  })

  it("fanOutMachineDisconnect enforces offline/null-lastSeen guards, deduplicates, and isolates errors", async () => {
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "m_1", status: "offline", lastSeenAt: null })
    mocks.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
      { botUserId: "bot_1", statusEmoji: null, statusText: null },
    ])
    mocks.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }])
    await fanOutMachineDisconnect(deps, {
      machines: [
        { machineId: "m_1", userId: "u_owner", doName: "do_a", doNames: ["do_b", "do_a"] },
        { machineId: "m_1", userId: "u_owner", doName: "do_b" },
      ],
      route: "daemon-activate",
      requireNullLastSeen: true,
      activeBotsOnly: true,
    })
    expect(mocks.forceCloseCommunityMachinesByDoNames).toHaveBeenCalledWith(deps.env, ["do_a", "do_b"])
    expect(mocks.listBotsForMachine).toHaveBeenCalledTimes(1)
    expect(mocks.offlineMachineOwnedBotRuntime).toHaveBeenCalledWith(deps.env, "u_owner", "m_1")
    expect(mocks.fanOutStatusUpdate).toHaveBeenCalledWith(deps, "bot_1", null, null, "u_owner")

    // requireNullLastSeen rejects non-null lastSeenAt; mid-flight reconnect aborts fanout
    vi.clearAllMocks()
    mocks.getMachineByIdForUser.mockResolvedValueOnce({
      id: "m_1",
      status: "offline",
      lastSeenAt: "2026-12-28T00:00:00.000Z",
    })
    await fanOutMachineDisconnect(deps, {
      machines: [{ machineId: "m_1", userId: "u_owner" }],
      route: "daemon-activate",
      requireNullLastSeen: true,
    })
    expect(mocks.offlineMachineOwnedBotRuntime).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mocks.getMachineByIdForUser
      .mockResolvedValueOnce({ id: "m_2", status: "offline", lastSeenAt: "2026-12-28T00:00:00.000Z" })
      .mockResolvedValueOnce({ id: "m_2", status: "online", lastSeenAt: "2026-12-28T00:01:00.000Z" })
    mocks.clearBotActivityPresetsOnDisconnect.mockRejectedValueOnce(new Error("d1_busy"))
    mocks.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "bot_2" }])
    await fanOutMachineDisconnect(deps, {
      machines: [{ machineId: "m_2", userId: "u_owner" }],
      route: "billing-reconcile",
    })
    expect(mocks.listBotsBoundToMachine).toHaveBeenCalledWith(deps.db, "m_2", "u_owner")
    expect(mocks.offlineMachineOwnedBotRuntime).not.toHaveBeenCalled()

    // Unexpected outer error per machine is swallowed cleanly
    vi.clearAllMocks()
    mocks.getMachineByIdForUser.mockRejectedValueOnce(new Error("d1_down"))
    await expect(
      fanOutMachineDisconnect(deps, {
        machines: [{ machineId: "m_err", userId: "u_owner" }],
        route: "billing-reconcile",
      }),
    ).resolves.toBeUndefined()
  })

  it(
    "snapshotBotSoftDeleteTargets + buildBotSoftDeleteFanoutTasks fan out status, friend remove, and cards",
    async () => {
    mocks.listBotServerMemberships.mockResolvedValueOnce(["srv_1"])
    mocks.listBotChannelFollowTargets.mockResolvedValueOnce([])
    mocks.listGroupDmChannelIdsForUser.mockResolvedValueOnce([])
    mocks.listBotScheduleEventIds.mockResolvedValueOnce([])
    mocks.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([
        [
          "bot_1",
          {
            friendIds: ["u_friend", "bot_peer"],
            allPeerIds: ["u_friend", "bot_peer", "u_dm_stranger"],
          },
        ],
      ]),
    )
    mocks.listActiveFriendshipsForBot.mockResolvedValueOnce([
      {
        id: "fr_acc_1",
        requesterId: "bot_1",
        addresseeId: "u_friend",
        status: "accepted",
        needsOwnerApproval: null,
        peerUserId: "u_friend",
        peerIsBot: false,
        peerOwnerUserId: null,
      },
      {
        id: "fr_pend_1",
        requesterId: "bot_1",
        addresseeId: "bot_peer",
        status: "pending",
        needsOwnerApproval: "u_peer_owner",
        peerUserId: "bot_peer",
        peerIsBot: true,
        peerOwnerUserId: "u_peer_owner",
      },
    ])
    mocks.buildCancelledCardBroadcastsForFriendships.mockResolvedValueOnce([
      {
        userId: "u_owner",
        event: {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: "dm_owner",
          messageId: "msg_card_owner",
          approval: { friendshipId: "fr_pend_1", status: "cancelled", waitingOn: null },
        },
      },
      {
        userId: "u_peer_owner",
        event: {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: "dm_peer_owner",
          messageId: "msg_card_peer",
          approval: { friendshipId: "fr_pend_1", status: "cancelled", waitingOn: null },
        },
      },
    ])

    const snap = await snapshotBotSoftDeleteTargets(deps.db, "bot_1", "u_owner")
    expect(snap.priorFriendPeers).toEqual(["u_friend", "bot_peer"])
    expect(snap.priorFriendships).toHaveLength(2)
    expect(snap.pendingCardCancelBroadcasts).toHaveLength(2)

    const tasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot: snap,
    })
    for (const task of tasks) await task()

    expect(mocks.fanOutToUsers).toHaveBeenCalledWith(
      deps,
      expect.arrayContaining(["u_friend", "bot_peer", "u_owner"]),
      {
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_1",
        statusEmoji: null,
        statusText: null,
        isBot: true,
      },
    )
    const deliveredBatches = (
      mocks.broadcastDeliveriesSafe.mock.calls as unknown as Array<
        [unknown, Array<{ userId: string; event: Record<string, unknown> }>]
      >
    ).flatMap((c) => c[1])
    expect(deliveredBatches).toContainEqual({
      userId: "u_friend",
      event: { type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_acc_1" },
    })
    expect(deliveredBatches).toContainEqual({
      userId: "bot_peer",
      event: { type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_pend_1" },
    })
    expect(deliveredBatches).toContainEqual({
      userId: "u_peer_owner",
      event: { type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_pend_1" },
    })
    expect(deliveredBatches).toContainEqual({
      userId: "u_owner",
      event: { type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_pend_1" },
    })
    expect(deliveredBatches).toContainEqual(
      expect.objectContaining({
        userId: "u_peer_owner",
        event: expect.objectContaining({
          type: WS_EVENTS.MESSAGE_UPDATED,
          messageId: "msg_card_peer",
        }),
      }),
    )

    // With skipOwnerDeliveries: true, owner deliveries are omitted while peers receive updates.
    vi.clearAllMocks()
    const skipTasks = buildBotSoftDeleteFanoutTasks(deps, {
      botId: "bot_1",
      ownerId: "u_owner",
      snapshot: snap,
      skipOwnerDeliveries: true,
    })
    for (const task of skipTasks) await task()
    expect(mocks.fanOutToUsers).toHaveBeenCalledWith(deps, ["u_friend", "bot_peer"], {
      type: WS_EVENTS.STATUS_UPDATE,
      userId: "bot_1",
      statusEmoji: null,
      statusText: null,
      isBot: true,
    })
    const skippedBatches = (
      mocks.broadcastDeliveriesSafe.mock.calls as unknown as Array<
        [unknown, Array<{ userId: string }>]
      >
    ).flatMap((c) => c[1])
    expect(skippedBatches.some((d) => d.userId === "u_owner")).toBe(false)
  })
})

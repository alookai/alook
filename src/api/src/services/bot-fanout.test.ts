import { WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  broadcastToUsers: vi.fn(async () => undefined),
  broadcastSplitBotProfileUpdate: vi.fn(async () => undefined),
  broadcastDeliveriesSafe: vi.fn(async () => undefined),
  buildBotFollowUpdateEvent: vi.fn((args: unknown) => args),
  fanOutToChannel: vi.fn(async () => undefined),
  fanOutToServerMembers: vi.fn(async () => undefined),
  fanOutToUsers: vi.fn(async () => undefined),
  getProfileAudience: vi.fn<() => Promise<string[]>>(async () => []),
  syncServerRoomPresence: vi.fn(async () => undefined),
  listMemberUserIds: vi.fn<() => Promise<string[]>>(),
  listServerIdsForUsers: vi.fn<() => Promise<Map<string, string[]>>>(async () => new Map()),
  listDirectPresencePeersForUsers: vi.fn<
    () => Promise<Map<string, { allPeerIds: string[] }>>
  >(async () => new Map()),
  getFriendUserIds: vi.fn<() => Promise<string[]>>(),
  getVisibleBotCoMemberUserIds: vi.fn<() => Promise<string[]>>(),
  listBotChannelFollowTargets: vi.fn<() => Promise<Array<{ channelId: string; serverId: string | null }>>>(),
  syncOwnerScheduleAlarm: vi.fn(async () => undefined),
  getUserInternal: vi.fn(),
  getProfile: vi.fn(),
  isBotHidden: vi.fn(),
}))

vi.mock("./broadcast", () => ({
  broadcastToUsers: mocks.broadcastToUsers,
}))

vi.mock("./actor-egress", () => ({
  createActorEgress: () => ({ isBotHidden: mocks.isBotHidden }),
}))

vi.mock("./daemon-im-audit", () => ({
  syncOwnerScheduleAlarm: mocks.syncOwnerScheduleAlarm,
}))

vi.mock("./presence", () => ({
  syncServerRoomPresence: mocks.syncServerRoomPresence,
}))

vi.mock("./fanout", () => ({
  broadcastDeliveriesSafe: mocks.broadcastDeliveriesSafe,
  broadcastSplitBotProfileUpdate: mocks.broadcastSplitBotProfileUpdate,
  buildBotFollowUpdateEvent: mocks.buildBotFollowUpdateEvent,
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
      listBotChannelFollowTargets: mocks.listBotChannelFollowTargets,
    },
    communityFriendship: {
      getFriendUserIds: mocks.getFriendUserIds,
      listDirectPresencePeersForUsers: mocks.listDirectPresencePeersForUsers,
    },
  },
}))

import {
  buildBotSoftDeleteFanoutTasks,
  fanOutBotActivationFollowUpdates,
  fanOutBotPresenceUpdate,
  fanOutBotsPresenceUpdate,
  fanOutMaskedBotProfileToViewerIfHidden,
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
    expect(mocks.broadcastSplitBotProfileUpdate).toHaveBeenCalledWith(deps, sampleBot, {
      visible: ["u_owner", "u_member"],
      hiddenOnly: [],
    })
    expect(mocks.broadcastToUsers).not.toHaveBeenCalled()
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

    // Lookup failure logs warning without throwing
    vi.clearAllMocks()
    mocks.listDirectPresencePeersForUsers.mockRejectedValueOnce(new Error("d1 timeout"))
    await expect(fanOutBotsPresenceUpdate(deps, ["bot_1"], false, "u_owner")).resolves.toBeUndefined()
  })
})

import { WS_EVENTS } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockSharedDbQueries } from "../routes/route-test-helpers"

const q = vi.hoisted(() => ({
  user: {
    getUsersByIdsInternal: vi.fn(),
  },
  communityMember: {
    listMemberUserIds: vi.fn(),
    getCoMemberUserIds: vi.fn(),
    getBotCoMemberAudienceSplit: vi.fn(),
    getVisibleBotCoMemberUserIds: vi.fn(),
  },
  communityInvite: {
    listServerManagerUserIds: vi.fn(),
  },
  communityDm: {
    listReadableDmMemberUserIds: vi.fn(),
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityFriendship: {
    getFriendUserIds: vi.fn(),
  },
  communityMembersResolver: {
    resolveChannelContentRecipientUserIds: vi.fn(),
  },
}))

const mocks = vi.hoisted(() => ({
  broadcastToUser: vi.fn(async () => undefined),
  broadcastToUsers: vi.fn(async () => undefined),
  broadcastCommunityDeliveries: vi.fn(async () => undefined),
  syncServerRoomPresence: vi.fn(async () => undefined),
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))
vi.mock("./broadcast", () => ({
  BULK_BROADCAST_MAX_ACTIVE: 3,
  broadcastToUser: mocks.broadcastToUser,
  broadcastToUsers: mocks.broadcastToUsers,
  broadcastCommunityDeliveries: mocks.broadcastCommunityDeliveries,
}))
vi.mock("./presence", () => ({
  syncServerRoomPresence: mocks.syncServerRoomPresence,
}))

import {
  broadcastDeliveriesSafe,
  broadcastReadStateRevisions,
  broadcastSplitBotProfileUpdate,
  broadcastToUserSafe,
  fanOutDroppedBotState,
  fanOutIdentityUpdate,
  fanOutStatusUpdate,
  fanoutServerMemberRemoval,
  fanOutToChannel,
  fanOutToDM,
  fanOutToServerAdminsAndCreator,
  fanOutToServerMembers,
  fanOutToUsers,
  splitBotProfileAudience,
} from "./fanout"

function makeDeps() {
  const waitUntil = vi.fn()
  return {
    deps: {
      db: {} as Database,
      env: {} as never,
      executionCtx: { waitUntil },
    },
    waitUntil,
  }
}

describe("fanout service behavioral baseline", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.communityMember.listMemberUserIds.mockResolvedValue(["u_1", "u_2"])
    q.communityInvite.listServerManagerUserIds.mockResolvedValue(["u_admin"])
    q.communityDm.listReadableDmMemberUserIds.mockResolvedValue(["u_a", "u_b"])
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue(["u_ch"])
    q.communityMember.getCoMemberUserIds.mockResolvedValue(["u_co"])
    q.communityFriendship.getFriendUserIds.mockResolvedValue(["u_fr"])
    q.communityDm.listDmPeerUserIds.mockResolvedValue(["u_dm"])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue(["u_gdm"])
    q.communityMember.getBotCoMemberAudienceSplit.mockResolvedValue({
      visibleCoMembers: ["u_vis"],
      hiddenOnlyCoMembers: ["u_hid"],
    })
  })

  it("tracks waitUntil and delivers to resolved channel, server, admin, DM, and direct recipients", async () => {
    const { deps, waitUntil } = makeDeps()
    const typingEvent = { type: WS_EVENTS.TYPING_START, channelId: "ch_1", userId: "u_1" } as const
    const serverEvent = { type: WS_EVENTS.SERVER_RAIL_CHANGED } as const

    const p1 = fanOutToChannel(deps, "ch_1", typingEvent, { recipients: ["u_explicit"] })
    const p2 = fanOutToChannel(deps, "ch_1", typingEvent)
    const p3 = fanOutToServerMembers(deps, "srv_1", serverEvent)
    const p4 = fanOutToServerAdminsAndCreator(deps, "srv_1", "u_creator", serverEvent)
    const p5 = fanOutToDM(deps, "dm_1", typingEvent)
    const p6 = fanOutToUsers(deps, ["u_direct"], serverEvent)
    await Promise.all([p1, p2, p3, p4, p5, p6])

    expect(waitUntil).toHaveBeenCalledTimes(6)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_explicit"], typingEvent)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_ch"], typingEvent)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_1", "u_2"], serverEvent)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_admin", "u_creator"], serverEvent)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_a", "u_b"], typingEvent)
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(deps, ["u_direct"], serverEvent)
  })

  it("fails open and catches errors across recipient lookups and broadcast transport calls", async () => {
    const { deps } = makeDeps()
    const event = { type: WS_EVENTS.SERVER_RAIL_CHANGED } as const

    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockRejectedValueOnce(new Error("ch_err"))
    q.communityMember.listMemberUserIds.mockRejectedValueOnce(new Error("srv_err"))
    q.communityInvite.listServerManagerUserIds.mockRejectedValueOnce(new Error("mgr_err"))
    q.communityDm.listReadableDmMemberUserIds.mockRejectedValueOnce(new Error("dm_err"))
    mocks.broadcastToUser.mockRejectedValueOnce(new Error("user_err"))
    mocks.broadcastCommunityDeliveries.mockRejectedValueOnce(new Error("batch_err"))
    mocks.broadcastToUsers.mockRejectedValueOnce(new Error("users_err"))

    await expect(
      Promise.all([
        fanOutToChannel(deps, "ch_1", event),
        fanOutToServerMembers(deps, "srv_1", event),
        fanOutToServerAdminsAndCreator(deps, "srv_1", "u_c", event),
        fanOutToDM(deps, "dm_1", event),
        broadcastToUserSafe(deps, "u_1", event),
        broadcastDeliveriesSafe(deps, [
          { userId: "u_1", event },
          { userId: "u_2", event },
        ]),
        fanOutToUsers(deps, ["u_1"], event),
      ]),
    ).resolves.toBeDefined()
  })

  it("handles broadcastDeliveriesSafe edge counts, broadcastReadStateRevisions, and identity updates", async () => {
    const { deps } = makeDeps()
    const event = { type: WS_EVENTS.SERVER_RAIL_CHANGED } as const

    await broadcastDeliveriesSafe(deps, [])
    await broadcastReadStateRevisions(deps, [])
    expect(mocks.broadcastToUser).not.toHaveBeenCalled()
    expect(mocks.broadcastCommunityDeliveries).not.toHaveBeenCalled()

    await broadcastDeliveriesSafe(deps, [{ userId: "u_only", event }])
    expect(mocks.broadcastToUser).toHaveBeenCalledWith(deps, "u_only", event)

    await broadcastReadStateRevisions(deps, [
      { userId: "u_1", revision: 3 },
      { userId: "u_2", revision: 4 },
    ])
    expect(mocks.broadcastCommunityDeliveries).toHaveBeenCalledWith(deps, [
      { userId: "u_1", event: { type: WS_EVENTS.READ_STATE_ADVANCED, revision: 3, inboxChanged: true } },
      { userId: "u_2", event: { type: WS_EVENTS.READ_STATE_ADVANCED, revision: 4, inboxChanged: true } },
    ])

    await fanOutIdentityUpdate(deps, "u_1", "https://img/a.png", 2, "u_owner")
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(
      deps,
      ["u_1", "u_co", "u_fr", "u_dm", "u_gdm", "u_owner"],
      { type: WS_EVENTS.IDENTITY_UPDATE, userId: "u_1", avatar: "https://img/a.png", avatarVersion: 2 },
    )

    q.communityMember.getCoMemberUserIds.mockRejectedValueOnce("non_error")
    await expect(fanOutIdentityUpdate(deps, "u_1", null, 3)).resolves.toBeUndefined()
  })

  it("splits bot profile + status broadcasts and skips empty recipient buckets cleanly", async () => {
    const { deps } = makeDeps()
    const profile = {
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      aboutMe: "bio",
      bannerColor: null,
      ownerUserId: "u_owner",
      status: { statusEmoji: "⚡", statusText: "busy" },
    }

    await broadcastSplitBotProfileUpdate(deps, profile, { visible: ["u_owner"], hiddenOnly: [] })
    expect(mocks.broadcastToUsers).toHaveBeenCalledTimes(2)

    vi.clearAllMocks()
    await broadcastSplitBotProfileUpdate(deps, profile)
    expect(mocks.broadcastToUsers).toHaveBeenCalledTimes(4)
  })

  it("fans out dropped bot follows/marks via owner resolution and coordinates server member removal", async () => {
    const { deps } = makeDeps()
    await fanOutDroppedBotState(deps, {}, "2026-12-29T00:00:00.000Z")
    expect(mocks.broadcastToUser).not.toHaveBeenCalled()

    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_2", isBot: true, ownerUserId: "u_owner_2" },
      { id: "human_1", isBot: false, ownerUserId: "u_owner_h" },
    ])
    await fanOutDroppedBotState(
      deps,
      {
        removedFollows: [
          { channelId: "ch_1", serverId: "srv_1", botId: "bot_1", ownerUserId: "u_owner_1" },
          { channelId: "ch_2", serverId: null, botId: "bot_2" },
        ],
        removedMarks: [
          { userId: "bot_1", channelId: "ch_1", messageId: "m_1" },
          { userId: "bot_1", channelId: "ch_1", messageId: "m_1" },
          { userId: "human_1", channelId: "ch_1", messageId: "m_2" },
        ],
      },
      "2026-12-29T00:00:00.000Z",
    )
    expect(mocks.broadcastCommunityDeliveries).toHaveBeenCalledWith(deps, [
      {
        userId: "u_owner_1",
        event: {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch_1",
          serverId: "srv_1",
          botId: "bot_1",
          state: "unfollowed",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      },
      {
        userId: "u_owner_2",
        event: {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch_2",
          serverId: null,
          botId: "bot_2",
          state: "unfollowed",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      },
      {
        userId: "u_owner_1",
        event: {
          type: WS_EVENTS.BOT_TASK_UPDATE,
          botId: "bot_1",
          channelId: "ch_1",
          messageId: "m_1",
          state: "done",
          updatedAt: "2026-12-29T00:00:00.000Z",
        },
      },
    ])

    q.user.getUsersByIdsInternal.mockRejectedValueOnce(new Error("lookup_err"))
    await expect(
      fanOutDroppedBotState(
        deps,
        { removedFollows: [{ channelId: "ch_1", serverId: "srv_1", botId: "bot_x" }] },
        "2026-12-29T00:00:00.000Z",
      ),
    ).resolves.toBeUndefined()

    vi.clearAllMocks()
    await fanoutServerMemberRemoval(deps, {
      serverId: "srv_1",
      removedUserIds: ["u_left", "bot_1"],
      railChangedUserId: "u_left",
      removedBotFollows: [{ channelId: "ch_1", serverId: "srv_1", botId: "bot_1", ownerUserId: "u_owner_1" }],
    })
    expect(mocks.broadcastToUser).toHaveBeenCalledWith(deps, "u_left", {
      type: WS_EVENTS.SERVER_RAIL_CHANGED,
    })
    expect(mocks.syncServerRoomPresence).toHaveBeenCalledWith(
      deps.env,
      ["srv_1"],
      ["u_left", "bot_1"],
      false,
    )
  })

  it("includes non-friend 1:1 DM peers in splitBotProfileAudience.hiddenOnly and broadcasts hiddenProfile to them", async () => {
    const { deps } = makeDeps()
    q.communityMember.getBotCoMemberAudienceSplit.mockResolvedValueOnce({
      visibleCoMembers: ["u_vis_member"],
      hiddenOnlyCoMembers: ["u_hidden_member"],
    })
    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce(["u_friend"])
    q.communityDm.listDmPeerUserIds.mockResolvedValueOnce(["u_nonfriend_dm", "u_friend", "u_owner"])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValueOnce(["u_gdm_peer"])

    const audience = await splitBotProfileAudience(deps.db, "bot_1", "u_owner")
    expect(audience.visible.sort()).toEqual(["bot_1", "u_friend", "u_owner", "u_vis_member"])
    expect(audience.hiddenOnly.sort()).toEqual(["u_gdm_peer", "u_hidden_member", "u_nonfriend_dm"])

    vi.clearAllMocks()
    await broadcastSplitBotProfileUpdate(
      deps,
      {
        id: "bot_1",
        name: "RenamedBot",
        discriminator: "0001",
        aboutMe: "Secret bio",
        bannerColor: "#224466",
        ownerUserId: "u_owner",
        status: { statusEmoji: "⚡", statusText: "Working on it" },
      },
      audience,
    )
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(
      deps,
      audience.hiddenOnly,
      expect.objectContaining({
        type: WS_EVENTS.PROFILE_UPDATE,
        userId: "bot_1",
        name: "RenamedBot",
        bannerColor: "#224466",
        kind: "human",
        ownerUserId: null,
      }),
    )
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(
      deps,
      audience.visible,
      expect.objectContaining({
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_1",
        isBot: true,
      }),
    )
    const broadcastCalls = mocks.broadcastToUsers.mock.calls as unknown as Array<
      [unknown, string[], Record<string, unknown>]
    >
    const hiddenStatusCall = broadcastCalls.find(
      (call) => call[1] === audience.hiddenOnly && call[2].type === WS_EVENTS.STATUS_UPDATE,
    )
    expect(hiddenStatusCall).toBeDefined()
    expect("isBot" in hiddenStatusCall![2]).toBe(false)
  })

  it("fanOutStatusUpdate sets isBot: true only when ownerUserId is provided", async () => {
    const { deps } = makeDeps()
    q.communityMember.getVisibleBotCoMemberUserIds.mockResolvedValueOnce(["u_vis"])
    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce(["u_friend"])
    await fanOutStatusUpdate(deps, "bot_1", "⚡", "Working on it", "u_owner")
    expect(mocks.broadcastToUsers).toHaveBeenCalledWith(
      deps,
      expect.arrayContaining(["bot_1", "u_owner", "u_vis", "u_friend"]),
      {
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_1",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      },
    )

    vi.clearAllMocks()
    q.communityMember.getCoMemberUserIds.mockResolvedValueOnce(["u_peer"])
    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce([])
    q.communityDm.listDmPeerUserIds.mockResolvedValueOnce([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValueOnce([])
    await fanOutStatusUpdate(deps, "human_1", "☕", "Break")
    const humanCalls = mocks.broadcastToUsers.mock.calls as unknown as Array<
      [unknown, string[], Record<string, unknown>]
    >
    const humanPayload = humanCalls[0]![2]
    expect(humanPayload).toEqual({
      type: WS_EVENTS.STATUS_UPDATE,
      userId: "human_1",
      statusEmoji: "☕",
      statusText: "Break",
    })
    expect("isBot" in humanPayload).toBe(false)
  })
})

import { WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  broadcastToUsers: vi.fn(async () => undefined),
  broadcastSplitBotProfileUpdate: vi.fn(async () => undefined),
  listMemberUserIds: vi.fn<() => Promise<string[]>>(),
  getFriendUserIds: vi.fn<() => Promise<string[]>>(),
  getVisibleBotCoMemberUserIds: vi.fn<() => Promise<string[]>>(),
}))

vi.mock("./broadcast", () => ({
  broadcastToUsers: mocks.broadcastToUsers,
}))

vi.mock("./fanout", () => ({
  broadcastSplitBotProfileUpdate: mocks.broadcastSplitBotProfileUpdate,
  getProfileAudience: vi.fn(async () => []),
  trackLifetime: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  withD1Retry: async <T,>(fn: () => Promise<T>) => fn(),
  queries: {
    communityMember: {
      listMemberUserIds: mocks.listMemberUserIds,
      getVisibleBotCoMemberUserIds: mocks.getVisibleBotCoMemberUserIds,
    },
    communityFriendship: {
      getFriendUserIds: mocks.getFriendUserIds,
    },
  },
}))

import { fanOutServerBotVisibilityToggle } from "./bot-fanout"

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
})

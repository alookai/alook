import { describe, expect, it } from "vitest"
import {
  HUMAN_STATUS_PRESETS,
  pickMaskedBotStatus,
  projectActorFields,
  projectCliMember,
  projectPendingFriendCard,
  projectServerActorBadge,
  projectSplitBotProfileEvents,
  scopeForChannel,
} from "../../src/index"

describe("actor-egress pure SSOT", () => {
  describe("scopeForChannel", () => {
    it("maps server channels (text, forum, thread) to server scope", () => {
      for (const type of ["text", "forum", "thread"] as const) {
        expect(scopeForChannel("u_viewer", { serverId: "srv_1", type })).toEqual({
          kind: "server",
          serverId: "srv_1",
          viewerId: "u_viewer",
        })
      }
    })

    it("maps 1:1 DM to dm scope", () => {
      expect(scopeForChannel("u_viewer", { serverId: null, type: "dm" })).toEqual({
        kind: "dm",
        viewerId: "u_viewer",
      })
    })

    it("maps group_dm and Group DM side-threads (serverId: null, type: 'thread') to group_dm scope", () => {
      expect(scopeForChannel("u_viewer", { serverId: null, type: "group_dm" })).toEqual({
        kind: "group_dm",
        viewerId: "u_viewer",
      })
      expect(scopeForChannel("u_viewer", { serverId: null, type: "thread" })).toEqual({
        kind: "group_dm",
        viewerId: "u_viewer",
      })
    })

    it("isolates work_thread strictly from group_dm", () => {
      const scope = scopeForChannel("u_owner", { serverId: null, type: "work_thread" })
      expect(scope).toEqual({
        kind: "work_thread",
        viewerId: "u_owner",
      })
      expect(scope.kind).not.toBe("group_dm")
    })

    it("fails closed to group_dm for any unknown or missing channel type when serverId is null", () => {
      for (const type of [undefined, null, "", "voice", "text", "forum", "unknown_future_type"]) {
        expect(scopeForChannel("u_viewer", { serverId: null, type })).toEqual({
          kind: "group_dm",
          viewerId: "u_viewer",
        })
      }
    })
  })

  it("projects fail-closed masked bots deterministically across actor fields, CLI members, friend cards, badges, and WS split events", () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    expect(HUMAN_STATUS_PRESETS).toContainEqual({
      emoji: preset.statusEmoji,
      text: preset.statusText,
    })

    const masked = projectActorFields({
      id: "bot_stealth",
      isBot: true,
      revealBot: false,
      image: "/api/community/bots/bot_stealth/avatar",
      avatarVersion: 3,
      aboutMe: "Secret bio",
      statusEmoji: "⚡",
      statusText: "Thinking",
      ownerUserId: "owner_1",
      includeOwnerForAll: true,
    })
    expect(masked).toMatchObject({
      kind: "human",
      isBot: false,
      isMaskedBot: true,
      avatar: "/api/community/users/bot_stealth/avatar?v=3",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    expect(masked.ownerUserId).toBeUndefined()

    const cliMasked = projectCliMember(
      {
        id: "bot_stealth",
        name: "Stealth",
        discriminator: "0042",
        role: "member",
        isBot: true,
        statusEmoji: "⚡",
        statusText: "Thinking",
      },
      true,
      false,
    )
    expect(cliMasked).toEqual({
      handle: "Stealth#0042",
      role: "member",
      online: true,
      status: { emoji: preset.statusEmoji, text: preset.statusText },
    })

    const cardMasked = projectPendingFriendCard(
      {
        peerUserId: "bot_stealth",
        name: "Stealth",
        discriminator: "0042",
        aboutMe: "Secret bio",
        statusEmoji: "⚡",
        statusText: "Thinking",
      },
      true,
      true,
    )
    expect(cardMasked).toEqual({
      userId: "bot_stealth",
      handle: "Stealth#0042",
      name: "Stealth",
      bio: null,
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
      presence: "online",
    })

    const hiddenNonOwnerBadge = projectServerActorBadge(
      {
        id: "bot_stealth",
        image: "/api/community/bots/bot_stealth/avatar",
        avatarVersion: 3,
        isBot: true,
        ownerUserId: "owner_1",
        ownerHideMyBots: true,
      },
      { revealToOwnerViewerId: "admin_1" },
    )
    expect(hiddenNonOwnerBadge).toEqual({
      avatar: "/api/community/users/bot_stealth/avatar?v=3",
      kind: "human",
      isBot: false,
    })

    const hiddenOwnerBadge = projectServerActorBadge(
      {
        id: "bot_stealth",
        image: "/api/community/bots/bot_stealth/avatar",
        avatarVersion: 3,
        isBot: true,
        ownerUserId: "owner_1",
        ownerHideMyBots: true,
      },
      { revealToOwnerViewerId: "owner_1" },
    )
    expect(hiddenOwnerBadge).toEqual({
      avatar: "/api/community/users/bot_stealth/avatar?v=3",
      kind: "bot",
      isBot: true,
    })

    const split = projectSplitBotProfileEvents({
      id: "bot_stealth",
      name: "Stealth",
      discriminator: "0042",
      aboutMe: "Secret bio",
      bannerColor: "#112233",
      ownerUserId: "owner_1",
      status: { statusEmoji: "⚡", statusText: "Thinking" },
    })
    expect(split.visibleProfile).toMatchObject({
      userId: "bot_stealth",
      aboutMe: "Secret bio",
      kind: "bot",
      ownerUserId: "owner_1",
    })
    expect(split.hiddenProfile).toMatchObject({
      userId: "bot_stealth",
      aboutMe: "",
      kind: "human",
      ownerUserId: null,
    })
    expect(split.hiddenStatus).toMatchObject({
      userId: "bot_stealth",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
  })
})

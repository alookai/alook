import { describe, expect, it } from "vitest"
import type { CommunityResourceProfile } from "@alook/shared"
import type { AlookStateBot, AlookStateServer, AlookStateServerMember, AlookStateSnapshot } from "./state"
import { applyStreamEvent, createEmptyStateSnapshot } from "./state-reducer"

const apply = (s: AlookStateSnapshot, ev: Record<string, unknown>) => applyStreamEvent(s, ev as never, new Set())

const mkProfile = (id: string, name: string, extra: Partial<CommunityResourceProfile> = {}) => ({
  id, name, discriminator: "1001", avatar: null, avatarVersion: 1,
  aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, ...extra,
})

const masked = (p: CommunityResourceProfile): CommunityResourceProfile => ({
  ...p, aboutMe: "", kind: "human", ownerUserId: null, ownerHandle: null,
  ownedByViewer: false, botRuntime: null, statusEmoji: null, statusText: null,
})

const mkCh = (id: string, serverId: string | null, type: "text" | "dm" | "group_dm" = "text") => ({
  id, type, serverId, categoryId: null, name: type === "dm" ? null : `ch-${id}`, topic: "",
  parentChannelId: null, parentMessageId: null, creatorId: "u1", position: 0, archived: false,
  createdAt: "2026-01-01T00:00:00.000Z", lastMessageAt: "2026-01-01T00:00:00.000Z", messageCount: 1,
})

const mkPage = (chId: string, profiles: Record<string, CommunityResourceProfile>, threadId?: string) => ({
  messages: [{
    id: `m_${chId}`, channelId: chId, seq: 1, authorId: "u2", authorName: "Friend", authorAvatarVersion: 1,
    createdAt: "2026-01-01T00:00:01.000Z", type: "chat" as const, content: "hi",
    replyToId: null, clientNonce: null, attachments: [],
    ...(threadId ? { thread: { id: threadId, name: "T", messageCount: 1, participants: [] } } : {}),
  }],
  profiles, hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1,
})

const mkMember = (
  p: CommunityResourceProfile, id: string, extra: Partial<AlookStateServerMember> = {},
): AlookStateServerMember => ({
  ...p, id, userId: p.id, role: "member", status: "online", sub: "",
  ownerUserId: undefined, statusEmoji: p.statusEmoji ?? null, statusText: p.statusText ?? null, ...extra,
})

const assertZeroBotLeak = (profile: CommunityResourceProfile | undefined) => {
  expect(profile).toMatchObject({
    kind: "human", aboutMe: "", ownerUserId: null, ownerHandle: null,
    ownedByViewer: false, botRuntime: null, statusEmoji: null, statusText: null,
  })
}

const profileEv = (
  userId: string, name: string, kind: "human" | "bot",
  aboutMe: string, ownerUserId: string | null, extra: Record<string, unknown> = {},
) => ({
  type: "community:profile.update", userId, name, discriminator: "1001",
  aboutMe, bannerColor: null, kind, ownerUserId, ...extra,
})

function baseSnapshot(): AlookStateSnapshot {
  const srv: AlookStateServer = {
    id: "s1", name: "HQ", discriminator: "0001", description: null, icon: null, official: false,
    ownerId: "u1", createdAt: "2026-01-01T00:00:00.000Z", invitePolicy: "everyone",
    privateChannelCreatePolicy: "everyone", defaultNotificationLevel: "all", theme: null,
  }
  const bot: AlookStateBot = {
    id: "b1", name: "Helper", discriminator: "9000", description: "bot", image: null,
    avatarVersion: 1, statusEmoji: null, statusText: null, presence: "online", ownerUserId: "u1",
  }
  return {
    ...createEmptyStateSnapshot(), me: mkProfile("u1", "Owner"),
    servers: { s1: srv }, channels: { c1: mkCh("c1", "s1") }, bots: { b1: bot },
  }
}

describe("#541 Item 3: SDK Hide My Bots cross-surface & DM side-thread invariant matrix", () => {
  it("resolves DM side-thread promotion via resolveChannelServerId for friend vs non-friend vs cold parent", () => {
    const friendBot = masked(mkProfile("b_friend", "FriendBot"))
    const strangerBot = masked(mkProfile("b_stranger", "StrangerBot"))
    const dmEntry = (id: string, userId: string, profile: CommunityResourceProfile) => ({
      id, userId, channel: mkCh(id, null, "dm"), profile, memberships: [],
      preview: "", activityAt: "2026-01-01T00:00:00.000Z", pinnedAt: null, unread: false,
    })
    const s0: AlookStateSnapshot = {
      ...baseSnapshot(),
      dms: [dmEntry("dm_friend", "b_friend", friendBot), dmEntry("dm_stranger", "b_stranger", strangerBot)],
      friends: {
        accepted: [{ id: "fr_b", userId: "b_friend", sub: "" }], pending: [], blocked: [],
        profiles: { b_friend: friendBot },
      },
      messagesByChannel: {
        dm_friend: mkPage("dm_friend", { b_friend: friendBot }, "dm_friend_th"),
        dm_friend_th: mkPage("dm_friend_th", { b_friend: friendBot }),
        dm_stranger: mkPage("dm_stranger", { b_stranger: strangerBot }, "dm_stranger_th"),
        dm_stranger_th: mkPage("dm_stranger_th", { b_stranger: strangerBot }),
        th_cold_unknown: mkPage("th_cold_unknown", { b_friend: friendBot }),
      },
    }

    const afterFriend = apply(
      s0, profileEv("b_friend", "FriendBotV2", "bot", "Friend bot bio", "u_bob", { bannerColor: "#112233" }),
    ).state
    expect(afterFriend.messagesByChannel.dm_friend_th?.profiles.b_friend).toMatchObject({
      name: "FriendBotV2", kind: "bot", aboutMe: "Friend bot bio", ownerUserId: "u_bob",
    })
    assertZeroBotLeak(afterFriend.messagesByChannel.th_cold_unknown?.profiles.b_friend)

    const afterStranger = apply(
      afterFriend, profileEv("b_stranger", "StrangerBotV2", "bot", "Leaked bio", "u_bob"),
    ).state
    assertZeroBotLeak(afterStranger.messagesByChannel.dm_stranger_th?.profiles.b_stranger)
    expect(afterStranger.messagesByChannel.dm_stranger_th?.profiles.b_stranger?.name).toBe("StrangerBotV2")
  })

  it.each([
    { name: "server-normal", mode: "server-normal" as const, chId: "c1" },
    { name: "server-hide-my-bots", mode: "server-hide" as const, chId: "c1" },
    { name: "group-dm", mode: "group-dm" as const, chId: "gdm_1" },
    { name: "group-dm-cold-parent-thread", mode: "group-dm-cold-parent" as const, chId: "gdm_cold_th" },
    { name: "one-to-one-dm-unfriended", mode: "dm-unfriended" as const, chId: "dm_unfriended" },
  ])("enforces zero bot-field leakage across {hiddenBot, ownBot, human, unfriendedBot} in $name", ({ mode, chId }) => {
    const hiddenBot = mkProfile("b_hidden", "HiddenBot", {
      aboutMe: "hidden bio", kind: "bot", ownerUserId: "u_alice", ownerHandle: "Alice#0001",
      ownedByViewer: false, botRuntime: "claude", statusEmoji: "⚡", statusText: "Working",
    })
    const ownBot = mkProfile("b1", "OwnBot", {
      aboutMe: "own bio", kind: "bot", ownerUserId: "u1", ownerHandle: "Owner#1001",
      ownedByViewer: true, botRuntime: "codex", statusEmoji: "⚡", statusText: "Working",
    })
    const human = mkProfile("u_human", "RealHuman", {
      aboutMe: "Human bio", kind: "human", ownerUserId: null, ownerHandle: null,
      ownedByViewer: false, botRuntime: null, statusEmoji: "🏖️", statusText: "Vacation",
    })
    const unfriendedBot = mkProfile("b_unfriended", "UnfriendedBot", {
      aboutMe: "ex-friend bio", kind: "bot", ownerUserId: "u_bob", ownerHandle: "Bob#0002",
      ownedByViewer: false, botRuntime: "claude", statusEmoji: "⚡", statusText: "Working",
    })
    const startMasked = mode === "group-dm" || mode === "group-dm-cold-parent" || mode === "dm-unfriended"
    const hiddenInit = startMasked ? masked(hiddenBot) : hiddenBot
    const unfriendedInit = startMasked ? masked(unfriendedBot) : unfriendedBot

    let s: AlookStateSnapshot = {
      ...baseSnapshot(),
      channels: mode === "group-dm-cold-parent"
        ? { c1: mkCh("c1", "s1") }
        : {
            c1: mkCh("c1", "s1"),
            gdm_1: mkCh("gdm_1", null, "group_dm"),
            dm_unfriended: mkCh("dm_unfriended", null, "dm"),
          },
      dms: [
        {
          kind: "group_dm", id: "gdm_1", channel: mkCh("gdm_1", null, "group_dm"), name: "Crew", creatorId: "u1",
          memberCount: 4, memberPreviews: [hiddenInit, ownBot, human, unfriendedInit],
          preview: "", activityAt: "2026-01-01T00:00:00.000Z", pinnedAt: null, unread: false,
        },
        {
          id: "dm_unfriended", userId: "b_unfriended", channel: mkCh("dm_unfriended", null, "dm"),
          profile: unfriendedInit, memberships: [], preview: "",
          activityAt: "2026-01-01T00:00:00.000Z", pinnedAt: null, unread: false,
        },
      ],
      friends: {
        // P2-2: grant accepted friendship in group-dm-cold-parent so cold-parent resolution is genuinely exercised.
        accepted: mode === "group-dm-cold-parent" ? [{ id: "fr_h", userId: "b_hidden", sub: "" }] : [],
        pending: [], blocked: [{ id: "blk_u", userId: "b_unfriended" }],
        profiles: { b_unfriended: unfriendedInit, u_human: human },
      },
      membersByServer: {
        s1: [
          mkMember(hiddenInit, "m_h", startMasked ? {} : {
            ownerUserId: "u_alice", isBot: true, addRestrictedReason: "owner_not_in_channel",
          }),
          mkMember(ownBot, "m_o", { isBot: true, ownerUserId: "u1" }),
          mkMember(human, "m_u"),
          mkMember(unfriendedInit, "m_f", startMasked ? {} : { ownerUserId: "u_bob", isBot: true }),
        ],
      },
      messagesByChannel: {
        [chId]: mkPage(chId, { b_hidden: hiddenInit, b1: ownBot, u_human: human, b_unfriended: unfriendedInit }),
        ...(mode === "server-hide"
          ? { th_unindexed_s1: mkPage("th_unindexed_s1", { b_hidden: hiddenBot, b1: ownBot, u_human: human }) }
          : {}),
      },
    }

    if (mode === "server-hide") {
      for (const userId of ["b_hidden", "b_unfriended"]) {
        s = apply(s, { type: "community:member.update", serverId: "s1", memberId: "", userId, changes: {} }).state
      }
    }
    for (const bot of [hiddenBot, unfriendedBot]) {
      s = apply(s, profileEv(bot.id, `${bot.name}Renamed`, "bot", "leaked secret", bot.ownerUserId ?? null)).state
    }
    s = apply(s, profileEv("b1", "OwnBotRenamed", "human", "own updated", null, { discriminator: "9000" })).state
    s = apply(s, profileEv("u_human", "RealHumanV2", "human", "Updated human bio", null)).state

    expect(s.messagesByChannel[chId]?.profiles.b1).toMatchObject({
      kind: "bot", ownerUserId: "u1", ownedByViewer: true,
    })
    expect(s.messagesByChannel[chId]?.profiles.u_human).toMatchObject({
      kind: "human", aboutMe: "Updated human bio", statusEmoji: "🏖️", statusText: "Vacation",
    })
    if (mode === "server-normal") {
      expect(s.messagesByChannel.c1?.profiles.b_hidden?.kind).toBe("bot")
      expect(s.membersByServer.s1?.find((m) => m.userId === "b_hidden")?.kind).toBe("bot")
      return
    }
    assertZeroBotLeak(s.messagesByChannel[chId]?.profiles.b_hidden)
    assertZeroBotLeak(s.messagesByChannel[chId]?.profiles.b_unfriended)
    if (mode === "server-hide") {
      assertZeroBotLeak(s.messagesByChannel.th_unindexed_s1?.profiles.b_hidden)
      const hiddenMember = s.membersByServer.s1?.find((m) => m.userId === "b_hidden")
      expect(hiddenMember).toMatchObject({ kind: "human", statusEmoji: null, statusText: null })
      expect("isBot" in (hiddenMember ?? {})).toBe(false)
      expect("ownerUserId" in (hiddenMember ?? {})).toBe(false)
      expect("addRestrictedReason" in (hiddenMember ?? {})).toBe(false)
    }
    if (mode === "group-dm") {
      const gdm = s.dms.find((d) => d.id === "gdm_1")
      if (gdm && "kind" in gdm) {
        assertZeroBotLeak(gdm.memberPreviews.find((p) => p.id === "b_hidden"))
        assertZeroBotLeak(gdm.memberPreviews.find((p) => p.id === "b_unfriended"))
      }
    }
    if (mode === "dm-unfriended") {
      const dm = s.dms.find((d) => d.id === "dm_unfriended")
      if (dm && !("kind" in dm)) assertZeroBotLeak(dm.profile)
      assertZeroBotLeak(s.friends.profiles.b_unfriended)
    }
  })
})

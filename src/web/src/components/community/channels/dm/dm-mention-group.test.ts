import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_GROUP_DM_MEMBERS } from "@alook/shared"
import type { BotSummary } from "@/lib/community/bots/bots"
import type { DM, Friend, Member } from "@/lib/community/models/people"
import { resetNavigationMemoryCache } from "@/lib/community/navigation/navigation-memory"
import {
  buildDmMentionCandidates,
  dmMentionGroupMutedKey,
  formatProposedGroupNames,
  isDmMentionGroupPromptMuted,
  muteDmMentionGroupPrompt,
  resolveDmMentionedOtherContacts,
} from "./dm-mention-group"

function makeFriend(overrides: Partial<Friend> & { id: string; userId: string; name: string; discriminator: string }): Friend {
  return {
    avatar: overrides.name.slice(0, 1).toUpperCase(),
    avatarVersion: 0,
    status: "online",
    sub: "",
    ...overrides,
  }
}

function makeDm(overrides: Partial<DM> & { id: string; userId: string; name: string }): DM {
  return {
    discriminator: "0000",
    avatar: overrides.name.slice(0, 1).toUpperCase(),
    avatarVersion: 0,
    kind: "dm",
    status: "online",
    preview: "",
    ...overrides,
  }
}

function makeBot(overrides: Partial<BotSummary> & { id: string; name: string }): BotSummary {
  return {
    discriminator: "0000",
    description: "",
    image: overrides.name.slice(0, 1).toUpperCase(),
    avatarVersion: 0,
    runtime: "claude",
    machineId: "m1",
    machineName: "Mac",
    machineStatus: "online",
    isActive: true,
    presence: "online",
    runtimeConfigRevision: 1,
    allowRemoteMachines: false,
    ...overrides,
  }
}

describe("buildDmMentionCandidates", () => {
  it("sorts eligible non-current contacts by 1:1 DM activityAt descending, ignoring group DMs and pinned order", () => {
    const friends: Friend[] = [
      makeFriend({ id: "selfbot:u_alli", userId: "u_alli", name: "Alli", discriminator: "6011" }),
      makeFriend({ id: "rel:u_zara", userId: "u_zara", name: "Zara", discriminator: "9001", status: "offline" }),
      makeFriend({ id: "rel:u_owen", userId: "u_owen", name: "Owen", discriminator: "2048", status: "online" }),
      makeFriend({ id: "rel:u_adam", userId: "u_adam", name: "Adam", discriminator: "1111", status: "online" }),
      makeFriend({ id: "selfbot:u_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", status: "online" }),
      makeFriend({ id: "selfbot:u_cecilia", userId: "u_cecilia", name: "Cecilia", discriminator: "7971", status: "online" }),
      makeFriend({ id: "rel:u_no_ts", userId: "u_no_ts", name: "NoTimestamp", discriminator: "3333", status: "offline" }),
    ]
    const dms: DM[] = [
      makeDm({ id: "grp_1", userId: "", kind: "group_dm", name: "Crew", activityAt: "2026-12-21T14:00:00.000Z" }),
      makeDm({ id: "dm_cecilia", userId: "u_cecilia", name: "Cecilia", discriminator: "7971", pinnedAt: "2026-12-20T00:00:00.000Z", activityAt: "2026-12-21T13:20:00.000Z" }),
      makeDm({ id: "dm_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", activityAt: "2026-12-21T13:50:00.000Z" }),
      makeDm({ id: "dm_no_ts", userId: "u_no_ts", name: "NoTimestamp", discriminator: "3333" }),
      makeDm({ id: "dm_alli", userId: "u_alli", name: "Alli", discriminator: "6011", activityAt: "2026-12-21T13:59:00.000Z" }),
    ]

    const result = buildDmMentionCandidates({
      dms,
      friends,
      bots: [],
      blockedUserIds: new Set(),
      currentUserId: "u_me",
      currentPeerId: "u_alli",
    })

    expect(result.peerEligible).toBe(true)
    expect(result.candidates.map((member) => member.userId)).toEqual([
      "u_evan",
      "u_cecilia",
      "u_no_ts",
      "u_adam",
      "u_owen",
      "u_zara",
    ])
  })

  it("gates candidates on peerEligible and excludes self, blocked users, inactive bots, and missing discriminators", () => {
    const friends: Friend[] = [
      makeFriend({ id: "rel:self", userId: "u_me", name: "Me", discriminator: "0001" }),
      makeFriend({ id: "rel:blocked", userId: "u_blocked", name: "Blocked", discriminator: "0002" }),
      makeFriend({ id: "selfbot:inactive", userId: "u_inactive", name: "Sleeping", discriminator: "0003" }),
      makeFriend({ id: "rel:nodisc", userId: "u_nodisc", name: "NoDisc", discriminator: "" }),
      makeFriend({ id: "rel:alice", userId: "u_alice", name: "Alice", discriminator: "4444", status: "offline" }),
    ]
    const bots: BotSummary[] = [
      makeBot({ id: "u_inactive", name: "Sleeping", discriminator: "0003", isActive: false }),
      makeBot({ id: "u_bot_cached", name: "CachedBot", discriminator: "5555", isActive: true, presence: "online" }),
    ]
    const dms: DM[] = [
      makeDm({ id: "dm_alice", userId: "u_alice", name: "Alice", discriminator: "4444", status: "online", activityAt: "2026-12-21T10:00:00.000Z" }),
    ]

    const nonFriendPeer = buildDmMentionCandidates({
      dms,
      friends,
      bots,
      blockedUserIds: new Set(["u_blocked"]),
      currentUserId: "u_me",
      currentPeerId: "u_stranger",
      peerOwnedByViewer: false,
    })
    expect(nonFriendPeer).toEqual({ candidates: [], peerEligible: false })

    const ownedBotPeer = buildDmMentionCandidates({
      dms,
      friends,
      bots,
      blockedUserIds: new Set(["u_blocked"]),
      currentUserId: "u_me",
      currentPeerId: "u_my_bot",
      peerOwnedByViewer: true,
    })
    expect(ownedBotPeer.peerEligible).toBe(true)
    expect(ownedBotPeer.candidates.map((member) => member.userId)).toEqual(["u_alice", "u_bot_cached"])
    expect(ownedBotPeer.candidates[0]?.status).toBe("online")
    expect(ownedBotPeer.candidates[1]?.kind).toBe("bot")

    const blockedPeer = buildDmMentionCandidates({
      dms: [],
      friends: [makeFriend({ id: "rel:p", userId: "u_peer", name: "Peer", discriminator: "1234" })],
      bots: [],
      blockedUserIds: new Set(["u_peer"]),
      currentUserId: "u_me",
      currentPeerId: "u_peer",
    })
    expect(blockedPeer).toEqual({ candidates: [], peerEligible: false })

    const inactiveBotPeer = buildDmMentionCandidates({
      dms,
      friends,
      bots,
      blockedUserIds: new Set(),
      currentUserId: "u_me",
      currentPeerId: "u_inactive",
      peerOwnedByViewer: true,
    })
    expect(inactiveBotPeer).toEqual({ candidates: [], peerEligible: false })
  })
})

describe("resolveDmMentionedOtherContacts", () => {
  const candidates: Member[] = [
    { id: "u_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
    { id: "u_cecilia", userId: "u_cecilia", name: "Cecilia", discriminator: "7971", avatar: "C", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
    { id: "u_alli", userId: "u_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
  ]

  it("extracts eligible non-current contacts in mention order and deduplicates repeats", () => {
    const resolved = resolveDmMentionedOtherContacts({
      markdown: "Loop in @Cecilia#7971 and @Evan You#6524 (cc @Cecilia#7971)",
      candidates,
      currentUserId: "u_me",
      currentPeerId: "u_alli",
    })
    expect(resolved.map((p) => p.userId)).toEqual(["u_cecilia", "u_evan"])
  })

  it("uses Composer nonQuoteMarkdown and ignores current peer, unknown handles, code blocks, inline code, and emails", () => {
    expect(resolveDmMentionedOtherContacts({
      markdown: "Hey @Alli#6011 and @Unknown#9999 and @plain",
      candidates,
      currentUserId: "u_me",
      currentPeerId: "u_alli",
    })).toEqual([])

    expect(resolveDmMentionedOtherContacts({
      markdown: "[[> @Evan You#6524 said hi]]\nLooks good!",
      nonQuoteMarkdown: "Looks good!",
      candidates,
      currentUserId: "u_me",
      currentPeerId: "u_alli",
    })).toEqual([])

    expect(resolveDmMentionedOtherContacts({
      markdown: "```\n@Evan You#6524\n```\n`@Cecilia#7971`\ncontact@Cecilia#7971.com alice@example.com",
      candidates,
      currentUserId: "u_me",
      currentPeerId: "u_alli",
    })).toEqual([])
  })

  it("returns empty when total group size would exceed MAX_GROUP_DM_MEMBERS", () => {
    const many: Member[] = Array.from({ length: MAX_GROUP_DM_MEMBERS }, (_, index) => ({
      id: `u_${index}`,
      userId: `u_${index}`,
      name: `User${index}`,
      discriminator: String(1000 + index),
      avatar: "U",
      avatarVersion: 0,
      status: "online",
      sub: "",
      role: "member",
    }))
    const overCapMarkdown = many.slice(0, MAX_GROUP_DM_MEMBERS - 1).map((m) => `@${m.name}#${m.discriminator}`).join(" ")
    expect(resolveDmMentionedOtherContacts({
      markdown: overCapMarkdown,
      candidates: many,
      currentUserId: "u_me",
      currentPeerId: "u_peer",
    })).toEqual([])

    const atCapMarkdown = many.slice(0, MAX_GROUP_DM_MEMBERS - 2).map((m) => `@${m.name}#${m.discriminator}`).join(" ")
    expect(resolveDmMentionedOtherContacts({
      markdown: atCapMarkdown,
      candidates: many,
      currentUserId: "u_me",
      currentPeerId: "u_peer",
    })).toHaveLength(MAX_GROUP_DM_MEMBERS - 2)
  })
})

describe("formatProposedGroupNames", () => {
  it("formats 0, 1, 2, 3, and 4+ names in plain English", () => {
    expect(formatProposedGroupNames([])).toBe("these contacts")
    expect(formatProposedGroupNames([{ name: "Alli" }])).toBe("Alli")
    expect(formatProposedGroupNames([{ name: "Alli" }, { name: "Evan You" }])).toBe("Alli and Evan You")
    expect(formatProposedGroupNames([{ name: "Alli" }, { name: "Evan You" }, { name: "Cecilia" }])).toBe(
      "Alli, Evan You, and Cecilia",
    )
    expect(
      formatProposedGroupNames([{ name: "Alli" }, { name: "Evan You" }, { name: "Cecilia" }, { name: "Gener" }]),
    ).toBe("Alli, Evan You, and 2 others")
  })
})

describe("dmMentionGroup mute storage", () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      get length() { return backing.size },
      key: (index: number) => Array.from(backing.keys())[index] ?? null,
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value) },
      removeItem: (key: string) => { backing.delete(key) },
    })
    resetNavigationMemoryCache()
  })

  afterEach(() => {
    resetNavigationMemoryCache()
    vi.unstubAllGlobals()
  })

  it("defaults unmuted for signed-in accounts, persists mute per account, and treats empty accountId as muted", () => {
    expect(isDmMentionGroupPromptMuted("")).toBe(true)
    expect(isDmMentionGroupPromptMuted("u_a")).toBe(false)
    muteDmMentionGroupPrompt("u_a")
    expect(backing.get(dmMentionGroupMutedKey("u_a"))).toBe("1")
    expect(isDmMentionGroupPromptMuted("u_a")).toBe(true)
    expect(isDmMentionGroupPromptMuted("u_b")).toBe(false)
  })
})

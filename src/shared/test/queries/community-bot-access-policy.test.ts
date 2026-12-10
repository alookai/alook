import { describe, expect, it } from "vitest"
import { createMigratedDb } from "../helpers/migrated-db"
import {
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema"
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema"
import { user } from "../../src/db/schema"
import {
  createChannelMember,
  filterChannelVisibleUserIds,
  getChannelForMember,
  isChannelActiveParticipant,
  listVisibleTopLevelChannelsForUser,
  resolveChannelAccessContext,
  transitionChannelBotAccessPolicy,
  updateChannel,
} from "../../src/db/queries/community/channel"
import {
  resolveChannelContentRecipientUserIds,
  resolveChannelNotificationRecipientUserIds,
  resolveScopeMembers,
  resolveScopeMemberUserIds,
} from "../../src/db/queries/community/members-resolver"
import {
  getInboxSnapshotForAgent,
  getLatestUnreadMessageForAgent,
  hasDeliverableUnreadForAgentScope,
  listAccessVisibleAnchorScopeForUser,
  listUnreadMessagesForAgent,
} from "../../src/db/queries/community/agent-inbox"
import {
  canBotReadWakeScope,
  listMembersPaginated,
  searchMembers,
} from "../../src/db/queries/community/member"
import { resolveNotificationEligibilityForUsers } from "../../src/db/queries/community/notification-eligibility"
import {
  listFollowingBotsForChannel,
  listFollowingBotsForServer,
} from "../../src/db/queries/community/bot-follow"
import { eq } from "drizzle-orm"

function seedFixture() {
  const { db, sqlite } = createMigratedDb()
  const joinedAt = "2026-01-01T00:00:00.000Z"

  db.insert(user)
    .values([
      { id: "u-owner", name: "Owner", email: "owner@test.local", discriminator: "0001", isBot: false },
      { id: "u-admin", name: "Admin", email: "admin@test.local", discriminator: "0002", isBot: false },
      { id: "u-member", name: "Member", email: "member@test.local", discriminator: "0003", isBot: false },
      { id: "b-owner", name: "OwnerBot", email: "b-owner@bot.local", discriminator: "1001", isBot: true, ownerUserId: "u-owner" },
      { id: "b-admin", name: "AdminBot", email: "b-admin@bot.local", discriminator: "1002", isBot: true, ownerUserId: "u-admin" },
      { id: "b-member", name: "MemberBot", email: "b-member@bot.local", discriminator: "1003", isBot: true, ownerUserId: "u-member" },
    ])
    .run()

  db.insert(communityMachine)
    .values({ id: "m-1", userId: "u-owner", name: "dev-mac", hostname: "dev-mac", createdAt: joinedAt, updatedAt: joinedAt })
    .run()

  db.insert(communityBotBinding)
    .values([
      { userId: "b-owner", machineId: "m-1", runtime: "codex", isActive: true, createdAt: joinedAt },
      { userId: "b-admin", machineId: "m-1", runtime: "codex", isActive: true, createdAt: joinedAt },
      { userId: "b-member", machineId: "m-1", runtime: "codex", isActive: true, createdAt: joinedAt },
    ])
    .run()

  db.insert(communityServer)
    .values({ id: "srv-1", name: "Guild", discriminator: "0001", ownerId: "u-owner", createdAt: joinedAt })
    .run()

  db.insert(communityServerMember)
    .values([
      { id: "sm-1", serverId: "srv-1", userId: "u-owner", role: "owner", joinedAt },
      { id: "sm-2", serverId: "srv-1", userId: "u-admin", role: "admin", joinedAt },
      { id: "sm-3", serverId: "srv-1", userId: "u-member", role: "member", joinedAt },
      { id: "sm-4", serverId: "srv-1", userId: "b-owner", role: "member", joinedAt },
      { id: "sm-5", serverId: "srv-1", userId: "b-admin", role: "member", joinedAt },
      { id: "sm-6", serverId: "srv-1", userId: "b-member", role: "member", joinedAt },
    ])
    .run()

  db.insert(communityCategory)
    .values([
      { id: "cat-pub", serverId: "srv-1", name: "Public", private: 0 },
      { id: "cat-priv", serverId: "srv-1", name: "Private", private: 1, creatorId: "u-owner" },
    ])
    .run()

  // All 6 channel types: text, forum, text-thread, forum-thread, dm, group_dm
  db.insert(communityChannel)
    .values([
      { id: "ch-text-all", serverId: "srv-1", categoryId: "cat-pub", name: "general", type: "text", botAccessPolicy: "all", creatorId: "u-owner", createdAt: joinedAt },
      { id: "ch-text-rest", serverId: "srv-1", categoryId: "cat-pub", name: "alerts", type: "text", botAccessPolicy: "admins_only", creatorId: "u-owner", createdAt: joinedAt },
      { id: "ch-forum-rest", serverId: "srv-1", categoryId: "cat-pub", name: "board", type: "forum", botAccessPolicy: "members_can_add", creatorId: "u-owner", createdAt: joinedAt },
      { id: "ch-priv", serverId: "srv-1", categoryId: "cat-priv", name: "secret", type: "text", botAccessPolicy: "all", creatorId: "u-owner", createdAt: joinedAt },
      { id: "ch-dm", serverId: null, categoryId: null, name: null, type: "dm", botAccessPolicy: "all", createdAt: joinedAt },
      { id: "ch-gdm", serverId: null, categoryId: null, name: "group", type: "group_dm", botAccessPolicy: "all", creatorId: "u-member", createdAt: joinedAt },
    ])
    .run()

  // Seed root messages + child threads (text-thread and forum-thread)
  db.insert(communityMessage)
    .values([
      { id: "msg-text-root", channelId: "ch-text-rest", authorId: "u-owner", content: "Root", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
      { id: "msg-forum-opener", channelId: "ch-forum-rest", authorId: "u-owner", content: "Post", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
    ])
    .run()

  db.insert(communityChannel)
    .values([
      { id: "th-text-rest", serverId: "srv-1", categoryId: null, name: "Alert thread", type: "thread", parentChannelId: "ch-text-rest", parentMessageId: "msg-text-root", creatorId: "u-owner", createdAt: "2026-01-02T00:00:00.000Z" },
      { id: "th-forum-rest", serverId: "srv-1", categoryId: null, name: "Post", type: "thread", parentChannelId: "ch-forum-rest", parentMessageId: "msg-forum-opener", creatorId: "u-owner", createdAt: "2026-01-02T00:00:00.000Z" },
    ])
    .run()

  db.insert(communityMessage)
    .values([
      { id: "msg-text-th-1", channelId: "th-text-rest", authorId: "u-owner", content: "Thread msg", seq: 1, createdAt: "2026-01-03T00:00:00.000Z" },
      { id: "msg-forum-th-1", channelId: "th-forum-rest", authorId: "u-owner", content: "Forum reply", seq: 1, createdAt: "2026-01-03T00:00:00.000Z" },
      { id: "msg-dm-1", channelId: "ch-dm", authorId: "u-member", content: "DM hi", seq: 1, createdAt: "2026-01-03T00:00:00.000Z" },
      { id: "msg-gdm-1", channelId: "ch-gdm", authorId: "u-member", content: "GDM hi", seq: 1, createdAt: "2026-01-03T00:00:00.000Z" },
    ])
    .run()

  // Explicit access rows: b-owner added to ch-text-rest & ch-forum-rest; b-member in ch-priv, ch-dm, ch-gdm.
  db.insert(communityChannelMember)
    .values([
      { id: "cm-1", channelId: "ch-text-rest", userId: "b-owner", relation: "access", source: "added", addedAt: "2026-01-01T12:00:00.000Z", hasUnread: 0 },
      { id: "cm-2", channelId: "ch-forum-rest", userId: "b-owner", relation: "access", source: "added", addedAt: "2026-01-01T12:00:00.000Z", hasUnread: 0 },
      { id: "cm-3", channelId: "th-text-rest", userId: "b-owner", relation: "notify", source: "added", addedAt: "2026-01-02T00:00:00.000Z", hasUnread: 1 },
      { id: "cm-4", channelId: "th-text-rest", userId: "b-member", relation: "notify", source: "added", addedAt: "2026-01-02T00:00:00.000Z", hasUnread: 1 },
      { id: "cm-5", channelId: "th-forum-rest", userId: "b-owner", relation: "notify", source: "added", addedAt: "2026-01-02T00:00:00.000Z", hasUnread: 1 },
      { id: "cm-6", channelId: "th-forum-rest", userId: "b-member", relation: "notify", source: "added", addedAt: "2026-01-02T00:00:00.000Z", hasUnread: 1 },
      { id: "cm-7", channelId: "ch-priv", userId: "b-member", relation: "access", source: "added", addedAt: joinedAt, hasUnread: 0 },
      { id: "cm-8", channelId: "ch-dm", userId: "u-member", relation: "access", source: "added", addedAt: joinedAt, hasUnread: 0 },
      { id: "cm-9", channelId: "ch-dm", userId: "b-member", relation: "access", source: "added", addedAt: joinedAt, hasUnread: 0 },
      { id: "cm-10", channelId: "ch-gdm", userId: "u-member", relation: "access", source: "added", addedAt: joinedAt, hasUnread: 0 },
      { id: "cm-11", channelId: "ch-gdm", userId: "b-member", relation: "access", source: "added", addedAt: joinedAt, hasUnread: 0 },
    ])
    .run()

  return { db, sqlite }
}

describe("public channel bot_access_policy queries & transitions", () => {
  it("keeps restricted public channels readable on demand while excluding non-added bots from rosters, inbox, wakes, and child threads", async () => {
    const { db, sqlite } = seedFixture()
    try {
      // Explicit read remains open for non-added bots on restricted public channels & child threads.
      expect(await getChannelForMember(db, "ch-text-rest", "b-member")).not.toBeNull()
      expect(await getChannelForMember(db, "th-text-rest", "b-member")).not.toBeNull()
      expect(await getChannelForMember(db, "ch-forum-rest", "b-member")).not.toBeNull()
      expect(await getChannelForMember(db, "th-forum-rest", "b-member")).not.toBeNull()

      // Active participation gate blocks non-added bot, allows added bot, humans, private/dm/group_dm.
      expect(await isChannelActiveParticipant(db, "ch-text-rest", "b-member")).toBe(false)
      expect(await isChannelActiveParticipant(db, "th-text-rest", "b-member")).toBe(false)
      expect(await isChannelActiveParticipant(db, "ch-forum-rest", "b-member")).toBe(false)
      expect(await isChannelActiveParticipant(db, "th-forum-rest", "b-member")).toBe(false)
      expect(await isChannelActiveParticipant(db, "ch-text-rest", "b-owner")).toBe(true)
      expect(await isChannelActiveParticipant(db, "th-text-rest", "b-owner")).toBe(true)
      expect(await isChannelActiveParticipant(db, "ch-text-rest", "u-member")).toBe(true)
      expect(await isChannelActiveParticipant(db, "ch-text-all", "b-member")).toBe(true)
      expect(await isChannelActiveParticipant(db, "ch-priv", "b-member")).toBe(true)
      expect(await isChannelActiveParticipant(db, "ch-dm", "b-member")).toBe(true)
      expect(await isChannelActiveParticipant(db, "ch-gdm", "b-member")).toBe(true)

      // Rosters & content recipients: all humans UNION explicitly added bots.
      const textRoster = await resolveScopeMemberUserIds(db, "ch-text-rest")
      expect(textRoster.sort()).toEqual(["b-owner", "u-admin", "u-member", "u-owner"])
      const textRecipients = await resolveChannelContentRecipientUserIds(db, "ch-text-rest")
      expect(textRecipients.sort()).toEqual(["b-owner", "u-admin", "u-member", "u-owner"])
      const threadRecipients = await resolveChannelContentRecipientUserIds(db, "th-text-rest")
      expect(threadRecipients.sort()).toEqual(["b-owner", "u-admin", "u-member", "u-owner"])
      const forumRecipients = await resolveChannelNotificationRecipientUserIds(db, "ch-forum-rest")
      expect(forumRecipients.sort()).toEqual(["b-owner", "u-admin", "u-member", "u-owner"])

      const scopeMembers = await resolveScopeMembers(db, "ch-text-rest")
      const byUser = new Map(scopeMembers.map((m) => [m.userId, m.source]))
      expect(byUser.get("b-owner")).toBe("explicit")
      expect(byUser.get("u-owner")).toBe("admin")
      expect(byUser.get("u-member")).toBe("inherited")
      expect(byUser.has("b-member")).toBe(false)

      // Mention / decision-card visibility filter excludes non-added bots.
      const visible = await filterChannelVisibleUserIds(db, "th-text-rest", ["u-member", "b-owner", "b-member"])
      expect([...visible].sort()).toEqual(["b-owner", "u-member"])

      // Wake gates (`canBotReadWakeScope`, `resolveNotificationEligibilityForUsers`) exclude non-added bots.
      expect(await canBotReadWakeScope(db, "b-member", { channelId: "ch-text-rest" })).toBe(false)
      expect(await canBotReadWakeScope(db, "b-member", { channelId: "th-text-rest" })).toBe(false)
      expect(await canBotReadWakeScope(db, "b-owner", { channelId: "ch-text-rest" })).toBe(true)
      expect(await canBotReadWakeScope(db, "b-owner", { channelId: "th-text-rest" })).toBe(true)
      expect(await canBotReadWakeScope(db, "b-member", { channelId: "ch-dm" })).toBe(true)
      expect(await canBotReadWakeScope(db, "b-member", { channelId: "ch-gdm" })).toBe(true)

      const elig = await resolveNotificationEligibilityForUsers(db, ["u-member", "b-owner", "b-member"], "msg-text-root")
      expect(elig.get("u-member")?.isReadable).toBe(true)
      expect(elig.get("b-owner")?.isReadable).toBe(true)
      expect(elig.get("b-member")?.isReadable).toBe(false)

      // Bot inbox pull / snapshot / latest-unread / deliverable-check exclude restricted public channels + child threads.
      const memberBotAnchor = await listAccessVisibleAnchorScopeForUser(db, "b-member")
      expect(memberBotAnchor.anchorChannelIds).toContain("ch-text-all")
      expect(memberBotAnchor.anchorChannelIds).toContain("ch-priv")
      expect(memberBotAnchor.anchorChannelIds).toContain("ch-dm")
      expect(memberBotAnchor.anchorChannelIds).toContain("ch-gdm")
      expect(memberBotAnchor.anchorChannelIds).not.toContain("ch-text-rest")
      expect(memberBotAnchor.anchorChannelIds).not.toContain("ch-forum-rest")

      // Without `enforceBotAccessPolicy`, explicit read channel list still includes restricted public channels.
      const readableTop = await listVisibleTopLevelChannelsForUser(db, "b-member")
      expect(readableTop.map((c) => c.id)).toContain("ch-text-rest")

      const memberBotUnread = await listUnreadMessagesForAgent(db, "b-member", { max: 50 })
      expect(memberBotUnread.map((m) => m.channelId)).not.toContain("ch-text-rest")
      expect(memberBotUnread.map((m) => m.channelId)).not.toContain("th-text-rest")
      expect(memberBotUnread.map((m) => m.channelId)).not.toContain("ch-forum-rest")
      expect(memberBotUnread.map((m) => m.channelId)).not.toContain("th-forum-rest")
      expect(memberBotUnread.map((m) => m.channelId)).toContain("ch-dm")
      expect(memberBotUnread.map((m) => m.channelId)).toContain("ch-gdm")

      const memberBotSnapshot = await getInboxSnapshotForAgent(db, "b-member")
      expect(memberBotSnapshot.map((r) => r.channelId)).not.toContain("ch-text-rest")
      expect(memberBotSnapshot.map((r) => r.channelId)).not.toContain("th-text-rest")
      expect(await hasDeliverableUnreadForAgentScope(db, "b-member", "ch-text-rest", 0)).toBe(false)

      const ownerBotUnread = await listUnreadMessagesForAgent(db, "b-owner", { max: 50 })
      expect(ownerBotUnread.map((m) => m.channelId)).toContain("ch-text-rest")
      expect(ownerBotUnread.map((m) => m.channelId)).toContain("th-text-rest")
      expect(await getLatestUnreadMessageForAgent(db, "b-owner")).not.toBeNull()

      // Stale follow rows for non-added bots are hidden by active-participant filter.
      db.insert(communityBotChannelFollow)
        .values([
          { botId: "b-owner", channelId: "ch-text-rest", serverId: "srv-1", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
          { botId: "b-member", channelId: "ch-text-rest", serverId: "srv-1", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
        ])
        .run()
      const followingInChannel = await listFollowingBotsForChannel(db, "ch-text-rest")
      expect(followingInChannel.map((b) => b.id)).toEqual(["b-owner"])
      const followingInServer = await listFollowingBotsForServer(db, "srv-1", "u-member")
      expect(followingInServer.map((b) => b.id)).toEqual(["b-owner"])
    } finally {
      sqlite.close()
    }
  })

  it("handles policy transitions (all -> restricted seeds admin bots and cleans excluded follows/marks/notify; members_can_add -> admins_only preserves added bots)", async () => {
    const { db, sqlite } = seedFixture()
    try {
      // Seed a thread, notify rows, marks, and follows on `ch-text-all` before tightening.
      db.insert(communityMessage)
        .values({ id: "msg-all-1", channelId: "ch-text-all", authorId: "u-owner", content: "Hello", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" })
        .run()
      db.insert(communityChannel)
        .values({ id: "th-all-1", serverId: "srv-1", categoryId: null, name: "All thread", type: "thread", parentChannelId: "ch-text-all", parentMessageId: "msg-all-1", creatorId: "u-owner", createdAt: "2026-01-02T00:00:00.000Z" })
        .run()
      db.insert(communityChannelMember)
        .values([
          { id: "cm-t1", channelId: "th-all-1", userId: "b-owner", relation: "notify", source: "spoke", hasUnread: 0 },
          { id: "cm-t2", channelId: "th-all-1", userId: "b-member", relation: "notify", source: "spoke", hasUnread: 1 },
        ])
        .run()
      db.insert(communityMessageMark)
        .values([
          { id: "mk-1", userId: "b-owner", channelId: "ch-text-all", messageId: "msg-all-1", following: 1 },
          { id: "mk-2", userId: "b-member", channelId: "ch-text-all", messageId: "msg-all-1", following: 1 },
        ])
        .run()
      db.insert(communityBotChannelFollow)
        .values([
          { botId: "b-owner", channelId: "ch-text-all", serverId: "srv-1" },
          { botId: "b-member", channelId: "ch-text-all", serverId: "srv-1" },
          { botId: "b-member", channelId: "th-all-1", serverId: "srv-1" },
        ])
        .run()

      // Tighten all -> members_can_add
      await updateChannel(db, "ch-text-all", { botAccessPolicy: "members_can_add" })
      const transition = await transitionChannelBotAccessPolicy(db, {
        channelId: "ch-text-all",
        serverId: "srv-1",
        actorUserId: "u-owner",
        fromPolicy: "all",
        toPolicy: "members_can_add",
      })
      expect(transition.addedAdminBotIds.sort()).toEqual(["b-admin", "b-owner"])
      expect(transition.removedFollows.map((f) => `${f.botId}:${f.channelId}`).sort()).toEqual([
        "b-member:ch-text-all",
        "b-member:th-all-1",
      ])

      // Admin/owner bots are explicitly added; member bot is not; member bot's notify/marks/follows are cleaned.
      expect((await resolveScopeMemberUserIds(db, "ch-text-all")).sort()).toEqual([
        "b-admin",
        "b-owner",
        "u-admin",
        "u-member",
        "u-owner",
      ])
      const remainingMarks = await db.select().from(communityMessageMark).where(eq(communityMessageMark.channelId, "ch-text-all"))
      expect(remainingMarks.map((m) => m.userId)).toEqual(["b-owner"])
      const remainingNotify = await db.select().from(communityChannelMember).where(eq(communityChannelMember.channelId, "th-all-1"))
      expect(remainingNotify.map((m) => m.userId)).toEqual(["b-owner"])

      // Member adds their own bot; then admin tightens members_can_add -> admins_only: existing added bot is preserved!
      await createChannelMember(db, { channelId: "ch-text-all", userId: "b-member", addedBy: "u-member", hasUnread: 0 })
      await updateChannel(db, "ch-text-all", { botAccessPolicy: "admins_only" })
      const tighten2 = await transitionChannelBotAccessPolicy(db, {
        channelId: "ch-text-all",
        serverId: "srv-1",
        actorUserId: "u-owner",
        fromPolicy: "members_can_add",
        toPolicy: "admins_only",
      })
      expect(tighten2.removedFollows).toEqual([])
      expect(await resolveChannelAccessContext(db, "ch-text-all", "b-member")).toMatchObject({ isChannelMember: true })

      // Relaxing back to `all` restores implicit all-bot access.
      await updateChannel(db, "ch-text-all", { botAccessPolicy: "all" })
      expect((await resolveScopeMemberUserIds(db, "ch-text-all")).sort()).toEqual([
        "b-admin",
        "b-member",
        "b-owner",
        "u-admin",
        "u-member",
        "u-owner",
      ])
    } finally {
      sqlite.close()
    }
  })

  it("filters addable bots via ExcludeChannelMemberFilter (botsOnly & botOwnerUserId) and enforces join baseline on late bot add", async () => {
    const { db, sqlite } = seedFixture()
    try {
      // Admin sees all non-added server bots (`b-admin`, `b-member`); humans excluded; already-added `b-owner` excluded.
      const adminList = await listMembersPaginated(db, "srv-1", {
        excludeChannel: { channelId: "ch-text-rest", relation: "access", botsOnly: true },
      })
      expect(adminList.members.map((m) => m.userId).sort()).toEqual(["b-admin", "b-member"])

      // Regular member in `members_can_add` sees only their own non-added bot (`b-member`).
      const memberList = await listMembersPaginated(db, "srv-1", {
        excludeChannel: { channelId: "ch-forum-rest", relation: "access", botsOnly: true, botOwnerUserId: "u-member" },
      })
      expect(memberList.members.map((m) => m.userId)).toEqual(["b-member"])

      const memberSearch = await searchMembers(db, "srv-1", "Member", {
        excludeChannel: { channelId: "ch-forum-rest", relation: "access", botsOnly: true, botOwnerUserId: "u-member" },
      })
      expect(memberSearch.members.map((m) => m.userId)).toEqual(["b-member"])

      // Late bot add: pre-add message (`2026-01-02`) is excluded by `addedAt` baseline; post-add message is delivered.
      db.insert(communityChannelMember)
        .values({
          id: "cm-late",
          channelId: "ch-text-rest",
          userId: "b-admin",
          relation: "access",
          source: "added",
          addedAt: "2026-01-05T00:00:00.000Z",
          hasUnread: 0,
        })
        .run()
      const unreadBeforeNewMsg = await listUnreadMessagesForAgent(db, "b-admin", { max: 20 })
      expect(unreadBeforeNewMsg.filter((m) => m.channelId === "ch-text-rest")).toEqual([])

      db.insert(communityMessage)
        .values({ id: "msg-after-add", channelId: "ch-text-rest", authorId: "u-owner", content: "After add", seq: 2, createdAt: "2026-01-06T00:00:00.000Z" })
        .run()
      const unreadAfterNewMsg = await listUnreadMessagesForAgent(db, "b-admin", { max: 20 })
      expect(unreadAfterNewMsg.filter((m) => m.channelId === "ch-text-rest").map((m) => m.id)).toEqual(["msg-after-add"])
    } finally {
      sqlite.close()
    }
  })
})

import { and, eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { DECISION_CARD_MESSAGE_TYPE } from "../../src/community/decision-card"
import {
  communityChannelMember,
  accountChannelCursor,
  communityMention,
  communityNotificationSetting,
  communityQuestionTodo,
} from "../../src/db/community-schema"
import { batchReadResourceBundle } from "../../src/db/queries/community/batch-reads"
import {
  getPrivateChannelAudienceUserIds,
  getThreadChannelByParentMessage,
} from "../../src/db/queries/community/channel"
import { listDismissedQuestionMessageIdsForUser } from "../../src/db/queries/community/inbox"
import {
  findServerMembersByHandles,
  setServerBotPreferences,
} from "../../src/db/queries/community/member"
import { getUsersByHandlesInternal } from "../../src/db/queries/user"
import { markManyChannelMentionsReadBuilder } from "../../src/db/queries/community/mention"
import {
  createMessage,
  listReplierUserIdsByReplyTargets,
} from "../../src/db/queries/community/message"
import { listMessagesByChannelAndSeqPairs } from "../../src/db/queries/community/read-state"
import { removeServerOverride } from "../../src/db/queries/community/notification-setting"
import { pinMessage, unpinMessage } from "../../src/db/queries/community/pin"
import { resolveServerByNameForMember } from "../../src/db/queries/community/server"
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedMessages,
  seedReadStates,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures"
import { createMigratedDb } from "../helpers/migrated-db"

describe("community query contracts", () => {
  it("batchReadResourceBundle resolves DM access peers excluding viewer and non-access relations", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "viewer" }, { id: "peer" }, { id: "notify-only" }])
      await seedChannels(db, [{ id: "dm-1", type: "dm" }])
      await seedChannelMembers(db, [
        { id: "cm-1", channelId: "dm-1", userId: "viewer", relation: "access" },
        { id: "cm-2", channelId: "dm-1", userId: "peer", relation: "access" },
        { id: "cm-3", channelId: "dm-1", userId: "notify-only", relation: "notify" },
      ])

      const result = await batchReadResourceBundle(db, {
        viewerId: "viewer",
        allowedChannelIds: ["dm-1"],
        messageIdsToFetch: [],
        serverIds: [],
        categoryIds: [],
        dmIds: ["dm-1"],
        initialProfileIds: [],
      })

      expect(result.dmPeerRows).toEqual([{ channelId: "dm-1", userId: "peer" }])
    } finally {
      sqlite.close()
    }
  })

  it("getThreadChannelByParentMessage and getPrivateChannelAudienceUserIds resolve anchor rosters", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "owner" }, { id: "member" }, { id: "thread-only" }])
      await seedServers(db, [{ id: "srv-1", ownerId: "owner" }])
      await seedCategories(db, [{ id: "cat-priv", serverId: "srv-1", private: 1 }])
      await seedChannels(db, [
        { id: "ch-priv", serverId: "srv-1", categoryId: "cat-priv", creatorId: "owner", type: "text" },
      ])
      await seedMessages(db, [
        { id: "msg-root", channelId: "ch-priv", authorId: "owner", seq: 1 },
      ])
      await seedChannels(db, [
        {
          id: "th-1",
          serverId: "srv-1",
          parentChannelId: "ch-priv",
          parentMessageId: "msg-root",
          creatorId: "member",
          type: "thread",
        },
      ])
      await seedChannelMembers(db, [
        { id: "cm-priv-member", channelId: "ch-priv", userId: "member", relation: "access" },
        { id: "cm-th-only", channelId: "th-1", userId: "thread-only", relation: "notify" },
      ])

      const thread = await getThreadChannelByParentMessage(db, "ch-priv", "msg-root")
      expect(thread?.id).toBe("th-1")
      await expect(getThreadChannelByParentMessage(db, "ch-priv", "missing")).resolves.toBeNull()

      const channelAudience = await getPrivateChannelAudienceUserIds(db, "ch-priv")
      const threadAudience = await getPrivateChannelAudienceUserIds(db, "th-1")
      expect([...channelAudience].sort()).toEqual(["member", "owner"])
      expect([...threadAudience].sort()).toEqual(["member", "owner"])
      await expect(getPrivateChannelAudienceUserIds(db, "missing")).resolves.toEqual([])
    } finally {
      sqlite.close()
    }
  })

  it("listDismissedQuestionMessageIdsForUser returns only dismissed todos for the requested user", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "u-1" }, { id: "u-2" }])
      await seedChannels(db, [{ id: "ch-1" }])
      await seedMessages(db, [
        { id: "q-dismissed", channelId: "ch-1", authorId: "u-2", seq: 1, type: DECISION_CARD_MESSAGE_TYPE },
        { id: "q-active", channelId: "ch-1", authorId: "u-2", seq: 2, type: DECISION_CARD_MESSAGE_TYPE },
      ])
      await db.insert(communityQuestionTodo).values([
        { userId: "u-1", messageId: "q-dismissed", channelId: "ch-1", dismissedAt: "2026-01-02T00:00:00Z" },
        { userId: "u-1", messageId: "q-active", channelId: "ch-1", dismissedAt: null },
        { userId: "u-2", messageId: "q-active", channelId: "ch-1", dismissedAt: "2026-01-02T00:00:00Z" },
      ])

      const dismissed = await listDismissedQuestionMessageIdsForUser(db, "u-1", ["q-dismissed", "q-active"])
      expect([...dismissed]).toEqual(["q-dismissed"])
    } finally {
      sqlite.close()
    }
  })

  it("findServerMembersByHandles matches case-insensitively within the target server via index seek", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = []
    const { db, sqlite } = createMigratedDb({
      logQuery(sqlText, params) {
        captured.push({ sql: sqlText, params: [...params] })
      },
    })
    try {
      await seedUsers(db, [
        { id: "u-alice", name: "Alice", discriminator: "1234" },
        { id: "u-eva-upper", name: "Éva", discriminator: "2345" },
        { id: "u-eva-lower", name: "éva", discriminator: "2345" },
        { id: "u-deleted", name: "Ghost", discriminator: "1234", deletedAt: "2026-01-02T00:00:00Z" },
        { id: "u-outsider", name: "Bob", discriminator: "5678" },
      ])
      await seedServers(db, [{ id: "srv-1", ownerId: "u-alice" }])
      await seedServerMembers(db, [
        { id: "sm-1", serverId: "srv-1", userId: "u-alice" },
        { id: "sm-eva-u", serverId: "srv-1", userId: "u-eva-upper" },
        { id: "sm-eva-l", serverId: "srv-1", userId: "u-eva-lower" },
        { id: "sm-2", serverId: "srv-1", userId: "u-deleted" },
      ])

      captured.length = 0
      const single = await findServerMembersByHandles(db, "srv-1", [{ name: "ALICE", discriminator: "1234" }])
      expect(single).toEqual([{ userId: "u-alice", userName: "Alice", discriminator: "1234" }])
      expect(captured).toHaveLength(1)
      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${captured[0]!.sql}`).all(...captured[0]!.params) as Array<{
          detail: string
        }>
      )
        .map((r) => r.detail)
        .join(" | ")
      expect(plan).toContain("idx_user_name_discriminator (name=? AND discriminator=?)")
      expect(plan).toContain("uq_server_member_server_user (server_id=? AND user_id=?)")

      captured.length = 0
      const found = await findServerMembersByHandles(db, "srv-1", [
        { name: "alice", discriminator: "1234" },
        { name: "ALICE", discriminator: "1234" },
        { name: "Éva", discriminator: "2345" },
        { name: "éva", discriminator: "2345" },
        { name: "ghost", discriminator: "1234" },
        { name: "bob", discriminator: "5678" },
      ])
      expect(captured).toHaveLength(1)
      const multiPlan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${captured[0]!.sql}`).all(...captured[0]!.params) as Array<{
          detail: string
        }>
      )
        .map((r) => r.detail)
        .join(" | ")
      expect(multiPlan).toContain("idx_user_name_discriminator")
      expect(multiPlan).toContain("uq_server_member_server_user")
      expect(multiPlan).not.toContain("SCAN user")
      expect(multiPlan).not.toContain("TEMP B-TREE")
      expect(found).toEqual([
        { userId: "u-alice", userName: "Alice", discriminator: "1234" },
        { userId: "u-eva-upper", userName: "Éva", discriminator: "2345" },
        { userId: "u-eva-lower", userName: "éva", discriminator: "2345" },
      ])

      expect(await getUsersByHandlesInternal(db, [])).toEqual([])
      const singleHandle = await getUsersByHandlesInternal(db, [
        { name: "ALICE", discriminator: "1234" },
        { name: "alice", discriminator: "1234" },
      ])
      expect(singleHandle).toEqual([
        { id: "u-alice", name: "Alice", discriminator: "1234", ownerUserId: null },
        { id: "u-alice", name: "Alice", discriminator: "1234", ownerUserId: null },
      ])
      captured.length = 0
      const multiHandle = await getUsersByHandlesInternal(db, [
        { name: "alice", discriminator: "1234" },
        { name: "missing", discriminator: "9999" },
        { name: "ALICE", discriminator: "1234" },
        { name: "éva", discriminator: "2345" },
      ])
      expect(captured).toHaveLength(1)
      expect(multiHandle).toEqual([
        { id: "u-alice", name: "Alice", discriminator: "1234", ownerUserId: null },
        null,
        { id: "u-alice", name: "Alice", discriminator: "1234", ownerUserId: null },
        { id: "u-eva-lower", name: "éva", discriminator: "2345", ownerUserId: null },
      ])

      // >100 handles in a single json_each query stays strictly under the D1 100-parameter limit
      const bulkUsers = Array.from({ length: 120 }, (_, idx) => ({
        id: `u-bulk-${idx}`,
        name: `User${idx}`,
        discriminator: String(3000 + idx),
      }))
      await seedUsers(db, bulkUsers)
      await seedServerMembers(
        db,
        bulkUsers.map((u, idx) => ({ id: `sm-bulk-${idx}`, serverId: "srv-1", userId: u.id })),
      )
      const bulkHandles = bulkUsers.map((u) => ({ name: u.name.toUpperCase(), discriminator: u.discriminator }))
      captured.length = 0
      const bulkMembers = await findServerMembersByHandles(db, "srv-1", bulkHandles)
      expect(captured).toHaveLength(1)
      expect(captured[0]!.params.length).toBeLessThanOrEqual(2)
      expect(bulkMembers).toHaveLength(120)

      captured.length = 0
      const bulkResolved = await getUsersByHandlesInternal(db, bulkHandles)
      expect(captured).toHaveLength(1)
      expect(captured[0]!.params.length).toBeLessThanOrEqual(1)
      expect(bulkResolved).toHaveLength(120)
      expect(bulkResolved[0]?.id).toBe("u-bulk-0")
      expect(bulkResolved[119]?.id).toBe("u-bulk-119")
    } finally {
      sqlite.close()
    }
  })

  it("setServerBotPreferences toggles private-channel preference without uninvited auto-join", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [
        { id: "owner" },
        { id: "creator" },
        { id: "bot-1", isBot: true, ownerUserId: "owner" },
      ])
      await seedServers(db, [{ id: "srv-1", ownerId: "creator" }])
      await seedServerMembers(db, [
        { id: "sm-owner", serverId: "srv-1", userId: "owner", hideMyBots: false },
        { id: "sm-creator", serverId: "srv-1", userId: "creator" },
        { id: "sm-bot", serverId: "srv-1", userId: "bot-1" },
      ])
      await seedCategories(db, [{ id: "cat-priv", serverId: "srv-1", private: 1 }])
      await seedChannels(db, [
        { id: "ch-priv", serverId: "srv-1", categoryId: "cat-priv", name: "secret", creatorId: "creator" },
      ])
      await seedChannelMembers(db, [
        { id: "cm-bot", channelId: "ch-priv", userId: "bot-1", relation: "access" },
      ])

      const allowed = await setServerBotPreferences(db, {
        serverId: "srv-1",
        userId: "owner",
        allowBotInPrivateWithoutOwner: true,
      })
      expect(allowed).toMatchObject({ allowBotInPrivateWithoutOwner: true })

      const disallowed = await setServerBotPreferences(db, {
        serverId: "srv-1",
        userId: "owner",
        allowBotInPrivateWithoutOwner: false,
      })
      expect(disallowed).toMatchObject({ allowBotInPrivateWithoutOwner: false })

      const ownerMemberships = await db
        .select()
        .from(communityChannelMember)
        .where(eq(communityChannelMember.userId, "owner"))
      expect(ownerMemberships).toEqual([])

      await expect(
        setServerBotPreferences(db, {
          serverId: "srv-1",
          userId: "missing",
          allowBotInPrivateWithoutOwner: true,
        }),
      ).resolves.toBeNull()
    } finally {
      sqlite.close()
    }
  })

  it("markChannelMentionsReadBuilder marks unread mentions through targetSeq in the target channel", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "author" }, { id: "target" }])
      await seedChannels(db, [{ id: "ch-1" }, { id: "ch-2" }])
      await seedMessages(db, [
        { id: "m-1", channelId: "ch-1", authorId: "author", seq: 1 },
        { id: "m-2", channelId: "ch-1", authorId: "author", seq: 2 },
        { id: "m-other", channelId: "ch-2", authorId: "author", seq: 1 },
      ])
      await db.insert(communityMention).values([
        { id: "mn-1", messageId: "m-1", userId: "target", kind: "mention", read: 0 },
        { id: "mn-2", messageId: "m-2", userId: "target", kind: "mention", read: 0 },
        { id: "mn-other", messageId: "m-other", userId: "target", kind: "mention", read: 0 },
      ])

      await markManyChannelMentionsReadBuilder(db, "target", [{ channelId: "ch-1", targetSeq: 1 }])

      const rows = await db
        .select({ id: communityMention.id, read: communityMention.read })
        .from(communityMention)
        .where(eq(communityMention.userId, "target"))
      const byId = new Map(rows.map((r) => [r.id, r.read]))
      expect(byId.get("mn-1")).toBe(1)
      expect(byId.get("mn-2")).toBe(0)
      expect(byId.get("mn-other")).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it("createMessage preserves author unread watermark for server/DM replies, marks reply mentions read, and creates question todos", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "alice" }, { id: "bob" }, { id: "carol" }])
      await seedServers(db, [{ id: "srv-1", ownerId: "alice" }])
      await seedServerMembers(db, [
        { id: "sm-alice", serverId: "srv-1", userId: "alice", joinedAt: "2026-01-01T00:00:00Z" },
        { id: "sm-bob", serverId: "srv-1", userId: "bob", joinedAt: "2026-01-01T00:00:00Z" },
      ])
      await seedChannels(db, [
        { id: "ch-srv", serverId: "srv-1", type: "text" },
        { id: "ch-dm", type: "dm" },
      ])
      await seedChannelMembers(db, [
        { id: "cm-dm-a", channelId: "ch-dm", userId: "alice", relation: "access" },
        { id: "cm-dm-b", channelId: "ch-dm", userId: "bob", relation: "access" },
      ])

      // Server channel: bob posts question (seq 1) and follow-up (seq 2); alice has unread seq 2
      const srvQuestion = await createMessage(db, {
        channelId: "ch-srv",
        authorId: "bob",
        authorKind: "human",
        content: "Pick one?",
        type: DECISION_CARD_MESSAGE_TYPE,
        questionAssigneeUserIds: ["alice", "bob", "carol"],
      })
      const todos = await db
        .select({ userId: communityQuestionTodo.userId })
        .from(communityQuestionTodo)
        .where(eq(communityQuestionTodo.messageId, srvQuestion.id))
      expect(todos.map((t) => t.userId).sort()).toEqual(["alice", "carol"])

      await db.insert(communityMention).values({
        id: "mn-srv-q",
        messageId: srvQuestion.id,
        userId: "alice",
        kind: "mention",
        read: 0,
      })

      await createMessage(db, {
        channelId: "ch-srv",
        authorId: "bob",
        authorKind: "human",
        content: "Unread follow-up",
      })
      await seedReadStates(db, [{ id: "rs-srv", userId: "alice", channelId: "ch-srv", lastReadSeq: 0 }])

      await createMessage(db, {
        channelId: "ch-srv",
        authorId: "alice",
        authorKind: "human",
        content: "Answering question",
        replyToId: srvQuestion.id,
        markReplyMentionRead: true,
        preserveReadStateWhenOtherUnread: { serverId: "srv-1" },
      })

      const [srvReadState] = await db
        .select({ lastReadSeq: accountChannelCursor.readSeq })
        .from(accountChannelCursor)
        .where(and(eq(accountChannelCursor.accountId, "alice"), eq(accountChannelCursor.channelId, "ch-srv")))
      expect(srvReadState?.lastReadSeq).toBe(0)

      const [replyMention] = await db
        .select({ read: communityMention.read })
        .from(communityMention)
        .where(eq(communityMention.id, "mn-srv-q"))
      expect(replyMention?.read).toBe(1)

      // DM channel (serverId: null): bob posts msg 1 (question), alice replies while caught up -> watermark advances
      const dmRoot = await createMessage(db, {
        channelId: "ch-dm",
        authorId: "bob",
        authorKind: "human",
        content: "DM prompt",
      })
      await seedReadStates(db, [{ id: "rs-dm", userId: "alice", channelId: "ch-dm", lastReadSeq: 0 }])

      const dmReply = await createMessage(db, {
        channelId: "ch-dm",
        authorId: "alice",
        authorKind: "human",
        content: "DM answer",
        replyToId: dmRoot.id,
        preserveReadStateWhenOtherUnread: {},
      })

      const [dmReadState] = await db
        .select({ lastReadSeq: accountChannelCursor.readSeq })
        .from(accountChannelCursor)
        .where(and(eq(accountChannelCursor.accountId, "alice"), eq(accountChannelCursor.channelId, "ch-dm")))
      expect(dmReadState?.lastReadSeq).toBe(dmReply.seq)

      // Verify listMessagesByChannelAndSeqPairs and listReplierUserIdsByReplyTargets
      const bySeqs = await listMessagesByChannelAndSeqPairs(db, [
        { channelId: "ch-srv", seq: 1 },
        { channelId: "ch-srv", seq: 3 },
        { channelId: "ch-srv", seq: 99 },
        { channelId: "ch-srv", seq: 0 },
      ])
      expect(bySeqs.map((m) => m.seq).sort((a, b) => a - b)).toEqual([1, 3])

      const repliers = await listReplierUserIdsByReplyTargets(db, "ch-srv", [srvQuestion.id])
      expect(repliers.get(srvQuestion.id)).toEqual(["alice"])
    } finally {
      sqlite.close()
    }
  })

  it("removeServerOverride deletes only the server-level notification override", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "u-1" }])
      await seedServers(db, [{ id: "srv-1", ownerId: "u-1" }])
      await seedServerMembers(db, [{ id: "sm-1", serverId: "srv-1", userId: "u-1", role: "owner" }])
      await seedChannels(db, [
        { id: "ch-1", serverId: "srv-1" },
        { id: "ch-2", serverId: "srv-1" },
      ])
      await db.insert(communityNotificationSetting).values([
        { id: "ns-srv", userId: "u-1", serverId: "srv-1", channelId: null, level: "mentions" },
        { id: "ns-ch", userId: "u-1", serverId: null, channelId: "ch-1", level: "none" },
      ])

      const removed = await removeServerOverride(db, {
        userId: "u-1",
        serverId: "srv-1",
        actorKind: "human",
      })
      expect(removed.setting?.id).toBe("ns-srv")
      expect(removed.readStateRevision).toBeGreaterThan(0)

      const remaining = await db
        .select({ id: communityNotificationSetting.id })
        .from(communityNotificationSetting)
        .where(eq(communityNotificationSetting.userId, "u-1"))
      expect(remaining.map((r) => r.id)).toEqual(["ns-ch"])
    } finally {
      sqlite.close()
    }
  })

  it("pinMessage and unpinMessage manage channel pins and resolveServerByNameForMember scopes by membership", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await seedUsers(db, [{ id: "member" }, { id: "outsider" }])
      await seedServers(db, [{ id: "srv-1", name: "Alook", discriminator: "5620", ownerId: "member" }])
      await seedServerMembers(db, [{ id: "sm-1", serverId: "srv-1", userId: "member" }])
      await seedChannels(db, [{ id: "ch-1", serverId: "srv-1" }])
      await seedMessages(db, [{ id: "msg-1", channelId: "ch-1", authorId: "member", seq: 1 }])

      const pinned = await pinMessage(db, { channelId: "ch-1", messageId: "msg-1", pinnedBy: "member" })
      expect(pinned.messageId).toBe("msg-1")

      const unpinned = await unpinMessage(db, { channelId: "ch-1", messageId: "msg-1" })
      expect(unpinned?.id).toBe(pinned.id)
      await expect(unpinMessage(db, { channelId: "ch-1", messageId: "msg-1" })).resolves.toBeNull()

      const resolved = await resolveServerByNameForMember(db, "member", "alook#5620")
      expect(resolved).toEqual([{ id: "srv-1", name: "Alook", discriminator: "5620" }])
      await expect(resolveServerByNameForMember(db, "outsider", "alook#5620")).resolves.toEqual([])
      await expect(resolveServerByNameForMember(db, "member", "alook")).resolves.toEqual([])
    } finally {
      sqlite.close()
    }
  })
})

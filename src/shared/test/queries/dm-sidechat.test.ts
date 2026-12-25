import { describe, expect, it } from "vitest"
import {
  AccountAttentionSnapshotSchema,
  BotCreationSubmitSchema,
  communityChannelResourceFromStorage,
  CommunityAgentInboxPullRequestSchema,
  CommunityDmReadItemSchema,
  CommunityMessageRefsSchema,
  DECISION_CARD_MESSAGE_TYPE,
  formatCanonicalRef,
  HostAgentCloneSnapshotSchema,
  ServerSetupSubmitSchema,
} from "../../src/index"
import { appendMessage } from "../../src/community/kernel/append"
import { resolveAndAuthorize } from "../../src/community/kernel/authorize"
import { discoverAccountAnchorScope } from "../../src/community/kernel/discovery"
import * as agentInbox from "../../src/db/queries/community/agent-inbox"
import * as attachment from "../../src/db/queries/community/attachment"
import * as attention from "../../src/db/queries/community/attention"
import * as batchReads from "../../src/db/queries/community/batch-reads"
import * as batchResync from "../../src/db/queries/community/batch-resync"
import * as botCreation from "../../src/db/queries/community/bot-creation"
import * as channelQueries from "../../src/db/queries/community/channel"
import * as dm from "../../src/db/queries/community/dm"
import * as inbox from "../../src/db/queries/community/inbox"
import * as notificationTarget from "../../src/db/queries/community/notification-target"
import * as readState from "../../src/db/queries/community/read-state"
import * as serverSetup from "../../src/db/queries/community/server-setup"
import { createMigratedDb } from "../helpers/migrated-db"

const NOW = "2026-01-01T00:00:00.000Z"

function seedDmFixture() {
  const { sqlite, db } = createMigratedDb()
  sqlite.exec(`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId) VALUES
      ('owner_u', 'Alice', 'alice@dm.test', 1, '${NOW}', '${NOW}', '1001', 0, NULL),
      ('human_u', 'Bob', 'bob@dm.test', 1, '${NOW}', '${NOW}', '1002', 0, NULL),
      ('stranger_u', 'Eve', 'eve@dm.test', 1, '${NOW}', '${NOW}', '1003', 0, NULL),
      ('bot_u', 'Cecilia', 'bot@dm.test', 1, '${NOW}', '${NOW}', '7971', 1, 'owner_u');
    INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at)
      VALUES ('mach_1', 'owner_u', 'Mac', 'online', '${NOW}', '${NOW}');
    INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_u', 'mach_1', 'claude-code', 1, '${NOW}');
    INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_ob', 'owner_u', 'bot_u', 'accepted', '${NOW}', '${NOW}'),
             ('fr_oh', 'owner_u', 'human_u', 'accepted', '${NOW}', '${NOW}');
    INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES
      ('dm_bot', NULL, NULL, 'dm', NULL, '${NOW}'),
      ('dm_human', NULL, NULL, 'dm', NULL, '${NOW}');
    INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
      ('cm_1', 'dm_bot', 'owner_u', 'access', '${NOW}'),
      ('cm_2', 'dm_bot', 'bot_u', 'access', '${NOW}'),
      ('cm_3', 'dm_human', 'owner_u', 'access', '${NOW}'),
      ('cm_4', 'dm_human', 'human_u', 'access', '${NOW}');
  `)
  return { sqlite, db }
}

describe("DM sidechat shared schemas, kernel, and DB queries", () => {
  it.each([
    [{ type: "thread" as const, peerSegment: "Alice#1001", rootSeq: 3 }, "/.dm/Alice#1001/#3"],
    [{ type: "thread" as const, peerSegment: "Alice#1001", rootSeq: 3, seq: 5 }, "/.dm/Alice#1001/#3#5"],
  ])("formats canonical DM thread ref %o -> %s", (scope, expected) => {
    expect(formatCanonicalRef(scope)).toBe(expected)
  })

  it("validates shared schema additions without bumping cache contract", () => {
    expect(HostAgentCloneSnapshotSchema.parse({
      id: "c1", handle: "@bot#1", purpose: "Sidechat", status: "idle", createdAt: NOW, channelId: "th_1",
    }).channelId).toBe("th_1")
    expect(CommunityAgentInboxPullRequestSchema.parse({ channelId: "th_1", excludeChannelIds: ["th_2"] })).toMatchObject({
      channelId: "th_1", excludeChannelIds: ["th_2"],
    })
    const chDm = {
      id: "dm_bot", serverId: null, categoryId: null, parentChannelId: null, parentMessageId: null,
      name: null, type: "dm" as const, topic: "", position: 0, creatorId: null, messageCount: 0,
      archived: false, postingPolicy: "everyone" as const, botDefaultPermission: "write" as const,
      defaultNotificationLevel: null, lastMessageAt: null, createdAt: NOW,
    }
    const chTh = {
      ...chDm, id: "th_1", parentChannelId: "dm_bot", parentMessageId: "m1",
      name: "Side", type: "thread" as const, creatorId: "owner_u",
    }
    const botProfile = {
      id: "bot_u", name: "Cecilia", discriminator: "7971",
      avatar: null, avatarVersion: 0, isBot: true, ownerUserId: "owner_u",
    }
    expect(CommunityDmReadItemSchema.parse({
      id: "dm_bot", userId: "bot_u", channel: chDm, profile: botProfile,
      memberships: [
        {
          memberId: "cm_1", channelId: "dm_bot", userId: "owner_u",
          relation: "access" as const, source: "explicit" as const, isCreator: false, role: "member",
        },
        {
          memberId: "cm_2", channelId: "dm_bot", userId: "bot_u",
          relation: "access" as const, source: "explicit" as const, isCreator: false, role: "member",
        },
      ],
      preview: "", activityAt: NOW, unread: false, hasSidechats: true,
    }).hasSidechats).toBe(true)
    expect(BotCreationSubmitSchema.parse({
      requestId: "r1", targetChannelId: "th_1",
      bots: [{ name: "B", machineId: "mach_1", backendId: "claude-code", reason: "help" }],
    }).targetChannelId).toBe("th_1")
    expect(ServerSetupSubmitSchema.parse({
      requestId: "r2", name: "SideLab", reason: "lab", targetChannelId: "th_1",
    }).targetChannelId).toBe("th_1")
    expect(CommunityMessageRefsSchema.parse({
      servers: [], channels: [chDm, chTh], messages: [], resolvedRefs: [],
    }).channels).toHaveLength(2)
  })

  it("covers append, authz, readability, attachments, notices, attention, inbox, read-state, and approval targeting", async () => {
    const { sqlite, db } = seedDmFixture()
    const opener = await appendMessage(db, {
      channelId: "dm_bot", authorId: "bot_u", content: "Side 1", type: "system", advanceAuthorRead: false,
      forumThread: { id: "th_active", serverId: null, name: "Side 1", creatorId: "owner_u", participantIds: ["owner_u", "bot_u"] },
    })
    expect(opener.message.seq).toBe(1)
    const archivedOpener = await appendMessage(db, {
      channelId: "dm_human", authorId: "owner_u", content: "Old", type: "system", advanceAuthorRead: false,
      forumThread: { id: "th_arch", serverId: null, name: "Old", creatorId: "owner_u", participantIds: ["owner_u", "human_u"] },
    })
    expect(archivedOpener.message.seq).toBe(1)
    sqlite.exec("UPDATE community_channel SET archived = 1 WHERE id = 'th_arch'")
    // Zero ghost unread on parent DM from system thread opener.
    const parentRow = sqlite
      .prepare("SELECT last_visible_seq, last_message_at FROM community_channel WHERE id = 'dm_bot'")
      .get() as Record<string, unknown>
    expect(parentRow.last_visible_seq).toBe(0)
    expect(parentRow.last_message_at).toBeNull()

    expect(await dm.listDmIdsWithSidechats(db, [])).toEqual(new Set())
    expect(await dm.listDmIdsWithSidechats(db, ["dm_bot", "dm_human"])).toEqual(new Set(["dm_bot"]))

    const targetCases: Array<[string | undefined, string | null]> = [
      [undefined, "dm_bot"], ["dm_bot", "dm_bot"], ["th_active", "th_active"], ["th_arch", null], ["dm_human", null],
    ]
    for (const [targetId, expected] of targetCases) {
      expect(await dm.resolveOwnerDmOrThreadTarget(db, "owner_u", "bot_u", targetId)).toBe(expected)
    }

    // AuthZ by id & ref (owner canManage=true, bot canManage=false, missing seq 404, stranger 404/403).
    const ownerById = await resolveAndAuthorize(db, {
      kind: "channel_id", channelId: "th_active", accountId: "owner_u", includeCommunicationChecks: true,
    })
    expect(ownerById.ok && ownerById.resolved.canManage).toBe(true)
    const botByRef = await resolveAndAuthorize(db, {
      kind: "ref", ref: "/.dm/Alice#1001/#1", accountId: "bot_u", includeCommunicationChecks: true,
    })
    expect(botByRef.ok && !botByRef.resolved.canManage && botByRef.resolved.canonicalRef === "/.dm/Alice#1001/#1").toBe(true)
    const missingRef = await resolveAndAuthorize(db, { kind: "ref", ref: "/.dm/Alice#1001/#999", accountId: "bot_u" })
    expect(missingRef.ok).toBe(false)
    const strangerById = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "th_active", accountId: "stranger_u" })
    expect(strangerById.ok).toBe(false)

    // Discovery, readable SQL, batch-resync, batch-reads, notice refs, inbox openers, push target.
    const disc = await discoverAccountAnchorScope(db, "bot_u")
    expect(disc.anchorChannelIds).toContain("dm_bot")
    const thRow = (await channelQueries.listReadableMessageChannelsForUser(db, "bot_u", ["th_active", "dm_human"]))
    expect(thRow.map((c) => c.id)).toEqual(["th_active"])
    const scopesByBot = await batchResync.listAccessVisibleAnchorScopesForUsers(db, ["bot_u"])
    expect(scopesByBot.get("bot_u")?.anchorChannelIds).toContain("dm_bot")
    expect((await batchReads.resolveChannelRefsBatch(db, "bot_u", thRow)).get("th_active")).toBe("/.dm/Alice#1001/#1")
    expect(await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "th_active" }, "bot_u")).toBe("/.dm/Alice#1001/#1")
    expect(
      await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "th_active", channel: thRow[0]! }, "bot_u"),
    ).toBe("/.dm/Alice#1001/#1")
    expect(await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "th_active", channel: thRow[0]! }, undefined)).toBeNull()
    expect((await inbox.buildThreadOpenersByChildIdsQuery(db, "bot_u", ["th_active"])).map((r) => r.parentChannelId)).toEqual(["dm_bot"])

    // Attachment readability in DM child thread + post unassigned decision card + human message with mention.
    const m2 = await appendMessage(db, {
      channelId: "th_active", authorId: "bot_u", content: "approve?", type: DECISION_CARD_MESSAGE_TYPE,
      questionAssigneeUserIds: ["owner_u"],
      embeds: JSON.stringify([{
        kind: "decision_card", version: 1, summary: "Ship?", assignees: [],
        questions: [{
          id: "q1", question: "Ship?", multiSelect: false, allowOther: false,
          options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        }],
      }]),
    })
    const m1 = await appendMessage(db, {
      channelId: "th_active", authorId: "owner_u", content: "hello @Cecilia#7971",
      mentions: [{ userId: "bot_u", kind: "mention" }],
      advanceAuthorRead: false,
    })
    expect(m2.message.seq).toBe(1)
    expect(m1.message.seq).toBe(2)
    const msgId = m1.message.id
    expect((await notificationTarget.getPushNotificationTarget(db, msgId))?.conversationKind).toBe("dm")
    await attachment.createAttachment(db, {
      id: "att_1", uploaderId: "owner_u", filename: "a.txt",
      contentType: "text/plain", size: 4, r2Key: "k/a.txt", createdAt: NOW,
    })
    sqlite.exec(`INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('${msgId}', 'att_1', 0)`)
    expect((await attachment.getReadableAttachmentById(db, "att_1", "bot_u"))?.id).toBe("att_1")
    expect(await attachment.getReadableAttachmentById(db, "att_1", "stranger_u")).toBeNull()

    // Attention projection includes parent DM summary + unread DM child thread + unassigned question -> schema valid!
    const attn = await attention.getAccountAttentionProjectionWithChannels(db, "owner_u")
    expect(attn.projection.included.dms.some((d) => d.id === "dm_bot")).toBe(true)
    expect(attn.projection.included.channels.some((c) => c.id === "th_active")).toBe(true)
    expect(attn.projection.items.some((i) => i.kind === "question" && i.scopeId === "th_active")).toBe(true)
    const snapRes = AccountAttentionSnapshotSchema.parse({
      ...attn.projection,
      resources: {
        viewerId: "owner_u", servers: [], serverMemberships: [],
        dmPeers: [{ channelId: "dm_bot", userId: "bot_u" }],
        memberships: [
          { channelId: "dm_bot", userId: "owner_u", relation: "access", source: "explicit" },
          { channelId: "th_active", userId: "owner_u", relation: "access", source: "explicit" },
        ],
        channels: [
          communityChannelResourceFromStorage((await channelQueries.listReadableMessageChannelsForUser(db, "owner_u", ["dm_bot"]))[0]!),
          communityChannelResourceFromStorage(thRow[0]!),
        ],
        profiles: attn.projection.included.profiles.map((p) => ({
          id: p.userId, name: p.name, discriminator: p.discriminator, avatar: null, avatarVersion: 0,
        })),
        messages: attn.projection.included.messages.map((m) => ({
          id: m.id, channelId: m.channelId, authorId: m.authorId ?? "bot_u", content: m.content, type: m.type, seq: m.seq,
          replyToId: null, clientNonce: null, editedAt: null, deletedAt: null, createdAt: m.createdAt,
          embeds: [], attachments: [], reactions: [],
        })),
      },
    })
    expect(snapRes.scopes.some((s) => s.channelId === "th_active")).toBe(true)

    // Agent inbox discovery + unread delivery + batch-resync + bot attention + markAllDmsRead.
    const pulled = await agentInbox.discoverAgentInboxPull(db, "bot_u")
    expect(pulled.allIds).toContain("th_active")
    expect(pulled.prefetchedScopeRefs.get("th_active")?.ref).toBe("/.dm/Alice#1001/#1")
    const unreadMsgs = await agentInbox.listUnreadMessagesForAgent(db, "bot_u", { max: 10 })
    expect((await agentInbox.toAgentMessages(db, unreadMsgs, "bot_u"))[0]?.channel).toBe("/.dm/Alice#1001/#1")
    const emptySettings = { byChannelId: new Map(), byServerId: new Map() }
    const latestUnread = await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_u"], scopesByBot, new Map([["bot_u", emptySettings]]))
    expect(latestUnread.get("bot_u")?.messageId).toBe(msgId)
    const botAttn = await attention.getAccountAttentionProjectionWithChannels(db, "bot_u")
    expect(botAttn.projection.included.dms.some((d) => d.id === "dm_bot")).toBe(true)
    expect(await inbox.listEligibleUnreadDms(db, "bot_u", { dmChannelIds: ["dm_bot"], settings: emptySettings })).toEqual([])
    await readState.markAllDmsRead(db, "owner_u")
    const afterRead = await attention.getAccountAttentionProjectionWithChannels(db, "owner_u")
    expect(afterRead.projection.scopes.some((s) => s.channelId === "th_active")).toBe(false)

    // Approval card DB routing: valid DM child thread succeeds, invalid target throws 403 INVALID_TARGET_CHANNEL.
    const runtimesJson = JSON.stringify([{ id: "claude-code", label: "Claude", available: true, models: [] }])
    sqlite.prepare("UPDATE community_machine SET available_runtimes = ? WHERE id = 'mach_1'").run(runtimesJson)
    const bc = await botCreation.submitCreationRequest(db, "owner_u", "bot_u", {
      requestId: "bc_1", targetChannelId: "th_active",
      bots: [{ name: "Helper", machineId: "mach_1", backendId: "claude-code", reason: "help" }],
    })
    expect(bc.row.channelId).toBe("th_active")
    await expect(botCreation.submitCreationRequest(db, "owner_u", "bot_u", {
      requestId: "bc_2", targetChannelId: "dm_human",
      bots: [{ name: "Bad", machineId: "mach_1", backendId: "claude-code", reason: "bad" }],
    })).rejects.toMatchObject({ code: "INVALID_TARGET_CHANNEL", status: 403 })

    const ss = await serverSetup.submitServerSetupRequest(db, "owner_u", "bot_u", {
      requestId: "ss_1", targetChannelId: "th_active", name: "Lab", reason: "lab",
    })
    expect(ss.row.channelId).toBe("th_active")
    await expect(serverSetup.submitServerSetupRequest(db, "owner_u", "bot_u", {
      requestId: "ss_2", targetChannelId: "dm_human", name: "Bad", reason: "bad",
    })).rejects.toMatchObject({ code: "INVALID_TARGET_CHANNEL", status: 403 })

    // Blocked friendship denies DM child thread access + attachment readability.
    sqlite.exec("UPDATE community_friendship SET status = 'blocked' WHERE id = 'fr_ob'")
    const blockedAuth = await resolveAndAuthorize(db, {
      kind: "channel_id", channelId: "th_active", accountId: "bot_u", includeCommunicationChecks: true,
    })
    expect(blockedAuth.ok).toBe(false)
    expect(await attachment.getReadableAttachmentById(db, "att_1", "bot_u")).toBeNull()
    expect(await channelQueries.listReadableMessageChannelsForUser(db, "bot_u", ["th_active"])).toEqual([])
    sqlite.close()
  })
})

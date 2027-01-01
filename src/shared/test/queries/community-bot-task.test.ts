import { afterEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { banUserFromServer } from "../../src/db/queries/community/ban"
import { softDeleteBot } from "../../src/db/queries/community/bot"
import {
  appendBotTaskEvent,
  appendBotTaskEventsBatch,
  batchUpdateBotMarksBlockedByCas,
  BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE,
  getOwnerBotTaskDetailData,
  getOwnerBotTaskDetailPreflight,
  getTaskAutoUnblockContext,
  hasOwnerBotTasks,
  listOwnerBotTaskData,
} from "../../src/db/queries/community/bot-task"
import { evaluateKernelMessageSurfaceAccess } from "../../src/community/permissions"
import { deleteChannelMemberAndChildParticipants } from "../../src/db/queries/community/channel"
import { cleanupDroppedPermissionState } from "../../src/db/queries/community/channel-permission-cleanup"
import { removeMemberAndOwnerBots } from "../../src/db/queries/community/member"
import {
  getMessageMark,
  getMessageMarkWithBlockedByHandles,
  listOtherBotMarks,
  markMessage,
  unmarkMessage,
} from "../../src/db/queries/community/mark"
import { getUsersByHandlesInternal } from "../../src/db/queries/user"
import { getMessageIdentityByChannelAndSeq } from "../../src/db/queries/community/message"
import { softDeleteMessage } from "../../src/db/queries/community/message-delete"
import { createMigratedDb } from "../helpers/migrated-db"

describe("communityBotTask queries (migrated SQLite + EQP + soft-delete)", () => {
  const handles: Array<ReturnType<typeof createMigratedDb>> = []

  afterEach(() => {
    for (const h of handles.splice(0)) h.sqlite.close()
  })

  function seedFixture(options?: Parameters<typeof createMigratedDb>[0]) {
    const store = createMigratedDb(options)
    handles.push(store)
    const { sqlite, db } = store
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?, ?)")
      .run("u_owner", "owner@test.dev", "Owner", "0001", 0, null)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?, ?)")
      .run("u_other", "other@test.dev", "Other", "0002", 0, null)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?, ?)")
      .run("b_alli", "alli@bot.dev", "Alli", "6011", 1, "u_owner")
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?, ?)")
      .run("b_sam", "sam@bot.dev", "Sam", "6012", 1, "u_owner")
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES (?, ?, '', ?, ?, ?)")
      .run("srv_1", "Alook", "u_owner", t0, "5620")
    for (const uid of ["u_owner", "b_alli", "b_sam"]) {
      sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)")
        .run(`sm_${uid}`, "srv_1", uid, t0)
    }
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ch_pub", "srv_1", "general", "text", null, null, t0)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ch_priv", "srv_1", "secret", "text", null, null, t0)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_pub", "u_owner", "Ship task board", t0, "ch_pub", 1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_done", "u_owner", "Already completed", t0, "ch_pub", 2)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_priv", "u_other", "Owner cannot see this", t0, "ch_priv", 1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("th_pub", "srv_1", "Side thread", "thread", "ch_pub", "m_pub", t0)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_reply", "u_owner", "Direct reply", "m_pub", "2026-12-20T01:00:00.000Z", "ch_pub", 3)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_msg", "b_alli", "Thread reply", "2026-12-20T01:05:00.000Z", "th_pub", 1)
    return { sqlite, db: db as unknown as Database }
  }

  it("handles empty scopes, blocked mark transitions, other-bot blocked visibility, multi-bot partial completion, and thread inheritance", async () => {
    const { sqlite, db } = seedFixture()

    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli", "b_sam"], "2026-12-15T00:00:00.000Z")).toBe(false)
    expect(await listOwnerBotTaskData(db, { ownerUserId: "u_owner", botIds: [], visibleAnchorChannelIds: ["ch_pub"], doneSinceIso: "2026-12-15T00:00:00.000Z" }))
      .toEqual({ activeMarks: [], recentDoneEvents: [] })
    expect(await getOwnerBotTaskDetailData(db, { botIds: [], messageId: "m_pub", channelId: "ch_pub" }))
      .toEqual({
        activeMarks: [],
        doneEvents: [],
        events: [],
        hasMoreEvents: false,
        directReplies: [],
        threadReplies: [],
        hasMoreThreadReplies: false,
        threadChannelId: null,
        threadArchived: false,
        sourceHasAttachments: false,
        sourceAttachments: [],
        sourceReplyTo: null,
      })

    // Mark -> unmark -> re-mark (re-open) + side-thread mark inheritance (th_pub inherits anchor ch_pub; owner-authored thread msg)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_owner", "u_owner", "Owner thread request", "2026-12-20T01:06:00.000Z", "th_pub", 2)
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "First pass" })
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")).toBe(true)
    await unmarkMessage(db, { userId: "b_alli", messageId: "m_pub" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Investigating" })
    await markMessage(db, { userId: "b_alli", channelId: "th_pub", messageId: "m_thread_owner", note: "Thread task" })
    // Non-owner message (m_thread_msg authored by b_alli) with running mark is excluded from Tasks
    await markMessage(db, { userId: "b_alli", channelId: "th_pub", messageId: "m_thread_msg", note: "Bot chatter" })
    expect((await getMessageMark(db, "b_alli", "m_pub"))?.blocked).toBe(false)
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Blocked on decision", blocked: true, following: false, blockedBy: ["u_owner"] })
    expect((await getMessageMark(db, "b_alli", "m_pub"))).toMatchObject({ blocked: true, blockedBy: ["u_owner"], following: false, note: "Blocked on decision" })
    expect(await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", blocked: true, blockedBy: ["u_owner"] })).toBeNull()

    // Other bot sees blocked: true and resolved blockedBy handle in listOtherBotMarks
    const peerMarks = await listOtherBotMarks(db, "b_sam", ["m_pub"])
    expect(peerMarks.get("m_pub")).toEqual([expect.objectContaining({ handle: "@Alli#6011", blocked: true, blockedBy: ["@Owner#0001"], note: "Blocked on decision" })])

    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub", kind: "blocked", note: "Blocked on decision", blockedBy: ["u_owner"], createdAt: "2026-12-20T00:10:00.000Z" })

    // Second bot finishes m_pub while b_alli remains active
    await markMessage(db, { userId: "b_sam", channelId: "ch_pub", messageId: "m_pub", note: "Checks done" })
    await unmarkMessage(db, { userId: "b_sam", messageId: "m_pub" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_pub", kind: "done", note: "Checks done", createdAt: "2026-12-20T00:15:00.000Z" })

    // Fully completed task m_done + hidden channel task m_priv
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_done", kind: "done", note: "Shipped", createdAt: "2026-12-20T00:20:00.000Z" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_priv", messageId: "m_priv", note: "Secret note" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_priv", messageId: "m_priv", kind: "done", note: "Secret done", createdAt: "2026-12-20T00:25:00.000Z" })

    const overview = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner", botIds: ["b_alli", "b_sam"], visibleAnchorChannelIds: ["ch_pub"], doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(overview.activeMarks.map((r) => [r.botId, r.messageId, r.blocked]).sort()).toEqual([["b_alli", "m_pub", 1], ["b_alli", "m_thread_owner", 0]])
    expect(overview.recentDoneEvents.map((r) => [r.botId, r.messageId])).toEqual([["b_sam", "m_done"], ["b_sam", "m_pub"]])
    expect(overview.activeMarks.some((r) => r.messageId === "m_priv" || r.messageId === "m_thread_msg")).toBe(false)
    expect(overview.recentDoneEvents.some((r) => r.messageId === "m_priv")).toBe(false)

    // Deep multi-turn reply chain: m_pub -> m_reply -> m_reply_2 -> m_reply_3 -> m_reply_4,
    // plus soft-deleted intermediate m_reply_deleted -> m_reply_after_deleted (deleted intermediate MUST NOT sever descendant, and deleted row itself is NEVER returned)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_reply_2", "b_alli", "Bot A reply to user reply", "m_reply", "2026-12-20T01:02:00.000Z", "ch_pub", 4)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_reply_3", "u_owner", "User follow-up", "m_reply_2", "2026-12-20T01:03:00.000Z", "ch_pub", 5)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_reply_4", "b_sam", "Bot B follow-up", "m_reply_3", "2026-12-20T01:04:00.000Z", "ch_pub", 6)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, deleted_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?, ?)")
      .run("m_reply_deleted", "b_sam", "Deleted intermediate", "m_reply_2", "2026-12-20T01:04:30.000Z", "2026-12-20T01:04:40.000Z", "ch_pub", 7)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_reply_after_deleted", "u_owner", "Descendant after deleted", "m_reply_deleted", "2026-12-20T01:04:50.000Z", "ch_pub", 8)

    // Bug #4 & P1-1 EQP: single-RTT WITH RECURSIVE reply-chain with path cycle guard uses idx_message_channel_reply_seq
    // with 0 SCAN on community_message/user and 0 TEMP B-TREE (synced to depth < 50 / LIMIT 500)
    const repliesEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT cm.id, u.name
      FROM (
        WITH RECURSIVE reply_chain(id, depth, path) AS (
          SELECT cm.id, 1, '|' || 'm_pub' || '|' || cm.id || '|'
          FROM community_message cm
          WHERE cm.channel_id = 'ch_pub'
            AND cm.reply_to_id IS NOT NULL
            AND cm.reply_to_id = 'm_pub'
          UNION ALL
          SELECT cm.id, rc.depth + 1, rc.path || cm.id || '|'
          FROM reply_chain rc
          CROSS JOIN community_message cm
            ON cm.channel_id = 'ch_pub'
           AND cm.reply_to_id IS NOT NULL
           AND cm.reply_to_id = rc.id
          WHERE rc.depth < 50
            AND INSTR(rc.path, '|' || cm.id || '|') = 0
          LIMIT 500
        )
        SELECT id FROM reply_chain
      ) AS rc
      CROSS JOIN community_message cm
      INNER JOIN user u ON cm.author_id = u.id
      WHERE cm.id = rc.id AND cm.deleted_at IS NULL
    `).all() as Array<{ detail: string }>
    expect(repliesEqp.some((r) => r.detail.includes("idx_message_channel_reply_seq"))).toBe(true)
    expect(repliesEqp.some((r) => /\bSCAN (?:cm|community_message|u|user)\b/.test(r.detail))).toBe(false)
    expect(repliesEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // #9114 EQP: listOtherBotMarks batched blocker handle lookup via json_each uses PK autoindex (0 SCAN, 0 TEMP B-TREE)
    const blockerLookupEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, name, discriminator FROM user
      WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each('["u_owner","b_alli"]'))
        AND deletedAt IS NULL
    `).all() as Array<{ detail: string }>
    expect(blockerLookupEqp.some((r) => r.detail.includes("SEARCH user USING INDEX sqlite_autoindex_user_1"))).toBe(true)
    expect(blockerLookupEqp.some((r) => /\bSCAN user\b/.test(r.detail))).toBe(false)
    expect(blockerLookupEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // P1-1 EQP + behavior: getUsersByHandlesInternal seeks partial unique index idx_user_name_discriminator (0 SCAN, 0 TEMP B-TREE)
    const handleLookupEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, name, discriminator, ownerUserId FROM user
      WHERE name = 'owner' COLLATE NOCASE AND discriminator = '0001' AND deletedAt IS NULL
      LIMIT 1
    `).all() as Array<{ detail: string }>
    expect(handleLookupEqp.some((r) => r.detail.includes("idx_user_name_discriminator"))).toBe(true)
    expect(handleLookupEqp.some((r) => /\bSCAN user\b/.test(r.detail))).toBe(false)
    expect(handleLookupEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    const resolvedHandles = await getUsersByHandlesInternal(db, [
      { name: "OWNER", discriminator: "0001" },
      { name: "Alli", discriminator: "6011" },
      { name: "ghost", discriminator: "9999" },
    ])
    expect(resolvedHandles).toEqual([
      { id: "u_owner", name: "Owner", discriminator: "0001", ownerUserId: null },
      { id: "b_alli", name: "Alli", discriminator: "6011", ownerUserId: "u_owner" },
      null,
    ])

    // P1-2: getMessageMarkWithBlockedByHandles hydrates active blockedBy handles in 1 single query (skipping deleted users)
    const markWithHandles = await getMessageMarkWithBlockedByHandles(db, "b_alli", "m_pub")
    expect(markWithHandles).toMatchObject({
      blocked: true,
      blockedBy: ["u_owner"],
      blockedByHandles: ["@Owner#0001"],
    })
    expect(await getMessageMarkWithBlockedByHandles(db, "b_alli", "m_nonexistent")).toBeNull()

    // P1-1: Reply cycle m_pub -> m_cyc_b -> m_cyc_c -> m_pub terminates cleanly via INSTR path guard without exhausting 500-row cap
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_cyc_b", "b_alli", "Cycle B", "m_pub", "2026-12-20T01:04:51.000Z", "ch_pub", 9)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, reply_to_id, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?, ?)")
      .run("m_cyc_c", "b_sam", "Cycle C", "m_cyc_b", "2026-12-20T01:04:52.000Z", "ch_pub", 10)
    sqlite.prepare("UPDATE community_message SET reply_to_id = 'm_cyc_c' WHERE id = 'm_pub'").run()
    const cycleCheck = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli"], messageId: "m_pub", channelId: "ch_pub" })
    expect(cycleCheck.directReplies.some((r) => r.id === "m_cyc_b")).toBe(true)
    expect(cycleCheck.directReplies.some((r) => r.id === "m_cyc_c")).toBe(true)
    expect(cycleCheck.events.map((e) => e.botId)).toEqual(["b_alli"])
    sqlite.prepare("UPDATE community_message SET reply_to_id = NULL WHERE id = 'm_pub'").run()
    sqlite.prepare("DELETE FROM community_message WHERE id IN ('m_cyc_b', 'm_cyc_c')").run()

    // P2-2: doneEvents filters strictly to active uniqueBotIds even when ownerUserId matches an unbound/excluded bot
    const nonOwnerProbe = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli"], messageId: "m_done", channelId: "ch_pub" })
    expect(nonOwnerProbe.doneEvents).toEqual([])
    const unboundOwnedBotProbe = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      messageId: "m_done",
      channelId: "ch_pub",
    })
    expect(unboundOwnedBotProbe.doneEvents).toEqual([])

    // Verify doneEvents EQP (0 SCAN, 0 TEMP B-TREE)
    const doneEventsEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, bot_id, note, created_at
      FROM community_bot_task_event
      WHERE message_id = 'm_pub' AND kind = 'done'
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    `).all() as Array<{ detail: string }>
    expect(doneEventsEqp.some((r) => r.detail.includes("idx_bot_task_event_done_message_created"))).toBe(true)
    expect(doneEventsEqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(doneEventsEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // Detail with multi-turn reply chain + deleted intermediate bridge + side thread (m_pub) and without thread (m_done)
    const detail = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli", "b_sam"], messageId: "m_pub", channelId: "ch_pub" })
    expect(detail.activeMarks).toHaveLength(1)
    expect(detail.activeMarks[0]).toMatchObject({ botId: "b_alli", blockedBy: '["u_owner"]' })
    expect(detail.events.map((e) => [e.botId, e.kind])).toEqual([["b_alli", "blocked"], ["b_sam", "done"]])
    expect(detail.events[0]).toMatchObject({ botId: "b_alli", blockedBy: '["u_owner"]' })
    expect(detail.directReplies.map((r) => r.id).sort()).toEqual(["m_reply", "m_reply_2", "m_reply_3", "m_reply_4", "m_reply_after_deleted"])
    expect(detail.directReplies.some((r) => r.id === "m_reply_deleted")).toBe(false)
    expect(detail.directReplies.every((r) => r.hasAttachments === false)).toBe(true)
    expect(detail.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg", "m_thread_owner"])
    expect(detail.threadReplies[0]?.hasAttachments).toBe(false)
    expect(detail.threadChannelId).toBe("th_pub")
    expect(detail.sourceHasAttachments).toBe(false)

    // Attachment rows are returned ordered by position (SQL uq_message_attachment_position, 0 JS sort)
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("att_src_1", "u_owner", "k/src1.png", "src1.png", "2026-12-20T01:00:00.000Z")
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("att_src", "u_owner", "k/src.png", "src.png", "2026-12-20T01:01:00.000Z")
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 1)")
      .run("m_pub", "att_src_1")
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)")
      .run("m_pub", "att_src")
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)")
      .run("m_thread_msg", "att_src")
    const detailWithAtt = await getOwnerBotTaskDetailData(db, {
      botIds: ["b_alli", "b_sam"],
      messageId: "m_pub",
      channelId: "ch_pub",
    })
    expect(detailWithAtt.sourceHasAttachments).toBe(true)
    expect(detailWithAtt.sourceAttachments).toEqual([
      expect.objectContaining({
        id: "att_src",
        messageId: "m_pub",
        targetId: "ch_pub",
        filename: "src.png",
        r2Key: "k/src.png",
      }),
      expect.objectContaining({
        id: "att_src_1",
        messageId: "m_pub",
        targetId: "ch_pub",
        filename: "src1.png",
        r2Key: "k/src1.png",
      }),
    ])
    expect(detailWithAtt.sourceReplyTo).toBeNull()
    expect(detailWithAtt.threadReplies.find((r) => r.id === "m_thread_msg")?.hasAttachments).toBe(true)
    expect(detailWithAtt.directReplies.every((r) => r.hasAttachments === false)).toBe(true)

    const detailWithSourceReply = await getOwnerBotTaskDetailData(db, {
      botIds: ["b_alli", "b_sam"],
      messageId: "m_reply",
      channelId: "ch_pub",
      sourceReplyToId: "m_pub",
    })
    expect(detailWithSourceReply.sourceReplyTo).toEqual({
      id: "m_pub",
      channelId: "ch_pub",
      authorId: "u_owner",
      content: "Ship task board",
      authorName: "Owner",
    })
    // Soft-deleted sourceReplyToId is filtered out directly in SQL
    const detailWithDeletedSourceReply = await getOwnerBotTaskDetailData(db, {
      botIds: ["b_alli", "b_sam"],
      messageId: "m_reply_after_deleted",
      channelId: "ch_pub",
      sourceReplyToId: "m_reply_deleted",
    })
    expect(detailWithDeletedSourceReply.sourceReplyTo).toBeNull()

    const doneDetail = await getOwnerBotTaskDetailData(db, { botIds: ["b_sam"], messageId: "m_done", channelId: "ch_pub" })
    expect(doneDetail.threadReplies).toEqual([])
    expect(doneDetail.threadChannelId).toBeNull()
    expect(doneDetail.sourceHasAttachments).toBe(false)

    // Newest-first cursor pagination EQP + real multi-page read on events & folded scalar-subquery thread replies (0 SCAN, 0 full TEMP B-TREE)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_msg_2", "u_owner", "Thread reply 2", "2026-12-20T01:07:00.000Z", "th_pub", 3)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_msg_3", "b_alli", "Thread reply 3", "2026-12-20T01:08:00.000Z", "th_pub", 4)
    const threadPageEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT cm.id, cma.message_id AS has_attachments
      FROM community_message cm
      INNER JOIN user u ON cm.author_id = u.id
      LEFT JOIN community_message_attachment cma ON cma.message_id = cm.id AND cma.position = 0
      WHERE cm.channel_id = (
        SELECT id FROM community_channel
        WHERE parent_channel_id = 'ch_pub' AND parent_message_id IS NOT NULL AND parent_message_id = 'm_pub' AND type = 'thread'
        LIMIT 1
      )
        AND cm.deleted_at IS NULL
        AND cm.created_at <= '2026-12-20T01:08:00.000Z'
      ORDER BY cm.created_at DESC, cm.id DESC
      LIMIT 3
    `).all() as Array<{ detail: string }>
    expect(threadPageEqp.some((r) => r.detail.includes("idx_message_channel_created"))).toBe(true)
    expect(threadPageEqp.some((r) => r.detail.includes("SEARCH cma USING COVERING INDEX") && r.detail.includes("message_id=? AND position=?"))).toBe(true)
    expect(threadPageEqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(threadPageEqp.some((r) => r.detail.includes("TEMP B-TREE") && !r.detail.includes("LAST TERM OF ORDER BY"))).toBe(false)

    const eventPageEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id FROM community_bot_task_event
      WHERE message_id = 'm_pub' AND created_at <= '2026-12-20T00:15:00.000Z'
      ORDER BY created_at DESC, id DESC
      LIMIT 3
    `).all() as Array<{ detail: string }>
    expect(eventPageEqp.some((r) => r.detail.includes("idx_bot_task_event_message_created"))).toBe(true)
    expect(eventPageEqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(eventPageEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    const page1 = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli", "b_sam"], messageId: "m_pub", channelId: "ch_pub", limit: 2 })
    expect(page1.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg_2", "m_thread_msg_3"])
    expect(page1.hasMoreThreadReplies).toBe(true)
    const page2 = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      messageId: "m_pub",
      channelId: "ch_pub",
      limit: 2,
      before: { createdAt: "2026-12-20T01:07:00.000Z", id: "m_thread_msg_2" },
    })
    expect(page2.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg", "m_thread_owner"])
    expect(page2.hasMoreThreadReplies).toBe(false)
    expect(page2.doneEvents.map((e) => e.botId)).toEqual(["b_sam"])
    expect(page2.events.map((e) => e.botId)).toEqual(["b_alli", "b_sam"])

    // includeDoneEvents=false skips doneEvents for non-owner blockedBy-owner detail views
    const skipDoneDetail = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      messageId: "m_pub",
      channelId: "ch_pub",
      includeDoneEvents: false,
    })
    expect(skipDoneDetail.doneEvents).toEqual([])
  })

  it("returns the 100 most recent events chronologically (P1-3), automatically caps at 50/bot, and cleans up on soft-deletes", async () => {
    const { sqlite, db } = seedFixture()
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, ?, ?)")
      .run("b_alex", "alex@bot.dev", "Alex", "6013", 1, "u_owner")

    // Seed 110 total events across 3 bots on m_pub so newest 100 (10..109) must be returned in ascending order
    const bots = ["b_alli", "b_sam", "b_alex"] as const
    for (let i = 0; i < 110; i++) {
      await appendBotTaskEvent(db, {
        ownerUserId: "u_owner", botId: bots[i % 3]!, channelId: "ch_pub", messageId: "m_pub", kind: "progress",
        note: `Step ${i}`,
        createdAt: `2026-12-20T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      })
    }
    const recentDetail = await getOwnerBotTaskDetailData(db, { botIds: [...bots], messageId: "m_pub", channelId: "ch_pub", limit: 100 })
    expect(recentDetail.events).toHaveLength(100)
    expect(recentDetail.events[0]!.note).toBe("Step 10")
    expect(recentDetail.events[99]!.note).toBe("Step 109")

    // Exceed 50 events for a single bot (b_alli) -> terminal 'done' AUTOMATICALLY prunes to newest 50 (zero manual pruneBotTaskEvents call)
    for (let i = 0; i < BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE + 10; i++) {
      await appendBotTaskEvent(db, {
        ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub",
        kind: i === BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE + 9 ? "done" : "progress",
        note: `Extra ${i}`, createdAt: `2026-12-20T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      })
    }
    const kept = sqlite.prepare("SELECT note FROM community_bot_task_event WHERE bot_id = 'b_alli' AND message_id = 'm_pub' ORDER BY created_at ASC").all() as Array<{ note: string }>
    expect(kept).toHaveLength(BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE)
    expect(kept[kept.length - 1]!.note).toBe(`Extra ${BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE + 9}`)

    // softDeleteMessage clears events for m_pub
    await softDeleteMessage(db, { messageId: "m_pub", channelId: "ch_pub" })
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE message_id = 'm_pub'").get() as { c: number }).c).toBe(0)

    // softDeleteBot clears both active marks and task events for b_sam
    await markMessage(db, { userId: "b_sam", channelId: "ch_pub", messageId: "m_done", note: "Re-opened" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_done", kind: "marked", note: "Re-opened" })
    expect(await softDeleteBot(db, "b_sam", "u_owner")).toBe(true)
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_message_mark WHERE user_id = 'b_sam'").get() as { c: number }).c).toBe(0)
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE bot_id = 'b_sam'").get() as { c: number }).c).toBe(0)

    // Hard-delete FK cascade on community_message cleans community_bot_task_event
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_done", kind: "done", note: "Cascade test" })
    sqlite.prepare("DELETE FROM community_message WHERE id = 'm_done'").run()
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE message_id = 'm_done'").get() as { c: number }).c).toBe(0)
  })

  it("cleans community_bot_task_event on private-channel leave with extra bots (P1-2), server ban (P1-3), and dropped permissions (P1-3)", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)")
      .run("cm_owner_priv", "ch_priv", "u_owner", t0)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)")
      .run("cm_other_priv", "ch_priv", "u_other", t0)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)")
      .run("cm_alli_priv", "ch_priv", "b_alli", t0)

    const countEvents = (channelId: string, botId: string) =>
      (sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE channel_id = ? AND bot_id = ?").get(channelId, botId) as { c: number }).c

    // P1-2: deleteChannelMemberAndChildParticipants with extraBotUserIds deletes bot task events BEFORE removing access
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_priv", messageId: "m_priv", kind: "done", note: "Private task" })
    expect(countEvents("ch_priv", "b_alli")).toBe(1)
    const left = await deleteChannelMemberAndChildParticipants(db, "ch_priv", "u_owner", { extraBotUserIds: ["b_alli"], requireSurvivingHuman: false })
    expect(left.status).toBe("removed")
    expect(countEvents("ch_priv", "b_alli")).toBe(0)

    // P1-3 (channel-permission-cleanup): cleanupDroppedPermissionState(..., { clearMarks: true }) clears bot task events in channel tree
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub", kind: "done", note: "Public task" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "th_pub", messageId: "m_thread_msg", kind: "done", note: "Thread task" })
    expect(countEvents("ch_pub", "b_alli")).toBe(1)
    expect(countEvents("th_pub", "b_alli")).toBe(1)
    await cleanupDroppedPermissionState(db, "ch_pub", ["u_owner", "b_alli"], {
      clearMarks: true, clearFollows: false, clearChildNotify: false, clearThreadPins: false,
    })
    expect(countEvents("ch_pub", "b_alli")).toBe(0)
    expect(countEvents("th_pub", "b_alli")).toBe(0)

    // P1-3 (ban): banUserFromServer clears server-scoped community_bot_task_event for target + owned bots
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub", kind: "done", note: "Before ban" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_done", kind: "done", note: "Before ban 2" })
    expect(countEvents("ch_pub", "b_alli")).toBe(1)
    expect(countEvents("ch_pub", "b_sam")).toBe(1)
    await banUserFromServer(db, {
      serverId: "srv_1", targetUserId: "u_owner", bannedBy: "u_other", reason: "Policy", botUserIds: ["b_alli", "b_sam"],
    })
    expect(countEvents("ch_pub", "b_alli")).toBe(0)
    expect(countEvents("ch_pub", "b_sam")).toBe(0)
  })

  it("filters historical orphan marks/done events for departed or revoked bots across hasOwnerBotTasks, listOwnerBotTaskData, and getOwnerBotTaskDetailData", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"

    // Peer bot owned by u_other, plus a second server srv_2 where b_alli is NOT a member (historical orphan)
    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('b_peer_gone', 'peergone@bot.dev', 'PeerGone', '6099', 1, 'u_other');
      INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES
        ('srv_2', 'BugReport', '', 'u_owner', '${t0}', '0734');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots) VALUES
        ('sm_owner_s2', 'srv_2', 'u_owner', 'owner', '${t0}', 0);
      UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1' AND user_id IN ('u_owner', 'b_alli', 'b_sam');
      INSERT INTO community_category (id, server_id, name, position, private) VALUES
        ('cat_priv_s1', 'srv_1', 'Private', 1, 1);
      INSERT INTO community_channel (id, server_id, category_id, name, type, bot_default_permission, created_at) VALUES
        ('ch_s2_all', 'srv_2', NULL, 'all', 'text', 'write', '${t0}'),
        ('ch_s1_priv_real', 'srv_1', 'cat_priv_s1', 'priv-room', 'text', 'write', '${t0}'),
        ('ch_s1_nobot', 'srv_1', NULL, 'no-bots', 'text', 'none', '${t0}'),
        ('ch_s1_pnone', 'srv_1', NULL, 'perm-none', 'text', 'write', '${t0}'),
        ('ch_gdm', NULL, NULL, 'Group Chat', 'group_dm', 'write', '${t0}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_owner_priv_real', 'ch_s1_priv_real', 'u_owner', 'access', '${t0}'),
        ('cm_owner_gdm', 'ch_gdm', 'u_owner', 'access', '${t0}'),
        ('cm_alli_pnone', 'ch_s1_pnone', 'b_alli', 'perm_none', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_s2', 'u_owner', 'Orphan server task', 'default', '${t0}', 'ch_s2_all', 1),
        ('m_priv_real', 'u_owner', 'Orphan private task', 'default', '${t0}', 'ch_s1_priv_real', 1),
        ('m_nobot', 'u_owner', 'Orphan bot_default=none task', 'default', '${t0}', 'ch_s1_nobot', 1),
        ('m_pnone', 'u_owner', 'Orphan perm_none task', 'default', '${t0}', 'ch_s1_pnone', 1),
        ('m_gdm', 'u_owner', 'Orphan group_dm task', 'default', '${t0}', 'ch_gdm', 1);
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at) VALUES
        ('th_s2_all', 'srv_2', 'ch_s2_all', 'm_s2', 'Bug thread', 'thread', '${t0}'),
        ('th_gdm', NULL, 'ch_gdm', 'm_gdm', 'GDM thread', 'thread', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_s2_th', 'u_owner', 'Orphan server thread task', 'default', '${t0}', 'th_s2_all', 1),
        ('m_gdm_th', 'u_owner', 'Orphan group_dm thread task', 'default', '${t0}', 'th_gdm', 1);
    `)

    // Seed pre-PR #1747 orphan marks & done events for b_alli (no longer in srv_2, priv, nobot, pnone, gdm)
    for (const [chId, msgId] of [
      ["ch_s2_all", "m_s2"],
      ["th_s2_all", "m_s2_th"],
      ["ch_s1_priv_real", "m_priv_real"],
      ["ch_s1_nobot", "m_nobot"],
      ["ch_s1_pnone", "m_pnone"],
      ["ch_gdm", "m_gdm"],
      ["th_gdm", "m_gdm_th"],
    ] as const) {
      await markMessage(db, { userId: "b_alli", channelId: chId, messageId: msgId, note: "Ghost running" })
      await appendBotTaskEvent(db, {
        ownerUserId: "u_owner",
        botId: "b_alli",
        channelId: chId,
        messageId: msgId,
        kind: "done",
        note: "Ghost done",
        createdAt: "2026-12-20T02:00:00.000Z",
      })
    }

    // Only orphan marks exist for u_owner's bots -> hasOwnerBotTasks MUST be false!
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli", "b_sam"], "2026-12-15T00:00:00.000Z")).toBe(false)

    // Owner CAN see all these channels, so visibleAnchorChannelIds includes all of them,
    // yet listOwnerBotTaskData MUST return empty because b_alli has no access to any of them!
    const allOwnerAnchors = ["ch_pub", "ch_s2_all", "ch_s1_priv_real", "ch_s1_nobot", "ch_s1_pnone", "ch_gdm"]
    const orphanList = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: allOwnerAnchors,
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(orphanList.activeMarks).toEqual([])
    expect(orphanList.recentDoneEvents).toEqual([])

    // getOwnerBotTaskDetailData MUST NOT return orphan activeMarks or doneEvents
    const orphanDetail = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      messageId: "m_s2",
      channelId: "ch_s2_all",
    })
    expect(orphanDetail.activeMarks).toEqual([])
    expect(orphanDetail.doneEvents).toEqual([])

    // Now seed one LEGITIMATE mark by b_alli on ch_pub/m_pub alongside an ORPHAN peer mark/done by b_peer_gone (not in srv_1)
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Legit active" })
    await markMessage(db, { userId: "b_peer_gone", channelId: "ch_pub", messageId: "m_pub", note: "Departed peer ghost" })
    await appendBotTaskEvent(db, {
      ownerUserId: "u_other",
      botId: "b_peer_gone",
      channelId: "ch_pub",
      messageId: "m_pub",
      kind: "done",
      note: "Departed peer done",
      createdAt: "2026-12-20T02:05:00.000Z",
    })

    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli", "b_sam"], "2026-12-15T00:00:00.000Z")).toBe(true)

    const mixedList = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: allOwnerAnchors,
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(mixedList.activeMarks.map((r) => [r.botId, r.messageId])).toEqual([["b_alli", "m_pub"]])
    expect(mixedList.recentDoneEvents).toEqual([])

    const mixedDetail = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      messageId: "m_pub",
      channelId: "ch_pub",
    })
    expect(mixedDetail.activeMarks.map((r) => r.botId)).toEqual(["b_alli"])
    expect(mixedDetail.doneEvents).toEqual([])
  })

  it("returns removedMarks via RETURNING on server leave/kick, ban, private channel removal, and dropped permissions", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.exec(`
      INSERT INTO community_category (id, server_id, name, position, private) VALUES
        ('cat_priv', 'srv_1', 'Private', 1, 1);
      UPDATE community_channel SET category_id = 'cat_priv' WHERE id = 'ch_priv';
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_own_p', 'ch_priv', 'u_owner', 'access', '${t0}'),
        ('cm_oth_p', 'ch_priv', 'u_other', 'access', '${t0}'),
        ('cm_alli_p', 'ch_priv', 'b_alli', 'access', '${t0}');
    `)

    // 1. deleteChannelMemberAndChildParticipants returns removedMarks
    await markMessage(db, { userId: "b_alli", channelId: "ch_priv", messageId: "m_priv", note: "Priv task" })
    const privRemoved = await deleteChannelMemberAndChildParticipants(db, "ch_priv", "b_alli")
    expect(privRemoved.status).toBe("removed")
    if (privRemoved.status === "removed") {
      expect(privRemoved.removedMarks).toEqual([{ userId: "b_alli", channelId: "ch_priv", messageId: "m_priv" }])
    }

    // 2. cleanupDroppedPermissionState returns removedMarks for channel + child thread
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Pub task" })
    await markMessage(db, { userId: "b_alli", channelId: "th_pub", messageId: "m_thread_msg", note: "Thread task" })
    const permDropped = await cleanupDroppedPermissionState(db, "ch_pub", ["b_alli"], {
      clearFollows: true,
      clearMarks: true,
      clearChildNotify: true,
      clearThreadPins: true,
    })
    expect(permDropped.removedMarks.map((m) => `${m.userId}:${m.channelId}:${m.messageId}`).sort()).toEqual([
      "b_alli:ch_pub:m_pub",
      "b_alli:th_pub:m_thread_msg",
    ])

    // 3. removeMemberAndOwnerBots returns removedMarks for kicked/left bot
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Before kick" })
    const kicked = await removeMemberAndOwnerBots(db, "sm_b_alli", "srv_1", "b_alli", [])
    expect(kicked?.removedMarks).toEqual([{ userId: "b_alli", channelId: "ch_pub", messageId: "m_pub" }])

    // 4. banUserFromServer returns removedMarks for banned bot (including child thread)
    await markMessage(db, { userId: "b_sam", channelId: "th_pub", messageId: "m_thread_msg", note: "Before ban" })
    const banned = await banUserFromServer(db, {
      serverId: "srv_1",
      targetUserId: "b_sam",
      bannedBy: "u_owner",
      reason: "Test",
      botUserIds: [],
    })
    expect(banned.removedMarks).toEqual([{ userId: "b_sam", channelId: "th_pub", messageId: "m_thread_msg" }])
  })

  it(
    "enforces bot readability across dm, private unattended, hide_my_bots + overrides, and soft-deleted bots with optimal EQP",
    async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = []
    const { sqlite, db } = seedFixture({
      logQuery: (sql, params) => {
        captured.push({ sql, params })
      },
    })
    const t0 = "2026-12-20T00:00:00.000Z"

    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId, deletedAt) VALUES
        ('b_deleted', 'del@bot.dev', 'DeletedBot', '6098', 1, 'u_owner', '${t0}'),
        ('b_other', 'otherbot@bot.dev', 'OtherBot', '6097', 1, 'u_other', NULL);
      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES
        ('mach_owner', 'u_owner', 'OwnerMac', 'online', '${t0}', '${t0}'),
        ('mach_other', 'u_other', 'OtherMac', 'online', '${t0}', '${t0}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('b_alli', 'mach_owner', 'claude', 1, '${t0}'),
        ('b_sam', 'mach_owner', 'claude', 0, '${t0}'),
        ('b_other', 'mach_other', 'claude', 1, '${t0}');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots, allow_bot_in_private_without_owner) VALUES
        ('sm_u_other', 'srv_1', 'u_other', 'member', '${t0}', 0, 0),
        ('sm_b_deleted', 'srv_1', 'b_deleted', 'member', '${t0}', 1, 0),
        ('sm_b_other', 'srv_1', 'b_other', 'member', '${t0}', 1, 0);
      INSERT INTO community_category (id, server_id, name, position, private) VALUES
        ('cat_priv_bound', 'srv_1', 'Private', 2, 1);
      INSERT INTO community_channel (id, server_id, category_id, name, type, bot_default_permission, creator_id, created_at) VALUES
        ('ch_dm_ok', NULL, NULL, 'dm', 'dm', 'write', 'u_owner', '${t0}'),
        ('ch_dm_no_bot', NULL, NULL, 'dm2', 'dm', 'write', 'u_owner', '${t0}'),
        ('ch_priv_unatt', 'srv_1', 'cat_priv_bound', 'unattended', 'text', 'write', 'u_other', '${t0}'),
        ('ch_nobot_hide', 'srv_1', NULL, 'nobot-hide', 'text', 'none', 'u_owner', '${t0}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_dm_ok_o', 'ch_dm_ok', 'u_owner', 'access', '${t0}'),
        ('cm_dm_ok_b', 'ch_dm_ok', 'b_alli', 'access', '${t0}'),
        ('cm_dm_no_o', 'ch_dm_no_bot', 'u_owner', 'access', '${t0}'),
        ('cm_unatt_other', 'ch_priv_unatt', 'u_other', 'access', '${t0}'),
        ('cm_unatt_alli', 'ch_priv_unatt', 'b_alli', 'access', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_dm_ok', 'u_owner', 'DM ok', 'default', '${t0}', 'ch_dm_ok', 1),
        ('m_dm_no_bot', 'u_owner', 'DM no bot', 'default', '${t0}', 'ch_dm_no_bot', 1),
        ('m_unatt', 'u_owner', 'Unattended priv', 'default', '${t0}', 'ch_priv_unatt', 1),
        ('m_nobot_hide', 'u_owner', 'No bot default', 'default', '${t0}', 'ch_nobot_hide', 1);
    `)

    // 1. DM: legit access vs missing access
    await markMessage(db, { userId: "b_alli", channelId: "ch_dm_ok", messageId: "m_dm_ok", note: "DM active" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_dm_no_bot", messageId: "m_dm_no_bot", note: "DM orphan" })

    // 2. Soft-deleted bot with uncleaned mark & done event excluded everywhere
    await markMessage(db, { userId: "b_deleted", channelId: "ch_pub", messageId: "m_pub", note: "Deleted bot mark" })
    await appendBotTaskEvent(db, {
      ownerUserId: "u_owner",
      botId: "b_deleted",
      channelId: "ch_pub",
      messageId: "m_pub",
      kind: "done",
      note: "Deleted bot done",
      createdAt: "2026-12-20T02:00:00.000Z",
    })

    // 4. Private channel unattended check: owner NOT in ch_priv_unatt & allow_bot_in_private_without_owner = 0 -> excluded
    await markMessage(db, { userId: "b_alli", channelId: "ch_priv_unatt", messageId: "m_unatt", note: "Unattended" })

    // 5. hide_my_bots = 1 (default) on bot_default_permission = 'none' -> b_alli readable; hide_my_bots = 0 -> excluded unless perm_read/poster
    await markMessage(db, { userId: "b_alli", channelId: "ch_nobot_hide", messageId: "m_nobot_hide", note: "NoBot" })
    await markMessage(db, { userId: "b_sam", channelId: "ch_nobot_hide", messageId: "m_nobot_hide", note: "NoBot Sam" })

    const anchors = ["ch_pub", "ch_dm_ok", "ch_dm_no_bot", "ch_priv_unatt", "ch_nobot_hide"]
    const list1 = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam", "b_deleted"],
      visibleAnchorChannelIds: anchors,
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(list1.activeMarks.map((r) => `${r.botId}:${r.messageId}`).sort()).toEqual([
      "b_alli:m_dm_ok",
      "b_alli:m_nobot_hide",
      "b_sam:m_nobot_hide",
    ])
    expect(list1.recentDoneEvents.some((r) => r.botId === "b_deleted")).toBe(false)

    // Flip allow_bot_in_private_without_owner = 1 -> unattended private mark now readable
    sqlite.prepare("UPDATE community_server_member SET allow_bot_in_private_without_owner = 1 WHERE server_id = 'srv_1' AND user_id IN ('u_owner', 'b_alli', 'b_sam')").run()
    const listUnattAllowed = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_priv_unatt"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(listUnattAllowed.activeMarks.map((r) => r.messageId)).toEqual(["m_unatt"])

    // Flip allow_bot_in_private_without_owner back to 0 and add owner to ch_priv_unatt -> readable because owner present
    sqlite.prepare("UPDATE community_server_member SET allow_bot_in_private_without_owner = 0 WHERE server_id = 'srv_1' AND user_id IN ('u_owner', 'b_alli', 'b_sam')").run()
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES ('cm_unatt_o', 'ch_priv_unatt', 'u_owner', 'access', ?)").run(t0)
    const listOwnerPresent = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_priv_unatt"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(listOwnerPresent.activeMarks.map((r) => r.messageId)).toEqual(["m_unatt"])

    // Flip hide_my_bots = 0 on srv_1 -> both bots excluded on ch_nobot_hide until perm_read (b_alli) / poster (b_sam) granted
    sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1' AND user_id IN ('u_owner', 'b_alli', 'b_sam')").run()
    const listVisibleNoBot = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: ["ch_nobot_hide"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(listVisibleNoBot.activeMarks).toEqual([])

    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_nb_read', 'ch_nobot_hide', 'b_alli', 'perm_read', '${t0}'),
        ('cm_nb_post', 'ch_nobot_hide', 'b_sam', 'poster', '${t0}');
    `)
    const listWithOverrides = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: ["ch_nobot_hide"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(listWithOverrides.activeMarks.map((r) => r.botId).sort()).toEqual(["b_alli", "b_sam"])

    // P1-1 + P2-2 real-compiled-SQL EXPLAIN QUERY PLAN assertions (no hand-copied SQL)
    await appendBotTaskEvent(db, {
      ownerUserId: "u_owner",
      botId: "b_alli",
      channelId: "ch_pub",
      messageId: "m_pub",
      kind: "done",
      note: "EQP done",
      createdAt: "2026-12-20T02:10:00.000Z",
    })
    captured.length = 0
    await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")
    await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_pub"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      messageId: "m_pub",
      channelId: "ch_pub",
    })

    const explainFor = (marker: string) => {
      const entry = captured.find((q) => q.sql.includes(marker))
      expect(entry, `expected captured SQL containing ${marker}`).toBeDefined()
      return sqlite.prepare(`EXPLAIN QUERY PLAN ${entry!.sql}`).all(...entry!.params) as Array<{ detail: string }>
    }

    // Live-captured EQP on hasOwnerBotTasks & listOwnerBotTaskData (including Hide-My-Bots owner_sm + friendship joins):
    // 0 full-table SCANs on real DB tables (ignoring json_each virtual tables and bounded lbt_done_* CTEs).
    const isBoundedDoneCte = (detail: string) =>
      /\bSCAN lbt_done_(?:raw|pairs|readable)\b/.test(detail)
    for (const marker of ["hbt_act_anchor", "hbt_done_anchor", "lbt_act_anchor", "lbt_done_anchor"]) {
      const plan = explainFor(marker)
      expect(
        plan.some(
          (r) =>
            /\bSCAN\b/.test(r.detail)
            && !r.detail.includes("VIRTUAL TABLE")
            && !(marker === "lbt_done_anchor" && isBoundedDoneCte(r.detail)),
        ),
        `${marker} plan had unexpected table SCAN: ${JSON.stringify(plan)}`,
      ).toBe(false)
      expect(
        plan.some(
          (r) =>
            r.detail.includes("TEMP B-TREE")
            && !(marker === "lbt_done_anchor" && r.detail === "USE TEMP B-TREE FOR DISTINCT"),
        ),
        `${marker} plan had TEMP B-TREE: ${JSON.stringify(plan)}`,
      ).toBe(false)
      expect(
        plan.some((r) => r.detail.includes("uq_server_member_server_user")),
        `${marker} should seek uq_server_member_server_user for Hide-My-Bots`,
      ).toBe(true)
      expect(
        plan.some((r) => r.detail.includes("uq_friendship_active")),
        `${marker} should seek uq_friendship_active for DM/Group-DM Hide-My-Bots`,
      ).toBe(true)
    }

    // Live-captured EQP on owned-filtered detail rawEventsSlot: seeks idx_bot_task_event_message_created with 0 SCAN / 0 TEMP B-TREE
    const rawEventsEntry = captured.find(
      (q) => q.sql.includes("from \"community_bot_task_event\"") && q.sql.includes("json_each") && !q.sql.includes("dbt_dn_anchor") && !q.sql.includes("hbt_done_anchor") && !q.sql.includes("lbt_done_anchor"),
    )
    expect(rawEventsEntry).toBeDefined()
    const rawEventsPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${rawEventsEntry!.sql}`).all(...rawEventsEntry!.params) as Array<{ detail: string }>
    expect(rawEventsPlan.some((r) => r.detail.includes("idx_bot_task_event_message_created"))).toBe(true)
    expect(rawEventsPlan.some((r) => /\bSCAN\b/.test(r.detail) && !r.detail.includes("VIRTUAL TABLE"))).toBe(false)
    expect(rawEventsPlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // P1-1: detailDoneRead (dbt_dn_anchor) drives from idx_bot_task_event_done_message_created with 0 TEMP B-TREE
    const detailDonePlan = explainFor("dbt_dn_anchor")
    expect(detailDonePlan.some((r) => r.detail.includes("idx_bot_task_event_done_message_created"))).toBe(true)
    expect(detailDonePlan.some((r) => r.detail.includes("idx_bot_task_event_owner_kind_created"))).toBe(false)
    expect(detailDonePlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // P2-2: detailMarksRead and detailDoneRead have at most 1 SEARCH on user (no duplicate user join)
    for (const marker of ["dbt_mk_anchor", "dbt_dn_anchor"]) {
      const plan = explainFor(marker)
      const userSearches = plan.filter((r) => /\bSEARCH\s+(?:user|"user"|\S+_u)\b/.test(r.detail))
      expect(userSearches.length, `${marker} plan should not search user twice`).toBe(1)
    }

    // Preflight batch (Wave 1+2 merge): ownedBots + sourceMessage + kernel auth row in 1 runBatch with optimal EQP
    captured.length = 0
    const preflightOk = await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_pub")
    expect(preflightOk.ownedBots.map((b) => b.id).sort()).toEqual(["b_alli", "b_sam"])
    expect(preflightOk.sourceMessage).toMatchObject({ id: "m_pub", channelId: "ch_pub", authorName: "Owner" })
    const surfaceOk = evaluateKernelMessageSurfaceAccess(preflightOk.authRow, "u_owner", { computeCanSend: true })
    expect(surfaceOk.ok).toBe(true)
    if (surfaceOk.ok) {
      expect(surfaceOk.value.channel.id).toBe("ch_pub")
      expect(surfaceOk.value.canSend).toBe(true)
    }

    const preflightAuthPlan = explainFor("k_ch_id")
    expect(preflightAuthPlan.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(preflightAuthPlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)
    const preflightBotsPlan = explainFor("community_bot_binding")
    expect(preflightBotsPlan.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(preflightBotsPlan.some((r) => r.detail.includes("community_machine"))).toBe(false)
    const preflightMsgPlan = explainFor("dbt_pre_avb_bot_sm")
    expect(preflightMsgPlan.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(preflightMsgPlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // Unauthorized caller on private channel is rejected by kernel evaluator using preflight authRow
    sqlite.prepare("DELETE FROM community_channel_member WHERE id = 'cm_unatt_o'").run()
    const preflightDenied = await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_unatt")
    expect(preflightDenied.sourceMessage?.id).toBe("m_unatt")
    const surfaceDenied = evaluateKernelMessageSurfaceAccess(preflightDenied.authRow, "u_owner", { computeCanSend: true })
    expect(surfaceDenied.ok).toBe(false)

    // Missing message returns null sourceMessage and undefined authRow
    const preflightMissing = await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_does_not_exist")
    expect(preflightMissing.sourceMessage).toBeNull()
    expect(preflightMissing.authRow).toBeUndefined()

    // Source attachment hydration & sourceReplyTo preview use index seeks with 0 SCAN / 0 TEMP B-TREE
    captured.length = 0
    await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      messageId: "m_pub",
      channelId: "ch_pub",
      sourceReplyToId: "m_done",
    })
    const sourceAttPlan = explainFor("display_mode")
    expect(sourceAttPlan.some((r) => r.detail.includes("community_message_attachment") && r.detail.includes("message_id=?"))).toBe(true)
    expect(sourceAttPlan.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(sourceAttPlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)
    const sourceReplyToEntry = captured.find((q) => q.sql.includes("author_name") && q.sql.includes("limit ?") && !q.sql.includes("has_attachments"))
    expect(sourceReplyToEntry).toBeDefined()
    const sourceReplyToPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sourceReplyToEntry!.sql}`).all(...sourceReplyToEntry!.params) as Array<{ detail: string }>
    expect(sourceReplyToPlan.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(sourceReplyToPlan.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)
  })

  it("enforces human-authored OR exact blockedBy-owner eligibility and owned-bot-only filtering across all Tasks queries", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('u_owner_2', 'owner2@test.dev', 'OwnerTwo', '0009', 0, NULL),
        ('b_foreign', 'foreign@bot.dev', 'ForeignBot', '7777', 1, 'u_other');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_owner_2', 'srv_1', 'u_owner_2', 'member', 1, '${t0}'),
        ('sm_other', 'srv_1', 'u_other', 'member', 0, '${t0}'),
        ('sm_foreign', 'srv_1', 'b_foreign', 'member', 0, '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_human_other_run', 'u_other', 'Other human request', 'default', '${t0}', 'ch_pub', 10),
        ('m_human_other_done', 'u_other', 'Other human completed', 'default', '${t0}', 'ch_pub', 11),
        ('m_bot_run', 'b_sam', 'Bot running chatter', 'default', '${t0}', 'ch_pub', 12),
        ('m_bot_hold', 'b_sam', 'Bot hold chatter', 'default', '${t0}', 'ch_pub', 13),
        ('m_bot_blk_other', 'b_foreign', 'Bot blocked by prefix user', 'default', '${t0}', 'ch_pub', 14),
        ('m_bot_blk_owner', 'b_foreign', 'Bot blocked by owner', 'default', '${t0}', 'ch_pub', 15),
        ('m_bot_bad_json', 'b_sam', 'Malformed json blocked_by', 'default', '${t0}', 'ch_pub', 16),
        ('m_bot_done', 'b_sam', 'Bot-authored historical done', 'default', '${t0}', 'ch_pub', 17);
    `)

    // (3) Bot-authored messages marked running, hold, blockedBy prefix-colliding user ('u_owner_2'), malformed JSON, or historical done -> ALL excluded
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_bot_run", note: "Running" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_bot_hold", note: "On hold", hold: true, holdBy: ["u_owner"], following: false })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_bot_blk_other", note: "Blocked by u_owner_2", blocked: true, blockedBy: ["u_owner_2"] })
    sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, blocked, blocked_by, created_at, updated_at)
       VALUES ('mk_bad_json', 'b_alli', 'ch_pub', 'm_bot_bad_json', 'Bad JSON', 1, 1, '{not-json', '${t0}', '${t0}')`,
    ).run()
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_bot_done", kind: "done", note: "Done on bot msg", createdAt: "2026-12-20T01:00:00.000Z" })

    // (5) Foreign peer bot marking owner's human message -> excluded from owner's Tasks
    await markMessage(db, { userId: "b_foreign", channelId: "ch_pub", messageId: "m_pub", note: "Peer working" })
    await appendBotTaskEvent(db, { ownerUserId: "u_other", botId: "b_foreign", channelId: "ch_pub", messageId: "m_pub", kind: "marked", note: "Peer started", createdAt: "2026-12-20T01:05:00.000Z" })

    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli", "b_sam"], "2026-12-15T00:00:00.000Z")).toBe(false)
    const emptyList = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: ["ch_pub"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(emptyList.activeMarks).toEqual([])
    expect(emptyList.recentDoneEvents).toEqual([])

    // (4) Bot-authored message marked blockedBy: [u_owner] -> included!
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_bot_blk_owner", note: "Need owner OK", blocked: true, blockedBy: ["u_owner_2", "u_owner"] })
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli", "b_sam"], "2026-12-15T00:00:00.000Z")).toBe(true)

    // (1) Owner human message (running + 7d done) + (2) other human teammate message (running + 7d done) -> BOTH included!
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Own working" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_human_other_run", note: "Helping teammate" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_done", kind: "done", note: "Own done", createdAt: "2026-12-20T01:10:00.000Z" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_human_other_done", kind: "done", note: "Teammate done", createdAt: "2026-12-20T01:12:00.000Z" })

    const populatedList = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      visibleAnchorChannelIds: ["ch_pub"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(populatedList.activeMarks.map((r) => r.messageId).sort()).toEqual(["m_bot_blk_owner", "m_human_other_run", "m_pub"])
    expect(populatedList.recentDoneEvents.map((r) => r.messageId).sort()).toEqual(["m_done", "m_human_other_done"])

    // (5) Detail query filters activeMarks, doneEvents, and events strictly to owned bots
    const detail = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli", "b_sam"],
      messageId: "m_pub",
      channelId: "ch_pub",
    })
    expect(detail.activeMarks.map((r) => r.botId)).toEqual(["b_alli"])
    expect(detail.events.some((e) => e.botId === "b_foreign")).toBe(false)
  })

  it("P0-1: honors Hide My Bots / hide-as-human across server, Group DM, DM, and owner's own bot with zero deanonymization side-channel", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    // Owner itself has hide_my_bots = 1 in srv_1; u_hid has hide_my_bots = 1; u_vis has hide_my_bots = 0
    sqlite.exec(`
      UPDATE community_server_member SET hide_my_bots = 1 WHERE user_id = 'u_owner' AND server_id = 'srv_1';
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('u_hid', 'hid@test.dev', 'HiddenOwner', '0010', 0, NULL),
        ('u_vis', 'vis@test.dev', 'VisibleOwner', '0011', 0, NULL),
        ('b_hid', 'bhid@bot.dev', 'HiddenBot', '7010', 1, 'u_hid'),
        ('b_vis', 'bvis@bot.dev', 'VisibleBot', '7011', 1, 'u_vis'),
        ('b_gdm_friend', 'bgf@bot.dev', 'FriendBot', '7012', 1, 'u_hid');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_u_hid', 'srv_1', 'u_hid', 'member', 1, '${t0}'),
        ('sm_u_vis', 'srv_1', 'u_vis', 'member', 0, '${t0}'),
        ('sm_b_hid', 'srv_1', 'b_hid', 'member', 1, '${t0}'),
        ('sm_b_vis', 'srv_1', 'b_vis', 'member', 0, '${t0}');
      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES
        ('ch_gdm', NULL, 'Group Chat', 'group_dm', 'u_owner', '${t0}'),
        ('ch_dm', NULL, NULL, 'dm', 'u_owner', '${t0}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_gdm_o', 'ch_gdm', 'u_owner', 'access', '${t0}'),
        ('cm_gdm_a', 'ch_gdm', 'b_alli', 'access', '${t0}'),
        ('cm_gdm_h', 'ch_gdm', 'b_hid', 'access', '${t0}'),
        ('cm_gdm_f', 'ch_gdm', 'b_gdm_friend', 'access', '${t0}'),
        ('cm_dm_o', 'ch_dm', 'u_owner', 'access', '${t0}'),
        ('cm_dm_a', 'ch_dm', 'b_alli', 'access', '${t0}'),
        ('cm_dm_h', 'ch_dm', 'b_hid', 'access', '${t0}');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_gdm_bot', 'u_owner', 'b_gdm_friend', 'accepted', '${t0}', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_srv_hid_run', 'b_hid', 'Hidden foreign bot in server (run)', 'default', '${t0}', 'ch_pub', 20),
        ('m_srv_hid_done', 'b_hid', 'Hidden foreign bot in server (done)', 'default', '${t0}', 'ch_pub', 21),
        ('m_srv_vis_run', 'b_vis', 'Visible foreign bot in server (run)', 'default', '${t0}', 'ch_pub', 22),
        ('m_srv_vis_blk', 'b_vis', 'Visible foreign bot blocked by owner', 'default', '${t0}', 'ch_pub', 23),
        ('m_srv_own_bot', 'b_sam', 'Owner own bot even with hide_my_bots=1', 'default', '${t0}', 'ch_pub', 24),
        ('m_gdm_hid_run', 'b_hid', 'Non-friend foreign bot in Group DM', 'default', '${t0}', 'ch_gdm', 1),
        ('m_gdm_hid_done', 'b_hid', 'Non-friend foreign bot in Group DM (done)', 'default', '${t0}', 'ch_gdm', 2),
        ('m_gdm_friend_run', 'b_gdm_friend', 'Accepted-friend foreign bot in Group DM', 'default', '${t0}', 'ch_gdm', 3),
        ('m_gdm_friend_blk', 'b_gdm_friend', 'Accepted-friend foreign bot blocked by owner', 'default', '${t0}', 'ch_gdm', 4),
        ('m_dm_hid_run', 'b_hid', 'Non-friend foreign bot in DM', 'default', '${t0}', 'ch_dm', 1);
    `)

    // Only visible bots (m_srv_vis_run, m_srv_own_bot, m_gdm_friend_run) marked running -> hasOwnerBotTasks is FALSE
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_srv_vis_run", note: "vis run" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_srv_own_bot", note: "own bot run" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_gdm", messageId: "m_gdm_friend_run", note: "friend bot run" })
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")).toBe(false)

    // Hidden foreign bot in server (hide_my_bots=1) -> flips hasOwnerBotTasks to TRUE!
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_srv_hid_run", note: "hidden bot run" })
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")).toBe(true)

    // Add remaining marks & done events
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_srv_hid_done", kind: "done", note: "hidden srv done", createdAt: "2026-12-20T01:00:00.000Z" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_srv_vis_blk", note: "vis blk", blocked: true, blockedBy: ["u_owner"] })
    await markMessage(db, { userId: "b_alli", channelId: "ch_gdm", messageId: "m_gdm_hid_run", note: "gdm hid run" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_gdm", messageId: "m_gdm_hid_done", kind: "done", note: "gdm hid done", createdAt: "2026-12-20T01:05:00.000Z" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_gdm", messageId: "m_gdm_friend_blk", note: "gdm friend blk", blocked: true, blockedBy: ["u_owner"] })
    await markMessage(db, { userId: "b_alli", channelId: "ch_dm", messageId: "m_dm_hid_run", note: "dm hid run" })

    const list = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_pub", "ch_gdm", "ch_dm"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(list.activeMarks.map((r) => [r.messageId, Boolean(r.messageAuthorIsVisibleBot)]).sort()).toEqual([
      ["m_dm_hid_run", false],
      ["m_gdm_friend_blk", true],
      ["m_gdm_hid_run", false],
      ["m_srv_hid_run", false],
      ["m_srv_vis_blk", true],
    ])
    expect(list.recentDoneEvents.map((r) => [r.messageId, Boolean(r.messageAuthorIsVisibleBot)]).sort()).toEqual([
      ["m_gdm_hid_done", false],
      ["m_srv_hid_done", false],
    ])

    // Preflight authorIsVisibleBot matches SSOT in every scope
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_srv_hid_run")).sourceMessage?.authorIsVisibleBot).toBe(0)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_srv_vis_run")).sourceMessage?.authorIsVisibleBot).toBe(1)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_srv_own_bot")).sourceMessage?.authorIsVisibleBot).toBe(1)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_gdm_hid_run")).sourceMessage?.authorIsVisibleBot).toBe(0)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_gdm_friend_run")).sourceMessage?.authorIsVisibleBot).toBe(1)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_dm_hid_run")).sourceMessage?.authorIsVisibleBot).toBe(0)
  })

  it("backfills up to maxDone when bounded candidate window drops revoked-channel done events", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.exec(`
      INSERT INTO community_category (id, server_id, name, position, private, creator_id)
      VALUES ('cat_revoked', 'srv_1', 'RevokedPriv', 9, 1, 'u_owner');
      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at)
      VALUES ('ch_revoked', 'srv_1', 'cat_revoked', 'revoked', 'text', 'u_owner', '${t0}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cm_rev_o', 'ch_revoked', 'u_owner', 'access', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_fb_1', 'u_owner', 'Readable old 1', 'default', '2026-12-20T00:01:00.000Z', 'ch_pub', 30),
        ('m_fb_2', 'u_owner', 'Readable old 2', 'default', '2026-12-20T00:02:00.000Z', 'ch_pub', 31),
        ('m_fb_3', 'u_owner', 'Revoked new 1', 'default', '2026-12-20T00:03:00.000Z', 'ch_revoked', 1),
        ('m_fb_4', 'u_owner', 'Revoked new 2', 'default', '2026-12-20T00:04:00.000Z', 'ch_revoked', 2);
    `)
    const events = [
      { channelId: "ch_pub", messageId: "m_fb_1", note: "old 1", createdAt: "2026-12-20T01:01:00.000Z" },
      { channelId: "ch_pub", messageId: "m_fb_2", note: "old 2", createdAt: "2026-12-20T01:02:00.000Z" },
      { channelId: "ch_revoked", messageId: "m_fb_3", note: "rev 1", createdAt: "2026-12-20T01:03:00.000Z" },
      { channelId: "ch_revoked", messageId: "m_fb_4", note: "rev 2", createdAt: "2026-12-20T01:04:00.000Z" },
    ]
    for (const ev of events) {
      await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", kind: "done", ...ev })
    }

    const res = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_pub", "ch_revoked"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
      maxDone: 2,
    })
    expect(res.recentDoneEvents.map((r) => r.messageId)).toEqual(["m_fb_2", "m_fb_1"])
  })

  it(
    "fails closed for orphan/deleted-owner/self-owned bots with hide_my_bots=0 in createAuthorVisibleBotPlan",
    async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId, deletedAt) VALUES
        ('u_left', 'left@test.dev', 'LeftOwner', '0011', 0, NULL, NULL),
        ('u_del', 'del@test.dev', 'DelOwner', '0012', 0, NULL, '${t0}'),
        ('b_vis', 'bvis@bot.dev', 'VisBot', '6100', 1, 'u_other', NULL),
        ('b_left', 'bleft@bot.dev', 'LeftBot', '6101', 1, 'u_left', NULL),
        ('b_del', 'bdel@bot.dev', 'DelBot', '6102', 1, 'u_del', NULL),
        ('b_self', 'bself@bot.dev', 'SelfBot', '6103', 1, 'b_self', NULL);
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_u_other', 'srv_1', 'u_other', 'member', 0, '${t0}'),
        ('sm_u_del', 'srv_1', 'u_del', 'member', 0, '${t0}'),
        ('sm_b_vis', 'srv_1', 'b_vis', 'member', 0, '${t0}'),
        ('sm_b_left', 'srv_1', 'b_left', 'member', 0, '${t0}'),
        ('sm_b_del', 'srv_1', 'b_del', 'member', 0, '${t0}'),
        ('sm_b_self', 'srv_1', 'b_self', 'member', 0, '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m_vis', 'b_vis', 'Visible bot msg', 'default', '${t0}', 'ch_pub', 40),
        ('m_left', 'b_left', 'Owner-left bot msg', 'default', '${t0}', 'ch_pub', 41),
        ('m_del', 'b_del', 'Owner-deleted bot msg', 'default', '${t0}', 'ch_pub', 42),
        ('m_self', 'b_self', 'Self-owned bot msg', 'default', '${t0}', 'ch_pub', 43);
    `)

    for (const messageId of ["m_vis", "m_left", "m_del", "m_self"]) {
      await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId, note: "running" })
    }

    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")).toBe(true)

    const listed = await listOwnerBotTaskData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      visibleAnchorChannelIds: ["ch_pub"],
      doneSinceIso: "2026-12-15T00:00:00.000Z",
    })
    expect(listed.activeMarks.map((r) => [r.messageId, Boolean(r.messageAuthorIsVisibleBot)]).sort()).toEqual([
      ["m_del", false],
      ["m_left", false],
      ["m_self", false],
    ])

    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_vis")).sourceMessage?.authorIsVisibleBot).toBe(1)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_left")).sourceMessage?.authorIsVisibleBot).toBe(0)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_del")).sourceMessage?.authorIsVisibleBot).toBe(0)
    expect((await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_self")).sourceMessage?.authorIsVisibleBot).toBe(0)

    const visId = await getMessageIdentityByChannelAndSeq(db, { channelId: "ch_pub" }, 40, {
      visibilityForUserId: "u_owner",
    })
    const leftId = await getMessageIdentityByChannelAndSeq(db, { channelId: "ch_pub" }, 41, {
      visibilityForUserId: "u_owner",
    })
    const delId = await getMessageIdentityByChannelAndSeq(db, { channelId: "ch_pub" }, 42, {
      visibilityForUserId: "u_owner",
    })
    const selfId = await getMessageIdentityByChannelAndSeq(db, { channelId: "ch_pub" }, 43, {
      visibilityForUserId: "u_owner",
    })
    expect(visId?.authorIsVisibleBot).toBe(true)
    expect(leftId?.authorIsVisibleBot).toBe(false)
    expect(delId?.authorIsVisibleBot).toBe(false)
    expect(selfId?.authorIsVisibleBot).toBe(false)
  })

  it("merges preflight, ownerUser lookup, and detail hydration into 1 D1 batch wave with Hide-My-Bots parity", async () => {
    const { sqlite, db } = seedFixture()
    const t0 = "2026-12-20T00:00:00.000Z"
    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('b_unbound', 'unbound@bot.dev', 'Unbound', '7001', 1, 'u_owner'),
        ('b_hidden_other', 'hid@bot.dev', 'HidBot', '7002', 1, 'u_other');
      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES
        ('mach_owner', 'u_owner', 'OwnerMac', 'online', '${t0}', '${t0}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('b_alli', 'mach_owner', 'claude', 1, '${t0}'),
        ('b_sam', 'mach_owner', 'claude', 0, '${t0}');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_other_hid', 'srv_1', 'u_other', 'member', 1, '${t0}'),
        ('sm_b_hid', 'srv_1', 'b_hidden_other', 'member', 1, '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq, reply_to_id) VALUES
        ('m_parent', 'u_other', 'Earlier context', 'default', '${t0}', 'ch_pub', 50, NULL),
        ('m_bundle', 'b_hidden_other', 'Hidden bot task', 'default', '${t0}', 'ch_pub', 51, 'm_parent'),
        ('m_bundle_reply', 'b_alli', 'Reply in chain', 'default', '2026-12-20T00:05:00.000Z', 'ch_pub', 52, 'm_bundle');
      INSERT INTO community_attachment (
        id, uploader_id, filename, r2_key, content_type, size, display_mode, created_at
      ) VALUES
        ('att_b1', 'u_owner', 'spec.md', 'r2/spec.md', 'text/markdown', 120, 'file', '${t0}');
      INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES
        ('m_bundle', 'att_b1', 0);
    `)
    await markMessage(db, {
      userId: "b_alli",
      channelId: "ch_pub",
      messageId: "m_bundle",
      note: "Waiting on owner",
      blocked: true,
      blockedBy: ["u_owner"],
    })
    await appendBotTaskEvent(db, {
      ownerUserId: "u_owner",
      botId: "b_alli",
      channelId: "ch_pub",
      messageId: "m_bundle",
      kind: "blocked",
      note: "Waiting on owner",
      blockedBy: ["u_owner"],
      createdAt: "2026-12-20T00:02:00.000Z",
    })
    await appendBotTaskEvent(db, {
      ownerUserId: "u_owner",
      botId: "b_unbound",
      channelId: "ch_pub",
      messageId: "m_bundle",
      kind: "progress",
      note: "Unbound bot noise",
      createdAt: "2026-12-20T00:03:00.000Z",
    })

    const captured: Array<{ sql: string; params: unknown[] }> = []
    const origPrepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sqlText: string) => {
      const stmt = origPrepare(sqlText)
      const origAll = stmt.all.bind(stmt)
      stmt.all = ((...params: unknown[]) => {
        captured.push({ sql: sqlText, params })
        return origAll(...params)
      }) as typeof stmt.all
      return stmt
    }) as typeof sqlite.prepare

    const preflight = await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_bundle")
    expect(preflight.ownedBots.map((b) => b.id).sort()).toEqual(["b_alli", "b_sam"])
    expect(preflight.sourceMessage).toMatchObject({
      id: "m_bundle",
      channelId: "ch_pub",
      authorIsVisibleBot: 0,
    })

    const detail = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      includeOwnerUser: true,
      botIds: preflight.ownedBots.map((b) => b.id),
      messageId: "m_bundle",
      channelId: preflight.sourceMessage!.channelId,
      includeDoneEvents: true,
      sourceReplyToId: preflight.sourceMessage!.replyToId,
      limit: 30,
    })

    expect(detail.ownerUser).toMatchObject({ id: "u_owner", name: "Owner" })
    expect(detail.activeMarks.map((m) => m.botId)).toEqual(["b_alli"])
    expect(detail.events.map((e) => e.botId)).toEqual(["b_alli"])
    expect(detail.directReplies.map((r) => r.id)).toEqual(["m_bundle_reply"])
    expect(detail.sourceAttachments.map((a) => a.id)).toEqual(["att_b1"])
    expect(detail.sourceReplyTo?.id).toBe("m_parent")

    // When includeOwnerUser is false (owner authored the source message), skip the extra PK lookup.
    const countBeforeSkip = captured.length
    const skippedOwner = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      includeOwnerUser: false,
      botIds: preflight.ownedBots.map((b) => b.id),
      messageId: "m_bundle",
      channelId: preflight.sourceMessage!.channelId,
      includeDoneEvents: true,
      sourceReplyToId: null,
      limit: 30,
    })
    expect(skippedOwner.ownerUser).toBeUndefined()
    expect(captured.length - countBeforeSkip).toBe(7)

    for (const q of captured) {
      const plan = origPrepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as Array<{ detail: string }>
      expect(
        plan.some(
          (r) => /\bSCAN\b/.test(r.detail)
            && !/^SCAN (?:rc|reply_chain|(?:owned_bot|json_each) VIRTUAL TABLE)/.test(r.detail),
        ),
        `Unexpected SCAN in detail SQL:\n${q.sql}\n${plan.map((r) => r.detail).join("\n")}`,
      ).toBe(false)
      expect(
        plan.some(
          (r) => r.detail.includes("TEMP B-TREE") && r.detail !== "USE TEMP B-TREE FOR LAST TERM OF ORDER BY",
        ),
        `Unexpected TEMP B-TREE in detail SQL:\n${q.sql}\n${plan.map((r) => r.detail).join("\n")}`,
      ).toBe(false)
    }

    // Missing message returns null sourceMessage cleanly in preflight
    const missing = await getOwnerBotTaskDetailPreflight(db, "u_owner", "m_missing")
    expect(missing.sourceMessage).toBeNull()
    expect(missing.authRow).toBeUndefined()
  })

  it("reads auto-unblock context with 0 full scans and enforces CAS guards on updateBotMarkBlockedByCas", async () => {
    const { sqlite, db } = seedFixture()
    const now = "2026-12-20T02:00:00.000Z"

    await markMessage(db, {
      userId: "b_alli",
      channelId: "ch_pub",
      messageId: "m_pub",
      note: "Need approval",
      blocked: true,
      blockedBy: ["u_owner"],
    })
    await markMessage(db, {
      userId: "b_sam",
      channelId: "ch_pub",
      messageId: "m_pub",
      note: "Hold for later",
      hold: true,
      holdBy: ["u_owner"],
      following: false,
    })

    const captured: Array<{ sql: string; params: unknown[] }> = []
    const origPrepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sqlText: string) => {
      const stmt = origPrepare(sqlText)
      const wrap = (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
        captured.push({ sql: sqlText, params: args })
        return orig(...args)
      }
      stmt.all = wrap(stmt.all.bind(stmt)) as typeof stmt.all
      stmt.get = wrap(stmt.get.bind(stmt)) as typeof stmt.get
      return stmt
    }) as typeof sqlite.prepare

    const ctx = await getTaskAutoUnblockContext(db, {
      ownerUserId: "u_owner",
      taskMessageId: "m_pub",
    })
    expect(ctx.replier).toMatchObject({ id: "u_owner", name: "Owner", discriminator: "0001", isBot: false })
    expect(ctx.taskMessage).toMatchObject({ id: "m_pub", channelId: "ch_pub", seq: 1, authorIsVisibleBot: 0 })
    // Excludes hold=1 mark (b_sam)
    expect(ctx.blockedMarks).toHaveLength(1)
    expect(ctx.blockedMarks[0]).toMatchObject({
      botId: "b_alli",
      channelId: "ch_pub",
      note: "Need approval",
      blockedBy: JSON.stringify(["u_owner"]),
    })

    const mark = ctx.blockedMarks[0]!
    expect(await batchUpdateBotMarksBlockedByCas(db, [])).toEqual([])
    await appendBotTaskEventsBatch(db, [])
    // Wrong prevRawBlockedBy fails CAS cleanly (0 rows mutated)
    const [staleCas] = await batchUpdateBotMarksBlockedByCas(db, [{
      markId: mark.id,
      botId: mark.botId,
      messageId: "m_pub",
      prevRawBlockedBy: JSON.stringify(["u_other"]),
      nextBlocked: false,
      nextBlockedBy: [],
      updatedAt: now,
    }])
    expect(staleCas).toBeNull()
    expect(await getMessageMark(db, "b_alli", "m_pub")).toMatchObject({
      blocked: true,
      blockedBy: ["u_owner"],
      note: "Need approval",
    })

    // Matching CAS updates blocked=0, blockedBy=null while preserving note, following=true, hold=false
    const [okCas] = await batchUpdateBotMarksBlockedByCas(db, [{
      markId: mark.id,
      botId: mark.botId,
      messageId: "m_pub",
      prevRawBlockedBy: mark.blockedBy!,
      nextBlocked: false,
      nextBlockedBy: [],
      updatedAt: now,
    }])
    expect(okCas).toEqual({ id: mark.id, updatedAt: now })
    await appendBotTaskEventsBatch(db, [{
      ownerUserId: "u_owner",
      botId: "b_alli",
      channelId: "ch_pub",
      messageId: "m_pub",
      kind: "resumed",
      note: "Need approval",
      createdAt: now,
    }])
    expect(await getMessageMark(db, "b_alli", "m_pub")).toMatchObject({
      blocked: false,
      blockedBy: [],
      following: true,
      hold: false,
      note: "Need approval",
      updatedAt: now,
    })
    // Hold mark untouched
    expect(await getMessageMark(db, "b_sam", "m_pub")).toMatchObject({
      hold: true,
      holdBy: ["u_owner"],
      following: false,
    })

    for (const q of captured) {
      const plan = origPrepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as Array<{ detail: string }>
      expect(
        plan.some((r) => /\bSCAN\b/.test(r.detail)),
        `Unexpected SCAN in auto-unblock SQL:\n${q.sql}\n${plan.map((r) => r.detail).join("\n")}`,
      ).toBe(false)
    }
  })
})

import { afterEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { banUserFromServer } from "../../src/db/queries/community/ban"
import { softDeleteBot } from "../../src/db/queries/community/bot"
import {
  appendBotTaskEvent,
  BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE,
  getOwnerBotTaskDetailData,
  hasOwnerBotTasks,
  listBotTaskEventsPage,
  listOwnerBotTaskData,
} from "../../src/db/queries/community/bot-task"
import { deleteChannelMemberAndChildParticipants } from "../../src/db/queries/community/channel"
import { cleanupDroppedPermissionState } from "../../src/db/queries/community/channel-permission-cleanup"
import {
  getMessageMark,
  getMessageMarkWithBlockedByHandles,
  listOtherBotMarks,
  markMessage,
  unmarkMessage,
} from "../../src/db/queries/community/mark"
import { getUsersByHandlesInternal } from "../../src/db/queries/user"
import { softDeleteMessage } from "../../src/db/queries/community/message-delete"
import { createMigratedDb } from "../helpers/migrated-db"

describe("communityBotTask queries (migrated SQLite + EQP + soft-delete)", () => {
  const handles: Array<ReturnType<typeof createMigratedDb>> = []

  afterEach(() => {
    for (const h of handles.splice(0)) h.sqlite.close()
  })

  function seedFixture() {
    const store = createMigratedDb()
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
      .toEqual({ activeMarks: [], activePeerMarks: [], recentDoneEvents: [], activeDoneParticipants: [] })
    expect(await getOwnerBotTaskDetailData(db, { botIds: [], messageId: "m_pub", channelId: "ch_pub" }))
      .toEqual({
        activeMarks: [],
        doneEvents: [],
        ownerDoneHit: false,
        eventBotIds: [],
        events: [],
        hasMoreEvents: false,
        directReplies: [],
        threadReplies: [],
        hasMoreThreadReplies: false,
        threadChannelId: null,
        threadArchived: false,
        sourceHasAttachments: false,
      })

    // Mark -> unmark -> re-mark (re-open) + side-thread mark inheritance (th_pub inherits anchor ch_pub)
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "First pass" })
    expect(await hasOwnerBotTasks(db, "u_owner", ["b_alli"], "2026-12-15T00:00:00.000Z")).toBe(true)
    await unmarkMessage(db, { userId: "b_alli", messageId: "m_pub" })
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Investigating" })
    await markMessage(db, { userId: "b_alli", channelId: "th_pub", messageId: "m_thread_msg", note: "Thread task" })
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
    expect(overview.activeMarks.map((r) => [r.botId, r.messageId, r.blocked]).sort()).toEqual([["b_alli", "m_pub", 1], ["b_alli", "m_thread_msg", 0]])
    expect(overview.activeDoneParticipants.map((r) => [r.botId, r.messageId]).sort()).toEqual([["b_sam", "m_done"], ["b_sam", "m_pub"]])
    expect(overview.recentDoneEvents.map((r) => r.messageId)).toEqual(["m_done", "m_pub"])
    expect(overview.activeMarks.some((r) => r.messageId === "m_priv")).toBe(false)
    expect(overview.recentDoneEvents.some((r) => r.messageId === "m_priv")).toBe(false)

    // P1-1 EQP: activeDoneParticipants drives from json_each -> idx_bot_task_event_message_created (0 full scan / 0 TEMP B-TREE)
    const eqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT community_bot_task_event.bot_id, community_bot_task_event.message_id, community_bot_task_event.note, community_bot_task_event.created_at
      FROM json_each('["m_pub"]') AS active_msg
      CROSS JOIN community_bot_task_event
      WHERE community_bot_task_event.message_id = CAST(active_msg.value AS TEXT)
        AND community_bot_task_event.kind = 'done'
    `).all() as Array<{ detail: string }>
    expect(eqp.some((r) => r.detail.includes("idx_bot_task_event_message_created"))).toBe(true)
    expect(eqp.some((r) => r.detail.includes("idx_bot_task_event_owner_kind_created"))).toBe(false)
    expect(eqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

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

    // P0-1 EQP: eventBotRows seeks idx_bot_task_event_message_created with 0 SCAN and 0 TEMP B-TREE
    const eventBotsEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT bot_id FROM community_bot_task_event WHERE message_id = 'm_pub'
    `).all() as Array<{ detail: string }>
    expect(eventBotsEqp.some((r) => r.detail.includes("idx_bot_task_event_message_created"))).toBe(true)
    expect(eventBotsEqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(eventBotsEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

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
    expect(cycleCheck.eventBotIds.sort()).toEqual(["b_alli", "b_sam"])
    sqlite.prepare("UPDATE community_message SET reply_to_id = NULL WHERE id = 'm_pub'").run()
    sqlite.prepare("DELETE FROM community_message WHERE id IN ('m_cyc_b', 'm_cyc_c')").run()

    // P2-2: ownerDoneHit filters strictly to active uniqueBotIds even when ownerUserId matches an unbound/excluded bot
    const nonOwnerProbe = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli"], messageId: "m_done", channelId: "ch_pub" })
    expect(nonOwnerProbe.ownerDoneHit).toBe(false)
    const unboundOwnedBotProbe = await getOwnerBotTaskDetailData(db, {
      ownerUserId: "u_owner",
      botIds: ["b_alli"],
      messageId: "m_done",
      channelId: "ch_pub",
    })
    expect(unboundOwnedBotProbe.ownerDoneHit).toBe(false)

    // Verify doneEvents EQP (0 SCAN, 0 TEMP B-TREE)
    const doneEventsEqp = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, bot_id, note, created_at
      FROM community_bot_task_event
      WHERE message_id = 'm_pub' AND kind = 'done'
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    `).all() as Array<{ detail: string }>
    expect(doneEventsEqp.some((r) => r.detail.includes("idx_bot_task_event_message_created"))).toBe(true)
    expect(doneEventsEqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false)
    expect(doneEventsEqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false)

    // Detail with multi-turn reply chain + deleted intermediate bridge + side thread (m_pub) and without thread (m_done)
    const detail = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli", "b_sam"], messageId: "m_pub", channelId: "ch_pub" })
    expect(detail.activeMarks).toHaveLength(1)
    expect(detail.activeMarks[0]).toMatchObject({ botId: "b_alli", botName: "Alli", botIsBot: true, botOwnerUserId: "u_owner", blockedBy: '["u_owner"]' })
    expect(detail.events.map((e) => [e.botId, e.kind])).toEqual([["b_alli", "blocked"], ["b_sam", "done"]])
    expect(detail.events[0]).toMatchObject({ botName: "Alli", botIsBot: true, blockedBy: '["u_owner"]' })
    expect(detail.directReplies.map((r) => r.id).sort()).toEqual(["m_reply", "m_reply_2", "m_reply_3", "m_reply_4", "m_reply_after_deleted"])
    expect(detail.directReplies.some((r) => r.id === "m_reply_deleted")).toBe(false)
    expect(detail.directReplies.every((r) => r.hasAttachments === false)).toBe(true)
    expect(detail.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg"])
    expect(detail.threadReplies[0]?.hasAttachments).toBe(false)
    expect(detail.threadChannelId).toBe("th_pub")
    expect(detail.sourceHasAttachments).toBe(false)

    // Attachment existence probe returns true ONLY for messages that actually have attachments
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("att_src", "u_owner", "k/src.png", "src.png", "2026-12-20T01:00:00.000Z")
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)")
      .run("m_pub", "att_src")
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)")
      .run("m_thread_msg", "att_src")
    const detailWithAtt = await getOwnerBotTaskDetailData(db, { botIds: ["b_alli", "b_sam"], messageId: "m_pub", channelId: "ch_pub" })
    expect(detailWithAtt.sourceHasAttachments).toBe(true)
    expect(detailWithAtt.threadReplies.find((r) => r.id === "m_thread_msg")?.hasAttachments).toBe(true)
    expect(detailWithAtt.directReplies.every((r) => r.hasAttachments === false)).toBe(true)

    const doneDetail = await getOwnerBotTaskDetailData(db, { botIds: ["b_sam"], messageId: "m_done", channelId: "ch_pub" })
    expect(doneDetail.threadReplies).toEqual([])
    expect(doneDetail.threadChannelId).toBeNull()
    expect(doneDetail.sourceHasAttachments).toBe(false)

    // Newest-first cursor pagination EQP + real multi-page read on events & folded scalar-subquery thread replies (0 SCAN, 0 full TEMP B-TREE)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_msg_2", "u_owner", "Thread reply 2", "2026-12-20T01:06:00.000Z", "th_pub", 2)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES (?, ?, ?, 'default', ?, ?, ?)")
      .run("m_thread_msg_3", "b_alli", "Thread reply 3", "2026-12-20T01:07:00.000Z", "th_pub", 3)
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
        AND cm.created_at <= '2026-12-20T01:07:00.000Z'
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
      before: { createdAt: "2026-12-20T01:06:00.000Z", id: "m_thread_msg_2" },
    })
    expect(page2.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg"])
    expect(page2.hasMoreThreadReplies).toBe(false)
    expect(page2.doneEvents.map((e) => e.botId)).toEqual(["b_sam"])
    expect(page2.ownerDoneHit).toBe(true)

    // P0-2: listBotTaskEventsPage excludes hidden peer bot IDs in SQL using idx_bot_task_event_message_created
    const filteredEvents = await listBotTaskEventsPage(db, {
      messageId: "m_pub",
      limit: 10,
      excludeBotIds: ["b_alli"],
    })
    expect(filteredEvents.events.map((e) => e.botId)).toEqual(["b_sam"])
    expect(filteredEvents.hasMoreEvents).toBe(false)
    const filteredEventsWithBefore = await listBotTaskEventsPage(db, {
      messageId: "m_pub",
      limit: 10,
      before: { createdAt: "2026-12-20T00:15:00.000Z", id: "zzz" },
      excludeBotIds: ["b_alli"],
    })
    expect(filteredEventsWithBefore.events.map((e) => e.botId)).toEqual(["b_sam"])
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
      clearMarks: true, clearBotFollows: false, clearChildNotify: false, clearThreadPins: false,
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
})

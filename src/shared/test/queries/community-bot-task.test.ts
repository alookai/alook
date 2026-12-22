import { afterEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { softDeleteBot } from "../../src/db/queries/community/bot"
import {
  appendBotTaskEvent,
  BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE,
  getOwnerBotTaskDetailData,
  listOwnerBotTaskData,
  pruneBotTaskEvents,
  resetBotTaskPruneCadenceForTests,
} from "../../src/db/queries/community/bot-task"
import { getMessageMark, listOtherBotMarks, markMessage, unmarkMessage } from "../../src/db/queries/community/mark"
import { softDeleteMessage } from "../../src/db/queries/community/message-delete"
import { createMigratedDb } from "../helpers/migrated-db"

describe("communityBotTask queries (migrated SQLite + EQP + soft-delete)", () => {
  const handles: Array<ReturnType<typeof createMigratedDb>> = []

  afterEach(() => {
    resetBotTaskPruneCadenceForTests()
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
    const { db } = seedFixture()

    expect(await listOwnerBotTaskData(db, { ownerUserId: "u_owner", botIds: [], visibleAnchorChannelIds: ["ch_pub"], doneSinceIso: "2026-12-15T00:00:00.000Z" }))
      .toEqual({ activeMarks: [], recentDoneEvents: [], activeDoneParticipants: [] })
    expect(await getOwnerBotTaskDetailData(db, { ownerUserId: "u_owner", botIds: [], messageId: "m_pub", channelId: "ch_pub" }))
      .toEqual({ activeMarks: [], events: [], directReplies: [], threadReplies: [] })

    // Running -> blocked -> idempotent re-set -> resumed
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Investigating" })
    expect((await getMessageMark(db, "b_alli", "m_pub"))?.blocked).toBe(false)
    await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", note: "Blocked on decision", blocked: true, following: false })
    expect((await getMessageMark(db, "b_alli", "m_pub"))).toMatchObject({ blocked: true, following: false, note: "Blocked on decision" })
    expect(await markMessage(db, { userId: "b_alli", channelId: "ch_pub", messageId: "m_pub", blocked: true })).toBeNull()

    // Other bot sees blocked: true in listOtherBotMarks
    const peerMarks = await listOtherBotMarks(db, "b_sam", ["m_pub"])
    expect(peerMarks.get("m_pub")).toEqual([expect.objectContaining({ handle: "@Alli#6011", blocked: true, note: "Blocked on decision" })])

    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub", kind: "blocked", note: "Blocked on decision", createdAt: "2026-12-20T00:10:00.000Z" })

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
    expect(overview.activeMarks.map((r) => [r.botId, r.messageId, r.blocked])).toEqual([["b_alli", "m_pub", 1]])
    expect(overview.activeDoneParticipants.map((r) => [r.botId, r.messageId])).toEqual([["b_sam", "m_pub"]])
    expect(overview.recentDoneEvents.map((r) => r.messageId)).toEqual(["m_done", "m_pub"])
    expect(overview.activeMarks.some((r) => r.messageId === "m_priv")).toBe(false)
    expect(overview.recentDoneEvents.some((r) => r.messageId === "m_priv")).toBe(false)

    // Detail with thread replies (m_pub) and without thread (m_done)
    const detail = await getOwnerBotTaskDetailData(db, { ownerUserId: "u_owner", botIds: ["b_alli", "b_sam"], messageId: "m_pub", channelId: "ch_pub" })
    expect(detail.activeMarks).toHaveLength(1)
    expect(detail.events.map((e) => [e.botId, e.kind])).toEqual([["b_alli", "blocked"], ["b_sam", "done"]])
    expect(detail.directReplies.map((r) => r.id)).toEqual(["m_reply"])
    expect(detail.threadReplies.map((r) => r.id)).toEqual(["m_thread_msg"])

    const doneDetail = await getOwnerBotTaskDetailData(db, { ownerUserId: "u_owner", botIds: ["b_sam"], messageId: "m_done", channelId: "ch_pub" })
    expect(doneDetail.threadReplies).toEqual([])
  })

  it("caps per-(bot, message) events at 50 rows and cleans up on softDeleteMessage and softDeleteBot", async () => {
    const { sqlite, db } = seedFixture()
    for (let i = 0; i < BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE + 5; i++) {
      await appendBotTaskEvent(db, {
        ownerUserId: "u_owner", botId: "b_alli", channelId: "ch_pub", messageId: "m_pub", kind: "progress",
        note: `Step ${i}`, createdAt: `2026-12-20T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      })
    }
    await pruneBotTaskEvents(db, "b_alli", "m_pub")
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE bot_id = 'b_alli' AND message_id = 'm_pub'").get() as { c: number }).c).toBe(BOT_TASK_MAX_EVENTS_PER_BOT_MESSAGE)

    // softDeleteMessage clears events for m_pub
    await softDeleteMessage(db, { messageId: "m_pub", channelId: "ch_pub" })
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE message_id = 'm_pub'").get() as { c: number }).c).toBe(0)

    // softDeleteBot clears both active marks and task events for b_sam
    await markMessage(db, { userId: "b_sam", channelId: "ch_pub", messageId: "m_done", note: "Re-opened" })
    await appendBotTaskEvent(db, { ownerUserId: "u_owner", botId: "b_sam", channelId: "ch_pub", messageId: "m_done", kind: "marked", note: "Re-opened" })
    expect(await softDeleteBot(db, "b_sam", "u_owner")).toBe(true)
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_message_mark WHERE user_id = 'b_sam'").get() as { c: number }).c).toBe(0)
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE bot_id = 'b_sam'").get() as { c: number }).c).toBe(0)
  })
})

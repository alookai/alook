import { getTableName, is } from "drizzle-orm"
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core"
import { afterEach, describe, expect, it } from "vitest"
import { createDb } from "../../src/db"
import {
  decideCreationRequest,
  getCreationRequest,
  submitCreationRequest,
} from "../../src/db/queries/community/bot-creation"
import {
  claimBotTriggerRequestForApproval,
  declineBotTriggerRequest,
  getBotTriggerRequest,
  submitBotTriggerRequest,
} from "../../src/db/queries/community/bot-trigger-request"
import { softDeleteMessage } from "../../src/db/queries/community/message-delete"
import { listDistinctTagsForChannel, listTagsForMessage } from "../../src/db/queries/community/message-tag"
import {
  decideServerSetupRequest,
  getServerSetupRequest,
  submitServerSetupRequest,
} from "../../src/db/queries/community/server-setup"
import { createMigratedDb } from "../helpers/migrated-db"

describe("softDeleteMessage on migrated SQLite (db-query-check coverage)", () => {
  const handles: Array<ReturnType<typeof createMigratedDb>> = []

  afterEach(() => {
    for (const h of handles.splice(0)) h.sqlite.close()
  })

  it("executes all read/delete/update branches cleanly with indexed plans and refcount-safe attachment cleanup", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_author", "a@example.com", "Author", "0001", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_reader", "r@example.com", "Reader", "0002", 0)
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES (?, ?, '', ?, ?, ?)")
      .run("s1", "srv", "u_author", t1, "0001")
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES (?, ?, 'general', 'text', 2, ?, ?)")
      .run("c1", "s1", t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, mention_type, embeds, created_at, channel_id, seq) VALUES (?, ?, 'first', 'default', NULL, NULL, ?, ?, 1), (?, ?, 'second', 'default', 'user', '[{\"title\":\"x\"}]', ?, ?, 2)")
      .run("m1", "u_author", t1, "c1", "m2", "u_author", t2, "c1")
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES (?, ?, 'k_shared', 'k_shared_t', 's.png', ?), (?, ?, 'k_orphan', 'k_orphan_t', 'o.png', ?)")
      .run("a_shared", "u_author", t2, "a_orphan", "u_author", t2)
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'a_shared', 0), ('m2', 'a_shared', 0), ('m2', 'a_orphan', 1)")
      .run()
    sqlite.prepare("INSERT INTO community_pin (id, channel_id, message_id, pinned_by, created_at) VALUES ('p1', 'c1', 'm2', 'u_author', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at) VALUES ('rx1', 'm2', 'u_reader', '👍', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES ('mn1', 'm2', 'u_reader', 'mention', 0)")
      .run()
    sqlite.prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_reader', 'm2', 'c1', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_message_mark (id, user_id, channel_id, message_id, created_at) VALUES ('mk1', 'u_reader', 'c1', 'm2', ?)")
      .run(t2)

    const res = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(res.deleted).toBe(true)
    expect(res.deletedThreadId).toBeNull()
    expect(res.wasPinned).toBe(true)
    expect(res.lastMessageAt).toBe(t1)
    expect(res.orphanedR2Keys.sort()).toEqual(["k_orphan", "k_orphan_t"])
    expect(res.readStateRevisions).toEqual([{ userId: "u_reader", revision: 1 }])

    // Repeat call exercises early already-deleted path cleanly.
    const again = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(again.deleted).toBe(false)
    expect(again.deletedThreadId).toBeNull()

    // Deleting last remaining message sets lastMessageAt to null and exercises no-impacted-humans branch.
    const last = await softDeleteMessage(db as never, { messageId: "m1", channelId: "c1" })
    expect(last.deleted).toBe(true)
    expect(last.deletedThreadId).toBeNull()
    expect(last.lastMessageAt).toBeNull()
    expect(last.orphanedR2Keys.sort()).toEqual(["k_shared", "k_shared_t"])
  })

  it("cascade-deletes an attached text-channel side thread, cleans replies/unread/attention/attachments, and uses indexed lookup", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"
    const t3 = "2026-08-24T01:02:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_author", "a@example.com", "Author", "0001", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_read", "r@example.com", "Reader", "0002", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_mention", "m@example.com", "Mentioned", "0003", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_todo", "t@example.com", "TodoUser", "0004", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_notify", "n@example.com", "NotifyUser", "0005", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_bot", "b@example.com", "Bot", "0006", 1)

    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'u_author', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'general', 'text', 2, ?, ?)").run(t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m1', 'u_author', 'keep', ?, 'c1', 1), ('m_root', 'u_author', 'root with thread', ?, 'c1', 2)").run(t1, t2)

    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_message_at, created_at) VALUES ('th1', 's1', 'side-thread', 'thread', 'c1', 'm_root', 'u_author', 1, ?, ?)").run(t3, t2)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('tm1', 'u_author', 'reply inside thread', ?, 'th1', 1)").run(t3)

    // Attachments:
    // - a_keep: same attachment row shared with surviving message m1
    // - a_thread_only: unique to thread reply tm1 (should be deleted + returned in orphanedR2Keys)
    // - a_thread_dup + a_other_surviving: two DISTINCT attachment rows sharing content-addressed
    //   SHA-256 r2_key & thumbnail_r2_key (a_thread_dup deleted by trigger 0106, a_other_surviving
    //   survives, so neither shared R2 key may be returned in orphanedR2Keys).
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES ('a_keep', 'u_author', 'k_keep', NULL, 'keep.png', ?), ('a_thread_only', 'u_author', 'k_thread', 'k_thread_t', 'th.png', ?), ('a_thread_dup', 'u_author', 'attachments/sha256/shared-digest', 'attachments/sha256/shared-thumb', 'dup.png', ?), ('a_other_surviving', 'u_author', 'attachments/sha256/shared-digest', 'attachments/sha256/shared-thumb', 'dup2.png', ?)").run(t3, t3, t3, t3)
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'a_keep', 0), ('m1', 'a_other_surviving', 1), ('tm1', 'a_keep', 0), ('tm1', 'a_thread_only', 1), ('tm1', 'a_thread_dup', 2)").run()

    // Thread cursor, mentions, active question todo, unread notify member, bot notify member, pin, mark.
    sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES ('u_read', 'th1', 1, 0, 1, 'tm1', ?, 0, 0), ('u_notify', 'th1', 1, 0, 0, NULL, NULL, 1, 0), ('u_bot', 'th1', 1, 0, 0, NULL, NULL, 1, 0)").run(t3)
    sqlite.prepare("INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES ('mn_th', 'tm1', 'u_mention', 'mention', 0), ('mn_bot', 'tm1', 'u_bot', 'mention', 0)").run()
    sqlite.prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_todo', 'tm1', 'th1', ?)").run(t3)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES ('cm_n', 'th1', 'u_notify', 'notify', 'added', ?, 1), ('cm_b', 'th1', 'u_bot', 'notify', 'added', ?, 1)").run(t3, t3)
    sqlite.prepare("INSERT INTO community_channel_pin (user_id, channel_id, pinned_at) VALUES ('u_read', 'th1', ?)").run(t3)
    sqlite.prepare("INSERT INTO community_message_mark (id, user_id, channel_id, message_id, created_at) VALUES ('mk_th', 'u_read', 'th1', 'tm1', ?)").run(t3)

    // Verify child-thread lookup uses uq_community_channel_parent_message (zero full table scan).
    const plan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT "id" FROM "community_channel" WHERE ("parent_channel_id" = ? AND "parent_message_id" = ? AND "parent_channel_id" IS NOT NULL AND "parent_message_id" IS NOT NULL) LIMIT 1`,
    ).all("c1", "m_root") as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(" | ")).toMatch(/SEARCH community_channel USING (?:COVERING )?INDEX uq_community_channel_parent_message/i)

    const res = await softDeleteMessage(db as never, { messageId: "m_root", channelId: "c1" })
    expect(res.deleted).toBe(true)
    expect(res.deletedThreadId).toBe("th1")
    expect(res.lastMessageAt).toBe(t1)
    expect(res.orphanedR2Keys.sort()).toEqual(["k_thread", "k_thread_t"])
    expect(res.readStateRevisions.map((r) => r.userId).sort()).toEqual([
      "u_mention",
      "u_notify",
      "u_read",
      "u_todo",
    ])

    // Side thread and every cascaded row are completely removed from SQLite.
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_channel_member WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT account_id FROM account_channel_cursor WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_mention WHERE message_id = 'tm1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT message_id FROM community_question_todo WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT channel_id FROM community_channel_pin WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message_mark WHERE channel_id = 'th1'").get()).toBeUndefined()
    // Shared attachment row and distinct-row content-addressed sibling survive; unreferenced rows are deleted by 0106 trigger.
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_keep'").get()).toBeDefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_other_surviving'").get()).toBeDefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_thread_only'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_thread_dup'").get()).toBeUndefined()
  })

  it("cascade-deletes a 0-reply empty side thread and a group_dm side thread cleanly", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T02:00:00.000Z"
    const t2 = "2026-08-24T02:01:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES ('u1', 'u1@example.com', 'U1', '0001', 0), ('u2', 'u2@example.com', 'U2', '0002', 0)").run()
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'u1', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'general', 'text', 1, ?, ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_empty', 'u1', 'empty thread root', ?, 'c1', 1)").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, created_at) VALUES ('th_empty', 's1', 'empty-thread', 'thread', 'c1', 'm_empty', 'u1', 0, ?)").run(t1)

    const emptyRes = await softDeleteMessage(db as never, { messageId: "m_empty", channelId: "c1" })
    expect(emptyRes.deleted).toBe(true)
    expect(emptyRes.deletedThreadId).toBe("th_empty")
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th_empty'").get()).toBeUndefined()

    // Group DM side thread (server_id IS NULL).
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, creator_id, message_count, last_message_at, created_at) VALUES ('gdm1', NULL, 'Team', 'group_dm', 'u1', 1, ?, ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('gm1', 'gdm1', 'u1', 'access', 'added', ?), ('gm2', 'gdm1', 'u2', 'access', 'added', ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_gdm', 'u1', 'group root', ?, 'gdm1', 1)").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_message_at, created_at) VALUES ('th_gdm', NULL, 'gdm-thread', 'thread', 'gdm1', 'm_gdm', 'u1', 1, ?, ?)").run(t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('tm_gdm', 'u2', 'gdm reply', ?, 'th_gdm', 1)").run(t2)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES ('tgm2', 'th_gdm', 'u2', 'notify', 'spoke', ?, 1)").run(t2)
    sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev) VALUES ('u2', 'th_gdm', 1, 0, 0, 1, 0)").run()

    const gdmRes = await softDeleteMessage(db as never, { messageId: "m_gdm", channelId: "gdm1" })
    expect(gdmRes.deleted).toBe(true)
    expect(gdmRes.deletedThreadId).toBe("th_gdm")
    expect(gdmRes.readStateRevisions).toEqual([{ userId: "u2", revision: 1 }])
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th_gdm'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message WHERE id = 'tm_gdm'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'gdm1'").get()).toBeDefined()
  })

  it("introspects all Drizzle schema tables referencing communityMessage.id via getTableConfig", () => {
    const schemaEntries = Object.values(createDb({} as never)._.fullSchema)
    const referencingTables = schemaEntries
      .filter((entry): entry is SQLiteTable => is(entry, SQLiteTable))
      .flatMap((table) => {
        const config = getTableConfig(table)
        return config.foreignKeys
          .filter((fk) => {
            const ref = fk.reference()
            return getTableName(ref.foreignTable) === "community_message" && ref.foreignColumns[0]?.name === "id"
          })
          .map(() => config.name)
      })
      .sort()

    expect(referencingTables).toEqual([
      "community_bot_creation_request",
      "community_bot_task_event",
      "community_bot_trigger_request",
      "community_channel",
      "community_mention",
      "community_message_attachment",
      "community_message_mark",
      "community_message_page",
      "community_message_tag",
      "community_pin",
      "community_question_todo",
      "community_reaction",
      "community_server_setup_request",
    ])
  })

  it("cleans community_message_tag and all 3 pending approval request tables on softDeleteMessage and blocks approval", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store
    const t1 = "2026-08-24T03:00:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES ('owner', 'o@example.com', 'Owner', '0001', 0, NULL), ('bot1', 'b@example.com', 'Bot1', '0002', 1, 'owner')").run()
    sqlite.prepare("INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at) VALUES ('m1', 'owner', 'Mac', 'host', 'darwin', 'arm64', ?, 'online', ?, ?)").run(
      JSON.stringify([{ id: "codex-cli", status: "healthy", reasoning: { updateMode: "live_next_turn", models: [{ id: "listed", supportedReasoningEfforts: [{ value: "high" }] }] } }]),
      t1,
      t1,
    )
    sqlite.prepare("INSERT INTO community_bot_binding (user_id, machine_id, runtime, created_at) VALUES ('bot1', 'm1', 'codex-cli', ?)").run(t1)
    sqlite.exec("UPDATE product_plan_entitlement SET value_json='10' WHERE entitlement_key='bots.max'")

    // 1. Seed a forum/channel message with all message-scoped child rows including community_message_tag & community_message_page.
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'owner', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'forum', 'forum', 2, ?, ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_keep', 'owner', 'keep', ?, 'c1', 1), ('m_tagged', 'owner', 'tagged post', ?, 'c1', 2)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES ('att_p', 'owner', 'pages/p1.tar', 'p1.tar', ?)").run(t1)
    sqlite.prepare("INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, type, title, created_at) VALUES ('pg1', 'art1', 'att_p', 'owner', 'doc', 'Doc', ?)").run(t1)
    sqlite.prepare("INSERT INTO community_message_page (message_id, page_id) VALUES ('m_tagged', 'pg1')").run()
    sqlite.prepare("INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES ('tag_keep', 'm_keep', 'c1', 'surviving'), ('tag_del_1', 'm_tagged', 'c1', 'bug'), ('tag_del_2', 'm_tagged', 'c1', 'urgent')").run()

    const tagDel = await softDeleteMessage(db, { messageId: "m_tagged", channelId: "c1" })
    expect(tagDel.deleted).toBe(true)
    expect(sqlite.prepare("SELECT id FROM community_message_tag WHERE message_id = 'm_tagged'").all()).toEqual([])
    expect(sqlite.prepare("SELECT page_id FROM community_message_page WHERE message_id = 'm_tagged'").all()).toEqual([])
    expect(await listTagsForMessage(db, "m_tagged")).toEqual([])
    expect(await listDistinctTagsForChannel(db, "c1")).toEqual(["surviving"])

    // 2. Submit real pending approval cards for all 3 request types.
    const creation = await submitCreationRequest(db, "owner", "bot1", {
      requestId: "req-bc-del",
      bots: [{ name: "NewBot", machineId: "m1", backendId: "codex-cli", model: "listed", reason: "Helper" }],
    })
    const trigger = await submitBotTriggerRequest(db, "owner", "bot1", {
      requestId: "req-bt-del",
      action: "create",
      provider: "telegram",
      name: "TG",
      instruction: "Reply",
      reason: "Connect",
    })
    const setup = await submitServerSetupRequest(db, "owner", "bot1", {
      requestId: "req-ss-del",
      name: "Lab",
      reason: "Organize",
    })

    // Soft-delete each approval card message.
    for (const row of [creation.row, trigger.row, setup.row]) {
      const res = await softDeleteMessage(db, { messageId: row.messageId, channelId: row.channelId })
      expect(res.deleted).toBe(true)
    }

    // All 3 child tables have 0 surviving rows for those messages.
    expect(sqlite.prepare("SELECT id FROM community_bot_creation_request WHERE id = 'req-bc-del'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_bot_trigger_request WHERE id = 'req-bt-del'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_server_setup_request WHERE id = 'req-ss-del'").get()).toBeUndefined()

    // Approval & decline service paths all reject with 404 REQUEST_NOT_FOUND.
    await expect(decideCreationRequest(db, "owner", "req-bc-del", "approve")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(claimBotTriggerRequestForApproval(db, "owner", "req-bt-del")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(declineBotTriggerRequest(db, "owner", "req-bt-del")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(decideServerSetupRequest(db, "owner", "req-ss-del", "approve")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })

    // 3. Defense-in-depth: pre-existing orphan pending rows whose message already has deleted_at IS NOT NULL also fail with 404.
    const orphanCreation = await submitCreationRequest(db, "owner", "bot1", {
      requestId: "req-bc-orphan",
      bots: [{ name: "GhostBot", machineId: "m1", backendId: "codex-cli", model: "listed", reason: "Ghost" }],
    })
    const orphanTrigger = await submitBotTriggerRequest(db, "owner", "bot1", {
      requestId: "req-bt-orphan",
      action: "create",
      provider: "telegram",
      name: "GhostTG",
      instruction: "Reply",
      reason: "Ghost",
    })
    const orphanSetup = await submitServerSetupRequest(db, "owner", "bot1", {
      requestId: "req-ss-orphan",
      name: "GhostLab",
      reason: "Ghost",
    })
    for (const row of [orphanCreation.row, orphanTrigger.row, orphanSetup.row]) {
      sqlite.prepare("UPDATE community_message SET deleted_at = ? WHERE id = ?").run(t1, row.messageId)
    }

    expect(await getCreationRequest(db, "req-bc-orphan", { ownerId: "owner" })).toBeNull()
    expect(await getBotTriggerRequest(db, "req-bt-orphan", { ownerId: "owner" })).toBeNull()
    expect(await getServerSetupRequest(db, "req-ss-orphan", { ownerId: "owner" })).toBeNull()

    await expect(decideCreationRequest(db, "owner", "req-bc-orphan", "approve")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(decideCreationRequest(db, "owner", "req-bc-orphan", "decline")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(claimBotTriggerRequestForApproval(db, "owner", "req-bt-orphan")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(declineBotTriggerRequest(db, "owner", "req-bt-orphan")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(decideServerSetupRequest(db, "owner", "req-ss-orphan", "approve")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })
    await expect(decideServerSetupRequest(db, "owner", "req-ss-orphan", "decline")).rejects.toMatchObject({ code: "REQUEST_NOT_FOUND", status: 404 })

    // Zero bots or servers were created from rejected approvals.
    expect(sqlite.prepare("SELECT count(*) AS n FROM user WHERE isBot = 1").get()).toEqual({ n: 1 })
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_server").get()).toEqual({ n: 1 })
  })

  it("ignores surviving type=system messages when recomputing channel lastMessageAt on softDeleteMessage", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"
    const t3 = "2026-08-24T01:02:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES ('u_a', 'a@example.com', 'A', '0001', 0)").run()
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'u_a', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'general', 'text', 3, ?, ?)").run(t3, t1)
    sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq)
      VALUES ('m1', 'u_a', 'first real', 'default', ?, 'c1', 1),
             ('m2_sys', 'u_a', 'system notice', 'system', ?, 'c1', 2),
             ('m3', 'u_a', 'latest real', 'default', ?, 'c1', 3)
    `).run(t1, t2, t3)

    const delLatest = await softDeleteMessage(db as never, { messageId: "m3", channelId: "c1" })
    expect(delLatest.deleted).toBe(true)
    expect(delLatest.lastMessageAt).toBe(t1)

    const delFirst = await softDeleteMessage(db as never, { messageId: "m1", channelId: "c1" })
    expect(delFirst.deleted).toBe(true)
    expect(delFirst.lastMessageAt).toBeNull()
  })

  it("prunes community_bot_channel_follow only when deleting a bot's last following mark in channel", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"

    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('u_owner', 'o@example.com', 'Owner', '0001', 0, NULL),
        ('bot_one', 'b1@bots.test', 'BotOne', '1001', 1, 'u_owner'),
        ('bot_two', 'b2@bots.test', 'BotTwo', '1002', 1, 'u_owner'),
        ('bot_forum', 'bf@bots.test', 'BotForum', '1003', 1, 'u_owner');
      INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator)
      VALUES ('s1', 'srv', '', 'u_owner', '${t1}', '0001');
      INSERT INTO community_channel (
        id, server_id, name, type, message_count, last_message_at, created_at
      ) VALUES
        ('c1', 's1', 'general', 'text', 2, '${t2}', '${t1}'),
        ('f1', 's1', 'forum', 'forum', 1, '${t1}', '${t1}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('m1', 'u_owner', 'first', 'default', '${t1}', 'c1', 1),
        ('m2', 'u_owner', 'second', 'default', '${t2}', 'c1', 2),
        ('f_open', 'u_owner', 'opener', 'default', '${t1}', 'f1', 1);
      INSERT INTO community_channel (
        id, server_id, name, type, parent_channel_id, parent_message_id,
        message_count, last_message_at, created_at
      ) VALUES ('f_th', 's1', 'post', 'thread', 'f1', 'f_open', 1, '${t2}', '${t1}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq)
      VALUES ('f_rep', 'u_owner', 'reply', 'default', '${t2}', 'f_th', 1);
      INSERT INTO community_message_mark (id, user_id, channel_id, message_id, following, created_at) VALUES
        ('mk_b1_m1', 'bot_one', 'c1', 'm1', 1, '${t1}'),
        ('mk_b2_m1', 'bot_two', 'c1', 'm1', 1, '${t1}'),
        ('mk_b2_m2', 'bot_two', 'c1', 'm2', 1, '${t2}'),
        ('mk_bf_open', 'bot_forum', 'f1', 'f_open', 1, '${t1}'),
        ('mk_bf_rep', 'bot_forum', 'f_th', 'f_rep', 1, '${t2}');
      INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at) VALUES
        ('bot_one', 'c1', 's1', '${t1}', '${t1}'),
        ('bot_two', 'c1', 's1', '${t1}', '${t1}'),
        ('bot_forum', 'f_th', 's1', '${t1}', '${t1}');
    `)

    // Deleting m1 removes bot_one's ONLY following mark (pruned) while bot_two still has m2 (preserved).
    const res1 = await softDeleteMessage(db as never, { messageId: "m1", channelId: "c1" })
    expect(res1.deleted).toBe(true)
    expect(res1.unfollowedBots).toEqual([{ botId: "bot_one", ownerUserId: "u_owner" }])
    const followsAfter1 = sqlite
      .prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'c1' ORDER BY bot_id")
      .all()
    expect(followsAfter1).toEqual([{ bot_id: "bot_two" }])

    // Deleting m2 removes bot_two's last following mark -> pruned now too.
    const res2 = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(res2.deleted).toBe(true)
    expect(res2.unfollowedBots).toEqual([{ botId: "bot_two", ownerUserId: "u_owner" }])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'c1'").all(),
    ).toEqual([])

    // Deleting f_rep in forum thread preserves bot_forum follow because bot_forum still marks f_open.
    const resForum = await softDeleteMessage(db as never, { messageId: "f_rep", channelId: "f_th" })
    expect(resForum.deleted).toBe(true)
    expect(resForum.unfollowedBots).toEqual([])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'f_th'").all(),
    ).toEqual([{ bot_id: "bot_forum" }])

    // Non-forum side threads (text + group_dm) and direct Group DM (server_id IS NULL):
    // Always prune direct community_bot_channel_follow in D1, suppressing WS only when parent-root mark remains.
    sqlite.exec(`
      INSERT INTO community_channel (
        id, server_id, name, type, message_count, last_message_at, created_at
      ) VALUES ('gdm1', NULL, 'Squad', 'group_dm', 2, '${t2}', '${t1}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('txt_root', 'u_owner', 'text root', 'default', '${t1}', 'c1', 3),
        ('gdm_root', 'u_owner', 'gdm root', 'default', '${t1}', 'gdm1', 1),
        ('gdm_msg', 'u_owner', 'gdm msg', 'default', '${t2}', 'gdm1', 2);
      INSERT INTO community_channel (
        id, server_id, name, type, parent_channel_id, parent_message_id,
        message_count, last_message_at, created_at
      ) VALUES
        ('th_text', 's1', 'txt-sub', 'thread', 'c1', 'txt_root', 1, '${t2}', '${t1}'),
        ('th_gdm', NULL, 'gdm-sub', 'thread', 'gdm1', 'gdm_root', 1, '${t2}', '${t1}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('txt_sub_rep', 'u_owner', 'txt reply', 'default', '${t2}', 'th_text', 1),
        ('gdm_sub_rep', 'u_owner', 'gdm reply', 'default', '${t2}', 'th_gdm', 1);
      INSERT INTO community_message_mark (id, user_id, channel_id, message_id, following, created_at) VALUES
        ('mk_b1_txt_root', 'bot_one', 'c1', 'txt_root', 1, '${t1}'),
        ('mk_b1_txt_rep', 'bot_one', 'th_text', 'txt_sub_rep', 1, '${t2}'),
        ('mk_b2_txt_rep', 'bot_two', 'th_text', 'txt_sub_rep', 1, '${t2}'),
        ('mk_b1_gdm_root', 'bot_one', 'gdm1', 'gdm_root', 1, '${t1}'),
        ('mk_b1_gdm_rep', 'bot_one', 'th_gdm', 'gdm_sub_rep', 1, '${t2}'),
        ('mk_b2_gdm_rep', 'bot_two', 'th_gdm', 'gdm_sub_rep', 1, '${t2}'),
        ('mk_b2_gdm_msg', 'bot_two', 'gdm1', 'gdm_msg', 1, '${t2}');
      INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at) VALUES
        ('bot_one', 'th_text', 's1', '${t1}', '${t1}'),
        ('bot_two', 'th_text', 's1', '${t1}', '${t1}'),
        ('bot_one', 'th_gdm', NULL, '${t1}', '${t1}'),
        ('bot_two', 'th_gdm', NULL, '${t1}', '${t1}'),
        ('bot_two', 'gdm1', NULL, '${t1}', '${t1}');
    `)

    // Text side thread: BOTH direct rows pruned in D1; WS emitted only for bot_two (bot_one keeps txt_root mark).
    const resTxtSub = await softDeleteMessage(db as never, { messageId: "txt_sub_rep", channelId: "th_text" })
    expect(resTxtSub.deleted).toBe(true)
    expect(resTxtSub.unfollowedBots).toEqual([{ botId: "bot_two", ownerUserId: "u_owner" }])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'th_text'").all(),
    ).toEqual([])

    // Group DM side thread: BOTH direct rows pruned in D1; WS emitted only for bot_two (bot_one keeps gdm_root).
    const resGdmSub = await softDeleteMessage(db as never, { messageId: "gdm_sub_rep", channelId: "th_gdm" })
    expect(resGdmSub.deleted).toBe(true)
    expect(resGdmSub.unfollowedBots).toEqual([{ botId: "bot_two", ownerUserId: "u_owner" }])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'th_gdm'").all(),
    ).toEqual([])

    // Direct Group DM (server_id IS NULL): prunes follow and returns unfollowedBots.
    const resGdmDirect = await softDeleteMessage(db as never, { messageId: "gdm_msg", channelId: "gdm1" })
    expect(resGdmDirect.deleted).toBe(true)
    expect(resGdmDirect.unfollowedBots).toEqual([{ botId: "bot_two", ownerUserId: "u_owner" }])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'gdm1'").all(),
    ).toEqual([])
  })

  it("retries when a concurrent bot following mark is inserted before batch execution", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store
    const t1 = "2026-08-24T01:00:00.000Z"

    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId) VALUES
        ('u_owner', 'o@example.com', 'Owner', '0001', 0, NULL),
        ('bot_race', 'br@bots.test', 'BotRace', '1009', 1, 'u_owner');
      INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator)
      VALUES ('s1', 'srv', '', 'u_owner', '${t1}', '0001');
      INSERT INTO community_channel (
        id, server_id, name, type, message_count, last_message_at, created_at
      ) VALUES ('c1', 's1', 'general', 'text', 1, '${t1}', '${t1}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq)
      VALUES ('m_race', 'u_owner', 'race msg', 'default', '${t1}', 'c1', 1);
    `)

    const origBatch = db.batch.bind(db)
    let batchCalls = 0
    let stateAfterAttempt1: { deletedAt: string | null; marks: number; follows: number } | null = null
    const wrappedDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      async batch(stmts: Parameters<typeof origBatch>[0]) {
        batchCalls += 1
        if (batchCalls === 1) {
          sqlite
            .prepare(`
              INSERT INTO community_message_mark
                (id, user_id, channel_id, message_id, following, created_at)
              VALUES (?, ?, ?, ?, ?, ?)
            `)
            .run("mk_race", "bot_race", "c1", "m_race", 1, t1)
          sqlite
            .prepare(`
              INSERT INTO community_bot_channel_follow
                (bot_id, channel_id, server_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?)
            `)
            .run("bot_race", "c1", "s1", t1, t1)
        }
        const out = await origBatch(stmts)
        if (batchCalls === 1) {
          const msg = sqlite
            .prepare("SELECT deleted_at FROM community_message WHERE id = 'm_race'")
            .get() as { deleted_at: string | null }
          const marks = (
            sqlite
              .prepare("SELECT COUNT(*) AS n FROM community_message_mark WHERE message_id = 'm_race'")
              .get() as { n: number }
          ).n
          const follows = (
            sqlite
              .prepare("SELECT COUNT(*) AS n FROM community_bot_channel_follow WHERE channel_id = 'c1'")
              .get() as { n: number }
          ).n
          stateAfterAttempt1 = { deletedAt: msg.deleted_at, marks, follows }
        }
        return out
      },
    })

    const res = await softDeleteMessage(wrappedDb as never, { messageId: "m_race", channelId: "c1" })
    expect(batchCalls).toBe(2)
    expect(stateAfterAttempt1).toEqual({ deletedAt: null, marks: 1, follows: 1 })
    expect(res.deleted).toBe(true)
    expect(res.unfollowedBots).toEqual([{ botId: "bot_race", ownerUserId: "u_owner" }])
    expect(
      sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'c1'").all(),
    ).toEqual([])
    expect(
      sqlite.prepare("SELECT id FROM community_message_mark WHERE message_id = 'm_race'").all(),
    ).toEqual([])
  })
})

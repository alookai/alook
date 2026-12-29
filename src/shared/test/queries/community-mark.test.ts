import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync, readdirSync } from "node:fs"
import type { Database } from "../../src/db"
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema"
import { user } from "../../src/db/schema"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as marks from "../../src/db/queries/community/mark"
import { listMarkedBotIdsWithVisibleMarks } from "../../src/db/queries/community/batch-resync"
import { listAccessVisibleAnchorScopeForUser } from "../../src/db/queries/community/agent-inbox"
import { createMigratedDb } from "../helpers/migrated-db"

function countDb(responses: Array<Array<{ count: number }>>) {
  let call = 0
  const select = vi.fn(() => {
    const rows = responses[call++] ?? []
    const chain: any = {}
    chain.from = vi.fn(() => chain)
    chain.where = vi.fn(() => Promise.resolve(rows))
    return chain
  })
  return { select } as any
}

describe("countMarksForUser", () => {
  it("returns zero without querying for an empty visibility scope", async () => {
    const db = countDb([])
    await expect(marks.countMarksForUser(db, "u1", {
      visibleChannelIds: [],
    })).resolves.toBe(0)
    expect(db.select).not.toHaveBeenCalled()
  })

  it("sums every visibility chunk beyond D1's 100-parameter boundary", async () => {
    const db = countDb([[{ count: 100 }], [{ count: 1 }]])
    const visibleChannelIds = Array.from({ length: 101 }, (_, index) => `c${index}`)
    await expect(marks.countMarksForUser(db, "u1", {
      visibleChannelIds,
    })).resolves.toBe(101)
    expect(db.select).toHaveBeenCalledTimes(2)
  })
})

describe("durable mark notes", () => {
  let sqlite: Sqlite.Database
  let db: Database
  const own = { userId: "owner", channelId: "channel", messageId: "message" }
  const createdAt = "2026-01-01T00:00:00.000Z"

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-11-11T12:00:00.000Z"))
    sqlite = new Sqlite(":memory:")
    sqlite.pragma("foreign_keys = ON")
    const migrations = new URL("../../../web/migrations/", import.meta.url)
    const noteMigration = "0112_community_message_mark_note.sql"
    const timeMigration = "0115_community_mark_updated_at.sql"
    const followMigration = "0150_mark_follow.sql"
    const taskMarksMigration = "0167_bot_task_marks.sql"
    const blockedByMigration = "0169_bot_mark_blocked_by.sql"
    const botTaskDoneIdxMigration = "0174_bot_task_event_done_idx.sql"
    const markHoldMigration = "0175_bot_mark_hold.sql"
    const markHoldByMigration = "0176_bot_mark_hold_by.sql"
    for (const file of readdirSync(migrations).filter(file => file.endsWith(".sql") && file !== noteMigration && file !== timeMigration && file !== followMigration && file !== taskMarksMigration && file !== blockedByMigration && file !== botTaskDoneIdxMigration && file !== markHoldMigration && file !== markHoldByMigration).sort()) {
      sqlite.exec(readFileSync(new URL(file, migrations), "utf8"))
    }
    const seed = drizzle(sqlite)
    for (const id of ["owner", "other"]) seed.insert(user).values({ id, name: id, email: `${id}@mark.test`, discriminator: "0001", createdAt, updatedAt: createdAt }).run()
    seed.insert(communityServer).values({ id: "server", name: "test", discriminator: "0001", ownerId: "owner", createdAt }).run()
    for (const id of ["channel", "hidden"]) seed.insert(communityChannel).values({ id, name: id, type: "text", serverId: "server", createdAt }).run()
    seed.insert(communityMessage).values({ id: "message", channelId: "channel", authorId: "owner", seq: 1, content: "task body", createdAt }).run()
    seed.insert(communityMessage).values({ id: "hidden-message", channelId: "hidden", authorId: "owner", seq: 1, content: "hidden task", createdAt }).run()
    sqlite.prepare("INSERT INTO community_message_mark (id,user_id,channel_id,message_id,created_at) VALUES (?,?,?,?,?)").run("old", "owner", "channel", "message", createdAt)
    sqlite.exec(readFileSync(new URL(noteMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(timeMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(followMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(taskMarksMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(blockedByMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(botTaskDoneIdxMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(markHoldMigration, migrations), "utf8"))
    sqlite.exec(readFileSync(new URL(markHoldByMigration, migrations), "utf8"))
    db = drizzle(sqlite) as unknown as Database
  })
  afterEach(() => { sqlite.close(); vi.useRealTimers() })

  it("migrates existing marks to null without changing identity, time, or unique constraints", async () => {
    expect(await marks.getMessageMark(db, "owner", "message")).toEqual({ id: "old", note: null, following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: null })
    expect(await marks.markMessage(db, own)).toBeNull()
    expect(sqlite.prepare("SELECT id,created_at,note,following,hold,hold_by FROM community_message_mark").get()).toEqual({ id: "old", created_at: createdAt, note: null, following: 1, hold: 0, hold_by: null })
  })

  it("keeps legacy time unknown and only timestamps actual creates/changes", async () => {
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ updatedAt: null })
    expect(await marks.markMessage(db, own)).toBeNull()
    expect(await marks.markMessage(db, { ...own, note: null })).toBeNull()
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ updatedAt: null })
    await marks.markMessage(db, { ...own, note: "working" })
    const first = "2026-11-11T12:00:00.000Z"
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ updatedAt: first })
    vi.setSystemTime(new Date("2026-11-11T13:00:00.000Z"))
    expect(await marks.markMessage(db, own)).toBeNull()
    expect(await marks.markMessage(db, { ...own, note: "working" })).toBeNull()
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ updatedAt: first })
    await marks.markMessage(db, { ...own, note: null })
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ note: null, updatedAt: "2026-11-11T13:00:00.000Z" })
    await marks.unmarkMessage(db, own)
    vi.setSystemTime(new Date("2026-11-11T14:00:00.000Z"))
    await marks.markMessage(db, own)
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ note: null, updatedAt: "2026-11-11T14:00:00.000Z" })
  })

  it("edits progress atomically while preserving identity/time and idempotency; omission keeps it", async () => {
    const note = "接口完成，等待验收\n下一步：评审"
    expect(await marks.markMessage(db, { ...own, note })).toMatchObject({ id: "old", createdAt, note })
    expect(await marks.markMessage(db, { ...own, note })).toBeNull()
    expect(await marks.markMessage(db, own)).toBeNull()
    expect(await marks.getMessageMark(db, "owner", "message")).toEqual({ id: "old", note, following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-11-11T12:00:00.000Z" })
    expect(await marks.markMessage(db, { ...own, note: "" })).toMatchObject({ note: "" })
    expect(await marks.markMessage(db, { ...own, note: null })).toMatchObject({ id: "old", createdAt, note: null })
    expect(await marks.markMessage(db, { ...own, note: null })).toBeNull()
  })

  it.each([undefined, null, "new task"])("creates a mark with note %j", async note => {
    await marks.unmarkMessage(db, own)
    expect(await marks.markMessage(db, { ...own, note })).toMatchObject({ note: note ?? null })
  })

  it("isolates actors when reading, editing and removing notes on the same message", async () => {
    await marks.markMessage(db, { ...own, note: "owner progress" })
    expect(await marks.getMessageMark(db, "other", "message")).toBeNull()
    expect(await marks.unmarkMessage(db, { userId: "other", messageId: "message" })).toBeNull()
    await marks.markMessage(db, { ...own, userId: "other", note: "other progress" })
    expect(await marks.getMessageMark(db, "owner", "message")).toEqual({ id: "old", note: "owner progress", following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-11-11T12:00:00.000Z" })
    await marks.unmarkMessage(db, { userId: "other", messageId: "message" })
    expect(await marks.getMessageMark(db, "owner", "message")).toEqual({ id: "old", note: "owner progress", following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-11-11T12:00:00.000Z" })
  })

  it("toggles mark following state without deleting marks and lists/unfollows active channel marks", async () => {
    const seed = drizzle(sqlite)
    seed.insert(communityMessage).values({ id: "message-2", channelId: "channel", authorId: "owner", seq: 2, content: "second task", createdAt }).run()
    seed.insert(communityMessage).values({ id: "opener-msg", channelId: "hidden", authorId: "owner", seq: 2, content: "forum opener", createdAt }).run()

    // Unfollow existing mark without removing it, keeping note updates independent of follow flag.
    expect(await marks.markMessage(db, { ...own, following: false, note: "parked" })).toMatchObject({ id: "old", following: 0, note: "parked" })
    expect(await marks.markMessage(db, { ...own, following: false })).toBeNull()
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ following: false, note: "parked" })
    expect(await marks.markMessage(db, { ...own, note: "still parked" })).toMatchObject({ following: 0, note: "still parked" })

    // Persist hold + holdBy cleanly (incl. single-query handle hydration) and preserve blocked metadata on following marks.
    expect(await marks.markMessage(db, { ...own, hold: true, holdBy: ["other"], following: false })).toMatchObject({ hold: 1, holdBy: '["other"]', following: 0 })
    expect(await marks.markMessage(db, { ...own, hold: true, holdBy: ["other"] })).toBeNull()
    expect(await marks.getMessageMark(db, "owner", "message")).toMatchObject({ hold: true, holdBy: ["other"], following: false })
    expect(await marks.getMessageMarkWithBlockedByHandles(db, "owner", "message")).toMatchObject({
      hold: true,
      holdBy: ["other"],
      holdByHandles: ["@other#0001"],
      blocked: false,
      blockedByHandles: [],
    })
    expect(await marks.markMessage(db, { ...own, hold: false, holdBy: null, following: true, blocked: true, blockedBy: ["other"] }))
      .toMatchObject({ hold: 0, holdBy: null, following: 1, blocked: 1 })
    expect(await marks.getMessageMarkWithBlockedByHandles(db, "owner", "message")).toMatchObject({
      hold: false,
      holdBy: [],
      holdByHandles: [],
      blocked: true,
      blockedByHandles: ["@other#0001"],
    })
    const withBlocked = await marks.listFollowingMarksForUserInChannel(db, {
      userId: "owner",
      channelId: "channel",
    })
    expect(withBlocked).toEqual([
      expect.objectContaining({ messageId: "message", blocked: true, blockedByIds: ["other"] }),
    ])
    expect(await marks.markMessage(db, { ...own, blocked: false, blockedBy: null, following: false })).toMatchObject({ blocked: 0, following: 0 })

    // Create active marks (default following=true) in channel + forum opener.
    await marks.markMessage(db, { userId: "owner", channelId: "channel", messageId: "message-2", note: "active" })
    await marks.markMessage(db, { userId: "owner", channelId: "hidden", messageId: "opener-msg", note: "opener active" })

    const active = await marks.listFollowingMarksForUserInChannel(db, {
      userId: "owner",
      channelId: "channel",
      forumOpenerMessageId: "opener-msg",
    })
    expect(active.map((row) => row.messageId).sort()).toEqual(["message-2", "opener-msg"])

    // Bulk unfollow flips following=0 without deleting any mark rows.
    await marks.unfollowMarksForUserInChannels(db, {
      userId: "owner",
      channelIds: ["channel"],
      forumOpenerMessageIds: ["opener-msg"],
    })
    expect(await marks.listFollowingMarksForUserInChannel(db, {
      userId: "owner",
      channelId: "channel",
      forumOpenerMessageId: "opener-msg",
    })).toEqual([])
    expect(await marks.getMessageMark(db, "owner", "message-2")).toMatchObject({ following: false, note: "active" })
    expect(await marks.getMessageMark(db, "owner", "opener-msg")).toMatchObject({ following: false, note: "opener active" })
  })

  it("counts only the requesting user and channels in the visible chunks, excluding held marks while keeping running/blocked and listMarksForUser intact", async () => {
    await marks.markMessage(db, { ...own, userId: "other", hold: true, following: false })
    await marks.markMessage(db, { userId: "owner", channelId: "hidden", messageId: "hidden-message", blocked: true, blockedBy: ["other"] })
    const emptyChannels = Array.from({ length: 100 }, (_, index) => `empty-${index}`)

    // owner has 1 running mark (own) + 1 blocked mark (hidden); other has only a held mark.
    await expect(marks.countMarksForUser(db, "owner", { visibleChannelIds: ["channel"] })).resolves.toBe(1)
    await expect(marks.countMarksForUser(db, "owner", { visibleAnchorChannelIds: ["channel"] })).resolves.toBe(1)
    await expect(marks.countMarksForUser(db, "other", { visibleChannelIds: ["channel", "hidden"] })).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "other", { visibleAnchorChannelIds: ["channel", "hidden"] })).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "owner", {
      visibleChannelIds: ["channel", ...emptyChannels, "hidden"],
    })).resolves.toBe(2)
    await expect(marks.countMarksForUser(db, "owner", {
      visibleAnchorChannelIds: ["channel", "hidden"],
    })).resolves.toBe(2)

    // listUserIdsWithAnyMarks & buildUserMarkAnchorsQuery exclude hold=1 marks while keeping running/blocked.
    await expect(marks.listUserIdsWithAnyMarks(db, ["owner", "other"])).resolves.toEqual(new Set(["owner"]))
    await expect(marks.buildUserMarkAnchorsQuery(db, "other")).resolves.toEqual([])
    expect((await marks.buildUserMarkAnchorsQuery(db, "owner")).map((r) => r.anchorId).sort()).toEqual(["channel", "hidden"])

    // Putting owner's channel mark on hold drops channel count to 0 while keeping blocked mark & listMarksForUser intact.
    await marks.markMessage(db, { ...own, hold: true, following: false })
    await expect(marks.countMarksForUser(db, "owner", { visibleChannelIds: ["channel"] })).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "owner", { visibleAnchorChannelIds: ["channel"] })).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "owner", { visibleChannelIds: ["channel", "hidden"] })).resolves.toBe(1)
    await expect(marks.listMarksForUser(db, "other", { visibleChannelIds: ["channel"] })).resolves.toHaveLength(1)
  })

  it("filters actionableOnly resync-wakes queries strictly to hold=0, blocked=0, following=1 without altering non-resync callers", async () => {
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator) VALUES
        ('bot_running', 'BotRunning', 'br@example.test', '0011'),
        ('bot_hold', 'BotHold', 'bh@example.test', '0012'),
        ('bot_blocked', 'BotBlocked', 'bb@example.test', '0013'),
        ('bot_unfollowed', 'BotUnfollowed', 'bu@example.test', '0014');
    `)
    await marks.markMessage(db, {
      userId: "bot_running",
      channelId: "channel",
      messageId: "message",
      following: true,
      blocked: false,
      hold: false,
    })
    await marks.markMessage(db, {
      userId: "bot_hold",
      channelId: "channel",
      messageId: "message",
      following: false,
      blocked: false,
      hold: true,
    })
    await marks.markMessage(db, {
      userId: "bot_blocked",
      channelId: "channel",
      messageId: "message",
      following: true,
      blocked: true,
      blockedBy: ["owner"],
      hold: false,
    })
    await marks.markMessage(db, {
      userId: "bot_unfollowed",
      channelId: "channel",
      messageId: "message",
      following: false,
      blocked: false,
      hold: false,
    })

    const allBots = ["bot_running", "bot_hold", "bot_blocked", "bot_unfollowed"]
    await expect(marks.listUserIdsWithAnyMarks(db, allBots, { actionableOnly: true }))
      .resolves.toEqual(new Set(["bot_running"]))
    await expect(marks.listUserIdsWithAnyMarks(db, allBots))
      .resolves.toEqual(new Set(["bot_running", "bot_blocked", "bot_unfollowed"]))

    const actionableAnchorOpts = { visibleAnchorChannelIds: ["channel"], actionableOnly: true }
    const actionableChannelOpts = { visibleChannelIds: ["channel"], actionableOnly: true }
    await expect(marks.countMarksForUser(db, "bot_running", actionableAnchorOpts)).resolves.toBe(1)
    await expect(marks.countMarksForUser(db, "bot_hold", actionableAnchorOpts)).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "bot_blocked", actionableAnchorOpts)).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "bot_unfollowed", actionableAnchorOpts)).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "bot_running", actionableChannelOpts)).resolves.toBe(1)
    await expect(marks.countMarksForUser(db, "bot_blocked", actionableChannelOpts)).resolves.toBe(0)
    await expect(marks.countMarksForUser(db, "bot_unfollowed", actionableChannelOpts)).resolves.toBe(0)

    await expect(
      listMarkedBotIdsWithVisibleMarks(
        db,
        allBots.map((botId) => ({ botId, anchorChannelIds: ["channel"] })),
        { actionableOnly: true },
      ),
    ).resolves.toEqual(new Set(["bot_running"]))

    // Non-resync callers (listMarksForUser & buildUserMarkAnchorsQuery) still see blocked/unfollowed marks.
    const visibleChannelOpts = { visibleChannelIds: ["channel"] }
    await expect(marks.listMarksForUser(db, "bot_blocked", visibleChannelOpts)).resolves.toHaveLength(1)
    await expect(marks.listMarksForUser(db, "bot_unfollowed", visibleChannelOpts)).resolves.toHaveLength(1)
    await expect(marks.buildUserMarkAnchorsQuery(db, "bot_blocked")).resolves.toEqual([{ anchorId: "channel" }])
    await expect(marks.buildUserMarkAnchorsQuery(db, "bot_unfollowed")).resolves.toEqual([{ anchorId: "channel" }])
  })

  it("lists notes from current rows and excludes invisible channels in the query", async () => {
    await marks.markMessage(db, { ...own, note: "current progress" })
    await marks.markMessage(db, { userId: "owner", channelId: "hidden", messageId: "hidden-message", note: "private progress" })
    const list = await marks.listMarksForUser(db, "owner", { visibleChannelIds: ["channel"] })
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ mark: { note: "current progress" }, message: { id: "message", content: "task body" } })
    expect(await marks.listMarksForUser(db, "owner", { visibleChannelIds: [] })).toEqual([])
  })

  it.each(["user", "community_channel", "community_message"])("preserves cascading deletion from %s", async table => {
    await marks.markMessage(db, { ...own, note: "remove with parent" })
    if (table === "user") {
      await marks.unmarkMessage(db, own)
      await marks.markMessage(db, { ...own, userId: "other", note: "other task" })
    }
    const id = table === "user" ? "other" : table === "community_channel" ? "channel" : "message"
    sqlite.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)
    expect(sqlite.prepare("SELECT * FROM community_message_mark").all()).toEqual([])
    expect(sqlite.pragma("foreign_key_check")).toEqual([])
  })
})

describe("access-scoped mark listing", () => {
  it("scopes bot marks to accessible anchor channels (server channels, threads, DMs, group DMs) and fails closed on empty scope", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", email: "owner@example.test", discriminator: "0001" },
        { id: "bot", name: "Bot", email: "bot@example.test", discriminator: "0002", isBot: true, ownerUserId: "owner" },
      ]).run()
      await db.insert(communityServer).values([
        { id: "srv-visible", name: "Visible", discriminator: "0001", ownerId: "owner" },
        { id: "srv-left", name: "Left", discriminator: "0002", ownerId: "owner" },
      ]).run()
      await db.insert(communityServerMember).values([
        { id: "sm-bot-vis", serverId: "srv-visible", userId: "bot", role: "member" },
        { id: "sm-owner-vis", serverId: "srv-visible", userId: "owner", role: "owner" },
        { id: "sm-owner-left", serverId: "srv-left", userId: "owner", role: "owner" },
      ]).run()
      await db.insert(communityCategory).values({
        id: "cat-priv",
        serverId: "srv-visible",
        name: "Private",
        private: 1,
      }).run()
      await db.insert(communityChannel).values([
        { id: "ch-pub", serverId: "srv-visible", name: "general", type: "text" },
        { id: "ch-priv-hidden", serverId: "srv-visible", categoryId: "cat-priv", name: "secret", type: "text", creatorId: "owner" },
        { id: "ch-left", serverId: "srv-left", name: "past", type: "text" },
        { id: "ch-dm", serverId: null, name: null, type: "dm" },
        { id: "ch-group-vis", serverId: null, name: "Squad", type: "group_dm", creatorId: "owner" },
        { id: "ch-group-left", serverId: null, name: "Past Squad", type: "group_dm", creatorId: "owner" },
      ]).run()
      await db.insert(communityMessage).values([
        { id: "m-pub", channelId: "ch-pub", authorId: "owner", seq: 1, content: "public" },
        { id: "m-priv-hidden", channelId: "ch-priv-hidden", authorId: "owner", seq: 1, content: "hidden" },
        { id: "m-left", channelId: "ch-left", authorId: "owner", seq: 1, content: "left server" },
        { id: "m-dm", channelId: "ch-dm", authorId: "owner", seq: 1, content: "dm" },
        { id: "m-group-vis", channelId: "ch-group-vis", authorId: "owner", seq: 1, content: "group" },
        { id: "m-group-left", channelId: "ch-group-left", authorId: "owner", seq: 1, content: "left group" },
      ]).run()
      await db.insert(communityChannel).values([
        { id: "th-pub", serverId: "srv-visible", parentChannelId: "ch-pub", parentMessageId: "m-pub", type: "thread" },
        { id: "th-group-vis", serverId: null, parentChannelId: "ch-group-vis", parentMessageId: "m-group-vis", type: "thread" },
      ]).run()
      await db.insert(communityMessage).values([
        { id: "m-th-pub", channelId: "th-pub", authorId: "owner", seq: 1, content: "thread" },
        { id: "m-th-group", channelId: "th-group-vis", authorId: "owner", seq: 1, content: "group thread" },
      ]).run()
      await db.insert(communityChannelMember).values([
        { id: "cm-dm-owner", channelId: "ch-dm", userId: "owner", relation: "access" },
        { id: "cm-dm-bot", channelId: "ch-dm", userId: "bot", relation: "access" },
        { id: "cm-grp-owner", channelId: "ch-group-vis", userId: "owner", relation: "access" },
        { id: "cm-grp-bot", channelId: "ch-group-vis", userId: "bot", relation: "access" },
        { id: "cm-grp-left-owner", channelId: "ch-group-left", userId: "owner", relation: "access" },
      ]).run()

      for (const [channelId, messageId] of [
        ["ch-pub", "m-pub"],
        ["th-pub", "m-th-pub"],
        ["ch-priv-hidden", "m-priv-hidden"],
        ["ch-left", "m-left"],
        ["ch-dm", "m-dm"],
        ["ch-group-vis", "m-group-vis"],
        ["th-group-vis", "m-th-group"],
        ["ch-group-left", "m-group-left"],
      ]) {
        await marks.markMessage(db, { userId: "bot", channelId, messageId })
      }

      const scope = await listAccessVisibleAnchorScopeForUser(db, "bot")
      const visible = await marks.listMarksForUser(db, "bot", {
        limit: 50,
        visibleAnchorChannelIds: scope.anchorChannelIds,
      })
      expect(visible.map((row) => row.mark.channelId).sort()).toEqual([
        "ch-dm",
        "ch-group-vis",
        "ch-pub",
        "th-group-vis",
        "th-pub",
      ])
      expect(await marks.listMarksForUser(db, "bot", { visibleAnchorChannelIds: [] })).toEqual([])
      expect(await marks.listMarksForUser(db, "bot", {} as any)).toEqual([])
    } finally {
      sqlite.close()
    }
  })
})

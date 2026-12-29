import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { createMigratedDb } from "../helpers/migrated-db"
import * as q from "../../src/db/queries/community/bot-follow"
import * as botQueries from "../../src/db/queries/community/bot"
import * as channelQueries from "../../src/db/queries/community/channel"
import { cleanupDroppedPermissionState } from "../../src/db/queries/community/channel-permission-cleanup"
import * as markQueries from "../../src/db/queries/community/mark"

const openMigratedSqlite = () => createMigratedDb()

function seedFixture(sqlite: Sqlite.Database) {
  const now = "2026-12-04T06:00:00.000Z"
  sqlite.exec(`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt) VALUES
      ('owner_1', 'Gus', 'gus@example.com', 1, '${now}', '${now}', '1813', 0, NULL, NULL),
      ('owner_2', 'OtherOwner', 'other@example.com', 1, '${now}', '${now}', '2000', 0, NULL, NULL),
      ('peer_1', 'Alice', 'alice@example.com', 1, '${now}', '${now}', '0001', 0, NULL, NULL),
      ('bot_1', 'Elwira', 'bot1@example.com', 1, '${now}', '${now}', '8700', 1, 'owner_1', NULL),
      ('bot_2', 'Cecilia', 'bot2@example.com', 1, '${now}', '${now}', '7971', 1, 'owner_1', NULL),
      ('bot_inactive', 'PausedBot', 'boti@example.com', 1, '${now}', '${now}', '7000', 1, 'owner_1', NULL),
      ('bot_other_machine', 'RemoteBot', 'botr@example.com', 1, '${now}', '${now}', '9000', 1, 'owner_2', NULL);

    INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES
      ('machine_1', 'owner_1', 'MacBook', 'online', '${now}', '${now}'),
      ('machine_2', 'owner_2', 'Linux', 'online', '${now}', '${now}');

    INSERT INTO community_bot_binding (user_id, machine_id, runtime, instruction, is_active, created_at) VALUES
      ('bot_1', 'machine_1', 'codex', '', 1, '${now}'),
      ('bot_2', 'machine_1', 'codex', '', 1, '${now}'),
      ('bot_inactive', 'machine_1', 'codex', '', 0, '${now}'),
      ('bot_other_machine', 'machine_2', 'codex', '', 1, '${now}');

    INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
      ('srv_1', 'Alook', '5620', 'owner_1', '${now}');

    INSERT INTO community_category (id, server_id, name, private) VALUES
      ('cat_priv', 'srv_1', 'Private', 1);

    INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
      ('sm_1', 'srv_1', 'owner_1', 'owner', '${now}'),
      ('sm_2', 'srv_1', 'bot_1', 'member', '${now}'),
      ('sm_3', 'srv_1', 'bot_2', 'member', '${now}'),
      ('sm_4', 'srv_1', 'bot_other_machine', 'member', '${now}');

    INSERT INTO community_channel (id, server_id, category_id, name, type, created_at) VALUES
      ('ch_pub', 'srv_1', NULL, 'gus-infra', 'text', '${now}'),
      ('ch_priv', 'srv_1', 'cat_priv', 'secret', 'text', '${now}'),
      ('ch_dm', NULL, NULL, NULL, 'dm', '${now}'),
      ('ch_group', NULL, NULL, 'squad', 'group_dm', '${now}');

    INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
      ('msg_root', 'ch_pub', 'owner_1', 'root topic', 2608, '${now}');

    INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at) VALUES
      ('ch_thread', 'srv_1', 'ch_pub', 'msg_root', 'root topic', 'thread', '${now}');

    INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
      ('cm_priv_1', 'ch_priv', 'bot_1', 'access', '${now}'),
      ('cm_priv_owner', 'ch_priv', 'owner_1', 'access', '${now}'),
      ('cm_dm_1', 'ch_dm', 'bot_1', 'access', '${now}'),
      ('cm_dm_2', 'ch_dm', 'peer_1', 'access', '${now}'),
      ('cm_grp_1', 'ch_group', 'bot_1', 'access', '${now}'),
      ('cm_grp_2', 'ch_group', 'owner_1', 'access', '${now}');
  `)
}

describe("communityBotFollow queries (real migrations)", () => {
  it("supports set, has, idempotent upsert on duplicate PK, clear, and FK cascade on channel/bot delete", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(false)

      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:01:00.000Z" })
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(true)

      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:02:00.000Z" })
      const upserted = sqlite
        .prepare("SELECT created_at AS createdAt, updated_at AS updatedAt FROM community_bot_channel_follow WHERE bot_id = ? AND channel_id = ?")
        .get("bot_1", "ch_pub") as { createdAt: string; updatedAt: string }
      expect(upserted).toEqual({
        createdAt: "2026-12-04T06:01:00.000Z",
        updatedAt: "2026-12-04T06:02:00.000Z",
      })

      await q.buildClearBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub" })
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(false)

      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_priv" })
      sqlite.prepare("DELETE FROM community_channel WHERE id = ?").run("ch_priv")
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_priv" })).toBe(false)
    } finally {
      sqlite.close()
    }
  })

  it("lists readable followed channels scoped by machineId and optional botId across text, thread, DM, and group DM", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:01:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_thread", now: "2026-12-04T06:02:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_dm", now: "2026-12-04T06:03:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_group", now: "2026-12-04T06:04:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_priv", now: "2026-12-04T06:05:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_2", channelId: "ch_priv", now: "2026-12-04T06:06:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_inactive", channelId: "ch_pub", now: "2026-12-04T06:07:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_other_machine", channelId: "ch_pub", now: "2026-12-04T06:08:00.000Z" })

      const all = await q.listBotChannelFollowsForMachine(db, "machine_1")
      expect(Object.keys(all)).toEqual(["bot_1"])
      expect(all.bot_1?.map((e) => e.channel)).toEqual([
        "/Alook#5620/gus-infra",
        "/Alook#5620/gus-infra/#2608",
        "/.dm/Alice#0001",
        "/.group/ch_group",
        "/Alook#5620/secret",
      ])
      expect(all.bot_2).toBeUndefined()
      expect(all.bot_inactive).toBeUndefined()
      expect(all.bot_other_machine).toBeUndefined()

      // Removing private-channel access hides the stale follow row immediately.
      sqlite.prepare("DELETE FROM community_channel_member WHERE id = ?").run("cm_priv_1")
      const single = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_1" })
      expect(single.bot_1?.map((e) => e.channel)).toEqual([
        "/Alook#5620/gus-infra",
        "/Alook#5620/gus-infra/#2608",
        "/.dm/Alice#0001",
        "/.group/ch_group",
      ])

      // Archiving a thread excludes it immediately without affecting its unarchived parent.
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run("ch_thread")
      const afterThreadArchive = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_1" })
      expect(afterThreadArchive.bot_1?.map((e) => e.channel)).toEqual([
        "/Alook#5620/gus-infra",
        "/.dm/Alice#0001",
        "/.group/ch_group",
      ])

      // Archiving a parent channel excludes both the parent and its child threads.
      sqlite.prepare("UPDATE community_channel SET archived = 0 WHERE id = ?").run("ch_thread")
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run("ch_pub")
      const afterParentArchive = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_1" })
      expect(afterParentArchive.bot_1?.map((e) => e.channel)).toEqual([
        "/.dm/Alice#0001",
        "/.group/ch_group",
      ])

      // Querying a bot from another machine returns empty list for that botId.
      const foreign = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_other_machine" })
      expect(foreign).toEqual({ bot_other_machine: [] })
    } finally {
      sqlite.close()
    }
  })

  it("uses indexed lookup plans with no full table scans on follow and FK cascade", () => {
    const { sqlite } = openMigratedSqlite()
    try {
      const lookupPlan = sqlite
        .prepare("EXPLAIN QUERY PLAN SELECT channel_id FROM community_bot_channel_follow WHERE bot_id = ? AND channel_id = ? LIMIT 1")
        .all("bot_1", "ch_pub") as Array<{ detail: string }>
      expect(lookupPlan.some((row) => row.detail.includes("SCAN"))).toBe(false)

      const channelDeletePlan = sqlite
        .prepare("EXPLAIN QUERY PLAN SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = ?")
        .all("ch_pub") as Array<{ detail: string }>
      expect(channelDeletePlan.some((row) => row.detail.includes("SCAN"))).toBe(false)

      const activityLatestPlan = sqlite
        .prepare("EXPLAIN QUERY PLAN SELECT created_at FROM community_bot_activity_event WHERE bot_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
        .all("bot_1") as Array<{ detail: string }>
      expect(activityLatestPlan.some((row) => row.detail.includes("SCAN"))).toBe(false)
    } finally {
      sqlite.close()
    }
  })

  it("lists all readable active following bots for a channel (across owners) with running status and latest activity timestamp", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:01:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_other_machine", channelId: "ch_pub", now: "2026-12-04T06:02:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_inactive", channelId: "ch_pub", now: "2026-12-04T06:03:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_2", channelId: "ch_priv", now: "2026-12-04T06:04:00.000Z" })

      sqlite.exec(`
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_1', '', '⚡', 'Working on it'),
          ('bot_other_machine', '', '💤', 'Idle');
        INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at) VALUES
          ('bae_1', 'bot_1', 'tool_call', '{}', '2026-12-04T06:05:30.000Z'),
          ('bae_2', 'bot_other_machine', 'cli_invocation', '{}', '2026-12-04T05:50:00.000Z');
      `)

      // Works for DM and group DM channels too.
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_dm", now: "2026-12-04T06:06:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_group", now: "2026-12-04T06:07:00.000Z" })

      // Server-scoped and DM-scoped batch sidebar queries (single D1 query each).
      const capturedSql: Array<{ query: string; params: unknown[] }> = []
      const loggedDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            capturedSql.push({ query, params })
          },
        },
      }) as unknown as Database
      const srvRows = await q.listFollowingBotsForServer(loggedDb, "srv_1", "owner_1")
      expect(srvRows.map((r) => `${r.channelId}:${r.id}`).sort()).toEqual([
        "ch_pub:bot_1",
      ])
      expect(capturedSql).toHaveLength(2)
      const directPlan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${capturedSql[0]!.query}`)
        .all(...(capturedSql[0]!.params as never[])) as Array<{ detail: string }>
      expect(directPlan.some((p) => p.detail.includes("idx_bot_channel_follow_server"))).toBe(true)
      expect(directPlan.some((p) => p.detail.includes("SCAN"))).toBe(false)
      const projectedPlan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${capturedSql[1]!.query}`)
        .all(...(capturedSql[1]!.params as never[])) as Array<{ detail: string }>
      expect(projectedPlan.some((p) => p.detail.includes("SCAN") && !p.detail.includes("json_each"))).toBe(false)

      // Short-circuits to 1 query when viewer has zero following bots in server.
      capturedSql.length = 0
      expect(await q.listFollowingBotsForServer(loggedDb, "srv_1", "peer_1")).toEqual([])
      expect(capturedSql).toHaveLength(1)

      const storedServerIds = sqlite
        .prepare("SELECT channel_id, server_id FROM community_bot_channel_follow ORDER BY channel_id, bot_id")
        .all() as Array<{ channel_id: string; server_id: string | null }>
      expect(storedServerIds.find((r) => r.channel_id === "ch_pub")?.server_id).toBe("srv_1")
      expect(storedServerIds.find((r) => r.channel_id === "ch_dm")?.server_id).toBeNull()
      const dmRowsOwner = await q.listFollowingBotsForUserDms(db, "owner_1")
      expect(dmRowsOwner.map((r) => `${r.channelId}:${r.id}`)).toEqual(["ch_group:bot_1"])
      const dmRowsPeer = await q.listFollowingBotsForUserDms(db, "peer_1")
      expect(dmRowsPeer).toEqual([])

      // Public bot summary lookup for zero-refetch WS fan-out.
      const publicProfile = await q.getFollowingBotPublicProfile(db, "bot_1")
      expect(publicProfile).toMatchObject({
        id: "bot_1",
        name: "Elwira",
        discriminator: "8700",
      })
      expect(publicProfile).not.toHaveProperty("statusEmoji")
      expect(publicProfile).not.toHaveProperty("statusText")
      expect(await q.getFollowingBotPublicProfile(db, "owner_1")).toBeNull()
    } finally {
      sqlite.close()
    }
  })

  it("hydrates followed marks (including forum openers) + lastActivityAt and clears follows while preserving marks", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      const now = "2026-12-04T06:00:00.000Z"
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, name, type, created_at, last_message_at) VALUES
          ('ch_forum', 'srv_1', 'issues', 'forum', '${now}', '2026-12-04T06:10:00.000Z');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_pub_2', 'ch_pub', 'owner_1', 'second pub task', 2609, '2026-12-04T06:01:00.000Z'),
          ('msg_forum_opener', 'ch_forum', 'owner_1', 'Follow v2 spec', 354, '2026-12-04T06:02:00.000Z');
        INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at, last_message_at) VALUES
          ('ch_forum_thread', 'srv_1', 'ch_forum', 'msg_forum_opener', 'Follow v2 spec', 'thread', '2026-12-04T06:02:00.000Z', '2026-12-04T06:15:00.000Z');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_forum_reply', 'ch_forum_thread', 'owner_1', 'Merge follow into mark', 2, '2026-12-04T06:03:00.000Z');
      `)

      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_root", note: "active root", blocked: true, blockedBy: ["owner_1"] })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_pub_2", note: "parked", following: false, hold: true })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_forum", messageId: "msg_forum_opener", note: "track post", blocked: true, blockedBy: ["owner_1"] })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_forum_thread", messageId: "msg_forum_reply", note: "implement PR" })

      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:04:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_forum_thread", now: "2026-12-04T06:05:00.000Z" })

      const listed = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_1" })
      const pubEntry = listed.bot_1?.find((e) => e.channelId === "ch_pub")
      expect(pubEntry).toMatchObject({
        channel: "/Alook#5620/gus-infra",
        lastActivityAt: "2026-12-04T06:04:00.000Z",
        markRefs: ["/Alook#5620/gus-infra#2608"],
        blockedByRef: { "/Alook#5620/gus-infra#2608": ["@Gus#1813"] },
      })

      const forumEntry = listed.bot_1?.find((e) => e.channelId === "ch_forum_thread")
      expect(forumEntry).toMatchObject({
        channel: "/Alook#5620/issues/#354",
        lastActivityAt: "2026-12-04T06:15:00.000Z",
        markRefs: ["/Alook#5620/issues#354", "/Alook#5620/issues/#354#2"],
        blockedByRef: { "/Alook#5620/issues#354": ["@Gus#1813"] },
      })

      // Unauthorized machine cannot clear another machine's bot follows.
      const denied = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_2",
        botId: "bot_1",
        channelIds: ["ch_pub"],
      })
      expect(denied.authorized).toBe(false)
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(true)

      // Authorized machine clears follows and switches marks to following=false without deleting them.
      const cleared = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["ch_pub", "ch_forum_thread"],
      })
      expect(cleared.authorized).toBe(true)
      expect(cleared.clearedChannelIds.sort()).toEqual(["ch_forum_thread", "ch_pub"])
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(false)
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_forum_thread" })).toBe(false)
      expect(await markQueries.getMessageMark(db, "bot_1", "msg_root")).toMatchObject({ following: false, note: "active root" })
      expect(await markQueries.getMessageMark(db, "bot_1", "msg_forum_opener")).toMatchObject({ following: false, note: "track post" })
      expect(await markQueries.getMessageMark(db, "bot_1", "msg_forum_reply")).toMatchObject({ following: false, note: "implement PR" })
    } finally {
      sqlite.close()
    }
  })

  it("projects parent text message follow marks to side threads, deduplicates with direct follows, enforces access/archive boundaries, and reports unfollowed projected threads on daemon clear", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      const now = "2026-12-04T06:00:00.000Z"
      sqlite.exec(`
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_priv_root', 'ch_priv', 'owner_1', 'private root', 1, '${now}');
        INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at) VALUES
          ('ch_priv_thread', 'srv_1', 'ch_priv', 'msg_priv_root', 'private thread', 'thread', '${now}');
      `)

      // Mark+follow parent message msg_root without any direct follow row on ch_thread.
      await markQueries.markMessage(db, {
        userId: "bot_1",
        channelId: "ch_pub",
        messageId: "msg_root",
        following: true,
      })
      sqlite
        .prepare("UPDATE community_message_mark SET updated_at = ? WHERE user_id = ? AND message_id = ?")
        .run("2026-12-04T06:10:00.000Z", "bot_1", "msg_root")
      await markQueries.markMessage(db, {
        userId: "bot_other_machine",
        channelId: "ch_pub",
        messageId: "msg_root",
        following: true,
      })
      await markQueries.markMessage(db, {
        userId: "bot_inactive",
        channelId: "ch_pub",
        messageId: "msg_root",
        following: true,
      })
      await markQueries.markMessage(db, {
        userId: "bot_2",
        channelId: "ch_priv",
        messageId: "msg_priv_root",
        following: true,
      })
      await markQueries.markMessage(db, {
        userId: "bot_1",
        channelId: "ch_priv",
        messageId: "msg_priv_root",
        following: true,
      })
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_1",
        channelId: "ch_pub",
        serverId: "srv_1",
        now: "2026-12-04T06:05:00.000Z",
      })
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_1",
        channelId: "ch_priv",
        serverId: "srv_1",
        now: "2026-12-04T06:05:00.000Z",
      })
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_2",
        channelId: "ch_priv",
        serverId: "srv_1",
        now: "2026-12-04T06:05:00.000Z",
      })
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_other_machine",
        channelId: "ch_pub",
        serverId: "srv_1",
        now: "2026-12-04T06:05:00.000Z",
      })

      // Owner sees projected ch_thread and readable ch_priv_thread, never bot_2 (no ch_priv access),
      // bot_inactive, or bot_other_machine (different owner).
      const ownerRows = await q.listFollowingBotsForServer(db, "srv_1", "owner_1")
      expect(ownerRows.map((r) => `${r.channelId}:${r.id}`).sort()).toEqual([
        "ch_priv:bot_1",
        "ch_priv_thread:bot_1",
        "ch_pub:bot_1",
        "ch_thread:bot_1",
      ])
      expect(ownerRows.find((r) => r.channelId === "ch_thread")?.followUpdatedAt).toBe("2026-12-04T06:10:00.000Z")

      // Non-owner peer sees zero projected bots.
      expect(await q.listFollowingBotsForServer(db, "srv_1", "peer_1")).toEqual([])

      // Deduplicates when both parent mark and direct follow on ch_thread exist, keeping newest timestamp.
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_1",
        channelId: "ch_thread",
        serverId: "srv_1",
        now: "2026-12-04T06:20:00.000Z",
      })
      const dedupedRows = await q.listFollowingBotsForServer(db, "srv_1", "owner_1")
      const threadMatches = dedupedRows.filter((r) => r.channelId === "ch_thread" && r.id === "bot_1")
      expect(threadMatches).toHaveLength(1)
      expect(threadMatches[0]?.followUpdatedAt).toBe("2026-12-04T06:20:00.000Z")

      // Removing direct follow on ch_thread still keeps ch_thread projected via parent mark.
      await q.buildClearBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_thread" })

      // Archiving thread or parent channel excludes projected thread.
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run("ch_thread")
      expect(
        (await q.listFollowingBotsForServer(db, "srv_1", "owner_1")).some((r) => r.channelId === "ch_thread"),
      ).toBe(false)
      sqlite.prepare("UPDATE community_channel SET archived = 0 WHERE id = ?").run("ch_thread")

      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run("ch_pub")
      expect(
        (await q.listFollowingBotsForServer(db, "srv_1", "owner_1")).some((r) => r.channelId === "ch_thread"),
      ).toBe(false)
      sqlite.prepare("UPDATE community_channel SET archived = 0 WHERE id = ?").run("ch_pub")

      // Removing viewer's private channel access hides ch_priv_thread projection immediately,
      // and even with allow_bot_in_private_without_owner=1, listFollowingBotsForParentMessage
      // enforces owner readability so private threads never leak to an excluded owner.
      sqlite.prepare("DELETE FROM community_channel_member WHERE id = ?").run("cm_priv_owner")
      sqlite
        .prepare("UPDATE community_server_member SET allow_bot_in_private_without_owner = 1 WHERE server_id = 'srv_1' AND user_id = 'owner_1'")
        .run()
      expect(
        (await q.listFollowingBotsForServer(db, "srv_1", "owner_1")).some((r) => r.channelId === "ch_priv_thread"),
      ).toBe(false)
      expect(
        await q.listFollowingBotsForParentMessage(db, {
          messageId: "msg_priv_root",
          threadChannelId: "ch_priv_thread",
        }),
      ).toEqual([])

      // listFollowingBotsForParentMessage returns readable active bots whose owners can also read the thread.
      sqlite.exec(`INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_owner2', 'srv_1', 'owner_2', 'member', '${now}')`)
      const capturedParentSql: Array<{ query: string; params: unknown[] }> = []
      const loggedDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            capturedParentSql.push({ query, params })
          },
        },
      }) as unknown as Database
      const parentBots = await q.listFollowingBotsForParentMessage(loggedDb, {
        messageId: "msg_root",
        threadChannelId: "ch_thread",
      })
      expect(parentBots.map((b) => `${b.id}:${b.ownerUserId}`).sort()).toEqual([
        "bot_1:owner_1",
        "bot_other_machine:owner_2",
      ])
      for (const stmt of capturedParentSql) {
        const plan = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${stmt.query}`)
          .all(...(stmt.params as never[])) as Array<{ detail: string }>
        expect(
          plan.some((p) => p.detail.includes("SCAN") && !p.detail.includes("json_each")),
        ).toBe(false)
      }

      // Daemon clearing ONLY side thread ch_thread does NOT unfollow parent msg_root in ch_pub,
      // leaves zero orphan follow rows, and reports ch_thread in retainedProjectedChannelIds.
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_1",
        channelId: "ch_thread",
        serverId: "srv_1",
        now: "2026-12-04T06:21:00.000Z",
      })
      const singleThreadClear = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["ch_thread"],
        ownerUserId: "owner_1",
      })
      expect(singleThreadClear.clearedChannelIds).toEqual(["ch_thread"])
      expect(singleThreadClear.retainedProjectedChannelIds).toEqual(["ch_thread"])
      expect(await markQueries.getMessageMark(db, "bot_1", "msg_root")).toMatchObject({ following: true })
      expect(await q.hasBotChannelFollow(db, { botId: "bot_1", channelId: "ch_pub" })).toBe(true)
      expect(
        (await q.listFollowingBotsForServer(db, "srv_1", "owner_1")).map((r) => `${r.channelId}:${r.id}`).sort(),
      ).toEqual(["ch_pub:bot_1", "ch_thread:bot_1"])

      // Daemon clearing ch_pub + ch_priv reports ch_thread (owner-readable) in unfollowedProjectedThreads,
      // excludes ch_priv_thread (owner-unreadable even though bot had access), and executes zero SCAN.
      const capturedClearSql: Array<{ query: string; params: unknown[] }> = []
      const loggedClearDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            capturedClearSql.push({ query, params })
          },
        },
      }) as unknown as Database
      const daemonClear = await q.clearBotChannelFollowsForMachine(loggedClearDb, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["ch_pub", "ch_priv"],
      })
      expect(daemonClear.authorized).toBe(true)
      expect(daemonClear.clearedChannelIds.sort()).toEqual(["ch_priv", "ch_pub"])
      expect(daemonClear.unfollowedProjectedThreads).toEqual([
        { channelId: "ch_thread", serverId: "srv_1" },
      ])
      expect(daemonClear.retainedProjectedChannelIds).toEqual([])
      for (const stmt of capturedClearSql) {
        if (!stmt.query.trim().toLowerCase().startsWith("select")) continue
        const plan = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${stmt.query}`)
          .all(...(stmt.params as never[])) as Array<{ detail: string }>
        expect(plan.some((p) => p.detail.includes("SCAN") && !p.detail.includes("json_each"))).toBe(false)
      }

      // After daemon clear, ch_thread is no longer projected for owner_1.
      expect(
        (await q.listFollowingBotsForServer(db, "srv_1", "owner_1")).some((r) => r.channelId === "ch_thread"),
      ).toBe(false)
      expect(
        await q.listFollowingBotsForParentMessage(db, {
          messageId: "msg_unmarked",
          threadChannelId: "ch_thread",
        }),
      ).toEqual([])
      expect(
        await q.clearBotChannelFollowsForMachine(db, {
          machineId: "machine_1",
          botId: "bot_1",
          channelIds: [],
        }),
      ).toEqual({
        authorized: true,
        clearedChannelIds: [],
        serverIdByChannelId: new Map(),
        unfollowedProjectedThreads: [],
        retainedProjectedChannelIds: [],
      })
    } finally {
      sqlite.close()
    }
  })

  it("handles >100 channel chunking, forum opener parity, and all three teardown paths for projected side threads", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      seedFixture(sqlite)
      const now = "2026-12-04T06:00:00.000Z"
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_forum', 'srv_1', 'ideas', 'forum', '${now}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_forum_op', 'ch_forum', 'owner_1', 'Idea 1', 1, '${now}'),
          ('msg_priv_td', 'ch_priv', 'owner_1', 'Private teardown', 1, '${now}'),
          ('msg_grp_td', 'ch_group', 'owner_1', 'Group teardown', 1, '${now}');
        INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at) VALUES
          ('ch_forum_post', 'srv_1', 'ch_forum', 'msg_forum_op', 'Idea 1', 'thread', '${now}'),
          ('ch_priv_td_thread', 'srv_1', 'ch_priv', 'msg_priv_td', 'Private teardown', 'thread', '${now}'),
          ('ch_grp_td_thread', NULL, 'ch_group', 'msg_grp_td', 'Group teardown', 'thread', '${now}');
      `)

      // 1. Forum opener regression: single deduplicated entry in listFollowingBotsForServer, and clearing clears opener mark.
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_forum", messageId: "msg_forum_op", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_forum_post", serverId: "srv_1", now })
      const forumRows = await q.listFollowingBotsForServer(db, "srv_1", "owner_1")
      expect(forumRows.filter((r) => r.channelId === "ch_forum_post")).toHaveLength(1)
      const clearedForum = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["ch_forum_post"],
        ownerUserId: "owner_1",
      })
      expect(clearedForum.clearedChannelIds).toEqual(["ch_forum_post"])
      expect(clearedForum.retainedProjectedChannelIds).toEqual([])
      expect(await markQueries.getMessageMark(db, "bot_1", "msg_forum_op")).toMatchObject({ following: false })

      // 2. Teardown (a): removing bot from private server channel returns both parent and projected thread.
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_priv", messageId: "msg_priv_td", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_priv", serverId: "srv_1", now })
      const removedPriv = await channelQueries.deleteChannelMemberAndChildParticipants(db, "ch_priv", "bot_1")
      expect(removedPriv.status).toBe("removed")
      if (removedPriv.status === "removed") {
        expect(removedPriv.removedFollows.map((f) => `${f.botId}:${f.channelId}`).sort()).toEqual([
          "bot_1:ch_priv",
          "bot_1:ch_priv_td_thread",
        ])
      }

      // 3. Teardown (b): dropping channel permission to none returns both parent and projected thread.
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_root", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", serverId: "srv_1", now })
      const { removedFollows: droppedPermFollows } = await cleanupDroppedPermissionState(db, "ch_pub", ["bot_1"], {
        clearFollows: true,
        clearMarks: true,
        clearChildNotify: true,
      })
      expect(droppedPermFollows.map((f) => `${f.botId}:${f.channelId}`).sort()).toEqual([
        "bot_1:ch_pub",
        "bot_1:ch_thread",
      ])

      // 4. Teardown (c): bot delete / machine delete target lookup includes owner-readable projected
      // group_dm side threads while excluding non-member group_dm, owner-unreadable private channel,
      // archived parent channels, and archived child threads.
      sqlite.exec(`
        UPDATE community_server_member SET allow_bot_in_private_without_owner = 1
          WHERE server_id = 'srv_1' AND user_id = 'owner_1';
        INSERT INTO community_category (id, server_id, name, position, private) VALUES
          ('cat_priv_no_owner', 'srv_1', 'Secret No Owner', 2, 1);
        INSERT INTO community_channel (id, server_id, category_id, name, type, archived, created_at) VALUES
          ('ch_priv_no_owner', 'srv_1', 'cat_priv_no_owner', 'bot-only-priv', 'text', 0, '${now}'),
          ('ch_priv_arch', 'srv_1', 'cat_priv', 'archived-priv', 'text', 1, '${now}'),
          ('ch_group_other', NULL, NULL, 'Other Group', 'group_dm', 0, '${now}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_pno_bot', 'ch_priv_no_owner', 'bot_1', 'access', '${now}'),
          ('cm_pa_owner', 'ch_priv_arch', 'owner_1', 'access', '${now}'),
          ('cm_pa_bot', 'ch_priv_arch', 'bot_1', 'access', '${now}'),
          ('cm_go_other', 'ch_group_other', 'owner_2', 'access', '${now}'),
          ('cm_go_bot', 'ch_group_other', 'bot_1', 'access', '${now}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_pno', 'ch_priv_no_owner', 'bot_1', 'Bot only root', 1, '${now}'),
          ('msg_pa', 'ch_priv_arch', 'owner_1', 'Archived parent root', 1, '${now}'),
          ('msg_go', 'ch_group_other', 'owner_2', 'Other group root', 1, '${now}'),
          ('msg_grp_arch', 'ch_group', 'owner_1', 'Archived thread root', 2, '${now}');
        INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, archived, created_at) VALUES
          ('thr_pno', 'srv_1', 'ch_priv_no_owner', 'msg_pno', 'Bot only thread', 'thread', 0, '${now}'),
          ('thr_pa', 'srv_1', 'ch_priv_arch', 'msg_pa', 'Archived parent thread', 'thread', 0, '${now}'),
          ('thr_go', NULL, 'ch_group_other', 'msg_go', 'Other group thread', 'thread', 0, '${now}'),
          ('thr_grp_arch', NULL, 'ch_group', 'msg_grp_arch', 'Archived child thread', 'thread', 1, '${now}');
      `)
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_group", messageId: "msg_grp_td", following: true })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_group", messageId: "msg_grp_arch", following: true })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_group_other", messageId: "msg_go", following: true })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_priv_no_owner", messageId: "msg_pno", following: true })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_priv_arch", messageId: "msg_pa", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_group", serverId: null, now })
      const deleteTargets = await botQueries.listBotChannelFollowTargets(db, "bot_1", "owner_1")
      expect(deleteTargets.map((t) => `${t.channelId}:${t.serverId}`).sort()).toEqual([
        "ch_group:null",
        "ch_grp_td_thread:null",
      ])

      // Negative teardown ACL + archived checks for cleanupDroppedPermissionState and deleteChannelMemberAndChildParticipants:
      // owner_1 lacks access to ch_priv_no_owner (allow_bot_in_private_without_owner = 1), and ch_priv_arch is archived,
      // so neither projected thread (thr_pno / thr_pa) may leak into removedFollows.
      const { removedFollows: droppedNoOwner } = await cleanupDroppedPermissionState(db, "ch_priv_no_owner", ["bot_1"], {
        clearFollows: true,
        clearMarks: true,
        clearChildNotify: true,
      })
      expect(droppedNoOwner.some((f) => f.channelId === "thr_pno")).toBe(false)
      const { removedFollows: droppedArchivedParent } = await cleanupDroppedPermissionState(db, "ch_priv_arch", ["bot_1"], {
        clearFollows: true,
        clearMarks: true,
        clearChildNotify: true,
      })
      expect(droppedArchivedParent.some((f) => f.channelId === "thr_pa")).toBe(false)

      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_priv_no_owner", messageId: "msg_pno", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_priv_no_owner", serverId: "srv_1", now })
      const removedNoOwner = await channelQueries.deleteChannelMemberAndChildParticipants(db, "ch_priv_no_owner", "bot_1")
      expect(removedNoOwner.status).toBe("removed")
      if (removedNoOwner.status === "removed") {
        expect(removedNoOwner.removedFollows.map((f) => `${f.botId}:${f.channelId}`)).toEqual([
          "bot_1:ch_priv_no_owner",
        ])
      }

      // 5. >100 channel chunking in clearBotChannelFollowsForMachine: every D1 statement must stay <= 100 bind params.
      const bulkIds: string[] = []
      for (let i = 0; i < 105; i += 1) {
        const chId = `ch_bulk_${i}`
        bulkIds.push(chId)
        sqlite
          .prepare("INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES (?, 'srv_1', ?, 'text', ?)")
          .run(chId, `bulk-${i}`, now)
      }
      sqlite
        .prepare("INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES ('msg_bulk_104', 'ch_bulk_104', 'owner_1', 'Bulk root', 1, ?)")
        .run(now)
      sqlite
        .prepare("INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, created_at) VALUES ('thr_bulk_104', 'srv_1', 'ch_bulk_104', 'msg_bulk_104', 'Bulk thread', 'thread', ?)")
        .run(now)
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_bulk_104", messageId: "msg_bulk_104", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_bulk_104", serverId: "srv_1", now })
      const capturedBulkSql: Array<{ query: string; params: unknown[] }> = []
      const loggedBulkDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            capturedBulkSql.push({ query, params })
          },
        },
      }) as unknown as Database
      const bulkCleared = await q.clearBotChannelFollowsForMachine(loggedBulkDb, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: bulkIds,
        ownerUserId: "owner_1",
      })
      expect(bulkCleared.authorized).toBe(true)
      expect(bulkCleared.clearedChannelIds).toEqual(["ch_bulk_104"])
      expect(bulkCleared.unfollowedProjectedThreads).toEqual([
        { channelId: "thr_bulk_104", serverId: "srv_1" },
      ])
      expect(capturedBulkSql.length).toBeGreaterThan(0)
      for (const stmt of capturedBulkSql) {
        expect(stmt.params.length).toBeLessThanOrEqual(100)
      }
    } finally {
      sqlite.close()
    }
  })

  it("drives projected side-thread follow query from idx_mark_user_following_channel without STAT4", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      const now = "2026-12-04T06:00:00.000Z"
      for (let i = 0; i < 20; i += 1) {
        sqlite
          .prepare(
            "INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at)"
            + " VALUES (?, 'ch_pub', 'owner_1', 'hist', ?, ?)",
          )
          .run(`msg_hist_${i}`, i + 10, now)
        sqlite
          .prepare(
            "INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, archived, created_at)"
            + " VALUES (?, 'srv_1', 'ch_pub', ?, ?, 'thread', ?, ?)",
          )
          .run(`thr_hist_${i}`, `msg_hist_${i}`, `hist-${i}`, i % 2, now)
      }
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_root", following: true })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", serverId: "srv_1", now })

      const captured: Array<{ query: string; params: unknown[] }> = []
      const loggedDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params })
          },
        },
      }) as unknown as Database
      const rows = await q.listFollowingBotsForServer(loggedDb, "srv_1", "owner_1")
      expect(rows.map((r) => `${r.channelId}:${r.id}`).sort()).toEqual(["ch_pub:bot_1", "ch_thread:bot_1"])

      const projectedSql = captured.find((c) => c.query.includes("projected_follow_updated_at"))
      expect(projectedSql).toBeDefined()
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${projectedSql!.query}`)
        .all(...projectedSql!.params) as Array<{ detail: string }>
      const details = plan.map((p) => p.detail)
      expect(details.some((d) => d.includes("idx_mark_user_following_channel"))).toBe(true)
      expect(details.some((d) => d.includes("uq_community_channel_parent_message"))).toBe(true)
      expect(details.some((d) => d.includes("idx_channel_parent_activity"))).toBe(false)
    } finally {
      sqlite.close()
    }
  })

  it("includes readable DM threads and excludes blocked DM threads in machine sync and DM hydration", async () => {
    const { sqlite, db } = openMigratedSqlite()
    try {
      seedFixture(sqlite)
      const now = "2026-12-04T07:00:00.000Z"
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, createdAt, updatedAt) VALUES
          ('peer_blk', 'BlockedPeer', 'pblk@example.test', '7777', 0, NULL, '${now}', '${now}');
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('dm_owner', NULL, NULL, 'dm', '${now}'),
          ('dm_blk', NULL, NULL, 'dm', '${now}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_dmo_1', 'dm_owner', 'owner_1', 'access', '${now}'),
          ('cm_dmo_2', 'dm_owner', 'bot_1', 'access', '${now}'),
          ('cm_dmb_1', 'dm_blk', 'peer_blk', 'access', '${now}'),
          ('cm_dmb_2', 'dm_blk', 'bot_1', 'access', '${now}');
        INSERT INTO community_friendship (id, requester_id, addressee_id, status, blocker_id, created_at, updated_at)
        VALUES ('fr_blk_dm', 'peer_blk', 'bot_1', 'blocked', 'peer_blk', '${now}', '${now}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_dm_root', 'dm_owner', 'owner_1', 'DM root', 4, '${now}'),
          ('msg_dm_proj', 'dm_owner', 'owner_1', 'DM proj root', 9, '${now}'),
          ('msg_dmb_root', 'dm_blk', 'peer_blk', 'Blocked DM root', 2, '${now}');
        INSERT INTO community_channel (
          id, server_id, parent_channel_id, parent_message_id, name, type, archived, created_at
        ) VALUES
          ('thr_dm_ok', NULL, 'dm_owner', 'msg_dm_root', 'Owner DM Thread', 'thread', 0, '${now}'),
          ('thr_dm_proj', NULL, 'dm_owner', 'msg_dm_proj', 'Projected DM Thread', 'thread', 0, '${now}'),
          ('thr_dm_blk', NULL, 'dm_blk', 'msg_dmb_root', 'Blocked DM Thread', 'thread', 0, '${now}');
      `)
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "dm_owner", serverId: null, now })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "thr_dm_ok", serverId: null, now })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "thr_dm_blk", serverId: null, now })
      await markQueries.markMessage(db, {
        userId: "bot_1",
        channelId: "dm_owner",
        messageId: "msg_dm_proj",
        following: true,
      })

      const machineSync = await q.listBotChannelFollowsForMachine(db, "machine_1")
      const refs = (machineSync.bot_1 ?? []).map((entry) => entry.channel).sort()
      expect(refs).toEqual(["/.dm/Gus#1813", "/.dm/Gus#1813/#4"])

      const dmUiRows = await q.listFollowingBotsForUserDms(db, "owner_1")
      expect(dmUiRows.map((row) => `${row.channelId}:${row.id}`).sort()).toEqual([
        "dm_owner:bot_1",
        "thr_dm_ok:bot_1",
        "thr_dm_proj:bot_1",
      ])

      // Clearing a DM side-thread follow while parent DM opener mark remains retains the projection.
      await q.buildSetBotChannelFollowStatement(db, {
        botId: "bot_1",
        channelId: "thr_dm_proj",
        serverId: null,
        now,
      })
      const clearedChild = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["thr_dm_proj"],
        ownerUserId: "owner_1",
      })
      expect(clearedChild.authorized).toBe(true)
      expect(clearedChild.clearedChannelIds).toEqual(["thr_dm_proj"])
      expect(clearedChild.retainedProjectedChannelIds).toEqual(["thr_dm_proj"])
      expect(clearedChild.unfollowedProjectedThreads).toEqual([])

      // Clearing the parent DM follow reports the projected DM side thread in unfollowedProjectedThreads.
      const clearedParent = await q.clearBotChannelFollowsForMachine(db, {
        machineId: "machine_1",
        botId: "bot_1",
        channelIds: ["dm_owner"],
        ownerUserId: "owner_1",
      })
      expect(clearedParent.authorized).toBe(true)
      expect(clearedParent.clearedChannelIds).toEqual(["dm_owner"])
      expect(clearedParent.unfollowedProjectedThreads).toEqual([
        { channelId: "thr_dm_proj", serverId: null },
      ])

      // Blocking the DM peer excludes both the parent DM and its child threads from DM hydration.
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "dm_owner", serverId: null, now })
      sqlite.exec(`
        INSERT INTO community_friendship (id, requester_id, addressee_id, status, blocker_id, created_at, updated_at)
        VALUES ('fr_blk_own', 'owner_1', 'bot_1', 'blocked', 'owner_1', '${now}', '${now}');
      `)
      expect(await q.listFollowingBotsForUserDms(db, "owner_1")).toEqual([])
    } finally {
      sqlite.close()
    }
  })
})

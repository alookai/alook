import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import * as q from "../../src/db/queries/community/bot-follow"
import * as markQueries from "../../src/db/queries/community/mark"

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../web/migrations")

function openMigratedSqlite() {
  const sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
  for (const file of files) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"))
  }
  const db = drizzle(sqlite) as unknown as Database
  return { sqlite, db }
}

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

      const pubBots = await q.listFollowingBotsForChannel(db, "ch_pub")
      expect(pubBots.map((b) => b.id).sort()).toEqual(["bot_1", "bot_other_machine"])

      const elwira = pubBots.find((b) => b.id === "bot_1")!
      expect(elwira).toMatchObject({
        id: "bot_1",
        name: "Elwira",
        discriminator: "8700",
        followUpdatedAt: "2026-12-04T06:01:00.000Z",
        lastActivityAt: "2026-12-04T06:05:30.000Z",
      })
      expect(elwira).not.toHaveProperty("statusEmoji")
      expect(elwira).not.toHaveProperty("statusText")

      // Older audit event falls back to newer follow updatedAt.
      const remote = pubBots.find((b) => b.id === "bot_other_machine")!
      expect(remote.lastActivityAt).toBe("2026-12-04T06:02:00.000Z")

      // Bot without private-channel access is excluded.
      expect(await q.listFollowingBotsForChannel(db, "ch_priv")).toEqual([])

      // Works for DM and group DM channels too.
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_dm", now: "2026-12-04T06:06:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_group", now: "2026-12-04T06:07:00.000Z" })
      expect((await q.listFollowingBotsForChannel(db, "ch_dm")).map((b) => b.id)).toEqual(["bot_1"])
      expect((await q.listFollowingBotsForChannel(db, "ch_group")).map((b) => b.id)).toEqual(["bot_1"])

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
        "ch_pub:bot_other_machine",
      ])
      expect(capturedSql).toHaveLength(1)
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${capturedSql[0]!.query}`)
        .all(...(capturedSql[0]!.params as never[])) as Array<{ detail: string }>
      expect(plan.some((p) => p.detail.includes("idx_bot_channel_follow_server"))).toBe(true)

      const storedServerIds = sqlite
        .prepare("SELECT channel_id, server_id FROM community_bot_channel_follow ORDER BY channel_id, bot_id")
        .all() as Array<{ channel_id: string; server_id: string | null }>
      expect(storedServerIds.find((r) => r.channel_id === "ch_pub")?.server_id).toBe("srv_1")
      expect(storedServerIds.find((r) => r.channel_id === "ch_dm")?.server_id).toBeNull()
      const dmRowsOwner = await q.listFollowingBotsForUserDms(db, "owner_1")
      expect(dmRowsOwner.map((r) => `${r.channelId}:${r.id}`)).toEqual(["ch_group:bot_1"])
      const dmRowsPeer = await q.listFollowingBotsForUserDms(db, "peer_1")
      expect(dmRowsPeer.map((r) => `${r.channelId}:${r.id}`)).toEqual(["ch_dm:bot_1"])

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

      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_root", note: "active root" })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_pub", messageId: "msg_pub_2", note: "parked", following: false })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_forum", messageId: "msg_forum_opener", note: "track post" })
      await markQueries.markMessage(db, { userId: "bot_1", channelId: "ch_forum_thread", messageId: "msg_forum_reply", note: "implement PR" })

      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_pub", now: "2026-12-04T06:04:00.000Z" })
      await q.buildSetBotChannelFollowStatement(db, { botId: "bot_1", channelId: "ch_forum_thread", now: "2026-12-04T06:05:00.000Z" })

      const listed = await q.listBotChannelFollowsForMachine(db, "machine_1", { botId: "bot_1" })
      const pubEntry = listed.bot_1?.find((e) => e.channelId === "ch_pub")
      expect(pubEntry).toMatchObject({
        channel: "/Alook#5620/gus-infra",
        lastActivityAt: "2026-12-04T06:04:00.000Z",
        markRefs: ["/Alook#5620/gus-infra#2608"],
      })

      const forumEntry = listed.bot_1?.find((e) => e.channelId === "ch_forum_thread")
      expect(forumEntry).toMatchObject({
        channel: "/Alook#5620/issues/#354",
        lastActivityAt: "2026-12-04T06:15:00.000Z",
        markRefs: ["/Alook#5620/issues#354", "/Alook#5620/issues/#354#2"],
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
})

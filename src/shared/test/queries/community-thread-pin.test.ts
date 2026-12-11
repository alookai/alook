import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createMigratedDb } from "../helpers/migrated-db"
import { FORUM_ARCHIVE_TAG } from "../../src/constants/community"
import { listPinnedDmChannels, pinDmConversation } from "../../src/db/queries/community/dm-pin"
import {
  getThreadPin,
  listPinnedSidebarThreadsInServer,
  listPinnedThreadsInParent,
  pinThreadConversation,
  THREAD_PIN_MAX_PER_PARENT,
  unpinThreadConversation,
} from "../../src/db/queries/community/thread-pin"
import { addMessageTag, replaceMessageTags } from "../../src/db/queries/community/message-tag"
import {
  clearChannelPermissionOverride,
  deleteChannelMemberAndChildParticipants,
  deleteThreadParticipantWithCreatorHandoff,
  setChannelPermissionOverride,
  updateChannel,
} from "../../src/db/queries/community/channel"
import { removeMemberAndOwnerBots } from "../../src/db/queries/community/member"
import { banUserFromServer } from "../../src/db/queries/community/ban"

const migrationsDir = resolve(import.meta.dirname, "../../../web/migrations")

describe("community thread pin D1 queries & auto-cleanup", () => {
  let ctx: ReturnType<typeof createMigratedDb>
  let seqCounter = 0
  const nowIso = "2026-12-10T00:00:00.000Z"

  function seedThread(opts: {
    id: string
    parentId: string
    openerId: string
    serverId?: string | null
    archived?: number
    lastMessageAt?: string
    tags?: string[]
  }) {
    seqCounter += 1
    const serverId = opts.serverId === undefined ? "srv_1" : opts.serverId
    ctx.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, seq, author_id, type, content, created_at)
       VALUES (?, ?, ?, 'user_alice', 'chat', ?, ?)`,
    ).run(opts.openerId, opts.parentId, seqCounter, `Opener ${opts.id}`, nowIso)
    ctx.sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, position, archived, created_at, last_message_at)
       VALUES (?, ?, ?, 'thread', ?, ?, 'user_alice', 0, ?, ?, ?)`,
    ).run(
      opts.id,
      serverId,
      `Thread ${opts.id}`,
      opts.parentId,
      opts.openerId,
      opts.archived ?? 0,
      nowIso,
      opts.lastMessageAt ?? nowIso,
    )
    for (const tag of opts.tags ?? []) {
      ctx.sqlite.prepare(
        `INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES (?, ?, ?, ?)`,
      ).run(`tag_${opts.openerId}_${tag}`, opts.openerId, opts.parentId, tag)
    }
  }

  beforeEach(() => {
    ctx = createMigratedDb()

    for (const [id, name, disc] of [
      ["user_alice", "Alice", "1001"],
      ["user_bob", "Bob", "1002"],
    ] as const) {
      ctx.sqlite.prepare(
        `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
         VALUES (?, ?, ?, 1, 0, ?, ?, 0, NULL, ?)`,
      ).run(id, name, `${id}@test.local`, nowIso, nowIso, disc)
    }

    ctx.sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv_1', 'Acme', '1234', '', 'user_alice', ?)`,
    ).run(nowIso)
    ctx.sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES ('sm_alice', 'srv_1', 'user_alice', 'owner', ?), ('sm_bob', 'srv_1', 'user_bob', 'member', ?)`,
    ).run(nowIso, nowIso)

    // Categories: public + private
    ctx.sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat_priv', 'srv_1', 'Private', 1, 1)`,
    ).run()

    // Channels: forum, text, private text, dm, group_dm
    ctx.sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, position, created_at)
       VALUES
         ('ch_forum', 'srv_1', NULL, 'ideas', 'forum', 0, ?),
         ('ch_text', 'srv_1', NULL, 'general', 'text', 1, ?),
         ('ch_priv', 'srv_1', 'cat_priv', 'secret', 'text', 2, ?),
         ('dm_1', NULL, NULL, NULL, 'dm', 0, ?),
         ('grp_1', NULL, NULL, 'Crew', 'group_dm', 0, ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso, nowIso)

    ctx.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES
         ('cm_dm', 'dm_1', 'user_alice', 'access', 'explicit', ?),
         ('cm_priv_a', 'ch_priv', 'user_alice', 'access', 'explicit', ?),
         ('cm_priv_b', 'ch_priv', 'user_bob', 'access', 'explicit', ?),
         ('cm_grp_a', 'grp_1', 'user_alice', 'access', 'explicit', ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso)
  })

  afterEach(() => {
    ctx.sqlite.close()
  })

  it("0154 migration copies existing community_dm_pin rows into community_channel_pin while keeping community_dm_pin intact", () => {
    const sqlite = new Sqlite(":memory:")
    try {
      sqlite.pragma("foreign_keys = ON")
      const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()
      const idx0154 = files.indexOf("0154_community_channel_pin.sql")
      expect(idx0154).toBeGreaterThan(0)
      for (const file of files.slice(0, idx0154)) {
        sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
      }
      sqlite.prepare(
        `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
         VALUES ('u_legacy', 'Legacy', 'legacy@test.local', 1, 0, ?, ?, 0, NULL, '2001')`,
      ).run(nowIso, nowIso)
      sqlite.prepare(
        `INSERT INTO community_channel (id, server_id, name, type, position, created_at)
         VALUES ('dm_legacy', NULL, NULL, 'dm', 0, ?)`,
      ).run(nowIso)
      sqlite.prepare(
        `INSERT INTO community_dm_pin (user_id, channel_id, pinned_at) VALUES ('u_legacy', 'dm_legacy', '2026-12-09T09:00:00.000Z')`,
      ).run()

      sqlite.exec(readFileSync(resolve(migrationsDir, "0154_community_channel_pin.sql"), "utf8"))

      expect(
        sqlite.prepare(`SELECT user_id, channel_id, pinned_at FROM community_channel_pin`).all(),
      ).toEqual([
        { user_id: "u_legacy", channel_id: "dm_legacy", pinned_at: "2026-12-09T09:00:00.000Z" },
      ])
      expect(
        sqlite.prepare(`SELECT COUNT(*) AS c FROM community_dm_pin`).get(),
      ).toEqual({ c: 1 })
    } finally {
      sqlite.close()
    }
  })

  it("isolates DM pins from thread pins, enforces cap=5 per parent, allows non-participating pins, and supports tags", async () => {
    await pinDmConversation(ctx.db, "user_alice", "dm_1", "2026-12-10T01:00:00.000Z")
    for (let i = 1; i <= 6; i += 1) {
      seedThread({
        id: `post_${i}`,
        parentId: "ch_forum",
        openerId: `op_${i}`,
        tags: i <= 2 ? ["rfc"] : [],
      })
    }
    seedThread({ id: "side_1", parentId: "ch_text", openerId: "op_side_1" })
    seedThread({ id: "grp_thread", parentId: "grp_1", openerId: "op_grp_1", serverId: null })
    seedThread({ id: "archived_post", parentId: "ch_forum", openerId: "op_arch", archived: 1 })
    seedThread({ id: "tag_archived_post", parentId: "ch_forum", openerId: "op_tag_arch", tags: [FORUM_ARCHIVE_TAG] })

    // Pin 5 posts in ch_forum (without any notify membership!)
    for (let i = 1; i <= THREAD_PIN_MAX_PER_PARENT; i += 1) {
      const res = await pinThreadConversation(ctx.db, "user_alice", `post_${i}`, `2026-12-10T0${i}:00:00.000Z`)
      expect(res.status).toBe("pinned")
    }
    // 6th post in same parent hits cap=5
    expect(await pinThreadConversation(ctx.db, "user_alice", "post_6")).toEqual({
      status: "limit-reached",
      limit: 5,
    })
    // Re-pinning an already-pinned post succeeds without hitting cap
    const repin = await pinThreadConversation(ctx.db, "user_alice", "post_1", "2026-12-10T09:00:00.000Z")
    expect(repin.status).toBe("pinned")

    // Different parent has its own independent 5-slot budget
    const sideRes = await pinThreadConversation(ctx.db, "user_alice", "side_1", "2026-12-10T08:00:00.000Z")
    expect(sideRes.status).toBe("pinned")

    // Ineligible targets rejected
    expect(await pinThreadConversation(ctx.db, "user_alice", "grp_thread")).toEqual({ status: "not-eligible" })
    expect(await pinThreadConversation(ctx.db, "user_alice", "archived_post")).toEqual({ status: "not-eligible" })
    expect(await pinThreadConversation(ctx.db, "user_alice", "tag_archived_post")).toEqual({ status: "not-eligible" })
    expect(await pinThreadConversation(ctx.db, "user_alice", "ch_text")).toEqual({ status: "not-eligible" })

    // DM pins never include thread pins
    expect(await listPinnedDmChannels(ctx.db, "user_alice")).toEqual([
      { channelId: "dm_1", pinnedAt: "2026-12-10T01:00:00.000Z" },
    ])

    // Single lookup & per-parent list (with and without tag filter)
    expect(await getThreadPin(ctx.db, "user_alice", "post_1")).toBe("2026-12-10T09:00:00.000Z")
    expect(await getThreadPin(ctx.db, "user_bob", "post_1")).toBeNull()
    expect((await listPinnedThreadsInParent(ctx.db, "user_alice", "ch_forum")).map((r) => r.id)).toEqual([
      "post_1", "post_5", "post_4", "post_3", "post_2",
    ])
    expect((await listPinnedThreadsInParent(ctx.db, "user_alice", "ch_forum", { tag: "rfc" })).map((r) => r.id)).toEqual([
      "post_1", "post_2",
    ])

    // Sidebar read respects readableParentIds scoping
    expect((await listPinnedSidebarThreadsInServer(ctx.db, "user_alice", "srv_1", ["ch_text"])).map((r) => r.id)).toEqual([
      "side_1",
    ])
    expect(await listPinnedSidebarThreadsInServer(ctx.db, "user_alice", "srv_1", [])).toEqual([])

    // No notify memberships were created by pinning
    const notifyCount = ctx.sqlite
      .prepare(`SELECT COUNT(*) AS c FROM community_channel_member WHERE user_id = 'user_alice' AND relation = 'notify'`)
      .get() as { c: number }
    expect(notifyCount.c).toBe(0)

    // Unpin frees a slot
    await unpinThreadConversation(ctx.db, "user_alice", "post_2")
    expect((await pinThreadConversation(ctx.db, "user_alice", "post_6")).status).toBe("pinned")
  })

  it("auto-clears pins on archive, thread leave, private member removal, permission drop to none, and server kick/ban", async () => {
    seedThread({ id: "t_arch_tag", parentId: "ch_forum", openerId: "op_at" })
    seedThread({ id: "t_arch_rep", parentId: "ch_forum", openerId: "op_ar" })
    seedThread({ id: "t_arch_upd", parentId: "ch_text", openerId: "op_au" })
    seedThread({ id: "t_leave", parentId: "ch_text", openerId: "op_lv" })
    seedThread({ id: "t_priv", parentId: "ch_priv", openerId: "op_pv" })
    seedThread({ id: "t_perm", parentId: "ch_text", openerId: "op_pm" })
    seedThread({ id: "t_kick", parentId: "ch_forum", openerId: "op_kk" })

    for (const id of ["t_arch_tag", "t_arch_rep", "t_arch_upd", "t_leave", "t_priv", "t_perm", "t_kick"]) {
      expect((await pinThreadConversation(ctx.db, "user_bob", id)).status).toBe("pinned")
    }

    // 1. Archive via addMessageTag
    await addMessageTag(ctx.db, { messageId: "op_at", channelId: "ch_forum", tag: FORUM_ARCHIVE_TAG, threadId: "t_arch_tag" })
    expect(await getThreadPin(ctx.db, "user_bob", "t_arch_tag")).toBeNull()

    // 2. Archive via replaceMessageTags
    await replaceMessageTags(ctx.db, { messageId: "op_ar", channelId: "ch_forum", tags: [FORUM_ARCHIVE_TAG], threadId: "t_arch_rep" })
    expect(await getThreadPin(ctx.db, "user_bob", "t_arch_rep")).toBeNull()

    // 3. Archive via updateChannel
    await updateChannel(ctx.db, "t_arch_upd", { archived: 1 })
    expect(await getThreadPin(ctx.db, "user_bob", "t_arch_upd")).toBeNull()

    // 4. Thread leave
    ctx.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES ('cm_notify_lv', 't_leave', 'user_bob', 'notify', 'explicit', ?)`,
    ).run(nowIso)
    await deleteThreadParticipantWithCreatorHandoff(ctx.db, "t_leave", "user_bob")
    expect(await getThreadPin(ctx.db, "user_bob", "t_leave")).toBeNull()

    // 5. Private channel member removal
    await deleteChannelMemberAndChildParticipants(ctx.db, "ch_priv", "user_bob")
    expect(await getThreadPin(ctx.db, "user_bob", "t_priv")).toBeNull()

    // 6. Permission drop to read preserves pin; drop to none clears pin
    await setChannelPermissionOverride(ctx.db, {
      channelId: "ch_text",
      userId: "user_bob",
      permission: "read",
      addedBy: "user_alice",
      targetIsBot: false,
    })
    expect(await getThreadPin(ctx.db, "user_bob", "t_perm")).not.toBeNull()
    await setChannelPermissionOverride(ctx.db, {
      channelId: "ch_text",
      userId: "user_bob",
      permission: "none",
      addedBy: "user_alice",
      targetIsBot: false,
    })
    expect(await getThreadPin(ctx.db, "user_bob", "t_perm")).toBeNull()
    await clearChannelPermissionOverride(ctx.db, {
      channelId: "ch_text",
      userId: "user_bob",
      targetIsBot: false,
      resultingPermission: "write",
    })

    // 7. Server removal clears remaining server thread pins
    expect(await getThreadPin(ctx.db, "user_bob", "t_kick")).not.toBeNull()
    await removeMemberAndOwnerBots(ctx.db, "sm_bob", "srv_1", "user_bob", [])
    expect(await getThreadPin(ctx.db, "user_bob", "t_kick")).toBeNull()

    // 8. Server ban also clears server thread pins
    ctx.sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES ('sm_bob2', 'srv_1', 'user_bob', 'member', ?)`,
    ).run(nowIso)
    expect((await pinThreadConversation(ctx.db, "user_bob", "t_kick")).status).toBe("pinned")
    await banUserFromServer(ctx.db, {
      serverId: "srv_1",
      targetUserId: "user_bob",
      bannedBy: "user_alice",
      reason: null,
      botUserIds: [],
    })
    expect(await getThreadPin(ctx.db, "user_bob", "t_kick")).toBeNull()
  })
})

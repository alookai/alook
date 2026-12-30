import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createDb, queries } from "../../src/db/exports"
import { createBudgetedD1, createMigratedBudgetSqlite } from "../helpers/budget-d1"

const NOW = "2026-12-30T10:00:00.000Z"

describe("communityScheduleHydration against real migrated SQLite", () => {
  let sqlite: DatabaseSync
  let db: ReturnType<typeof createDb>

  beforeAll(() => {
    sqlite = createMigratedBudgetSqlite()
    sqlite.exec("BEGIN")
    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt,
        discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    insertUser.run("owner", "Owner", "owner@test.local", NOW, NOW, "0001", 0, null, null)
    insertUser.run("peer_h", "PeerHuman", "peer@test.local", NOW, NOW, "0002", 0, null, null)
    insertUser.run("peer_del", "PeerDel", "del@test.local", NOW, NOW, "0003", 0, null, NOW)
    insertUser.run("bot_a", "BotA", "ba@bot.alook.internal", NOW, NOW, "1001", 1, "owner", null)
    insertUser.run("bot_b", "BotB", "bb@bot.alook.internal", NOW, NOW, "1002", 1, "owner", null)
    insertUser.run("bot_ro", "BotRo", "bro@bot.alook.internal", NOW, NOW, "1003", 1, "owner", null)
    insertUser.run("bot_vis", "BotVis", "bvis@bot.alook.internal", NOW, NOW, "1004", 1, "peer_h", null)

    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv_1', 'Studio', '0042', '', 'owner', ?)`,
    ).run(NOW)
    sqlite.prepare(
      `INSERT INTO community_server_member
        (id, server_id, user_id, role, hide_my_bots, allow_bot_in_private_without_owner,
         bot_access_mode, joined_at)
       VALUES
        ('sm_o', 'srv_1', 'owner', 'owner', 1, 0, 'read_write', ?),
        ('sm_ph', 'srv_1', 'peer_h', 'member', 0, 0, 'read_write', ?),
        ('sm_ba', 'srv_1', 'bot_a', 'member', 1, 0, 'read_write', ?),
        ('sm_bro', 'srv_1', 'bot_ro', 'member', 0, 0, 'read_only', ?),
        ('sm_bvis', 'srv_1', 'bot_vis', 'member', 0, 0, 'read_write', ?)`,
    ).run(NOW, NOW, NOW, NOW, NOW)

    sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat_pub', 'srv_1', 'Public', 0, 0), ('cat_priv', 'srv_1', 'Private', 1, 1)`,
    ).run()

    const insertCh = sqlite.prepare(
      `INSERT INTO community_channel
        (id, server_id, category_id, name, type, topic, position, parent_channel_id,
         creator_id, message_count, archived, parent_message_id, posting_policy,
         bot_default_permission, last_seq, last_visible_seq, created_at)
       VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, 1, ?, ?, ?, ?, 1, 1, ?)`,
    )
    insertCh.run("ch_pub", "srv_1", "cat_pub", "general", "text", null, "owner", 0, null, "everyone", "write", NOW)
    insertCh.run("ch_arch", "srv_1", "cat_pub", "archived", "text", null, "owner", 1, null, "everyone", "write", NOW)
    insertCh.run("ch_bot_none", "srv_1", "cat_pub", "no-bots", "text", null, "owner", 0, null, "everyone", "none", NOW)
    insertCh.run("ch_bot_read", "srv_1", "cat_pub", "ro-bots", "text", null, "owner", 0, null, "everyone", "read", NOW)
    insertCh.run("ch_priv", "srv_1", "cat_priv", "secret", "text", null, "peer_h", 0, null, "everyone", "write", NOW)
    insertCh.run("ch_muted", "srv_1", "cat_pub", "muted", "text", null, "owner", 0, null, "everyone", "write", NOW)
    insertCh.run("dm_bots", null, null, null, "dm", null, null, 0, null, "everyone", "write", NOW)
    insertCh.run("dm_unfriend", null, null, null, "dm", null, null, 0, null, "everyone", "write", NOW)
    insertCh.run("dm_blocked", null, null, null, "dm", null, null, 0, null, "everyone", "write", NOW)
    insertCh.run("dm_peer_del", null, null, null, "dm", null, null, 0, null, "everyone", "write", NOW)
    insertCh.run("gdm_bots", null, null, "Ops", "group_dm", null, "bot_a", 0, null, "everyone", "write", NOW)

    const insertMsg = sqlite.prepare(
      `INSERT INTO community_message
        (id, author_id, content, channel_id, type, seq, created_at, deleted_at)
       VALUES (?, ?, ?, ?, 'default', ?, ?, ?)`,
    )
    insertMsg.run("m_pub", "owner", "Live message", "ch_pub", 1, NOW, null)
    insertMsg.run("m_soft_del", "owner", "Soft deleted", "ch_pub", 2, NOW, NOW)
    insertMsg.run("m_dm_bots", "bot_a", "Private bot DM msg", "dm_bots", 1, NOW, null)
    insertMsg.run("m_arch_parent", "owner", "Thread root", "ch_arch", 1, NOW, null)
    insertMsg.run("m_dm_root", "bot_a", "DM root", "dm_bots", 2, NOW, null)

    insertCh.run(
      "th_in_arch",
      "srv_1",
      null,
      "Child thread",
      "thread",
      "ch_arch",
      "owner",
      0,
      "m_arch_parent",
      "everyone",
      "write",
      NOW,
    )
    insertCh.run(
      "th_dm_arch",
      null,
      null,
      "DM sidechat",
      "thread",
      "dm_bots",
      "bot_a",
      1,
      "m_dm_root",
      "everyone",
      "write",
      NOW,
    )

    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES
        ('cm1', 'dm_bots', 'bot_a', 'access', 'added', ?),
        ('cm2', 'dm_bots', 'bot_b', 'access', 'added', ?),
        ('cm3', 'dm_unfriend', 'bot_a', 'access', 'added', ?),
        ('cm4', 'dm_unfriend', 'peer_h', 'access', 'added', ?),
        ('cm5', 'dm_blocked', 'bot_a', 'access', 'added', ?),
        ('cm6', 'dm_blocked', 'bot_vis', 'access', 'added', ?),
        ('cm7', 'dm_peer_del', 'bot_a', 'access', 'added', ?),
        ('cm8', 'dm_peer_del', 'peer_del', 'access', 'added', ?),
        ('cm9', 'gdm_bots', 'bot_a', 'access', 'added', ?),
        ('cm10', 'gdm_bots', 'bot_b', 'access', 'added', ?),
        ('cm11', 'ch_priv', 'bot_a', 'access', 'added', ?)`,
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW)

    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES
        ('fr_bots', 'bot_a', 'bot_b', 'accepted', ?, ?),
        ('fr_blk', 'bot_a', 'bot_vis', 'blocked', ?, ?),
        ('fr_del', 'bot_a', 'peer_del', 'accepted', ?, ?)`,
    ).run(NOW, NOW, NOW, NOW, NOW, NOW)

    sqlite.prepare(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES
        ('ns_ch', 'bot_a', NULL, 'ch_muted', 'nothing'),
        ('ns_srv', 'bot_vis', 'srv_1', NULL, 'all')`,
    ).run()

    sqlite.exec("COMMIT")
    db = createDb(createBudgetedD1(sqlite).d1)
  })

  afterAll(() => {
    sqlite.close()
  })

  it("short-circuits cleanly on empty inputs", async () => {
    const res = await queries.communityScheduleHydration.batchHydrateScheduleSources(db, {
      callerUserId: "owner",
      channelIds: [],
      messageIds: [],
      botChannelPairs: [],
      botUserIds: [],
    })
    expect(res.readableChannels).toEqual([])
    expect(res.messagesById.size).toBe(0)
    expect(res.botAuthRowByPairKey.size).toBe(0)
    expect(res.extraCreatorUsers).toEqual([])
  })

  it("hydrates extra creator users cleanly when channelIds and messageIds are empty", async () => {
    const res = await queries.communityScheduleHydration.batchHydrateScheduleSources(db, {
      callerUserId: "owner",
      channelIds: [],
      messageIds: [],
      botChannelPairs: [],
      botUserIds: [],
      extraCreatorUserIds: ["peer_h"],
    })
    expect(res.extraCreatorUsers).toEqual([
      { id: "peer_h", name: "PeerHuman", discriminator: "0002", avatarVersion: 0 },
    ])
    expect(res.readableChannels).toEqual([])
    expect(res.messagesById.size).toBe(0)
    expect(res.botAuthRowByPairKey.size).toBe(0)
  })

  it("hydrates caller channels, soft-deleted messages, bot notifications, and all chat types", async () => {
    const pairs = [
      { key: "pub_a", channelId: "ch_pub", botUserId: "bot_a" },
      { key: "pub_ro", channelId: "ch_pub", botUserId: "bot_ro" },
      { key: "arch_a", channelId: "ch_arch", botUserId: "bot_a" },
      { key: "th_arch_a", channelId: "th_in_arch", botUserId: "bot_a" },
      { key: "bot_none_hidden", channelId: "ch_bot_none", botUserId: "bot_a" },
      { key: "bot_none_vis", channelId: "ch_bot_none", botUserId: "bot_vis" },
      { key: "bot_read_vis", channelId: "ch_bot_read", botUserId: "bot_vis" },
      { key: "priv_unattended", channelId: "ch_priv", botUserId: "bot_a" },
      { key: "muted_a", channelId: "ch_muted", botUserId: "bot_a" },
      { key: "dm_bots_a", channelId: "dm_bots", botUserId: "bot_a" },
      { key: "th_dm_arch_a", channelId: "th_dm_arch", botUserId: "bot_a" },
      { key: "dm_unfriend_a", channelId: "dm_unfriend", botUserId: "bot_a" },
      { key: "dm_blocked_a", channelId: "dm_blocked", botUserId: "bot_a" },
      { key: "dm_peer_del_a", channelId: "dm_peer_del", botUserId: "bot_a" },
      { key: "gdm_a", channelId: "gdm_bots", botUserId: "bot_a" },
      { key: "missing_ch", channelId: "no_such_channel", botUserId: "bot_a" },
    ]
    const hydrated = await queries.communityScheduleHydration.batchHydrateScheduleSources(db, {
      callerUserId: "owner",
      channelIds: [...new Set(pairs.map((p) => p.channelId))],
      messageIds: ["m_pub", "m_soft_del", "m_dm_bots"],
      botChannelPairs: pairs,
      botUserIds: ["bot_a", "bot_ro", "bot_vis"],
      extraCreatorUserIds: ["peer_h"],
    })

    expect(hydrated.extraCreatorUsers.map((u) => u.id)).toEqual(["peer_h"])
    expect(hydrated.readableChannels.map((c) => c.id)).toContain("ch_pub")
    expect(hydrated.readableChannels.map((c) => c.id)).not.toContain("dm_bots")
    expect(hydrated.readableChannels.map((c) => c.id)).not.toContain("gdm_bots")
    expect(hydrated.messagesById.get("m_pub")?.deletedAt).toBeNull()
    expect(hydrated.messagesById.get("m_soft_del")?.deletedAt).toBe(NOW)
    expect(hydrated.messagesById.get("m_dm_bots")?.channelId).toBe("dm_bots")

    const evalKey = (key: string, botId: string) =>
      queries.communityScheduleHydration.evaluateBotScheduleSourceAccess(
        hydrated.botAuthRowByPairKey.get(key),
        botId,
        hydrated.notifLookupByBotId.get(botId),
      )

    expect(evalKey("pub_a", "bot_a")).toBe("ready")
    expect(evalKey("pub_ro", "bot_ro")).toBe("cannot_post")
    expect(evalKey("arch_a", "bot_a")).toBe("cannot_post")
    expect(evalKey("th_arch_a", "bot_a")).toBe("cannot_post")
    // Hide My Bots: bot_a (hide_my_bots=1) ignores botDefaultPermission='none'; bot_vis (0) gets lost_access.
    expect(evalKey("bot_none_hidden", "bot_a")).toBe("ready")
    expect(evalKey("bot_none_vis", "bot_vis")).toBe("lost_access")
    expect(evalKey("bot_read_vis", "bot_vis")).toBe("cannot_post")
    // Unattended private bot without owner in ch_priv -> lost_access
    expect(evalKey("priv_unattended", "bot_a")).toBe("lost_access")
    // Muted channel notification setting === 'nothing' -> cannot_post
    expect(evalKey("muted_a", "bot_a")).toBe("cannot_post")
    // Bot-to-bot DM (viewer hidden, bot friends) -> ready
    expect(evalKey("dm_bots_a", "bot_a")).toBe("ready")
    expect(evalKey("th_dm_arch_a", "bot_a")).toBe("cannot_post")
    expect(evalKey("dm_unfriend_a", "bot_a")).toBe("lost_access")
    expect(evalKey("dm_blocked_a", "bot_a")).toBe("lost_access")
    expect(evalKey("dm_peer_del_a", "bot_a")).toBe("lost_access")
    expect(evalKey("gdm_a", "bot_a")).toBe("ready")
    expect(evalKey("missing_ch", "bot_a")).toBe("lost_access")
  })

  it("chunks >50 bot-channel auth statements cleanly via runChunkedBatchDynamic", async () => {
    const manyPairs = Array.from({ length: 52 }, (_, i) => ({
      key: `pair_${i}`,
      channelId: i % 2 === 0 ? "ch_pub" : "dm_bots",
      botUserId: "bot_a",
    }))
    const hydrated = await queries.communityScheduleHydration.batchHydrateScheduleSources(db, {
      callerUserId: "owner",
      channelIds: ["ch_pub", "dm_bots"],
      messageIds: ["m_pub"],
      botChannelPairs: manyPairs,
      botUserIds: ["bot_a"],
    })
    expect(hydrated.botAuthRowByPairKey.size).toBe(52)
    expect(
      queries.communityScheduleHydration.evaluateBotScheduleSourceAccess(
        hydrated.botAuthRowByPairKey.get("pair_51"),
        "bot_a",
      ),
    ).toBe("ready")
  })
})

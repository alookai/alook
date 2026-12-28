import { describe, expect, it } from "vitest";
import { createMigratedDb, syncSeededKernelState } from "../helpers/migrated-db";
import * as agentInbox from "../../src/db/queries/community/agent-inbox";
import * as inboxQueries from "../../src/db/queries/community/inbox";
import * as mentionQueries from "../../src/db/queries/community/mention";
import * as serverQueries from "../../src/db/queries/community/server";
import {
  hasSuppressedNotificationSetting,
  loadNotificationSettingLookupsForUsers,
  loadUserNotificationSettingLookup,
  resolveEffectiveNotificationLevel,
  resolveNotificationEligibilityForUsers,
} from "../../src/db/queries/community/notification-eligibility";
import {
  advanceReadStateRevisionsForChannelDefaultNotificationChange,
  advanceReadStateRevisionsForServerDefaultNotificationChange,
  removeChannelOverride,
  removeServerOverride,
} from "../../src/db/queries/community/notification-setting";

describe("per-channel default_notification_level (SQL + JS parity on migrated SQLite)", () => {
  it("enforces full 7-tier precedence across JS lookup, SQL eligibility, human inbox, mention suppression, server rail, and bot inbox", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('owner', 'Owner', 'owner@notif.test', '0001', 0),
          ('u_default', 'PlainUser', 'plain@notif.test', '0002', 0),
          ('u_srv_all', 'ServerOverrideUser', 'srv@notif.test', '0003', 0),
          ('u_parent_all', 'ParentOverrideUser', 'parent@notif.test', '0004', 0),
          ('u_thread_all', 'ThreadOverrideUser', 'thread@notif.test', '0005', 0),
          ('bot_1', 'HelperBot', 'bot@notif.test', '0006', 1);

        INSERT INTO community_server (id, name, discriminator, owner_id, default_notification_level, created_at) VALUES
          ('srv_1', 'Studio', '0001', 'owner', 'all', '2026-09-01T00:00:00Z');

        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_owner', 'srv_1', 'owner', 'owner', '2026-09-01T00:00:00Z'),
          ('sm_plain', 'srv_1', 'u_default', 'member', '2026-09-01T00:00:00Z'),
          ('sm_srv', 'srv_1', 'u_srv_all', 'member', '2026-09-01T00:00:00Z'),
          ('sm_parent', 'srv_1', 'u_parent_all', 'member', '2026-09-01T00:00:00Z'),
          ('sm_thread', 'srv_1', 'u_thread_all', 'member', '2026-09-01T00:00:00Z'),
          ('sm_bot', 'srv_1', 'bot_1', 'member', '2026-09-01T00:00:00Z');

        INSERT INTO community_channel (id, server_id, name, type, default_notification_level, created_at) VALUES
          ('ch_inherit', 'srv_1', 'general', 'text', NULL, '2026-09-01T00:00:00Z'),
          ('ch_mentions', 'srv_1', 'announcements', 'text', 'mentions', '2026-09-01T00:00:00Z'),
          ('ch_nothing', 'srv_1', 'firehose', 'text', 'nothing', '2026-09-01T00:00:00Z');

        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_inherit_plain', 'owner', 'ch_inherit', 1, 'hello general', '2026-09-02T00:01:00Z'),
          ('m_mentions_plain', 'owner', 'ch_mentions', 1, 'quiet update', '2026-09-02T00:02:00Z'),
          ('m_mentions_ping', 'owner', 'ch_mentions', 2, 'ping everyone', '2026-09-02T00:03:00Z'),
          ('m_nothing_ping', 'owner', 'ch_nothing', 1, 'muted ping', '2026-09-02T00:04:00Z');

        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, default_notification_level, created_at) VALUES
          ('th_under_mentions', 'srv_1', 'Discussion', 'thread', 'ch_mentions', 'm_mentions_plain', NULL, '2026-09-02T00:05:00Z'),
          ('th_under_nothing', 'srv_1', 'MutedThread', 'thread', 'ch_nothing', 'm_nothing_ping', NULL, '2026-09-02T00:05:00Z');

        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_th1_plain', 'th_under_mentions', 'u_default', 'notify', 'added', '2026-09-02T00:05:00Z'),
          ('cm_th1_srv', 'th_under_mentions', 'u_srv_all', 'notify', 'added', '2026-09-02T00:05:00Z'),
          ('cm_th1_parent', 'th_under_mentions', 'u_parent_all', 'notify', 'added', '2026-09-02T00:05:00Z'),
          ('cm_th1_thread', 'th_under_mentions', 'u_thread_all', 'notify', 'added', '2026-09-02T00:05:00Z'),
          ('cm_th1_bot', 'th_under_mentions', 'bot_1', 'notify', 'added', '2026-09-02T00:05:00Z'),
          ('cm_th2_plain', 'th_under_nothing', 'u_default', 'notify', 'added', '2026-09-02T00:05:00Z');

        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_th_mentions_plain', 'owner', 'th_under_mentions', 1, 'thread reply', '2026-09-02T00:06:00Z'),
          ('m_th_nothing_ping', 'owner', 'th_under_nothing', 1, 'muted thread ping', '2026-09-02T00:07:00Z');

        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_1', 'm_mentions_ping', 'u_default', 'mention', 0),
          ('men_2', 'm_mentions_ping', 'bot_1', 'mention', 0),
          ('men_3', 'm_nothing_ping', 'u_default', 'mention', 0),
          ('men_4', 'm_nothing_ping', 'u_srv_all', 'mention', 0),
          ('men_5', 'm_nothing_ping', 'bot_1', 'mention', 0),
          ('men_6', 'm_th_nothing_ping', 'u_default', 'mention', 0);

        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_srv_all', 'u_srv_all', 'srv_1', NULL, 'all'),
          ('ns_parent_all', 'u_parent_all', NULL, 'ch_mentions', 'all'),
          ('ns_parent_srv_nothing', 'u_parent_all', 'srv_1', NULL, 'nothing'),
          ('ns_thread_all', 'u_thread_all', NULL, 'th_under_mentions', 'all'),
          ('ns_thread_parent_nothing', 'u_thread_all', NULL, 'ch_mentions', 'nothing');
      `);
      syncSeededKernelState(sqlite);

      // 1. Single-user & multi-user batched lookups both populate channelDefaultByChannelId
      const plainLookup = await loadUserNotificationSettingLookup(db, "u_default", {
        includeServerDefaults: true,
      });
      expect(plainLookup.channelDefaultByChannelId?.get("ch_mentions")).toBe("mentions");
      expect(plainLookup.channelDefaultByChannelId?.get("ch_nothing")).toBe("nothing");
      expect(plainLookup.channelDefaultByChannelId?.has("ch_inherit")).toBe(false);
      expect(hasSuppressedNotificationSetting(plainLookup)).toBe(true);

      const multiLookups = await loadNotificationSettingLookupsForUsers(
        db,
        ["u_default", "u_srv_all", "u_parent_all", "u_thread_all", "bot_1"],
        { includeServerDefaults: true },
      );

      // Verify JS vs SQL parity on ch_mentions, ch_nothing, and th_under_mentions
      const chMentions = { id: "ch_mentions", serverId: "srv_1", parentChannelId: null };
      const chNothing = { id: "ch_nothing", serverId: "srv_1", parentChannelId: null };
      const thMentions = { id: "th_under_mentions", serverId: "srv_1", parentChannelId: "ch_mentions" };
      const thNothing = { id: "th_under_nothing", serverId: "srv_1", parentChannelId: "ch_nothing" };

      const sqlChMentions = await resolveNotificationEligibilityForUsers(
        db,
        ["u_default", "u_srv_all", "u_parent_all", "u_thread_all", "bot_1"],
        "m_mentions_plain",
      );
      const sqlChNothing = await resolveNotificationEligibilityForUsers(
        db,
        ["u_default", "u_srv_all", "bot_1"],
        "m_nothing_ping",
      );
      const sqlThMentions = await resolveNotificationEligibilityForUsers(
        db,
        ["u_default", "u_srv_all", "u_parent_all", "u_thread_all", "bot_1"],
        "m_th_mentions_plain",
      );
      const sqlThNothing = await resolveNotificationEligibilityForUsers(
        db,
        ["u_default"],
        "m_th_nothing_ping",
      );

      for (const uid of ["u_default", "u_srv_all", "u_parent_all", "u_thread_all", "bot_1"]) {
        const lookup = multiLookups.get(uid)!;
        expect(resolveEffectiveNotificationLevel(lookup, chMentions)).toBe(
          sqlChMentions.get(uid)!.currentLevel,
        );
        expect(resolveEffectiveNotificationLevel(lookup, thMentions)).toBe(
          sqlThMentions.get(uid)!.currentLevel,
        );
      }

      // Exact expected effective levels per tier:
      expect(sqlChMentions.get("u_default")!.currentLevel).toBe("mentions"); // channel_default
      expect(sqlChMentions.get("u_srv_all")!.currentLevel).toBe("all"); // user_server > channel_default
      expect(sqlChMentions.get("u_parent_all")!.currentLevel).toBe("all"); // user_channel > user_server
      expect(sqlChMentions.get("u_thread_all")!.currentLevel).toBe("nothing"); // user_channel on parent

      expect(sqlChNothing.get("u_default")!.currentLevel).toBe("nothing"); // channel_default='nothing'
      expect(sqlChNothing.get("u_srv_all")!.currentLevel).toBe("all"); // user_server > channel_default
      expect(sqlChNothing.get("bot_1")!.currentLevel).toBe("nothing"); // bot respects channel_default

      expect(sqlThMentions.get("u_default")!.currentLevel).toBe("mentions"); // parent_default
      expect(sqlThMentions.get("u_srv_all")!.currentLevel).toBe("all"); // user_server > parent_default
      expect(sqlThMentions.get("u_parent_all")!.currentLevel).toBe("all"); // user_parent > user_server
      expect(sqlThMentions.get("u_thread_all")!.currentLevel).toBe("all"); // user_channel > user_parent
      expect(sqlThNothing.get("u_default")!.currentLevel).toBe("nothing"); // parent_default='nothing'
      expect(resolveEffectiveNotificationLevel(plainLookup, chNothing)).toBe("nothing");
      expect(resolveEffectiveNotificationLevel(plainLookup, thNothing)).toBe("nothing");

      // 2. Human inbox: ch_mentions only counts the mention (1), ch_nothing & th_under_nothing are suppressed
      const humanUnread = await inboxQueries.listEligibleUnreadChannels(
        db,
        "u_default",
        ["ch_inherit", "ch_mentions", "ch_nothing", "th_under_mentions", "th_under_nothing"],
        { settings: plainLookup },
      );
      expect(
        humanUnread
          .map((r) => ({ id: r.channelId, unread: r.unreadCount }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ).toEqual([
        { id: "ch_inherit", unread: 1 },
        { id: "ch_mentions", unread: 1 },
      ]);

      // 3. Mention suppression & ServerRail mention badge: ch_nothing and th_under_nothing mentions are hidden for u_default, visible for u_srv_all
      const plainMentions = await mentionQueries.listUnreadMentions(db, "u_default", {
        visibleAnchorChannelIds: ["ch_inherit", "ch_mentions", "ch_nothing"],
        settings: plainLookup,
      });
      expect(plainMentions.map((m) => m.message.id)).toEqual(["m_mentions_ping"]);

      const plainServers = await serverQueries.listUserServers(db, "u_default");
      expect(plainServers.find((s) => s.id === "srv_1")?.mentions).toBe(1);

      const srvOverrideServers = await serverQueries.listUserServers(db, "u_srv_all");
      expect(srvOverrideServers.find((s) => s.id === "srv_1")?.mentions).toBe(1);

      // 4. Bot inbox: ch_mentions delivers ONLY the mention, ch_nothing delivers nothing, th_under_mentions delivers nothing (no mention)
      const botUnread = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 });
      expect(botUnread.map((m) => m.id)).toEqual(["m_inherit_plain", "m_mentions_ping"]);

      await expect(
        agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_nothing", 0),
      ).resolves.toBe(false);
      await expect(
        agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "th_under_mentions", 0),
      ).resolves.toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("advances read-state revisions only for unaffected-free human members on channel default change and honors channel_default in removeServerOverride/removeChannelOverride", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES
          ('u_affected', 'Affected', 'a@rev.test', '0001', 0, NULL),
          ('u_other_ch_override', 'OtherOverride', 'o@rev.test', '0002', 0, NULL),
          ('u_srv_override', 'ServerOverride', 's@rev.test', '0003', 0, NULL),
          ('u_ch_override', 'ChannelOverride', 'c@rev.test', '0004', 0, NULL),
          ('u_deleted', 'Deleted', 'd@rev.test', '0005', 0, '2026-09-01T00:00:00Z'),
          ('bot_member', 'Bot', 'b@rev.test', '0006', 1, NULL);

        INSERT INTO community_server (id, name, discriminator, owner_id, default_notification_level, created_at) VALUES
          ('srv_1', 'Studio', '0001', 'u_affected', 'all', '2026-09-01T00:00:00Z');

        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_1', 'srv_1', 'u_affected', 'owner', '2026-09-01T00:00:00Z'),
          ('sm_2', 'srv_1', 'u_other_ch_override', 'member', '2026-09-01T00:00:00Z'),
          ('sm_3', 'srv_1', 'u_srv_override', 'member', '2026-09-01T00:00:00Z'),
          ('sm_4', 'srv_1', 'u_ch_override', 'member', '2026-09-01T00:00:00Z'),
          ('sm_5', 'srv_1', 'u_deleted', 'member', '2026-09-01T00:00:00Z'),
          ('sm_6', 'srv_1', 'bot_member', 'member', '2026-09-01T00:00:00Z');

        INSERT INTO community_channel (id, server_id, name, type, default_notification_level, created_at) VALUES
          ('ch_target', 'srv_1', 'alerts', 'text', 'mentions', '2026-09-01T00:00:00Z'),
          ('ch_other', 'srv_1', 'random', 'text', NULL, '2026-09-01T00:00:00Z');

        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_srv', 'u_srv_override', 'srv_1', NULL, 'mentions'),
          ('ns_ch', 'u_ch_override', NULL, 'ch_target', 'mentions'),
          ('ns_other', 'u_other_ch_override', NULL, 'ch_other', 'nothing');
      `);

      const revisions = await advanceReadStateRevisionsForChannelDefaultNotificationChange(
        db,
        "srv_1",
        "ch_target",
      );
      expect(revisions.map((r) => r.userId).sort()).toEqual([
        "u_affected",
        "u_other_ch_override",
      ]);

      // Removing u_ch_override ('mentions') on ch_target (default='mentions') does NOT change effective level -> null revision
      const removedSame = await removeChannelOverride(db, {
        userId: "u_ch_override",
        channelId: "ch_target",
        actorKind: "human",
      });
      expect(removedSame.readStateRevision).toBeNull();

      // Removing u_srv_override ('mentions') on srv_1 where ch_other has NULL (server default='all') DOES change effective level on ch_other -> advances revision
      const removedSrv = await removeServerOverride(db, {
        userId: "u_srv_override",
        serverId: "srv_1",
        actorKind: "human",
      });
      expect(removedSrv.readStateRevision).toBeTypeOf("number");
    } finally {
      sqlite.close();
    }
  });

  it("scopes private channel default_notification_level revision advance strictly to accessible human members and creator", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES
          ('u_creator', 'Creator', 'creator@priv.test', '0001', 0, NULL),
          ('u_priv_member', 'PrivMember', 'pm@priv.test', '0002', 0, NULL),
          ('u_priv_override', 'PrivOverride', 'po@priv.test', '0003', 0, NULL),
          ('u_non_member', 'NonMember', 'nm@priv.test', '0004', 0, NULL),
          ('u_notify_only', 'NotifyOnly', 'no@priv.test', '0005', 0, NULL),
          ('bot_priv', 'PrivBot', 'bot@priv.test', '0006', 1, NULL);

        INSERT INTO community_server (id, name, discriminator, owner_id, default_notification_level, created_at) VALUES
          ('srv_priv', 'PrivateStudio', '0001', 'u_creator', 'all', '2026-09-01T00:00:00Z');

        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('smp_1', 'srv_priv', 'u_creator', 'owner', '2026-09-01T00:00:00Z'),
          ('smp_2', 'srv_priv', 'u_priv_member', 'member', '2026-09-01T00:00:00Z'),
          ('smp_3', 'srv_priv', 'u_priv_override', 'member', '2026-09-01T00:00:00Z'),
          ('smp_4', 'srv_priv', 'u_non_member', 'member', '2026-09-01T00:00:00Z'),
          ('smp_5', 'srv_priv', 'u_notify_only', 'member', '2026-09-01T00:00:00Z'),
          ('smp_6', 'srv_priv', 'bot_priv', 'member', '2026-09-01T00:00:00Z');

        INSERT INTO community_category (id, server_id, name, position, private) VALUES
          ('cat_priv', 'srv_priv', 'Secret', 0, 1);

        INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, default_notification_level, created_at) VALUES
          ('ch_priv', 'srv_priv', 'cat_priv', 'ops', 'text', 'u_creator', 'mentions', '2026-09-01T00:00:00Z');

        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cmp_1', 'ch_priv', 'u_priv_member', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cmp_2', 'ch_priv', 'u_priv_override', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cmp_3', 'ch_priv', 'u_notify_only', 'notify', 'added', '2026-09-01T00:00:00Z'),
          ('cmp_4', 'ch_priv', 'bot_priv', 'access', 'added', '2026-09-01T00:00:00Z');

        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('nsp_1', 'u_priv_override', NULL, 'ch_priv', 'all');
      `);

      // 1. Auto-detected privacy (no opts) advances ONLY u_priv_member and u_creator (creator-only access)
      const autoRevs = await advanceReadStateRevisionsForChannelDefaultNotificationChange(
        db,
        "srv_priv",
        "ch_priv",
      );
      expect(autoRevs.map((r) => r.userId).sort()).toEqual(["u_creator", "u_priv_member"]);

      // 2. When creator ALSO has an access row, explicit opts advance creator exactly once (no double bump)
      sqlite.exec(`
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cmp_creator', 'ch_priv', 'u_creator', 'access', 'added', '2026-09-01T00:00:00Z');
      `);
      const explicitRevs = await advanceReadStateRevisionsForChannelDefaultNotificationChange(
        db,
        "srv_priv",
        "ch_priv",
        { isPrivate: true, creatorId: "u_creator" },
      );
      expect(explicitRevs.map((r) => r.userId).sort()).toEqual(["u_creator", "u_priv_member"]);
      expect(explicitRevs).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });

  it("paginates >500-member server and channel default revision updates with zero dropped members", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const insertUser = sqlite.prepare(
        "INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const insertMember = sqlite.prepare(
        "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
      );
      const insertChannelMember = sqlite.prepare(
        "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) "
          + "VALUES (?, ?, ?, ?, ?, ?)",
      );

      const expectedEligible: string[] = [];
      sqlite.transaction(() => {
        insertUser.run("u_creator_z", "CreatorZ", "cz@big.test", "0001", 0, null);
        insertUser.run("u_bot_big", "BotBig", "bot@big.test", "0002", 1, null);
        insertUser.run("u_del_big", "DelBig", "del@big.test", "0003", 0, "2026-09-01T00:00:00Z");
        insertUser.run("u_srv_ovr_big", "SrvOvr", "so@big.test", "0004", 0, null);
        insertUser.run("u_ch_ovr_big", "ChOvr", "co@big.test", "0005", 0, null);

        sqlite.exec(`
          INSERT INTO community_server (id, name, discriminator, owner_id, default_notification_level, created_at)
          VALUES ('srv_big', 'BigStudio', '0009', 'u_creator_z', 'mentions', '2026-09-01T00:00:00Z');
          INSERT INTO community_category (id, server_id, name, position, private)
          VALUES ('cat_big_priv', 'srv_big', 'PrivateCat', 0, 1);
          INSERT INTO community_channel (
            id, server_id, category_id, name, type, creator_id, default_notification_level, created_at
          ) VALUES
            ('ch_big_pub', 'srv_big', NULL, 'general', 'text', 'u_creator_z', 'mentions', '2026-09-01T00:00:00Z'),
            (
              'ch_big_priv', 'srv_big', 'cat_big_priv', 'secret', 'text',
              'u_creator_z', 'mentions', '2026-09-01T00:00:00Z'
            );
        `);

        insertMember.run("sm_cz", "srv_big", "u_creator_z", "owner", "2026-09-01T00:00:00Z");
        insertMember.run("sm_bot", "srv_big", "u_bot_big", "member", "2026-09-01T00:00:00Z");
        insertMember.run("sm_del", "srv_big", "u_del_big", "member", "2026-09-01T00:00:00Z");
        insertMember.run("sm_so", "srv_big", "u_srv_ovr_big", "member", "2026-09-01T00:00:00Z");
        insertMember.run("sm_co", "srv_big", "u_ch_ovr_big", "member", "2026-09-01T00:00:00Z");
        expectedEligible.push("u_ch_ovr_big", "u_creator_z");

        for (let i = 1; i <= 518; i += 1) {
          const uid = `u_m_${String(i).padStart(4, "0")}`;
          const disc = String(1000 + i);
          insertUser.run(uid, `M${i}`, `${uid}@big.test`, disc, 0, null);
          insertMember.run(`sm_${i}`, "srv_big", uid, "member", "2026-09-01T00:00:00Z");
          expectedEligible.push(uid);
          if (i <= 500) {
            insertChannelMember.run(`cm_${i}`, "ch_big_priv", uid, "access", "added", "2026-09-01T00:00:00Z");
          }
        }

        sqlite.exec(`
          INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
            ('ns_big_srv', 'u_srv_ovr_big', 'srv_big', NULL, 'all'),
            ('ns_big_ch', 'u_ch_ovr_big', NULL, 'ch_big_pub', 'all');
        `);
      })();
      expectedEligible.sort();

      // 1. Server default change across >500 members (520 eligible = 2 batches, excludes bot/deleted/server-override)
      const srvFirst = await advanceReadStateRevisionsForServerDefaultNotificationChange(db, "srv_big");
      expect(srvFirst).toHaveLength(520);
      expect(srvFirst.map((r) => r.userId).sort()).toEqual(expectedEligible);
      expect(srvFirst.every((r) => r.revision === 1)).toBe(true);

      const srvSecond = await advanceReadStateRevisionsForServerDefaultNotificationChange(db, "srv_big");
      expect(srvSecond).toHaveLength(520);
      expect(srvSecond.every((r) => r.revision === 2)).toBe(true);

      // 2. Public channel default change across >500 members (519 eligible = excludes u_ch_ovr_big too)
      const pubRevs = await advanceReadStateRevisionsForChannelDefaultNotificationChange(
        db,
        "srv_big",
        "ch_big_pub",
      );
      expect(pubRevs).toHaveLength(519);
      expect(pubRevs.map((r) => r.userId).sort()).toEqual(
        expectedEligible.filter((id) => id !== "u_ch_ovr_big"),
      );
      expect(pubRevs.every((r) => r.revision === 3)).toBe(true);

      // 3. Private channel at exact 500-row batch boundary + creator fallback without access row = 501 total
      const privRevs = await advanceReadStateRevisionsForChannelDefaultNotificationChange(
        db,
        "srv_big",
        "ch_big_priv",
      );
      const expectedPriv = [
        ...Array.from({ length: 500 }, (_, idx) => `u_m_${String(idx + 1).padStart(4, "0")}`),
        "u_creator_z",
      ].sort();
      expect(privRevs).toHaveLength(501);
      expect(privRevs.map((r) => r.userId).sort()).toEqual(expectedPriv);
      expect(privRevs.every((r) => r.revision === 4)).toBe(true);
    } finally {
      sqlite.close();
    }
  });
});

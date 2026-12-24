import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import {
  resolveChannelContentRecipientUserIds,
  resolveChannelsContentRecipientUserIdsBatch,
  resolveChannelNotificationRecipientUserIds,
} from "../../src/db/queries/community/members-resolver";
import { filterChannelReadableUserIds, listReadableChannelsForUser, getReadableMessageChannelId } from "../../src/db/queries/community/channel";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedMessages,
  seedServerMembers,
  seedUsers,
} from "../helpers/community-fixtures";

describe("realtime channel audiences with canonical SQLite permissions", () => {
  let sqlite: Sqlite.Database;
  let db: Database;
  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    await seedUsers(db, ["author", "participant", "reader", "admin", "outsider", "departed"].map((id) => ({ id })));
    await seedServerMembers(db, [
      { id: "a", serverId: "server", userId: "author", role: "owner" },
      { id: "p", serverId: "server", userId: "participant", role: "member" },
      { id: "r", serverId: "server", userId: "reader", role: "member" },
      { id: "x", serverId: "server", userId: "admin", role: "admin" },
    ]);
    await seedCategories(db, [
      { id: "private", serverId: "server", private: 1 },
      { id: "public", serverId: "server", private: 0 },
    ]);
    await seedChannels(db, [
      { id: "text", serverId: "server", categoryId: "public", type: "text", creatorId: "author" },
      { id: "forum", serverId: "server", categoryId: "public", type: "forum", creatorId: "author" },
      { id: "private-text", serverId: "server", categoryId: "private", type: "text", creatorId: "author" },
      { id: "private-forum", serverId: "server", categoryId: "private", type: "forum", creatorId: "author" },
      { id: "thread", serverId: "server", type: "thread", parentChannelId: "text", creatorId: "author" },
      { id: "post", serverId: "server", type: "thread", parentChannelId: "forum", creatorId: "author" },
      { id: "private-thread", serverId: "server", type: "thread", parentChannelId: "private-text", creatorId: "author" },
      { id: "private-post", serverId: "server", type: "thread", parentChannelId: "private-forum", creatorId: "author" },
      { id: "dm", type: "dm", creatorId: "author" },
    ]);
    await seedChannelMembers(db, [
      { id: "ptp", channelId: "private-text", userId: "participant", relation: "access" },
      { id: "ptr", channelId: "private-text", userId: "reader", relation: "access" },
      { id: "ptd", channelId: "private-text", userId: "departed", relation: "access" },
      { id: "pfp", channelId: "private-forum", userId: "participant", relation: "access" },
      { id: "pfr", channelId: "private-forum", userId: "reader", relation: "access" },
      { id: "t", channelId: "thread", userId: "participant", relation: "notify" },
      { id: "p", channelId: "post", userId: "participant", relation: "notify" },
      { id: "pt", channelId: "private-thread", userId: "participant", relation: "notify" },
      { id: "pp", channelId: "private-post", userId: "participant", relation: "notify" },
      { id: "stale", channelId: "private-thread", userId: "outsider", relation: "notify" },
      { id: "da", channelId: "dm", userId: "author", relation: "access" },
      { id: "dr", channelId: "dm", userId: "reader", relation: "access" },
    ]);
    await seedMessages(db, [{ id: "message", channelId: "private-thread", authorId: "author", seq: 1 }]);
  });
  afterEach(() => sqlite.close());

  it.each(["thread", "post", "private-thread", "private-post"])("%s delivers content to readable nonparticipants", async (id) => {
    const content = await resolveChannelContentRecipientUserIds(db, id);
    expect(content).toContain("reader");
    expect(content).toContain("author");
    expect(content).not.toContain("outsider");
    expect(content).not.toContain("departed");
    expect(content.includes("admin")).toBe(!id.startsWith("private"));
    expect(await resolveChannelNotificationRecipientUserIds(db, id)).not.toContain("reader");
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_channel_member WHERE channel_id=? AND user_id='reader'").get(id)).toEqual({ n: 0 });
  });

  it("keeps DM pair and missing/unknown scopes closed", async () => {
    expect(await resolveChannelContentRecipientUserIds(db, "dm")).toEqual(["author", "reader"]);
    expect(await resolveChannelContentRecipientUserIds(db, "missing")).toEqual([]);
    sqlite.prepare("UPDATE community_channel SET type='future' WHERE id='text'").run();
    expect(await resolveChannelContentRecipientUserIds(db, "text")).toEqual([]);
  });

  it("rechecks parent access and server membership for delayed target checks", async () => {
    expect(await getReadableMessageChannelId(db, "reader", "message")).toBe("private-thread");
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id='private-text' AND user_id='reader'").run();
    expect(await listReadableChannelsForUser(db, "reader", ["private-thread", "private-text"])).toEqual([]);
    expect(await getReadableMessageChannelId(db, "reader", "message")).toBeNull();
    sqlite.prepare("DELETE FROM community_server_member WHERE user_id='author'").run();
    expect(await filterChannelReadableUserIds(db, "private-thread", ["author", "reader", "participant", "participant"])).toEqual(["participant"]);
  });

  it("leaving participation preserves content and batched visibility matches membership", async () => {
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id='private-post' AND relation='notify'").run();
    expect(await resolveChannelNotificationRecipientUserIds(db, "private-post")).toEqual([]);
    expect(await resolveChannelContentRecipientUserIds(db, "private-post")).toContain("participant");
    expect((await listReadableChannelsForUser(db, "reader", ["private-thread", "post", "missing", "post"]))
      .map((row) => row.id).sort()).toEqual(["post", "private-thread"]);
    expect(await filterChannelReadableUserIds(db, "thread", [])).toEqual([]);
  });

  it("chunks a large readable audience without dropping or duplicating users", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `reader-${i}`);
    await seedUsers(db, ids.map((id) => ({ id })));
    await seedServerMembers(db, ids.map((id) => ({ id, serverId: "server", userId: id, role: "member" })));
    expect(await filterChannelReadableUserIds(db, "thread", [...ids, ...ids])).toEqual(ids);
  });

  it("enforces 1:1 DM blocks in both directions for listReadableChannelsForUser and getReadableMessageChannelId while keeping group_dm readable", async () => {
    await seedChannels(db, [
      { id: "dm-viewer-blocked", type: "dm", creatorId: "author" },
      { id: "dm-peer-blocked", type: "dm", creatorId: "author" },
      { id: "group-dm", type: "group_dm", creatorId: "author" },
    ]);
    await seedChannelMembers(db, [
      { id: "dvb-a", channelId: "dm-viewer-blocked", userId: "author", relation: "access" },
      { id: "dvb-p", channelId: "dm-viewer-blocked", userId: "participant", relation: "access" },
      { id: "dpb-a", channelId: "dm-peer-blocked", userId: "author", relation: "access" },
      { id: "dpb-r", channelId: "dm-peer-blocked", userId: "outsider", relation: "access" },
      { id: "gd-a", channelId: "group-dm", userId: "author", relation: "access" },
      { id: "gd-p", channelId: "group-dm", userId: "participant", relation: "access" },
    ]);
    sqlite.exec(`
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('blk-1', 'author', 'participant', 'blocked', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('blk-2', 'outsider', 'author', 'blocked', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    await seedMessages(db, [
      { id: "msg-dm-open", channelId: "dm", authorId: "author", seq: 2 },
      { id: "msg-dm-viewer-blocked", channelId: "dm-viewer-blocked", authorId: "author", seq: 1 },
      { id: "msg-dm-peer-blocked", channelId: "dm-peer-blocked", authorId: "author", seq: 1 },
      { id: "msg-group-dm", channelId: "group-dm", authorId: "author", seq: 1 },
    ]);

    const readable = await listReadableChannelsForUser(db, "author", [
      "dm",
      "dm-viewer-blocked",
      "dm-peer-blocked",
      "group-dm",
    ]);
    expect(readable.map((row) => row.id).sort()).toEqual(["dm", "group-dm"]);

    expect(await getReadableMessageChannelId(db, "author", "msg-dm-open")).toBe("dm");
    expect(await getReadableMessageChannelId(db, "author", "msg-dm-viewer-blocked")).toBeNull();
    expect(await getReadableMessageChannelId(db, "author", "msg-dm-peer-blocked")).toBeNull();
    expect(await getReadableMessageChannelId(db, "author", "msg-group-dm")).toBe("group-dm");
  });

  it("cuts redundant community_channel reads with preloaded and single-query scope resolution while preserving parity", async () => {
    await seedChannels(db, [{ id: "uncat-text", serverId: "server", type: "text", creatorId: "author" }]);
    const executedSql: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    sqlite.prepare = ((sqlText: string) => {
      executedSql.push(sqlText);
      return origPrepare(sqlText);
    }) as typeof sqlite.prepare;

    const scopes = [
      { id: "dm", type: "dm", serverId: null, categoryId: null, parentChannelId: null, creatorId: "author", maxPreloadedChannelReads: 0, maxUnpreloadedChannelReads: 1 },
      { id: "uncat-text", type: "text", serverId: "server", categoryId: null, parentChannelId: null, creatorId: "author", maxPreloadedChannelReads: 0, maxUnpreloadedChannelReads: 1 },
      { id: "text", type: "text", serverId: "server", categoryId: "public", parentChannelId: null, creatorId: "author", maxPreloadedChannelReads: 0, maxUnpreloadedChannelReads: 1 },
      { id: "private-text", type: "text", serverId: "server", categoryId: "private", parentChannelId: null, creatorId: "author", maxPreloadedChannelReads: 1, maxUnpreloadedChannelReads: 2 },
      { id: "thread", type: "thread", serverId: "server", categoryId: null, parentChannelId: "text", creatorId: "author", maxPreloadedChannelReads: 1, maxUnpreloadedChannelReads: 1 },
      { id: "private-thread", type: "thread", serverId: "server", categoryId: null, parentChannelId: "private-text", creatorId: "author", maxPreloadedChannelReads: 2, maxUnpreloadedChannelReads: 2 },
      { id: "private-post", type: "thread", serverId: "server", categoryId: null, parentChannelId: "private-forum", creatorId: "author", maxPreloadedChannelReads: 2, maxUnpreloadedChannelReads: 2 },
    ] as const;

    const countChannelReads = () =>
      executedSql.filter((statement) => statement.includes("community_channel") && !statement.includes("community_channel_member")).length;

    for (const scope of scopes) {
      executedSql.length = 0;
      const unpreloaded = await resolveChannelContentRecipientUserIds(db, scope.id);
      const unpreloadedReads = countChannelReads();
      expect(unpreloadedReads, `${scope.id} unpreloaded`).toBeLessThanOrEqual(scope.maxUnpreloadedChannelReads);

      executedSql.length = 0;
      const preloaded = await resolveChannelContentRecipientUserIds(db, scope.id, undefined, {
        id: scope.id,
        type: scope.type,
        serverId: scope.serverId,
        categoryId: scope.categoryId,
        parentChannelId: scope.parentChannelId,
        creatorId: scope.creatorId,
      });
      const preloadedReads = countChannelReads();
      expect(preloadedReads, `${scope.id} preloaded`).toBeLessThanOrEqual(scope.maxPreloadedChannelReads);
      expect(preloaded, `${scope.id} parity`).toEqual(unpreloaded);
    }

    executedSql.length = 0;
    const threadNotify = await resolveChannelNotificationRecipientUserIds(db, "private-thread", undefined, {
      id: "private-thread",
      type: "thread",
      serverId: "server",
      categoryId: null,
      parentChannelId: "private-text",
      creatorId: "author",
    });
    expect(threadNotify.toSorted()).toEqual(["outsider", "participant"]);
    expect(countChannelReads()).toBe(0);
  });

  it("matches exact union parity in resolveChannelsContentRecipientUserIdsBatch across public, private, botDefault=none, perm_none, DM, blocked DM, group_dm, and work_thread", async () => {
    const now = "2026-12-24T00:00:00.000Z";
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, "createdAt", "updatedAt", "isBot", "ownerUserId") VALUES
        ('admin_h', 'Admin', 'adm@t', '1001', '${now}', '${now}', 0, NULL),
        ('muted_h', 'Muted', 'mut@t', '1002', '${now}', '${now}', 0, NULL),
        ('vis_bot', 'VisBot', 'vb@t', '1003', '${now}', '${now}', 1, 'author'),
        ('poster_bot', 'PostBot', 'pb@t', '1004', '${now}', '${now}', 1, 'author'),
        ('blk_peer', 'BlkPeer', 'bp@t', '1005', '${now}', '${now}', 0, NULL);
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_adm', 'server', 'admin_h', 'admin', 0, '${now}'),
        ('sm_mut', 'server', 'muted_h', 'member', 0, '${now}'),
        ('sm_vb', 'server', 'vis_bot', 'member', 0, '${now}'),
        ('sm_pb', 'server', 'poster_bot', 'member', 0, '${now}');
      UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'server' AND user_id = 'author';
      INSERT INTO community_channel (id, server_id, name, type, bot_default_permission, creator_id, created_at) VALUES
        ('bot_none_ch', 'server', 'bots-off', 'text', 'none', 'author', '${now}'),
        ('dm_blocked', NULL, NULL, 'dm', 'write', NULL, '${now}'),
        ('gdm_batch', NULL, 'Team', 'group_dm', 'write', 'author', '${now}'),
        ('wt_batch', NULL, 'Work', 'work_thread', 'write', 'author', '${now}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('pn_adm', 'bot_none_ch', 'admin_h', 'perm_none', '${now}'),
        ('pn_mut', 'bot_none_ch', 'muted_h', 'perm_none', '${now}'),
        ('pr_pb', 'bot_none_ch', 'poster_bot', 'perm_read', '${now}'),
        ('dmb_1', 'dm_blocked', 'author', 'access', '${now}'),
        ('dmb_2', 'dm_blocked', 'blk_peer', 'access', '${now}'),
        ('gdmb_1', 'gdm_batch', 'author', 'access', '${now}'),
        ('gdmb_2', 'gdm_batch', 'outsider', 'access', '${now}');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('blk_dm_f', 'author', 'blk_peer', 'blocked', '${now}', '${now}');
    `);

    const cases: string[][] = [
      ["bot_none_ch", "dm_blocked"],
      ["dm", "gdm_batch", "wt_batch", "missing"],
      ["bot_none_ch", "private-text", "private-post", "dm", "dm_blocked", "gdm_batch", "wt_batch", "missing"],
      ["text", "bot_none_ch", "private-text", "dm"],
    ];

    for (const channelIds of cases) {
      const expected = new Set<string>();
      for (const id of channelIds) {
        for (const uid of await resolveChannelContentRecipientUserIds(db, id)) expected.add(uid);
      }
      const actual = await resolveChannelsContentRecipientUserIdsBatch(db, channelIds);
      expect(actual.toSorted(), channelIds.join(",")).toEqual([...expected].toSorted());
    }

    // Specific security invariants: muted_h excluded on bot_none_ch, admin_h bypasses perm_none,
    // vis_bot excluded on bot_none_ch while poster_bot (perm_read) included, blk_peer excluded on blocked DM
    const botNoneOnly = await resolveChannelsContentRecipientUserIdsBatch(db, ["bot_none_ch", "dm_blocked"]);
    expect(botNoneOnly).toContain("admin_h");
    expect(botNoneOnly).toContain("poster_bot");
    expect(botNoneOnly).not.toContain("muted_h");
    expect(botNoneOnly).not.toContain("vis_bot");
    expect(botNoneOnly).not.toContain("blk_peer");

    // Additional parity edge cases: length 0, length 1, hidden bot in botDefault=none,
    // group_dm side-thread, and forPresenceRoster=true (unattended private bot).
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, "createdAt", "updatedAt", "isBot", "ownerUserId") VALUES
        ('hide_owner', 'HideOwner', 'ho@t', '1006', '${now}', '${now}', 0, NULL),
        ('hidden_bot', 'HiddenBot', 'hb@t', '1007', '${now}', '${now}', 1, 'hide_owner'),
        ('unattended_bot', 'UnattBot', 'ub@t', '1008', '${now}', '${now}', 1, 'outsider');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_ho', 'server', 'hide_owner', 'member', 1, '${now}'),
        ('sm_hb', 'server', 'hidden_bot', 'member', 0, '${now}'),
        ('sm_ub', 'server', 'unattended_bot', 'member', 0, '${now}');
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, creator_id, created_at) VALUES
        ('gdm_thread', NULL, 'Side', 'thread', 'gdm_batch', 'author', '${now}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('priv_ub', 'private-text', 'unattended_bot', 'access', '${now}');
    `);

    expect(await resolveChannelsContentRecipientUserIdsBatch(db, [])).toEqual([]);
    const singleParity = await resolveChannelsContentRecipientUserIdsBatch(db, ["bot_none_ch"]);
    expect(singleParity.toSorted()).toEqual(
      (await resolveChannelContentRecipientUserIds(db, "bot_none_ch")).toSorted(),
    );
    // Anti-oracle invariant: hidden bot (hide_my_bots=1) remains included even in botDefault=none
    const hiddenBotBatch = await resolveChannelsContentRecipientUserIdsBatch(db, ["bot_none_ch", "gdm_thread"]);
    expect(hiddenBotBatch).toContain("hidden_bot");
    expect(hiddenBotBatch).toContain("outsider"); // inherited from gdm_batch parent via gdm_thread

    // Exact parity for forPresenceRoster: true vs false on private-text + bot_none_ch
    for (const forPresenceRoster of [false, true]) {
      const ids = ["private-text", "gdm_thread", "bot_none_ch"];
      const expected = new Set<string>();
      for (const id of ids) {
        for (const uid of await resolveChannelContentRecipientUserIds(db, id, undefined, undefined, { forPresenceRoster })) {
          expected.add(uid);
        }
      }
      const actual = await resolveChannelsContentRecipientUserIdsBatch(db, ids, { forPresenceRoster });
      expect(actual.toSorted(), `forPresenceRoster=${String(forPresenceRoster)}`).toEqual([...expected].toSorted());
    }
    const rosterBatch = await resolveChannelsContentRecipientUserIdsBatch(
      db,
      ["private-text", "dm_blocked"],
      { forPresenceRoster: true },
    );
    const defaultBatch = await resolveChannelsContentRecipientUserIdsBatch(
      db,
      ["private-text", "dm_blocked"],
      { forPresenceRoster: false },
    );
    expect(rosterBatch).toContain("unattended_bot");
    expect(defaultBatch).not.toContain("unattended_bot");
  });
});

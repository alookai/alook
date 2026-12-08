import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { resolveChannelContentRecipientUserIds, resolveChannelNotificationRecipientUserIds } from "../../src/db/queries/community/members-resolver";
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
});

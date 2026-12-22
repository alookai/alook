import type Sqlite from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "../../src/db"
import { listEligibleUnreadChannels, listUnreadForumOpeners, listThreadOpenersByChildIds } from "../../src/db/queries/community/inbox"
import { createMigratedDb } from "../helpers/migrated-db"
import {
  seedCategories,
  seedChannels,
  seedMessages,
  seedReadStates,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures"

describe("listEligibleUnreadChannels", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb())
    await seedUsers(db, [
      { id: "viewer", name: "Viewer", discriminator: "0001" },
      { id: "author", name: "Author", discriminator: "0002" },
    ])
    await seedServers(db, [
      { id: "server-a", name: "A", discriminator: "0001", ownerId: "author", createdAt: "2025-01-01T00:00:00Z" },
      { id: "server-b", name: "B", discriminator: "0002", ownerId: "author", createdAt: "2025-01-01T00:00:00Z" },
    ])
    await seedServerMembers(db, [
      { id: "member-a", serverId: "server-a", userId: "viewer" },
      { id: "member-b", serverId: "server-b", userId: "viewer" },
    ])
    await seedCategories(db, [{ id: "private-a", serverId: "server-a", name: "private", private: 1 }])
    await seedChannels(db, [
      { id: "channel-a", serverId: "server-a", name: "a" },
      { id: "hidden-a", serverId: "server-a", categoryId: "private-a", name: "hidden" },
      { id: "channel-b", serverId: "server-b", name: "b" },
      { id: "dm", type: "dm" },
    ])
    await seedMessages(db, [
      { id: "a-1", authorId: "author", content: "a1", createdAt: "2026-01-02T00:00:00Z", channelId: "channel-a", seq: 1 },
      { id: "a-2", authorId: "author", content: "a2", createdAt: "2026-01-03T00:00:00Z", channelId: "channel-a", seq: 2 },
      { id: "hidden-1", authorId: "author", content: "hidden", createdAt: "2026-01-03T00:00:00Z", channelId: "hidden-a", seq: 1 },
      { id: "b-1", authorId: "author", content: "b1", createdAt: "2026-01-02T00:00:00Z", channelId: "channel-b", seq: 1 },
      { id: "dm-1", authorId: "author", content: "dm", createdAt: "2026-01-03T00:00:00Z", channelId: "dm", seq: 1 },
    ])
    await seedReadStates(db, [
      { id: "read-a", userId: "viewer", channelId: "channel-a", lastReadAt: "2026-01-02T00:00:00Z", lastReadMessageId: "a-1", lastReadSeq: 1 },
      { id: "read-b", userId: "viewer", channelId: "channel-b", lastReadAt: "2026-01-02T00:00:00Z", lastReadMessageId: "b-1", lastReadSeq: 1 },
    ])
  })

  afterEach(() => sqlite.close())

  async function eligibleServerIds() {
    const rows = await listEligibleUnreadChannels(db, "viewer", ["channel-a", "channel-a-2", "channel-b"])
    expect(rows.every(row => row.channelId !== "hidden-a" && row.channelId !== "dm")).toBe(true)
    return [...new Set(rows.map(row => row.serverId))].sort()
  }

  it("returns distinct server ids from the authorized channel scope, cursor, and policy gates", async () => {
    await expect(eligibleServerIds()).resolves.toEqual(["server-a"])

    sqlite.exec(`
      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq)
      VALUES ('b-2', 'author', 'b2', '2026-01-04T00:00:00Z', 'channel-b', 2);
    `)
    await expect(eligibleServerIds()).resolves.toEqual([
      "server-a",
      "server-b",
    ])
  })

  it("clears only from authoritative cursor/policy state", async () => {
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, category_id, name, type, archived, created_at)
      VALUES ('channel-a-2', 'server-a', NULL, 'a-2', 'text', 0, '2026-01-01T00:00:00Z');
      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq)
      VALUES ('a-second-1', 'author', 'second', '2026-01-04T00:00:00Z', 'channel-a-2', 1);
      UPDATE account_channel_cursor SET read_seq = 2 WHERE account_id = 'viewer' AND channel_id = 'channel-a';
    `)
    await expect(eligibleServerIds()).resolves.toEqual(["server-a"])

    sqlite.exec(`
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES ('viewer', 'channel-a-2', 0, 0, 1, 'a-second-1', '2026-01-04T00:00:00Z', 0, 0);
    `)
    await expect(eligibleServerIds()).resolves.toEqual([])

    sqlite.exec(`
      UPDATE account_channel_cursor SET read_seq = 1 WHERE account_id = 'viewer' AND channel_id = 'channel-a';
      INSERT INTO community_notification_setting (id, user_id, server_id, level)
      VALUES ('mute-a', 'viewer', 'server-a', 'nothing');
    `)
    await expect(eligibleServerIds()).resolves.toEqual([])
  })
  it("uses persisted messages, strict join time without a cursor, and sequence with a cursor", async () => {
    sqlite.exec("DELETE FROM account_channel_cursor WHERE account_id = 'viewer' AND channel_id = 'channel-a'; UPDATE community_message SET created_at = '2025-12-31T00:00:00Z' WHERE channel_id = 'channel-a'");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a"])).toEqual([]);
    sqlite.exec("UPDATE community_message SET created_at = '2026-01-01T00:00:00Z' WHERE channel_id = 'channel-a'");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a"])).toEqual([]);
    sqlite.exec("UPDATE community_message SET created_at = '2026-01-02T00:00:00Z' WHERE id = 'a-2'");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a"])).toEqual([expect.objectContaining({ channelId: "channel-a", type: "text", lastUnreadSeq: 2, mentionCount: 0, lastAttentionSeq: null, lastMessageAt: "2026-01-02T00:00:00Z" })]);
    sqlite.exec("INSERT OR REPLACE INTO account_channel_cursor(account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('viewer','channel-a',0,0,1,'a-1','2026-01-04T00:00:00Z',0,0); UPDATE community_message SET created_at = '2025-01-01T00:00:00Z' WHERE id = 'a-2'; INSERT INTO community_mention(id,message_id,user_id,kind,read) VALUES ('mention','a-2','viewer','mention',0)");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a"])).toEqual([expect.objectContaining({ lastUnreadSeq: 2, lastAttentionSeq: 2, mentionCount: 1, lastMessageAt: "2025-01-01T00:00:00Z" })]);
    sqlite.exec("UPDATE account_channel_cursor SET read_seq = 2 WHERE account_id = 'viewer' AND channel_id = 'channel-a'");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a"])).toEqual([]);
  });

  it("excludes archived or empty channels and requires a thread notify relation", async () => {
    sqlite.exec("UPDATE community_channel SET archived = 1 WHERE id = 'channel-a'; INSERT INTO community_channel(id,server_id,type,archived,created_at) VALUES ('empty','server-a','text',0,'now'), ('thread','server-a','thread',0,'now'); UPDATE community_channel SET parent_channel_id = 'channel-a', parent_message_id = 'a-1' WHERE id = 'thread'; INSERT INTO community_message(id,author_id,content,created_at,channel_id,seq) VALUES ('thread-message','author','body','2026-01-02T00:00:00Z','thread',1); INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('access','thread','viewer','access','now')");
    expect(await listEligibleUnreadChannels(db, "viewer", ["channel-a", "empty", "thread"])).toEqual([]);
    sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('notify','thread','viewer','notify','now')");
    expect(await listEligibleUnreadChannels(db, "viewer", ["thread"])).toEqual([expect.objectContaining({ channelId: "thread", type: "thread", lastUnreadSeq: 1 })]);
    const select = vi.spyOn(db, "select");
    expect(await listEligibleUnreadChannels(db, "viewer", [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it("counts existing eligible messages separately across a parent and two children", async () => {
    sqlite.exec(`
      INSERT INTO community_channel(id,server_id,type,name,parent_channel_id,parent_message_id,archived,created_at) VALUES
        ('child-a','server-a','thread','Child A','channel-a','a-1',0,'2026-01-02T00:00:00Z'),
        ('child-b','server-a','thread','Child B','channel-a','a-2',0,'2026-01-02T00:00:00Z');
      INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES
        ('notify-a','child-a','viewer','notify','2026-01-02T00:00:00Z'),
        ('notify-b','child-b','viewer','notify','2026-01-02T00:00:00Z');
      INSERT INTO community_message(id,author_id,content,created_at,channel_id,seq) VALUES
        ('a-deleted','author','gone','2026-01-04T00:00:00Z','channel-a',3),
        ('a-latest','author','parent','2026-01-04T00:00:01Z','channel-a',9),
        ('ca-read','author','read','2026-01-04T00:00:02Z','child-a',1),
        ('ca-first','author','first','2026-01-04T00:00:03Z','child-a',4),
        ('ca-second','author','second','2026-01-04T00:00:04Z','child-a',8),
        ('cb-first','author','child B','2026-01-04T00:00:05Z','child-b',2);
      DELETE FROM community_message WHERE id = 'a-deleted';
      INSERT OR REPLACE INTO account_channel_cursor(account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev)
        VALUES ('viewer','child-a',1,0,1,'ca-read','2026-01-04T00:00:02Z',1,0);
    `)
    const channelIds = ["channel-a", "child-a", "child-b"]
    const counts = async () => Object.fromEntries(
      (await listEligibleUnreadChannels(db, "viewer", channelIds))
        .map(row => [row.channelId, [row.unreadCount, row.lastUnreadSeq]]),
    )
    await expect(counts()).resolves.toEqual({
      "channel-a": [2, 9],
      "child-a": [2, 8],
      "child-b": [1, 2],
    })
    sqlite.exec("UPDATE account_channel_cursor SET read_seq = 9 WHERE account_id = 'viewer' AND channel_id = 'channel-a'")
    await expect(counts()).resolves.toEqual({ "child-a": [2, 8], "child-b": [1, 2] })
    sqlite.exec(`
      INSERT INTO community_notification_setting(id,user_id,channel_id,level)
        VALUES ('mute-child','viewer','child-a','nothing')
    `)
    await expect(counts()).resolves.toEqual({ "child-b": [1, 2] })
  })

  it("joins only authorized forum openers and enriches exact child roots from persisted rows", async () => {
    sqlite.exec(`
      UPDATE community_channel SET type = 'forum' WHERE id IN ('channel-a', 'channel-b');
      UPDATE account_channel_cursor SET read_seq = 0 WHERE account_id = 'viewer' AND channel_id = 'channel-b';
      UPDATE community_message SET content = '  Full canonical title  ' WHERE id = 'a-1';
      UPDATE community_message SET content = '   ' WHERE id = 'a-2';
      INSERT INTO community_channel(id,server_id,type,name,parent_channel_id,parent_message_id,archived,created_at) VALUES
        ('post-one','server-a','thread','Truncated','channel-a','a-1',0,'now'),
        ('post-two','server-a','thread','Fallback title','channel-a','a-2',0,'now'),
        ('foreign-post','server-b','thread','Foreign','channel-b','b-1',0,'now');
    `);
    expect(await listUnreadForumOpeners(db, "viewer", ["channel-a"])).toEqual([{ forumChannelId: "channel-a", openerMessageId: "a-2", childChannelId: "post-two", title: "Fallback title", createdAt: "2026-01-03T00:00:00Z", openerSeq: 2 }]);
    const rows = await listThreadOpenersByChildIds(db, "viewer", ["post-one", "post-two"]);
    expect(rows).toEqual([
      expect.objectContaining({ childChannelId: "post-two", openerMessageId: "a-2", title: "Fallback title", openerUnread: true, parentChannelId: "channel-a", parentType: "forum" }),
      expect.objectContaining({ childChannelId: "post-one", openerMessageId: "a-1", title: "  Full canonical title  ", openerUnread: false, openerSeq: 1 }),
    ]);
    sqlite.exec("UPDATE community_channel SET archived = 1 WHERE id = 'post-two'");
    expect(await listUnreadForumOpeners(db, "viewer", ["channel-a"])).toEqual([]);
    expect(await listThreadOpenersByChildIds(db, "viewer", ["post-two"])).toEqual([]);
    sqlite.exec("UPDATE community_channel SET archived = 1 WHERE id = 'channel-a'");
    expect(await listUnreadForumOpeners(db, "viewer", ["channel-a"])).toEqual([]);
    const select = vi.spyOn(db, "select");
    expect(await listUnreadForumOpeners(db, "viewer", [])).toEqual([]);
    expect(await listThreadOpenersByChildIds(db, "viewer", [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

})

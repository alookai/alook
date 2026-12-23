import { describe, it, expect, vi } from "vitest";
import { createDb } from "../../src/db";
import * as inboxQueries from "../../src/db/queries/community/inbox";
import * as agentInbox from "../../src/db/queries/community/agent-inbox";
import { getAccountAttentionProjection } from "../../src/db/queries/community/attention";
import { loadUserNotificationSettingLookup } from "../../src/db/queries/community/notification-eligibility";
import { createMigratedDb, syncSeededKernelState } from "../helpers/migrated-db";

describe("listUnreadForumOpeners — scoped forum projection", () => {
  function createForumOpenerMock(responseSets: any[][]) {
    let call = 0;
    const select = vi.fn((fields: any) => {
      if (fields?.value) return createDb({} as any).select(fields);
      const idx = call++;
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.crossJoin = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.orderBy = vi.fn(() => chain);
      chain.limit = vi.fn(() => chain);
      chain.then = (resolve: any, reject: any) =>
        Promise.resolve(responseSets[idx] ?? []).then(resolve, reject);
      return chain;
    });
    return { select } as any;
  }

  const raw = (overrides: Partial<{
    forumChannelId: string;
    openerMessageId: string;
    openerContent: string;
    openerSeq: number;
    childChannelId: string;
    childName: string | null;
    createdAt: string;
  }> = {}) => ({
    forumChannelId: "forum_1",
    openerMessageId: "opener_1",
    openerContent: "The authoritative full opener title",
    openerSeq: 1,
    childChannelId: "post_1",
    childName: "derived truncated title",
    createdAt: "2026-07-07T10:00:00.000Z",
    ...overrides,
  });

  it("returns no rows and issues no query for an empty authorized parent scope", async () => {
    const db = createForumOpenerMock([]);
    await expect(inboxQueries.listUnreadForumOpeners(db, "u1", [])).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("projects opener identity, child identity, full opener content, createdAt, and seq", async () => {
    const db = createForumOpenerMock([
      [{ id: "forum_1", serverId: "srv_1", parentChannelId: null, type: "forum", archived: 0 }],
      [],
      [],
      [],
      [raw()],
    ]);
    const result = await inboxQueries.listUnreadForumOpeners(db, "u1", ["forum_1"]);
    expect(result).toEqual([{
      forumChannelId: "forum_1",
      openerMessageId: "opener_1",
      childChannelId: "post_1",
      title: "The authoritative full opener title",
      createdAt: "2026-07-07T10:00:00.000Z",
      openerSeq: 1,
    }]);
  });

  it("falls back to the derived child name only when opener content is blank", async () => {
    const db = createForumOpenerMock([
      [{ id: "forum_1", serverId: "srv_1", parentChannelId: null, type: "forum", archived: 0 }],
      [],
      [],
      [],
      [
        raw({ openerMessageId: "blank", openerContent: "  ", childName: "Fallback title" }),
        raw({ openerMessageId: "full", openerContent: "  preserve me  ", childName: "Wrong" }),
      ],
    ]);
    const result = await inboxQueries.listUnreadForumOpeners(db, "u1", ["forum_1"]);
    expect(Object.fromEntries(result.map((row) => [row.openerMessageId, row.title]))).toEqual({
      blank: "Fallback title",
      full: "  preserve me  ",
    });
  });

  it("uses one authorized set predicate and globally sorts createdAt, seq, then id", async () => {
    const firstChunk = [
      raw({ openerMessageId: "opener_a", openerSeq: 4, createdAt: "2026-07-07T10:00:00.000Z" }),
      raw({ openerMessageId: "opener_z", openerSeq: 8, createdAt: "2026-07-07T09:00:00.000Z" }),
    ];
    const secondChunk = [
      raw({ openerMessageId: "opener_b", openerSeq: 5, createdAt: "2026-07-07T10:00:00.000Z" }),
      raw({ openerMessageId: "opener_c", openerSeq: 5, createdAt: "2026-07-07T10:00:00.000Z" }),
    ];
    const ids = Array.from({ length: 91 }, (_, i) => `forum_${i}`);
    const db = createForumOpenerMock([
      ids.map((id) => ({ id, serverId: "srv_1", parentChannelId: null, type: "forum", archived: 0 })),
      [],
      [],
      [],
      [...firstChunk, ...secondChunk],
    ]);
    const result = await inboxQueries.listUnreadForumOpeners(db, "u1", ids);

    // 1 metadata query + 1 settings query + 1 forum-opener query (+ 2 jsonTextSet subqueries)
    expect(result.map((row) => row.openerMessageId)).toEqual([
      "opener_c",
      "opener_b",
      "opener_a",
      "opener_z",
    ]);
  });
});

describe("listThreadOpenersByChildIds — child projection mapping", () => {
  function createChildOpenerMock(responseSets: any[][]) {
    let call = 0;
    const chain: any = {};
    chain.select = vi.fn((fields: any) => fields?.value ? createDb({} as any).select(fields) : chain);
    chain.from = vi.fn(() => chain);
    chain.crossJoin = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve(responseSets[call++] ?? []));
    return chain;
  }

  const raw = (overrides: Record<string, unknown> = {}) => ({
    parentChannelId: "parent_1",
    parentServerId: "srv_1",
    parentParentChannelId: null,
    parentType: "text",
    openerMessageId: "opener_1",
    openerContent: "Canonical title",
    openerSeq: 7,
    childChannelId: "post_1",
    childName: "derived",
    createdAt: "2026-07-07T10:00:00.000Z",
    rawUnread: 1,
    hasAttention: 0,
    ...overrides,
  });

  it("does not query for an empty authorized child scope", async () => {
    const db = createChildOpenerMock([]);
    await expect(inboxQueries.listThreadOpenersByChildIds(db, "u1", [])).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns full canonical content and falls back only for blank content", async () => {
    const db = createChildOpenerMock([
      [
        raw(),
        raw({ openerMessageId: "blank", childChannelId: "post_2", openerContent: "  ", childName: "Fallback", rawUnread: 0 }),
      ],
      [],
    ]);
    const rows = await inboxQueries.listThreadOpenersByChildIds(db, "u1", ["post_1", "post_2"]);
    expect(rows.map((row) => [row.childChannelId, row.title])).toEqual([
      ["post_1", "Canonical title"],
      ["post_2", "Fallback"],
    ]);
    expect(rows[0]).toMatchObject({
      parentChannelId: "parent_1",
      parentType: "text",
      openerSeq: 7,
      openerUnread: true,
    });
    expect(rows[1]?.openerUnread).toBe(false);
  });

  it("uses one child set predicate and globally sorts results", async () => {
    const db = createChildOpenerMock([
      [
        raw({ openerMessageId: "older", childChannelId: "post_old", createdAt: "2026-07-07T09:00:00.000Z" }),
        raw({ openerMessageId: "newer", childChannelId: "post_new", createdAt: "2026-07-07T11:00:00.000Z" }),
      ],
      [],
    ]);
    const ids = Array.from({ length: 91 }, (_, index) => `post_${index}`);
    const rows = await inboxQueries.listThreadOpenersByChildIds(db, "u1", ids, {
      settings: { byChannelId: new Map(), byServerId: new Map() },
    });
    expect(db.where).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => row.openerMessageId)).toEqual(["newer", "older"]);
  });
});

describe("migrated SQLite hot indexes and preloaded notification settings", () => {
  it("uses non-partial idx_message_channel_seq for exact seq and COALESCE unread range lookups", () => {
    const { sqlite } = createMigratedDb();
    try {
      const exactPlan = sqlite
        .prepare("EXPLAIN QUERY PLAN SELECT id FROM community_message WHERE channel_id = ? AND seq = ?")
        .all("ch_1", 42)
        .map((row: any) => String(row.detail))
        .join(" | ");
      expect(exactPlan).toContain("idx_message_channel_seq");

      const rangePlan = sqlite
        .prepare("EXPLAIN QUERY PLAN SELECT id FROM community_message WHERE channel_id = ? AND seq > COALESCE(?, 0)")
        .all("ch_1", null)
        .map((row: any) => String(row.detail))
        .join(" | ");
      expect(rangePlan).toContain("idx_message_channel_seq");
    } finally {
      sqlite.close();
    }
  });

  it("applies preloaded notification policies across channels, DMs, forum openers, and thread openers on migrated SQLite", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator) VALUES
          ('viewer', 'Viewer', 'viewer@inbox.test', '0001'),
          ('alice', 'Alice', 'alice@inbox.test', '0002'),
          ('bob', 'Bob', 'bob@inbox.test', '0003');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_1', 'Studio', '0001', 'alice', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_1', 'srv_1', 'viewer', 'member', '2026-09-01T00:00:00Z'),
          ('sm_2', 'srv_1', 'alice', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at) VALUES
          ('ch_all', 'srv_1', 'general', 'text', NULL, NULL, 0, '2026-09-01T00:00:00Z'),
          ('ch_mentions', 'srv_1', 'alerts', 'text', NULL, NULL, 0, '2026-09-01T00:00:00Z'),
          ('ch_muted', 'srv_1', 'muted', 'text', NULL, NULL, 0, '2026-09-01T00:00:00Z'),
          ('forum_1', 'srv_1', 'ideas', 'forum', NULL, NULL, 0, '2026-09-01T00:00:00Z'),
          ('dm_all', NULL, NULL, 'dm', NULL, NULL, 0, '2026-09-01T00:00:00Z'),
          ('dm_muted', NULL, NULL, 'dm', NULL, NULL, 0, '2026-09-01T00:00:00Z');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_all', 'alice', 'ch_all', 1, 'hello', '2026-09-02T00:00:00Z'),
          ('m_mentions_plain', 'alice', 'ch_mentions', 1, 'plain', '2026-09-02T00:00:00Z'),
          ('m_mentions_hit', 'alice', 'ch_mentions', 2, 'ping', '2026-09-02T00:01:00Z'),
          ('m_muted', 'alice', 'ch_muted', 1, 'ignored', '2026-09-02T00:00:00Z'),
          ('m_opener_1', 'alice', 'forum_1', 1, 'First post', '2026-09-02T00:01:00Z'),
          ('m_opener_2', 'alice', 'forum_1', 2, 'Second post', '2026-09-02T00:02:00Z'),
          ('m_opener_3', 'alice', 'forum_1', 3, 'Third post', '2026-09-02T00:03:00Z'),
          ('m_dm_all', 'alice', 'dm_all', 1, 'hey', '2026-09-02T00:00:00Z'),
          ('m_dm_muted', 'bob', 'dm_muted', 1, 'quiet', '2026-09-02T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at) VALUES
          ('post_1', 'srv_1', 'First post', 'thread', 'forum_1', 'm_opener_1', 0, '2026-09-02T00:01:00Z'),
          ('post_2', 'srv_1', 'Second post', 'thread', 'forum_1', 'm_opener_2', 0, '2026-09-02T00:02:00Z'),
          ('post_3', 'srv_1', 'Third post', 'thread', 'forum_1', 'm_opener_3', 0, '2026-09-02T00:03:00Z'),
          ('thread_unjoined', 'srv_1', 'Unjoined', 'thread', 'ch_all', 'm_all', 0, '2026-09-02T00:04:00Z');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_unjoined', 'alice', 'thread_unjoined', 1, 'not subscribed', '2026-09-02T00:05:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_dm1_v', 'dm_all', 'viewer', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_dm1_a', 'dm_all', 'alice', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_dm2_v', 'dm_muted', 'viewer', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_dm2_b', 'dm_muted', 'bob', 'access', 'added', '2026-09-01T00:00:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_1', 'm_mentions_hit', 'viewer', 'mention', 0),
          ('men_muted', 'm_muted', 'viewer', 'mention', 0);
        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_1', 'viewer', NULL, 'ch_mentions', 'mentions'),
          ('ns_2', 'viewer', NULL, 'ch_muted', 'nothing'),
          ('ns_3', 'viewer', NULL, 'dm_muted', 'nothing');
      `);
      syncSeededKernelState(sqlite);

      const settings = await loadUserNotificationSettingLookup(db, "viewer");
      const channels = await inboxQueries.listEligibleUnreadChannels(
        db,
        "viewer",
        ["ch_all", "ch_mentions", "ch_muted", "forum_1", "thread_unjoined"],
        { settings },
      );
      expect(channels.map((row) => row.channelId).sort()).toEqual(["ch_all", "ch_mentions", "forum_1"]);
      expect(channels.find((row) => row.channelId === "ch_mentions")?.unreadCount).toBe(1);

      const dms = await inboxQueries.listEligibleUnreadDms(db, "viewer", { settings });
      expect(dms.map((row) => row.channelId)).toEqual(["dm_all"]);

      const openersCapped = await inboxQueries.listUnreadForumOpeners(db, "viewer", ["forum_1"], { limit: 2, settings });
      expect(openersCapped.map((row) => row.openerMessageId)).toEqual(["m_opener_3", "m_opener_2"]);

      const threadOpeners = await inboxQueries.listThreadOpenersByChildIds(db, "viewer", ["post_1"], { settings });
      expect(threadOpeners).toHaveLength(1);
      expect(threadOpeners[0]).toMatchObject({ childChannelId: "post_1", openerUnread: true });

      const attention = await getAccountAttentionProjection(db, "viewer", 2);
      expect(attention.truncated).toBe(true);
      expect(attention.items.filter((item) => item.kind === "forum_post")).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });

  it("preserves read-cursor and null-read-state joined_at baselines with bounded plans across historical messages", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator) VALUES
          ('viewer', 'Viewer', 'viewer@history.test', '0001'),
          ('alice', 'Alice', 'alice@history.test', '0002');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_h', 'History', '0001', 'alice', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_v', 'srv_h', 'viewer', 'member', '2026-09-10T00:00:00Z'),
          ('sm_a', 'srv_h', 'alice', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, archived, created_at) VALUES
          ('ch_with_rs', 'srv_h', 'active', 'text', 0, '2026-09-01T00:00:00Z'),
          ('ch_no_rs', 'srv_h', 'fresh', 'text', 0, '2026-09-01T00:00:00Z'),
          ('dm_with_rs', NULL, NULL, 'dm', 0, '2026-09-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_dm_v', 'dm_with_rs', 'viewer', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_dm_a', 'dm_with_rs', 'alice', 'access', 'added', '2026-09-01T00:00:00Z');
      `);
      const insMsg = sqlite.prepare(
        "INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES (?, 'alice', ?, ?, ?, ?)"
      );
      sqlite.transaction(() => {
        for (let i = 1; i <= 50; i++) {
          const ts = `2026-09-11T00:${String(i).padStart(2, "0")}:00Z`;
          insMsg.run(`rs_m_${i}`, "ch_with_rs", i, `msg ${i}`, ts);
          insMsg.run(`dm_m_${i}`, "dm_with_rs", i, `dm ${i}`, ts);
        }
        for (let i = 1; i <= 49; i++) {
          const preJoinTs = `2026-09-05T00:${String(i).padStart(2, "0")}:00Z`;
          insMsg.run(`nors_pre_${i}`, "ch_no_rs", i, `pre ${i}`, preJoinTs);
        }
        insMsg.run("nors_post_50", "ch_no_rs", 50, "post join", "2026-09-12T00:00:00Z");
        // Legacy seq=0 post-join row must stay excluded from agent unread queries.
        insMsg.run("nors_seq0", "ch_no_rs", 0, "legacy zero", "2026-09-12T01:00:00Z");
      })();
      sqlite.exec(`
        INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES
          ('viewer', 'ch_with_rs', 0, 0, 49, 'rs_m_49', '2026-09-11T00:49:00Z', 0, 0),
          ('viewer', 'dm_with_rs', 1, 0, 49, 'dm_m_49', '2026-09-11T00:49:00Z', 1, 0);
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_old', 'rs_m_10', 'viewer', 'mention', 0),
          ('men_new', 'rs_m_50', 'viewer', 'mention', 0),
          ('men_post', 'nors_post_50', 'viewer', 'reply', 0);
      `);
      syncSeededKernelState(sqlite);

      const settings = await loadUserNotificationSettingLookup(db, "viewer");
      const unreadChannels = await inboxQueries.listEligibleUnreadChannels(
        db,
        "viewer",
        ["ch_with_rs", "ch_no_rs"],
        { settings },
      );
      const byId = new Map(unreadChannels.map((row) => [row.channelId, row]));
      expect(byId.get("ch_with_rs")).toMatchObject({
        unreadCount: 1,
        lastUnreadSeq: 50,
        mentionCount: 1,
        lastAttentionSeq: 50,
      });
      expect(byId.get("ch_no_rs")).toMatchObject({
        unreadCount: 2, // nors_post_50 + nors_seq0 (human web channel baseline uses created_at > joined_at)
        lastUnreadSeq: 50,
        mentionCount: 1,
        lastAttentionSeq: 50,
      });

      const unreadDms = await inboxQueries.listEligibleUnreadDms(db, "viewer", { settings });
      expect(unreadDms).toHaveLength(1);
      expect(unreadDms[0]).toMatchObject({ channelId: "dm_with_rs", unreadCount: 1, lastUnreadSeq: 50 });

      const agentUnread = await agentInbox.listUnreadMessagesForAgent(db, "viewer", {
        max: 50,
        visibleChannelIds: ["ch_with_rs", "ch_no_rs", "dm_with_rs"],
      });
      expect(agentUnread.map((m) => m.id).sort()).toEqual(["dm_m_50", "nors_post_50", "rs_m_50"]);

      const snapshot = await agentInbox.getInboxSnapshotForAgent(db, "viewer", {
        accessVisibleChannelIds: ["ch_with_rs", "ch_no_rs", "dm_with_rs"],
      });
      expect(new Map(snapshot.map((s) => [s.channelId, s.pendingCount]))).toEqual(new Map([
        ["ch_with_rs", 1],
        ["ch_no_rs", 1],
        ["dm_with_rs", 1],
      ]));

      const latest = await agentInbox.getLatestUnreadMessageForAgent(db, "viewer", {
        accessVisibleChannelIds: ["ch_with_rs", "ch_no_rs", "dm_with_rs"],
      });
      expect(latest).toEqual({ messageId: "nors_post_50" });
    } finally {
      sqlite.close();
    }
  });

  // Superseded PR #2104: owner approved excluding archived forum posts from parent forum
  // unread (active, passive, and opener mentions) so all-archived/empty forums never show a ghost dot.
  it("excludes archived forum openers from active, passive, and mention-only forum unread and restores unread on unarchive", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator) VALUES
          ('viewer', 'Viewer', 'viewer@archived-forum.test', '0001'),
          ('viewer_muted', 'Muted', 'muted@archived-forum.test', '0002'),
          ('viewer_mentions', 'Mentions', 'mentions@archived-forum.test', '0003'),
          ('alice', 'Alice', 'alice@archived-forum.test', '0004');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_af', 'Archive Forum', '0001', 'alice', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_af_v', 'srv_af', 'viewer', 'member', '2026-09-01T00:00:00Z'),
          ('sm_af_vm', 'srv_af', 'viewer_muted', 'member', '2026-09-01T00:00:00Z'),
          ('sm_af_vmen', 'srv_af', 'viewer_mentions', 'member', '2026-09-01T00:00:00Z'),
          ('sm_af_a', 'srv_af', 'alice', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, archived, created_at) VALUES
          ('forum_af', 'srv_af', 'fixes', 'forum', 0, '2026-09-01T00:00:00Z');
        INSERT INTO community_notification_setting (id, user_id, channel_id, level) VALUES
          ('ns_af_muted', 'viewer_muted', 'forum_af', 'nothing'),
          ('ns_af_mentions', 'viewer_mentions', 'forum_af', 'mentions');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('op_active', 'alice', 'forum_af', 1, 'Active forum post', '2026-09-02T00:01:00Z'),
          ('op_archived', 'alice', 'forum_af', 2, 'Archived forum post @Viewer#0001 @Mentions#0003', '2026-09-02T00:02:00Z');
        INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES
          ('tag_op_archived', 'op_archived', 'forum_af', 'archived');
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at, last_message_at) VALUES
          ('post_active', 'srv_af', 'Active forum post', 'thread', 'forum_af', 'op_active', 0, '2026-09-02T00:01:00Z', '2026-09-02T00:01:00Z'),
          ('post_archived', 'srv_af', 'Archived forum post', 'thread', 'forum_af', 'op_archived', 1, '2026-09-02T00:02:00Z', '2026-09-02T00:03:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_notify_arch', 'post_archived', 'viewer', 'notify', 'added', '2026-09-02T00:02:00Z');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('reply_in_archived', 'alice', 'post_archived', 1, 'Reply before archive', '2026-09-02T00:03:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_arch_v', 'op_archived', 'viewer', 'mention', 0),
          ('men_arch_vmen', 'op_archived', 'viewer_mentions', 'mention', 0);
      `);
      syncSeededKernelState(sqlite);

      // Mixed active + archived: only the unarchived post surfaces; archived opener & its mention stay excluded.
      const mixedActive = await getAccountAttentionProjection(db, "viewer", 20);
      expect(mixedActive.scopes).toEqual([
        expect.objectContaining({
          channelId: "forum_af",
          ordinaryUnread: true,
          lastUnreadSeq: 1,
          unreadCount: 1,
          attentionCount: 0,
        }),
      ]);
      expect(mixedActive.items.map((item) => item.id)).toEqual(["forum_post:post_active"]);

      const mixedMuted = await getAccountAttentionProjection(db, "viewer_muted", 20);
      expect(mixedMuted.scopes).toEqual([
        expect.objectContaining({
          channelId: "forum_af",
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 1,
          attentionCount: 0,
        }),
      ]);

      const mixedMentions = await getAccountAttentionProjection(db, "viewer_mentions", 20);
      expect(mixedMentions.scopes).toEqual([
        expect.objectContaining({
          channelId: "forum_af",
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 1,
          attentionCount: 0,
        }),
      ]);
      expect(mixedMentions.items).toEqual([]);

      // Mark the active post read (seq 1) so ONLY the archived post (seq 2) sits above lastReadSeq.
      sqlite.exec(`
        INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES
          ('viewer', 'forum_af', 0, 0, 1, 'op_active', '2026-09-02T00:01:00Z', 0, 0),
          ('viewer_muted', 'forum_af', 0, 0, 1, 'op_active', '2026-09-02T00:01:00Z', 0, 0),
          ('viewer_mentions', 'forum_af', 0, 0, 1, 'op_active', '2026-09-02T00:01:00Z', 0, 0);
      `);
      for (const uid of ["viewer", "viewer_muted", "viewer_mentions"]) {
        const onlyArchivedAhead = await getAccountAttentionProjection(db, uid, 20);
        expect(onlyArchivedAhead.scopes).toEqual([]);
        expect(onlyArchivedAhead.items).toEqual([]);
      }

      // Archive the remaining active post too (0 active posts, no read_state case for a fresh member).
      sqlite.exec(`
        DELETE FROM account_channel_cursor WHERE channel_id = 'forum_af';
        INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES
          ('tag_op_active', 'op_active', 'forum_af', 'archived');
        UPDATE community_channel SET archived = 1 WHERE id = 'post_active';
      `);
      for (const uid of ["viewer", "viewer_muted", "viewer_mentions"]) {
        const allArchived = await getAccountAttentionProjection(db, uid, 20);
        expect(allArchived.scopes).toEqual([]);
        expect(allArchived.items).toEqual([]);
      }

      // Unarchiving post_archived restores active, passive, and direct-mention unread cleanly.
      sqlite.exec(`
        DELETE FROM community_message_tag WHERE message_id = 'op_archived' AND tag = 'archived';
        UPDATE community_channel SET archived = 0 WHERE id = 'post_archived';
      `);
      const restoredActive = await getAccountAttentionProjection(db, "viewer", 20);
      expect(restoredActive.scopes.find((s) => s.channelId === "forum_af")).toMatchObject({
        channelId: "forum_af",
        ordinaryUnread: true,
        lastUnreadSeq: 2,
        attentionCount: 1,
      });
      const restoredMuted = await getAccountAttentionProjection(db, "viewer_muted", 20);
      expect(restoredMuted.scopes).toEqual([
        expect.objectContaining({
          channelId: "forum_af",
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 2,
          attentionCount: 0,
        }),
      ]);
      const restoredMentions = await getAccountAttentionProjection(db, "viewer_mentions", 20);
      expect(restoredMentions.scopes).toEqual([
        expect.objectContaining({
          channelId: "forum_af",
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 2,
          attentionCount: 1,
        }),
      ]);
      expect(restoredMentions.items.map((item) => item.id).sort()).toEqual([
        "forum_post:post_archived",
        "mention:men_arch_vmen",
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("deduplicates dual mention+reply rows, triggers channel_id/message_seq backfill, and drives mentions-only queries via idx_mention_user_channel_seq", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('bot_m', 'BotM', 'botm@mentions-dedup.test', '0001', 1),
          ('alice', 'Alice', 'alice@mentions-dedup.test', '0002', 0);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_m', 'Mentions Server', '0001', 'alice', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_m_bot', 'srv_m', 'bot_m', 'member', '2026-09-01T00:00:00Z'),
          ('sm_m_alice', 'srv_m', 'alice', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, archived, default_notification_level, created_at) VALUES
          ('ch_m', 'srv_m', 'mentions-only', 'text', 0, 'mentions', '2026-09-01T00:00:00Z'),
          ('forum_m', 'srv_m', 'forum-m', 'forum', 0, 'mentions', '2026-09-01T00:00:00Z'),
          ('dm_m', NULL, NULL, 'dm', 0, NULL, '2026-09-01T00:00:00Z'),
          ('gdm_m', NULL, 'GroupM', 'group_dm', 0, NULL, '2026-09-01T00:00:00Z');
        INSERT INTO community_notification_setting (id, user_id, channel_id, level) VALUES
          ('ns_dm_m', 'bot_m', 'dm_m', 'mentions'),
          ('ns_gdm_m', 'bot_m', 'gdm_m', 'mentions');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_dm_b', 'dm_m', 'bot_m', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_dm_a', 'dm_m', 'alice', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_gdm_b', 'gdm_m', 'bot_m', 'access', 'added', '2026-09-01T00:00:00Z'),
          ('cm_gdm_a', 'gdm_m', 'alice', 'access', 'added', '2026-09-01T00:00:00Z');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('ch_m_1', 'alice', 'ch_m', 1, 'unmentioned 1', '2026-09-02T00:01:00Z'),
          ('ch_m_2', 'alice', 'ch_m', 2, 'dual mention + reply', '2026-09-02T00:02:00Z'),
          ('ch_m_3', 'alice', 'ch_m', 3, 'reply only', '2026-09-02T00:03:00Z'),
          ('ch_m_4', 'alice', 'ch_m', 4, 'deleted mention', '2026-09-02T00:04:00Z'),
          ('forum_op_1', 'alice', 'forum_m', 1, 'forum dual mention', '2026-09-02T00:05:00Z'),
          ('dm_msg_1', 'alice', 'dm_m', 1, 'dm dual mention', '2026-09-02T00:06:00Z'),
          ('gdm_msg_1', 'alice', 'gdm_m', 1, 'gdm dual mention', '2026-09-02T00:07:00Z');
        UPDATE community_message SET deleted_at = '2026-09-02T00:04:30Z' WHERE id = 'ch_m_4';
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at) VALUES
          ('forum_child_1', 'srv_m', 'Forum Dual', 'thread', 'forum_m', 'forum_op_1', 0, '2026-09-02T00:05:00Z');
        -- Raw inserts omit channel_id/message_seq to prove trigger trg_community_mention_fill_channel_seq populates them.
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('m_dual_1', 'ch_m_2', 'bot_m', 'mention', 0),
          ('m_dual_2', 'ch_m_2', 'bot_m', 'reply', 1),
          ('m_reply_only', 'ch_m_3', 'bot_m', 'reply', 0),
          ('m_deleted', 'ch_m_4', 'bot_m', 'mention', 0),
          ('m_forum_1', 'forum_op_1', 'bot_m', 'mention', 0),
          ('m_forum_2', 'forum_op_1', 'bot_m', 'reply', 0),
          ('m_dm_1', 'dm_msg_1', 'bot_m', 'mention', 0),
          ('m_dm_2', 'dm_msg_1', 'bot_m', 'reply', 0),
          ('m_gdm_1', 'gdm_msg_1', 'bot_m', 'mention', 0),
          ('m_gdm_2', 'gdm_msg_1', 'bot_m', 'reply', 0);
      `);
      syncSeededKernelState(sqlite);

      // Verify trigger populated denormalized (channel_id, message_seq)
      const backfilled = sqlite.prepare("SELECT channel_id, message_seq FROM community_mention WHERE id = 'm_dual_1'").get() as { channel_id: string; message_seq: number };
      expect(backfilled).toEqual({ channel_id: "ch_m", message_seq: 2 });

      const settings = await loadUserNotificationSettingLookup(db, "bot_m", { includeServerDefaults: true });

      // 1. listUnreadMessagesForAgent: ch_m_2 appears ONCE (not twice), ch_m_4 excluded
      const agentMsgs = await agentInbox.listUnreadMessagesForAgent(db, "bot_m", {
        max: 50,
        visibleChannelIds: ["ch_m"],
        settings,
      });
      expect(agentMsgs.map((m) => m.id)).toEqual(["ch_m_2", "ch_m_3"]);

      // 2. getInboxSnapshotForAgent: pendingCount=2 (not 3), hasMention=true (from ch_m_2)
      const snap = await agentInbox.getInboxSnapshotForAgent(db, "bot_m", {
        accessVisibleChannelIds: ["ch_m"],
      });
      expect(snap).toHaveLength(1);
      expect(snap[0]).toMatchObject({
        channelId: "ch_m",
        pendingCount: 2,
        firstPendingSeq: 2,
        latestSeq: 3,
        hasMention: true,
      });

      // 3. getLatestUnreadMessageForAgent & hasDeliverableUnreadForAgentScope
      const latest = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_m", {
        accessVisibleChannelIds: ["ch_m"],
        settings,
      });
      expect(latest).toEqual({ messageId: "ch_m_3" });
      expect(await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_m", "ch_m", 2)).toBe(true);
      expect(await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_m", "ch_m", 3)).toBe(false);

      // 4. listEligibleUnreadChannels: ch_m surfaces as mentions-only with exact deduplicated mention counts (2 unread-mention msgs, not plain ch_m_1)
      const chRows = await inboxQueries.listEligibleUnreadChannels(db, "bot_m", ["ch_m"], { settings });
      expect(chRows).toHaveLength(1);
      expect(chRows[0]).toMatchObject({
        channelId: "ch_m",
        ordinaryUnread: false,
        unreadCount: 2,
        lastUnreadSeq: 3,
        mentionCount: 2,
        lastAttentionSeq: 3,
      });

      // 5. listUnreadForumOpeners: deduplicated to 1 opener despite dual mention+reply
      const forumRows = await inboxQueries.listUnreadForumOpeners(db, "bot_m", ["forum_m"], { settings });
      expect(forumRows.map((r) => r.openerMessageId)).toEqual(["forum_op_1"]);

      // 6. listEligibleUnreadDms & listEligibleUnreadGroupDms: unreadCount=1 (not 2)
      const dmRows = await inboxQueries.listEligibleUnreadDms(db, "bot_m", { settings, dmChannelIds: ["dm_m"] });
      expect(dmRows).toHaveLength(1);
      expect(dmRows[0]).toMatchObject({ channelId: "dm_m", unreadCount: 1, lastUnreadSeq: 1 });
      const gdmRows = await inboxQueries.listEligibleUnreadGroupDms(db, "bot_m", { settings, groupDmChannelIds: ["gdm_m"] });
      expect(gdmRows).toHaveLength(1);
      expect(gdmRows[0]).toMatchObject({ channelId: "gdm_m", unreadCount: 1, lastUnreadSeq: 1 });
    } finally {
      sqlite.close();
    }
  });
});

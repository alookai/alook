import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedDb, type MigratedDbHandle } from "../helpers/migrated-db";
import {
  CHANNEL_LIST_SNIPPET_MAX_CHARS,
  enrichChannelListMetadata,
  formatChannelListSnippet,
  listActiveThreadsByIds,
  listMessageSeqsByIds,
  listParticipatingActiveThreadsForUser,
} from "../../src/db/queries/community/channel-list-enrichment";

function seedUser(handle: MigratedDbHandle, id: string, name: string, disc: string, isBot = 0, owner: string | null = null) {
  handle.sqlite.prepare(
    `INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, ownerUserId, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run(id, name, `${id}@example.test`, disc, isBot, owner);
}

function seedMsg(
  handle: MigratedDbHandle,
  id: string,
  channelId: string,
  authorId: string,
  seq: number,
  content: string,
  createdAt: string,
  opts?: { type?: string; deletedAt?: string | null; clientNonce?: string | null; embeds?: string | null; authorRole?: string },
) {
  handle.sqlite.prepare(
    `INSERT INTO community_message (id, channel_id, author_id, seq, content, type, created_at, deleted_at, client_nonce, embeds, author_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, channelId, authorId, seq, content, opts?.type ?? "default", createdAt, opts?.deletedAt ?? null, opts?.clientNonce ?? null, opts?.embeds ?? null, opts?.authorRole ?? "member");
  handle.sqlite.prepare(
    `UPDATE community_channel SET last_seq = MAX(last_seq, ?), last_visible_seq = MAX(last_visible_seq, CASE WHEN ? IS NULL AND ? != 'system' THEN ? ELSE 0 END) WHERE id = ?`,
  ).run(seq, opts?.deletedAt ?? null, opts?.type ?? "default", seq, channelId);
}

describe("community channel-list enrichment queries", () => {
  let handle: MigratedDbHandle;

  beforeEach(() => {
    handle = createMigratedDb();
    seedUser(handle, "u_me", "Gus", "1813");
    seedUser(handle, "u_alice", "Alice", "0001");
    seedUser(handle, "u_bot", "Maia", "6751", 1, "u_me");
    handle.sqlite.exec(`
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('srv_1', 'Alook', '5620', 'u_me', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_1', 'srv_1', 'u_me', 'owner', '2026-01-01T00:00:00.000Z'),
        ('sm_2', 'srv_1', 'u_alice', 'member', '2026-01-01T00:00:00.000Z'),
        ('sm_3', 'srv_1', 'u_bot', 'member', '2026-01-01T00:00:00.000Z');
    `);
  });

  afterEach(() => handle.sqlite.close());

  it("formats single-line snippets, truncates at 160 chars, and labels non-text payloads", () => {
    expect(formatChannelListSnippet("  hello\n\tworld  ")).toBe("hello world");
    const trimmed = formatChannelListSnippet("a".repeat(CHANNEL_LIST_SNIPPET_MAX_CHARS + 20));
    expect(Array.from(trimmed).length).toBe(CHANNEL_LIST_SNIPPET_MAX_CHARS);
    expect(trimmed.endsWith("…")).toBe(true);
    expect(formatChannelListSnippet("   ", "question", null)).toBe("[question]");
    expect(formatChannelListSnippet("", "default", null, true)).toBe("[attachment]");
    expect(formatChannelListSnippet("", "default", '[{"kind":"page"}]')).toBe("[embed]");
    expect(formatChannelListSnippet("", "default", null)).toBe("");
  });

  it("enriches last message, unread count (with/without read cursor), and unrepliedMention excluding system & deleted messages", async () => {
    handle.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, created_at, last_message_at, creator_id) VALUES
        ('ch_read_mention', 'srv_1', 'general', 'text', '2026-01-01T00:00:00.000Z', '2026-01-02T00:05:00.000Z', NULL),
        ('ch_replied', 'srv_1', 'replied', 'text', '2026-01-01T00:00:00.000Z', '2026-01-02T00:05:00.000Z', NULL),
        ('ch_no_cursor', 'srv_1', 'fresh', 'text', '2026-01-01T00:00:00.000Z', '2026-01-02T00:02:00.000Z', NULL),
        ('ch_empty', 'srv_1', 'empty', 'text', '2026-01-01T00:00:00.000Z', NULL, NULL),
        ('dm_1', NULL, NULL, 'dm', '2026-01-01T00:00:00.000Z', '2026-01-02T00:03:00.000Z', NULL),
        ('wt_1', NULL, 'Build PR', 'work_thread', '2026-01-01T00:00:00.000Z', '2026-01-02T00:04:00.000Z', 'u_me');
    `);

    // 1. Read mention + trailing system & deleted replies by u_me -> still unrepliedMention (#2)
    seedMsg(handle, "m1", "ch_read_mention", "u_me", 1, "hi", "2026-01-02T00:01:00.000Z");
    seedMsg(handle, "m2", "ch_read_mention", "u_alice", 2, "ping @Gus#1813", "2026-01-02T00:02:00.000Z");
    seedMsg(handle, "m3", "ch_read_mention", "u_alice", 3, "follow up\nline 2", "2026-01-02T00:03:00.000Z");
    seedMsg(handle, "m4", "ch_read_mention", "u_me", 4, "system receipt", "2026-01-02T00:04:00.000Z", { type: "system" });
    seedMsg(handle, "m5", "ch_read_mention", "u_me", 5, "deleted reply", "2026-01-02T00:04:30.000Z", { deletedAt: "2026-01-02T00:05:00.000Z" });
    // 2. Replied mention + kind='reply' mention on seq 3 (must NOT re-trigger unrepliedMention!)
    seedMsg(handle, "r1", "ch_replied", "u_alice", 1, "hey @Gus#1813", "2026-01-02T00:01:00.000Z");
    seedMsg(handle, "r2", "ch_replied", "u_me", 2, "on it", "2026-01-02T00:02:00.000Z");
    seedMsg(handle, "r3", "ch_replied", "u_alice", 3, "thanks", "2026-01-02T00:03:00.000Z");
    // 3. Server channel without read cursor -> honors community_channel_member.added_at over joined_at (P1-5)
    seedMsg(handle, "f1", "ch_no_cursor", "u_alice", 1, "pre-added", "2026-01-01T12:00:00.000Z");
    seedMsg(handle, "f2", "ch_no_cursor", "u_alice", 2, "new msg", "2026-01-02T00:01:00.000Z");
    seedMsg(handle, "f3", "ch_no_cursor", "u_alice", 3, "sys", "2026-01-02T00:02:00.000Z", { type: "system" });
    // 4. DM without cursor + attachment-only latest message from soft-deleted user (P2-2 & P2-6); 5. Work thread with pre-join msg + work_turn
    handle.sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, discriminator, deletedAt, createdAt, updatedAt)
      VALUES ('u_gone', 'OldUser', 'gone@example.test', 1, '9999', '2026-01-02T00:05:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, created_at)
      VALUES ('att_1', 'u_gone', 'k/1.png', '1.png', 'image/png', 10, '2026-01-02T00:03:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm_priv', 'ch_no_cursor', 'u_me', 'access', 'added', '2026-01-02T00:00:00.000Z'),
        ('cm_wt', 'wt_1', 'u_me', 'access', 'added', '2026-01-02T00:02:00.000Z');
    `);
    seedMsg(handle, "d1", "dm_1", "u_gone", 1, "", "2026-01-02T00:03:00.000Z");
    handle.sqlite.exec(`INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('d1', 'att_1', 0);`);
    seedMsg(handle, "w0", "wt_1", "u_bot", 1, "pre-join msg", "2026-01-02T00:01:00.000Z");
    seedMsg(handle, "w1", "wt_1", "u_bot", 2, "need @Gus#1813", "2026-01-02T00:03:00.000Z");
    seedMsg(handle, "w2", "wt_1", "u_me", 3, "assistant reply", "2026-01-02T00:04:00.000Z", {
      clientNonce: "srv:work-turn:t1",
      embeds: JSON.stringify([{ kind: "work_turn", runtime: "claude" }]),
      authorRole: "work_agent",
    });

    handle.sqlite.exec(`
      INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
        ('mn_1', 'm2', 'u_me', 'mention', 1, '2026-01-02T00:02:00.000Z', 'ch_read_mention', 2),
        ('mn_2', 'r1', 'u_me', 'mention', 1, '2026-01-02T00:01:00.000Z', 'ch_replied', 1),
        ('mn_2r', 'r3', 'u_me', 'reply', 0, '2026-01-02T00:03:00.000Z', 'ch_replied', 3),
        ('mn_3', 'd1', 'u_me', 'mention', 0, '2026-01-02T00:03:00.000Z', 'dm_1', 1),
        ('mn_4', 'w1', 'u_me', 'mention', 0, '2026-01-02T00:03:00.000Z', 'wt_1', 2);
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES
        ('u_me', 'ch_read_mention', 0, 0, 3, 'm3', '2026-01-02T00:03:00.000Z', 0, 0),
        ('u_me', 'ch_replied', 0, 0, 2, 'r2', '2026-01-02T00:02:00.000Z', 0, 0);
    `);

    const map = await enrichChannelListMetadata(handle.db, "u_me", [
      { id: "ch_read_mention", ref: "/Alook#5620/general", type: "text", serverId: "srv_1" },
      { id: "ch_replied", ref: "/Alook#5620/replied", type: "text", serverId: "srv_1" },
      { id: "ch_no_cursor", ref: "/Alook#5620/fresh", type: "text", serverId: "srv_1" },
      { id: "ch_empty", ref: "/Alook#5620/empty", type: "text", serverId: "srv_1" },
      { id: "dm_1", ref: "/.dm/Alice#0001", type: "dm" },
      { id: "wt_1", ref: "/.work/wt_1", type: "work_thread" },
    ]);

    expect(map.get("ch_read_mention")).toEqual({
      unread: 0, unrepliedMention: true, unrepliedMentionRef: "/Alook#5620/general#2",
      last: { at: "2026-01-02T00:03:00.000Z", from: "@Alice#0001", text: "follow up line 2" },
    });
    expect(map.get("ch_replied")).toEqual({ unread: 1, last: { at: "2026-01-02T00:03:00.000Z", from: "@Alice#0001", text: "thanks" } });
    expect(map.get("ch_no_cursor")).toEqual({ unread: 1, last: { at: "2026-01-02T00:01:00.000Z", from: "@Alice#0001", text: "new msg" } });
    expect(map.get("ch_empty")).toEqual({ unread: 0 });
    expect(map.get("dm_1")).toEqual({
      unread: 1, unrepliedMention: true, unrepliedMentionRef: "/.dm/Alice#0001#1",
      last: { at: "2026-01-02T00:03:00.000Z", from: "Deleted user", text: "[attachment]" },
    });
    expect(map.get("wt_1")).toEqual({
      unread: 2, unrepliedMention: true, unrepliedMentionRef: "/.work/wt_1#2",
      last: { at: "2026-01-02T00:04:00.000Z", from: "Work Agent (claude)", text: "assistant reply" },
    });
  });

  it("lists participating active threads, active threads by ids, and opener message seqs", async () => {
    handle.sqlite.exec(`INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES ('forum_1', 'srv_1', 'issues', 'forum', '2026-01-01T00:00:00.000Z');`);
    seedMsg(handle, "op_1", "forum_1", "u_me", 397, "Issue 397", "2026-01-02T00:00:00.000Z");
    seedMsg(handle, "op_2", "forum_1", "u_me", 398, "Archived", "2026-01-02T00:00:00.000Z");
    handle.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at, last_message_at) VALUES
        ('th_active', 'srv_1', 'Issue 397', 'thread', 'forum_1', 'op_1', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T01:00:00.000Z'),
        ('th_archived', 'srv_1', 'Archived', 'thread', 'forum_1', 'op_2', 1, '2026-01-02T00:00:00.000Z', '2026-01-02T02:00:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm_1', 'th_active', 'u_me', 'notify', 'spoke', '2026-01-02T00:00:00.000Z'),
        ('cm_2', 'th_archived', 'u_me', 'notify', 'spoke', '2026-01-02T00:00:00.000Z');
    `);
    expect((await listParticipatingActiveThreadsForUser(handle.db, "u_me")).map((r) => r.id)).toEqual(["th_active"]);
    expect((await listActiveThreadsByIds(handle.db, ["th_active", "th_archived", "forum_1"])).map((r) => r.id)).toEqual(["th_active"]);
    const seqs = await listMessageSeqsByIds(handle.db, ["op_1", "op_2"]);
    expect([seqs.get("op_1"), seqs.get("op_2")]).toEqual([397, 398]);
  });

  it("caps unread count at the 200-seq scan window on high-backlog channels", async () => {
    handle.sqlite.exec(`INSERT INTO community_channel (id, server_id, name, type, created_at, last_message_at) VALUES ('ch_huge', 'srv_1', 'huge', 'text', '2026-01-01T00:00:00.000Z', '2026-01-02T01:00:00.000Z');`);
    const ins = handle.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, seq, content, type, created_at) VALUES (?, 'ch_huge', 'u_alice', ?, 'msg', 'default', '2026-01-02T00:01:00.000Z')`,
    );
    for (let seq = 1; seq <= 205; seq += 1) ins.run(`hm_${seq}`, seq);
    handle.sqlite.exec(`
      UPDATE community_channel SET last_seq = 205, last_visible_seq = 205 WHERE id = 'ch_huge';
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES ('u_me', 'ch_huge', 0, 0, 1, 'hm_1', '2026-01-02T00:00:00.000Z', 0, 0);
    `);
    const map = await enrichChannelListMetadata(handle.db, "u_me", [{ id: "ch_huge", ref: "/Alook#5620/huge", type: "text", serverId: "srv_1" }]);
    expect(map.get("ch_huge")?.unread).toBe(200);
  });
});

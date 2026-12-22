import Sqlite from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(testDirectory, "../../../web/migrations");

function createDbBefore0168(): Sqlite.Database {
  const sqlite = new Sqlite(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql") && name < "0168_")
    .sort();
  for (const file of files) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
  }
  return sqlite;
}

const migration0168Sql = readFileSync(
  resolve(migrationsDir, "0168_messaging_kernel_expand.sql"),
  "utf8",
);

const backfillOnlySql = migration0168Sql
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("ALTER TABLE "))
  .join("\n");

describe("0168 messaging kernel expand migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("backfills channel heads, author_role, mention_ids_json, and account_channel_cursor accurately and idempotently", () => {
    sqlite = createDbBefore0168();
    const t0 = "2026-12-01T00:00:00.000Z";
    const t1 = "2026-12-01T00:01:00.000Z";
    const t2 = "2026-12-01T00:02:00.000Z";
    const t3 = "2026-12-01T00:03:00.000Z";

    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator, isBot, ownerUserId) VALUES
        ('u_alice', 'Alice', 'alice@test.dev', '${t0}', '${t0}', '0001', 0, NULL),
        ('u_bob', 'Bob', 'bob@test.dev', '${t0}', '${t0}', '0002', 0, NULL),
        ('u_carol', 'Carol', 'carol@test.dev', '${t0}', '${t0}', '0003', 0, NULL),
        ('b_helper', 'Helper', 'helper@bot.dev', '${t0}', '${t0}', '0004', 1, 'u_alice');

      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('srv_1', 'Alpha', '1000', 'u_alice', '${t0}');

      INSERT INTO community_channel (id, server_id, name, type, creator_id, archived, created_at) VALUES
        ('ch_pub', 'srv_1', 'general', 'text', 'u_alice', 0, '${t0}'),
        ('ch_forum', 'srv_1', 'issues', 'forum', 'u_alice', 0, '${t0}'),
        ('ch_dm', NULL, NULL, 'dm', 'u_alice', 0, '${t0}'),
        ('ch_gdm', NULL, 'Squad', 'group_dm', 'u_alice', 0, '${t0}'),
        ('ch_work', NULL, 'Fix bug', 'work_thread', 'u_alice', 0, '${t0}'),
        ('ch_work_arch', NULL, 'Archived work', 'work_thread', 'u_alice', 0, '${t0}'),
        ('ch_work_noreply', NULL, 'Silent work', 'work_thread', 'u_alice', 0, '${t0}');

      INSERT INTO work_thread_meta (channel_id, owner_user_id, runtime, status, archived_at, created_at, updated_at) VALUES
        ('ch_work', 'u_alice', 'claude', 'idle', NULL, '${t0}', '${t2}'),
        ('ch_work_arch', 'u_alice', 'claude', 'idle', '${t2}', '${t0}', '${t2}'),
        ('ch_work_noreply', 'u_alice', 'claude', 'idle', NULL, '${t0}', '${t2}');

      -- Forum openers (active + archived) and their child threads + side thread
      -- Intentionally omit ch_work_noreply from community_message_seq to verify P0-1 step 1b backfill!
      INSERT INTO community_message_seq (channel_id, next_seq) VALUES
        ('ch_pub', 4),
        ('ch_forum', 2),
        ('ch_dm', 3),
        ('ch_gdm', 2),
        ('ch_work', 3);

      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, client_nonce, embeds, deleted_at, created_at) VALUES
        ('m_pub_1', 'ch_pub', 'u_alice', 'hello @bob @carol', 'default', 1, NULL, NULL, NULL, '${t0}'),
        ('m_pub_2', 'ch_pub', 'u_bob', 'deleted tail', 'default', 2, NULL, NULL, '${t2}', '${t1}'),
        ('m_pub_3', 'ch_pub', 'u_alice', 'system notice', 'system', 3, NULL, NULL, NULL, '${t2}'),
        ('m_forum_1', 'ch_forum', 'u_alice', 'Active post', 'default', 1, NULL, NULL, NULL, '${t0}'),
        ('m_forum_2', 'ch_forum', 'u_alice', 'Archived post', 'default', 2, NULL, NULL, NULL, '${t1}'),
        ('m_dm_1', 'ch_dm', 'u_alice', 'hi bob', 'default', 1, NULL, NULL, NULL, '${t0}'),
        ('m_dm_2', 'ch_dm', 'u_bob', 'hi alice', 'default', 2, NULL, NULL, NULL, '${t1}'),
        ('m_dm_3', 'ch_dm', 'u_bob', 'sys', 'system', 3, NULL, NULL, NULL, '${t2}'),
        ('m_gdm_1', 'ch_gdm', 'u_alice', 'early message before carol', 'default', 1, NULL, NULL, NULL, '${t0}'),
        ('m_gdm_2', 'ch_gdm', 'u_bob', 'after carol joined', 'default', 2, NULL, NULL, NULL, '${t2}'),
        ('m_wt_1', 'ch_work', 'u_alice', 'human prompt', 'default', 1, NULL, NULL, NULL, '${t0}'),
        ('m_wt_2', 'ch_work', 'u_alice', 'agent reply', 'default', 2, 'srv:work-turn:turn-1', NULL, NULL, '${t1}'),
        ('m_wt_3', 'ch_work', 'u_alice', 'approval card', 'bot_creation_request', 3, NULL, NULL, NULL, '${t2}'),
        ('m_wt_4', 'ch_work', 'u_alice', 'embed-only work turn', 'default', 4, NULL, '[{"kind":"work_turn"}]', NULL, '${t3}'),
        ('m_wta_1', 'ch_work_arch', 'u_alice', 'archived reply', 'default', 1, 'srv:work-turn:turn-a', NULL, NULL, '${t1}'),
        ('m_wtn_1', 'ch_work_noreply', 'u_alice', 'NO_REPLY', 'default', 1, 'srv:work-turn:turn-n', NULL, NULL, '${t1}');

      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, archived, created_at) VALUES
        ('th_active', 'srv_1', 'Active post', 'thread', 'ch_forum', 'm_forum_1', 'u_alice', 0, '${t0}'),
        ('th_archived', 'srv_1', 'Archived post', 'thread', 'ch_forum', 'm_forum_2', 'u_alice', 0, '${t1}'),
        ('th_side', 'srv_1', 'Side thread', 'thread', 'ch_pub', 'm_pub_1', 'u_alice', 0, '${t0}');

      INSERT INTO community_message_tag (id, message_id, channel_id, tag)
      VALUES ('tag_arch', 'm_forum_2', 'ch_forum', 'archived');

      INSERT INTO community_message_seq (channel_id, next_seq) VALUES
        ('th_active', 2),
        ('th_archived', 1),
        ('th_side', 2);

      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('m_tha_1', 'th_active', 'u_alice', 'first', 'default', 1, '${t0}'),
        ('m_tha_2', 'th_active', 'u_bob', 'reply', 'default', 2, '${t2}'),
        ('m_tharch_1', 'th_archived', 'u_bob', 'archived reply', 'default', 1, '${t2}'),
        ('m_ths_1', 'th_side', 'u_alice', 'before carol', 'default', 1, '${t0}'),
        ('m_ths_2', 'th_side', 'u_bob', 'for carol', 'default', 2, '${t3}');

      -- Mentions on m_pub_1
      INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
        ('mn_1', 'm_pub_1', 'u_carol', 'mention', 0, '${t0}', 'ch_pub', 1),
        ('mn_2', 'm_pub_1', 'u_bob', 'mention', 0, '${t0}', 'ch_pub', 1),
        ('mn_3', 'm_pub_1', 'u_bob', 'reply', 0, '${t0}', 'ch_pub', 1);

      -- Memberships
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_dm_a', 'ch_dm', 'u_alice', 'access', 'added', '${t0}', 1),
        ('cm_dm_b', 'ch_dm', 'u_bob', 'access', 'added', '${t0}', 0),
        ('cm_gdm_a', 'ch_gdm', 'u_alice', 'access', 'added', '${t0}', 1),
        ('cm_gdm_b', 'ch_gdm', 'u_bob', 'access', 'added', '${t0}', 0),
        ('cm_gdm_c', 'ch_gdm', 'u_carol', 'access', 'added', '${t1}', 1),
        ('cm_gdm_c_n', 'ch_gdm', 'u_carol', 'notify', 'spoke', '2020-01-01T00:00:00.000Z', 1),
        ('cm_tha_a', 'th_active', 'u_alice', 'notify', 'spoke', '${t0}', 1),
        ('cm_tha_b', 'th_active', 'u_bob', 'notify', 'spoke', '${t0}', 0),
        ('cm_tha_c', 'th_active', 'u_carol', 'notify', 'spoke', '${t0}', 1),
        ('cm_tharch_a', 'th_archived', 'u_alice', 'notify', 'spoke', '${t1}', 1),
        ('cm_ths_a', 'th_side', 'u_alice', 'notify', 'spoke', '${t0}', 1),
        ('cm_ths_c', 'th_side', 'u_carol', 'notify', 'added', '${t2}', 1);

      -- Legacy read states
      INSERT INTO community_read_state_revision (user_id, revision, full_sync_revision)
      VALUES ('u_alice', 7, 2);
      INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq, revision) VALUES
        ('rs_pub_a', 'u_alice', 'ch_pub', '${t0}', 'm_pub_1', 1, 5),
        ('rs_dm_a', 'u_alice', 'ch_dm', '${t0}', 'm_dm_1', 1, 6),
        ('rs_dm_b', 'u_bob', 'ch_dm', '${t1}', 'm_dm_2', 2, 1),
        ('rs_tha_a', 'u_alice', 'th_active', '${t0}', 'm_tha_1', 1, 4),
        ('rs_tha_b', 'u_bob', 'th_active', '${t2}', 'm_tha_2', 2, 1),
        ('rs_wt_a', 'u_alice', 'ch_work', '${t0}', 'm_wt_1', 1, 7);

      -- Channel-level mute override on th_side for Alice, and parent-channel mute on ch_forum for Carol
      INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
        ('ns_1', 'u_alice', NULL, 'th_side', 'nothing'),
        ('ns_2', 'u_alice', 'srv_1', NULL, 'mentions'),
        ('ns_3', 'u_carol', NULL, 'ch_forum', 'nothing');
    `);

    // Run 0168 migration
    sqlite.exec(migration0168Sql);

    // 1. Verify community_channel last_seq & last_visible_seq
    const channels = sqlite
      .prepare("SELECT id, last_seq, last_visible_seq FROM community_channel ORDER BY id")
      .all();
    expect(channels).toEqual([
      { id: "ch_dm", last_seq: 3, last_visible_seq: 2 },
      { id: "ch_forum", last_seq: 2, last_visible_seq: 2 },
      { id: "ch_gdm", last_seq: 2, last_visible_seq: 2 },
      { id: "ch_pub", last_seq: 4, last_visible_seq: 1 }, // seq 2 soft-deleted, seq 3 system, seq 4 counter
      { id: "ch_work", last_seq: 4, last_visible_seq: 4 },
      { id: "ch_work_arch", last_seq: 1, last_visible_seq: 1 },
      { id: "ch_work_noreply", last_seq: 1, last_visible_seq: 1 },
      { id: "th_active", last_seq: 2, last_visible_seq: 2 },
      { id: "th_archived", last_seq: 1, last_visible_seq: 1 },
      { id: "th_side", last_seq: 2, last_visible_seq: 2 },
    ]);

    // P0-1 step 1b: community_message_seq.next_seq >= community_channel.last_seq guaranteed for all channels
    expect(
      sqlite.prepare("SELECT next_seq FROM community_message_seq WHERE channel_id = 'ch_work_noreply'").get(),
    ).toEqual({ next_seq: 1 });
    expect(
      sqlite.prepare("SELECT next_seq FROM community_message_seq WHERE channel_id = 'ch_work'").get(),
    ).toEqual({ next_seq: 4 });

    // 2. Verify community_message author_role (including embeds[0].kind='work_turn' fallback) & mention_ids_json
    const workMsgs = sqlite
      .prepare("SELECT id, author_role FROM community_message WHERE channel_id = 'ch_work' ORDER BY seq")
      .all();
    expect(workMsgs).toEqual([
      { id: "m_wt_1", author_role: "member" },
      { id: "m_wt_2", author_role: "work_agent" },
      { id: "m_wt_3", author_role: "work_agent" },
      { id: "m_wt_4", author_role: "work_agent" },
    ]);
    const pubMsg1 = sqlite
      .prepare("SELECT mention_ids_json FROM community_message WHERE id = 'm_pub_1'")
      .get() as { mention_ids_json: string | null };
    expect(pubMsg1.mention_ids_json).toBe('["u_bob","u_carol"]');

    // 3. Verify account_channel_cursor backfill
    const cursors = sqlite
      .prepare(`
        SELECT account_id, channel_id, participating, floor_seq, read_seq, read_message_id, has_unread, updated_rev
        FROM account_channel_cursor
        ORDER BY account_id, channel_id
      `)
      .all();

    const byKey = new Map(
      (cursors as Array<Record<string, unknown>>).map((row) => [
        `${row.account_id}:${row.channel_id}`,
        row,
      ]),
    );

    // Public channel: sparse (participating = 0, has_unread = 0)
    expect(byKey.get("u_alice:ch_pub")).toMatchObject({
      participating: 0,
      read_seq: 1,
      read_message_id: "m_pub_1",
      has_unread: 0,
    });
    // DM: Alice read seq 1, Bob sent seq 2 (seq 3 is system) -> Alice has_unread=1, Bob read seq 2 -> has_unread=0
    expect(byKey.get("u_alice:ch_dm")).toMatchObject({
      participating: 1,
      read_seq: 1,
      has_unread: 1,
    });
    expect(byKey.get("u_bob:ch_dm")).toMatchObject({
      participating: 1,
      read_seq: 2,
      has_unread: 0,
    });
    // Group DM: Carol joined at t1 (after m_gdm_1 at t0) -> floor_seq = 1, m_gdm_2 at t2 -> has_unread = 1
    expect(byKey.get("u_carol:ch_gdm")).toMatchObject({
      participating: 1,
      floor_seq: 1,
      read_seq: 0,
      has_unread: 1,
    });
    // Active forum post: Alice read 1, Bob wrote 2 -> has_unread = 1; Bob read 2 -> has_unread = 0; Carol muted parent ch_forum (still has_unread = 1 for passiveUnread discovery)
    expect(byKey.get("u_alice:th_active")).toMatchObject({ participating: 1, read_seq: 1, has_unread: 1 });
    expect(byKey.get("u_bob:th_active")).toMatchObject({ participating: 1, read_seq: 2, has_unread: 0 });
    expect(byKey.get("u_carol:th_active")).toMatchObject({ participating: 1, has_unread: 1 });
    // Archived forum post: opener tagged 'archived' -> has_unread = 0
    expect(byKey.get("u_alice:th_archived")).toMatchObject({ participating: 1, has_unread: 0 });
    // Muted side thread: Alice still has_unread = 1 for passiveUnread discovery; Carol joined at t2 (floor_seq=1) -> has_unread=1
    expect(byKey.get("u_alice:th_side")).toMatchObject({
      participating: 1,
      has_unread: 1,
    });
    expect(byKey.get("u_carol:th_side")).toMatchObject({
      participating: 1,
      floor_seq: 1,
      has_unread: 1,
    });
    // WorkThread: Alice read seq 1, work_agent wrote seq 2..4 -> has_unread = 1
    // Archived work_thread_meta & silent NO_REPLY work turn -> has_unread = 0!
    expect(byKey.get("u_alice:ch_work")).toMatchObject({
      participating: 1,
      read_seq: 1,
      has_unread: 1,
    });
    expect(byKey.get("u_alice:ch_work_arch")).toMatchObject({ participating: 1, has_unread: 0 });
    expect(byKey.get("u_alice:ch_work_noreply")).toMatchObject({ participating: 1, has_unread: 0 });

    // 4. Verify temporary N <-> N+1 rolling bridge triggers exist & community_message_seq was NOT dropped
    const cursorTriggers = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'account_channel_cursor' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(cursorTriggers.map((r) => r.name)).toEqual([
      "trg_bridge_cursor_to_read_state_ins",
      "trg_bridge_cursor_to_read_state_rewind",
      "trg_bridge_cursor_to_read_state_upd",
    ]);
    const seqTable = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'community_message_seq'")
      .get();
    expect(seqTable).toEqual({ name: "community_message_seq" });

    // 5. Verify idempotent re-run of backfill SQL produces identical state
    sqlite.exec(backfillOnlySql);
    const cursorsAfter = sqlite
      .prepare(`
        SELECT account_id, channel_id, participating, floor_seq, read_seq, read_message_id, has_unread, updated_rev
        FROM account_channel_cursor
        ORDER BY account_id, channel_id
      `)
      .all();
    expect(cursorsAfter).toEqual(cursors);

    // 6. Verify ON DELETE CASCADE on channel & user uses indexes (zero SCAN TABLE)
    const deleteChPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN DELETE FROM community_channel WHERE id = 'th_side'")
      .all() as Array<{ detail: string }>;
    expect(deleteChPlan.some((r) => /SCAN account_channel_cursor\b/i.test(r.detail))).toBe(false);
    sqlite.prepare("DELETE FROM community_channel WHERE id = 'th_side'").run();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM account_channel_cursor WHERE channel_id = 'th_side'").get(),
    ).toEqual({ n: 0 });
  });
});

import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { advanceCursor, appendMessage } from "../../src/community/kernel";
import { deleteThreadParticipantWithCreatorHandoff } from "../../src/db/queries/community/channel";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";
import { addThreadParticipant } from "../../src/db/queries/community/thread";
import { createMigratedDb } from "../helpers/migrated-db";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migration0172Sql = readFileSync(
  resolve(testDirectory, "../../../web/migrations/0172_drop_legacy_messaging_bridge.sql"),
  "utf8",
);

describe("0172 drop legacy messaging bridge migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("drops all 0168 bridge triggers, legacy read-state/notify-unread triggers, dead partial index, and retired tables while preserving live cursors and post-migration kernel writes", async () => {
    const setup = createMigratedDb({ throughMigration: "0171_community_page_interactive.sql" });
    sqlite = setup.sqlite;
    const { db } = setup;
    const t0 = "2026-12-23T00:00:00.000Z";
    const t1 = "2026-12-23T00:01:00.000Z";

    // Seed pre-0172 state across live tables AND legacy tables that 0172 drops.
    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator, isBot) VALUES
        ('u_alice', 'Alice', 'alice@test.dev', '${t0}', '${t0}', '0001', 0),
        ('u_bob', 'Bob', 'bob@test.dev', '${t0}', '${t0}', '0002', 0);

      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('srv_1', 'Alpha', '1000', 'u_alice', '${t0}');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_a', 'srv_1', 'u_alice', 'owner', '${t0}'),
        ('sm_b', 'srv_1', 'u_bob', 'member', '${t0}');

      INSERT INTO community_channel (id, server_id, name, type, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at) VALUES
        ('ch_text', 'srv_1', 'general', 'text', 'u_alice', 2, 2, 2, '${t1}', '${t0}'),
        ('ch_dm', NULL, NULL, 'dm', 'u_alice', 1, 1, 1, '${t0}', '${t0}');

      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES
        ('m_t1', 'u_alice', 'hello', '${t0}', 'ch_text', 1),
        ('m_t2', 'u_bob', 'world', '${t1}', 'ch_text', 2),
        ('m_dm1', 'u_alice', 'ping', '${t0}', 'ch_dm', 1);

      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
      VALUES ('th_side', 'srv_1', 'ch_text', 'm_t1', 'Side Thread', 'thread', 'u_alice', 1, 1, 1, '${t1}', '${t0}');

      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq)
      VALUES ('m_th1', 'u_alice', 'thread opener', '${t1}', 'th_side', 1);

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm_dm_a', 'ch_dm', 'u_alice', 'access', 'added', '${t0}'),
        ('cm_dm_b', 'ch_dm', 'u_bob', 'access', 'added', '${t0}'),
        ('cm_th_a', 'th_side', 'u_alice', 'notify', 'spoke', '${t0}');

      INSERT INTO community_read_state_revision (user_id, revision, full_sync_revision) VALUES
        ('u_alice', 4, 1),
        ('u_bob', 2, 0);

      INSERT OR REPLACE INTO account_channel_cursor
        (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES
        ('u_alice', 'ch_text', 0, 0, 1, 'm_t1', '${t0}', 0, 4),
        ('u_alice', 'ch_dm', 1, 0, 1, 'm_dm1', '${t0}', 0, 4),
        ('u_bob', 'ch_dm', 1, 0, 0, NULL, NULL, 1, 0),
        ('u_alice', 'th_side', 1, 0, 1, 'm_th1', '${t1}', 0, 4);

      INSERT OR REPLACE INTO community_message_seq (channel_id, next_seq) VALUES
        ('ch_text', 2),
        ('ch_dm', 1),
        ('th_side', 1);

      INSERT OR REPLACE INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq, revision)
      VALUES ('rs_legacy', 'u_alice', 'ch_text', '${t0}', 'm_t1', 1, 4);
    `);

    const cursorsBefore = sqlite
      .prepare(`
        SELECT account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev
        FROM account_channel_cursor
        ORDER BY account_id, channel_id
      `)
      .all();
    const revisionsBefore = sqlite
      .prepare("SELECT user_id, revision, full_sync_revision FROM community_read_state_revision ORDER BY user_id")
      .all();

    // Confirm legacy artifacts existed right before 0172.
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_bridge_%'").get() as { n: number }).n,
    ).toBe(15);

    // Apply 0172 and verify idempotent re-execution.
    sqlite.exec(migration0172Sql);
    sqlite.exec(migration0172Sql);

    // 1. Zero bridge or legacy read-state/notify-unread triggers remain.
    const retiredTriggers = sqlite
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'trigger'
          AND (name LIKE 'trg_bridge_%' OR name LIKE 'trg_notify_unread_%' OR name LIKE 'trg_read_state_%')
        ORDER BY name
      `)
      .all();
    expect(retiredTriggers).toEqual([]);

    // 2. Zero triggers remain on account_channel_cursor, community_message, or community_channel_member.
    const zeroTriggerTables = sqlite
      .prepare(`
        SELECT tbl_name, name FROM sqlite_master
        WHERE type = 'trigger'
          AND tbl_name IN ('account_channel_cursor', 'community_message', 'community_channel_member')
      `)
      .all();
    expect(zeroTriggerTables).toEqual([]);

    // 3. Retired tables & partial index are gone; live tables remain.
    const droppedTables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('community_message_seq', 'community_read_state')")
      .all();
    expect(droppedTables).toEqual([]);

    const droppedIndex = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_channel_member_user_notify_unread'")
      .get();
    expect(droppedIndex).toBeUndefined();

    const liveTables = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('account_channel_cursor', 'community_read_state_revision', 'community_channel_member') ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(liveTables).toEqual([
      "account_channel_cursor",
      "community_channel_member",
      "community_read_state_revision",
    ]);

    // 4. PRAGMA foreign_key_check & quick_check clean; live cursor + revision rows survived byte-for-byte.
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(sqlite.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);
    expect(
      sqlite
        .prepare(`
          SELECT account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev
          FROM account_channel_cursor
          ORDER BY account_id, channel_id
        `)
        .all(),
    ).toEqual(cursorsBefore);
    expect(
      sqlite.prepare("SELECT user_id, revision, full_sync_revision FROM community_read_state_revision ORDER BY user_id").all(),
    ).toEqual(revisionsBefore);

    // 5. Post-0172 kernel writes/reads/deletes work cleanly with 0 bridge/legacy triggers.
    await addThreadParticipant(db, { threadChannelId: "th_side", userId: "u_bob", source: "added" });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_bob' AND channel_id = 'th_side'").get(),
    ).toEqual({ participating: 1, floor_seq: 1, has_unread: 0 });

    const appended = await appendMessage(db, {
      channelId: "th_side",
      authorId: "u_alice",
      authorKind: "human",
      content: "Post-0172 reply",
    });
    expect(appended.kind).toBe("committed");
    if (appended.kind !== "committed") throw new Error("expected committed");
    expect(appended.message.seq).toBe(2);
    expect(sqlite.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'th_side'").get()).toEqual({
      last_seq: 2,
      last_visible_seq: 2,
    });
    expect(
      sqlite.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_bob' AND channel_id = 'th_side'").get(),
    ).toEqual({ has_unread: 1 });

    const adv = await advanceCursor(db, "u_bob", "th_side", 2, { actorKind: "human" });
    expect(adv.changed).toBe(true);
    expect(adv.hasUnread).toBe(false);
    expect(
      sqlite.prepare("SELECT read_seq, read_message_id, has_unread FROM account_channel_cursor WHERE account_id = 'u_bob' AND channel_id = 'th_side'").get(),
    ).toEqual({ read_seq: 2, read_message_id: appended.message.id, has_unread: 0 });

    const del = await softDeleteMessage(db, { messageId: appended.message.id, channelId: "th_side" });
    expect(del.deleted).toBe(true);
    expect(sqlite.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'th_side'").get()).toEqual({
      last_seq: 2,
      last_visible_seq: 1,
    });

    await deleteThreadParticipantWithCreatorHandoff(db, "th_side", "u_bob");
    expect(
      sqlite.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'u_bob' AND channel_id = 'th_side'").get(),
    ).toEqual({ participating: 0, has_unread: 0 });

    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });
});

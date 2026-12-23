import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { advanceCursor, appendMessage } from "../../src/community/kernel";
import { deleteAccountRows, getAccountDeletionSnapshot } from "../../src/db/queries/account-deletion";
import { createChannelMember, deleteThreadParticipantWithCreatorHandoff } from "../../src/db/queries/community/channel";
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

    // 6. Rolling-deploy compatibility: v0.1.114 raw INSERT writing community_channel_member.has_unread still succeeds.
    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
      VALUES ('cm_compat_v114', 'th_side', 'u_bob', 'access', 'added', '${t1}', 1);
    `);
    expect(
      sqlite.prepare("SELECT id, has_unread FROM community_channel_member WHERE id = 'cm_compat_v114'").get(),
    ).toEqual({ id: "cm_compat_v114", has_unread: 1 });

    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("sets floor_seq = MAX(last_seq - 1, 0) for mention joins and re-entry in both addThreadParticipant and createChannelMember post-0172", async () => {
    const setup = createMigratedDb();
    sqlite = setup.sqlite;
    const { db } = setup;
    const t0 = "2026-12-23T00:00:00.000Z";

    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator, isBot) VALUES
        ('u_owner', 'Owner', 'owner@test.dev', '${t0}', '${t0}', '0001', 0),
        ('u_first_th', 'FirstTh', 'fth@test.dev', '${t0}', '${t0}', '0002', 0),
        ('u_first_ch', 'FirstCh', 'fch@test.dev', '${t0}', '${t0}', '0003', 0),
        ('u_reenter_th', 'ReTh', 'rth@test.dev', '${t0}', '${t0}', '0004', 0),
        ('u_reenter_ch', 'ReCh', 'rch@test.dev', '${t0}', '${t0}', '0005', 0);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('srv_m', 'MentionSrv', '1000', 'u_owner', '${t0}');
      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('ch_root', 'srv_m', 'general', 'text', 'u_owner', '${t0}');
      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq)
      VALUES ('m_root', 'u_owner', 'root', '${t0}', 'ch_root', 1);
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at)
      VALUES ('th_m', 'srv_m', 'ch_root', 'm_root', 'Deep Thread', 'thread', 'u_owner', '${t0}');
    `);

    for (let i = 1; i <= 4; i += 1) {
      await appendMessage(db, {
        channelId: "th_m",
        authorId: "u_owner",
        authorKind: "human",
        content: `thread message ${i}`,
      });
    }

    // Seed participating = 0 cursors for re-entry users (e.g. previously left or read without joining).
    sqlite.exec(`
      INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev) VALUES
        ('u_reenter_th', 'th_m', 0, 1, 1, 0, 0),
        ('u_reenter_ch', 'th_m', 0, 0, 2, 0, 0);
    `);

    // First-time mention joins via BOTH addThreadParticipant and createChannelMember -> floor_seq = 4 - 1 = 3, has_unread = 1.
    await addThreadParticipant(db, { threadChannelId: "th_m", userId: "u_first_th", source: "mention" });
    await createChannelMember(db, { channelId: "th_m", userId: "u_first_ch", relation: "notify", source: "mention" });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_first_th' AND channel_id = 'th_m'").get(),
    ).toEqual({ participating: 1, floor_seq: 3, has_unread: 1 });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_first_ch' AND channel_id = 'th_m'").get(),
    ).toEqual({ participating: 1, floor_seq: 3, has_unread: 1 });

    // Re-entry (participating = 0 -> 1) via BOTH paths -> floor_seq advances monotonically to 3, has_unread = 1.
    await addThreadParticipant(db, { threadChannelId: "th_m", userId: "u_reenter_th", source: "mention" });
    await createChannelMember(db, { channelId: "th_m", userId: "u_reenter_ch", relation: "notify", source: "mention" });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_reenter_th' AND channel_id = 'th_m'").get(),
    ).toEqual({ participating: 1, floor_seq: 3, has_unread: 1 });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_reenter_ch' AND channel_id = 'th_m'").get(),
    ).toEqual({ participating: 1, floor_seq: 3, has_unread: 1 });

    // Already-participating row preserves its lower floor_seq when mentioned again at a higher head.
    await appendMessage(db, { channelId: "th_m", authorId: "u_owner", authorKind: "human", content: "msg 5" });
    await addThreadParticipant(db, { threadChannelId: "th_m", userId: "u_first_th", source: "mention" });
    expect(
      sqlite.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_first_th' AND channel_id = 'th_m'").get(),
    ).toEqual({ participating: 1, floor_seq: 3, has_unread: 1 });
  });

  it("account deletion clears has_unread only when the deleted user authored all remaining unread messages", async () => {
    const setup = createMigratedDb();
    sqlite = setup.sqlite;
    const { db } = setup;
    const t0 = "2026-12-23T00:00:00.000Z";

    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator, isBot) VALUES
        ('u_alice', 'Alice', 'alice@del.test', '${t0}', '${t0}', '0001', 0),
        ('u_bob', 'Bob', 'bob@del.test', '${t0}', '${t0}', '0002', 0),
        ('u_carol', 'Carol', 'carol@del.test', '${t0}', '${t0}', '0003', 0);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('srv_d', 'DelSrv', '1000', 'u_alice', '${t0}');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_da', 'srv_d', 'u_alice', 'owner', '${t0}'),
        ('sm_db', 'srv_d', 'u_bob', 'member', '${t0}'),
        ('sm_dc', 'srv_d', 'u_carol', 'member', '${t0}');
      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('ch_d', 'srv_d', 'general', 'text', 'u_alice', '${t0}');
      INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES
        ('m_d_root_1', 'u_alice', 'root 1', '${t0}', 'ch_d', 1),
        ('m_d_root_2', 'u_alice', 'root 2', '${t0}', 'ch_d', 2);
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at) VALUES
        ('th_bob_tail', 'srv_d', 'ch_d', 'm_d_root_1', 'Bob Tail', 'thread', 'u_alice', '${t0}'),
        ('th_carol_tail', 'srv_d', 'ch_d', 'm_d_root_2', 'Carol Tail', 'thread', 'u_alice', '${t0}');
      INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev) VALUES
        ('u_alice', 'th_bob_tail', 1, 0, 0, 0, 0),
        ('u_alice', 'th_carol_tail', 1, 0, 0, 0, 0);
    `);

    // Thread 1: Alice reads seq 1; Bob authors sole unread tail seq 2 -> deleting Bob must clear Alice has_unread -> 0.
    await appendMessage(db, { channelId: "th_bob_tail", authorId: "u_alice", authorKind: "human", content: "opening" });
    await appendMessage(db, { channelId: "th_bob_tail", authorId: "u_bob", authorKind: "human", content: "bob tail" });

    // Thread 2: Alice reads seq 1; Bob authors seq 2, Carol authors surviving tail seq 3 -> deleting Bob must keep Alice has_unread = 1.
    await appendMessage(db, { channelId: "th_carol_tail", authorId: "u_alice", authorKind: "human", content: "opening" });
    await appendMessage(db, { channelId: "th_carol_tail", authorId: "u_bob", authorKind: "human", content: "bob mid" });
    await appendMessage(db, { channelId: "th_carol_tail", authorId: "u_carol", authorKind: "human", content: "carol tail" });

    expect(sqlite.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_alice' AND channel_id = 'th_bob_tail'").get()).toEqual({ has_unread: 1 });
    expect(sqlite.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_alice' AND channel_id = 'th_carol_tail'").get()).toEqual({ has_unread: 1 });

    const snapshot = await getAccountDeletionSnapshot(db, "u_bob");
    expect(snapshot).not.toBeNull();
    await deleteAccountRows(db, snapshot!);

    expect(sqlite.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_alice' AND channel_id = 'th_bob_tail'").get()).toEqual({ has_unread: 0 });
    expect(sqlite.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_alice' AND channel_id = 'th_carol_tail'").get()).toEqual({ has_unread: 1 });
  });
});

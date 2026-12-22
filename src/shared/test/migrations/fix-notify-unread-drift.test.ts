import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { createMessage } from "../../src/db/queries/community/message";
import { advanceCursor } from "../../src/community/kernel";
import { buildParticipatingUnreadCandidateThreadsQuery } from "../../src/db/queries/community/inbox-unread-helpers";
import { deleteAccountRows, getAccountDeletionSnapshot } from "../../src/db/queries/account-deletion";
import { createMigratedDb } from "../helpers/migrated-db";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migration0144Path = resolve(
  testDirectory,
  "../../../web/migrations/0144_fix_notify_unread_drift.sql",
);

describe("0144 notify unread drift migration and triggers", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("backfills stuck has_unread rows on empty and tail-deleted threads and is idempotent", () => {
    const setup = createMigratedDb({ throughMigration: "0152_community_message_deleted_at.sql" });
    sqlite = setup.sqlite;
    const t0 = "2026-06-01T00:00:00.000Z";
    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator) VALUES
        ('u1', 'Alice', 'a@test.dev', '${t0}', '${t0}', '0001'),
        ('u2', 'Bob', 'b@test.dev', '${t0}', '${t0}', '0002');
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('s1', 'Srv', '1000', 'u1', '${t0}');
      INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
        ('p1', 's1', 'general', 'text', '${t0}'),
        ('th_empty', 's1', 'empty', 'thread', '${t0}'),
        ('th_tail_deleted', 's1', 'tail', 'thread', '${t0}'),
        ('th_real_unread', 's1', 'unread', 'thread', '${t0}');
      UPDATE community_channel SET parent_channel_id = 'p1' WHERE id IN ('th_empty', 'th_tail_deleted', 'th_real_unread');
      INSERT INTO community_message_seq (channel_id, next_seq) VALUES
        ('th_tail_deleted', 2),
        ('th_real_unread', 2);
      INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
        ('m_t1', 'th_tail_deleted', 'u2', 'surviving', 1, '${t0}'),
        ('m_r1', 'th_real_unread', 'u2', 'first', 1, '${t0}'),
        ('m_r2', 'th_real_unread', 'u2', 'second', 2, '${t0}');
      INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq) VALUES
        ('rs_tail', 'u1', 'th_tail_deleted', '${t0}', 'm_t1', 1),
        ('rs_real', 'u1', 'th_real_unread', '${t0}', 'm_r1', 1);
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_empty', 'th_empty', 'u1', 'notify', 'spoke', '${t0}', 1),
        ('cm_tail', 'th_tail_deleted', 'u1', 'notify', 'spoke', '${t0}', 1),
        ('cm_real', 'th_real_unread', 'u1', 'notify', 'spoke', '${t0}', 0);
      -- Simulate pre-0144 corrupted state directly.
      UPDATE community_channel_member SET has_unread = 1 WHERE id IN ('cm_empty', 'cm_tail');
      UPDATE community_channel_member SET has_unread = 0 WHERE id = 'cm_real';
    `);

    const migrationSql = readFileSync(migration0144Path, "utf8");
    sqlite.exec(migrationSql);

    const expected = [
      { id: "cm_empty", has_unread: 0 },
      { id: "cm_real", has_unread: 1 },
      { id: "cm_tail", has_unread: 0 },
    ];
    expect(
      sqlite.prepare("SELECT id, has_unread FROM community_channel_member ORDER BY id").all(),
    ).toEqual(expected);

    // Idempotent re-run.
    sqlite.exec(migrationSql);
    expect(
      sqlite.prepare("SELECT id, has_unread FROM community_channel_member ORDER BY id").all(),
    ).toEqual(expected);
  });

  it("keeps empty forum threads at has_unread = 0 and clears has_unread on tail delete, account deletion, and empty read-state delete", async () => {
    const { db, sqlite: migrated } = createMigratedDb();
    sqlite = migrated;
    const t0 = "2026-06-01T00:00:00.000Z";
    await db.insert(user).values([
      { id: "u_owner", name: "Alice", email: "alice@test.dev", discriminator: "0001" },
      { id: "u_leaver", name: "Bob", email: "bob@test.dev", discriminator: "0002" },
    ]).run();
    await db.insert(communityServer).values({
      id: "srv_1",
      name: "Ops",
      discriminator: "1000",
      ownerId: "u_owner",
      createdAt: t0,
    }).run();
    await db.insert(communityServerMember).values([
      { id: "sm_1", serverId: "srv_1", userId: "u_owner", role: "owner", joinedAt: t0 },
      { id: "sm_2", serverId: "srv_1", userId: "u_leaver", role: "member", joinedAt: t0 },
    ]).run();
    await db.insert(communityChannel).values({
      id: "ch_forum",
      serverId: "srv_1",
      name: "bugs",
      type: "forum",
      position: 0,
      archived: 0,
      createdAt: t0,
    }).run();

    const readHasUnread = (userId: string, channelId: string): number | undefined => {
      const row = migrated
        .prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = ? AND channel_id = ? AND participating = 1")
        .get(userId, channelId) as { has_unread: number } | undefined;
      return row?.has_unread;
    };

    // F5: Brand-new forum post creates an empty child thread; author's participating cursor starts at has_unread = 0.
    await createMessage(db, {
      channelId: "ch_forum",
      authorId: "u_owner",
      authorKind: "human",
      content: "Forum post title",
      forumThread: { id: "th_post", serverId: "srv_1", name: "Forum post title" },
    });
    expect(readHasUnread("u_owner", "th_post")).toBe(0);
    expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_owner", ["ch_forum"])).toEqual([]);

    // Adding another notify participant to an empty thread also lands at has_unread = 0.
    await db.insert(communityChannelMember).values({
      id: "cm_leaver",
      channelId: "th_post",
      userId: "u_leaver",
      relation: "notify",
      source: "added",
    }).run();
    await db.insert(accountChannelCursor).values({
      accountId: "u_leaver",
      channelId: "th_post",
      participating: 1,
      floorSeq: 0,
      readSeq: 0,
      hasUnread: 0,
      updatedRev: 0,
    }).onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: { participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
    }).run();
    expect(readHasUnread("u_leaver", "th_post")).toBe(0);

    // Alice posts seq 1; Bob posts tail seq 2 -> Alice has unread (seq 2 > read_seq 1).
    await createMessage(db, {
      channelId: "th_post",
      authorId: "u_owner",
      authorKind: "human",
      content: "Opening body",
    });
    expect(readHasUnread("u_owner", "th_post")).toBe(0);
    expect(readHasUnread("u_leaver", "th_post")).toBe(1);

    await createMessage(db, {
      channelId: "th_post",
      authorId: "u_leaver",
      authorKind: "human",
      content: "Tail reply from Bob",
    });
    expect(readHasUnread("u_owner", "th_post")).toBe(1);
    expect((await buildParticipatingUnreadCandidateThreadsQuery(db, "u_owner", ["ch_forum"])).map((t) => t.id))
      .toEqual(["th_post"]);

    // F1: Bob deletes his account (tail seq 2 deleted, community_channel.last_seq stays 2, last_visible_seq drops to 1).
    // Alice already read seq 1, so has_unread must clear 1 -> 0 immediately.
    const snapshot = await getAccountDeletionSnapshot(db, "u_leaver");
    expect(snapshot).not.toBeNull();
    await deleteAccountRows(db, snapshot!);
    expect(migrated.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'th_post'").get())
      .toEqual({ last_seq: 2, last_visible_seq: 1 });
    expect(readHasUnread("u_owner", "th_post")).toBe(0);
    expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_owner", ["ch_forum"])).toEqual([]);

    // Re-reading at surviving seq 1 must keep has_unread = 0 (never stuck on last_seq = 2).
    await advanceCursor(db, "u_owner", "th_post", 1, { actorKind: "bot" });
    expect(readHasUnread("u_owner", "th_post")).toBe(0);

    // Deleting the last surviving message on the emptied thread keeps has_unread = 0.
    migrated.prepare("DELETE FROM community_message WHERE channel_id = 'th_post'").run();
    migrated.prepare("UPDATE community_channel SET last_visible_seq = 0 WHERE id = 'th_post'").run();
    expect(readHasUnread("u_owner", "th_post")).toBe(0);
    expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_owner", ["ch_forum"])).toEqual([]);
  });
});

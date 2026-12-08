import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import * as accountDeletionQueries from "../../src/db/queries/account-deletion";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as inboxQueries from "../../src/db/queries/community/inbox";
import * as memberQueries from "../../src/db/queries/community/member";
import * as messageQueries from "../../src/db/queries/community/message";
import * as readStateQueries from "../../src/db/queries/community/read-state";
import * as serverQueries from "../../src/db/queries/community/server";

function getHasUnread(sqlite: ReturnType<typeof createMigratedDb>["sqlite"], channelId: string, userId: string): number {
  const row = sqlite
    .prepare(
      `SELECT has_unread FROM community_channel_member
       WHERE channel_id = ? AND user_id = ? AND relation = 'notify'`,
    )
    .get(channelId, userId) as { has_unread: number } | undefined;
  if (!row) {
    throw new Error(`Missing notify row for channel=${channelId} user=${userId}`);
  }
  return row.has_unread;
}

describe("Suite 4: Thread has_unread & account deletion round-trip (real migrated SQLite)", () => {
  it("keeps empty forum threads at has_unread = 0, clears phantom unread when deleteAccountRows deletes the tail reply, and settles unread at the surviving tail", async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator) VALUES
          ('u_author', 'Author', 'author@example.test', 1, '2026-01-01', '2026-01-01', 0, '1001'),
          ('u_reader', 'Reader', 'reader@example.test', 1, '2026-01-01', '2026-01-01', 0, '1002'),
          ('u_leaver', 'Leaver', 'leaver@example.test', 1, '2026-01-01', '2026-01-01', 0, '1003');
      `);

      const { server } = await serverQueries.createServer(db, {
        name: "RoundTrip Server",
        ownerId: "u_author",
      });
      await memberQueries.addMember(db, { serverId: server.id, userId: "u_reader" });
      await memberQueries.addMember(db, { serverId: server.id, userId: "u_leaver" });

      const forum = await channelQueries.createChannel(db, {
        serverId: server.id,
        name: "forum",
        type: "forum",
      });

      // 1. Create a forum post -> auto-creates an empty forum thread with author's notify row.
      const threadId = "th_roundtrip_1";
      await messageQueries.createMessage(db, {
        channelId: forum.id,
        authorId: "u_author",
        content: "Forum post title",
        forumThread: {
          id: threadId,
          serverId: server.id,
          name: "Forum post title",
        },
      });

      // Empty forum thread MUST have has_unread = 0 and MUST NOT appear as an unread candidate.
      expect(getHasUnread(sqlite, threadId!, "u_author")).toBe(0);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_author", [forum.id]),
      ).toEqual([]);

      // 2. Author posts reply seq=1; reader joins thread (notify) and marks read at seq=1.
      const reply1 = await messageQueries.createMessage(db, {
        channelId: threadId!,
        authorId: "u_author",
        content: "First surviving reply",
      });
      expect(reply1.seq).toBe(1);

      await channelQueries.createChannelMember(db, {
        channelId: threadId!,
        userId: "u_reader",
        relation: "notify",
      });
      await channelQueries.createChannelMember(db, {
        channelId: threadId!,
        userId: "u_leaver",
        relation: "notify",
      });
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(1);

      await readStateQueries.bumpReadCursor(db, "u_author", { channelId: threadId! }, 1);
      await readStateQueries.bumpReadCursor(db, "u_reader", { channelId: threadId! }, 1);
      expect(getHasUnread(sqlite, threadId!, "u_author")).toBe(0);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(0);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id]),
      ).toEqual([]);

      // 3. u_leaver posts tail reply seq=2 -> both author and reader become unread.
      const reply2 = await messageQueries.createMessage(db, {
        channelId: threadId!,
        authorId: "u_leaver",
        content: "Tail reply soon deleted by account deletion",
      });
      expect(reply2.seq).toBe(2);
      expect(getHasUnread(sqlite, threadId!, "u_author")).toBe(1);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(1);
      expect(
        (await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id])).map((t) => t.id),
      ).toEqual([threadId]);

      // 4. u_leaver deletes their account via deleteAccountRows -> deletes seq=2 while next_seq stays at 3.
      // Migration 0144's AFTER DELETE ON community_message trigger must immediately clear has_unread -> 0
      // because no surviving message has seq > last_read_seq (1).
      const snapshot = await accountDeletionQueries.getAccountDeletionSnapshot(db, "u_leaver");
      expect(snapshot).not.toBeNull();
      const deleted = await accountDeletionQueries.deleteAccountRows(db, snapshot!);
      expect(deleted.deleted).toBe(true);

      expect(getHasUnread(sqlite, threadId!, "u_author")).toBe(0);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(0);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_author", [forum.id]),
      ).toEqual([]);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id]),
      ).toEqual([]);

      // 5. Simulate an unread participant whose read state is missing/behind surviving seq=1 while
      // next_seq is still ahead (3). Reading the surviving tail (seq=1) via bumpReadCursor must
      // settle has_unread -> 0 instead of remaining stuck at 1 against next_seq=3.
      sqlite
        .prepare("DELETE FROM community_read_state WHERE user_id = ? AND channel_id = ?")
        .run("u_reader", threadId!);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(1);
      expect(
        (await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id])).map((t) => t.id),
      ).toEqual([threadId]);

      await readStateQueries.bumpReadCursor(db, "u_reader", { channelId: threadId! }, 1);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(0);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id]),
      ).toEqual([]);

      // 6. Deleting the last surviving message empties the thread; deleting read_state afterwards
      // must keep has_unread = 0 (trg_notify_unread_on_read_delete EXISTS guard).
      sqlite.prepare("DELETE FROM community_message WHERE id = ?").run(reply1.id);
      sqlite
        .prepare("DELETE FROM community_read_state WHERE user_id = ? AND channel_id = ?")
        .run("u_reader", threadId!);
      expect(getHasUnread(sqlite, threadId!, "u_reader")).toBe(0);
      expect(
        await inboxQueries.listParticipatingUnreadCandidateThreads(db, "u_reader", [forum.id]),
      ).toEqual([]);

      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});

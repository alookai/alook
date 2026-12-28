import { describe, it, expect, vi } from "vitest";
import { advanceCursor, markManyKernelCursorsBuilder } from "../../src/community/kernel";
import * as readStateQueries from "../../src/db/queries/community/read-state";
import { accountChannelCursor, communityChannel, communityMessage } from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

const markReadToMessageWithRevision = async (
  db: Parameters<typeof advanceCursor>[0],
  data: { userId: string; channelId: string; message: { id: string; channelId: string; createdAt: string; seq: number } },
) => {
  const res = await advanceCursor(db, data.userId, data.channelId, data.message.seq, {
    actorKind: "human",
    expectedMessageId: data.message.id,
  });
  return { count: res.advanced ? 1 : 0, changed: res.changed, revision: res.revision };
};
const bumpReadCursor = async (
  db: Parameters<typeof advanceCursor>[0],
  userId: string,
  target: { channelId: string },
  seq: number,
) => {
  const res = await advanceCursor(db, userId, target.channelId, seq, { actorKind: "bot" });
  return res.found ? { id: res.readMessageId ?? "", createdAt: res.readAt ?? "", seq: res.readSeq } : null;
};

// `markReadToMessageBuilder` is the canonical channel/DM read-state upsert
// under the invariant unification (plan #4). It's used both stand-alone (DM
// / thread routes via the `markReadToMessage` sibling) and inside
// `db.batch([...])` on the channel read route. These tests pin the shape and
// the invariant — actual SQL behaviour is exercised in D1 integration runs.

function createInsertBuilderMock() {
  const chain: any = {};
  chain.select = vi.fn(() => chain);
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.insert = vi.fn(() => chain);
  chain.values = vi.fn(() => chain);
  // Sentinel returned instead of a Promise — mimics Drizzle's builder shape.
  chain.onConflictDoUpdate = vi.fn(() => ({ __builder: "insert-onconflict" }));
  return chain;
}

describe("markReadToMessageWithRevision", () => {
  it("batches one exact canonical message boundary with its account revision", async () => {
    const db = makeMassMarkDbMock(12);
    const message = {
      id: "getting-ready",
      channelId: "public-1",
      createdAt: "2026-09-07T06:00:00.000Z",
      seq: 4,
    };

    await expect(markReadToMessageWithRevision(db, {
      userId: "owner-1",
      channelId: "public-1",
      message,
    })).resolves.toEqual({ count: 1, changed: true, revision: 12 });

    expect(db.batch).toHaveBeenCalledOnce();
    expect(db.batch.mock.calls[0]![0]).toHaveLength(6);
  });
});

describe("getAccountReadStateSnapshot", () => {
  it("keeps revision and rows aligned when a mutation races the snapshot", async () => {
    const builders = [
      { kind: "revision" },
      { kind: "rows" },
    ];
    let selectIndex = 0;
    let state = {
      revision: 4,
      readStates: [{
        channelId: "c1",
        lastReadMessageId: "m2",
        lastReadAt: "2026-08-24T00:00:02.000Z",
        lastReadSeq: 2,
      }],
    };
    const db: any = {
      select: vi.fn(() => {
        const builder: any = builders[selectIndex++];
        builder.from = vi.fn(() => builder);
        builder.where = vi.fn(() => builder);
        builder.limit = vi.fn(() => builder);
        return builder;
      }),
      batch: vi.fn(async () => {
        const captured = structuredClone(state);
        state = {
          revision: 5,
          readStates: [{
            channelId: "c1",
            lastReadMessageId: "m3",
            lastReadAt: "2026-08-24T00:00:03.000Z",
          lastReadSeq: 3,
        }],
        };
        return [
          [{ revision: captured.revision }],
          captured.readStates,
        ];
      }),
    };

    await expect(readStateQueries.getAccountReadStateSnapshot(db, "u1")).resolves.toEqual({
      revision: 4,
      readStates: [{
        channelId: "c1",
        lastReadMessageId: "m2",
        lastReadAt: "2026-08-24T00:00:02.000Z",
        lastReadSeq: 2,
      }],
    });
    expect(db.batch).toHaveBeenCalledOnce();
    expect(db.batch.mock.calls[0]![0]).toEqual(builders);
  });
});

it("persists scoped read cursors and revisions on the migrated schema", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    const userId = "reader";
    const channelId = "channel-a";
    const channelB = "channel-b";
    const first = { id: "first", channelId, createdAt: "2026-09-07T06:00:00Z", seq: 2 };
    const latest = { id: "latest", channelId, createdAt: "2026-09-07T06:01:00Z", seq: 7 };
    const other = { id: "other", channelId: channelB, createdAt: first.createdAt, seq: 3 };
    await db.insert(user).values([
      { id: userId, email: "reader@example.test", name: "Reader" },
      { id: "neighbor", email: "neighbor@example.test", name: "Neighbor" },
    ]).run();
    await db.insert(communityChannel).values([channelId, channelB, "empty", "neighbor-channel"].map(id => ({ id, type: "text" }))).run();
    await db.insert(communityMessage).values([first, latest, other].map(message => ({ ...message, authorId: "neighbor" }))).run();
    await db.insert(accountChannelCursor).values({
      accountId: "neighbor", channelId: "neighbor-channel", participating: 0, floorSeq: 0, readSeq: 0, readMessageId: "neighbor-msg", readAt: first.createdAt, hasUnread: 0, updatedRev: 0,
    }).run();

    await expect(markReadToMessageWithRevision(db, {
      userId, channelId, message: { ...first, id: "missing" },
    })).resolves.toEqual({ count: 0, changed: false, revision: 0 });
    await expect(readStateQueries.getAccountReadStateSnapshot(db, userId)).resolves.toEqual({ revision: 0, readStates: [] });
    const markFirst = () => markReadToMessageWithRevision(db, { userId, channelId, message: first });
    await expect(markFirst()).resolves.toEqual({ count: 1, changed: true, revision: 1 });
    await expect(markFirst()).resolves.toEqual({ count: 0, changed: false, revision: 1 });

    const markAll = () => readStateQueries.markAllServerChannelsRead(db, userId, [channelId, channelB, "empty"]);
    await expect(markAll()).resolves.toEqual({ count: 2, changed: true, revision: 2 });
    await expect(markAll()).resolves.toEqual({ count: 2, changed: false, revision: 2 });

    const next = { ...other, id: "next", seq: 4 };
    await db.insert(communityMessage).values({ ...next, authorId: "neighbor" }).run();
    const expectedCursor = { id: next.id, createdAt: next.createdAt, seq: next.seq };
    await expect(bumpReadCursor(db, userId, { channelId: channelB }, next.seq)).resolves.toEqual(expectedCursor);
    await expect(bumpReadCursor(db, userId, { channelId: channelB }, other.seq)).resolves.toEqual(expectedCursor);
    const account = await readStateQueries.getAccountReadStateSnapshot(db, userId);
    expect(account.revision).toBe(2);
    expect([...account.readStates].sort((a, b) => a.channelId.localeCompare(b.channelId))).toEqual([
      { channelId, lastReadMessageId: latest.id, lastReadAt: latest.createdAt, lastReadSeq: latest.seq },
      { channelId: channelB, lastReadMessageId: next.id, lastReadAt: next.createdAt, lastReadSeq: next.seq },
    ]);
  } finally {
    sqlite.close();
  }
});

it("marks 600 channels read in bounded set-based statements while skipping already-read channels", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    const userId = "reader_mass";
    await db.insert(user).values([
      { id: userId, email: "reader-mass@example.test", name: "ReaderMass" },
      { id: "sender_mass", email: "sender-mass@example.test", name: "SenderMass" },
    ]).run();

    const totalChannels = 600;
    const channelIds = Array.from({ length: totalChannels }, (_, i) => `mass_ch_${String(i).padStart(3, "0")}`);
    sqlite.transaction(() => {
      const insertCh = sqlite.prepare("INSERT INTO community_channel (id, type, created_at) VALUES (?, 'text', '2026-09-01T00:00:00Z')");
      const insertMsg = sqlite.prepare("INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES (?, 'sender_mass', ?, ?, 'hi', ?)");
      const insertRs = sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)");
      for (let i = 0; i < totalChannels; i++) {
        const chId = channelIds[i]!;
        insertCh.run(chId);
        const msgId = `msg_${i}`;
        const ts = `2026-09-07T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`;
        insertMsg.run(msgId, chId, 5, ts);
        // First 550 channels are already read at seq 5; last 50 are unread.
        if (i < 550) {
          insertRs.run(userId, chId, 5, msgId, ts);
        }
      }
    })();

    const batchSpy = vi.spyOn(db, "batch");
    const first = await readStateQueries.markAllServerChannelsRead(db, userId, channelIds);
    expect(first).toEqual({ count: 600, changed: true, revision: 1 });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    // 600 targets chunked at 250 = 3 account_channel_cursor statements + 2 revision statements = 5 total.
    expect(batchSpy.mock.calls[0]![0]).toHaveLength(5);

    const storedCount = (sqlite.prepare("SELECT COUNT(*) AS cnt FROM account_channel_cursor WHERE account_id = ? AND read_seq = 5").get(userId) as { cnt: number }).cnt;
    expect(storedCount).toBe(600);

    // Re-running when all 600 channels are already read produces changed: false and leaves revision untouched.
    const second = await readStateQueries.markAllServerChannelsRead(db, userId, channelIds);
    expect(second).toEqual({ count: 600, changed: false, revision: 1 });
  } finally {
    sqlite.close();
  }
});

describe("markManyKernelCursorsBuilder — channel branch", () => {
  it("returns a builder synchronously (no await, no Promise) so it composes into db.batch", () => {
    const db = createInsertBuilderMock();
    const result = markManyKernelCursorsBuilder(db, "u_1", [
      { id: "m_42", channelId: "c_1", createdAt: "2026-07-03T00:00:00Z", seq: 42 },
    ]);
    expect(result).toBeDefined();
    expect(result).not.toBeInstanceOf(Promise);
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(db.onConflictDoUpdate).toHaveBeenCalledTimes(1);
  });

  it("targets the (accountId, channelId) primary key with monotone readSeq guard", () => {
    const db = createInsertBuilderMock();
    markManyKernelCursorsBuilder(db, "u_1", [
      { id: "m_42", channelId: "c_1", createdAt: "2026-07-03T00:00:00Z", seq: 42 },
    ]);
    const conflictArg = db.onConflictDoUpdate.mock.calls[0][0];
    expect(conflictArg.target).toEqual([
      accountChannelCursor.accountId,
      accountChannelCursor.channelId,
    ]);
    expect(conflictArg.setWhere).toBeDefined();
    expect(conflictArg.targetWhere).toBeUndefined();
  });
});

describe("markManyKernelCursorsBuilder — DM is a channel", () => {
  it("a DM channel read-state write uses the same (accountId, channelId) upsert", () => {
    const db = createInsertBuilderMock();
    markManyKernelCursorsBuilder(db, "u_1", [
      { id: "m_9", channelId: "dm_ch_1", createdAt: "2026-07-04T00:00:00Z", seq: 9 },
    ]);
    const conflictArg = db.onConflictDoUpdate.mock.calls[0][0];
    expect(conflictArg.target).toEqual([
      accountChannelCursor.accountId,
      accountChannelCursor.channelId,
    ]);
    expect(conflictArg.setWhere).toBeDefined();
  });
});

// ── markAllServerChannelsRead ─────────────────────────────────────────────
//
// The mass mark-read path is the most invariant-critical write on the file:
// pre-refactor it would insert `lastReadMessageId = null` rows on every
// channel it touched. Post-refactor it must (a) skip empty channels, (b)
// align every row it writes to that channel's latest message, and (c)
// return the count of channels that got a write (not the reachable-channel
// count).

function makeMassMarkDbMock(revision = 7) {
  const inserts: any[] = [];
  const conflicts: any[] = [];
  const deletes: any[] = [];
  const db: any = {
    insert: vi.fn(() => {
      const chain: any = {};
      chain.values = vi.fn((value: any) => {
        inserts.push(value);
        return chain;
      });
      chain.onConflictDoUpdate = vi.fn((value: any) => {
        conflicts.push(value);
        return chain;
      });
      chain.select = vi.fn(() => chain);
      chain.returning = vi.fn(() => chain);
      return chain;
    }),
    select: vi.fn(() => {
      const chain: any = { __snapshot: true };
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.limit = vi.fn(() => chain);
      chain.then = (resolve: (value: unknown) => unknown) => resolve([{ revision }]);
      return chain;
    }),
    update: vi.fn(() => {
      const chain: any = {};
      chain.set = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.returning = vi.fn(() => chain);
      return chain;
    }),
    delete: vi.fn((table: unknown) => {
      const chain: any = { __delete: table };
      chain.where = vi.fn((condition: unknown) => {
        deletes.push({ table, condition });
        return chain;
      });
      return chain;
    }),
    batch: vi.fn(async (statements: any[]) => statements.map((_statement, index) => {
      if (index === 0) return [{ revision }];
      if (index === 1) return [{ readSeq: 4 }];
      if (index === statements.length - 1) return [{ revision }];
      return [];
    })),
    __inserts: inserts,
    __conflicts: conflicts,
    __deletes: deletes,
  };
  return db;
}

describe("markAllServerChannelsRead", () => {
  it("returns 0 and does nothing when the user has no member channels", async () => {
    const db = makeMassMarkDbMock();
    const messageModule = await import("../../src/db/queries/community/message");
    const spy = vi.spyOn(messageModule, "getLatestMessagesByChannelIds").mockResolvedValue([]);

    const result = await readStateQueries.markAllServerChannelsRead(db, "u_1", []);
    expect(result).toEqual({ count: 0, changed: false, revision: 7 });
    expect(db.__inserts).toHaveLength(0);
    expect(db.batch).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("returns 0 and skips writes when NONE of the member channels have messages", async () => {
    const db = makeMassMarkDbMock();
    const messageModule = await import("../../src/db/queries/community/message");
    // Every channel is empty — the batched helper returns nothing.
    const spy = vi.spyOn(messageModule, "getLatestMessagesByChannelIds").mockResolvedValue([]);

    const result = await readStateQueries.markAllServerChannelsRead(db, "u_1", ["c_a", "c_b"]);
    expect(result).toEqual({ count: 0, changed: false, revision: 7 });
    expect(db.__inserts).toHaveLength(0);
    expect(db.batch).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("returns the count of non-empty channels; batches set-based read-state upserts in a single statement", async () => {
    const db = makeMassMarkDbMock(11);
    const messageModule = await import("../../src/db/queries/community/message");
    // c_a and c_b have messages; c_c_empty has none.
    const spy = vi.spyOn(messageModule, "getLatestMessagesByChannelIds").mockResolvedValue([
      { channelId: "c_a", id: "m_a_latest", createdAt: "2026-07-05T10:00:00Z", seq: 10 },
      { channelId: "c_b", id: "m_b_latest", createdAt: "2026-07-05T11:00:00Z", seq: 11 },
    ]);

    const result = await readStateQueries.markAllServerChannelsRead(db, "u_1", ["c_a", "c_b", "c_c_empty"]);
    expect(result).toEqual({
      count: 2,
      changed: true,
      revision: 11,
    });
    expect(db.batch).toHaveBeenCalledTimes(1);
    // [advanceRevisionWhenChanged, kernelCursorInsertSelect, readRevision]
    expect(db.batch.mock.calls[0]![0]).toHaveLength(3);
    expect(db.__deletes).toHaveLength(0);
    spy.mockRestore();
  });

  it("uses the same guarded set-based upsert for existing rows and fresh rows", async () => {
    const db = makeMassMarkDbMock();
    const messageModule = await import("../../src/db/queries/community/message");
    const spy = vi.spyOn(messageModule, "getLatestMessagesByChannelIds").mockResolvedValue([
      { channelId: "c_a", id: "m_a_new", createdAt: "2026-07-05T10:00:00Z", seq: 20 },
      { channelId: "c_b", id: "m_b_new", createdAt: "2026-07-05T11:00:00Z", seq: 21 },
    ]);

    const result = await readStateQueries.markAllServerChannelsRead(db, "u_1", ["c_a", "c_b"]);
    expect(result).toMatchObject({ count: 2, changed: true, revision: 7 });
    expect(db.__conflicts[0]).toMatchObject({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
    });
    expect(db.__conflicts[0]!.setWhere).toBeDefined();
    spy.mockRestore();
  });

  it("returns the current revision when the account has no DMs", async () => {
    const db = makeMassMarkDbMock(13);
    const dmModule = await import("../../src/db/queries/community/dm");
    const groupDmModule = await import("../../src/db/queries/community/group-dm");
    const dmSpy = vi.spyOn(dmModule, "listDMs").mockResolvedValue([]);
    const groupSpy = vi.spyOn(groupDmModule, "listGroupDmChannelIdsForUser").mockResolvedValue([]);

    await expect(readStateQueries.markAllDmsRead(db, "u_1")).resolves.toEqual({
      count: 0,
      changed: false,
      revision: 13,
    });
    dmSpy.mockRestore();
    groupSpy.mockRestore();
  });

  it("includes group_dm channels and participating group_dm side threads in markAllDmsRead", async () => {
    const db = makeMassMarkDbMock(19);
    const dmModule = await import("../../src/db/queries/community/dm");
    const groupDmModule = await import("../../src/db/queries/community/group-dm");
    const threadModule = await import("../../src/db/queries/community/thread");
    const messageModule = await import("../../src/db/queries/community/message");
    const dmSpy = vi.spyOn(dmModule, "listDMs").mockResolvedValue([]);
    const groupSpy = vi.spyOn(groupDmModule, "listGroupDmChannelIdsForUser").mockResolvedValue(["grp12345"]);
    const threadSpy = vi
      .spyOn(threadModule, "listParticipatingThreadIdsByParentIds")
      .mockResolvedValue(["grp_thread_1"]);
    const latestSpy = vi.spyOn(messageModule, "getLatestMessagesByChannelIds").mockResolvedValue([
      { channelId: "grp12345", id: "msg_1", createdAt: "2026-10-01T00:00:00Z", seq: 4 },
      { channelId: "grp_thread_1", id: "msg_2", createdAt: "2026-10-01T00:05:00Z", seq: 2 },
    ]);

    await expect(readStateQueries.markAllDmsRead(db, "u_1")).resolves.toEqual({
      count: 2,
      changed: true,
      revision: 19,
    });
    expect(threadSpy).toHaveBeenCalledWith(db, "u_1", ["grp12345"]);
    expect(latestSpy).toHaveBeenCalledWith(db, ["grp12345", "grp_thread_1"]);
    dmSpy.mockRestore();
    groupSpy.mockRestore();
    threadSpy.mockRestore();
    latestSpy.mockRestore();
  });

  it("supports incremental delta sync via idx_read_state_user_revision and falls back to full on row deletion", async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const { db, sqlite } = createMigratedDb({
      logQuery(sql, params) {
        executed.push({ sql, params });
      },
    });
    try {
      const userId = "delta_reader";
      await db.insert(user).values([
        { id: userId, email: "delta@example.test", name: "DeltaReader" },
        { id: "delta_sender", email: "delta-sender@example.test", name: "DeltaSender" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "dc1", type: "text" },
        { id: "dc2", type: "text" },
        { id: "dc3", type: "text" },
      ]).run();
      const m1 = { id: "dm1", channelId: "dc1", createdAt: "2026-09-07T06:00:00Z", seq: 1 };
      const m2 = { id: "dm2", channelId: "dc2", createdAt: "2026-09-07T06:01:00Z", seq: 1 };
      await db.insert(communityMessage).values([m1, m2].map((m) => ({ ...m, authorId: "delta_sender" }))).run();

      await expect(markReadToMessageWithRevision(db, {
        userId, channelId: "dc1", message: m1,
      })).resolves.toEqual({ count: 1, changed: true, revision: 1 });
      await expect(markReadToMessageWithRevision(db, {
        userId, channelId: "dc2", message: m2,
      })).resolves.toEqual({ count: 1, changed: true, revision: 2 });

      // Incremental delta since revision 1 returns ONLY dc2 and seeks idx_read_state_user_revision.
      executed.length = 0;
      const delta = await readStateQueries.getAccountReadStateSnapshot(db, userId, { sinceRevision: 1 });
      expect(delta).toEqual({
        revision: 2,
        mode: "delta",
        readStates: [{ channelId: "dc2", lastReadMessageId: "dm2", lastReadAt: m2.createdAt, lastReadSeq: 1 }],
      });
      const deltaSelect = executed.find((entry) => entry.sql.includes('from "account_channel_cursor" where'));
      expect(deltaSelect).toBeDefined();
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${deltaSelect!.sql}`)
        .all(...deltaSelect!.params)
        .map((row: any) => String(row.detail))
        .join(" | ");
      expect(plan).toContain("idx_cursor_account_rev");

      // Up-to-date delta returns 0 rows.
      await expect(readStateQueries.getAccountReadStateSnapshot(db, userId, { sinceRevision: 2 })).resolves.toEqual({
        revision: 2,
        mode: "delta",
        readStates: [],
      });

      // Human author createMessage advances revision BEFORE author watermark upsert so delta captures dc3.
      const { createMessage } = await import("../../src/db/queries/community/message");
      const sent = await createMessage(db, {
        channelId: "dc3",
        authorId: userId,
        content: "hello from human",
        authorKind: "human",
      });
      expect(sent.readStateRevision).toBe(3);
      const afterSend = await readStateQueries.getAccountReadStateSnapshot(db, userId, { sinceRevision: 2 });
      expect(afterSend.mode).toBe("delta");
      expect(afterSend.revision).toBe(3);
      expect(afterSend.readStates.map((r) => r.channelId)).toEqual(["dc3"]);

      // Deleting a cursor row with full_sync_revision bump forces a full snapshot.
      sqlite.exec(`
        UPDATE community_read_state_revision SET revision = 4, full_sync_revision = 4 WHERE user_id = '${userId}';
        DELETE FROM account_channel_cursor WHERE account_id = '${userId}' AND channel_id = 'dc1';
      `);
      const afterDelete = await readStateQueries.getAccountReadStateSnapshot(db, userId, { sinceRevision: 3 });
      expect(afterDelete.mode).toBe("full");
      expect(afterDelete.revision).toBe(4);
      expect(afterDelete.readStates.map((r) => r.channelId).sort()).toEqual(["dc2", "dc3"]);

      // Once client catches up to revision 4, incremental delta resumes cleanly.
      await expect(readStateQueries.getAccountReadStateSnapshot(db, userId, { sinceRevision: 4 })).resolves.toEqual({
        revision: 4,
        mode: "delta",
        readStates: [],
      });
    } finally {
      sqlite.close();
    }
  });

  it("batches channel/seq message pair lookups with index SEARCH and upserts monotone read cursors", async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      const botId = "u_bot_batch";
      await db.insert(user).values({
        id: botId,
        name: "Bot",
        email: "bot-batch@example.com",
        discriminator: "1234",
        isBot: true,
        emailVerified: true,
        createdAt: "2026-09-07T00:00:00.000Z",
        updatedAt: "2026-09-07T00:00:00.000Z",
      });
      await db.insert(communityChannel).values([
        { id: "bc1", type: "dm", createdAt: "2026-09-07T00:00:00.000Z" },
        { id: "bc2", type: "dm", createdAt: "2026-09-07T00:00:00.000Z" },
      ]);
      await db.insert(communityMessage).values([
        { id: "bm1", channelId: "bc1", authorId: botId, content: "a", seq: 1, createdAt: "2026-09-07T01:00:00.000Z" },
        { id: "bm2", channelId: "bc1", authorId: botId, content: "b", seq: 2, createdAt: "2026-09-07T02:00:00.000Z" },
        { id: "bm3", channelId: "bc2", authorId: botId, content: "c", seq: 5, createdAt: "2026-09-07T03:00:00.000Z" },
      ]);

      const found = await readStateQueries.listMessagesByChannelAndSeqPairs(db, [
        { channelId: "bc1", seq: 1 },
        { channelId: "bc1", seq: 2 },
        { channelId: "bc2", seq: 5 },
        { channelId: "bc2", seq: 99 },
      ]);
      expect(found.map((row) => `${row.channelId}:${row.seq}:${row.id}`).sort()).toEqual([
        "bc1:1:bm1",
        "bc1:2:bm2",
        "bc2:5:bm3",
      ]);

      const encoded = JSON.stringify([["bc1", 2], ["bc2", 5]]);
      const plan = sqlite
        .prepare(
          `EXPLAIN QUERY PLAN SELECT community_message.id FROM json_each(?) AS msg_pair INNER JOIN community_message ON community_message.channel_id = CAST(json_extract(msg_pair.value, '$[0]') AS TEXT) AND community_message.seq = CAST(json_extract(msg_pair.value, '$[1]') AS INTEGER)`,
        )
        .all(encoded)
        .map((row) => String((row as { detail?: unknown }).detail ?? ""))
        .join(" | ");
      expect(plan).toContain("SEARCH community_message USING INDEX");
      expect(plan).not.toContain("SCAN community_message");

      await readStateQueries.bumpReadCursorsBatch(db, botId, [
        { id: "bm2", channelId: "bc1", createdAt: "2026-09-07T02:00:00.000Z", seq: 2 },
        { id: "bm3", channelId: "bc2", createdAt: "2026-09-07T03:00:00.000Z", seq: 5 },
      ]);
      // Attempting to write an older seq for bc1 must be a monotone no-op.
      await readStateQueries.bumpReadCursorsBatch(db, botId, [
        { id: "bm1", channelId: "bc1", createdAt: "2026-09-07T01:00:00.000Z", seq: 1 },
      ]);

      const rows = await db.select().from(accountChannelCursor);
      expect(rows.map((r) => ({ channelId: r.channelId, id: r.readMessageId, at: r.readAt, seq: r.readSeq })).sort((a, b) => a.channelId.localeCompare(b.channelId))).toEqual([
        { channelId: "bc1", id: "bm2", at: "2026-09-07T02:00:00.000Z", seq: 2 },
        { channelId: "bc2", id: "bm3", at: "2026-09-07T03:00:00.000Z", seq: 5 },
      ]);
      expect(await readStateQueries.getReadState(db, { userId: botId, channelId: "bc1" })).toMatchObject({
        channelId: "bc1",
        lastReadSeq: 2,
      });
      expect(await readStateQueries.getReadState(db, { userId: botId, channelId: "bc_missing" })).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("discoverVisibleChannelIdsForUser(onlyUnread) skips empty and read channels", async () => {
    const { discoverVisibleChannelIdsForUser } = await import("../../src/community/kernel/discovery");
    const { db, sqlite } = createMigratedDb();
    try {
      const t0 = "2026-10-01T00:00:00.000Z";
      sqlite.exec(`
        INSERT INTO user (id, email, name) VALUES ('u_r', 'r@t.dev', 'Reader'), ('u_s', 's@t.dev', 'Sender');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('srv_u', 'S', '1001', 'u_r', '${t0}');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES ('sm_u', 'srv_u', 'u_r', 'owner', '${t0}');
        INSERT INTO community_channel
          (id, server_id, name, type, created_at, last_seq, last_visible_seq, last_message_at, message_count)
        VALUES
          ('ch_empty', 'srv_u', 'empty', 'text', '${t0}', 0, 0, NULL, 0),
          ('ch_read', 'srv_u', 'read', 'text', '${t0}', 3, 3, '${t0}', 3),
          ('ch_unread', 'srv_u', 'unread', 'text', '${t0}', 4, 4, '${t0}', 4);
        INSERT INTO community_channel
          (id, server_id, name, type, parent_channel_id, created_at,
           last_seq, last_visible_seq, last_message_at, message_count)
        VALUES
          ('th_read', 'srv_u', 'th_read', 'thread', 'ch_read', '${t0}', 2, 2, '${t0}', 2),
          ('th_unread', 'srv_u', 'th_unread', 'thread', 'ch_read', '${t0}', 2, 2, '${t0}', 2);
        INSERT INTO account_channel_cursor
          (account_id, channel_id, participating, floor_seq, read_seq,
           read_message_id, read_at, has_unread, updated_rev)
        VALUES
          ('u_r', 'ch_read', 1, 0, 3, 'm_read_3', '${t0}', 0, 1),
          ('u_r', 'ch_unread', 1, 0, 2, 'm_unread_2', '${t0}', 1, 1),
          ('u_r', 'th_read', 1, 0, 2, 'm_thr_2', '${t0}', 0, 1),
          ('u_r', 'th_unread', 1, 0, 1, 'm_thu_1', '${t0}', 1, 1);
      `);
      const unreadIds = await discoverVisibleChannelIdsForUser(db, "u_r", {
        onlyParticipatingThreads: true,
        onlyUnread: true,
      });
      expect(unreadIds.sort()).toEqual(["ch_unread", "th_unread"]);
    } finally {
      sqlite.close();
    }
  });
});

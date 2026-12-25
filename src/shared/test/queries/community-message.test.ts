import { describe, it, expect, vi } from "vitest";
import { createSelectMock as baseSelectMock } from "../helpers/mock-db";
import { nanoid } from "nanoid";
import * as messageQueries from "../../src/db/queries/community/message";
import * as readState from "../../src/db/queries/community/read-state";
import {
  accountChannelCursor,
  communityMessage,
  communityChannel,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";

vi.mock("nanoid", () => ({ nanoid: vi.fn(() => "m_generated") }));


describe("getMessageIdentityByChannelAndSeq", () => {
  it("projects only message identity for channel-scoped resolution when visibilityForUserId is omitted", async () => {
    const db = createSelectMock([{ id: "m_42", channelId: "ch_1", authorId: "u_1" }]);
    await expect(messageQueries.getMessageIdentityByChannelAndSeq(
      db,
      { channelId: "ch_1" },
      42,
    )).resolves.toEqual({ id: "m_42", channelId: "ch_1", authorId: "u_1" });
    expect(db.select).toHaveBeenCalledWith({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      authorId: communityMessage.authorId,
    });
  });

  it("projects authorIsVisibleBot when visibilityForUserId is provided", async () => {
    const db = createSelectMock([{ id: "m_42", channelId: "ch_1", authorId: "b_1", authorIsVisibleBot: 1 }]);
    await expect(messageQueries.getMessageIdentityByChannelAndSeq(
      db,
      { channelId: "ch_1" },
      42,
      { visibilityForUserId: "u_owner" },
    )).resolves.toEqual({ id: "m_42", channelId: "ch_1", authorId: "b_1", authorIsVisibleBot: true });
  });
});

function messageRow(id: string) {
  return {
    id,
    authorId: `u_${id}`,
    content: `hi from ${id}`,
    type: "default",
    mentionType: null,
    replyToId: null,
    embeds: null,
    createdAt: "2025-01-01T00:00:00.000Z",
    channelId: "ch_1",
    authorName: `User ${id}`,
    authorEmail: `${id}@x.com`,
    authorImage: null,
  };
}

// Terminal-where mock: `.where()` resolves to rows. Also records call order to
const createSelectMock = (rows: any[]) => baseSelectMock(rows, { terminalWhere: true });

describe("getMessageInScope", () => {

  it("returns the row when the db finds an in-scope match", async () => {
    const db = createSelectMock([messageRow("m_1")]);
    const result = await messageQueries.getMessageInScope(db, "m_1", { channelId: "ch_1" });
    expect(result?.id).toBe("m_1");
    expect(db.where).toHaveBeenCalledTimes(1);
  });

  it("returns null when the db finds no in-scope match", async () => {
    const db = createSelectMock([]);
    const result = await messageQueries.getMessageInScope(db, "m_other", { channelId: "ch_1" });
    expect(result).toBeNull();
  });

  it("accepts a DM channel scope (a DM is a type=dm channel, addressed by channelId)", async () => {
    const row = { ...messageRow("m_dm"), channelId: "dm_ch_1" };
    const db = createSelectMock([row]);
    const result = await messageQueries.getMessageInScope(db, "m_dm", {
      channelId: "dm_ch_1",
    });
    expect(result?.channelId).toBe("dm_ch_1");
  });
});

describe("getMessagesByIdsInScope", () => {

  it("returns [] and does NOT hit db when ids is empty", async () => {
    const db = createSelectMock([messageRow("m_1")]);
    const result = await messageQueries.getMessagesByIdsInScope(db, [], { channelId: "ch_1" });
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns only rows the db resolves in-scope", async () => {
    const db = createSelectMock([messageRow("m_1")]);
    const result = await messageQueries.getMessagesByIdsInScope(
      db,
      ["m_1", "m_leak"],
      { channelId: "ch_1" },
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("m_1");
    expect(db.where).toHaveBeenCalledTimes(1);
  });
});

/**
 * Captures each `db.insert(...)` and `db.update(...)` call in order so tests
 * can inspect which table was hit with which values/set/onConflict clauses.
 *
 * `insert(table).values(v).returning()` resolves to `[{...v, id: v.id ?? generatedId}]`
 * so the caller can read `msg.createdAt` and `msg.id` off the inserted row.
 * The mock also models the seq counter and records committed batches so a
 * losing compare-and-swap can be distinguished from builder construction.
 */
type MockStatement = Promise<unknown> & { __kind?: string; __seq?: number };

function mockStatement(result: unknown, kind: string, seq?: number): MockStatement {
  return Object.assign(Promise.resolve(result), { __kind: kind, __seq: seq });
}

function seqUniqueError() {
  return new Error(
    "D1_ERROR: UNIQUE constraint failed: community_message.channel_id, community_message.seq"
  );
}

function createCreateMessageDbMock(opts?: {
  messageId?: string;
  currentSeq?: number;
  batchFailures?: Array<{ error: unknown; issuedSeqAfter?: number } | null>;
}) {
  const inserts: Array<{ table: unknown; values?: any; onConflict?: any }> = [];
  const updates: Array<{ table: unknown; set?: any; where?: any }> = [];
  const generatedId = opts?.messageId ?? "m_generated";
  vi.mocked(nanoid).mockReturnValue(generatedId);
  const seqByScope = new Map<string, number>();
  const batches: MockStatement[][] = [];
  const committedBatches: MockStatement[][] = [];
  let batchAttempt = 0;

  if (opts?.currentSeq !== undefined) {
    seqByScope.set("ch_1", opts.currentSeq);
    seqByScope.set("dm_ch_1", opts.currentSeq);
  }

  const db: any = {
    select: vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.limit = vi.fn(() => {
        const first = seqByScope.entries().next().value as [string, number] | undefined;
        const seq = first ? first[1] : 0;
        return Promise.resolve([{ type: "text", archived: 0, lastSeq: seq, legacySeq: seq }]);
      });
      return chain;
    }),
    insert: vi.fn((table: unknown) => {
      const rec: { table: unknown; values?: any; onConflict?: any } = { table };
      inserts.push(rec);
      return {
        values: vi.fn((v: any) => {
          rec.values = v;
          return {
            returning: vi.fn(() =>
              mockStatement([{ ...v, id: v.id ?? generatedId }], "message")
            ),
            onConflictDoUpdate: vi.fn((cfg: any) => {
              rec.onConflict = cfg;
              return mockStatement(undefined, table === accountChannelCursor ? "cursor" : "read-state");
            }),
          };
        }),
      };
    }),
    update: vi.fn((table: unknown) => {
      const rec: { table: unknown; set?: any; where?: any } = { table };
      updates.push(rec);
      return {
        set: vi.fn((s: any) => {
          rec.set = s;
          return {
            where: vi.fn((w: any) => {
              rec.where = w;
              const stmt = mockStatement(undefined, table === communityChannel ? "channel-update" : "mention-update");
              (stmt as any).returning = vi.fn(() => mockStatement([{ lastSeq: 1, lastVisibleSeq: 1, lastMessageAt: s.lastMessageAt ?? null, messageCount: 1 }], "channel-update"));
              return stmt;
            }),
          };
        }),
      };
    }),
    batch: vi.fn(async (stmts: MockStatement[]) => {
      batches.push(stmts);
      const scriptedFailure = opts?.batchFailures?.[batchAttempt++];
      if (scriptedFailure) {
        if (scriptedFailure.issuedSeqAfter !== undefined) {
          const channelId = inserts.find((rec) => rec.table === communityMessage)?.values
            ?.channelId ?? "ch_1";
          seqByScope.set(channelId, scriptedFailure.issuedSeqAfter);
        }
        throw scriptedFailure.error;
      }

      const messageInsert = inserts.filter((rec) => rec.table === communityMessage).at(-1);
      const channelId = messageInsert?.values?.channelId ?? "ch_1";
      const nextSeq = (seqByScope.get(channelId) ?? 0) + 1;
      seqByScope.set(channelId, nextSeq);
      committedBatches.push(stmts);
      return Promise.all(
        stmts.map(async (stmt) => {
          const val = await stmt;
          if (stmt.__kind === "channel-update") {
            return [{ lastSeq: nextSeq, lastVisibleSeq: nextSeq, lastMessageAt: messageInsert?.values?.createdAt ?? null, messageCount: nextSeq }];
          }
          if (stmt.__kind === "message" && Array.isArray(val) && val[0]) {
            return [{ ...val[0], seq: nextSeq }];
          }
          return val;
        }),
      );
    }),
    __inserts: inserts,
    __updates: updates,
    __batches: batches,
    __committedBatches: committedBatches,
    __setIssuedSeq: (channelId: string, seq: number) => seqByScope.set(channelId, seq),
  };
  return db;
}

describe("createMessage — channel path", () => {
  it("bumps channel.lastMessageAt and upserts author's read-state watermark", async () => {
    const db = createCreateMessageDbMock({ messageId: "m_new" });
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_author",
      content: "hello",
      channelId: "ch_1",
    });

    // Insert #1: the message itself.
    expect(db.__inserts[0].table).toBe(communityMessage);
    expect(db.__inserts[0].values.authorId).toBe("u_author");
    expect(db.__inserts[0].values.channelId).toBe("ch_1");
    // createdAt is pinned explicitly — not left to the schema $defaultFn.
    expect(typeof db.__inserts[0].values.createdAt).toBe("string");
    expect(db.__inserts[0].values.createdAt).toBe(msg.createdAt);

    // Update: bump channel lastMessageAt to the same `now`.
    expect(db.__updates[0].table).toBe(communityChannel);
    expect(db.__updates[0].set.lastMessageAt).toBe(msg.createdAt);

    // Insert #2: the author's own cursor watermark. Upsert against the
    // (accountId, channelId) primary key.
    expect(db.__inserts[1].table).toBe(accountChannelCursor);
    expect(db.__inserts[1].values).toMatchObject({
      accountId: "u_author",
      channelId: "ch_1",
      readAt: msg.createdAt,
      readMessageId: msg.id,
    });
    expect(db.__inserts[1].onConflict).toBeDefined();
    expect(db.__inserts[1].onConflict.set).toMatchObject({
      readAt: msg.createdAt,
      readMessageId: msg.id,
    });
    expect(db.__inserts[1].onConflict.setWhere).toBeDefined();
    expect(db.__inserts[1].onConflict.targetWhere).toBeUndefined();
  });

  it("timestamp alignment invariant: msg.createdAt === channel.lastMessageAt === cursor.readAt", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
    });

    const messageCreatedAt = msg.createdAt;
    const channelLastMessageAt = db.__updates[0].set.lastMessageAt;
    const readStateLastReadAt = db.__inserts[1].values.readAt;
    const readStateSetLastReadAt = db.__inserts[1].onConflict.set.readAt;

    expect(channelLastMessageAt).toBe(messageCreatedAt);
    expect(readStateLastReadAt).toBe(messageCreatedAt);
    expect(readStateSetLastReadAt).toBe(messageCreatedAt);
  });

  it("second consecutive send in same channel: both upserts hit the same conflict target, second carries the newer msg id", async () => {
    const db1 = createCreateMessageDbMock({ messageId: "m_first" });
    const first = await messageQueries.createMessage(db1, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
    });

    const db2 = createCreateMessageDbMock({ messageId: "m_second" });
    const second = await messageQueries.createMessage(db2, {
      authorId: "u_1",
      content: "hi again",
      channelId: "ch_1",
    });

    expect(db1.__inserts[1].onConflict).toBeDefined();
    expect(db2.__inserts[1].onConflict).toBeDefined();
    expect(db1.__inserts[1].onConflict.target).toEqual(
      db2.__inserts[1].onConflict.target
    );
    expect(db1.__inserts[1].onConflict.target).toEqual([
      accountChannelCursor.accountId,
      accountChannelCursor.channelId,
    ]);
    expect(db1.__inserts[1].onConflict.set.readMessageId).toBe(first.id);
    expect(db2.__inserts[1].onConflict.set.readMessageId).toBe(second.id);
    expect(first.id).not.toBe(second.id);
  });
});

describe("createMessage — DM path (a DM is a type=dm channel)", () => {
  it("bumps the DM channel's lastMessageAt and upserts author's cursor watermark (channelId-scoped)", async () => {
    const db = createCreateMessageDbMock({ messageId: "m_dm" });
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_author",
      content: "hey",
      channelId: "dm_ch_1",
    });

    expect(db.__inserts[0].table).toBe(communityMessage);
    expect(db.__inserts[0].values.channelId).toBe("dm_ch_1");
    expect(db.__inserts[0].values.createdAt).toBe(msg.createdAt);

    expect(db.__updates[0].table).toBe(communityChannel);
    expect(db.__updates[0].set.lastMessageAt).toBe(msg.createdAt);

    expect(db.__inserts[1].table).toBe(accountChannelCursor);
    expect(db.__inserts[1].values).toMatchObject({
      accountId: "u_author",
      channelId: "dm_ch_1",
      readAt: msg.createdAt,
      readMessageId: msg.id,
    });
    expect(db.__inserts[1].onConflict.target).toEqual([
      accountChannelCursor.accountId,
      accountChannelCursor.channelId,
    ]);
    expect(db.__inserts[1].onConflict.set).toMatchObject({
      readAt: msg.createdAt,
      readMessageId: msg.id,
    });
    expect(db.__inserts[1].onConflict.setWhere).toBeDefined();
    expect(db.__inserts[1].onConflict.targetWhere).toBeUndefined();
  });

  it("timestamp alignment holds for a DM channel: msg.createdAt === channel.lastMessageAt === cursor.readAt", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "dm_ch_1",
    });
    expect(db.__updates[0].set.lastMessageAt).toBe(msg.createdAt);
    expect(db.__inserts[1].values.readAt).toBe(msg.createdAt);
    expect(db.__inserts[1].onConflict.set.readAt).toBe(msg.createdAt);
  });
});

describe("createMessage — seq assignment", () => {
  it("claims the seq scoped to the channelId for a channel send", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, { authorId: "u_1", content: "hi", channelId: "ch_1" });
    expect(db.update).toHaveBeenNthCalledWith(1, communityChannel);
    expect(msg.seq).toBe(1);
  });

  it("claims the seq scoped to the DM's channelId for a DM send", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, { authorId: "u_1", content: "hi", channelId: "dm_ch_1" });
    expect(msg).toMatchObject({ channelId: "dm_ch_1", seq: 1 });
  });

  it("passes the claimed seq through to the message row AND the cursor watermark", async () => {
    const db = createCreateMessageDbMock({ currentSeq: 4 });
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
    });
    expect(msg.seq).toBe(5);
    expect(db.__inserts[1].table).toBe(accountChannelCursor);
    expect(db.__inserts[1].values.readMessageId).toBe(msg.id);
    expect(db.__inserts[1].onConflict.set.readMessageId).toBe(msg.id);
  });

  it("passes the claimed seq through for the DM channel cursor watermark too", async () => {
    const db = createCreateMessageDbMock({ currentSeq: 8 });
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "dm_ch_1",
    });
    expect(msg.seq).toBe(9);
    expect(db.__inserts[1].table).toBe(accountChannelCursor);
    expect(db.__inserts[1].values.readMessageId).toBe(msg.id);
  });

  it("consecutive sends in the same channel scope get strictly increasing seqs", async () => {
    const db = createCreateMessageDbMock();
    const first = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "one",
      channelId: "ch_1",
    });
    const second = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "two",
      channelId: "ch_1",
    });
    const third = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "three",
      channelId: "ch_1",
    });
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
  });

  it("commits channel seq claim, message, cursor, and mention clear in one ordered batch", async () => {
    const db = createCreateMessageDbMock();
    await messageQueries.createMessage(db, { authorId: "u_1", content: "hi", channelId: "ch_1" });
    expect(db.__batches).toHaveLength(1);
    expect(db.__batches[0].map((stmt: MockStatement) => stmt.__kind)).toEqual([
      "channel-update",
      "message",
      "cursor",
      "mention-update",
    ]);
    expect(db.__committedBatches).toHaveLength(1);
  });
});

describe("createMessage — CAS claim with expectedSeq", () => {
  it("expectedSeq matching the current counter succeeds and returns a row with the expected seq", async () => {
    const db = createCreateMessageDbMock({ currentSeq: 19 });
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
      expectedSeq: 19,
    });
    expect(msg).not.toBeNull();
    expect(msg!.seq).toBe(20);
    expect(db.__committedBatches).toHaveLength(1);
  });

  it("stale expectedSeq rolls the atomic batch back and returns null", async () => {
    const db = createCreateMessageDbMock({
      currentSeq: 20,
      batchFailures: [{
        error: new Error("D1 batch failed", { cause: seqUniqueError() }),
      }],
    });
    const result = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
      expectedSeq: 19,
    });
    expect(result).toBeNull();
    expect(db.__batches).toHaveLength(0);
    expect(db.__committedBatches).toHaveLength(0);
  });

  it("two racers with the same expectedSeq: first wins the CAS, second loses it", async () => {
    const db = createCreateMessageDbMock({ currentSeq: 19 });
    const first = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
      expectedSeq: 19,
    });
    const second = await messageQueries.createMessage(db, {
      authorId: "u_2",
      content: "hi again",
      channelId: "ch_1",
      expectedSeq: 19,
    });
    expect(first?.seq).toBe(20);
    expect(second).toBeNull();
    expect(db.__batches).toHaveLength(1);
    expect(db.__committedBatches).toHaveLength(1);
  });

  it("expectedSeq: 0 on a scope with no prior messages succeeds (first-message-ever INSERT branch, no conflict to gate)", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
      expectedSeq: 0,
    });
    expect(msg).not.toBeNull();
    expect(msg!.seq).toBe(1);
  });

  it("unaligned ordinary sends commit atomically in 1 batch with 0 CAS retries", async () => {
    const db = createCreateMessageDbMock();
    const msg = await messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "atomic single-batch send",
      channelId: "ch_1",
    });
    expect(msg.seq).toBe(1);
    expect(db.__batches).toHaveLength(1);
    expect(db.__committedBatches).toHaveLength(1);
  });

  it("recognizes a primitive D1 seq-conflict rejection", async () => {
    const db = createCreateMessageDbMock({
      batchFailures: [{
        error: "D1_ERROR: UNIQUE constraint failed: community_message.channel_id, community_message.seq",
      }],
    });

    await expect(messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "stale aligned send",
      channelId: "ch_1",
      expectedSeq: 0,
    })).resolves.toBeNull();
    expect(db.__committedBatches).toHaveLength(0);
  });

  it("does not convert an unrelated unique violation into an alignment miss", async () => {
    const nonceError = new Error(
      "D1_ERROR: UNIQUE constraint failed: community_message.author_id, community_message.client_nonce"
    );
    const db = createCreateMessageDbMock({ batchFailures: [{ error: nonceError }] });
    await expect(messageQueries.createMessage(db, {
      authorId: "u_1",
      content: "hi",
      channelId: "ch_1",
      expectedSeq: 0,
    })).rejects.toBe(nonceError);
    expect(db.__committedBatches).toHaveLength(0);
  });
});

// ── listMessagesAround / listMessagesSince / getLatestMessageSeq ─────────
//
// New envelope-critical queries for the anchor-scroll refactor. The three feed the message-list
// route's three URL modes: `?anchor`, `?since`, and the always-present
// `latestSeq` field.

/**
 * Terminal-limit mock that returns different rowsets for successive `.limit()`
 * calls. Needed because `listMessagesAround` issues two queries in parallel
 * (older + newer halves) — the caller has to look at both to compute
 * `hasMoreOlder`/`hasMoreNewer`.
 */
function createDualLimitMock(sequences: any[][]) {
  let idx = 0;
  const chain: any = {};
  chain.select = vi.fn(() => chain);
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(sequences[idx++] ?? []));
  return chain;
}

function listedRow(id: string, createdAt: string) {
  return {
    id,
    authorId: `u_${id}`,
    content: id,
    type: "default",
    mentionType: null,
    replyToId: null,
    embeds: null,
    createdAt,
    channelId: "c_1",
    authorName: `User ${id}`,
    authorEmail: `${id}@x.com`,
    authorImage: null,
  };
}

describe("listMessagesAround", () => {
  it("splits limit in half, fetches one extra probe on each side, and reports no `hasMore` when the probe rows don't come back", async () => {
    // limit=6 → olderHalf=3, newerBudget=4 (3 newer + 1 anchor). Probes:
    // older `.limit(4)`, newer `.limit(5)`. DB returns exactly the budget.
    const older = [
      listedRow("m_o3", "2026-01-01T00:00:03.000Z"),
      listedRow("m_o2", "2026-01-01T00:00:02.000Z"),
      listedRow("m_o1", "2026-01-01T00:00:01.000Z"),
    ];
    const newer = [
      listedRow("m_anchor", "2026-01-01T00:00:04.000Z"),
      listedRow("m_n1", "2026-01-01T00:00:05.000Z"),
      listedRow("m_n2", "2026-01-01T00:00:06.000Z"),
      listedRow("m_n3", "2026-01-01T00:00:07.000Z"),
    ];
    const db = createDualLimitMock([older, newer]);
    const result = await messageQueries.listMessagesAround(db, {
      channelId: "c_1",
      anchor: { createdAt: "2026-01-01T00:00:04.000Z", id: "m_anchor" },
      limit: 6,
    });
    expect(db.limit).toHaveBeenNthCalledWith(1, 4); // older half + probe
    expect(db.limit).toHaveBeenNthCalledWith(2, 5); // newer budget + probe
    expect(result.hasMoreOlder).toBe(false);
    expect(result.hasMoreNewer).toBe(false);
    expect(result.older.map((r: { id: string }) => r.id)).toEqual(["m_o3", "m_o2", "m_o1"]);
    expect(result.newer.map((r: { id: string }) => r.id)).toEqual(["m_anchor", "m_n1", "m_n2", "m_n3"]);
  });

  it("detects a full older side by seeing the probe row and trims it off", async () => {
    // olderHalf=3, DB returns 4 (probe fired) → hasMoreOlder true, only 3 rows returned.
    const older = [
      listedRow("m_o4", "2026-01-01T00:00:04.000Z"),
      listedRow("m_o3", "2026-01-01T00:00:03.000Z"),
      listedRow("m_o2", "2026-01-01T00:00:02.000Z"),
      listedRow("m_o1", "2026-01-01T00:00:01.000Z"),
    ];
    const newer = [listedRow("m_anchor", "2026-01-01T00:00:05.000Z")];
    const db = createDualLimitMock([older, newer]);
    const result = await messageQueries.listMessagesAround(db, {
      channelId: "c_1",
      anchor: { createdAt: "2026-01-01T00:00:05.000Z", id: "m_anchor" },
      limit: 6,
    });
    expect(result.hasMoreOlder).toBe(true);
    expect(result.hasMoreNewer).toBe(false);
    expect(result.older).toHaveLength(3);
  });

  it("returns an empty older side (with hasMoreOlder=false) when the anchor is at the head", async () => {
    // Anchor is the very oldest — no older rows at all.
    const older: any[] = [];
    const newer = [
      listedRow("m_anchor", "2026-01-01T00:00:01.000Z"),
      listedRow("m_n1", "2026-01-01T00:00:02.000Z"),
      listedRow("m_n2", "2026-01-01T00:00:03.000Z"),
    ];
    const db = createDualLimitMock([older, newer]);
    const result = await messageQueries.listMessagesAround(db, {
      channelId: "c_1",
      anchor: { createdAt: "2026-01-01T00:00:01.000Z", id: "m_anchor" },
      limit: 6,
    });
    expect(result.hasMoreOlder).toBe(false);
    expect(result.older).toEqual([]);
    expect(result.newer[0]?.id).toBe("m_anchor");
  });

  it("accepts a DM channel scope", async () => {
    const db = createDualLimitMock([[], [listedRow("m_anchor", "2026-01-01T00:00:01.000Z")]]);
    const result = await messageQueries.listMessagesAround(db, {
      channelId: "dm_ch_1",
      anchor: { createdAt: "2026-01-01T00:00:01.000Z", id: "m_anchor" },
      limit: 6,
    });
    expect(result.newer[0]?.id).toBe("m_anchor");
  });
});

describe("listMessagesSince", () => {
  it("returns rows in ASC order, trimmed to `limit`, with the probe row driving hasMore in the caller", async () => {
    // Query fetches `limit + 1` — caller (route) trims. The query itself
    // returns whatever the DB gives; test that the passed limit is `limit+1`.
    const rows = [
      listedRow("m_1", "2026-01-01T00:00:01.000Z"),
      listedRow("m_2", "2026-01-01T00:00:02.000Z"),
      listedRow("m_3", "2026-01-01T00:00:03.000Z"),
    ];
    const db = createDualLimitMock([rows]);
    const result = await messageQueries.listMessagesSince(db, {
      channelId: "c_1",
      since: { createdAt: "2026-01-01T00:00:00.000Z", id: "m_0" },
      limit: 50,
    });
    expect(db.limit).toHaveBeenCalledWith(51);
    expect(result.map((r: { id: string }) => r.id)).toEqual(["m_1", "m_2", "m_3"]);
  });

  it("returns empty when no rows are newer than `since`", async () => {
    const db = createDualLimitMock([[]]);
    const result = await messageQueries.listMessagesSince(db, {
      channelId: "c_1",
      since: { createdAt: "2026-01-01T00:00:00.000Z", id: "m_0" },
    });
    expect(result).toEqual([]);
  });

  it("accepts a DM channel scope", async () => {
    const db = createDualLimitMock([[listedRow("m_1", "2026-01-01T00:00:01.000Z")]]);
    const result = await messageQueries.listMessagesSince(db, {
      channelId: "dm_ch_1",
      since: { createdAt: "2026-01-01T00:00:00.000Z", id: "m_0" },
    });
    expect(result).toHaveLength(1);
  });
});

describe("getLatestMessageSeq", () => {
  function createSeqMock(rows: any[]) {
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.limit = vi.fn(() => Promise.resolve(rows));
    return chain;
  }
  it("returns 0 when the scope is empty (MAX() over 0 rows yields NULL)", async () => {
    const db = createSeqMock([{ lastSeq: 0 }]);
    const result = await messageQueries.getLatestMessageSeq(db, { channelId: "c_empty" });
    expect(result).toBe(0);
  });

  it("returns the MAX(seq) value for a non-empty scope", async () => {
    const db = createSeqMock([{ lastSeq: 42 }]);
    const result = await messageQueries.getLatestMessageSeq(db, { channelId: "c_1" });
    expect(result).toBe(42);
  });

  it("also accepts a DM channel scope", async () => {
    const db = createSeqMock([{ lastSeq: 7 }]);
    const result = await messageQueries.getLatestMessageSeq(db, { channelId: "dm_ch_1" });
    expect(result).toBe(7);
  });

  it("returns 0 when the driver returns an empty rowset", async () => {
    // Defensive: some D1 aggregate paths may return `[]` rather than `[{ maxSeq: null }]`.
    const db = createSeqMock([]);
    const result = await messageQueries.getLatestMessageSeq(db, { channelId: "c_1" });
    expect(result).toBe(0);
  });
});

describe("getLatestMessagesByChannelIds", () => {
  function createInnerJoinMock(rows: any[]) {
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.groupBy = vi.fn(() => chain);
    chain.as = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => Promise.resolve(rows));
    return chain;
  }

  it("returns [] and does not touch db when channelIds is empty", async () => {
    const db = createInnerJoinMock([{ channelId: "c_a", id: "m_a", createdAt: "x" }]);
    const result = await messageQueries.getLatestMessagesByChannelIds(db, []);
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns one row per non-empty channel, omits empty channels", async () => {
    // The join returns rows for c_a and c_b only — c_empty was in the input
    // but had no message rows and thus never appears in the join output.
    const db = createInnerJoinMock([
      { channelId: "c_a", id: "m_a_latest", createdAt: "2026-07-05T10:00:00Z" },
      { channelId: "c_b", id: "m_b_latest", createdAt: "2026-07-05T11:00:00Z" },
    ]);
    const result = await messageQueries.getLatestMessagesByChannelIds(db, [
      "c_a",
      "c_b",
      "c_empty",
    ]);
    // Result covers only channels with messages. c_empty is silently dropped
    // — the invariant contract for the mass mark-read path.
    expect(result).toHaveLength(2);
    const byChannel = Object.fromEntries(result.map((r) => [r.channelId, r]));
    expect(byChannel["c_a"]).toEqual({
      channelId: "c_a",
      id: "m_a_latest",
      createdAt: "2026-07-05T10:00:00Z",
    });
    expect(byChannel["c_b"]).toEqual({
      channelId: "c_b",
      id: "m_b_latest",
      createdAt: "2026-07-05T11:00:00Z",
    });
    expect(byChannel["c_empty"]).toBeUndefined();
  });

  it("deduplicates when two messages in the same channel share an exact createdAt (picks the greater id)", async () => {
    // Milliseconds collision within a single channel — the raw join produces
    // both rows, our helper collapses them.
    const db = createInnerJoinMock([
      { channelId: "c_a", id: "m_a_002", createdAt: "2026-07-05T10:00:00Z" },
      { channelId: "c_a", id: "m_a_001", createdAt: "2026-07-05T10:00:00Z" },
    ]);
    const result = await messageQueries.getLatestMessagesByChannelIds(db, ["c_a"]);
    expect(result).toHaveLength(1);
    // desc(createdAt), desc(id) — greater id wins on a tie.
    expect(result[0]!.id).toBe("m_a_002");
  });
});

// ── Property test: the invariant, end-to-end ──────────────────────────────
//
// The safety net: spin every mark-read write path through a minimal in-memory
// db mock and assert that EVERY row it wants to write satisfies
//   lastReadAt === message.createdAt AND lastReadMessageId === message.id.
//
// This is the single test that will catch a future PR that reintroduces
// `{ lastReadAt: now, lastReadMessageId: null }`.

describe("read-state invariant property — every write path", () => {
  // Fixture message tuples used across paths.
  const CHANNEL_MSG = { id: "m_ch_latest", createdAt: "2026-07-05T10:00:00.000Z", seq: 10 };
  const DM_MSG = { id: "m_dm_latest", createdAt: "2026-07-05T11:00:00.000Z", seq: 11 };

  // Capture every insert/onConflict/update `set` payload that touches
  // communityReadState.
  type Capture = {
    lastReadAt?: string | null;
    lastReadMessageId?: string | null;
  };
  const writes: Capture[] = [];

  function makePropertyDb() {
    let seqCounter = 0;
    const db: any = {
      insert: vi.fn((_table: unknown) => {
        const insert: any = {
          values: vi.fn((v: any) => {
          if (Array.isArray(v)) {
            for (const row of v) writes.push({
              lastReadAt: row.readAt,
              lastReadMessageId: row.readMessageId,
            });
          } else {
            writes.push({ lastReadAt: v.readAt, lastReadMessageId: v.readMessageId });
          }
          const chain: any = {};
          chain.returning = vi.fn(() =>
            Promise.resolve([{ ...v, id: v.id ?? "m_generated", revision: 1 }])
          );
          chain.onConflictDoUpdate = vi.fn((cfg: any) => {
              writes.push({
                lastReadAt: cfg.set.readAt,
                lastReadMessageId: cfg.set.readMessageId,
              });
              return chain;
            });
            return chain;
          }),
          select: vi.fn(() => {
            const chain: any = {};
            chain.onConflictDoUpdate = vi.fn(() => chain);
            chain.returning = vi.fn(() => Promise.resolve([]));
            return chain;
          }),
        };
        return insert;
      }),
      update: vi.fn(() => ({
        set: vi.fn((s: any) => {
          writes.push({ lastReadAt: s.lastReadAt, lastReadMessageId: s.lastReadMessageId });
          return {
            where: vi.fn(() => {
              const p: any = Promise.resolve();
              p.returning = vi.fn(() => Promise.resolve([{ lastSeq: ++seqCounter, lastVisibleSeq: seqCounter, lastMessageAt: s.lastMessageAt ?? null, messageCount: seqCounter }]));
              return p;
            }),
          };
        }),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve()),
      })),
      select: vi.fn(() => {
        const chain: any = {};
        chain.from = vi.fn(() => chain);
        chain.innerJoin = vi.fn(() => chain);
        chain.leftJoin = vi.fn(() => chain);
        chain.groupBy = vi.fn(() => chain);
        chain.as = vi.fn(() => chain);
        chain.orderBy = vi.fn(() => chain);
        chain.limit = vi.fn(() => Promise.resolve([{ type: "text", archived: 0, lastSeq: seqCounter, legacySeq: seqCounter }]));
        chain.where = vi.fn(() => chain);
        chain.then = (resolve: (value: unknown[]) => unknown) =>
          Promise.resolve([]).then(resolve);
        return chain;
      }),
      // `createMessage` composes (insert msg, update scope) into a single
      // `db.batch(...)` — insert/update chains above already resolve to
      // Promises, so await each and collect per-statement results.
      batch: vi.fn(async (stmts: unknown[]) => Promise.all(stmts as Promise<unknown>[])),
    };
    return db;
  }

  it("every mark-read write path only ever produces aligned (lastReadAt, lastReadMessageId) tuples", async () => {
    writes.length = 0;
    const msg = await import("../../src/db/queries/community/message");

    // Path D: createMessage — channel branch (author read-watermark upsert)
    const dbD = makePropertyDb();
    await msg.createMessage(dbD, {
      authorId: "u_1",
      content: "hi",
      channelId: "c_new",
    });

    // Path E: createMessage — DM channel branch (author read-watermark upsert)
    const dbE = makePropertyDb();
    await msg.createMessage(dbE, {
      authorId: "u_1",
      content: "hi",
      channelId: "dm_ch_new",
    });

    // Path F: markAllServerChannelsRead — one channel with a latest message,
    // no existing row → insert path. The visible-channel id set is passed as an
    // argument now, so the only select this issues is the existing-read-state
    // lookup (returns empty → insert path).
    const dbF: any = makePropertyDb();
    dbF.select = vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.groupBy = vi.fn(() => chain);
      chain.as = vi.fn(() => chain);
      chain.orderBy = vi.fn(() => chain);
      chain.limit = vi.fn(() => Promise.resolve([]));
      chain.where = vi.fn(() => chain);
      chain.then = (resolve: (value: unknown[]) => unknown) =>
        Promise.resolve([]).then(resolve);
      return chain;
    });
    const spy = vi
      .spyOn(msg, "getLatestMessagesByChannelIds")
      .mockResolvedValue([
        { channelId: "c_mass", id: "m_mass_latest", createdAt: "2026-07-06T00:00:00.000Z", seq: 12 },
      ]);
    await readState.markAllServerChannelsRead(dbF, "u_1", ["c_mass"]);
    spy.mockRestore();

    // The invariant assertion: every captured write must have BOTH fields
    // set AND the timestamp aligned to a real message.createdAt string. The
    // fixture messages are the only source of message tuples, so every
    // aligned pair must match one of them.
    expect(writes.length).toBeGreaterThan(0);
    const validPairs = new Set([
      `${CHANNEL_MSG.createdAt}|${CHANNEL_MSG.id}`,
      `${DM_MSG.createdAt}|${DM_MSG.id}`,
      `2026-07-06T00:00:00.000Z|m_mass_latest`,
      // createMessage generates its own `now` and `msg.id` — capture those
      // by scanning the inserts on dbD and dbE for the message row.
    ]);
    // Add createMessage-derived valid pairs. `createMessage` now issues an
    // `insert` for the seq counter (`communityMessageSeq`) BEFORE the message
    // row, so scan every insert call on dbD/dbE for the one whose payload is
    // the message row (identified by carrying `content`) rather than
    // assuming it's the first call.
    const createDbs: any[] = [dbD, dbE];
    for (const cdb of createDbs) {
      for (const result of cdb.insert.mock.results as Array<{ value: any }>) {
        const valuesCall = result.value?.values?.mock?.calls?.[0]?.[0];
        if (!valuesCall || !("content" in valuesCall)) continue;
        const id = valuesCall.id ?? "m_generated";
        const createdAt = valuesCall.createdAt;
        validPairs.add(`${createdAt}|${id}`);
      }
    }

    for (const w of writes) {
      // The invariant: never write a null lastReadMessageId, and never a
      // dangling lastReadAt. NOTE: `writes` also captures INSERT `values`
      // payloads, which for the message row itself have neither field —
      // those slip through this filter naturally by having both undefined.
      // Only assert on writes that actually name a read-state column.
      const hasLastReadAt = w.lastReadAt !== undefined;
      const hasLastReadMessageId = w.lastReadMessageId !== undefined;
      if (!hasLastReadAt && !hasLastReadMessageId) continue;
      expect(w.lastReadMessageId, `invariant violated — null lastReadMessageId in ${JSON.stringify(w)}`).not.toBeNull();
      expect(typeof w.lastReadAt).toBe("string");
      expect(typeof w.lastReadMessageId).toBe("string");
      const key = `${w.lastReadAt}|${w.lastReadMessageId}`;
      expect(
        validPairs.has(key),
        `invariant violated — write ${key} is not aligned to any message tuple`
      ).toBe(true);
    }
  });
});

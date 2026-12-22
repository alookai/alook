import { describe, it, expect, vi, beforeEach } from "vitest";
import { getTableName } from "drizzle-orm";
import { queries } from "../src/db/exports";
import type { Database } from "../src/db/exports";

/**
 * Structural guard for the D1 write transaction. The seq reservation is not
 * allowed to commit separately from the message, author cursor, or human
 * read-state revision that makes the send visible.
 */

type BuilderTag =
  | { kind: "insert-seq" }
  | { kind: "insert-msg"; values: Record<string, unknown> }
  | { kind: "update-channel" }
  | { kind: "update-mention" }
  | { kind: "insert-cursor"; values: Record<string, unknown> }
  | { kind: "insert-readstate"; values: Record<string, unknown> }
  | { kind: "insert-revision" };

interface MockDb {
  batchCalls: Array<BuilderTag[]>;
}

function makeMockDb(currentSeq: number): { db: Database; state: MockDb } {
  const state: MockDb = { batchCalls: [] };
  let seq = currentSeq;

  const builder = (tag: BuilderTag) => {
    const value: any = { __tag: tag };
    value.values = (values: Record<string, unknown>) => {
      if ("values" in tag) tag.values = values;
      return value;
    };
    value.select = () => value;
    value.set = () => value;
    value.where = () => value;
    value.onConflictDoUpdate = () => value;
    value.returning = () => value;
    return value;
  };

  const db: any = {
    select: () => {
      const value: any = {};
      value.from = () => value;
      value.leftJoin = () => value;
      value.crossJoin = () => value;
      value.where = () => value;
      value.limit = () => Promise.resolve([{ type: "text", archived: 0, lastSeq: seq, legacySeq: seq }]);
      return value;
    },
    insert: (table: any) => {
      const name = getTableName(table);
      if (name.includes("message_seq")) return builder({ kind: "insert-seq" });
      if (name.includes("read_state_revision")) return builder({ kind: "insert-revision" });
      if (name.includes("account_channel_cursor")) return builder({ kind: "insert-cursor", values: {} });
      if (name.includes("read_state")) {
        return builder({ kind: "insert-readstate", values: {} });
      }
      return builder({ kind: "insert-msg", values: {} });
    },
    update: (table: any) => {
      const name = getTableName(table);
      if (name.includes("mention")) return builder({ kind: "update-mention" });
      return builder({ kind: "update-channel" });
    },
    batch: async (statements: any[]) => {
      const tags = statements.map((statement) => statement.__tag as BuilderTag);
      state.batchCalls.push(tags);
      seq += 1;
      return tags.map((tag) => {
        if (tag.kind === "update-channel") {
          return [{ lastSeq: seq, lastVisibleSeq: seq, lastMessageAt: "now", messageCount: seq }];
        }
        if (tag.kind === "insert-msg") return [{ ...tag.values, seq }];
        if (tag.kind === "insert-revision") return [{ revision: 3 }];
        return undefined;
      });
    },
  };

  return { db: db as Database, state };
}

describe("createMessage — atomic batch composition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["channel", "chan_1"],
    ["DM channel", "dm_chan_1"],
  ])("%s bot send batches channel seq claim, message, cursor, and mention clear together", async (_, channelId) => {
    const { db, state } = makeMockDb(41);
    const msg = await queries.communityMessage.createMessage(db, {
      id: "msg_test",
      authorId: "bot_1",
      authorKind: "bot",
      content: "hello",
      channelId,
    });

    expect(state.batchCalls).toHaveLength(1);
    expect(state.batchCalls[0]!.map((tag) => tag.kind)).toEqual([
      "update-channel",
      "insert-msg",
      "insert-cursor",
      "update-mention",
    ]);
    const cursor = state.batchCalls[0]!.find(
      (tag): tag is Extract<BuilderTag, { kind: "insert-cursor" }> =>
        tag.kind === "insert-cursor"
    );
    expect(cursor?.values).toMatchObject({
      channelId,
      readMessageId: "msg_test",
    });
    expect(msg).toMatchObject({ id: "msg_test", seq: 42, channelId });
  });

  it("human send appends its revision to the same atomic batch", async () => {
    const { db, state } = makeMockDb(8);
    const msg = await queries.communityMessage.createMessage(db, {
      id: "human_msg",
      authorId: "human_1",
      authorKind: "human",
      content: "hello from another device",
      channelId: "chan_1",
    });

    expect(state.batchCalls[0]!.map((tag) => tag.kind)).toEqual([
      "update-channel",
      "insert-msg",
      "insert-revision",
      "insert-cursor",
      "update-mention",
    ]);
    expect(msg).toMatchObject({ id: "human_msg", seq: 9, readStateRevision: 3 });
  });

  it("human forum opener uses the same atomic cursor and revision contract", async () => {
    const { db, state } = makeMockDb(12);
    const msg = await queries.communityMessage.createMessage(db, {
      id: "forum_msg",
      authorId: "human_1",
      authorKind: "human",
      content: "A new forum post",
      channelId: "forum_1",
    });

    const cursor = state.batchCalls[0]!.find(
      (tag): tag is Extract<BuilderTag, { kind: "insert-cursor" }> =>
        tag.kind === "insert-cursor"
    );
    expect(cursor?.values).toMatchObject({
      accountId: "human_1",
      channelId: "forum_1",
      readMessageId: "forum_msg",
    });
    expect(msg).toMatchObject({ seq: 13, readStateRevision: 3 });
  });
});

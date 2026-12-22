import { describe, it, expect } from "vitest";
import { advanceCursor } from "../../src/community/kernel/cursor";
import { accountChannelCursor, communityChannel, communityMessage } from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

const bumpReadCursor = async (
  db: Parameters<typeof advanceCursor>[0],
  userId: string,
  target: { channelId: string },
  seq: number,
) => {
  const res = await advanceCursor(db, userId, target.channelId, seq, { actorKind: "bot" });
  return res.found ? { id: res.readMessageId ?? "", createdAt: res.readAt ?? "", seq: res.readSeq } : null;
};

describe("bumpReadCursor", () => {
  async function seedScope(channelId: string, type: "text" | "dm", messages: Array<{ id: string; createdAt: string; seq: number }>) {
    const setup = createMigratedDb();
    const { db } = setup;
    await db.insert(user).values([
      { id: "u_1", email: "u1@test.local", name: "U1", discriminator: "0001", isBot: true },
      { id: "u_author", email: "a@test.local", name: "Author", discriminator: "0002", isBot: false },
    ]).run();
    const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);
    await db.insert(communityChannel).values({
      id: channelId,
      type,
      lastSeq: maxSeq,
      lastVisibleSeq: maxSeq,
      createdAt: "2026-07-05T00:00:00.000Z",
    }).run();
    if (messages.length > 0) {
      await db.insert(communityMessage).values(
        messages.map((m) => ({ ...m, channelId, authorId: "u_author", content: `msg ${m.seq}` })),
      ).run();
    }
    return setup;
  }

  it("returns null when seq doesn't resolve to a real message in that scope", async () => {
    const { db, sqlite } = await seedScope("ch_1", "text", []);
    try {
      const result = await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 99);
      expect(result).toBeNull();
      expect(await db.select().from(accountChannelCursor)).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("upserts readMessageId/readAt/readSeq TOGETHER, aligned to the resolved message — never readSeq alone", async () => {
    const { db, sqlite } = await seedScope("ch_1", "text", [
      { id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 },
    ]);
    try {
      const result = await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 5);
      expect(result).toEqual({ id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 });
      const rows = await db.select().from(accountChannelCursor);
      expect(rows).toMatchObject([{
        accountId: "u_1",
        channelId: "ch_1",
        readAt: "2026-07-05T10:00:00.000Z",
        readMessageId: "m_5",
        readSeq: 5,
        hasUnread: 0,
      }]);
    } finally {
      sqlite.close();
    }
  });

  it("DM path: a DM is a type=dm channel, so the scope is carried by channelId like any other", async () => {
    const { db, sqlite } = await seedScope("dm_ch_1", "dm", [
      { id: "m_dm_1", createdAt: "2026-07-05T11:00:00.000Z", seq: 3 },
    ]);
    try {
      const result = await bumpReadCursor(db, "u_1", { channelId: "dm_ch_1" }, 3);
      expect(result).toEqual({ id: "m_dm_1", createdAt: "2026-07-05T11:00:00.000Z", seq: 3 });
      const rows = await db.select().from(accountChannelCursor);
      expect(rows).toMatchObject([{ accountId: "u_1", channelId: "dm_ch_1", participating: 1, readSeq: 3, hasUnread: 0 }]);
    } finally {
      sqlite.close();
    }
  });

  it.each([
    { id: "m_2", createdAt: "2026-07-05T09:00:00.000Z", seq: 2 },
    { id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 },
  ])("idempotent — a lower/equal seq than what's already recorded is a no-op (never regresses): $seq", async (incoming) => {
    const { db, sqlite } = await seedScope("ch_1", "text", [
      { id: "m_2", createdAt: "2026-07-05T09:00:00.000Z", seq: 2 },
      { id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 },
    ]);
    try {
      await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 5);
      const result = await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, incoming.seq);
      expect(result).toEqual({ id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 });
    } finally {
      sqlite.close();
    }
  });

  it("advances forward when the resolved message is strictly newer than the existing watermark", async () => {
    const { db, sqlite } = await seedScope("ch_1", "text", [
      { id: "m_5", createdAt: "2026-07-05T10:00:00.000Z", seq: 5 },
      { id: "m_9", createdAt: "2026-07-05T12:00:00.000Z", seq: 9 },
    ]);
    try {
      await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 5);
      const result = await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 9);
      expect(result).toEqual({ id: "m_9", createdAt: "2026-07-05T12:00:00.000Z", seq: 9 });
    } finally {
      sqlite.close();
    }
  });

  it("advances by seq even when the next message has the same createdAt timestamp", async () => {
    const timestamp = "2026-07-05T10:00:00.000Z";
    const { db, sqlite } = await seedScope("ch_1", "text", [
      { id: "m_5", createdAt: timestamp, seq: 5 },
      { id: "m_6", createdAt: timestamp, seq: 6 },
    ]);
    try {
      await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 5);
      const result = await bumpReadCursor(db, "u_1", { channelId: "ch_1" }, 6);
      expect(result).toEqual({ id: "m_6", createdAt: timestamp, seq: 6 });
    } finally {
      sqlite.close();
    }
  });
});

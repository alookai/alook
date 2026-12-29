import { describe, it, expect, vi } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";

vi.mock("../../src/logger", () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  countServerChannels,
  createChannel,
  createChannelMembers,
} from "../../src/db/queries/community/channel";
import { countServerCategories, createCategory } from "../../src/db/queries/community/category";

function createMockDb() {
  const insertValues = vi.fn();
  const insert = vi.fn(() => ({
    values: vi.fn((v: any) => {
      insertValues(v);
      return {
        returning: vi.fn(() =>
          Promise.resolve([{ id: "c_new", ...v }])
        ),
      };
    }),
  }));
  return { insert, __insertValues: insertValues } as any;
}

describe("createChannel — categoryId coercion", () => {
  it("coerces an empty-string categoryId to null (top-level channel FK)", async () => {
    const db = createMockDb();
    await createChannel(db, { serverId: "s1", categoryId: "", name: "general" });
    expect(db.__insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: null })
    );
  });

  it("coerces undefined categoryId to null", async () => {
    const db = createMockDb();
    await createChannel(db, { serverId: "s1", name: "general" });
    expect(db.__insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: null })
    );
  });

  it("preserves a real categoryId", async () => {
    const db = createMockDb();
    await createChannel(db, { serverId: "s1", categoryId: "cat_1", name: "general" });
    expect(db.__insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: "cat_1" })
    );
  });
});

describe("space count & batched channel member insert queries", () => {
  it(
    "counts categories, counts root channels excluding threads, and batches channel members idempotently",
    async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const now = "2026-12-29T00:00:00.000Z";
      sqlite.exec(`
        INSERT INTO user (id, email, name, discriminator, "createdAt", "updatedAt")
        VALUES ('owner', 'owner@t.test', 'Owner', '0001', '${now}', '${now}');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('srv_1', 'Lab', '1001', 'owner', '${now}');
      `);
      for (let i = 1; i <= 20; i++) {
        sqlite.prepare(
          `INSERT INTO user (id, email, name, discriminator, "createdAt", "updatedAt")
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(`u_${i}`, `u${i}@t.test`, `User${i}`, String(i).padStart(4, "0"), now, now);
      }

      expect(await countServerCategories(db, "srv_1")).toBe(0);
      const cat = await createCategory(db, {
        serverId: "srv_1",
        name: "Private Ops",
        private: true,
        creatorId: "owner",
      });
      expect(await countServerCategories(db, "srv_1")).toBe(1);

      expect(await countServerChannels(db, "srv_1")).toBe(0);
      const rootCh = await createChannel(db, {
        serverId: "srv_1",
        categoryId: cat.id,
        name: "oncall",
        type: "text",
        creatorId: "owner",
      });
      await createChannel(db, {
        serverId: "srv_1",
        parentChannelId: rootCh.id,
        name: "side-thread",
        type: "thread",
        creatorId: "owner",
      });
      // Child threads must NOT count toward server root channel cap
      expect(await countServerChannels(db, "srv_1")).toBe(1);

      // Empty array is a no-op
      await createChannelMembers(db, { channelId: rootCh.id, userIds: [], addedBy: "owner" });
      // Single-chunk batch with duplicates
      await createChannelMembers(db, {
        channelId: rootCh.id,
        userIds: ["owner", "u_1", "u_1", ""],
        addedBy: "owner",
      });
      // Multi-chunk batch (> 14 rows triggers runBatch) overlapping existing rows (ON CONFLICT DO NOTHING)
      const twentyUsers = Array.from({ length: 20 }, (_, idx) => `u_${idx + 1}`);
      await createChannelMembers(db, {
        channelId: rootCh.id,
        userIds: ["owner", ...twentyUsers],
        addedBy: "owner",
      });

      const countRow = sqlite
        .prepare("SELECT COUNT(*) as cnt FROM community_channel_member WHERE channel_id = ?")
        .get(rootCh.id) as { cnt: number };
      expect(countRow.cnt).toBe(21);
    } finally {
      sqlite.close();
    }
  });
});

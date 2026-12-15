import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as coreSchema from "../../schema";
import * as communitySchema from "../../community-schema";
import * as memeSchema from "../../meme-schema";
import * as pageSchema from "../../page-schema";
import * as reliabilitySchema from "../../reliability-schema";
import type { Database } from "../..";
import { softDeleteMessage } from "./message-delete";
import {
  countUserMemes,
  createUserMemeWithAttachment,
  deleteUserMeme,
  getUserMemeById,
  getUserMemeByOwnerAndHash,
  listOwnedMemeMediaKeysForAccount,
  listUserMemes,
  touchUserMemesLastUsed,
  updateUserMemeTag,
} from "./meme";

const schema = { ...coreSchema, ...communitySchema, ...memeSchema, ...pageSchema, ...reliabilitySchema };
const migrationsDir = resolve(import.meta.dirname, "../../../../../web/migrations");

function createMigratedSqlite(): Sqlite.Database {
  const sqlite = new Sqlite(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
  }
  return sqlite;
}

describe("community_user_meme D1 queries and 0159 trigger guard", () => {
  let sqlite: Sqlite.Database;
  let db: Database;
  let batchCalls = 0;

  beforeEach(() => {
    batchCalls = 0;
    sqlite = createMigratedSqlite();
    Object.assign(sqlite, { batch: () => undefined });
    const sqliteDb = drizzle(sqlite, { schema });
    Object.assign(sqliteDb, {
      batch: async (
        statements: Array<{
          config: { returning?: unknown };
          all: () => unknown[];
          run: () => unknown;
        }>,
      ) => {
        batchCalls += 1;
        return sqlite.transaction(() =>
          statements.map((statement) =>
            statement.config.returning ? statement.all() : statement.run(),
          ),
        )();
      },
    });
    db = sqliteDb as unknown as Database;
    const now = "2026-12-15T00:00:00.000Z";
    sqlite.prepare(
      "INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES (?, ?, ?, 1, 0, ?, ?, 0)",
    ).run("u1", "Alice", "alice@example.com", now, now);
    sqlite.prepare(
      "INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES (?, ?, ?, 1, 0, ?, ?, 0)",
    ).run("u2", "Bob", "bob@example.com", now, now);
    sqlite.prepare(
      "INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s1', 'Srv', '0001', 'u1', ?)",
    ).run(now);
    sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES ('c1', 's1', 'general', 'text', ?)",
    ).run(now);
    sqlite.prepare(
      "INSERT INTO community_message (id, channel_id, seq, author_id, content, type, created_at) VALUES ('m1', 'c1', 1, 'u1', '', 'default', ?)",
    ).run(now);
  });

  afterEach(() => {
    sqlite.close();
  });

  it("creates, dedupes, caps, orders by (last_used_at DESC, created_at DESC), patches tags, and scopes strictly by owner", async () => {
    const first = await createUserMemeWithAttachment(db, {
      id: "meme_1",
      attachmentId: "att_meme_1",
      ownerUserId: "u1",
      r2Key: "memes/u1/f1",
      thumbnailR2Key: "meme-thumbnails/u1/f1",
      filename: "wave.gif",
      contentType: "image/gif",
      size: 12345,
      width: 160,
      height: 160,
      sourceHash: "a".repeat(64),
      tag: "wave",
      createdAt: 1_000,
    });
    expect(first.kind).toBe("created");

    const second = await createUserMemeWithAttachment(db, {
      id: "meme_2",
      attachmentId: "att_meme_2",
      ownerUserId: "u1",
      r2Key: "memes/u1/f2",
      thumbnailR2Key: null,
      filename: "cat.webp",
      contentType: "image/webp",
      size: 9876,
      width: 200,
      height: 200,
      sourceHash: "b".repeat(64),
      tag: "cat",
      createdAt: 2_000,
    });
    expect(second.kind).toBe("created");

    // Dedupe on (owner_user_id, source_hash) cleans up the provisional attachment row in the same 1-RTT batch
    const batchesBeforeDup = batchCalls;
    const duplicate = await createUserMemeWithAttachment(db, {
      id: "meme_dup",
      attachmentId: "att_meme_dup",
      ownerUserId: "u1",
      r2Key: "memes/u1/fdup",
      thumbnailR2Key: null,
      filename: "wave.gif",
      contentType: "image/gif",
      size: 12345,
      width: 160,
      height: 160,
      sourceHash: "a".repeat(64),
      tag: "dup",
      createdAt: 3_000,
    });
    expect(duplicate).toEqual({ kind: "conflict" });
    expect(batchCalls - batchesBeforeDup).toBe(1);
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_meme_dup'").get()).toBeUndefined();

    // Per-user cap rejects over-cap inserts and cleans up the provisional attachment row
    const overCap = await createUserMemeWithAttachment(db, {
      id: "meme_cap",
      attachmentId: "att_meme_cap",
      ownerUserId: "u1",
      r2Key: "memes/u1/fcap",
      thumbnailR2Key: null,
      filename: "cap.png",
      contentType: "image/png",
      size: 100,
      width: 64,
      height: 64,
      sourceHash: "c".repeat(64),
      tag: "cap",
      createdAt: 4_000,
      maxMemes: 2,
    });
    expect(overCap).toEqual({ kind: "conflict" });
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_meme_cap'").get()).toBeUndefined();
    expect(await countUserMemes(db, "u1")).toBe(2);

    // Unused memes order by created_at DESC
    expect((await listUserMemes(db, "u1")).map((m) => m.id)).toEqual(["meme_2", "meme_1"]);

    // Touching meme_1 moves it to the top via last_used_at DESC
    expect(await touchUserMemesLastUsed(db, "u1", ["att_meme_1"], 9_000)).toBe(1);
    const listed = await listUserMemes(db, "u1");
    expect(listed.map((m) => ({ id: m.id, lastUsedAt: m.lastUsedAt }))).toEqual([
      { id: "meme_1", lastUsedAt: 9_000 },
      { id: "meme_2", lastUsedAt: null },
    ]);

    // Owner isolation on get/update/delete
    expect(await getUserMemeById(db, "u2", "meme_1")).toBeNull();
    expect(await updateUserMemeTag(db, "u2", "meme_1", "hacked")).toBeNull();
    expect(await deleteUserMeme(db, "u2", "meme_1")).toEqual({
      deleted: false,
      attachmentId: null,
      orphanedR2Keys: [],
    });

    const patched = await updateUserMemeTag(db, "u1", "meme_1", "hello");
    expect(patched?.tag).toBe("hello");
    expect((await getUserMemeByOwnerAndHash(db, "u1", "a".repeat(64)))?.id).toBe("meme_1");

    // Verify listUserMemes uses the covering order index without temp B-tree sort
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT community_user_meme.id, community_attachment.r2_key
         FROM community_user_meme
         INNER JOIN community_attachment ON community_attachment.id = community_user_meme.attachment_id
         WHERE community_user_meme.owner_user_id = ?
         ORDER BY community_user_meme.last_used_at DESC, community_user_meme.created_at DESC
         LIMIT 200`,
      )
      .all("u1") as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join(" | ");
    expect(planText).toContain("idx_community_user_meme_owner_order");
    expect(planText).not.toContain("USE TEMP B-TREE");
    expect(planText).not.toContain("SCAN");
  });

  it("protects meme attachments via the 0159 trigger when messages are deleted and cleans up R2 only when unreferenced", async () => {
    await createUserMemeWithAttachment(db, {
      id: "meme_sent",
      attachmentId: "att_sent",
      ownerUserId: "u1",
      r2Key: "memes/u1/sent",
      thumbnailR2Key: "meme-thumbnails/u1/sent",
      filename: "sent.webp",
      contentType: "image/webp",
      size: 512,
      width: 128,
      height: 128,
      sourceHash: "d".repeat(64),
      tag: "sent",
      createdAt: 1_000,
    });
    sqlite.prepare(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'att_sent', 0)",
    ).run();

    // Soft-deleting the message must NOT delete the meme-backed attachment or orphan its R2 keys
    const softDel = await softDeleteMessage(db, { messageId: "m1", channelId: "c1" });
    expect(softDel.deleted).toBe(true);
    expect(softDel.orphanedR2Keys).toEqual([]);
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_sent'").get()).toEqual({ id: "att_sent" });

    // Re-link to a second message, then delete the meme -> attachment survives because message references it
    sqlite.prepare(
      "INSERT INTO community_message (id, channel_id, seq, author_id, content, type, created_at) VALUES ('m2', 'c1', 2, 'u1', '', 'default', '2026-12-15T00:01:00.000Z')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m2', 'att_sent', 0)",
    ).run();

    const delWhileSent = await deleteUserMeme(db, "u1", "meme_sent");
    expect(delWhileSent).toEqual({
      deleted: true,
      attachmentId: "att_sent",
      orphanedR2Keys: [],
    });
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_sent'").get()).toEqual({ id: "att_sent" });

    // Deleting m2 now deletes the unreferenced attachment and returns both R2 keys
    const delMsg2 = await softDeleteMessage(db, { messageId: "m2", channelId: "c1" });
    expect(delMsg2.deleted).toBe(true);
    expect(delMsg2.orphanedR2Keys.sort()).toEqual(["meme-thumbnails/u1/sent", "memes/u1/sent"]);
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_sent'").get()).toBeUndefined();

    // Unsent meme delete immediately removes attachment & returns both R2 keys
    await createUserMemeWithAttachment(db, {
      id: "meme_unsent",
      attachmentId: "att_unsent",
      ownerUserId: "u1",
      r2Key: "memes/u1/unsent",
      thumbnailR2Key: "meme-thumbnails/u1/unsent",
      filename: "unsent.gif",
      contentType: "image/gif",
      size: 256,
      width: 64,
      height: 64,
      sourceHash: "e".repeat(64),
      tag: "",
      createdAt: 2_000,
    });
    expect((await listOwnedMemeMediaKeysForAccount(db, "u1")).sort()).toEqual([
      "meme-thumbnails/u1/unsent",
      "memes/u1/unsent",
    ]);
    const delUnsent = await deleteUserMeme(db, "u1", "meme_unsent");
    expect(delUnsent.deleted).toBe(true);
    expect(delUnsent.orphanedR2Keys.sort()).toEqual([
      "meme-thumbnails/u1/unsent",
      "memes/u1/unsent",
    ]);
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'att_unsent'").get()).toBeUndefined();
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

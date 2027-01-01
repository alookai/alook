import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import {
  getLatestUserFeedbackReply,
  listUserFeedbackForOps,
  replyToUserFeedback,
  submitFeedback,
  submitUserFeedback,
  updateUserFeedbackReplyState,
} from "../../src/db/queries/community/feedback";
import {
  BotFeedbackSchema,
  UserFeedbackReplySchema,
  UserFeedbackSchema,
} from "../../src/community/feedback";

const botMigration = readFileSync(
  new URL("../../../web/migrations/0116_community_bot_feedback.sql", import.meta.url),
  "utf8",
);
const userMigration = readFileSync(
  new URL("../../../web/migrations/0184_community_user_feedback.sql", import.meta.url),
  "utf8",
);
const userReplyMigration = readFileSync(
  new URL("../../../web/migrations/0193_community_user_feedback_reply.sql", import.meta.url),
  "utf8",
);

describe("bot feedback migration, validation and persistence", () => {
  let sqlite: Sqlite.Database;
  let db: Database;
  let queries: { sql: string; params: unknown[] }[];
  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec("CREATE TABLE user (id TEXT PRIMARY KEY); INSERT INTO user VALUES ('owner'), ('bot');");
    sqlite.exec(botMigration);
    queries = [];
    db = drizzle(sqlite, {
      logger: { logQuery(sql, params) { queries.push({ sql, params }); } },
    }) as unknown as Database;
  });
  afterEach(() => sqlite.close());
  it.each([
    "a".repeat(10240),
    "😀".repeat(2560),
    // cjk-fixture
    "中".repeat(3413) + "a",
    "a" + "\u0000".repeat(10239),
  ])("stores a full 10 KiB body with literal text and server identity", async (text) => {
    const result = await submitFeedback(db, "owner", "bot", { text });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain('insert into "community_bot_feedback"');
    expect(queries[0]!.params).toEqual([expect.any(String), "owner", "bot", text, result.createdAt]);
    expect(sqlite.prepare("SELECT * FROM community_bot_feedback").get()).toEqual({
      id: expect.any(String),
      owner_id: "owner",
      bot_id: "bot",
      text,
      created_at: result.createdAt,
    });
  });
  it("rejects blank, oversized Unicode and injected identity fields without writing", async () => {
    const invalidInputs = [
      { text: " \n\t" },
      { text: "😀".repeat(2560) + "a" },
      // cjk-fixture
      { text: "中".repeat(3414) },
      { text: "hello", ownerId: "other" },
      { text: "hello", botId: "other" },
    ];
    for (const input of invalidInputs) {
      expect(BotFeedbackSchema.safeParse(input).success).toBe(false);
      await expect(submitFeedback(db, "owner", "bot", input)).rejects.toThrow();
    }
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_bot_feedback").get()).toEqual({ n: 0 });
  });
  it("enforces the migration byte constraint and foreign keys independently", () => {
    const insert = sqlite.prepare("INSERT INTO community_bot_feedback VALUES (?, ?, ?, ?, ?)");
    expect(() => insert.run("too-big", "owner", "bot", "😀".repeat(2561), "now")).toThrow(/CHECK/);
    expect(() => insert.run("empty", "owner", "bot", "", "now")).toThrow(/CHECK/);
    expect(() => insert.run("unknown", "owner", "unknown", "feedback", "now")).toThrow(/FOREIGN KEY/);
  });
});

describe("user feedback migration, validation and persistence", () => {
  let sqlite: Sqlite.Database;
  let db: Database;
  let queries: { sql: string; params: unknown[] }[];
  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec("CREATE TABLE user (id TEXT PRIMARY KEY); INSERT INTO user VALUES ('human');");
    sqlite.exec(userMigration);
    sqlite.exec(userReplyMigration);
    queries = [];
    db = drizzle(sqlite, {
      logger: { logQuery(sql, params) { queries.push({ sql, params }); } },
    }) as unknown as Database;
  });
  afterEach(() => sqlite.close());
  it.each([
    "a".repeat(10240),
    "😀".repeat(2560),
    // cjk-fixture
    "中".repeat(3413) + "a",
    "a" + "\u0000".repeat(10239),
  ])("stores a full 10 KiB body with literal text and server user identity", async (text) => {
    const result = await submitUserFeedback(db, "human", { text });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain('insert into "community_user_feedback"');
    expect(queries[0]!.params).toEqual([expect.any(String), "human", text, result.createdAt]);
    expect(sqlite.prepare("SELECT * FROM community_user_feedback").get()).toEqual({
      id: expect.any(String),
      user_id: "human",
      text,
      created_at: result.createdAt,
      reply_text: null,
      replied_at: null,
      reply_read_at: null,
      reply_dismissed_at: null,
    });
  });
  it("rejects blank, oversized Unicode and injected identity fields without writing", async () => {
    const invalidInputs = [
      { text: " \n\t" },
      { text: "😀".repeat(2560) + "a" },
      // cjk-fixture
      { text: "中".repeat(3414) },
      { text: "hello", userId: "other" },
    ];
    for (const input of invalidInputs) {
      expect(UserFeedbackSchema.safeParse(input).success).toBe(false);
      await expect(submitUserFeedback(db, "human", input)).rejects.toThrow();
    }
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_user_feedback").get()).toEqual({ n: 0 });
  });
  it("enforces migration byte constraint, FK, and ON DELETE CASCADE", async () => {
    const insert = sqlite.prepare(
      "INSERT INTO community_user_feedback (id, user_id, text, created_at) VALUES (?, ?, ?, ?)",
    );
    expect(() => insert.run("too-big", "human", "😀".repeat(2561), "now")).toThrow(/CHECK/);
    expect(() => insert.run("empty", "human", "", "now")).toThrow(/CHECK/);
    expect(() => insert.run("unknown", "missing-user", "feedback", "now")).toThrow(/FOREIGN KEY/);

    await submitUserFeedback(db, "human", { text: "Love the calm rail." });
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_user_feedback").get()).toEqual({ n: 1 });
    sqlite.exec("DELETE FROM user WHERE id = 'human'");
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_user_feedback").get()).toEqual({ n: 0 });
  });
});

describe("user feedback team reply migration, ops listing, read/dismiss and isolation", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(
      "CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', discriminator TEXT NOT NULL DEFAULT '0000');"
      + "INSERT INTO user VALUES ('u_alice', 'Alice', '1001'), ('u_bob', 'Bob', '2002');",
    );
    sqlite.exec(userMigration);
    sqlite.exec(userReplyMigration);
    db = drizzle(sqlite) as unknown as Database;
  });
  afterEach(() => sqlite.close());

  it("supports ops list, reply, latest reply lookup, read/dismiss, cross-user isolation, and re-reply reset", async () => {
    await submitUserFeedback(db, "u_alice", { text: "Please add thread search" });
    await submitUserFeedback(db, "u_bob", { text: "Dark mode feels crisp" });

    expect(await getLatestUserFeedbackReply(db, "u_alice")).toBeNull();

    const allItems = await listUserFeedbackForOps(db, { limit: 20 });
    expect(allItems).toHaveLength(2);
    const aliceRow = allItems.find((item) => item.userId === "u_alice")!;
    expect(aliceRow.handle).toBe("Alice#1001");
    expect(aliceRow.replyText).toBeNull();

    expect(await replyToUserFeedback(db, "missing-id", { text: "Hi" })).toBeNull();

    const replied = await replyToUserFeedback(db, aliceRow.id, { text: "  Shipped in v27.1!  " });
    expect(replied).toMatchObject({
      id: aliceRow.id,
      userId: "u_alice",
      text: "Please add thread search",
      replyText: "Shipped in v27.1!",
    });

    const unrepliedOnly = await listUserFeedbackForOps(db, { unrepliedOnly: true, limit: 20 });
    expect(unrepliedOnly.map((item) => item.userId)).toEqual(["u_bob"]);

    // Alice sees unread reply; Bob sees nothing (strict user isolation)
    expect(await getLatestUserFeedbackReply(db, "u_alice")).toEqual({
      id: aliceRow.id,
      feedbackText: "Please add thread search",
      replyText: "Shipped in v27.1!",
      repliedAt: replied!.repliedAt,
      unread: true,
    });
    expect(await getLatestUserFeedbackReply(db, "u_bob")).toBeNull();

    // Cross-user IDOR attempt by Bob cannot read or dismiss Alice's reply
    expect(await updateUserFeedbackReplyState(db, "u_bob", aliceRow.id, "read")).toEqual({ updated: false });
    expect(await updateUserFeedbackReplyState(db, "u_bob", aliceRow.id, "dismiss")).toEqual({ updated: false });
    expect((await getLatestUserFeedbackReply(db, "u_alice"))?.unread).toBe(true);

    // Alice marks read -> unread becomes false, second call is idempotent
    expect(await updateUserFeedbackReplyState(db, "u_alice", aliceRow.id, "read")).toEqual({ updated: true });
    expect(await updateUserFeedbackReplyState(db, "u_alice", aliceRow.id, "read")).toEqual({ updated: false });
    expect((await getLatestUserFeedbackReply(db, "u_alice"))?.unread).toBe(false);

    // Alice dismisses -> latest reply disappears
    expect(await updateUserFeedbackReplyState(db, "u_alice", aliceRow.id, "dismiss")).toEqual({ updated: true });
    expect(await getLatestUserFeedbackReply(db, "u_alice")).toBeNull();

    // Follow-up team reply on same feedback resets read + dismissed flags cleanly
    const reReplied = await replyToUserFeedback(db, aliceRow.id, { text: "Also added mobile shortcut!" });
    expect(await getLatestUserFeedbackReply(db, "u_alice")).toEqual({
      id: aliceRow.id,
      feedbackText: "Please add thread search",
      replyText: "Also added mobile shortcut!",
      repliedAt: reReplied!.repliedAt,
      unread: true,
    });
  });

  it("never resurrects an older undismissed/unread reply after dismissing the latest reply", async () => {
    await submitUserFeedback(db, "u_alice", { text: "First note" });
    await submitUserFeedback(db, "u_alice", { text: "Second note" });
    await submitUserFeedback(db, "u_alice", { text: "Third note" });
    const items = await listUserFeedbackForOps(db, { limit: 10 });
    const fb1 = items.find((i) => i.text === "First note")!;
    const fb2 = items.find((i) => i.text === "Second note")!;
    const fb3 = items.find((i) => i.text === "Third note")!;

    // Reply to fb1 (remains unread & undismissed) then later reply to fb2
    await replyToUserFeedback(db, fb1.id, { text: "Older reply on fb1" });
    sqlite.prepare("UPDATE community_user_feedback SET replied_at = ? WHERE id = ?")
      .run("2027-01-01T08:00:00.000Z", fb1.id);

    await replyToUserFeedback(db, fb2.id, { text: "Newer reply on fb2" });
    sqlite.prepare("UPDATE community_user_feedback SET replied_at = ? WHERE id = ?")
      .run("2027-01-01T09:00:00.000Z", fb2.id);

    expect((await getLatestUserFeedbackReply(db, "u_alice"))?.id).toBe(fb2.id);

    // Dismissing fb2 must return null — never resurrect unread older fb1
    expect(await updateUserFeedbackReplyState(db, "u_alice", fb2.id, "dismiss")).toEqual({ updated: true });
    expect(await getLatestUserFeedbackReply(db, "u_alice")).toBeNull();

    // Replying to a genuinely newer fb3 surfaces fb3 immediately
    await replyToUserFeedback(db, fb3.id, { text: "Fresh reply on fb3" });
    sqlite.prepare("UPDATE community_user_feedback SET replied_at = ? WHERE id = ?")
      .run("2027-01-01T10:00:00.000Z", fb3.id);
    expect(await getLatestUserFeedbackReply(db, "u_alice")).toEqual({
      id: fb3.id,
      feedbackText: "Third note",
      replyText: "Fresh reply on fb3",
      repliedAt: "2027-01-01T10:00:00.000Z",
      unread: true,
    });
  });

  it("enforces reply byte limits in both Zod validation and SQLite CHECK constraint", async () => {
    expect(UserFeedbackReplySchema.safeParse({ text: "   \n\t " }).success).toBe(false);
    expect(UserFeedbackReplySchema.safeParse({ text: "a".repeat(10241) }).success).toBe(false);
    expect(UserFeedbackReplySchema.safeParse({ text: "ok", extra: 1 }).success).toBe(false);

    await submitUserFeedback(db, "u_alice", { text: "Check limit" });
    const [row] = await listUserFeedbackForOps(db, { limit: 5 });
    expect(() =>
      sqlite.prepare("UPDATE community_user_feedback SET reply_text = ? WHERE id = ?")
        .run("😀".repeat(2561), row!.id),
    ).toThrow(/CHECK/);
    expect(() =>
      sqlite.prepare("UPDATE community_user_feedback SET reply_text = '' WHERE id = ?")
        .run(row!.id),
    ).toThrow(/CHECK/);
  });
});

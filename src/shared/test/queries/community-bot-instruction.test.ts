import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBotOwnedBy, updateBot } from "../../src/db/queries/community/bot";
import { prepareNativeBatchStatement } from "../helpers/native-batch-prepare";

describe("bot owner bio unification updates", () => {
  let sqlite: Sqlite.Database;
  let db: ReturnType<typeof drizzle>;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        emailVerified INTEGER,
        image TEXT,
        avatarVersion INTEGER NOT NULL DEFAULT 0,
        avatarObjectKey TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT,
        discriminator TEXT NOT NULL DEFAULT '0000',
        lastRefreshContextAt TEXT
      );
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        model_name TEXT,
        reasoning_effort TEXT,
        runtime_config_revision INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        allow_remote_machines INTEGER NOT NULL DEFAULT 1,
        profile_owner_auth TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY,
        about_me TEXT DEFAULT '',
        banner_color TEXT,
        status_emoji TEXT,
        status_text TEXT DEFAULT '',
        notify_bot_memory_updates INTEGER NOT NULL DEFAULT 1
      );
    `);
    db = drizzle(sqlite);
    (db as any).batch = (statements: Array<{ toSQL: () => { sql: string; params: unknown[] } }>) =>
      sqlite.transaction(() => statements.map((statement) => {
        const query = statement.toSQL();
        const prepared = prepareNativeBatchStatement(sqlite, query);
        return prepared.reader ? prepared.all(...query.params) : prepared.run(...query.params);
      }))();
    const insertUser = sqlite.prepare(`
      INSERT INTO user
        (id, name, email, createdAt, updatedAt, isBot, ownerUserId, discriminator)
      VALUES (?, ?, ?, '2026-01-01', '2026-01-01', ?, ?, '0001')
    `);
    insertUser.run("owner_1", "Owner", "owner@example.com", 0, null);
    insertUser.run("owner_2", "Other", "other@example.com", 0, null);
    insertUser.run("bot_1", "Bot", "bot@example.com", 1, "owner_1");
    sqlite.prepare(`
      INSERT INTO community_bot_binding
        (user_id, machine_id, runtime, instruction, created_at)
      VALUES ('bot_1', 'machine_1', 'codex', 'owner role', '2026-01-01')
    `).run();
    sqlite.prepare(`
      INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text)
      VALUES ('bot_1', 'public bio', '#123456', '🛠️', 'Working')
    `).run();
  });

  afterEach(() => sqlite.close());

  it("atomically updates community_user_profile.about_me while preserving banner/status and leaving deprecated instruction untouched", async () => {
    const result = await updateBot(db as never, "bot_1", "owner_1", { description: "new role" });
    expect(result?.description).toBe("new role");
    expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get())
      .toEqual({ instruction: "owner role" });
    expect(sqlite.prepare(`
      SELECT about_me, banner_color, status_emoji, status_text
      FROM community_user_profile WHERE user_id='bot_1'
    `).get()).toEqual({
      about_me: "new role",
      banner_color: "#123456",
      status_emoji: "🛠️",
      status_text: "Working",
    });
  });

  it("inserts a community_user_profile row when missing and clears about_me without writing deprecated instruction", async () => {
    sqlite.prepare("DELETE FROM community_user_profile WHERE user_id='bot_1'").run();

    const updated = await updateBot(db as never, "bot_1", "owner_1", { description: "fresh bio" });
    expect(updated?.description).toBe("fresh bio");
    expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_1'").get())
      .toEqual({ about_me: "fresh bio" });
    expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get())
      .toEqual({ instruction: "owner role" });

    const cleared = await updateBot(db as never, "bot_1", "owner_1", { description: "" });
    expect(cleared?.description).toBe("");
    expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_1'").get())
      .toEqual({ about_me: "" });
    expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get())
      .toEqual({ instruction: "owner role" });
  });

  it("reads canonical about_me on name-only updateBot and getBotOwnedBy", async () => {
    const updated = await updateBot(db as never, "bot_1", "owner_1", { name: "Renamed" });
    expect(updated?.description).toBe("public bio");

    const owned = await getBotOwnedBy(db as never, "bot_1", "owner_1");
    expect(owned?.description).toBe("public bio");
  });

  it("requires an owner-scoped binding before updating user or community_user_profile", async () => {
    sqlite.prepare("DELETE FROM community_bot_binding WHERE user_id='bot_1'").run();
    const result = await updateBot(db as never, "bot_1", "owner_1", {
      name: "Renamed",
      description: "new role",
    });
    expect(result).toBeNull();
    expect(sqlite.prepare("SELECT name FROM user WHERE id='bot_1'").get()).toEqual({ name: "Bot" });
    expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_1'").get())
      .toEqual({ about_me: "public bio" });
  });

  it("keeps all three batch statements owner-scoped", async () => {
    const result = await updateBot(db as never, "bot_1", "owner_2", {
      name: "Stolen",
      description: "stolen role",
    });
    expect(result).toBeNull();
    expect(sqlite.prepare("SELECT name FROM user WHERE id='bot_1'").get()).toEqual({ name: "Bot" });
    expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get())
      .toEqual({ instruction: "owner role" });
    expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_1'").get())
      .toEqual({ about_me: "public bio" });

    // Also verify no profile row is inserted for an unowned bot missing a profile row.
    sqlite.prepare("DELETE FROM community_user_profile WHERE user_id='bot_1'").run();
    const missingProfileAttempt = await updateBot(db as never, "bot_1", "owner_2", {
      description: "stolen role",
    });
    expect(missingProfileAttempt).toBeNull();
    expect(sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get())
      .toBeUndefined();
  });
});

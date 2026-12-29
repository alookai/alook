import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import * as profileQueries from "../../src/db/queries/community/user-profile";
import { createDb } from "../../src/db";
import type { Database } from "../../src/db";
import { createBudgetedD1, createMigratedBudgetSqlite } from "../helpers/budget-d1";
import { createMigratedDb } from "../helpers/migrated-db";

function createDatabase() {
  const sqlite = new Sqlite(":memory:");
  try {
    sqlite.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE user (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
        emailVerified INTEGER, image TEXT, avatarVersion INTEGER NOT NULL DEFAULT 0,
        avatarObjectKey TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        isBot INTEGER NOT NULL DEFAULT 0, ownerUserId TEXT REFERENCES user(id),
        deletedAt TEXT, discriminator TEXT NOT NULL DEFAULT '0000', lastRefreshContextAt TEXT
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
        about_me TEXT DEFAULT '', banner_color TEXT, status_emoji TEXT, status_text TEXT DEFAULT '',
        notify_bot_memory_updates INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
        machine_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        model_name TEXT,
        reasoning_effort TEXT,
        runtime_config_revision INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT '2026-01-01'
      );
    `);
    const rawRows: unknown[][] = [];
    const client = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            return {
              raw: async () => {
                const rows = sqlite.prepare(sql).raw(true).all(...params) as unknown[][];
                rawRows.push(...rows.map(row => [...row]));
                return rows;
              },
              all: async () => {
                const rows = sqlite.prepare(sql).all(...params) as Record<string, unknown>[];
                rawRows.push(...rows.map(row => Object.values(row)));
                return { success: true, results: rows };
              },
              run: async () => {
                const result = sqlite.prepare(sql).run(...params);
                return { success: true, results: [], meta: { changes: result.changes, last_row_id: Number(result.lastInsertRowid) } };
              },
            };
          },
        };
      },
    };
    const db = drizzle(client as never) as unknown as Database;
    const insertUser = sqlite.prepare(`
      INSERT INTO user
        (id,name,email,image,createdAt,updatedAt,isBot,ownerUserId,deletedAt,discriminator)
      VALUES (?,?,?,?,'2026-01-01','2026-01-01',?,?,?,?)
    `);
    insertUser.run("viewer_1", "Viewer", "viewer@example.com", null, 0, null, null, "0001");
    insertUser.run("human_1", "Human", "human@example.com", "human.png", 0, null, null, "0002");
    insertUser.run("owner_1", "Owner", "owner@example.com", null, 0, null, null, "0042");
    insertUser.run("bot_1", "Helper", "bot@example.com", "bot.png", 1, "owner_1", null, "0100");
    insertUser.run("unbound_bot", "Unbound", "unbound@example.com", null, 1, "owner_1", null, "0102");
    insertUser.run("deleted_target", "Gone", "gone@example.com", null, 0, null, "2026-02-01", "0003");
    insertUser.run("deleted_owner", "Old Owner", "old-owner@example.com", null, 0, null, "2026-02-01", "0004");
    insertUser.run("orphaned_bot", "Orphan", "orphan@example.com", null, 1, "deleted_owner", null, "0101");
    sqlite.prepare(`
      INSERT INTO community_user_profile (user_id,about_me,banner_color,status_emoji,status_text)
      VALUES ('bot_1','backend bot','#123456','🛠️','Working')
    `).run();
    sqlite.prepare(`
      INSERT INTO community_bot_binding (user_id,machine_id,runtime)
      VALUES ('bot_1','machine_1','codex-app')
    `).run();
    return { sqlite, db, rawRows };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

type Store = ReturnType<typeof createDatabase>;
async function withDatabase(run: (store: Store) => Promise<void>) {
  const store = createDatabase();
  try { await run(store); } finally { store.sqlite.close(); }
}

function seedForeignProfile(sqlite: Sqlite.Database) {
  sqlite.prepare(`
    INSERT INTO community_user_profile (user_id,about_me,banner_color,status_emoji,status_text)
    VALUES ('viewer_1','Keep about','#abcdef','🎧','Keep status')
  `).run();
  return sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='viewer_1'").get();
}

function expectForeignProfile(sqlite: Sqlite.Database, before: unknown) {
  expect(sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='viewer_1'").get()).toEqual(before);
}

describe("getPublicProfileForViewer", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    const store = createDatabase();
    sqlite = store.sqlite;
    db = store.db;
  });
  afterEach(() => { if (sqlite?.open) sqlite.close(); });

  it("returns the human discriminator without bot-only identity fields", async () => {
    sqlite.prepare("UPDATE user SET avatarVersion=9 WHERE id='human_1'").run();
    await expect(profileQueries.getPublicProfileForViewer(db, "human_1", "viewer_1"))
      .resolves.toEqual({
        id: "human_1", name: "Human", discriminator: "0002", image: "human.png",
        avatarVersion: 9, aboutMe: "", bannerColor: null, statusEmoji: null,
        statusText: null, identity: { kind: "human" },
      });
  });

  it.each([null, "", "Busy"])("preserves explicit status %s through actual insert and public SQL read", async statusText => {
    await profileQueries.updateProfile(db, "human_1", { statusEmoji: null, statusText })
    expect(sqlite.prepare("SELECT status_text FROM community_user_profile WHERE user_id=?").get("human_1")).toEqual({ status_text: statusText })
    expect((await profileQueries.getPublicProfileForViewer(db, "human_1", "viewer_1"))?.statusText).toBe(statusText)
  });

  it("returns canonical public owner navigation, bot runtime, and SQL-derived viewer ownership", async () => {
    sqlite.prepare("UPDATE user SET avatarVersion=7 WHERE id='bot_1'").run();
    const ownerView = await profileQueries.getPublicProfileForViewer(db, "bot_1", "owner_1");
    expect(ownerView).toEqual({
      id: "bot_1", name: "Helper", discriminator: "0100", image: "bot.png",
      avatarVersion: 7, aboutMe: "backend bot", bannerColor: "#123456",
      statusEmoji: "🛠️", statusText: "Working",
      identity: { kind: "bot", runtime: "codex-app", ownerProfile: { id: "owner_1", handle: "Owner#0042" }, ownedByViewer: true },
    });
    const otherView = await profileQueries.getPublicProfileForViewer(db, "bot_1", "viewer_1");
    expect(otherView?.identity).toEqual({
      kind: "bot", runtime: "codex-app", ownerProfile: { id: "owner_1", handle: "Owner#0042" }, ownedByViewer: false,
    });
    const unboundView = await profileQueries.getPublicProfileForViewer(db, "unbound_bot", "viewer_1");
    expect(unboundView?.identity).toEqual({
      kind: "bot", runtime: null, ownerProfile: { id: "owner_1", handle: "Owner#0042" }, ownedByViewer: false,
    });
    expect(otherView).not.toHaveProperty("ownerUserId");
    expect(otherView).not.toHaveProperty("email");
  });

  it("does not resolve a soft-deleted target or a bot whose owner is soft-deleted", async () => {
    await expect(profileQueries.getPublicProfileForViewer(db, "deleted_target", "viewer_1"))
      .resolves.toBeNull();
    await expect(profileQueries.getPublicProfileForViewer(db, "orphaned_bot", "viewer_1"))
      .resolves.toBeNull();
  });
});

describe("getProfile", () => {
  it("returns the actual stored profile including status fields", async () => {
    await withDatabase(async store => {
      seedForeignProfile(store.sqlite);
      await expect(profileQueries.getProfile(store.db, "bot_1")).resolves.toEqual({
        userId: "bot_1",
        aboutMe: "backend bot",
        bannerColor: "#123456",
        statusEmoji: "🛠️",
        statusText: "Working",
        notifyBotMemoryUpdates: 1,
      });
      expect(new Set(store.rawRows.flat()).has("viewer_1")).toBe(false);
    });
  });

  it("returns null for a valid user without a profile despite another stored profile", async () => {
    await withDatabase(async store => {
      await expect(profileQueries.getProfile(store.db, "human_1")).resolves.toBeNull();
      expect(store.rawRows).toEqual([]);
    });
  });
});

describe("updateProfile", () => {
  it("inserts the supplied status and about fields for only the requested user", async () => {
    await withDatabase(async store => {
      const foreign = seedForeignProfile(store.sqlite);
      const beforeBot = store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get();
      await expect(profileQueries.updateProfile(store.db, "human_1", { aboutMe: "hi", statusEmoji: "🎧", statusText: "Vibing" })).resolves.toEqual({
        userId: "human_1",
        aboutMe: "hi",
        bannerColor: null,
        statusEmoji: "🎧",
        statusText: "Vibing",
        notifyBotMemoryUpdates: 1,
      });
      expect(store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='human_1'").get()).toEqual({
        user_id: "human_1",
        about_me: "hi",
        banner_color: null,
        status_emoji: "🎧",
        status_text: "Vibing",
        notify_bot_memory_updates: 1,
      });
      expect(store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual(beforeBot);
      expectForeignProfile(store.sqlite, foreign);
      expect(store.sqlite.prepare("SELECT count(*) AS count FROM community_user_profile").get()).toEqual({ count: 3 });
    });
  });

  it("persists an about-only patch without changing status or another profile", async () => {
    await withDatabase(async store => {
      const foreign = seedForeignProfile(store.sqlite);
      const result = await profileQueries.updateProfile(store.db, "bot_1", { aboutMe: "hi" });
      expect(store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual({
        user_id: "bot_1",
        about_me: "hi",
        banner_color: "#123456",
        status_emoji: "🛠️",
        status_text: "Working",
        notify_bot_memory_updates: 1,
      });
      expect(result).toEqual({
        userId: "bot_1",
        aboutMe: "hi",
        bannerColor: "#123456",
        statusEmoji: "🛠️",
        statusText: "Working",
        notifyBotMemoryUpdates: 1,
      });
      expectForeignProfile(store.sqlite, foreign);
      expect(store.sqlite.prepare("SELECT count(*) AS count FROM community_user_profile").get()).toEqual({ count: 2 });
    });
  });

  it("updates status while preserving existing about and banner facts", async () => {
    await withDatabase(async store => {
      const foreign = seedForeignProfile(store.sqlite);
      await expect(profileQueries.updateProfile(store.db, "bot_1", { statusEmoji: "🎮", statusText: "Gaming" })).resolves.toEqual({
        userId: "bot_1",
        aboutMe: "backend bot",
        bannerColor: "#123456",
        statusEmoji: "🎮",
        statusText: "Gaming",
        notifyBotMemoryUpdates: 1,
      });
      expect(store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual({
        user_id: "bot_1",
        about_me: "backend bot",
        banner_color: "#123456",
        status_emoji: "🎮",
        status_text: "Gaming",
        notify_bot_memory_updates: 1,
      });
      expectForeignProfile(store.sqlite, foreign);
    });
  });

  it("clears an existing nonnull status without overwriting other profile fields", async () => {
    await withDatabase(async store => {
      const foreign = seedForeignProfile(store.sqlite);
      await expect(profileQueries.updateProfile(store.db, "bot_1", { statusEmoji: null, statusText: null })).resolves.toEqual({
        userId: "bot_1",
        aboutMe: "backend bot",
        bannerColor: "#123456",
        statusEmoji: null,
        statusText: null,
        notifyBotMemoryUpdates: 1,
      });
      expect(store.sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual({
        user_id: "bot_1",
        about_me: "backend bot",
        banner_color: "#123456",
        status_emoji: null,
        status_text: null,
        notify_bot_memory_updates: 1,
      });
      expectForeignProfile(store.sqlite, foreign);
    });
  });
});

describe("updateBotProfileAboutMe", () => {
  it("upserts community_user_profile.about_me while preserving banner/status and leaving deprecated instruction untouched", async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.prepare(`
        INSERT INTO user (id, name, email, createdAt, updatedAt, isBot, ownerUserId, discriminator) VALUES
          ('owner_1', 'Owner', 'owner@example.com', '2026-01-01', '2026-01-01', 0, NULL, '0001'),
          ('bot_1', 'Helper', 'bot1@example.com', '2026-01-01', '2026-01-01', 1, 'owner_1', '0100'),
          ('bot_2', 'NoProfile', 'bot2@example.com', '2026-01-01', '2026-01-01', 1, 'owner_1', '0101')
      `).run();
      sqlite.prepare(`
        INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at)
        VALUES ('machine_1', 'owner_1', 'Laptop', 'host', 'darwin', 'arm64', '[]', 'online', '2026-01-01', '2026-01-01')
      `).run();
      sqlite.prepare(`
        INSERT INTO community_bot_binding (user_id, machine_id, runtime, instruction, created_at) VALUES
          ('bot_1', 'machine_1', 'codex-cli', 'old instruction', '2026-01-01'),
          ('bot_2', 'machine_1', 'codex-cli', 'other instruction', '2026-01-01')
      `).run();
      sqlite.prepare(`
        INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text)
        VALUES ('bot_1', 'old bio', '#123456', '🛠️', 'Working')
      `).run();

      const updated = await profileQueries.updateBotProfileAboutMe(db, "bot_1", "new CLI bio");
      expect(updated).toEqual({
        userId: "bot_1",
        aboutMe: "new CLI bio",
        bannerColor: "#123456",
        statusEmoji: "🛠️",
        statusText: "Working",
        notifyBotMemoryUpdates: 1,
      });
      expect(sqlite.prepare("SELECT about_me, banner_color, status_emoji, status_text FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual({
        about_me: "new CLI bio",
        banner_color: "#123456",
        status_emoji: "🛠️",
        status_text: "Working",
      });
      expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get()).toEqual({
        instruction: "old instruction",
      });
      expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_2'").get()).toEqual({
        instruction: "other instruction",
      });

      const inserted = await profileQueries.updateBotProfileAboutMe(db, "bot_2", "created bio");
      expect(inserted).toEqual({
        userId: "bot_2",
        aboutMe: "created bio",
        bannerColor: null,
        statusEmoji: null,
        statusText: "",
        notifyBotMemoryUpdates: 1,
      });
      expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_2'").get()).toEqual({
        about_me: "created bio",
      });
      expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_2'").get()).toEqual({
        instruction: "other instruction",
      });

      await profileQueries.updateBotProfileAboutMe(db, "bot_1", "");
      expect(sqlite.prepare("SELECT about_me FROM community_user_profile WHERE user_id='bot_1'").get()).toEqual({
        about_me: "",
      });
      expect(sqlite.prepare("SELECT instruction FROM community_bot_binding WHERE user_id='bot_1'").get()).toEqual({
        instruction: "old instruction",
      });
    } finally {
      sqlite.close();
    }
  });
});

describe("getResourceProfiles", () => {
  it("loads user and profile data in a single LEFT JOIN query and short-circuits empty input", async () => {
    await withDatabase(async store => {
      const executedSql: string[] = [];
      const origPrepare = store.sqlite.prepare.bind(store.sqlite);
      store.sqlite.prepare = ((sqlText: string) => {
        executedSql.push(sqlText);
        return origPrepare(sqlText);
      }) as typeof store.sqlite.prepare;

      const scope = { kind: "owner_self", ownerUserId: "owner_1" } as const;
      await expect(profileQueries.getResourceProfiles(store.db, [], scope)).resolves.toEqual([]);
      expect(executedSql).toHaveLength(0);

      const profiles = await profileQueries.getResourceProfiles(store.db, ["bot_1", "human_1", "bot_1"], scope);
      expect(executedSql).toHaveLength(1);
      expect(executedSql[0]).toMatch(/left join/i);
      expect(profiles).toHaveLength(2);
      expect(profiles.find((p) => p.id === "bot_1")).toMatchObject({
        id: "bot_1",
        name: "Helper",
        discriminator: "0100",
        aboutMe: "backend bot",
        bannerColor: "#123456",
        statusEmoji: "🛠️",
        statusText: "Working",
      });
      expect(profiles.find((p) => p.id === "human_1")).toMatchObject({
        id: "human_1",
        name: "Human",
        discriminator: "0002",
        kind: "human",
        aboutMe: "",
        bannerColor: null,
        statusEmoji: null,
        statusText: null,
      });
    });
  });
});

describe("resolveHiddenBotIdsForViewer preloadedViewerServerIds", () => {
  it("collapses friendship and shared-server lookups into 1 D1 batch wave with exact visibility parity", async () => {
    const sqlite = createMigratedBudgetSqlite();
    try {
      const now = "2026-09-27T00:00:00.000Z";
      const insertUser = sqlite.prepare(`
        INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
        VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)
      `);
      insertUser.run("viewer", "Viewer", "viewer@p.test", now, now, "0001", 0, null);
      insertUser.run("owner_vis", "OwnerVis", "ov@p.test", now, now, "0002", 0, null);
      insertUser.run("owner_hid", "OwnerHid", "oh@p.test", now, now, "0003", 0, null);
      insertUser.run("owner_other", "OwnerOther", "oo@p.test", now, now, "0004", 0, null);
      insertUser.run("bot_own", "OwnBot", "bo@bot.test", now, now, "1001", 1, "viewer");
      insertUser.run("bot_friend", "FriendBot", "bf@bot.test", now, now, "1002", 1, "owner_other");
      insertUser.run("bot_vis", "VisBot", "bv@bot.test", now, now, "1003", 1, "owner_vis");
      insertUser.run("bot_hid", "HidBot", "bh@bot.test", now, now, "1004", 1, "owner_hid");
      insertUser.run("bot_other", "OtherBot", "bot@bot.test", now, now, "1005", 1, "owner_other");

      sqlite.prepare(`
        INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
        VALUES ('s1', 'Shared', '0001', '', 'viewer', ?), ('s2', 'Other', '0002', '', 'owner_other', ?)
      `).run(now, now);
      sqlite.prepare(`
        INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
        VALUES ('m1', 's1', 'viewer', 'owner', 0, ?),
               ('m2', 's1', 'owner_vis', 'member', 0, ?),
               ('m3', 's1', 'bot_vis', 'member', 0, ?),
               ('m4', 's1', 'owner_hid', 'member', 1, ?),
               ('m5', 's1', 'bot_hid', 'member', 1, ?),
               ('m6', 's2', 'owner_other', 'owner', 0, ?),
               ('m7', 's2', 'bot_other', 'member', 0, ?)
      `).run(now, now, now, now, now, now, now);
      sqlite.prepare(`
        INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
        VALUES ('fr1', 'viewer', 'bot_friend', 'accepted', ?, ?)
      `).run(now, now);

      const candidates: profileQueries.BotMaskCandidate[] = [
        { id: "bot_own", isBot: true, ownerUserId: "viewer" },
        { id: "bot_friend", isBot: true, ownerUserId: "owner_other" },
        { id: "bot_vis", isBot: true, ownerUserId: "owner_vis" },
        { id: "bot_hid", isBot: true, ownerUserId: "owner_hid" },
        { id: "bot_other", isBot: true, ownerUserId: "owner_other" },
      ];

      const budgeted = createBudgetedD1(sqlite);
      const db = createDb(budgeted.d1);

      const unpreloaded = await profileQueries.resolveHiddenBotIdsForViewer(db, "viewer", candidates);
      expect([...unpreloaded].sort()).toEqual(["bot_hid", "bot_other"]);
      expect(budgeted.counters.d1Waves).toBe(3);

      budgeted.reset();
      const preloaded = await profileQueries.resolveHiddenBotIdsForViewer(db, "viewer", candidates, {
        preloadedViewerServerIds: ["s1"],
      });
      expect(budgeted.counters.d1Waves).toBe(1);
      expect(budgeted.counters.d1Batches).toBe(1);
      expect(budgeted.counters.d1Rpcs).toBe(1);
      expect([...preloaded].sort()).toEqual([...unpreloaded].sort());

      budgeted.reset();
      const emptyServers = await profileQueries.resolveHiddenBotIdsForViewer(db, "viewer", candidates, {
        preloadedViewerServerIds: [],
      });
      expect(budgeted.counters.d1Waves).toBe(1);
      expect(budgeted.counters.d1Batches).toBe(1);
      expect(budgeted.counters.d1Rpcs).toBe(1);
      expect([...emptyServers].sort()).toEqual(["bot_hid", "bot_other", "bot_vis"]);
    } finally {
      sqlite.close();
    }
  });
});

import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import {
  advanceReadStateRevisionsForServerDefaultNotificationChange,
} from "../../src/db/queries/community/notification-setting";
import { loadUserNotificationSettingLookup } from "../../src/db/queries/community/notification-eligibility";
import {
  findRestrictedBotsForPrivateChannelAdd,
  listOwnedBotPreferencesInServer,
  listOwnerBotsInPrivateChannel,
  listServerPreferencesForUser,
} from "../../src/db/queries/community/member";
import { transferServerOwnership } from "../../src/db/queries/community/server";
import { deleteChannelMemberAndChildParticipants } from "../../src/db/queries/community/channel";
import { createMigratedDb } from "../helpers/migrated-db";

const migration0147 = readFileSync(
  new URL("../../../web/migrations/0147_server_permissions_system.sql", import.meta.url),
  "utf8",
);

describe("migration 0147 server permissions system", () => {
  let sqlite: Sqlite.Database;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL UNIQUE,
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT,
        discriminator TEXT NOT NULL DEFAULT '0000'
      );
      CREATE TABLE community_server (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        discriminator TEXT NOT NULL DEFAULT '0000',
        description TEXT DEFAULT '',
        icon TEXT,
        official INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE community_category (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER DEFAULT 0,
        private INTEGER DEFAULT 0,
        creator_id TEXT
      );
      CREATE TABLE community_channel (
        id TEXT PRIMARY KEY,
        server_id TEXT,
        category_id TEXT,
        name TEXT,
        type TEXT NOT NULL DEFAULT 'text',
        topic TEXT DEFAULT '',
        position INTEGER DEFAULT 0,
        parent_channel_id TEXT,
        creator_id TEXT,
        message_count INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0,
        parent_message_id TEXT,
        last_message_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE community_channel_member (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        relation TEXT NOT NULL DEFAULT 'access',
        source TEXT NOT NULL DEFAULT 'added',
        added_by TEXT,
        added_at TEXT NOT NULL,
        has_unread INTEGER NOT NULL DEFAULT 1,
        UNIQUE(channel_id, user_id, relation)
      );
      CREATE TABLE community_server_member (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT DEFAULT 'member',
        joined_at TEXT NOT NULL,
        UNIQUE(server_id, user_id)
      );
      CREATE TABLE community_message (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'default',
        seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
  });

  afterEach(() => sqlite.close());

  it("adds default columns and idempotently backfills active bot owners with has_unread=0 and zero message inserts", () => {
    sqlite.exec(`
      INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt) VALUES
        ('u_creator', 'Creator', 'creator@t.test', 0, NULL, NULL),
        ('u_owner', 'Owner', 'owner@t.test', 0, NULL, NULL),
        ('u_gone_owner', 'GoneOwner', 'gone@t.test', 0, NULL, NULL),
        ('u_del_owner', 'DelOwner', 'del@t.test', 0, NULL, '2026-10-01T00:00:00Z'),
        ('b_1', 'Bot1', 'b1@t.test', 1, 'u_owner', NULL),
        ('b_2', 'Bot2', 'b2@t.test', 1, 'u_owner', NULL),
        ('b_creator', 'CreatorBot', 'bc@t.test', 1, 'u_creator', NULL),
        ('b_gone', 'GoneBot', 'bg@t.test', 1, 'u_gone_owner', NULL),
        ('b_del', 'DelBot', 'bd@t.test', 1, 'u_del_owner', NULL);

      INSERT INTO community_server (id, name, owner_id, created_at) VALUES
        ('s1', 'Srv', 'u_creator', '2026-10-01T00:00:00Z');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm1', 's1', 'u_creator', 'owner', '2026-10-01T00:00:00Z'),
        ('sm2', 's1', 'u_owner', 'member', '2026-10-01T00:00:00Z'),
        ('sm3', 's1', 'u_del_owner', 'member', '2026-10-01T00:00:00Z'),
        ('sm4', 's1', 'b_1', 'member', '2026-10-01T00:00:00Z'),
        ('sm5', 's1', 'b_2', 'member', '2026-10-01T00:00:00Z'),
        ('sm6', 's1', 'b_creator', 'member', '2026-10-01T00:00:00Z'),
        ('sm7', 's1', 'b_gone', 'member', '2026-10-01T00:00:00Z'),
        ('sm8', 's1', 'b_del', 'member', '2026-10-01T00:00:00Z');

      INSERT INTO community_category (id, server_id, name, private) VALUES
        ('cat_pub', 's1', 'Public', 0),
        ('cat_priv', 's1', 'Private', 1);

      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at) VALUES
        ('ch_pub', 's1', 'cat_pub', 'general', 'text', 'u_creator', '2026-10-01T00:00:00Z'),
        ('ch_priv_1', 's1', 'cat_priv', 'secret-1', 'text', 'u_creator', '2026-10-01T00:00:00Z'),
        ('ch_priv_2', 's1', 'cat_priv', 'secret-2', 'forum', 'u_creator', '2026-10-01T00:00:00Z');

      -- Both of u_owner's bots in ch_priv_1 (must dedupe to 1 owner row); creator's bot, gone-owner's bot, deleted-owner's bot also present.
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_c1', 'ch_priv_1', 'u_creator', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_b1', 'ch_priv_1', 'b_1', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_b2', 'ch_priv_1', 'b_2', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_bc', 'ch_priv_1', 'b_creator', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_bg', 'ch_priv_1', 'b_gone', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_bd', 'ch_priv_1', 'b_del', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_p2_b1', 'ch_priv_2', 'b_1', 'access', 'added', '2026-10-01T00:00:00Z', 0),
        ('cm_pub_b1', 'ch_pub', 'b_1', 'access', 'added', '2026-10-01T00:00:00Z', 0);
    `);

    sqlite.exec(migration0147);

    const server = sqlite
      .prepare("SELECT invite_policy, private_channel_create_policy, default_notification_level, theme FROM community_server WHERE id = 's1'")
      .get() as Record<string, string | null>;
    expect(server).toEqual({
      invite_policy: "everyone",
      private_channel_create_policy: "everyone",
      default_notification_level: "all",
      theme: null,
    });

    const channel = sqlite
      .prepare("SELECT posting_policy FROM community_channel WHERE id = 'ch_priv_1'")
      .get() as Record<string, string>;
    expect(channel).toEqual({ posting_policy: "everyone" });

    const memberPref = sqlite
      .prepare("SELECT allow_bot_in_private_without_owner FROM community_server_member WHERE server_id = 's1' AND user_id = 'u_owner'")
      .get() as Record<string, number>;
    expect(memberPref).toEqual({ allow_bot_in_private_without_owner: 0 });

    const addedOwnerRows = sqlite
      .prepare("SELECT channel_id, user_id, relation, source, added_by, has_unread FROM community_channel_member WHERE id LIKE 'mig0147_%' ORDER BY channel_id")
      .all() as Array<Record<string, unknown>>;
    expect(addedOwnerRows).toEqual([
      { channel_id: "ch_priv_1", user_id: "u_owner", relation: "access", source: "added", added_by: null, has_unread: 0 },
      { channel_id: "ch_priv_2", user_id: "u_owner", relation: "access", source: "added", added_by: null, has_unread: 0 },
    ]);

    const messageCount = (sqlite.prepare("SELECT COUNT(*) AS c FROM community_message").get() as { c: number }).c;
    expect(messageCount).toBe(0);

    // Re-running the backfill statement must be a no-op (idempotent).
    const backfillOnly = migration0147.slice(migration0147.indexOf("INSERT OR IGNORE"));
    sqlite.exec(backfillOnly);
    const totalOwnerRows = (
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM community_channel_member WHERE user_id = 'u_owner' AND relation = 'access'")
        .get() as { c: number }
    ).c;
    expect(totalOwnerRows).toBe(2);
  });
});

describe("migrated schema query plans for server permissions queries", () => {
  it("runs new bot-privacy, ownership, and server-default-notification queries on full migrated schema without table scans or temp B-trees", async () => {
    const migrated = createMigratedDb();
    try {
      const { sqlite } = migrated;
      sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
          ('u1', 'Owner', 'u1@t.test', 0, NULL, NULL, '0001'),
          ('u2', 'Member', 'u2@t.test', 0, NULL, NULL, '0002'),
          ('b1', 'Bot1', 'b1@t.test', 1, 'u1', NULL, '0003'),
          ('b_outside', 'BotOutside', 'bout@t.test', 1, 'u1', NULL, '0004'),
          ('b_deleted', 'BotDeleted', 'bdel@t.test', 1, 'u1', '2026-10-02T00:00:00Z', '0005'),
          ('b_other', 'BotOther', 'both@t.test', 1, 'u2', NULL, '0006');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('s1', 'Srv', '1000', 'u1', '2026-10-01T00:00:00Z'),
          ('s2', 'OtherSrv', '1001', 'u1', '2026-10-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
          ('m1', 's1', 'u1', 'owner', 0, '2026-10-01T00:00:00Z'),
          ('m2', 's1', 'u2', 'member', 1, '2026-10-01T00:00:00Z'),
          ('m3', 's1', 'b1', 'member', 0, '2026-10-01T00:00:00Z'),
          ('m4', 's1', 'b_deleted', 'member', 1, '2026-10-01T00:00:00Z'),
          ('m5', 's1', 'b_other', 'member', 1, '2026-10-01T00:00:00Z'),
          ('m6', 's2', 'b_outside', 'member', 1, '2026-10-01T00:00:00Z');
        INSERT INTO community_category (id, server_id, name, private) VALUES
          ('cat1', 's1', 'Private', 1);
        INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at) VALUES
          ('c1', 's1', 'cat1', 'room', 'text', 'u2', '2026-10-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
          ('cm1', 'c1', 'b1', 'access', 'added', '2026-10-01T00:00:00Z', 0);
      `);

      // Capture every real Drizzle-generated SQL statement + bound args and verify its EXPLAIN QUERY PLAN.
      const capturedSql: Array<{ label: string; sql: string; args: unknown[] }> = [];
      let currentLabel = "";
      const originalPrepare = sqlite.prepare.bind(sqlite);
      (sqlite as any).prepare = (source: string) => {
        const stmt = originalPrepare(source);
        if (!currentLabel || source.trim().toUpperCase().startsWith("EXPLAIN ")) {
          return stmt;
        }
        const label = currentLabel;
        const wrapMethod = (method: "all" | "get" | "run") => {
          const orig = (stmt as any)[method].bind(stmt);
          (stmt as any)[method] = (...args: unknown[]) => {
            capturedSql.push({ label, sql: source, args });
            return orig(...args);
          };
        };
        wrapMethod("all");
        wrapMethod("get");
        wrapMethod("run");
        return stmt;
      };
      const baseDb = drizzle(sqlite) as unknown as Database & { batch?: (stmts: any[]) => Promise<any[]> };
      const db = Object.assign(baseDb, {
        batch: async (stmts: Array<Promise<unknown>>) => {
          const out: unknown[] = [];
          for (const stmt of stmts) out.push(await stmt);
          return out;
        },
      }) as unknown as Database;

      currentLabel = "listOwnedBotPreferencesInServer";
      const memberBots = await listOwnedBotPreferencesInServer(db, "s1", "u1");
      expect(memberBots.map((b) => b.botId)).toEqual(["b1"]);
      expect((await listOwnedBotPreferencesInServer(db, "s2", "u1")).map((b) => b.botId)).toEqual(["b_outside"]);
      expect((await listOwnedBotPreferencesInServer(db, "s1", "u2")).map((b) => b.botId)).toEqual(["b_other"]);

      currentLabel = "listServerPreferencesForUser";
      const u1Prefs = await listServerPreferencesForUser(db, "u1");
      expect(u1Prefs).toEqual([
        {
          serverId: "s1",
          allowBotInPrivateWithoutOwner: false,
          hideMyBots: false,
          botAccessMode: "read_write",
          memberOwnedBotIds: ["b1"],
          botPreferences: [
            {
              botId: "b1",
              hideMyBots: false,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_write",
            },
          ],
        },
      ]);
      const u2Prefs = await listServerPreferencesForUser(db, "u2");
      expect(u2Prefs).toEqual([
        {
          serverId: "s1",
          allowBotInPrivateWithoutOwner: false,
          hideMyBots: true,
          botAccessMode: "read_write",
          memberOwnedBotIds: ["b_other"],
          botPreferences: [
            {
              botId: "b_other",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_write",
            },
          ],
        },
      ]);

      currentLabel = "findRestrictedBotsForPrivateChannelAdd";
      const restricted = await findRestrictedBotsForPrivateChannelAdd(db, {
        serverId: "s1",
        channelId: "c1",
        channelCreatorId: "u2",
        candidateUserIds: ["b1", "u2"],
      });
      expect([...restricted]).toEqual(["b1"]);

      currentLabel = "listOwnerBotsInPrivateChannel";
      const ownerBots = await listOwnerBotsInPrivateChannel(db, "s1", "c1", "u1");
      expect(ownerBots).toEqual([
        {
          userId: "b1",
          name: "Bot1",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: false,
        },
      ]);

      currentLabel = "advanceReadStateRevisionsForServerDefaultNotificationChange";
      const revisions = await advanceReadStateRevisionsForServerDefaultNotificationChange(db, "s1");
      expect(revisions.map((r) => r.userId).sort()).toEqual(["u1", "u2"]);

      currentLabel = "loadUserNotificationSettingLookup(includeServerDefaults)";
      const lookup = await loadUserNotificationSettingLookup(db, "u1", { includeServerDefaults: true });
      expect(lookup.serverDefaultByServerId?.get("s1")).toBe("all");

      currentLabel = "transferServerOwnership";
      const transfer = await transferServerOwnership(db, {
        serverId: "s1",
        currentOwnerId: "u1",
        targetUserId: "u2",
      });
      expect(transfer.ok).toBe(true);

      // Seed u1 in c1 so deleteChannelMemberAndChildParticipants runs the full guarded cascade.
      sqlite.exec(`
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
          ('cm2', 'c1', 'u1', 'access', 'added', '2026-10-01T00:01:00Z', 0);
      `);
      currentLabel = "deleteChannelMemberAndChildParticipants(extraBotUserIds)";
      const leaveRes = await deleteChannelMemberAndChildParticipants(db, "c1", "u1", {
        requireSurvivingHuman: true,
        extraBotUserIds: ["b1"],
      });
      expect(leaveRes.status).toBe("removed");

      currentLabel = "";
      expect(capturedSql.length).toBeGreaterThanOrEqual(10);
      for (const { label, sql, args } of capturedSql) {
        const trimmed = sql.trim().toUpperCase();
        if (!trimmed.startsWith("SELECT") && !trimmed.startsWith("UPDATE") && !trimmed.startsWith("DELETE")) {
          continue;
        }
        const planRows = originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
        const planText = planRows.map((row) => row.detail).join(" | ");
        expect(planText, `[${label}] full table scan in: ${sql}`).not.toMatch(/\bSCAN\s+(community_|user\b)/i);
        // Pre-existing buildCreatorHandoffStatement sorts scoped successors with ORDER BY added_at/joined_at LIMIT 1;
        // every new permissions/privacy/notification/ownership query must have zero temp B-trees.
        if (label !== "deleteChannelMemberAndChildParticipants(extraBotUserIds)" || !sql.includes("set \"creator_id\"")) {
          expect(planText, `[${label}] temp B-tree in: ${sql}`).not.toMatch(/USE TEMP B-TREE/i);
        }
      }
    } finally {
      migrated.sqlite.close();
    }
  });
});

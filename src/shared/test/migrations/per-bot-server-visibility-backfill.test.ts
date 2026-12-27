import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = resolve(
  testDirectory,
  "../../../web/migrations/0179_per_bot_server_visibility_backfill.sql",
);

describe("0179 per-bot server visibility backfill migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("backfills bot member rows via index-driven EQP with diff-guard, fail-closes orphans, leaves humans intact, and is idempotent", () => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT
      );
      CREATE INDEX idx_user_isBot_deletedAt_id_lookup
        ON user (isBot, deletedAt, id);
      CREATE TABLE community_server_member (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        hide_my_bots INTEGER NOT NULL DEFAULT 1,
        allow_bot_in_private_without_owner INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX idx_server_member_unique
        ON community_server_member (server_id, user_id);
      CREATE INDEX idx_server_member_user
        ON community_server_member (user_id);
    `);

    sqlite.prepare(`
      INSERT INTO user (id, isBot, ownerUserId) VALUES
        ('owner_open', 0, NULL),
        ('owner_hidden', 0, NULL),
        ('owner_absent', 0, NULL),
        ('bot_open_1', 1, 'owner_open'),
        ('bot_open_2', 1, 'owner_open'),
        ('bot_hidden_1', 1, 'owner_hidden'),
        ('bot_already_synced', 1, 'owner_hidden'),
        ('bot_orphan', 1, 'owner_absent')
    `).run();

    sqlite.prepare(`
      INSERT INTO community_server_member (
        id, server_id, user_id, hide_my_bots, allow_bot_in_private_without_owner
      ) VALUES
        ('m_owner_open', 'srv_1', 'owner_open', 0, 1),
        ('m_owner_hidden', 'srv_1', 'owner_hidden', 1, 0),
        ('m_bot_open_1', 'srv_1', 'bot_open_1', 1, 0),
        ('m_bot_open_2', 'srv_1', 'bot_open_2', 1, 0),
        ('m_bot_hidden_1', 'srv_1', 'bot_hidden_1', 0, 1),
        ('m_bot_already_synced', 'srv_1', 'bot_already_synced', 1, 0),
        ('m_bot_orphan', 'srv_1', 'bot_orphan', 0, 1)
    `).run();

    const migrationSql = readFileSync(migrationPath, "utf8");

    // Verify EQP uses covering index + user_id index (0 full-table SCAN on community_server_member).
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${migrationSql}`)
      .all() as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join("\n");
    expect(planText).not.toMatch(/\bSCAN\b/);
    expect(planText).toMatch(/SEARCH bot_sm USING INDEX idx_server_member_user/);
    expect(planText).toMatch(/SEARCH owner_sm USING INDEX idx_server_member_unique/);

    // Only the 4 mismatched bot rows are written; already-matching bot & human rows are untouched.
    const firstRun = sqlite.prepare(migrationSql).run();
    expect(firstRun.changes).toBe(4);

    const expected = [
      { user_id: "bot_already_synced", hide_my_bots: 1, allow_bot_in_private_without_owner: 0 },
      { user_id: "bot_hidden_1", hide_my_bots: 1, allow_bot_in_private_without_owner: 0 },
      { user_id: "bot_open_1", hide_my_bots: 0, allow_bot_in_private_without_owner: 1 },
      { user_id: "bot_open_2", hide_my_bots: 0, allow_bot_in_private_without_owner: 1 },
      { user_id: "bot_orphan", hide_my_bots: 1, allow_bot_in_private_without_owner: 0 },
      { user_id: "owner_hidden", hide_my_bots: 1, allow_bot_in_private_without_owner: 0 },
      { user_id: "owner_open", hide_my_bots: 0, allow_bot_in_private_without_owner: 1 },
    ];

    const queryRows = () =>
      sqlite!
        .prepare(`
          SELECT user_id, hide_my_bots, allow_bot_in_private_without_owner
          FROM community_server_member
          ORDER BY user_id
        `)
        .all();

    expect(queryRows()).toEqual(expected);

    // Re-running writes 0 rows (diff-guard + idempotent).
    const secondRun = sqlite.prepare(migrationSql).run();
    expect(secondRun.changes).toBe(0);
    expect(queryRows()).toEqual(expected);
  });
});

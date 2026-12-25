import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migration0177Sql = readFileSync(
  resolve(testDirectory, "../../../web/migrations/0177_drop_retired_workbench_tables.sql"),
  "utf8",
);

const RETIRED_TABLES = [
  "work_project",
  "work_thread_daily_token_usage",
  "work_thread_meta",
] as const;

const RETIRED_INDEXES = [
  "idx_work_project_machine",
  "idx_work_project_owner_updated",
  "idx_work_thread_daily_token_usage_owner_day",
  "idx_work_thread_meta_archived_at",
  "idx_work_thread_meta_auto_archive",
  "idx_work_thread_meta_machine_status",
  "idx_work_thread_meta_owner_updated",
  "idx_work_thread_meta_project",
  "uq_work_project_owner_machine_cwd",
] as const;

describe("0177 drop retired workbench tables migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("drops all three retired tables and their nine indexes cleanly under foreign_keys=ON, preserves live rows, and is idempotent", () => {
    const setup = createMigratedDb({ throughMigration: "0176_bot_mark_hold_by.sql" });
    sqlite = setup.sqlite;
    const t0 = "2026-12-25T00:00:00.000Z";

    // Seed live parent rows AND populated rows across all three retired tables, including FK work_thread_meta.project_id -> work_project.id.
    sqlite.exec(`
      INSERT INTO user (id, name, email, createdAt, updatedAt, discriminator, isBot)
      VALUES ('u_owner', 'Owner', 'owner@test.dev', '${t0}', '${t0}', '0001', 0);

      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at)
      VALUES ('mach_1', 'u_owner', 'Mac', 'online', '${t0}', '${t0}');

      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES
        ('ch_wt', NULL, 'Legacy Work', 'work_thread', 'u_owner', '${t0}'),
        ('ch_dm', NULL, NULL, 'dm', 'u_owner', '${t0}');

      INSERT INTO work_project (id, owner_user_id, machine_id, name, cwd, created_at, updated_at)
      VALUES ('wp_1', 'u_owner', 'mach_1', 'alook', '/tmp/alook', '${t0}', '${t0}');

      INSERT INTO work_thread_meta (channel_id, owner_user_id, project_id, machine_id, runtime, status, archived_at, created_at, updated_at)
      VALUES ('ch_wt', 'u_owner', 'wp_1', 'mach_1', 'claude', 'idle', NULL, '${t0}', '${t0}');

      INSERT INTO work_thread_daily_token_usage (machine_id, owner_user_id, day, input_tokens, output_tokens, cache_tokens, active_ms, updated_at)
      VALUES ('mach_1', 'u_owner', '2026-12-25', 100, 50, 10, 5000, '${t0}');
    `);

    const tablesBefore = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('work_project', 'work_thread_meta', 'work_thread_daily_token_usage') ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tablesBefore).toEqual([...RETIRED_TABLES]);

    const indexesBefore = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('work_project', 'work_thread_meta', 'work_thread_daily_token_usage') AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexesBefore).toEqual([...RETIRED_INDEXES]);

    // Apply 0177 twice to verify idempotency and FK-safe drop order.
    sqlite.exec(migration0177Sql);
    sqlite.exec(migration0177Sql);

    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('work_project', 'work_thread_meta', 'work_thread_daily_token_usage')")
        .all(),
    ).toEqual([]);
    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_work_project_machine','idx_work_project_owner_updated','idx_work_thread_daily_token_usage_owner_day','idx_work_thread_meta_archived_at','idx_work_thread_meta_auto_archive','idx_work_thread_meta_machine_status','idx_work_thread_meta_owner_updated','idx_work_thread_meta_project','uq_work_project_owner_machine_cwd')")
        .all(),
    ).toEqual([]);

    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(sqlite.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);

    // Live rows survived intact.
    expect(sqlite.prepare("SELECT id FROM user").all()).toEqual([{ id: "u_owner" }]);
    expect(sqlite.prepare("SELECT id FROM community_machine").all()).toEqual([{ id: "mach_1" }]);
    expect(sqlite.prepare("SELECT id, type FROM community_channel ORDER BY id").all()).toEqual([
      { id: "ch_dm", type: "dm" },
      { id: "ch_wt", type: "work_thread" },
    ]);
  });

  it("produces a clean full migration chain through 0177 with zero retired tables", () => {
    const setup = createMigratedDb();
    sqlite = setup.sqlite;

    expect(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('work_project', 'work_thread_meta', 'work_thread_daily_token_usage')")
        .all(),
    ).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(sqlite.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);
  });
});

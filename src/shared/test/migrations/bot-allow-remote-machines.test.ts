import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = resolve(
  testDirectory,
  "../../../web/migrations/0165_bot_allow_remote_machines.sql",
);

describe("0165 bot allow_remote_machines migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("defaults existing bot bindings to allow_remote_machines = 1", () => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      INSERT INTO community_bot_binding (
        user_id, machine_id, runtime, instruction, created_at
      ) VALUES ('bot_1', 'cm_A', 'codex', 'role', '2026-12-20');
    `);

    sqlite.exec(readFileSync(migrationPath, "utf8"));

    expect(sqlite.prepare("SELECT user_id, allow_remote_machines FROM community_bot_binding").get()).toEqual({
      user_id: "bot_1",
      allow_remote_machines: 1,
    });
  });
});

import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = resolve(
  testDirectory,
  "../../../web/migrations/0166_community_attachment_upload_scope.sql",
);

describe("0166 community_attachment upload_scope migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("defaults existing attachments to upload_scope = 'human' with NULL remote_machine_id and persists explicit scopes", () => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE community_attachment (
        id TEXT PRIMARY KEY,
        uploader_id TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        thumbnail_r2_key TEXT,
        filename TEXT NOT NULL,
        content_type TEXT,
        size INTEGER,
        width INTEGER,
        height INTEGER,
        pii_filters TEXT,
        display_mode TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO community_attachment (
        id, uploader_id, r2_key, filename, content_type, size, created_at
      ) VALUES ('att_legacy', 'u_1', 'attachments/sha256/abc', 'secret.txt', 'text/plain', 42, '2026-12-20');
    `);

    sqlite.exec(readFileSync(migrationPath, "utf8"));

    expect(
      sqlite.prepare("SELECT id, upload_scope, remote_machine_id FROM community_attachment WHERE id = 'att_legacy'").get(),
    ).toEqual({
      id: "att_legacy",
      upload_scope: "human",
      remote_machine_id: null,
    });

    sqlite.prepare(`
      INSERT INTO community_attachment (
        id, uploader_id, r2_key, filename, content_type, size, upload_scope, remote_machine_id, created_at
      ) VALUES ('att_remote', 'bot_1', 'attachments/sha256/def', 'log.txt', 'text/plain', 10, 'remote_clone', 'cm_B', '2026-12-22')
    `).run();

    expect(
      sqlite.prepare("SELECT id, upload_scope, remote_machine_id FROM community_attachment WHERE id = 'att_remote'").get(),
    ).toEqual({
      id: "att_remote",
      upload_scope: "remote_clone",
      remote_machine_id: "cm_B",
    });
  });
});

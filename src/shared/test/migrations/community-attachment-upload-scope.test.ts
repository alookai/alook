import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getBotAttachableAttachmentById, getOwnedAttachmentById, getReadableAttachmentById } from "../../src/db/queries/community/attachment";
import { createMessage, isMessageAttachmentConflict } from "../../src/db/queries/community/message";
import { communityWriteDb } from "../helpers/community-write-db";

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

  it("keeps pre-0166 migrated server-channel rows readable & forwardable by humans and bots while blocking 1:1 DM outward forwarding and remote_clone re-binding", async () => {
    const fixture = communityWriteDb();
    sqlite = fixture.sqlite;

    // Recreate community_attachment with pre-0166 columns (no upload_scope / remote_machine_id),
    // seed legacy server-channel and 1:1 DM uploads, then run migration 0166 SQL directly.
    sqlite.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE community_attachment;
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
      PRAGMA foreign_keys = ON;
      INSERT INTO user(id, isBot) VALUES ('bot_legacy', 1);
      UPDATE community_channel SET server_id = 's1' WHERE id = 'channel';
      INSERT INTO community_channel(id, server_id, type, created_at) VALUES
        ('dest', 's1', 'text', 'now'),
        ('owner_dm', NULL, 'dm', 'now');
      INSERT INTO community_channel_member(id, channel_id, user_id, relation, added_at) VALUES
        ('dm_a', 'owner_dm', 'author', 'access', 'now'),
        ('dm_b', 'owner_dm', 'bot_legacy', 'access', 'now');
      INSERT INTO community_server_member(id, server_id, user_id) VALUES
        ('m1', 's1', 'author'),
        ('m2', 's1', 'peer'),
        ('m3', 's1', 'bot_legacy');
      INSERT INTO community_attachment(id, uploader_id, r2_key, filename, content_type, size, created_at) VALUES
        ('att_legacy_server', 'author', 'attachments/sha256/legacy-s', 'report.pdf', 'application/pdf', 120, '2026-12-20'),
        ('att_legacy_dm', 'author', 'attachments/sha256/legacy-dm', 'private.pdf', 'application/pdf', 80, '2026-12-20'),
        ('att_legacy_bot_unsent', 'bot_legacy', 'attachments/sha256/legacy-b', 'bot.txt', 'text/plain', 30, '2026-12-20');
      INSERT INTO community_message(id, channel_id, seq, author_id, content, created_at) VALUES
        ('msg_legacy_srv', 'channel', 1, 'author', 'legacy server file', '2026-12-20'),
        ('msg_legacy_dm', 'owner_dm', 1, 'author', 'legacy dm file', '2026-12-20');
      UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id IN ('channel', 'owner_dm');
      INSERT INTO community_message_attachment(message_id, attachment_id, position) VALUES
        ('msg_legacy_srv', 'att_legacy_server', 0),
        ('msg_legacy_dm', 'att_legacy_dm', 0);
    `);

    sqlite.exec(readFileSync(migrationPath, "utf8"));

    // 1. Pre-0166 rows default to upload_scope='human' and remain readable/downloadable.
    expect(await getReadableAttachmentById(fixture.db, "att_legacy_server", "peer")).toMatchObject({
      id: "att_legacy_server",
      uploadScope: "human",
      remoteMachineId: null,
    });
    expect(await getReadableAttachmentById(fixture.db, "att_legacy_dm", "bot_legacy")).toMatchObject({
      id: "att_legacy_dm",
      uploadScope: "human",
    });

    // 2. Both humans and bots can still forward pre-0166 server-channel attachments across channels!
    const humanFwd = await createMessage(fixture.db, {
      authorId: "peer",
      authorKind: "human",
      channelId: "dest",
      content: "human forwarding legacy server file",
      attachmentIds: ["att_legacy_server"],
    });
    expect(humanFwd?.id).toBeTruthy();

    const botServerFwd = await createMessage(fixture.db, {
      authorId: "bot_legacy",
      authorKind: "bot",
      channelId: "dest",
      content: "bot forwarding legacy server file",
      attachmentIds: ["att_legacy_server"],
    });
    expect(botServerFwd?.id).toBeTruthy();
    expect(await getBotAttachableAttachmentById(fixture.db, "att_legacy_server", "bot_legacy")).toMatchObject({
      id: "att_legacy_server",
    });

    // 3. Pre-0166 1:1 DM attachment can be reused inside the SAME DM, but is REJECTED for bot/work_thread outward forwarding!
    const botSameDm = await createMessage(fixture.db, {
      authorId: "bot_legacy",
      authorKind: "bot",
      channelId: "owner_dm",
      content: "reuse within same dm",
      attachmentIds: ["att_legacy_dm"],
    });
    expect(botSameDm?.id).toBeTruthy();

    const botDmOutErr = await createMessage(fixture.db, {
      authorId: "bot_legacy",
      authorKind: "bot",
      channelId: "dest",
      content: "leak legacy dm outward",
      attachmentIds: ["att_legacy_dm"],
    }).catch((err) => err);
    expect(isMessageAttachmentConflict(botDmOutErr)).toBe(true);
    expect(await getBotAttachableAttachmentById(fixture.db, "att_legacy_dm", "bot_legacy")).toBeNull();

    const wtDmOutErr = await createMessage(fixture.db, {
      authorId: "author",
      authorKind: "human",
      attachmentUploadScope: "work_thread",
      channelId: "dest",
      content: "rebind legacy dm outward from work thread",
      attachmentIds: ["att_legacy_dm"],
    }).catch((err) => err);
    expect(isMessageAttachmentConflict(wtDmOutErr)).toBe(true);

    // 4. Pre-0166 rows are rejected for work_thread own-upload lookup and remote_clone scoped lookup.
    expect(
      await getOwnedAttachmentById(fixture.db, "att_legacy_dm", "author", { uploadScope: "work_thread" }),
    ).toBeNull();
    expect(
      await getOwnedAttachmentById(fixture.db, "att_legacy_bot_unsent", "bot_legacy", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toBeNull();
  });
});

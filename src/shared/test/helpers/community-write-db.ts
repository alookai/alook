import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { Database } from "../../src/db";

export function communityWriteDb() {
  const sqlite = new Sqlite(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE user (
      id TEXT PRIMARY KEY,
      isBot INTEGER NOT NULL DEFAULT 0,
      ownerUserId TEXT,
      deletedAt TEXT
    );
    INSERT INTO user (id) VALUES ('author'), ('peer');
    CREATE TABLE community_bot_binding (user_id TEXT PRIMARY KEY REFERENCES user(id), is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE community_channel (
      id TEXT PRIMARY KEY, server_id TEXT, category_id TEXT, name TEXT,
      type TEXT NOT NULL DEFAULT 'text', topic TEXT DEFAULT '', position INTEGER DEFAULT 0,
      parent_channel_id TEXT REFERENCES community_channel(id), creator_id TEXT,
      message_count INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
      parent_message_id TEXT REFERENCES community_message(id), last_message_at TEXT, created_at TEXT NOT NULL,
      posting_policy TEXT NOT NULL DEFAULT 'everyone',
      bot_default_permission TEXT NOT NULL DEFAULT 'write',
      default_notification_level TEXT,
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_visible_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX thread_anchor ON community_channel(parent_channel_id, parent_message_id) WHERE parent_message_id IS NOT NULL;
    CREATE TABLE community_channel_member (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES community_channel(id),
      user_id TEXT NOT NULL REFERENCES user(id), relation TEXT NOT NULL DEFAULT 'access',
      source TEXT NOT NULL DEFAULT 'added', added_by TEXT, added_at TEXT NOT NULL,
      has_unread INTEGER NOT NULL DEFAULT 1,
      UNIQUE(channel_id, user_id, relation)
    );
    CREATE TABLE community_message (
      id TEXT PRIMARY KEY, author_id TEXT NOT NULL REFERENCES user(id), content TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'default', mention_type TEXT, reply_to_id TEXT, embeds TEXT,
      created_at TEXT NOT NULL, channel_id TEXT NOT NULL REFERENCES community_channel(id),
      seq INTEGER NOT NULL, friendship_id TEXT, client_nonce TEXT, deleted_at TEXT,
      author_role TEXT NOT NULL DEFAULT 'member', mention_ids_json TEXT
    );
    CREATE UNIQUE INDEX uq_community_message_channel_seq ON community_message(channel_id, seq) WHERE seq > 0;
    CREATE UNIQUE INDEX uq_message_author_client_nonce ON community_message(author_id, client_nonce) WHERE client_nonce IS NOT NULL;
    CREATE TABLE community_question_todo (
      user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES community_message(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      dismissed_at TEXT,
      answered_at TEXT,
      PRIMARY KEY (user_id, message_id)
    );
    CREATE INDEX idx_community_question_todo_user_active ON community_question_todo(user_id, created_at DESC, message_id DESC) WHERE dismissed_at IS NULL;
    CREATE INDEX idx_community_question_todo_user_pending ON community_question_todo(user_id, created_at DESC, message_id DESC) WHERE dismissed_at IS NULL AND answered_at IS NULL;
    CREATE INDEX idx_community_question_todo_message_id_lookup ON community_question_todo(message_id);
    CREATE INDEX idx_community_question_todo_channel_id_lookup ON community_question_todo(channel_id);
    CREATE TABLE community_read_state_revision (user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, full_sync_revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE account_channel_cursor (
      account_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
      participating INTEGER NOT NULL DEFAULT 0,
      floor_seq INTEGER NOT NULL DEFAULT 0,
      read_seq INTEGER NOT NULL DEFAULT 0,
      read_message_id TEXT,
      read_at TEXT,
      has_unread INTEGER NOT NULL DEFAULT 0,
      updated_rev INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, channel_id)
    );
    CREATE INDEX idx_cursor_account_unread ON account_channel_cursor(account_id, channel_id) WHERE participating = 1 AND has_unread = 1;
    CREATE INDEX idx_cursor_channel_part_account ON account_channel_cursor(channel_id, participating, account_id);
    CREATE INDEX idx_cursor_account_rev ON account_channel_cursor(account_id, updated_rev);
    CREATE TABLE community_attachment (
      id TEXT PRIMARY KEY, uploader_id TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES community_channel(id),
      message_id TEXT REFERENCES community_message(id) ON DELETE CASCADE, position INTEGER DEFAULT 0,
      r2_key TEXT NOT NULL DEFAULT 'original', thumbnail_r2_key TEXT, filename TEXT NOT NULL DEFAULT 'file',
      content_type TEXT, size INTEGER, width INTEGER, height INTEGER, created_at TEXT NOT NULL DEFAULT 'now'
    );
    CREATE TABLE community_mention (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES community_message(id), user_id TEXT NOT NULL REFERENCES user(id),
      kind TEXT NOT NULL DEFAULT 'mention', read INTEGER DEFAULT 0, created_at TEXT,
      channel_id TEXT, message_seq INTEGER
    );
    CREATE TABLE community_message_tag (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES community_message(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
      tag TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT 'now'
    );
    CREATE UNIQUE INDEX uq_message_tag ON community_message_tag(message_id, tag);
    CREATE TABLE community_funnel_analytics_event (
      id TEXT PRIMARY KEY NOT NULL,
      owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
      event_name TEXT NOT NULL,
      conversation_type TEXT,
      source_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      claimed_at TEXT
    );
    CREATE TABLE community_category (id TEXT PRIMARY KEY, private INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE community_server_member (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', allow_bot_in_private_without_owner INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE community_friendship (id TEXT PRIMARY KEY, requester_id TEXT NOT NULL, addressee_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE activity (sent INTEGER NOT NULL);
    INSERT INTO activity VALUES (0);
    INSERT INTO community_channel (id, type, created_at) VALUES ('channel', 'text', 'now');
  `);
  sqlite.exec(readFileSync(fileURLToPath(new URL("../../../web/migrations/0106_community_attachment_reuse.sql", import.meta.url).href), "utf8"));
  sqlite.exec(readFileSync(fileURLToPath(new URL("../../../web/migrations/0156_community_attachment_pii_filters.sql", import.meta.url).href), "utf8"));
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS community_page (`
    + `id TEXT PRIMARY KEY, archive_attachment_id TEXT, owner_user_id TEXT, `
    + `bot_id TEXT, type TEXT NOT NULL DEFAULT 'page', excerpt TEXT);`
    + `CREATE UNIQUE INDEX IF NOT EXISTS uq_community_page_archive`
    + ` ON community_page(archive_attachment_id);`
    + `CREATE TABLE IF NOT EXISTS community_message_page (`
    + `message_id TEXT NOT NULL, page_id TEXT NOT NULL, PRIMARY KEY (message_id, page_id));`
    + `CREATE INDEX IF NOT EXISTS idx_community_message_page_page`
    + ` ON community_message_page(page_id, message_id);`
    + `CREATE TABLE IF NOT EXISTS community_page_writer (`
    + `page_id TEXT NOT NULL, user_id TEXT NOT NULL, granted_by TEXT, created_at TEXT NOT NULL, `
    + `PRIMARY KEY (page_id, user_id));`
    + `CREATE INDEX IF NOT EXISTS idx_community_page_writer_page_created`
    + ` ON community_page_writer(page_id, created_at, user_id);`
    + `CREATE INDEX IF NOT EXISTS idx_community_page_writer_user`
    + ` ON community_page_writer(user_id, page_id);`
    + `CREATE INDEX IF NOT EXISTS idx_community_page_writer_granted_by`
    + ` ON community_page_writer(granted_by) WHERE granted_by IS NOT NULL;`,
  );
  sqlite.exec(readFileSync(fileURLToPath(new URL("../../../web/migrations/0159_community_user_meme.sql", import.meta.url).href), "utf8"));
  sqlite.exec(readFileSync(fileURLToPath(new URL("../../../web/migrations/0162_community_member_hide_my_bots.sql", import.meta.url).href), "utf8"));
  sqlite.exec(readFileSync(fileURLToPath(new URL("../../../web/migrations/0166_community_attachment_upload_scope.sql", import.meta.url).href), "utf8"));
  sqlite.exec(
    readFileSync(
      fileURLToPath(
        new URL("../../../web/migrations/0180_bot_server_access_mode.sql", import.meta.url).href,
      ),
      "utf8",
    ),
  );
  const orm = drizzle(sqlite);
  const batchSizes: number[][] = [];
  const db = orm as unknown as Database;
  (db as any).batch = async (statements: any[]) => {
    batchSizes.push(statements.map((statement) => statement.toSQL().params.length));
    return sqlite.transaction(() => statements.map((statement) => {
      const query = statement.toSQL();
      return sqlite.prepare(query.sql).reader ? statement.all() : statement.run();
    }))();
  };
  return { sqlite, db, batchSizes };
}

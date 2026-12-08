import Sqlite from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const migrationPath = resolve(
  testDirectory,
  "../../../web/migrations/0143_unify_bot_bio_about_me.sql",
);

describe("0143 unify bot bio on community_user_profile.about_me migration", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => sqlite?.close());

  it("backfills missing/empty about_me from instruction, converges diverged instruction, preserves profile fields, and is idempotent", () => {
    sqlite = new Sqlite(":memory:");
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        isBot INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY,
        about_me TEXT DEFAULT '',
        banner_color TEXT,
        status_emoji TEXT,
        status_text TEXT DEFAULT ''
      );
    `);

    const exactInstruction = "  Exact bot bio\nwith newlines  ";
    sqlite.prepare(`
      INSERT INTO user (id, isBot) VALUES
        ('human_1', 0),
        ('bot_missing_profile', 1),
        ('bot_empty_about', 1),
        ('bot_null_about', 1),
        ('bot_diverged_nonempty', 1),
        ('bot_empty_instruction', 1),
        ('bot_both_empty', 1)
    `).run();

    sqlite.prepare(`
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, instruction, created_at) VALUES
        ('bot_missing_profile', 'm1', 'codex', ?, '2026-01-01'),
        ('bot_empty_about', 'm1', 'codex', 'From settings', '2026-01-01'),
        ('bot_null_about', 'm1', 'codex', 'From null row', '2026-01-01'),
        ('bot_diverged_nonempty', 'm1', 'codex', 'Stale instruction', '2026-01-01'),
        ('bot_empty_instruction', 'm1', 'codex', '', '2026-01-01'),
        ('bot_both_empty', 'm1', 'codex', '', '2026-01-01')
    `).run(exactInstruction);

    sqlite.prepare(`
      INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text) VALUES
        ('human_1', '', '#111111', '🎧', 'Human status'),
        ('bot_empty_about', '', '#123456', '🛠️', 'Working'),
        ('bot_null_about', NULL, '#abcdef', '⚡', 'Ready'),
        ('bot_diverged_nonempty', 'Canonical CLI bio', '#222222', '🤖', 'Online'),
        ('bot_empty_instruction', 'Self-set bio', NULL, NULL, '')
    `).run();

    const migrationSql = readFileSync(migrationPath, "utf8");
    sqlite.exec(migrationSql);

    const expectedProfiles = [
      {
        user_id: "bot_diverged_nonempty",
        about_me: "Canonical CLI bio",
        banner_color: "#222222",
        status_emoji: "🤖",
        status_text: "Online",
      },
      {
        user_id: "bot_empty_about",
        about_me: "From settings",
        banner_color: "#123456",
        status_emoji: "🛠️",
        status_text: "Working",
      },
      {
        user_id: "bot_empty_instruction",
        about_me: "Self-set bio",
        banner_color: null,
        status_emoji: null,
        status_text: "",
      },
      {
        user_id: "bot_missing_profile",
        about_me: exactInstruction,
        banner_color: null,
        status_emoji: null,
        status_text: "",
      },
      {
        user_id: "bot_null_about",
        about_me: "From null row",
        banner_color: "#abcdef",
        status_emoji: "⚡",
        status_text: "Ready",
      },
      {
        user_id: "human_1",
        about_me: "",
        banner_color: "#111111",
        status_emoji: "🎧",
        status_text: "Human status",
      },
    ];

    const expectedBindings = [
      { user_id: "bot_both_empty", instruction: "" },
      { user_id: "bot_diverged_nonempty", instruction: "Canonical CLI bio" },
      { user_id: "bot_empty_about", instruction: "From settings" },
      { user_id: "bot_empty_instruction", instruction: "Self-set bio" },
      { user_id: "bot_missing_profile", instruction: exactInstruction },
      { user_id: "bot_null_about", instruction: "From null row" },
    ];

    expect(sqlite.prepare(`
      SELECT user_id, about_me, banner_color, status_emoji, status_text
      FROM community_user_profile
      ORDER BY user_id
    `).all()).toEqual(expectedProfiles);

    expect(sqlite.prepare(`
      SELECT user_id, instruction
      FROM community_bot_binding
      ORDER BY user_id
    `).all()).toEqual(expectedBindings);

    // Re-running the migration is a safe no-op.
    sqlite.exec(migrationSql);

    expect(sqlite.prepare(`
      SELECT user_id, about_me, banner_color, status_emoji, status_text
      FROM community_user_profile
      ORDER BY user_id
    `).all()).toEqual(expectedProfiles);

    expect(sqlite.prepare(`
      SELECT user_id, instruction
      FROM community_bot_binding
      ORDER BY user_id
    `).all()).toEqual(expectedBindings);
  });
});

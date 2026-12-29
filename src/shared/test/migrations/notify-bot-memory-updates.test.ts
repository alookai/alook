import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { createOrGetDM } from "../../src/db/queries/community/dm"
import { createMessage } from "../../src/db/queries/community/message"
import {
  getNotifyBotMemoryUpdates,
  getProfile,
  setNotifyBotMemoryUpdates,
  updateProfile,
} from "../../src/db/queries/community/user-profile"
import { createMigratedDb, createMigratedSqlite } from "../helpers/migrated-db"

const migration0185 = readFileSync(
  new URL("../../../web/migrations/0185_notify_bot_memory_updates.sql", import.meta.url),
  "utf8",
)

describe("community_user_profile notify_bot_memory_updates migration 0185", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite({ throughMigration: "0184_community_user_feedback.sql" })
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator)
      VALUES
        ('u_existing', 'Existing', 'existing@example.test', 1, '2026-12-29', '2026-12-29', '0001'),
        ('u_no_profile', 'NoProfile', 'noprofile@example.test', 1, '2026-12-29', '2026-12-29', '0002');
      INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text)
      VALUES ('u_existing', 'Keep bio', '#112233', '🎧', 'Vibing');
    `)
    sqlite.exec(migration0185)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("defaults existing and missing profile rows to true, upserts without clobbering profile fields, and survives bio/status saves", async () => {
    expect(await getNotifyBotMemoryUpdates(db, "u_existing")).toBe(true)
    expect(await getNotifyBotMemoryUpdates(db, "u_no_profile")).toBe(true)

    expect(await setNotifyBotMemoryUpdates(db, "u_existing", false)).toEqual({
      notifyBotMemoryUpdates: false,
    })
    expect(await getNotifyBotMemoryUpdates(db, "u_existing")).toBe(false)
    expect(await getProfile(db, "u_existing")).toEqual({
      userId: "u_existing",
      aboutMe: "Keep bio",
      bannerColor: "#112233",
      statusEmoji: "🎧",
      statusText: "Vibing",
      notifyBotMemoryUpdates: 0,
    })

    await updateProfile(db, "u_existing", {
      aboutMe: "Updated bio",
      statusEmoji: "🚀",
      statusText: "Shipping",
    })
    expect(await getNotifyBotMemoryUpdates(db, "u_existing")).toBe(false)
    expect(await getProfile(db, "u_existing")).toEqual({
      userId: "u_existing",
      aboutMe: "Updated bio",
      bannerColor: "#112233",
      statusEmoji: "🚀",
      statusText: "Shipping",
      notifyBotMemoryUpdates: 0,
    })

    expect(await setNotifyBotMemoryUpdates(db, "u_no_profile", false)).toEqual({
      notifyBotMemoryUpdates: false,
    })
    expect(await getProfile(db, "u_no_profile")).toEqual({
      userId: "u_no_profile",
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: "",
      notifyBotMemoryUpdates: 0,
    })

    expect(await setNotifyBotMemoryUpdates(db, "u_no_profile", true)).toEqual({
      notifyBotMemoryUpdates: true,
    })
    expect(await getNotifyBotMemoryUpdates(db, "u_no_profile")).toBe(true)
  })

  it("keeps DM unread state clear for silent system memory updates while marking regular chat messages unread", async () => {
    const migrated = createMigratedDb()
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId)
        VALUES
          ('u_owner', 'Owner', 'owner@example.test', 1, '2026-12-29', '2026-12-29', '0001', 0, NULL),
          ('u_bot', 'HelperBot', 'bot@example.test', 1, '2026-12-29', '2026-12-29', '0002', 1, 'u_owner');
      `)
      const dm = await createOrGetDM(migrated.db, { userId1: "u_owner", userId2: "u_bot" })
      const silent = await createMessage(migrated.db, {
        authorId: "u_bot",
        authorKind: "bot",
        channelId: dm.id,
        content: "Updated memory (1 line)",
        type: "system",
        skipAuthorWatermark: true,
      })
      expect(silent.type).toBe("system")
      expect(
        migrated.sqlite
          .prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = ?")
          .get(dm.id),
      ).toEqual({ last_seq: 1, last_visible_seq: 0 })
      expect(
        migrated.sqlite
          .prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = ?")
          .get(dm.id),
      ).toEqual({ has_unread: 0 })

      const regular = await createMessage(migrated.db, {
        authorId: "u_bot",
        authorKind: "bot",
        channelId: dm.id,
        content: "Error alert",
        skipAuthorWatermark: true,
      })
      expect(regular.type).toBe("default")
      expect(
        migrated.sqlite
          .prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = ?")
          .get(dm.id),
      ).toEqual({ last_seq: 2, last_visible_seq: 2 })
      expect(
        migrated.sqlite
          .prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = ?")
          .get(dm.id),
      ).toEqual({ has_unread: 1 })
    } finally {
      migrated.sqlite.close()
    }
  })
})

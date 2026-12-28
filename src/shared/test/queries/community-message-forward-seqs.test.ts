import { drizzle } from "drizzle-orm/better-sqlite3"
import { describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import * as schema from "../../src/db/schema"
import { listBotAttachableAttachmentsByIds } from "../../src/db/queries/community/attachment"
import { getMessagesBySeqsInScope } from "../../src/db/queries/community/message"
import { listBotPublishableHouseholdResources } from "../../src/db/queries/community/page"
import { createMigratedSqlite } from "../helpers/migrated-db"

describe("bot forward batched DB queries", () => {
  it("fetches positive-seq messages, attachable attachments, and Pages in batched queries", async () => {
    const raw = createMigratedSqlite()
    const db = drizzle(raw, { schema }) as unknown as Database
    try {
      const now = "2026-12-28T00:00:00.000Z"
      raw.exec(`
        INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, ownerUserId, createdAt, updatedAt)
        VALUES
          ('u_owner', 'Alice', 'alice@example.test', 1, '0001', 0, NULL, '${now}', '${now}'),
          ('u_bot', 'Maia', 'maia@bot.test', 1, '6751', 1, 'u_owner', '${now}', '${now}');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('srv_1', 'studio', '0042', 'u_owner', '${now}');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES
          ('mem_1', 'srv_1', 'u_owner', 'owner', '${now}'),
          ('mem_2', 'srv_1', 'u_bot', 'member', '${now}');
        INSERT INTO community_channel (id, server_id, type, name, created_at)
        VALUES
          ('ch_1', 'srv_1', 'text', 'general', '${now}'),
          ('ch_2', 'srv_1', 'text', 'digest', '${now}'),
          ('dm_1', NULL, 'dm', NULL, '${now}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
        VALUES
          ('cm_1', 'dm_1', 'u_owner', 'access', '${now}'),
          ('cm_2', 'dm_1', 'u_bot', 'access', '${now}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at)
        VALUES
          ('m_0', 'ch_1', 'u_owner', 'legacy-zero', 0, '${now}'),
          ('m_1', 'ch_1', 'u_owner', 'first', 1, '${now}'),
          ('m_2', 'ch_1', 'u_owner', 'second', 2, '${now}'),
          ('m_dm', 'dm_1', 'u_owner', 'dm-secret', 1, '${now}'),
          ('m_other', 'ch_2', 'u_owner', 'other-channel', 1, '${now}');
        INSERT INTO community_attachment (
          id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
        )
        VALUES
          ('att_pub', 'u_owner', 'r2/pub.txt', 'pub.txt', 'text/plain', 10, 'human', '${now}'),
          ('att_dm', 'u_owner', 'r2/dm.txt', 'dm.txt', 'text/plain', 10, 'human', '${now}');
        INSERT INTO community_message_attachment (message_id, attachment_id, position)
        VALUES
          ('m_1', 'att_pub', 0),
          ('m_dm', 'att_dm', 0);
        INSERT INTO community_page (
          id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
        )
        VALUES
          ('page_pub', 'doc_pub', 'att_pub', 'u_owner', 'u_bot', 'docs', 'Public Doc', '${now}'),
          ('page_dm', 'doc_dm', 'att_dm', 'u_owner', 'u_bot', 'docs', 'DM Doc', '${now}');
        INSERT INTO community_message_page (message_id, page_id)
        VALUES
          ('m_1', 'page_pub'),
          ('m_dm', 'page_dm');
      `)

      expect(await getMessagesBySeqsInScope(db, [0, -1], { channelId: "ch_1" })).toEqual([])
      const rows = await getMessagesBySeqsInScope(db, [2, 1, 2, 0], { channelId: "ch_1" })
      expect(rows.map((r) => ({ id: r.id, seq: r.seq, content: r.content })).sort((a, b) => a.seq - b.seq)).toEqual([
        { id: "m_1", seq: 1, content: "first" },
        { id: "m_2", seq: 2, content: "second" },
      ])

      const plan = raw
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM community_message WHERE channel_id = ? AND seq > 0 AND seq IN (?, ?)",
        )
        .all("ch_1", 1, 2) as Array<{ detail: string }>
      expect(plan.some((p) => p.detail.includes("community_message") && p.detail.includes("USING"))).toBe(true)

      expect(await listBotAttachableAttachmentsByIds(db, [], "u_bot", { targetChannelId: "ch_2" })).toEqual([])
      const attachable = await listBotAttachableAttachmentsByIds(
        db,
        ["att_pub", "att_dm"],
        "u_bot",
        { targetChannelId: "ch_2" },
      )
      expect(attachable.map((r) => r.id)).toEqual(["att_pub"])

      const emptyPages = await listBotPublishableHouseholdResources(db, {
        pageIds: [],
        botId: "u_bot",
        targetChannelId: "ch_2",
      })
      expect(emptyPages).toEqual([])
      const pages = await listBotPublishableHouseholdResources(db, {
        pageIds: ["page_pub", "page_dm"],
        botId: "u_bot",
        targetChannelId: "ch_2",
      })
      const byId = Object.fromEntries(pages.map((entry) => [entry.page.id, entry.canPublish]))
      expect(byId).toEqual({ page_pub: true, page_dm: false })
    } finally {
      raw.close()
    }
  })
})

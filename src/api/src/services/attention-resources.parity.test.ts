import { queries } from "@alook/shared/db"
import { describe, expect, it } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { hydrateAttentionResources } from "./attention-resources"

describe("hydrateAttentionResources preloadedAccessMemberships parity", () => {
  it("produces an identical AccountAttentionSnapshot while skipping the redundant community_channel_member read", async () => {
    const loggedSql: string[] = []
    const handle = createMigratedDb({ logQuery: (sql) => loggedSql.push(sql) })
    try {
      handle.sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, createdAt, updatedAt) VALUES
          ('u_alice', 'Alice', 'alice@example.test', 1, '0001', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ('u_bob', 'Bob', 'bob@example.test', 1, '0002', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('srv_1', 'Alook', '5620', 'u_alice', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_1', 'srv_1', 'u_alice', 'owner', '2026-01-01T00:00:00.000Z'),
          ('sm_2', 'srv_1', 'u_bob', 'member', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_category (id, server_id, name, position, private, creator_id)
        VALUES ('cat_priv', 'srv_1', 'Vault', 0, 1, 'u_alice');
        INSERT INTO community_channel (id, server_id, category_id, name, type, position, created_at, last_message_at, last_seq, last_visible_seq, creator_id) VALUES
          ('ch_pub', 'srv_1', NULL, 'general', 'text', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:01:00.000Z', 1, 1, 'u_alice'),
          ('ch_priv', 'srv_1', 'cat_priv', 'vault', 'text', 1, '2026-01-01T00:00:00.000Z', '2026-01-02T00:02:00.000Z', 1, 1, 'u_alice'),
          ('dm_1', NULL, NULL, NULL, 'dm', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:03:00.000Z', 1, 1, NULL);
        INSERT INTO community_message (id, channel_id, author_id, seq, content, type, created_at) VALUES
          ('m_pub_1', 'ch_pub', 'u_bob', 1, 'hello @Alice#0001', 'default', '2026-01-02T00:01:00.000Z'),
          ('m_priv_1', 'ch_priv', 'u_bob', 1, 'vault note', 'default', '2026-01-02T00:02:00.000Z'),
          ('m_dm_1', 'dm_1', 'u_bob', 1, 'dm ping', 'default', '2026-01-02T00:03:00.000Z');
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at, last_message_at, last_seq, last_visible_seq)
        VALUES ('th_1', 'srv_1', 'Side', 'thread', 'ch_pub', 'm_pub_1', 0, '2026-01-02T00:01:30.000Z', '2026-01-02T00:04:00.000Z', 1, 1);
        INSERT INTO community_message (id, channel_id, author_id, seq, content, type, created_at)
        VALUES ('m_th_1', 'th_1', 'u_bob', 1, 'thread reply', 'default', '2026-01-02T00:04:00.000Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
          ('cm_priv_a', 'ch_priv', 'u_alice', 'access', 'added', '2026-01-01T00:00:00.000Z'),
          ('cm_priv_b', 'ch_priv', 'u_bob', 'access', 'added', '2026-01-01T00:00:00.000Z'),
          ('cm_dm_a', 'dm_1', 'u_alice', 'access', 'added', '2026-01-01T00:00:00.000Z'),
          ('cm_dm_b', 'dm_1', 'u_bob', 'access', 'added', '2026-01-01T00:00:00.000Z'),
          ('cm_th_a', 'th_1', 'u_alice', 'notify', 'spoke', '2026-01-02T00:01:30.000Z');
        INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
        VALUES ('u_alice', 'th_1', 1, 0, 0, NULL, NULL, 1, 0);
        INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq)
        VALUES ('mn_1', 'm_pub_1', 'u_alice', 'mention', 0, '2026-01-02T00:01:00.000Z', 'ch_pub', 1);
      `)

      const result = await queries.communityAttention.getAccountAttentionProjectionWithChannels(
        handle.db,
        "u_alice",
        50,
        { includeReadState: true },
      )
      expect(result.accessMemberships?.length).toBeGreaterThan(0)

      loggedSql.length = 0
      const withPreloaded = await hydrateAttentionResources(
        handle.db,
        "u_alice",
        result.projection,
        false,
        result.prefetchedChannels,
        {
          preloadedViewerServerIds: result.viewerServerIds,
          preloadedAccessMemberships: result.accessMemberships,
          readState: result.readState,
        },
      )
      expect(loggedSql.some((s) => /from\s+"community_channel_member"/i.test(s))).toBe(false)

      loggedSql.length = 0
      const withoutPreloaded = await hydrateAttentionResources(
        handle.db,
        "u_alice",
        result.projection,
        false,
        result.prefetchedChannels,
        {
          preloadedViewerServerIds: result.viewerServerIds,
          readState: result.readState,
        },
      )
      expect(loggedSql.some((s) => /from\s+"community_channel_member"/i.test(s))).toBe(true)
      expect(withPreloaded).toEqual(withoutPreloaded)
      expect(withPreloaded.resources.memberships.every((m) => m.relation === "access")).toBe(true)
    } finally {
      handle.sqlite.close()
    }
  })
})

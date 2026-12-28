import { buildDecisionCardEmbed, DECISION_CARD_MESSAGE_TYPE } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { describe, expect, it } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { hydrateAttentionResources, readCommunityResourceBundle } from "./attention-resources"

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

  it("hydrates reply messages, reply media, and decision-card state in one batch", async () => {
    const loggedSql: string[] = []
    const handle = createMigratedDb({ logQuery: (sql) => loggedSql.push(sql) })
    try {
      const qEmbed = JSON.stringify([
        buildDecisionCardEmbed(
          {
            summary: "Ship?",
            questions: [
              { id: "q1", question: "Ship now?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
            ],
          },
          [{ userId: "u_alice", handle: "Alice#0001" }],
        ),
      ])
      const t0 = "2026-01-01T00:00:00.000Z"
      handle.sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, createdAt, updatedAt) VALUES
          ('u_alice', 'Alice', 'alice@example.test', 1, '0001', 0, '${t0}', '${t0}'),
          ('u_bob', 'Bob', 'bob@example.test', 1, '0002', 0, '${t0}', '${t0}'),
          ('u_carol', 'Carol', 'carol@example.test', 1, '0003', 0, '${t0}', '${t0}');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('srv_1', 'Alook', '5620', 'u_alice', '${t0}');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_1', 'srv_1', 'u_alice', 'owner', '${t0}'),
          ('sm_2', 'srv_1', 'u_bob', 'member', '${t0}'),
          ('sm_3', 'srv_1', 'u_carol', 'member', '${t0}');
        INSERT INTO community_channel
          (id, server_id, name, type, position, created_at, last_message_at, last_seq, last_visible_seq, creator_id)
        VALUES
          ('ch_1', 'srv_1', 'general', 'text', 0, '${t0}', '2026-01-02T00:05:00.000Z', 4, 4, 'u_alice');
        INSERT INTO community_message
          (id, channel_id, author_id, seq, content, type, reply_to_id, embeds, created_at)
        VALUES
          ('m_orig', 'ch_1', 'u_bob', 1, 'original target', 'default', NULL, NULL, '2026-01-02T00:01:00.000Z'),
          (
            'm_reply_mention', 'ch_1', 'u_bob', 2, 'replying @Alice#0001', 'default', 'm_orig', NULL,
            '2026-01-02T00:02:00.000Z'
          ),
          (
            'm_q', 'ch_1', 'u_bob', 3, 'Ship? @Alice#0001', '${DECISION_CARD_MESSAGE_TYPE}', NULL, '${qEmbed}',
            '2026-01-02T00:03:00.000Z'
          ),
          ('m_q_ans', 'ch_1', 'u_carol', 4, 'Yes!', 'default', 'm_q', NULL, '2026-01-02T00:04:00.000Z'),
          (
            'm_q_extra', 'ch_1', 'u_bob', 5, 'Extra Q?', '${DECISION_CARD_MESSAGE_TYPE}', NULL, '${qEmbed}',
            '2026-01-02T00:05:00.000Z'
          ),
          (
            'm_reply_to_q', 'ch_1', 'u_bob', 6, 'ping @Alice#0001', 'default', 'm_q_extra', NULL,
            '2026-01-02T00:06:00.000Z'
          );
        INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, created_at)
        VALUES ('att_orig', 'u_bob', 'attachments/a1.png', 'a1.png', 'image/png', 128, '2026-01-02T00:01:00.000Z');
        INSERT INTO community_message_attachment (message_id, attachment_id, position)
        VALUES ('m_orig', 'att_orig', 0);
        INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at)
        VALUES ('rx_orig', 'm_orig', 'u_alice', '👍', '2026-01-02T00:01:30.000Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
          ('mn_1', 'm_reply_mention', 'u_alice', 'reply', 0, '2026-01-02T00:02:00.000Z', 'ch_1', 2),
          ('mn_2', 'm_reply_to_q', 'u_alice', 'reply', 0, '2026-01-02T00:06:00.000Z', 'ch_1', 6);
        INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at, dismissed_at) VALUES
          ('u_alice', 'm_q', 'ch_1', '2026-01-02T00:03:00.000Z', NULL),
          ('u_alice', 'm_q_extra', 'ch_1', '2026-01-02T00:05:00.000Z', '2026-01-02T00:05:30.000Z');
      `)

      const result = await queries.communityAttention.getAccountAttentionProjectionWithChannels(
        handle.db,
        "u_alice",
        50,
      )
      loggedSql.length = 0
      const batchedSnap = await hydrateAttentionResources(
        handle.db,
        "u_alice",
        result.projection,
        false,
        result.prefetchedChannels,
        {
          preloadedViewerServerIds: result.viewerServerIds,
          preloadedAccessMemberships: result.accessMemberships,
        },
      )

      // Compare against unbatched fallback (db without .batch) for 100% parity
      const unbatchedDb = Object.assign(Object.create(Object.getPrototypeOf(handle.db)), handle.db, {
        batch: undefined,
      })
      const unbatchedSnap = await hydrateAttentionResources(
        unbatchedDb,
        "u_alice",
        result.projection,
        false,
        result.prefetchedChannels,
        {
          preloadedViewerServerIds: result.viewerServerIds,
          preloadedAccessMemberships: result.accessMemberships,
        },
      )

      expect(batchedSnap).toEqual(unbatchedSnap)
      const origMsg = batchedSnap.resources.messages.find((m) => m.id === "m_orig")
      expect(origMsg?.attachments).toHaveLength(1)
      expect(origMsg?.reactions).toHaveLength(1)
      const qMsg = batchedSnap.resources.messages.find((m) => m.id === "m_q")
      expect(qMsg?.embeds?.[0]).toMatchObject({ respondedUserIds: ["u_carol"], viewerDismissed: false })

      // P0-1: when both root message (m_orig with att_orig) and its reply are in messageIds,
      // attachments on m_orig must never be duplicated.
      const overlapBundle = await readCommunityResourceBundle(handle.db, "u_alice", {
        channelIds: ["ch_1"],
        messageIds: ["m_orig", "m_reply_mention"],
        prefetchedChannels: result.prefetchedChannels,
      })
      const overlapUnbatched = await readCommunityResourceBundle(unbatchedDb, "u_alice", {
        channelIds: ["ch_1"],
        messageIds: ["m_orig", "m_reply_mention"],
        prefetchedChannels: result.prefetchedChannels,
      })
      expect(overlapBundle).toEqual(overlapUnbatched)
      expect(overlapBundle.messages.find((m) => m.id === "m_orig")?.attachments).toHaveLength(1)

      // P1-1: partial prefetchedMessages still hydrates prefetched message's reply target + media.
      const [prefetchedReply] = await queries.communityMessage.getMessagesByIdsInChannels(
        handle.db,
        ["m_reply_mention"],
        ["ch_1"],
      )
      expect(prefetchedReply).toBeDefined()
      const partialBatched = await readCommunityResourceBundle(handle.db, "u_alice", {
        channelIds: ["ch_1"],
        messageIds: ["m_reply_mention", "m_q"],
        prefetchedChannels: result.prefetchedChannels,
        prefetchedMessages: [prefetchedReply!],
      })
      const partialUnbatched = await readCommunityResourceBundle(unbatchedDb, "u_alice", {
        channelIds: ["ch_1"],
        messageIds: ["m_reply_mention", "m_q"],
        prefetchedChannels: result.prefetchedChannels,
        prefetchedMessages: [prefetchedReply!],
      })
      expect(partialBatched).toEqual(partialUnbatched)
      const hydratedReply = partialBatched.messages.find((m) => m.id === "m_reply_mention")
      expect(hydratedReply?.replyTo?.id).toBe("m_orig")
      expect(partialBatched.messages.find((m) => m.id === "m_orig")?.attachments).toHaveLength(1)
      expect(partialBatched.messages.find((m) => m.id === "m_orig")?.reactions).toHaveLength(1)
    } finally {
      handle.sqlite.close()
    }
  })
})

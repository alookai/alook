import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../src/db";
import {
  canCommunicateInServerChannel,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelMember,
  requireMessageSurfaceAccess,
} from "../../src/community/permissions";
import { getThreadChannelByParentMessage } from "../../src/db/queries/community/channel";
import { getMessage } from "../../src/db/queries/community/message";
import { batchReadThreadCreatePreflight } from "../../src/db/queries/community/thread-create-preflight";
import { createBudgetedD1, createMigratedBudgetSqlite } from "../helpers/budget-d1";

describe("batchReadThreadCreatePreflight (real migrated SQLite)", () => {
  let sqlite: DatabaseSync;
  let budgeted: ReturnType<typeof createBudgetedD1>;
  let db: Database;

  beforeEach(() => {
    sqlite = createMigratedBudgetSqlite();
    sqlite.exec("PRAGMA foreign_keys = OFF;");
    budgeted = createBudgetedD1(sqlite);
    db = createDb(budgeted.d1);
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, avatarVersion, deletedAt) VALUES
        ('u_owner', 'Owner', 'owner@t.test', '0001', 0, NULL, 1, NULL),
        ('u_admin', 'Admin', 'admin@t.test', '0002', 0, NULL, 1, NULL),
        ('u_member', 'Member', 'member@t.test', '0003', 0, NULL, 1, NULL),
        ('u_poster', 'Poster', 'poster@t.test', '0004', 0, NULL, 1, NULL),
        ('u_perm_read', 'PermRead', 'permread@t.test', '0005', 0, NULL, 1, NULL),
        ('u_perm_none', 'PermNone', 'permnone@t.test', '0006', 0, NULL, 1, NULL),
        ('u_removed', 'Removed', 'removed@t.test', '0007', 0, NULL, 1, NULL),
        ('u_outsider', 'Outsider', 'outsider@t.test', '0008', 0, NULL, 1, NULL),
        ('b_visible', 'VisBot', 'visbot@t.test', '9001', 1, 'u_owner', 1, NULL),
        ('b_hidden', 'HidBot', 'hidbot@t.test', '9002', 1, 'u_admin', 1, NULL),
        ('b_revoked', 'RevBot', 'revbot@t.test', '9003', 1, 'u_owner', 1, NULL);

      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('b_visible', 'm_1', 'claude', 1, '2026-10-01T00:00:00.000Z'),
        ('b_hidden', 'm_1', 'claude', 1, '2026-10-01T00:00:00.000Z'),
        ('b_revoked', 'm_1', 'claude', 0, '2026-10-01T00:00:00.000Z');

      INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES
        ('s1', 'alook', '5620', '', 'u_owner', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots, allow_bot_in_private_without_owner) VALUES
        ('sm_owner', 's1', 'u_owner', 'owner', '2026-10-01T00:00:00.000Z', 0, 0),
        ('sm_admin', 's1', 'u_admin', 'admin', '2026-10-01T00:00:01.000Z', 1, 0),
        ('sm_member', 's1', 'u_member', 'member', '2026-10-01T00:00:02.000Z', 1, 0),
        ('sm_poster', 's1', 'u_poster', 'member', '2026-10-01T00:00:03.000Z', 1, 0),
        ('sm_perm_read', 's1', 'u_perm_read', 'member', '2026-10-01T00:00:04.000Z', 1, 0),
        ('sm_perm_none', 's1', 'u_perm_none', 'member', '2026-10-01T00:00:05.000Z', 1, 0),
        ('sm_visbot', 's1', 'b_visible', 'member', '2026-10-01T00:00:06.000Z', 1, 0),
        ('sm_hidbot', 's1', 'b_hidden', 'member', '2026-10-01T00:00:07.000Z', 1, 0);

      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_pub', 's1', 'Public', 0, 0, 'u_owner'),
        ('cat_priv', 's1', 'Private', 1, 1, 'u_owner');

      INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, posting_policy, bot_default_permission, created_at) VALUES
        ('ch_pub', 's1', 'cat_pub', 'general', 'text', 0, 'u_owner', 'everyone', 'read', '2026-10-01T00:00:00.000Z'),
        ('ch_ro', 's1', 'cat_pub', 'announcements', 'text', 1, 'u_owner', 'admins_only', 'write', '2026-10-01T00:00:00.000Z'),
        ('ch_bot_none', 's1', 'cat_pub', 'human-only', 'text', 2, 'u_owner', 'everyone', 'none', '2026-10-01T00:00:00.000Z'),
        ('ch_priv', 's1', 'cat_priv', 'secret', 'text', 3, 'u_member', 'everyone', 'write', '2026-10-01T00:00:00.000Z'),
        ('grp_1', NULL, NULL, 'Squad', 'group_dm', 0, 'u_owner', 'everyone', 'write', '2026-10-01T00:00:00.000Z'),
        ('dm_1', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', 'write', '2026-10-01T00:00:00.000Z'),
        ('dm_blk', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', 'write', '2026-10-01T00:00:00.000Z'),
        ('wt_1', NULL, NULL, 'Work', 'work_thread', 0, 'u_owner', 'everyone', 'write', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_poster', 'ch_ro', 'u_poster', 'poster', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_pr', 'ch_pub', 'u_perm_read', 'perm_read', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_pn', 'ch_pub', 'u_perm_none', 'perm_none', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_priv_m', 'ch_priv', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_priv_bot', 'ch_priv', 'b_visible', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_grp_owner', 'grp_1', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_grp_member', 'grp_1', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm1_a', 'dm_1', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm1_b', 'dm_1', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dmb_a', 'dm_blk', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dmb_b', 'dm_blk', 'u_outsider', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_wt_vis', 'wt_1', 'b_visible', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_wt_rev', 'wt_1', 'b_revoked', 'access', 'added', '2026-10-01T00:00:00.000Z', 0);

      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_blk', 'u_outsider', 'u_owner', 'blocked', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at, deleted_at) VALUES
        ('m_pub', 'ch_pub', 'u_member', 'Hello pub', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_pub_removed', 'ch_pub', 'u_removed', 'Old msg', 'default', 2, '2026-10-01T00:02:00.000Z', NULL),
        ('m_pub_deleted', 'ch_pub', 'u_member', 'Gone', 'default', 3, '2026-10-01T00:03:00.000Z', '2026-10-01T00:04:00.000Z'),
        ('m_pub_has_th', 'ch_pub', 'u_member', 'Existing', 'default', 4, '2026-10-01T00:05:00.000Z', NULL),
        ('m_ro', 'ch_ro', 'u_owner', 'Announcement', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_bot_none', 'ch_bot_none', 'u_owner', 'Humans', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_priv', 'ch_priv', 'u_member', 'Secret msg', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_priv_removed', 'ch_priv', 'u_admin', 'Ex-priv', 'default', 2, '2026-10-01T00:02:00.000Z', NULL),
        ('m_grp', 'grp_1', 'u_member', 'Squad msg', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_grp_removed', 'grp_1', 'u_removed', 'Left squad', 'default', 2, '2026-10-01T00:02:00.000Z', NULL),
        ('m_dm', 'dm_1', 'u_member', 'DM msg', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_dm_blk', 'dm_blk', 'u_outsider', 'Blocked DM', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('m_wt', 'wt_1', 'u_owner', 'Work msg', 'default', 1, '2026-10-01T00:01:00.000Z', NULL);

      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, created_at) VALUES
        ('th_existing', 's1', 'Existing', 'thread', 'ch_pub', 'm_pub_has_th', 'u_owner', '2026-10-01T00:06:00.000Z');

      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('m_in_thread', 'th_existing', 'u_owner', 'Inside thread', 'default', 1, '2026-10-01T00:07:00.000Z');
    `);
  });

  afterEach(() => sqlite.close());

  it("matches sequential getMessage + requireMessageSurfaceAccess + canCommunicateInServerChannel + existingThread + requireChannelMember across every surface", async () => {
    const cases: Array<[string, string]> = [
      ["m_missing", "u_owner"],
      ["m_pub_deleted", "u_owner"],
      ["m_pub", "u_owner"],
      ["m_pub", "u_member"],
      ["m_pub", "u_perm_read"],
      ["m_pub", "u_perm_none"],
      ["m_pub", "u_outsider"],
      ["m_pub", "b_visible"],
      ["m_pub", "b_hidden"],
      ["m_pub_removed", "u_owner"],
      ["m_pub_has_th", "u_owner"],
      ["m_ro", "u_owner"],
      ["m_ro", "u_admin"],
      ["m_ro", "u_member"],
      ["m_ro", "u_poster"],
      ["m_bot_none", "b_visible"],
      ["m_bot_none", "b_hidden"],
      ["m_priv", "u_member"],
      ["m_priv", "u_owner"],
      ["m_priv", "b_visible"],
      ["m_priv_removed", "u_member"],
      ["m_grp", "u_owner"],
      ["m_grp", "u_outsider"],
      ["m_grp_removed", "u_owner"],
      ["m_dm", "u_owner"],
      ["m_dm", "u_outsider"],
      ["m_dm_blk", "u_owner"],
      ["m_wt", "u_owner"],
      ["m_wt", "b_visible"],
      ["m_wt", "b_revoked"],
      ["m_wt", "u_outsider"],
      ["m_in_thread", "u_owner"],
    ];

    for (const [messageId, actorUserId] of cases) {
      budgeted.reset();
      const preflight = await batchReadThreadCreatePreflight(db, messageId, actorUserId);
      expect(budgeted.counters.d1Waves, `single D1 wave for ${messageId}/${actorUserId}`).toBe(1);
      expect(budgeted.counters.d1Batches, `single D1 batch for ${messageId}/${actorUserId}`).toBe(1);
      expect(budgeted.counters.d1Queries, `3 batched queries for ${messageId}/${actorUserId}`).toBe(3);

      const legacyMessage = await getMessage(db, messageId);
      expect(Boolean(preflight.message), `exists ${messageId}`).toBe(Boolean(legacyMessage));
      if (!legacyMessage) continue;
      expect(preflight.message).toEqual({
        id: legacyMessage.id,
        channelId: legacyMessage.channelId,
        authorId: legacyMessage.authorId,
        content: legacyMessage.content,
        deletedAt: legacyMessage.deletedAt,
      });
      if (legacyMessage.deletedAt) continue;

      const fastAccess = evaluatePrefetchedMessageSurfaceAccess(
        preflight.surfaceContext,
        actorUserId,
        { isActiveOwnerBot: preflight.actorIsActiveOwnerBot },
      );
      const legacyAccess = await requireMessageSurfaceAccess(db, legacyMessage.channelId, actorUserId);

      expect(fastAccess.ok, `access.ok ${messageId}/${actorUserId}`).toBe(legacyAccess.ok);
      if (!fastAccess.ok || !legacyAccess.ok) {
        expect(fastAccess).toEqual(legacyAccess);
        continue;
      }
      expect(fastAccess.value.surface, `surface ${messageId}/${actorUserId}`).toBe(legacyAccess.value.surface);
      expect(fastAccess.value.channel.id).toBe(legacyAccess.value.channel.id);

      if (fastAccess.value.channel.serverId && !fastAccess.value.channel.parentChannelId) {
        const legacyCanWrite = await canCommunicateInServerChannel(db, legacyAccess.value.channel, actorUserId);
        expect(fastAccess.value.canSend, `canSend ${messageId}/${actorUserId}`).toBe(legacyCanWrite);
      }

      const legacyExisting = await getThreadChannelByParentMessage(db, legacyMessage.channelId, messageId);
      expect(preflight.existingThread?.id ?? null, `existingThread ${messageId}`).toBe(legacyExisting?.id ?? null);

      if (
        legacyMessage.authorId !== actorUserId
        && !fastAccess.value.channel.parentChannelId
        && fastAccess.value.surface !== "dm"
        && fastAccess.value.surface !== "work_thread"
      ) {
        const legacyAuthorMember = await requireChannelMember(db, legacyMessage.channelId, legacyMessage.authorId);
        const fastAuthorMember = evaluatePrefetchedMessageSurfaceAccess(
          preflight.authorSurfaceContext,
          legacyMessage.authorId,
        );
        expect(fastAuthorMember.ok, `authorStillMember ${messageId}/${actorUserId}`).toBe(legacyAuthorMember.ok);
      }
    }
  });
});

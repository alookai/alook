import { describe, expect, it } from "vitest";
import { createMigratedDb, syncSeededKernelState } from "../helpers/migrated-db";
import {
  accountChannelCursor,
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityMessageMark,
  communityNotificationSetting,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { requireDMAccess, requireDMCommunicationAccess } from "../../src/community/permissions";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import * as agentInboxQueries from "../../src/db/queries/community/agent-inbox";
import * as batchResyncQueries from "../../src/db/queries/community/batch-resync";
import * as botFollowQueries from "../../src/db/queries/community/bot-follow";
import {
  discoverVisibleTopLevelChannelsForUser,
  resolveAndAuthorize,
} from "../../src/community/kernel";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as channelPostersQueries from "../../src/db/queries/community/channel-posters";
import * as markQueries from "../../src/db/queries/community/mark";
import * as memberQueries from "../../src/db/queries/community/member";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import {
  loadNotificationSettingLookupsForUsers,
  resolveNotificationEligibilityForUsers,
} from "../../src/db/queries/community/notification-eligibility";

describe("unified channel permissions — real migrated SQLite across all 6 channel types", () => {
  it("enforces bot_default_permission, mutually exclusive overrides, tightening preservation, cleanup, and 6-channel inheritance", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u_owner", name: "Owner", email: "owner@example.test", isBot: false },
        { id: "u_admin", name: "Admin", email: "admin@example.test", isBot: false },
        { id: "u_member", name: "Member", email: "member@example.test", isBot: false },
        { id: "b_admin", name: "AdminBot", email: "b_admin@example.test", isBot: true, ownerUserId: "u_admin" },
        { id: "b_member", name: "MemberBot", email: "b_member@example.test", isBot: true, ownerUserId: "u_member" },
        { id: "b_peer", name: "PeerBot", email: "b_peer@example.test", isBot: true, ownerUserId: "u_member" },
      ]).run();

      await db.insert(communityServer).values({ id: "srv", name: "HQ", ownerId: "u_owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_owner", serverId: "srv", userId: "u_owner", role: "owner", hideMyBots: false },
        { id: "sm_admin", serverId: "srv", userId: "u_admin", role: "admin", hideMyBots: false },
        { id: "sm_member", serverId: "srv", userId: "u_member", role: "member", hideMyBots: false },
        { id: "sm_b_admin", serverId: "srv", userId: "b_admin", role: "member", hideMyBots: false },
        { id: "sm_b_member", serverId: "srv", userId: "b_member", role: "member", hideMyBots: false },
        { id: "sm_b_peer", serverId: "srv", userId: "b_peer", role: "member", hideMyBots: false },
      ]).run();

      await db.insert(communityCategory).values([
        { id: "cat_pub", serverId: "srv", name: "Public", private: 0, creatorId: "u_owner" },
        { id: "cat_priv", serverId: "srv", name: "Private", private: 1, creatorId: "u_owner" },
      ]).run();

      // 1. Public text channel (starts at botDefaultPermission='write') + child thread.
      const chText = await channelQueries.createChannel(db, {
        serverId: "srv",
        categoryId: "cat_pub",
        name: "general",
        type: "text",
        creatorId: "u_owner",
      });
      // 2. Public forum channel (`botDefaultPermission='none'`) + forum post thread.
      const chForum = await channelQueries.createChannel(db, {
        serverId: "srv",
        categoryId: "cat_pub",
        name: "rfc",
        type: "forum",
        botDefaultPermission: "none",
        creatorId: "u_owner",
      });
      // 3. Private text channel (`botDefaultPermission='read'`).
      const chPriv = await channelQueries.createChannel(db, {
        serverId: "srv",
        categoryId: "cat_priv",
        name: "secret",
        type: "text",
        botDefaultPermission: "read",
        creatorId: "u_owner",
      });
      await db.insert(communityChannelMember).values([
        { id: "cm_priv_owner", channelId: chPriv.id, userId: "u_owner", relation: "access", source: "explicit" },
        { id: "cm_priv_member", channelId: chPriv.id, userId: "u_member", relation: "access", source: "explicit" },
        { id: "cm_priv_b_admin", channelId: chPriv.id, userId: "b_admin", relation: "access", source: "explicit" },
        { id: "cm_priv_b_member", channelId: chPriv.id, userId: "b_member", relation: "access", source: "explicit" },
      ]).run();

      // 4. Child threads on text & forum channels.
      await db.insert(communityMessage).values([
        { id: "m_text_1", channelId: chText.id, authorId: "u_owner", content: "root", seq: 1 },
        { id: "m_forum_1", channelId: chForum.id, authorId: "u_owner", content: "post", seq: 1 },
      ]).run();
      const chTextThread = await channelQueries.createChannel(db, {
        serverId: "srv",
        parentChannelId: chText.id,
        parentMessageId: "m_text_1",
        name: "general-thread",
        type: "thread",
        creatorId: "u_owner",
      });
      const chForumPost = await channelQueries.createChannel(db, {
        serverId: "srv",
        parentChannelId: chForum.id,
        parentMessageId: "m_forum_1",
        name: "rfc-post",
        type: "thread",
        creatorId: "u_owner",
      });

      // 5 & 6. DM & Group DM stay unaffected by server channel permissions.
      const chDm = await channelQueries.createChannel(db, {
        serverId: null,
        name: "",
        type: "dm",
        creatorId: "u_member",
      });
      const chGroup = await channelQueries.createChannel(db, {
        serverId: null,
        type: "group_dm",
        name: "squad",
        creatorId: "u_member",
      });
      await db.insert(communityChannelMember).values([
        { id: "cm_dm_1", channelId: chDm.id, userId: "u_member", relation: "access", source: "explicit" },
        { id: "cm_dm_2", channelId: chDm.id, userId: "b_member", relation: "access", source: "explicit" },
        { id: "cm_grp_1", channelId: chGroup.id, userId: "u_member", relation: "access", source: "explicit" },
        { id: "cm_grp_2", channelId: chGroup.id, userId: "b_member", relation: "access", source: "explicit" },
      ]).run();

      // Seed follows, marks, and child-thread notify for b_member & b_admin on chText before tightening.
      await db.insert(communityBotChannelFollow).values([
        { botId: "b_member", channelId: chText.id, serverId: "srv", updatedAt: "2026-12-10T00:00:00.000Z" },
        { botId: "b_member", channelId: chTextThread.id, serverId: "srv", updatedAt: "2026-12-10T00:00:00.000Z" },
        { botId: "b_admin", channelId: chText.id, serverId: "srv", updatedAt: "2026-12-10T00:00:00.000Z" },
      ]).run();
      await db.insert(communityMessageMark).values([
        { id: "mk_1", userId: "b_member", channelId: chText.id, messageId: "m_text_1" },
        { id: "mk_2", userId: "b_admin", channelId: chText.id, messageId: "m_text_1" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm_ntf_m", channelId: chTextThread.id, userId: "b_member", relation: "notify", source: "reply" },
        { id: "cm_ntf_a", channelId: chTextThread.id, userId: "b_admin", relation: "notify", source: "reply" },
      ]).run();

      // Explicit override on b_peer before tightening should NOT be overwritten.
      await channelQueries.setChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        permission: "read",
        addedBy: "u_admin",
        targetIsBot: true,
      });

      // Tighten chText from write -> none:
      // - b_admin (admin-owned, no prior override) is preserved as `poster` (write)
      // - b_peer keeps its explicit `perm_read` override
      // - b_member drops to `none`, cleaning follows/marks/child-thread notify.
      const tightened = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: chText.id,
        serverId: "srv",
        previousPermission: "write",
        nextPermission: "none",
        actorUserId: "u_admin",
      });
      expect(tightened?.preservedAdminBotIds).toEqual(["b_admin"]);
      expect(tightened?.revokedReadBotIds).toEqual(["b_member"]);
      expect(tightened?.removedFollows.map((f) => `${f.botId}:${f.channelId}`).sort()).toEqual([
        `b_member:${chText.id}`,
        `b_member:${chTextThread.id}`,
      ].sort());

      // Verify state after tightening:
      // - b_admin: readable & writable on anchor + child thread
      // - b_peer: readable (`perm_read`), NOT writable, keeps normal visibility & notification policy
      // - b_member: NOT readable (`none`) on anchor + child thread, hidden from visible channels & scope members
      const canWrite = async (channelId: string, accountId: string) => {
        const res = await resolveAndAuthorize(db, { kind: "channel_id", channelId, accountId });
        return res.ok && res.resolved.canWrite;
      };
      const canRead = async (channelId: string, accountId: string) => {
        const res = await resolveAndAuthorize(db, { kind: "channel_id", channelId, accountId });
        return res.ok;
      };
      expect(await canWrite(chText.id, "b_admin")).toBe(true);
      expect(await canWrite(chTextThread.id, "b_admin")).toBe(true);
      expect(await canWrite(chText.id, "b_peer")).toBe(false);
      expect(await canWrite(chText.id, "b_member")).toBe(false);
      expect(await canWrite(chDm.id, "b_member")).toBe(true);
      expect(await canWrite(chGroup.id, "b_member")).toBe(true);

      expect(await canRead(chText.id, "b_member")).toBe(false);
      expect(await canRead(chTextThread.id, "b_member")).toBe(false);
      expect(await canRead(chForum.id, "b_member")).toBe(false);
      expect(await canRead(chForumPost.id, "b_member")).toBe(false);
      expect(await canRead(chText.id, "b_peer")).toBe(true);
      expect(await canWrite(chText.id, "b_peer")).toBe(false);
      expect(await canWrite(chTextThread.id, "b_admin")).toBe(true);

      // Readable member IDs & scope resolution exclude `none` bots (`b_member`).
      const readableIds = await channelQueries.listReadableServerChannelMemberUserIds(db, "srv", chText.id, "none");
      expect(readableIds.sort()).toEqual(["b_admin", "b_peer", "u_admin", "u_member", "u_owner"]);
      const scopeIds = await membersResolver.resolveScopeMemberUserIds(db, chTextThread.id);
      expect(scopeIds.sort()).toEqual(["b_admin", "b_peer", "u_admin", "u_member", "u_owner"]);

      // Visible recipients include humans, write bots, and read-only bots (`b_peer`), excluding `none` (`b_member`).
      const visible = await channelQueries.filterChannelVisibleUserIds(
        db,
        chText.id,
        ["u_owner", "u_admin", "u_member", "b_admin", "b_peer", "b_member"],
      );
      expect([...visible].sort()).toEqual(["b_admin", "b_peer", "u_admin", "u_member", "u_owner"]);

      // Notification eligibility keeps read-only bot (`b_peer`) on normal "all" policy, marks `b_member` unreadable.
      const elig = await resolveNotificationEligibilityForUsers(db, ["u_member", "b_admin", "b_peer", "b_member"], "m_text_1");
      expect(elig.get("b_admin")).toMatchObject({ isReadable: true, currentLevel: "all" });
      expect(elig.get("b_peer")).toMatchObject({ isReadable: true, currentLevel: "all" });
      expect(elig.get("b_member")).toMatchObject({ isReadable: false });

      // discoverVisibleTopLevelChannelsForUser hides `none` channels (`chText`, `chForum`) from `b_member`, keeps `chPriv` (`read`).
      const visibleForMemberBot = await discoverVisibleTopLevelChannelsForUser(db, "b_member");
      expect(visibleForMemberBot.map((c) => ({ id: c.id, permission: c.permission }))).toEqual([
        { id: chPriv.id, permission: "read" },
      ]);

      // Hidden bots (hide_my_bots = 1) omit implicit bot_default_permission entries so MemberList cannot partition them.
      sqlite.exec(`UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv';`);
      const hiddenTextState = await channelQueries.listServerChannelPermissionStates(
        db,
        { id: chText.id, serverId: "srv", creatorId: "u_owner", postingPolicy: "everyone", botDefaultPermission: "none" },
        false,
      );
      expect(hiddenTextState.noAccessUserIds).toEqual([]);

      // Unhiding owners exposes implicit bot_default_permission entries as before.
      sqlite.exec(`UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv';`);
      const textState = await channelQueries.listServerChannelPermissionStates(
        db,
        { id: chText.id, serverId: "srv", creatorId: "u_owner", postingPolicy: "everyone", botDefaultPermission: "none" },
        false,
      );
      expect(textState.overrides.map((o) => `${o.userId}:${o.permission}:${o.ownerUserId}`).sort()).toEqual([
        "b_admin:write:u_admin",
        "b_peer:read:u_member",
      ]);
      expect(textState.readOnlyUserIds).toEqual(["b_peer"]);
      expect(textState.noAccessUserIds).toEqual(["b_member"]);

      // Private channel permission states only include private audience members.
      const privState = await channelQueries.listServerChannelPermissionStates(
        db,
        { id: chPriv.id, serverId: "srv", creatorId: "u_owner", postingPolicy: "everyone", botDefaultPermission: "read" },
        true,
      );
      expect(privState.readOnlyUserIds.sort()).toEqual(["b_admin", "b_member"]);
      expect(privState.noAccessUserIds).toEqual([]);

      // Private channel tightening read -> none preserves explicit overrides and only touches private audience.
      await channelQueries.setChannelPermissionOverride(db, {
        channelId: chPriv.id,
        userId: "u_member",
        permission: "none",
        addedBy: "u_owner",
        targetIsBot: false,
      });
      expect(await canRead(chPriv.id, "u_member")).toBe(false);
      const privTightened = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: chPriv.id,
        serverId: "srv",
        previousPermission: "read",
        nextPermission: "none",
        actorUserId: "u_owner",
        isPrivate: true,
        creatorId: "u_owner",
      });
      expect(privTightened?.preservedAdminBotIds).toEqual([]);
      expect([...(privTightened?.revokedReadBotIds ?? [])].sort()).toEqual(["b_admin", "b_member"]);

      // Mutually exclusive override replacement: b_peer read -> write -> none -> reset to default (none).
      const promoted = await channelQueries.setChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        permission: "write",
        addedBy: "u_admin",
        targetIsBot: true,
      });
      expect(promoted.previousPermission).toBe("read");
      expect(await canWrite(chText.id, "b_peer")).toBe(true);

      const demoted = await channelQueries.setChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        permission: "none",
        addedBy: "u_admin",
        targetIsBot: true,
      });
      expect(demoted.previousPermission).toBe("write");
      expect(await canRead(chText.id, "b_peer")).toBe(false);

      // Clear onlyRelation='poster' does NOT remove `perm_none`.
      const wrongClear = await channelQueries.clearChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        targetIsBot: true,
        resultingPermission: "none",
        onlyRelation: "poster",
      });
      expect(wrongClear.removed).toBe(false);

      // Full reset clears `perm_none` cleanly.
      const fullClear = await channelQueries.clearChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        targetIsBot: true,
        resultingPermission: "none",
      });
      expect(fullClear.removed).toBe(true);
      expect(fullClear.previousPermission).toBe("none");

      // Fast-path listServerChannelPermissionStates (everyone/write with single perm_none override).
      await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: chText.id,
        serverId: "srv",
        previousPermission: "none",
        nextPermission: "write",
        actorUserId: "u_admin",
      });
      await channelQueries.setChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "u_member",
        permission: "none",
        addedBy: "u_admin",
        targetIsBot: false,
      });
      const defaultState = await channelQueries.listServerChannelPermissionStates(
        db,
        { id: chText.id, serverId: "srv", creatorId: "u_owner", postingPolicy: "everyone", botDefaultPermission: "write" },
        false,
      );
      expect(defaultState.noAccessUserIds).toEqual(["u_member"]);
      const readableDefault = await channelQueries.listReadableServerChannelMemberUserIds(db, "srv", chText.id, "write");
      expect(readableDefault.sort()).toEqual(["b_admin", "b_member", "b_peer", "u_admin", "u_owner"]);
    } finally {
      sqlite.close();
    }
  });

  it("preserves bot marks and follows on downgrade to read and clears them on downgrade to none", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u_owner", name: "Owner", email: "owner@example.test", isBot: false },
        { id: "u_member", name: "Member", email: "member@example.test", isBot: false },
        { id: "b_member", name: "MemberBot", email: "b_member@example.test", isBot: true, ownerUserId: "u_member" },
        { id: "b_override", name: "OverrideBot", email: "b_override@example.test", isBot: true, ownerUserId: "u_member" },
        { id: "b_clear", name: "ClearBot", email: "b_clear@example.test", isBot: true, ownerUserId: "u_member" },
      ]).run();

      await db.insert(communityMachine).values({
        id: "m_1",
        userId: "u_member",
        displayName: "Dev",
        status: "online",
      }).run();
      await db.insert(communityBotBinding).values([
        { userId: "b_member", machineId: "m_1", runtime: "codex", isActive: true },
        { userId: "b_override", machineId: "m_1", runtime: "codex", isActive: true },
        { userId: "b_clear", machineId: "m_1", runtime: "codex", isActive: true },
      ]).run();

      await db.insert(communityServer).values({ id: "srv", name: "HQ", discriminator: "5620", ownerId: "u_owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_owner", serverId: "srv", userId: "u_owner", role: "owner", hideMyBots: false },
        { id: "sm_member", serverId: "srv", userId: "u_member", role: "member", hideMyBots: false },
        { id: "sm_b_member", serverId: "srv", userId: "b_member", role: "member", hideMyBots: false },
        { id: "sm_b_override", serverId: "srv", userId: "b_override", role: "member", hideMyBots: false },
        { id: "sm_b_clear", serverId: "srv", userId: "b_clear", role: "member", hideMyBots: false },
      ]).run();

      const ch = await channelQueries.createChannel(db, {
        serverId: "srv",
        name: "updates",
        type: "text",
        creatorId: "u_owner",
      });
      await db.insert(communityMessage).values({
        id: "m_1",
        channelId: ch.id,
        authorId: "u_owner",
        content: "release notice",
        seq: 1,
      }).run();
      const thread = await channelQueries.createChannel(db, {
        serverId: "srv",
        parentChannelId: ch.id,
        parentMessageId: "m_1",
        name: "updates-thread",
        type: "thread",
        creatorId: "u_owner",
      });
      await db.insert(communityMessage).values({
        id: "m_th_1",
        channelId: thread.id,
        authorId: "u_owner",
        content: "thread detail",
        seq: 1,
      }).run();

      for (const botId of ["b_member", "b_override", "b_clear"]) {
        await markQueries.markMessage(db, { userId: botId, channelId: ch.id, messageId: "m_1", note: "track" });
        await markQueries.markMessage(db, { userId: botId, channelId: thread.id, messageId: "m_th_1", note: "sub" });
        await botFollowQueries.buildSetBotChannelFollowStatement(db, {
          botId,
          channelId: ch.id,
          serverId: "srv",
          now: "2026-12-11T00:00:00.000Z",
        });
        await botFollowQueries.buildSetBotChannelFollowStatement(db, {
          botId,
          channelId: thread.id,
          serverId: "srv",
          now: "2026-12-11T00:00:00.000Z",
        });
        await db.insert(communityChannelMember).values({
          id: `ntf_${botId}`,
          channelId: thread.id,
          userId: botId,
          relation: "notify",
          source: "reply",
        }).run();
      }

      // Give b_clear an explicit write override so we can test clearChannelPermissionOverride -> read later.
      await channelQueries.setChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_clear",
        permission: "write",
        addedBy: "u_owner",
        targetIsBot: true,
      });

      // 1. setChannelPermissionOverride write -> read preserves marks, follows, and child-thread notify.
      const toReadOverride = await channelQueries.setChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_override",
        permission: "read",
        addedBy: "u_owner",
        targetIsBot: true,
      });
      expect(toReadOverride.removedFollows).toEqual([]);
      expect(await markQueries.getMessageMark(db, "b_override", "m_1")).toMatchObject({ following: true, note: "track" });
      expect(await markQueries.getMessageMark(db, "b_override", "m_th_1")).toMatchObject({ following: true, note: "sub" });
      expect(await botFollowQueries.hasBotChannelFollow(db, { botId: "b_override", channelId: ch.id })).toBe(true);
      expect(await channelQueries.isChannelMember(db, thread.id, "b_override", "notify")).toBe(true);

      // 2. transitionChannelBotDefaultPermission write -> read preserves marks, follows, and child-thread notify for b_member.
      const toReadDefault = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: ch.id,
        serverId: "srv",
        previousPermission: "write",
        nextPermission: "read",
        actorUserId: "u_owner",
      });
      expect(toReadDefault?.removedFollows).toEqual([]);
      expect(toReadDefault?.revokedReadBotIds).toEqual([]);
      expect(await markQueries.getMessageMark(db, "b_member", "m_1")).toMatchObject({ following: true, note: "track" });
      expect(await botFollowQueries.hasBotChannelFollow(db, { botId: "b_member", channelId: ch.id })).toBe(true);
      expect(await channelQueries.isChannelMember(db, thread.id, "b_member", "notify")).toBe(true);

      // 3. clearChannelPermissionOverride falling back to read preserves marks, follows, and child-thread notify.
      const clearedToRead = await channelQueries.clearChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_clear",
        targetIsBot: true,
        resultingPermission: "read",
      });
      expect(clearedToRead.removed).toBe(true);
      expect(clearedToRead.removedFollows).toEqual([]);
      expect(await markQueries.getMessageMark(db, "b_clear", "m_1")).toMatchObject({ following: true, note: "track" });
      expect(await botFollowQueries.hasBotChannelFollow(db, { botId: "b_clear", channelId: ch.id })).toBe(true);
      expect(await channelQueries.isChannelMember(db, thread.id, "b_clear", "notify")).toBe(true);

      // Read-only bot's marks and follows remain visible via mark list, daemon follow sync, and channel following-bots.
      const readAnchorScope = await agentInboxQueries.listAccessVisibleAnchorScopeForUser(db, "b_member");
      const readMarks = await markQueries.listMarksForUser(db, "b_member", {
        visibleAnchorChannelIds: readAnchorScope.anchorChannelIds,
      });
      expect(readMarks.map((r) => r.message.id).sort()).toEqual(["m_1", "m_th_1"]);
      const machineFollows = await botFollowQueries.listBotChannelFollowsForMachine(db, "m_1", { botId: "b_member" });
      expect(machineFollows.b_member?.map((e) => e.channelId).sort()).toEqual([ch.id, thread.id].sort());
      expect((await botFollowQueries.listFollowingBotsForServer(db, "srv", "u_member")).filter((b) => b.channelId === ch.id).map((b) => b.id).sort()).toEqual([
        "b_clear",
        "b_member",
        "b_override",
      ]);

      // 4. Downgrading to none via override clears b_override marks & follows.
      const toNoneOverride = await channelQueries.setChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_override",
        permission: "none",
        addedBy: "u_owner",
        targetIsBot: true,
      });
      expect(toNoneOverride.removedFollows.map((f) => f.channelId).sort()).toEqual([ch.id, thread.id].sort());
      expect(await markQueries.getMessageMark(db, "b_override", "m_1")).toBeNull();
      expect(await markQueries.getMessageMark(db, "b_override", "m_th_1")).toBeNull();
      expect(await botFollowQueries.hasBotChannelFollow(db, { botId: "b_override", channelId: ch.id })).toBe(false);
      expect(await channelQueries.isChannelMember(db, thread.id, "b_override", "notify")).toBe(false);

      // 5. Downgrading default read -> none clears marks & follows for remaining non-overridden bots (b_member, b_clear).
      const toNoneDefault = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: ch.id,
        serverId: "srv",
        previousPermission: "read",
        nextPermission: "none",
        actorUserId: "u_owner",
      });
      expect(toNoneDefault?.revokedReadBotIds.sort()).toEqual(["b_clear", "b_member"]);
      expect(toNoneDefault?.removedFollows.map((f) => `${f.botId}:${f.channelId}`).sort()).toEqual([
        `b_clear:${ch.id}`,
        `b_clear:${thread.id}`,
        `b_member:${ch.id}`,
        `b_member:${thread.id}`,
      ].sort());
      expect(await markQueries.getMessageMark(db, "b_member", "m_1")).toBeNull();
      expect(await markQueries.getMessageMark(db, "b_clear", "m_1")).toBeNull();
      const noneAnchorScope = await agentInboxQueries.listAccessVisibleAnchorScopeForUser(db, "b_member");
      expect(await markQueries.listMarksForUser(db, "b_member", { visibleAnchorChannelIds: noneAnchorScope.anchorChannelIds })).toEqual([]);
      expect(await botFollowQueries.listBotChannelFollowsForMachine(db, "m_1", { botId: "b_member" })).toEqual({ b_member: [] });
      expect((await botFollowQueries.listFollowingBotsForServer(db, "srv", "u_member")).filter((b) => b.channelId === ch.id)).toEqual([]);

      // 6. clearChannelPermissionOverride falling back to none clears marks & follows.
      await channelQueries.setChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_clear",
        permission: "write",
        addedBy: "u_owner",
        targetIsBot: true,
      });
      await markQueries.markMessage(db, { userId: "b_clear", channelId: ch.id, messageId: "m_1", note: "re-marked" });
      await botFollowQueries.buildSetBotChannelFollowStatement(db, {
        botId: "b_clear",
        channelId: ch.id,
        serverId: "srv",
        now: "2026-12-11T00:05:00.000Z",
      });
      const clearedToNone = await channelQueries.clearChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "b_clear",
        targetIsBot: true,
        resultingPermission: "none",
      });
      expect(clearedToNone.removed).toBe(true);
      expect(clearedToNone.removedFollows.map((f) => f.channelId).sort()).toEqual([ch.id, thread.id].sort());
      expect(await markQueries.getMessageMark(db, "b_clear", "m_1")).toBeNull();
      expect(await botFollowQueries.hasBotChannelFollow(db, { botId: "b_clear", channelId: ch.id })).toBe(false);

      // 7. Broadcast recipient resolution fails closed for orphaned bots (missing ownerMember -> ownerHideMyBots NULL)
      //    while preserving active hidden bots (ownerHideMyBots = true) under botDefaultPermission = 'none'.
      await db.insert(user).values([
        { id: "u_hidden_owner", name: "HiddenOwner", email: "ho@example.test", isBot: false },
        { id: "b_hidden", name: "HiddenBot", email: "hb@example.test", isBot: true, ownerUserId: "u_hidden_owner" },
        { id: "u_evicted", name: "Evicted", email: "ev@example.test", isBot: false },
        { id: "b_orphan", name: "OrphanBot", email: "ob@example.test", isBot: true, ownerUserId: "u_evicted" },
      ]).run();
      await db.insert(communityServerMember).values([
        { id: "sm_ho", serverId: "srv", userId: "u_hidden_owner", role: "member", hideMyBots: true },
        { id: "sm_hb", serverId: "srv", userId: "b_hidden", role: "member" },
        { id: "sm_ob", serverId: "srv", userId: "b_orphan", role: "member" },
      ]).run();
      const readableRecipients = await channelQueries.listReadableServerChannelMemberUserIds(db, "srv", ch.id, "none");
      expect(readableRecipients).toContain("b_hidden");
      expect(readableRecipients).not.toContain("b_orphan");
      expect(readableRecipients).not.toContain("b_member");
    } finally {
      sqlite.close();
    }
  });

  it("decouples read-only channel permissions from bot notification levels across eligibility, agent-inbox, and batch-resync", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const joinedAt = "2026-12-10T00:00:00.000Z";
      await db.insert(user).values([
        { id: "u_owner", name: "Owner", email: "o@example.test", isBot: false },
        { id: "u_member", name: "Member", email: "m@example.test", isBot: false },
        ...(["b_all", "b_mentions", "b_nothing", "b_none"] as const).map((id, i) => ({
          id, name: id, email: `${id}@example.test`, isBot: true, ownerUserId: i < 2 ? "u_owner" : "u_member",
        })),
      ]).run();
      await db.insert(communityServer).values({ id: "srv_ro", name: "HQ", discriminator: "5620", ownerId: "u_owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_o", serverId: "srv_ro", userId: "u_owner", role: "owner", hideMyBots: false, joinedAt },
        { id: "sm_m", serverId: "srv_ro", userId: "u_member", role: "member", hideMyBots: false, joinedAt },
        ...["b_all", "b_mentions", "b_nothing", "b_none"].map((u) => ({ id: `sm_${u}`, serverId: "srv_ro", userId: u, role: "member" as const, joinedAt })),
      ]).run();
      const chAdminsOnly = await channelQueries.createChannel(db, { serverId: "srv_ro", name: "announcements", type: "text", postingPolicy: "admins_only", creatorId: "u_owner" });
      const chBotRead = await channelQueries.createChannel(db, { serverId: "srv_ro", name: "feed", type: "text", botDefaultPermission: "read", creatorId: "u_owner" });
      for (const cid of [chAdminsOnly.id, chBotRead.id]) {
        await channelQueries.setChannelPermissionOverride(db, { channelId: cid, userId: "b_none", permission: "none", addedBy: "u_owner", targetIsBot: true });
      }
      await db.insert(communityNotificationSetting).values([
        { id: "ns_m1", userId: "b_mentions", serverId: "srv_ro", level: "mentions" },
        { id: "ns_n1", userId: "b_nothing", serverId: "srv_ro", level: "nothing" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_ann", channelId: chAdminsOnly.id, authorId: "u_owner", content: "broadcast", seq: 1, createdAt: "2026-12-11T00:00:00.000Z" },
        { id: "m_feed", channelId: chBotRead.id, authorId: "u_owner", content: "feed update", seq: 1, createdAt: "2026-12-11T00:01:00.000Z" },
      ]).run();
      const thFeed = await channelQueries.createChannel(db, { serverId: "srv_ro", parentChannelId: chBotRead.id, parentMessageId: "m_feed", name: "feed-thread", type: "thread", creatorId: "u_owner" });
      await db.insert(communityChannelMember).values([
        { id: "ntf_ba", channelId: thFeed.id, userId: "b_all", relation: "notify", source: "reply" },
        { id: "ntf_bm", channelId: thFeed.id, userId: "b_mentions", relation: "notify", source: "reply" },
      ]).run();
      await db.insert(accountChannelCursor).values([
        { accountId: "b_all", channelId: thFeed.id, participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
        { accountId: "b_mentions", channelId: thFeed.id, participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
      ]).onConflictDoUpdate({
        target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
        set: { participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
      }).run();
      await db.insert(communityMessage).values({ id: "m_th", channelId: thFeed.id, authorId: "u_owner", content: "thread msg", seq: 1, createdAt: "2026-12-11T00:02:00.000Z" }).run();
      await db.insert(communityMention).values({ id: "mn_bm", messageId: "m_ann", channelId: chAdminsOnly.id, userId: "b_mentions", kind: "mention", messageSeq: 1 }).run();
      syncSeededKernelState(sqlite);

      const bots = ["b_all", "b_mentions", "b_nothing", "b_none"];
      const elig = await resolveNotificationEligibilityForUsers(db, bots, "m_feed");
      expect(elig.get("b_all")).toMatchObject({ isReadable: true, currentLevel: "all" });
      expect(elig.get("b_mentions")).toMatchObject({ isReadable: true, currentLevel: "mentions" });
      expect(elig.get("b_nothing")).toMatchObject({ isReadable: true, currentLevel: "nothing" });
      expect(elig.get("b_none")).toMatchObject({ isReadable: false });

      expect((await agentInboxQueries.listUnreadMessagesForAgent(db, "b_all", { max: 10 })).map((m) => m.id).sort()).toEqual(["m_ann", "m_feed", "m_th"]);
      expect((await agentInboxQueries.listUnreadMessagesForAgent(db, "b_mentions", { max: 10 })).map((m) => m.id)).toEqual(["m_ann"]);
      expect(await agentInboxQueries.listUnreadMessagesForAgent(db, "b_nothing", { max: 10 })).toEqual([]);
      expect(await agentInboxQueries.listUnreadMessagesForAgent(db, "b_none", { max: 10 })).toEqual([]);

      const [scopes, settings] = await Promise.all([
        batchResyncQueries.listAccessVisibleAnchorScopesForUsers(db, bots),
        loadNotificationSettingLookupsForUsers(db, bots, { includeServerDefaults: true }),
      ]);
      const resync = await batchResyncQueries.getLatestUnreadMessagesForAgents(db, bots, scopes, settings);
      expect(resync.get("b_all")).toEqual({ messageId: "m_th" });
      expect(resync.get("b_mentions")).toEqual({ messageId: "m_ann" });
      expect(resync.get("b_nothing")).toBeNull();
      expect(resync.get("b_none")).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("enforces requireDMAccess and requireDMCommunicationAccess across 404, blocked, unaccepted, and accepted peers", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u_a", name: "Alice", email: "a@example.test", isBot: false },
        { id: "u_b", name: "Bob", email: "b@example.test", isBot: false },
        { id: "u_c", name: "Carol", email: "c@example.test", isBot: false },
      ]).run();
      await db.insert(communityChannel).values({ id: "dm_ab", type: "dm" }).run();
      await db.insert(communityChannelMember).values([
        { id: "cm_a", channelId: "dm_ab", userId: "u_a", relation: "access" },
        { id: "cm_b", channelId: "dm_ab", userId: "u_b", relation: "access" },
      ]).run();

      expect(await requireDMAccess(db, "dm_missing", "u_a")).toEqual({ ok: false, status: 404, error: "dm not found" });
      expect(await requireDMAccess(db, "dm_ab", "u_c")).toEqual({ ok: false, status: 404, error: "dm not found" });

      expect(await requireDMAccess(db, "dm_ab", "u_a")).toMatchObject({ ok: true, value: { id: "dm_ab", otherUserId: "u_b" } });
      expect(await requireDMCommunicationAccess(db, "dm_ab", "u_a")).toEqual({ ok: false, status: 403, error: "accepted friendship required" });

      await db.insert(communityFriendship).values({ id: "fr_ab", requesterId: "u_a", addresseeId: "u_b", status: "blocked" }).run();
      expect(await requireDMAccess(db, "dm_ab", "u_a")).toEqual({ ok: false, status: 403, error: "blocked" });
      expect(await requireDMCommunicationAccess(db, "dm_ab", "u_a")).toEqual({ ok: false, status: 403, error: "blocked" });

      await db.delete(communityFriendship).run();
      await db.insert(communityFriendship).values({ id: "fr_ok", requesterId: "u_a", addresseeId: "u_b", status: "accepted" }).run();
      expect(await requireDMCommunicationAccess(db, "dm_ab", "u_a")).toMatchObject({ ok: true, value: { id: "dm_ab", otherUserId: "u_b" } });
    } finally {
      sqlite.close();
    }
  });

  it(
    "hides orphan bots from permission lists while cleaning up their follows/marks when tightening to none",
    async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u_owner", name: "Owner", email: "owner@o.test", isBot: false },
        { id: "u_left", name: "Left", email: "left@o.test", isBot: false },
        { id: "b_vis", name: "VisBot", email: "bvis@o.test", isBot: true, ownerUserId: "u_owner" },
        { id: "b_hid", name: "HidBot", email: "bhid@o.test", isBot: true, ownerUserId: "u_owner" },
        { id: "b_orph0", name: "Orph0", email: "bo0@o.test", isBot: true, ownerUserId: "u_left" },
        { id: "b_orph1", name: "Orph1", email: "bo1@o.test", isBot: true, ownerUserId: "u_left" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv", name: "OrphHQ", ownerId: "u_owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_o", serverId: "srv", userId: "u_owner", role: "owner", hideMyBots: false },
        { id: "sm_bv", serverId: "srv", userId: "b_vis", role: "member", hideMyBots: false },
        { id: "sm_bh", serverId: "srv", userId: "b_hid", role: "member", hideMyBots: true },
        { id: "sm_bo0", serverId: "srv", userId: "b_orph0", role: "member", hideMyBots: false },
        { id: "sm_bo1", serverId: "srv", userId: "b_orph1", role: "member", hideMyBots: true },
      ]).run();
      await db.insert(communityCategory).values({
        id: "cat_priv", serverId: "srv", name: "Priv", position: 1, private: 1, creatorId: "u_owner",
      }).run();
      await db.insert(communityChannel).values([
        {
          id: "ch_pub",
          serverId: "srv",
          name: "pub",
          type: "text",
          creatorId: "u_owner",
          botDefaultPermission: "read",
        },
        {
          id: "ch_priv",
          serverId: "srv",
          categoryId: "cat_priv",
          name: "priv",
          type: "text",
          creatorId: "u_owner",
          botDefaultPermission: "write",
        },
        {
          id: "th_pub",
          serverId: "srv",
          name: "child",
          type: "thread",
          parentChannelId: "ch_pub",
          creatorId: "u_owner",
        },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm_p_o", channelId: "ch_priv", userId: "u_owner", relation: "access" },
        { id: "cm_p_bo0", channelId: "ch_priv", userId: "b_orph0", relation: "access" },
        { id: "cm_p_bh", channelId: "ch_priv", userId: "b_hid", relation: "access" },
        { id: "cm_n_bo0", channelId: "th_pub", userId: "b_orph0", relation: "notify", source: "reply" },
        { id: "cm_n_bo1", channelId: "th_pub", userId: "b_orph1", relation: "notify", source: "reply" },
        { id: "cm_n_bh", channelId: "th_pub", userId: "b_hid", relation: "notify", source: "reply" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_pub", channelId: "ch_pub", authorId: "u_owner", content: "hi", seq: 1 },
        { id: "m_priv", channelId: "ch_priv", authorId: "u_owner", content: "secret", seq: 1 },
      ]).run();
      await db.insert(communityBotChannelFollow).values([
        { botId: "b_orph0", channelId: "ch_pub", serverId: "srv" },
        { botId: "b_orph1", channelId: "ch_pub", serverId: "srv" },
        { botId: "b_hid", channelId: "ch_pub", serverId: "srv" },
        { botId: "b_orph0", channelId: "ch_priv", serverId: "srv" },
      ]).run();
      await db.insert(communityMessageMark).values([
        { id: "mk_o0", userId: "b_orph0", channelId: "ch_pub", messageId: "m_pub", note: "w" },
        { id: "mk_o1", userId: "b_orph1", channelId: "ch_pub", messageId: "m_pub", note: "w" },
        { id: "mk_bh", userId: "b_hid", channelId: "ch_pub", messageId: "m_pub", note: "w" },
        { id: "mk_po0", userId: "b_orph0", channelId: "ch_priv", messageId: "m_priv", note: "w" },
      ]).run();

      // A-P1-2: listServerChannelPermissionStates omits orphan bots (ownerHideMyBots === null) from implicit lists.
      const pubAnchor = { id: "ch_pub", serverId: "srv", creatorId: "u_owner", postingPolicy: "everyone" };
      const readState = await channelQueries.listServerChannelPermissionStates(
        db,
        { ...pubAnchor, botDefaultPermission: "read" },
        false,
      );
      expect(readState.readOnlyUserIds).toEqual(["b_vis"]);
      expect(readState.noAccessUserIds).toEqual([]);

      const noneState = await channelQueries.listServerChannelPermissionStates(
        db,
        { ...pubAnchor, botDefaultPermission: "none" },
        false,
      );
      expect(noneState.noAccessUserIds).toEqual(["b_vis"]);
      expect(noneState.readOnlyUserIds).toEqual([]);

      // A-P2-1: tightening read -> none revokes & cleans up orphan bots, preserving active hidden bot.
      const pubTightened = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: "ch_pub",
        serverId: "srv",
        previousPermission: "read",
        nextPermission: "none",
        actorUserId: "u_owner",
        isPrivate: false,
        creatorId: "u_owner",
      });
      expect(pubTightened?.preservedAdminBotIds).toEqual([]);
      expect([...(pubTightened?.revokedReadBotIds ?? [])].sort()).toEqual(["b_orph0", "b_orph1", "b_vis"]);
      expect(pubTightened?.removedFollows.map((f) => f.botId).sort()).toEqual(["b_orph0", "b_orph1"]);
      expect(pubTightened?.removedMarks.map((m) => m.userId).sort()).toEqual(["b_orph0", "b_orph1"]);
      const remainingNotifies = sqlite
        .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = 'th_pub' AND relation = 'notify'")
        .all() as Array<{ user_id: string }>;
      expect(remainingNotifies.map((r) => r.user_id)).toEqual(["b_hid"]);

      // A-P2-1: tightening write -> none on private channel includes orphan bot in revokedReadBotIds
      // without adding it to preservedAdminBotIds, and cleans up its follow + mark while preserving active hidden bot.
      const privTightened = await channelQueries.transitionChannelBotDefaultPermission(db, {
        channelId: "ch_priv",
        serverId: "srv",
        previousPermission: "write",
        nextPermission: "none",
        actorUserId: "u_owner",
        isPrivate: true,
        creatorId: "u_owner",
      });
      expect(privTightened?.preservedAdminBotIds).toEqual([]);
      expect(privTightened?.revokedReadBotIds).toEqual(["b_orph0"]);
      expect(privTightened?.removedFollows.map((f) => f.botId)).toEqual(["b_orph0"]);
      expect(privTightened?.removedMarks.map((m) => m.userId)).toEqual(["b_orph0"]);
    } finally {
      sqlite.close();
    }
  });

  it(
    "fails closed for soft-deleted admin owners and self-owned bots across member, poster, permission, and leave SQL",
    async () => {
      const { db, sqlite } = createMigratedDb();
      try {
        const t0 = "2026-12-20T00:00:00.000Z";
        await db.insert(user).values([
          { id: "u_owner", name: "Owner", email: "o@d.test", isBot: false },
          { id: "u_del_admin", name: "DelAdmin", email: "da@d.test", isBot: false, deletedAt: t0 },
          { id: "u_human", name: "Human", email: "h@d.test", isBot: false },
          { id: "b_vis", name: "VisBot", email: "bv@d.test", isBot: true, ownerUserId: "u_owner" },
          { id: "b_del_adm", name: "DelAdmBot", email: "bda@d.test", isBot: true, ownerUserId: "u_del_admin" },
          { id: "b_self", name: "SelfBot", email: "bs@d.test", isBot: true, ownerUserId: "b_self" },
        ]).run();
        await db.insert(communityServer).values({ id: "srv", name: "DelHQ", ownerId: "u_owner" }).run();
        await db.insert(communityServerMember).values([
          { id: "sm_o", serverId: "srv", userId: "u_owner", role: "owner", hideMyBots: false },
          { id: "sm_da", serverId: "srv", userId: "u_del_admin", role: "admin", hideMyBots: false },
          { id: "sm_h", serverId: "srv", userId: "u_human", role: "member", hideMyBots: false },
          { id: "sm_bv", serverId: "srv", userId: "b_vis", role: "member", hideMyBots: false },
          { id: "sm_bda", serverId: "srv", userId: "b_del_adm", role: "member", hideMyBots: false },
          { id: "sm_bs", serverId: "srv", userId: "b_self", role: "member", hideMyBots: true },
        ]).run();
        await db.insert(communityCategory).values({
          id: "cat_p", serverId: "srv", name: "Priv", position: 1, private: 1, creatorId: "u_owner",
        }).run();
        await db.insert(communityChannel).values([
          {
            id: "ch_pub",
            serverId: "srv",
            name: "pub",
            type: "text",
            creatorId: "u_owner",
            botDefaultPermission: "write",
          },
          { id: "ch_p_del", serverId: "srv", categoryId: "cat_p", name: "pdel", type: "text", creatorId: "u_human" },
          { id: "ch_p_self", serverId: "srv", categoryId: "cat_p", name: "pself", type: "text", creatorId: "u_human" },
          { id: "ch_p_vis", serverId: "srv", categoryId: "cat_p", name: "pvis", type: "text", creatorId: "u_human" },
        ]).run();
        await db.insert(communityChannelMember).values([
          { id: "cm_p1", channelId: "ch_pub", userId: "b_del_adm", relation: "poster" },
          { id: "cm_d1", channelId: "ch_p_del", userId: "u_human", relation: "access" },
          { id: "cm_d2", channelId: "ch_p_del", userId: "b_del_adm", relation: "access" },
          { id: "cm_s1", channelId: "ch_p_self", userId: "u_human", relation: "access" },
          { id: "cm_s2", channelId: "ch_p_self", userId: "b_self", relation: "access" },
          { id: "cm_v1", channelId: "ch_p_vis", userId: "u_human", relation: "access" },
          { id: "cm_v2", channelId: "ch_p_vis", userId: "b_vis", relation: "access" },
        ]).run();
        await db.insert(communityBotChannelFollow).values([
          { botId: "b_del_adm", channelId: "ch_pub", serverId: "srv" },
          { botId: "b_self", channelId: "ch_pub", serverId: "srv" },
        ]).run();

        // 1. member.ts (getMembersByUserIds, listMembersPaginated, searchMembers) returns ownerHideMyBots=null.
        const byIds = await memberQueries.getMembersByUserIds(db, "srv", ["b_vis", "b_del_adm", "b_self"]);
        expect(Object.fromEntries(byIds.map((r) => [r.userId, r.ownerHideMyBots]))).toEqual({
          b_vis: false,
          b_del_adm: null,
          b_self: null,
        });
        const paged = await memberQueries.listMembersPaginated(db, "srv", { limit: 20 });
        expect(paged.members.find((m) => m.userId === "b_del_adm")?.ownerHideMyBots).toBeNull();
        expect(paged.members.find((m) => m.userId === "b_self")?.ownerHideMyBots).toBeNull();
        const searched = await memberQueries.searchMembers(db, "srv", "DelAdmBot");
        expect(searched.members[0]?.ownerHideMyBots).toBeNull();

        // 2. channel-posters.ts (listChannelPosters & buildListReadableServerChannelMemberUserIdsQuery).
        const posters = await channelPostersQueries.listChannelPosters(db, "ch_pub", "srv");
        expect(posters.find((p) => p.userId === "b_del_adm")?.ownerHideMyBots).toBeNull();
        const readableQuery = channelPostersQueries.buildListReadableServerChannelMemberUserIdsQuery(
          db,
          "srv",
          "ch_pub",
          "none",
        );
        const { sql: readableSql, params: readableParams } = readableQuery.toSQL();
        const readableEqp = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${readableSql}`)
          .all(...readableParams) as Array<{ detail: string }>;
        expect(readableEqp.some((r) => /\bSCAN (?:user|community_server_member)\b/.test(r.detail))).toBe(false);
        const readableIds = (await readableQuery).map((r) => r.userId);
        // b_self has hide_my_bots=1 but is self-owned -> must fail closed and NOT be readable under "none".
        expect(readableIds).not.toContain("b_self");

        // 3. Remove explicit poster on b_del_adm, then check listServerChannelPermissionStates + transition -> none.
        sqlite.exec("DELETE FROM community_channel_member WHERE id = 'cm_p1';");
        const permState = await channelQueries.listServerChannelPermissionStates(
          db,
          {
            id: "ch_pub",
            serverId: "srv",
            creatorId: "u_owner",
            postingPolicy: "everyone",
            botDefaultPermission: "none",
          },
          false,
        );
        expect(permState.noAccessUserIds).toEqual(["b_vis"]);

        const tightened = await channelQueries.transitionChannelBotDefaultPermission(db, {
          channelId: "ch_pub",
          serverId: "srv",
          previousPermission: "write",
          nextPermission: "none",
          actorUserId: "u_owner",
          isPrivate: false,
          creatorId: "u_owner",
        });
        // Active owner's bot (b_vis) is preserved, while soft-deleted admin's bot (b_del_adm) is NOT.
        expect(tightened?.preservedAdminBotIds).toEqual(["b_vis"]);
        expect([...(tightened?.revokedReadBotIds ?? [])].sort()).toEqual(["b_del_adm", "b_self"]);
        expect(tightened?.removedFollows.map((f) => f.botId).sort()).toEqual(["b_del_adm", "b_self"]);

        // 4. deleteChannelMemberAndChildParticipants survivingHumanGuard:
        //    Orphan bots (even hide_my_bots=0) look human -> leaving does NOT leak "last-human",
        //    while an active-owner visible bot (b_vis, hide_my_bots=0) DOES enforce "last-human".
        sqlite.exec("UPDATE community_server_member SET hide_my_bots = 0 WHERE user_id = 'b_self';");
        const leaveDel = await channelQueries.deleteChannelMemberAndChildParticipants(db, "ch_p_del", "u_human", {
          requireSurvivingHuman: true,
        });
        expect(leaveDel.status).toBe("removed");
        const leaveSelf = await channelQueries.deleteChannelMemberAndChildParticipants(db, "ch_p_self", "u_human", {
          requireSurvivingHuman: true,
        });
        expect(leaveSelf.status).toBe("removed");
        const leaveVis = await channelQueries.deleteChannelMemberAndChildParticipants(db, "ch_p_vis", "u_human", {
          requireSurvivingHuman: true,
        });
        expect(leaveVis.status).toBe("last-human");
      } finally {
        sqlite.close();
      }
    },
  );

  it(
    "filterChannelVisibleUserIdsWithSuppression projects unattended hidden bots in one query",
    async () => {
      const { db, sqlite } = createMigratedDb();
      try {
        const now = "2026-12-29T00:00:00.000Z";
        await db.insert(user).values([
          { id: "u_alice", name: "Alice", email: "alice@vis.test", discriminator: "0001" },
          { id: "u_bob", name: "Bob", email: "bob@vis.test", discriminator: "0002" },
          {
            id: "u_deleted",
            name: "Deleted",
            email: "del@vis.test",
            discriminator: "0003",
            deletedAt: now,
          },
          {
            id: "b_alice_hid",
            name: "AliceHid",
            email: "ah@vis.test",
            discriminator: "1001",
            isBot: true,
            ownerUserId: "u_alice",
          },
          {
            id: "b_bob_hid",
            name: "BobHid",
            email: "bh@vis.test",
            discriminator: "1002",
            isBot: true,
            ownerUserId: "u_bob",
          },
          {
            id: "b_bob_vis",
            name: "BobVis",
            email: "bv@vis.test",
            discriminator: "1003",
            isBot: true,
            ownerUserId: "u_bob",
          },
          {
            id: "b_bob_pnone",
            name: "BobPNone",
            email: "bp@vis.test",
            discriminator: "1004",
            isBot: true,
            ownerUserId: "u_bob",
          },
          {
            id: "b_orphan",
            name: "Orphan",
            email: "or@vis.test",
            discriminator: "1005",
            isBot: true,
            ownerUserId: "u_deleted",
          },
        ]);
        await db.insert(communityServer).values({ id: "srv_v", name: "Vis", ownerId: "u_alice" });
        await db.insert(communityServerMember).values([
          { id: "sm_a", serverId: "srv_v", userId: "u_alice", role: "owner" },
          { id: "sm_b", serverId: "srv_v", userId: "u_bob", role: "member" },
          { id: "sm_d", serverId: "srv_v", userId: "u_deleted", role: "member" },
          {
            id: "sm_bah",
            serverId: "srv_v",
            userId: "b_alice_hid",
            role: "member",
            hideMyBots: true,
            allowBotInPrivateWithoutOwner: false,
          },
          {
            id: "sm_bbh",
            serverId: "srv_v",
            userId: "b_bob_hid",
            role: "member",
            hideMyBots: true,
            allowBotInPrivateWithoutOwner: false,
          },
          {
            id: "sm_bbv",
            serverId: "srv_v",
            userId: "b_bob_vis",
            role: "member",
            hideMyBots: false,
            allowBotInPrivateWithoutOwner: false,
          },
          {
            id: "sm_bbp",
            serverId: "srv_v",
            userId: "b_bob_pnone",
            role: "member",
            hideMyBots: true,
            allowBotInPrivateWithoutOwner: false,
          },
          {
            id: "sm_bor",
            serverId: "srv_v",
            userId: "b_orphan",
            role: "member",
            hideMyBots: false,
            allowBotInPrivateWithoutOwner: false,
          },
        ]);
        await db.insert(communityCategory).values({
          id: "cat_v_priv",
          serverId: "srv_v",
          name: "Secret",
          position: 0,
          private: 1,
        });
        await db.insert(communityChannel).values([
          {
            id: "ch_v_priv",
            serverId: "srv_v",
            categoryId: "cat_v_priv",
            name: "vault",
            type: "text",
            creatorId: "u_bob",
          },
          {
            id: "ch_v_gdm",
            serverId: null,
            name: "Squad",
            type: "group_dm",
            creatorId: "u_alice",
          },
        ]);
        // u_alice & b_alice_hid + b_bob_* + b_orphan have access, but u_bob is NOT creator of ch_v_priv2.
        await db.insert(communityChannel).values({
          id: "ch_v_priv2",
          serverId: "srv_v",
          categoryId: "cat_v_priv",
          name: "vault2",
          type: "text",
          creatorId: "u_alice",
        });
        await db.insert(communityChannelMember).values([
          { id: "cm_v_a", channelId: "ch_v_priv2", userId: "u_alice", relation: "access" },
          { id: "cm_v_bah", channelId: "ch_v_priv2", userId: "b_alice_hid", relation: "access" },
          { id: "cm_v_bbh", channelId: "ch_v_priv2", userId: "b_bob_hid", relation: "access" },
          { id: "cm_v_bbv", channelId: "ch_v_priv2", userId: "b_bob_vis", relation: "access" },
          { id: "cm_v_bbp", channelId: "ch_v_priv2", userId: "b_bob_pnone", relation: "access" },
          { id: "cm_v_bbp_n", channelId: "ch_v_priv2", userId: "b_bob_pnone", relation: "perm_none" },
          { id: "cm_v_bor", channelId: "ch_v_priv2", userId: "b_orphan", relation: "access" },
          // In ch_v_priv (creator = u_bob), u_alice is absent so b_alice_hid is unattended.
          { id: "cm_v1_bah", channelId: "ch_v_priv", userId: "b_alice_hid", relation: "access" },
          // Group DM members.
          { id: "cm_g_a", channelId: "ch_v_gdm", userId: "u_alice", relation: "access" },
          { id: "cm_g_d", channelId: "ch_v_gdm", userId: "u_deleted", relation: "access" },
        ]);

        // Empty candidates -> empty sets (0 queries).
        const empty = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_priv2",
          [],
          "u_alice",
        );
        expect([...empty.visibleIds]).toEqual([]);
        expect([...empty.suppressedHiddenIds]).toEqual([]);

        // Private channel viewed by u_alice:
        // - u_alice, b_alice_hid -> visible (u_alice is creator)
        // - b_bob_hid -> suppressedHidden (foreign hidden unattended)
        // - b_orphan -> suppressedHidden (deleted owner -> fail-closed hidden unattended)
        // - b_bob_vis -> neither (visible unattended -> hint must fire)
        // - b_bob_pnone -> neither (perm_none -> hint must fire)
        const privRes = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_priv2",
          ["u_alice", "b_alice_hid", "b_bob_hid", "b_bob_vis", "b_bob_pnone", "b_orphan", "u_bob"],
          "u_alice",
        );
        expect([...privRes.visibleIds].sort()).toEqual(["b_alice_hid", "u_alice"]);
        expect([...privRes.suppressedHiddenIds].sort()).toEqual(["b_bob_hid", "b_orphan"]);

        // Same-owner household unattended hidden bot (revealToOwner): NOT suppressed for u_alice!
        const ownRes = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_priv",
          ["b_alice_hid"],
          "u_alice",
        );
        expect([...ownRes.visibleIds]).toEqual([]);
        expect([...ownRes.suppressedHiddenIds]).toEqual([]);

        // Direct group_dm channel: active member visible, deleted user excluded, 0 suppressed.
        const gdmRes = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_gdm",
          ["u_alice", "u_deleted", "u_bob"],
          "u_alice",
        );
        expect([...gdmRes.visibleIds]).toEqual(["u_alice"]);
        expect([...gdmRes.suppressedHiddenIds]).toEqual([]);

        // Defense-in-depth under validateBotOwner: a bot whose soft-deleted owner still has
        // an access row OR is channel creator must fail closed (unattended & hidden, NOT visible).
        await db.insert(communityChannelMember).values({
          id: "cm_v_del_owner",
          channelId: "ch_v_priv2",
          userId: "u_deleted",
          relation: "access",
        });
        await db.insert(communityChannel).values({
          id: "ch_v_del_creator",
          serverId: "srv_v",
          categoryId: "cat_v_priv",
          name: "del-vault",
          type: "text",
          creatorId: "u_deleted",
        });
        await db.insert(communityChannelMember).values({
          id: "cm_v_del_cr_bor",
          channelId: "ch_v_del_creator",
          userId: "b_orphan",
          relation: "access",
        });
        const orphanAccessRes = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_priv2",
          ["b_orphan"],
          "u_alice",
        );
        expect([...orphanAccessRes.visibleIds]).toEqual([]);
        expect([...orphanAccessRes.suppressedHiddenIds]).toEqual(["b_orphan"]);
        const orphanCreatorRes = await channelQueries.filterChannelVisibleUserIdsWithSuppression(
          db,
          "ch_v_del_creator",
          ["b_orphan"],
          "u_alice",
        );
        expect([...orphanCreatorRes.visibleIds]).toEqual([]);
        expect([...orphanCreatorRes.suppressedHiddenIds]).toEqual(["b_orphan"]);
        const orphanPlainVisible = await channelQueries.filterChannelVisibleUserIds(
          db,
          "ch_v_del_creator",
          ["b_orphan"],
        );
        expect([...orphanPlainVisible]).toEqual([]);
      } finally {
        sqlite.close();
      }
    },
  );
});

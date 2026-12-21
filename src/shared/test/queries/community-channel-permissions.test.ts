import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import * as agentInboxQueries from "../../src/db/queries/community/agent-inbox";
import * as botFollowQueries from "../../src/db/queries/community/bot-follow";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as markQueries from "../../src/db/queries/community/mark";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import { resolveNotificationEligibilityForUsers } from "../../src/db/queries/community/notification-eligibility";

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
        { id: "sm_b_admin", serverId: "srv", userId: "b_admin", role: "member" },
        { id: "sm_b_member", serverId: "srv", userId: "b_member", role: "member" },
        { id: "sm_b_peer", serverId: "srv", userId: "b_peer", role: "member" },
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
      const chDm = await channelQueries.createChannel(db, { type: "dm", creatorId: "u_member" });
      const chGroup = await channelQueries.createChannel(db, { type: "group_dm", name: "squad", creatorId: "u_member" });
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
      // - b_peer: readable (`perm_read`), NOT writable, excluded from bulk wake, notification level capped to mentions
      // - b_member: NOT readable (`none`) on anchor + child thread, hidden from visible channels & scope members
      expect(await channelQueries.canUserWriteChannel(db, chText.id, "b_admin")).toBe(true);
      expect(await channelQueries.canUserWriteChannel(db, chTextThread.id, "b_admin")).toBe(true);
      expect(await channelQueries.canUserWriteChannel(db, chText.id, "b_peer")).toBe(false);
      expect(await channelQueries.canUserWriteChannel(db, chText.id, "b_member")).toBe(false);
      expect(await channelQueries.canUserWriteChannel(db, chDm.id, "b_member")).toBe(true);
      expect(await channelQueries.canUserWriteChannel(db, chGroup.id, "b_member")).toBe(true);

      expect(await channelQueries.resolveChannelAccessContext(db, chText.id, "b_member")).toBeNull();
      expect(await channelQueries.resolveChannelAccessContext(db, chTextThread.id, "b_member")).toBeNull();
      expect(await channelQueries.resolveChannelAccessContext(db, chForum.id, "b_member")).toBeNull();
      expect(await channelQueries.resolveChannelAccessContext(db, chForumPost.id, "b_member")).toBeNull();
      expect((await channelQueries.resolveChannelAccessContext(db, chText.id, "b_peer"))?.permission).toBe("read");
      expect((await channelQueries.resolveChannelAccessContext(db, chTextThread.id, "b_admin"))?.permission).toBe("write");

      // Readable member IDs & scope resolution exclude `none` bots (`b_member`).
      const readableIds = await channelQueries.listReadableServerChannelMemberUserIds(db, "srv", chText.id, "none");
      expect(readableIds.sort()).toEqual(["b_admin", "b_peer", "u_admin", "u_member", "u_owner"]);
      const scopeIds = await membersResolver.resolveScopeMemberUserIds(db, chTextThread.id);
      expect(scopeIds.sort()).toEqual(["b_admin", "b_peer", "u_admin", "u_member", "u_owner"]);

      // Bulk wake (for @everyone / non-mention replies) includes humans + write bots, excludes `read` & `none` bots.
      const bulkWake = await channelQueries.filterChannelBulkWakeUserIds(
        db,
        chText.id,
        ["u_owner", "u_admin", "u_member", "b_admin", "b_peer", "b_member"],
      );
      expect(bulkWake).toEqual(["u_owner", "u_admin", "u_member", "b_admin"]);

      // Notification eligibility caps read-only bot (`b_peer`) from "all" -> "mentions", marks `b_member` unreadable.
      const elig = await resolveNotificationEligibilityForUsers(db, ["u_member", "b_admin", "b_peer", "b_member"], "m_text_1");
      expect(elig.get("b_admin")).toMatchObject({ isReadable: true, currentLevel: "all" });
      expect(elig.get("b_peer")).toMatchObject({ isReadable: true, currentLevel: "mentions" });
      expect(elig.get("b_member")).toMatchObject({ isReadable: false });

      // listVisibleTopLevelChannelsForUser hides `none` channels (`chText`, `chForum`) from `b_member`, keeps `chPriv` (`read`).
      const visibleForMemberBot = await channelQueries.listVisibleTopLevelChannelsForUser(db, "b_member");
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
      expect(await channelQueries.resolveChannelAccessContext(db, chPriv.id, "u_member")).toBeNull();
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
      expect(await channelQueries.canUserWriteChannel(db, chText.id, "b_peer")).toBe(true);

      const demoted = await channelQueries.setChannelPermissionOverride(db, {
        channelId: chText.id,
        userId: "b_peer",
        permission: "none",
        addedBy: "u_admin",
        targetIsBot: true,
      });
      expect(demoted.previousPermission).toBe("write");
      expect(await channelQueries.resolveChannelAccessContext(db, chText.id, "b_peer")).toBeNull();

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
        { id: "sm_b_member", serverId: "srv", userId: "b_member", role: "member" },
        { id: "sm_b_override", serverId: "srv", userId: "b_override", role: "member" },
        { id: "sm_b_clear", serverId: "srv", userId: "b_clear", role: "member" },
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

      // 1. setChannelPermissionOverride write -> read preserves marks & follows, clears child-thread notify.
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
      expect(await channelQueries.isChannelMember(db, thread.id, "b_override", "notify")).toBe(false);

      // 2. transitionChannelBotDefaultPermission write -> read preserves marks & follows for b_member, clears child-thread notify.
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
      expect(await channelQueries.isChannelMember(db, thread.id, "b_member", "notify")).toBe(false);

      // 3. clearChannelPermissionOverride falling back to read preserves marks & follows, clears child-thread notify.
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
      expect(await channelQueries.isChannelMember(db, thread.id, "b_clear", "notify")).toBe(false);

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
    } finally {
      sqlite.close();
    }
  });
});

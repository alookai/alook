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
import { user } from "../../src/db/schema";
import * as channelQueries from "../../src/db/queries/community/channel";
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
        { id: "sm_owner", serverId: "srv", userId: "u_owner", role: "owner" },
        { id: "sm_admin", serverId: "srv", userId: "u_admin", role: "admin" },
        { id: "sm_member", serverId: "srv", userId: "u_member", role: "member" },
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

      // listServerChannelPermissionStates returns overrides + computed readOnlyUserIds + noAccessUserIds.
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
});

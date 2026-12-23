import { describe, expect, it } from "vitest";
import {
  accountChannelCursor,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityNotificationSetting,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import { resolveNotificationEligibilityForUsers } from "../../src/db/queries/community/notification-eligibility";
import { createMigratedDb } from "../helpers/migrated-db";

describe("resolveNotificationEligibilityForUsers", () => {
  it("returns no rows without querying for an empty recipient set", async () => {
    const queries: string[] = [];
    const { db, sqlite } = createMigratedDb({ logQuery: (sql) => queries.push(sql) });
    try {
      await expect(resolveNotificationEligibilityForUsers(db, [], "m1")).resolves.toEqual(new Map());
      expect(queries).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });

  it("resolves more than 90 recipients in one JSON-set query and preserves policy, attention, cursor, and isBot state", async () => {
    const queries: string[] = [];
    const { db, sqlite } = createMigratedDb({ logQuery: (sql) => queries.push(sql) });
    try {
      const userIds = Array.from({ length: 150 }, (_, index) => `u${index}`);
      await db.insert(user).values(
        userIds.map((id, index) => ({
          id,
          name: `User ${index}`,
          email: `${id}@example.test`,
          isBot: index === 1,
        })),
      ).run();
      await db.insert(communityServer).values({ id: "srv_1", name: "S1", ownerId: "u0" }).run();
      await db.insert(communityServerMember).values(
        userIds
          .filter((id) => id !== "u89")
          .map((id) => ({ id: `sm_${id}`, serverId: "srv_1", userId: id, role: "member" })),
      ).run();
      await db.insert(communityChannel).values({
        id: "ch_1",
        serverId: "srv_1",
        name: "general",
        type: "text",
      }).run();
      await db.insert(communityMessage).values({
        id: "m1",
        channelId: "ch_1",
        authorId: "u0",
        content: "hello",
        seq: 5,
      }).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_0", userId: "u0", channelId: "ch_1", level: "nothing" },
        { id: "ns_120", userId: "u120", channelId: "ch_1", level: "mentions" },
      ]).run();
      await db.insert(communityMention).values([
        { id: "mn_120", messageId: "m1", channelId: "ch_1", userId: "u120", kind: "mention" },
      ]).run();
      await db.insert(accountChannelCursor).values([
        { accountId: "u149", channelId: "ch_1", participating: 0, floorSeq: 0, readSeq: 5, readMessageId: "m1", readAt: "2026-12-20T00:00:00.000Z", hasUnread: 0, updatedRev: 0 },
      ]).run();

      queries.length = 0;
      const result = await resolveNotificationEligibilityForUsers(db, userIds, "m1");

      expect(queries).toHaveLength(1);
      expect(result.size).toBe(150);
      expect(result.get("u0")).toEqual({ currentLevel: "nothing", hasAttention: false, isUnread: true, isReadable: true, isBot: false });
      expect(result.get("u1")).toEqual({ currentLevel: "all", hasAttention: false, isUnread: true, isReadable: true, isBot: true });
      expect(result.get("u89")).toEqual({ currentLevel: "all", hasAttention: false, isUnread: true, isReadable: false, isBot: false });
      expect(result.get("u120")).toEqual({ currentLevel: "mentions", hasAttention: true, isUnread: true, isReadable: true, isBot: false });
      expect(result.get("u149")).toEqual({ currentLevel: "all", hasAttention: false, isUnread: false, isReadable: true, isBot: false });
    } finally {
      sqlite.close();
    }
  });

  it("excludes soft-deleted users and marks blocked DM peers unreadable in either block direction", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const seedDm = async (channelId: string, peerId: string, messageId: string) => {
        await db.insert(communityChannel).values({ id: channelId, type: "dm" }).run();
        await db.insert(communityChannelMember).values([
          { id: `${channelId}_s`, channelId, userId: "sender", relation: "access" },
          { id: `${channelId}_p`, channelId, userId: peerId, relation: "access" },
        ]).run();
        await db.insert(communityMessage).values({ id: messageId, channelId, authorId: "sender", content: "hi", seq: 1 }).run();
      };
      await db.insert(user).values([
        { id: "sender", name: "Sender", email: "sender@example.test" },
        { id: "open_peer", name: "Open", email: "open@example.test" },
        { id: "blocked_by_sender", name: "Blocked1", email: "b1@example.test" },
        { id: "blocker_of_sender", name: "Blocked2", email: "b2@example.test" },
        { id: "deleted_user", name: "Deleted", email: "del@example.test", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await seedDm("dm_open", "open_peer", "m_open");
      await seedDm("dm_blocked_out", "blocked_by_sender", "m_blocked_out");
      await seedDm("dm_blocked_in", "blocker_of_sender", "m_blocked_in");
      await seedDm("dm_deleted", "deleted_user", "m_deleted");
      await db.insert(communityFriendship).values([
        { id: "fr1", requesterId: "sender", addresseeId: "blocked_by_sender", status: "blocked" },
        { id: "fr2", requesterId: "blocker_of_sender", addresseeId: "sender", status: "blocked" },
      ]).run();

      expect((await resolveNotificationEligibilityForUsers(db, ["open_peer"], "m_open")).get("open_peer")?.isReadable).toBe(true);
      expect((await resolveNotificationEligibilityForUsers(db, ["blocked_by_sender"], "m_blocked_out")).get("blocked_by_sender")?.isReadable).toBe(false);
      expect((await resolveNotificationEligibilityForUsers(db, ["blocker_of_sender"], "m_blocked_in")).get("blocker_of_sender")?.isReadable).toBe(false);
      expect((await resolveNotificationEligibilityForUsers(db, ["deleted_user"], "m_deleted")).has("deleted_user")).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("preserves exact flat-join parity across Hide My Bots, private categories, side threads, work threads, group DMs, and 7-tier notification precedence", async () => {
    const queries: string[] = [];
    const { db, sqlite } = createMigratedDb({ logQuery: (sql) => queries.push(sql) });
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", email: "owner@example.test", isBot: false },
        { id: "admin", name: "Admin", email: "admin@example.test", isBot: false },
        { id: "member", name: "Member", email: "member@example.test", isBot: false },
        { id: "hidden_owner", name: "HiddenOwner", email: "ho@example.test", isBot: false },
        { id: "public_owner", name: "PublicOwner", email: "po@example.test", isBot: false },
        { id: "bot_hidden", name: "BotHidden", email: "bh@example.test", isBot: true, ownerUserId: "hidden_owner" },
        { id: "bot_visible", name: "BotVisible", email: "bv@example.test", isBot: true, ownerUserId: "public_owner" },
        { id: "bot_visible_grant", name: "BotGrant", email: "bg@example.test", isBot: true, ownerUserId: "public_owner" },
        { id: "bot_inactive", name: "BotInactive", email: "bi@example.test", isBot: true, ownerUserId: "owner" },
      ]).run();
      await db.insert(communityMachine).values({
        id: "mach_1", userId: "owner", displayName: "M1", status: "online",
      }).run();
      await db.insert(communityBotBinding).values([
        { userId: "bot_hidden", machineId: "mach_1", runtime: "claude", isActive: true },
        { userId: "bot_visible", machineId: "mach_1", runtime: "claude", isActive: true },
        { userId: "bot_visible_grant", machineId: "mach_1", runtime: "claude", isActive: true },
        { userId: "bot_inactive", machineId: "mach_1", runtime: "claude", isActive: false },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_p", name: "Parity", ownerId: "owner", defaultNotificationLevel: "mentions",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_o", serverId: "srv_p", userId: "owner", role: "owner", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { id: "sm_a", serverId: "srv_p", userId: "admin", role: "admin", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { id: "sm_m", serverId: "srv_p", userId: "member", role: "member", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { id: "sm_ho", serverId: "srv_p", userId: "hidden_owner", role: "member", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { id: "sm_po", serverId: "srv_p", userId: "public_owner", role: "member", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
        { id: "sm_bh", serverId: "srv_p", userId: "bot_hidden", role: "member" },
        { id: "sm_bv", serverId: "srv_p", userId: "bot_visible", role: "member" },
        { id: "sm_bg", serverId: "srv_p", userId: "bot_visible_grant", role: "member" },
      ]).run();
      await db.insert(communityCategory).values({
        id: "cat_priv", serverId: "srv_p", name: "Secret", private: 1, creatorId: "owner",
      }).run();
      await db.insert(communityChannel).values([
        { id: "ch_bot_none", serverId: "srv_p", name: "humans-only", type: "text", botDefaultPermission: "none" },
        { id: "ch_priv", serverId: "srv_p", categoryId: "cat_priv", name: "vault", type: "text", creatorId: "owner", defaultNotificationLevel: "all" },
        { id: "th_priv", serverId: "srv_p", name: "vault-thread", type: "thread", parentChannelId: "ch_priv", creatorId: "owner" },
        { id: "gdm_1", name: "Group", type: "group_dm", creatorId: "owner" },
        { id: "wt_1", name: "Work", type: "work_thread", creatorId: "owner" },
      ]).run();
      await db.insert(communityChannelMember).values([
        // perm_none on ch_bot_none for admin (human admin bypasses!) and member (blocked!)
        { id: "cm_1", channelId: "ch_bot_none", userId: "admin", relation: "perm_none" },
        { id: "cm_2", channelId: "ch_bot_none", userId: "member", relation: "perm_none" },
        { id: "cm_3", channelId: "ch_bot_none", userId: "bot_visible_grant", relation: "perm_read" },
        // Private vault access: bot_hidden has access but hidden_owner does NOT (unattended -> blocked!);
        // bot_visible has access and public_owner allows unattended private bots -> readable!
        { id: "cm_4", channelId: "ch_priv", userId: "member", relation: "access" },
        { id: "cm_5", channelId: "ch_priv", userId: "bot_hidden", relation: "access" },
        { id: "cm_6", channelId: "ch_priv", userId: "bot_visible", relation: "access" },
        // Group DM & work thread access
        { id: "cm_7", channelId: "gdm_1", userId: "owner", relation: "access" },
        { id: "cm_8", channelId: "gdm_1", userId: "member", relation: "access" },
        { id: "cm_9", channelId: "wt_1", userId: "owner", relation: "access" },
        { id: "cm_10", channelId: "wt_1", userId: "bot_inactive", relation: "access" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_bn", channelId: "ch_bot_none", authorId: "owner", content: "hi", seq: 2 },
        { id: "m_th", channelId: "th_priv", authorId: "owner", content: "thread msg", seq: 3 },
        { id: "m_sys", channelId: "th_priv", authorId: "owner", content: "sys", type: "system", seq: 4 },
        { id: "m_gdm", channelId: "gdm_1", authorId: "owner", content: "group hi", seq: 1 },
        { id: "m_wt", channelId: "wt_1", authorId: "owner", content: "work hi", seq: 1 },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_s", userId: "member", serverId: "srv_p", level: "nothing" },
        { id: "ns_p", userId: "admin", channelId: "ch_priv", level: "mentions" },
        { id: "ns_t", userId: "owner", channelId: "th_priv", level: "nothing" },
      ]).run();
      await db.insert(accountChannelCursor).values([
        { accountId: "bot_visible", channelId: "th_priv", participating: 1, floorSeq: 3, readSeq: 0, readMessageId: null, readAt: null, hasUnread: 0, updatedRev: 0 },
      ]).run();

      queries.length = 0;
      const bnRes = await resolveNotificationEligibilityForUsers(
        db,
        ["admin", "member", "bot_hidden", "bot_visible", "bot_visible_grant"],
        "m_bn",
      );
      expect(queries).toHaveLength(1);
      // Verify flattened SQL uses flat LEFT JOINs (zero correlated notification_setting/channel subqueries).
      expect(queries[0]).not.toMatch(/select\s+"community_notification_setting"\."level"/i);
      expect(queries[0]).not.toMatch(/exists\s*\(\s*select\s+1\s+from\s+community_channel\s+as\s+readable_anchor/i);
      expect(bnRes.get("admin")).toMatchObject({ isReadable: true, currentLevel: "mentions" });
      expect(bnRes.get("member")).toMatchObject({ isReadable: false, currentLevel: "nothing" });
      expect(bnRes.get("bot_hidden")).toMatchObject({ isReadable: true, isBot: true });
      expect(bnRes.get("bot_visible")).toMatchObject({ isReadable: false, isBot: true });
      expect(bnRes.get("bot_visible_grant")).toMatchObject({ isReadable: true, isBot: true });

      // Private side thread: unattended hidden bot blocked, allowed unattended visible bot readable (and floorSeq=3 => isUnread:false).
      // Notification precedence: owner(thread=nothing) > admin(parent=mentions) > member(server=nothing) > bot_visible(parent default=all).
      const thRes = await resolveNotificationEligibilityForUsers(
        db,
        ["owner", "admin", "member", "bot_hidden", "bot_visible"],
        "m_th",
      );
      expect(thRes.get("owner")).toMatchObject({ isReadable: true, currentLevel: "nothing", isUnread: true });
      expect(thRes.get("admin")).toMatchObject({ isReadable: false, currentLevel: "mentions" });
      expect(thRes.get("member")).toMatchObject({ isReadable: true, currentLevel: "nothing", isUnread: true });
      expect(thRes.get("bot_hidden")).toMatchObject({ isReadable: false });
      expect(thRes.get("bot_visible")).toMatchObject({ isReadable: true, currentLevel: "all", isUnread: false });

      // Positive P2-3 parity: once hidden_owner is granted private channel access, bot_hidden becomes readable (exercises eq(anchorCat.private, 1) guard).
      await db.insert(communityChannelMember).values({
        id: "cm_ho_priv", channelId: "ch_priv", userId: "hidden_owner", relation: "access",
      }).run();
      const thWithOwnerRes = await resolveNotificationEligibilityForUsers(db, ["bot_hidden"], "m_th");
      expect(thWithOwnerRes.get("bot_hidden")).toMatchObject({ isReadable: true, currentLevel: "all", isUnread: true });

      // System message is never unread.
      const sysRes = await resolveNotificationEligibilityForUsers(db, ["member"], "m_sys");
      expect(sysRes.get("member")?.isUnread).toBe(false);

      // Group DM: access members readable, non-members unreadable.
      const gdmRes = await resolveNotificationEligibilityForUsers(db, ["member", "admin"], "m_gdm");
      expect(gdmRes.get("member")?.isReadable).toBe(true);
      expect(gdmRes.get("admin")?.isReadable).toBe(false);

      // Work thread: owner readable with default 'mentions'; inactive owner bot unreadable.
      const wtRes = await resolveNotificationEligibilityForUsers(db, ["owner", "bot_inactive", "member"], "m_wt");
      expect(wtRes.get("owner")).toMatchObject({ isReadable: true, currentLevel: "mentions" });
      expect(wtRes.get("bot_inactive")).toMatchObject({ isReadable: false });
      expect(wtRes.get("member")).toMatchObject({ isReadable: false });
    } finally {
      sqlite.close();
    }
  });
});

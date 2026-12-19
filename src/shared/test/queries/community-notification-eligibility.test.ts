import { describe, expect, it } from "vitest";
import {
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityNotificationSetting,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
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
      await db.insert(communityReadState).values([
        { id: "rs_149", userId: "u149", channelId: "ch_1", lastReadSeq: 5, lastReadAt: "2026-12-20T00:00:00.000Z" },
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
      await db.insert(user).values([
        { id: "sender", name: "Sender", email: "sender@example.test" },
        { id: "open_peer", name: "Open", email: "open@example.test" },
        { id: "blocked_by_sender", name: "Blocked1", email: "b1@example.test" },
        { id: "blocker_of_sender", name: "Blocked2", email: "b2@example.test" },
        { id: "deleted_user", name: "Deleted", email: "del@example.test", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "dm_open", type: "dm" },
        { id: "dm_blocked_out", type: "dm" },
        { id: "dm_blocked_in", type: "dm" },
        { id: "dm_deleted", type: "dm" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm1", channelId: "dm_open", userId: "sender", relation: "access" },
        { id: "cm2", channelId: "dm_open", userId: "open_peer", relation: "access" },
        { id: "cm3", channelId: "dm_blocked_out", userId: "sender", relation: "access" },
        { id: "cm4", channelId: "dm_blocked_out", userId: "blocked_by_sender", relation: "access" },
        { id: "cm5", channelId: "dm_blocked_in", userId: "sender", relation: "access" },
        { id: "cm6", channelId: "dm_blocked_in", userId: "blocker_of_sender", relation: "access" },
        { id: "cm7", channelId: "dm_deleted", userId: "sender", relation: "access" },
        { id: "cm8", channelId: "dm_deleted", userId: "deleted_user", relation: "access" },
      ]).run();
      await db.insert(communityFriendship).values([
        { id: "fr1", requesterId: "sender", addresseeId: "blocked_by_sender", status: "blocked" },
        { id: "fr2", requesterId: "blocker_of_sender", addresseeId: "sender", status: "blocked" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_open", channelId: "dm_open", authorId: "sender", content: "hi", seq: 1 },
        { id: "m_blocked_out", channelId: "dm_blocked_out", authorId: "sender", content: "hi", seq: 1 },
        { id: "m_blocked_in", channelId: "dm_blocked_in", authorId: "sender", content: "hi", seq: 1 },
        { id: "m_deleted", channelId: "dm_deleted", authorId: "sender", content: "hi", seq: 1 },
      ]).run();

      const openRes = await resolveNotificationEligibilityForUsers(db, ["open_peer"], "m_open");
      expect(openRes.get("open_peer")?.isReadable).toBe(true);

      const blockedOutRes = await resolveNotificationEligibilityForUsers(db, ["blocked_by_sender"], "m_blocked_out");
      expect(blockedOutRes.get("blocked_by_sender")?.isReadable).toBe(false);

      const blockedInRes = await resolveNotificationEligibilityForUsers(db, ["blocker_of_sender"], "m_blocked_in");
      expect(blockedInRes.get("blocker_of_sender")?.isReadable).toBe(false);

      const deletedRes = await resolveNotificationEligibilityForUsers(db, ["deleted_user"], "m_deleted");
      expect(deletedRes.has("deleted_user")).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});

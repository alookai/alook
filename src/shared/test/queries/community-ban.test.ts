import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import * as banQueries from "../../src/db/queries/community/ban";
import * as inviteQueries from "../../src/db/queries/community/invite";
import {
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerInvite,
  communityServerMember,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

describe("communityBan queries & atomic invite enforcement", () => {
  it("bans a member, cascades their owned bots & server-scoped state, lists bans, and unbans cleanly", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", discriminator: "0001", email: "owner@example.test" },
        { id: "target", name: "Target", discriminator: "1234", email: "target@example.test" },
        { id: "target-bot", name: "TargetBot", discriminator: "5678", email: "bot@example.test", isBot: true, ownerUserId: "target" },
        { id: "bystander", name: "Bystander", discriminator: "9999", email: "bystander@example.test" },
      ]).run();
      await db.insert(communityServer).values([
        { id: "srv-1", name: "Server 1", ownerId: "owner" },
        { id: "srv-2", name: "Server 2", ownerId: "owner" },
      ]).run();
      await db.insert(communityServerMember).values([
        { id: "m-owner-1", serverId: "srv-1", userId: "owner", role: "owner" },
        { id: "m-target-1", serverId: "srv-1", userId: "target", role: "member" },
        { id: "m-bot-1", serverId: "srv-1", userId: "target-bot", role: "member" },
        { id: "m-bystander-1", serverId: "srv-1", userId: "bystander", role: "member" },
        { id: "m-target-2", serverId: "srv-2", userId: "target", role: "member" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch-1", serverId: "srv-1", name: "general", type: "text" },
        { id: "ch-2", serverId: "srv-2", name: "other", type: "text" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm-target-1", channelId: "ch-1", userId: "target" },
        { id: "cm-bot-1", channelId: "ch-1", userId: "target-bot" },
        { id: "cm-target-2", channelId: "ch-2", userId: "target" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "msg-1", channelId: "ch-1", authorId: "owner", content: "hi", seq: 1 },
        { id: "msg-2", channelId: "ch-2", authorId: "owner", content: "hi", seq: 1 },
      ]).run();
      await db.insert(communityMessageMark).values([
        { messageId: "msg-1", channelId: "ch-1", userId: "target" },
        { messageId: "msg-1", channelId: "ch-1", userId: "target-bot" },
        { messageId: "msg-2", channelId: "ch-2", userId: "target" },
      ]).run();
      await db.insert(communityBotChannelFollow).values([
        { botId: "target-bot", channelId: "ch-1", serverId: "srv-1" },
      ]).run();
      await db.insert(communityServerInvite).values([
        { id: "inv-target-1", serverId: "srv-1", createdBy: "target", token: "tok-t1", maxUses: 5 },
        { id: "inv-owner-1", serverId: "srv-1", createdBy: "owner", token: "tok-o1", maxUses: 5 },
        { id: "inv-target-2", serverId: "srv-2", createdBy: "target", token: "tok-t2", maxUses: 5 },
      ]).run();

      const res = await banQueries.banUserFromServer(db, {
        serverId: "srv-1",
        targetUserId: "target",
        bannedBy: "owner",
        reason: "Spam links",
        botUserIds: ["target-bot"],
      });

      expect(res.wasMember).toBe(true);
      expect(res.ban).toMatchObject({
        serverId: "srv-1",
        userId: "target",
        bannedBy: "owner",
        reason: "Spam links",
      });
      expect(res.removedBotFollows).toEqual([
        { botId: "target-bot", channelId: "ch-1", serverId: "srv-1" },
      ]);

      // Target and their bot are removed from srv-1, bystander and srv-2 untouched.
      const remainingMembers = await db
        .select({ serverId: communityServerMember.serverId, userId: communityServerMember.userId })
        .from(communityServerMember)
        .all();
      expect(remainingMembers).toHaveLength(3);
      expect(remainingMembers).toEqual(expect.arrayContaining([
        { serverId: "srv-1", userId: "owner" },
        { serverId: "srv-1", userId: "bystander" },
        { serverId: "srv-2", userId: "target" },
      ]));

      const remainingChannelMembers = await db
        .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
        .from(communityChannelMember)
        .all();
      expect(remainingChannelMembers).toEqual([{ channelId: "ch-2", userId: "target" }]);

      const remainingMarks = await db
        .select({ channelId: communityMessageMark.channelId, userId: communityMessageMark.userId })
        .from(communityMessageMark)
        .all();
      expect(remainingMarks).toEqual([{ channelId: "ch-2", userId: "target" }]);

      const remainingInvites = await db
        .select({ id: communityServerInvite.id })
        .from(communityServerInvite)
        .all();
      expect(remainingInvites.map((r) => r.id).sort()).toEqual(["inv-owner-1", "inv-target-2"]);

      // Direct ban lookup and bot-owner lookup both resolve "target" in srv-1 only.
      expect(await banQueries.findBannedUserIdInServer(db, "srv-1", "target")).toBe("target");
      expect(await banQueries.findBannedUserIdInServer(db, "srv-1", "target-bot", "target")).toBe("target");
      expect(await banQueries.findBannedUserIdInServer(db, "srv-1", "bystander")).toBeNull();
      expect(await banQueries.findBannedUserIdInServer(db, "srv-2", "target")).toBeNull();

      // Re-banning updates the reason idempotently without throwing (and wasMember=false).
      const reban = await banQueries.banUserFromServer(db, {
        serverId: "srv-1",
        targetUserId: "target",
        bannedBy: "owner",
        reason: "Repeated spam",
        botUserIds: [],
      });
      expect(reban.wasMember).toBe(false);
      expect(reban.ban.reason).toBe("Repeated spam");

      // listServerBans returns hydrated target + banner fields.
      const list = await banQueries.listServerBans(db, "srv-1");
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        serverId: "srv-1",
        userId: "target",
        userName: "Target",
        userDiscriminator: "1234",
        userIsBot: false,
        bannedBy: "owner",
        bannedByName: "Owner",
        reason: "Repeated spam",
      });

      // Unban removes the row; second unban returns null.
      const unbanned = await banQueries.unbanUserFromServer(db, "srv-1", "target");
      expect(unbanned?.userId).toBe("target");
      expect(await banQueries.unbanUserFromServer(db, "srv-1", "target")).toBeNull();
      expect(await banQueries.findBannedUserIdInServer(db, "srv-1", "target")).toBeNull();
      expect(await banQueries.listServerBans(db, "srv-1")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("blocks banned users and bots of banned owners atomically inside useInvite without consuming invite uses", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", discriminator: "0001", email: "owner@example.test" },
        { id: "bob", name: "Bob", discriminator: "0002", email: "bob@example.test" },
        { id: "bob-bot", name: "BobBot", discriminator: "0003", email: "bob-bot@example.test", isBot: true, ownerUserId: "bob" },
      ]).run();
      await db.insert(communityServer).values([
        { id: "srv-1", name: "Server 1", ownerId: "owner" },
      ]).run();
      await db.insert(communityServerMember).values([
        { id: "m-owner", serverId: "srv-1", userId: "owner", role: "owner" },
      ]).run();
      await db.insert(communityServerInvite).values([
        { id: "inv-1", serverId: "srv-1", token: "tok-limited", createdBy: "owner", maxUses: 1, uses: 0 },
      ]).run();

      await banQueries.banUserFromServer(db, {
        serverId: "srv-1",
        targetUserId: "bob",
        bannedBy: "owner",
        reason: null,
        botUserIds: [],
      });

      // Banned human is rejected atomically without incrementing useCount.
      expect(await inviteQueries.useInvite(db, "tok-limited", "bob")).toBeNull();
      // Bot owned by banned human is also rejected atomically without incrementing useCount.
      expect(await inviteQueries.useInvite(db, "tok-limited", "bob-bot", { ownerUserId: "bob" })).toBeNull();

      const [afterBlocked] = await db
        .select({ uses: communityServerInvite.uses })
        .from(communityServerInvite)
        .where(eq(communityServerInvite.id, "inv-1"))
        .all();
      expect(afterBlocked?.uses).toBe(0);

      // Once unbanned, the exact same 1-use invite still works!
      await banQueries.unbanUserFromServer(db, "srv-1", "bob");
      const joined = await inviteQueries.useInvite(db, "tok-limited", "bob");
      expect(joined).not.toBeNull();
      expect(joined?.member?.userId).toBe("bob");
      const [afterJoined] = await db
        .select({ uses: communityServerInvite.uses })
        .from(communityServerInvite)
        .where(eq(communityServerInvite.id, "inv-1"))
        .all();
      expect(afterJoined?.uses).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

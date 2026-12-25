import { describe, expect, it } from "vitest";
import { communityFriendship } from "../../src/db/community-schema";
import {
  getLatestMessageSeq,
  getMessageIdentityByChannelAndSeq,
  getWakeMessageScopeById,
  getWakeMessageScopesByIds,
  listMessagesReferencingFriendship,
} from "../../src/db/queries/community/message";
import { createMigratedDb } from "../helpers/migrated-db";
import { seedChannelMembers, seedChannels, seedMessages, seedUsers } from "../helpers/community-fixtures";

describe("community message lookup queries", () => {
  it("resolves message identity by channel and seq (with Hide-My-Bots author visibility and 0-SCAN EQP)", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const { db, sqlite } = createMigratedDb({
      logQuery: (sql, params) => {
        captured.push({ sql, params });
      },
    });
    try {
      const t0 = "2026-12-20T00:00:00.000Z";
      await seedUsers(db, [
        { id: "u_owner" },
        { id: "u_hidden_owner" },
        { id: "u_vis_owner" },
        { id: "b_own", isBot: true, ownerUserId: "u_owner" },
        { id: "b_srv_hidden", isBot: true, ownerUserId: "u_hidden_owner" },
        { id: "b_srv_vis", isBot: true, ownerUserId: "u_vis_owner" },
        { id: "b_friend_fwd", isBot: true, ownerUserId: "u_hidden_owner" },
        { id: "b_friend_rev", isBot: true, ownerUserId: "u_hidden_owner" },
      ]);
      sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES (?, ?, '', ?, ?, ?)")
        .run("srv_1", "Srv", "u_owner", t0, "1001");
      sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES (?, ?, ?, 'member', ?, ?)")
        .run("sm_owner", "srv_1", "u_owner", 1, t0);
      sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES (?, ?, ?, 'member', ?, ?)")
        .run("sm_hid", "srv_1", "u_hidden_owner", 1, t0);
      sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES (?, ?, ?, 'member', ?, ?)")
        .run("sm_vis", "srv_1", "u_vis_owner", 0, t0);
      await db.insert(communityFriendship).values([
        { id: "fr_fwd", requesterId: "u_owner", addresseeId: "b_friend_fwd", status: "accepted" },
        { id: "fr_rev", requesterId: "b_friend_rev", addresseeId: "u_owner", status: "accepted" },
      ]);
      await seedChannels(db, [
        { id: "chan-srv", serverId: "srv_1", type: "text" },
        { id: "chan-gdm", serverId: null, type: "group_dm" },
        { id: "chan-dm", serverId: null, type: "dm" },
        { id: "chan-wt", serverId: null, type: "work_thread" },
      ]);
      await seedMessages(db, [
        { id: "m-human", channelId: "chan-srv", authorId: "u_hidden_owner", seq: 1 },
        { id: "m-own-bot", channelId: "chan-srv", authorId: "b_own", seq: 2 },
        { id: "m-srv-hidden", channelId: "chan-srv", authorId: "b_srv_hidden", seq: 3 },
        { id: "m-srv-vis", channelId: "chan-srv", authorId: "b_srv_vis", seq: 4 },
        { id: "m-gdm-hidden", channelId: "chan-gdm", authorId: "b_srv_vis", seq: 1 },
        { id: "m-gdm-fr-fwd", channelId: "chan-gdm", authorId: "b_friend_fwd", seq: 2 },
        { id: "m-gdm-fr-rev", channelId: "chan-gdm", authorId: "b_friend_rev", seq: 3 },
        { id: "m-dm-hidden", channelId: "chan-dm", authorId: "b_srv_hidden", seq: 1 },
        { id: "m-dm-friend", channelId: "chan-dm", authorId: "b_friend_fwd", seq: 2 },
        { id: "m-wt-foreign", channelId: "chan-wt", authorId: "b_friend_fwd", seq: 1 },
        { id: "m-wt-own", channelId: "chan-wt", authorId: "b_own", seq: 2 },
      ]);

      // Lean lookup without visibilityForUserId
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 1)).resolves.toEqual({
        id: "m-human",
        channelId: "chan-srv",
        authorId: "u_hidden_owner",
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 99)).resolves.toBeNull();

      // Visibility-aware lookup across Server (hide_my_bots=1 vs 0), Group DM, DM, work_thread, and own bot
      const visOpts = { visibilityForUserId: "u_owner" };
      captured.length = 0;
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 1, visOpts)).resolves.toMatchObject({
        id: "m-human", authorIsVisibleBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 2, visOpts)).resolves.toMatchObject({
        id: "m-own-bot", authorIsVisibleBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 3, visOpts)).resolves.toMatchObject({
        id: "m-srv-hidden", authorIsVisibleBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-srv" }, 4, visOpts)).resolves.toMatchObject({
        id: "m-srv-vis", authorIsVisibleBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-gdm" }, 1, visOpts)).resolves.toMatchObject({
        id: "m-gdm-hidden", authorIsVisibleBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-gdm" }, 2, visOpts)).resolves.toMatchObject({
        id: "m-gdm-fr-fwd", authorIsVisibleBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-gdm" }, 3, visOpts)).resolves.toMatchObject({
        id: "m-gdm-fr-rev", authorIsVisibleBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-dm" }, 1, visOpts)).resolves.toMatchObject({
        id: "m-dm-hidden", authorIsVisibleBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-dm" }, 2, visOpts)).resolves.toMatchObject({
        id: "m-dm-friend", authorIsVisibleBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-wt" }, 1, visOpts)).resolves.toMatchObject({
        id: "m-wt-foreign", authorIsVisibleBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-wt" }, 2, visOpts)).resolves.toMatchObject({
        id: "m-wt-own", authorIsVisibleBot: true,
      });

      // Live-captured EQP: 0 full-table SCANs and 0 TEMP B-TREE on visibility-aware message identity lookup
      const visQuery = captured.find((q) => q.sql.includes("msg_id_avb_owner_sm"));
      expect(visQuery).toBeDefined();
      const eqp = sqlite.prepare(`EXPLAIN QUERY PLAN ${visQuery!.sql}`).all(...visQuery!.params) as Array<{ detail: string }>;
      expect(eqp.some((r) => /\bSCAN\b/.test(r.detail))).toBe(false);
      expect(eqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("computes the latest message seq scoped to a channel (0 when empty)", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, [{ id: "author" }]);
      await seedChannels(db, [{ id: "chan-empty" }, { id: "chan-1" }, { id: "chan-2" }]);
      await seedMessages(db, [
        { id: "msg-1", channelId: "chan-1", authorId: "author", seq: 1 },
        { id: "msg-5", channelId: "chan-1", authorId: "author", seq: 5 },
        { id: "msg-other", channelId: "chan-2", authorId: "author", seq: 99 },
      ]);
      await expect(getLatestMessageSeq(db, { channelId: "chan-empty" })).resolves.toBe(0);
      await expect(getLatestMessageSeq(db, { channelId: "chan-1" })).resolves.toBe(5);
      await expect(getLatestMessageSeq(db, { channelId: "chan-2" })).resolves.toBe(99);
    } finally {
      sqlite.close();
    }
  });

  it("hydrates only the access peers in DMs that reference the requested friendship", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, ["left", "right", "other", "notified"].map((id) => ({ id })));
      await db.insert(communityFriendship).values([
        { id: "friendship", requesterId: "left", addresseeId: "right" },
        { id: "other-friendship", requesterId: "left", addresseeId: "other" },
      ]);
      await seedChannels(db, ["first-dm", "second-dm", "other-dm"].map((id) => ({ id, type: "dm" })));
      await seedChannelMembers(db, [
        { id: "m1", channelId: "first-dm", userId: "left", relation: "access" },
        { id: "m2", channelId: "first-dm", userId: "right", relation: "access" },
        { id: "m3", channelId: "first-dm", userId: "notified", relation: "notify" },
        { id: "m4", channelId: "second-dm", userId: "right", relation: "access" },
        { id: "m5", channelId: "second-dm", userId: "other", relation: "access" },
        { id: "m6", channelId: "other-dm", userId: "notified", relation: "access" },
      ]);
      await seedMessages(db, [
        { id: "card-1", channelId: "first-dm", authorId: "left", friendshipId: "friendship", seq: 1 },
        { id: "card-2", channelId: "second-dm", authorId: "right", friendshipId: "friendship", seq: 1 },
        { id: "other-card", channelId: "other-dm", authorId: "left", friendshipId: "other-friendship", seq: 1 },
      ]);

      const cards = await listMessagesReferencingFriendship(db, "friendship");
      expect(
        cards
          .map((card) => ({ ...card, peerUserIds: card.peerUserIds.toSorted() }))
          .toSorted((a, b) => a.messageId.localeCompare(b.messageId)),
      ).toEqual([
        { messageId: "card-1", channelId: "first-dm", peerUserIds: ["left", "right"] },
        { messageId: "card-2", channelId: "second-dm", peerUserIds: ["other", "right"] },
      ]);
      await expect(listMessagesReferencingFriendship(db, "absent")).resolves.toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("batches wake message scopes via getWakeMessageScopesByIds with parity to getWakeMessageScopeById", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, [{ id: "author" }]);
      await seedChannels(db, [{ id: "chan-1" }, { id: "chan-2" }]);
      await seedMessages(db, [
        { id: "msg-1", channelId: "chan-1", authorId: "author", seq: 1 },
        { id: "msg-2", channelId: "chan-2", authorId: "author", seq: 4 },
      ]);
      await expect(getWakeMessageScopesByIds(db, [])).resolves.toEqual(new Map());
      const batch = await getWakeMessageScopesByIds(db, ["msg-1", "msg-2", "msg-1", "msg-missing"]);
      expect(batch.size).toBe(2);
      expect(batch.get("msg-1")).toEqual(await getWakeMessageScopeById(db, "msg-1"));
      expect(batch.get("msg-2")).toEqual(await getWakeMessageScopeById(db, "msg-2"));
      expect(batch.has("msg-missing")).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});

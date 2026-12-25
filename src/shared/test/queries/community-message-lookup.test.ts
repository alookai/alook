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
  it("resolves message identity by channel and seq", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, [{ id: "author" }, { id: "bot-author", isBot: true }]);
      await seedChannels(db, [{ id: "chan-1" }, { id: "chan-2" }]);
      await seedMessages(db, [
        { id: "msg-1", channelId: "chan-1", authorId: "author", seq: 1 },
        { id: "msg-2", channelId: "chan-1", authorId: "author", seq: 2 },
        { id: "msg-3", channelId: "chan-1", authorId: "bot-author", seq: 3 },
        { id: "msg-other", channelId: "chan-2", authorId: "author", seq: 2 },
      ]);
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-1" }, 2)).resolves.toEqual({
        id: "msg-2",
        channelId: "chan-1",
        authorId: "author",
        authorIsBot: false,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-1" }, 3)).resolves.toEqual({
        id: "msg-3",
        channelId: "chan-1",
        authorId: "bot-author",
        authorIsBot: true,
      });
      await expect(getMessageIdentityByChannelAndSeq(db, { channelId: "chan-1" }, 99)).resolves.toBeNull();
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

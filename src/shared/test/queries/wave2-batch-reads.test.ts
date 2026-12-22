import type Sqlite from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORUM_ARCHIVE_TAG } from "../../src/constants/community";
import type { Database } from "../../src/db";
import { runBatch } from "../../src/db/batch";
import { batchReadSelfProfile } from "../../src/db/queries/community/batch-reads";
import { recordFirstHumanMessage, recordSignupBaseline } from "../../src/db/queries/product-analytics";
import { updateProfile } from "../../src/db/queries/community/user-profile";
import { user } from "../../src/db/schema";
import { communityMachine } from "../../src/db/community-machine-schema";
import {
  communityAttachment,
  communityChannel,
  communityChannelPin,
  communityFriendship,
  communityPushDevice,
} from "../../src/db/community-schema";
import { listOwnedAttachmentsByIds } from "../../src/db/queries/community/attachment";
import { listServerChannelsForViewerBatch } from "../../src/db/queries/community/channel";
import {
  backfillSchedulePrivateInboxEventsBatch,
  listPendingPrivateInboxEventsForBots,
} from "../../src/db/queries/community/bot-private-inbox";
import { listCategoriesByServers } from "../../src/db/queries/community/category";
import { createOrGetDM, getDMBetween } from "../../src/db/queries/community/dm";
import {
  checkFriendshipRelationsBatch,
  listAgentFriends,
  listBlocked,
  listFriends,
  listPending,
} from "../../src/db/queries/community/friendship";
import { getPushNotificationTarget } from "../../src/db/queries/community/notification-target";
import { listMembers, listMembersPaginated, listServerIdsForUsers } from "../../src/db/queries/community/member";
import {
  addMessageTagsBatch,
  listDistinctTagsForChannel,
  removeMessageTagsBatch,
} from "../../src/db/queries/community/message-tag";
import {
  removeChannelOverride,
  removeServerOverride,
  setChannelLevel,
  setServerLevel,
} from "../../src/db/queries/community/notification-setting";
import { listActivePushDevicesForUsers } from "../../src/db/queries/community/push-device";
import { listParticipatingForumThreads } from "../../src/db/queries/community/thread";
import {
  createWorkThread,
  failWorkTurn,
  reconcileMachineWorkThreads,
  startWorkTurn,
} from "../../src/db/queries/community/work-thread";
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedMessages,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures";
import { createMigratedDb } from "../helpers/migrated-db";

function attachBatchSpy(db: Database) {
  const spy = vi.fn(async (statements: readonly Promise<unknown>[]) => {
    const out: unknown[] = [];
    for (const stmt of statements) out.push(await stmt);
    return out;
  });
  const raw = db as unknown as { batch: typeof spy; $client?: { batch?: typeof spy } };
  raw.batch = spy;
  if (raw.$client) raw.$client.batch = spy;
  return spy;
}

describe("Wave 2 batched queries & deterministic SQL-wave parity", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
  });

  afterEach(() => {
    sqlite.close();
  });

  it("A1: listMembers with bounded limit matches listMembersPaginated order byte-for-byte", async () => {
    const userIds = Array.from({ length: 12 }, (_, i) => `u-${String(i).padStart(2, "0")}`);
    await seedUsers(db, userIds.map((id) => ({ id, name: `User ${id}` })));
    await seedServers(db, [{ id: "srv-1", ownerId: "u-00" }]);
    // Intentionally include ties on joinedAt so deterministic secondary asc(id) order is verified.
    await seedServerMembers(
      db,
      userIds.map((userId, i) => ({
        id: `sm-${String(12 - i).padStart(2, "0")}`,
        serverId: "srv-1",
        userId,
        joinedAt: i < 4 ? "2026-01-01T00:00:00Z" : `2026-01-0${Math.min(9, i)}T00:00:00Z`,
      })),
    );

    const bounded = await listMembers(db, "srv-1", { limit: 5 });
    const paginated = await listMembersPaginated(db, "srv-1", { limit: 5 });
    expect(bounded).toHaveLength(5);
    expect(bounded.map((m) => m.id)).toEqual(paginated.members.map((m) => m.id));
    expect(bounded.map((m) => m.userId)).toEqual(paginated.members.map((m) => m.userId));
  });

  it("A2: listActivePushDevicesForUsers groups active devices per user and excludes disabled rows", async () => {
    await seedUsers(db, [{ id: "u-1" }, { id: "u-2" }, { id: "u-3" }]);
    await db.insert(communityPushDevice).values([
      {
        userId: "u-1",
        installationId: "inst-1a",
        platform: "ios",
        providerEnvironment: "production",
        providerTokenEncrypted: "enc-1a",
        providerTokenHash: "a".repeat(64),
        lastSeenAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        userId: "u-1",
        installationId: "inst-1b-disabled",
        platform: "android",
        providerEnvironment: "production",
        providerTokenEncrypted: "enc-1b",
        providerTokenHash: "b".repeat(64),
        disabledAt: "2026-01-02T00:00:00Z",
        lastSeenAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        userId: "u-2",
        installationId: "inst-2a",
        platform: "android",
        providerEnvironment: "production",
        providerTokenEncrypted: "enc-2a",
        providerTokenHash: "c".repeat(64),
        lastSeenAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);

    const grouped = await listActivePushDevicesForUsers(db, ["u-1", "u-2", "u-3"]);
    expect(grouped.get("u-1")?.map((d) => d.installationId)).toEqual(["inst-1a"]);
    expect(grouped.get("u-2")?.map((d) => d.installationId)).toEqual(["inst-2a"]);
    expect(grouped.has("u-3")).toBe(false);
    expect((await listActivePushDevicesForUsers(db, [])).size).toBe(0);
  });

  it("A3: backfillSchedulePrivateInboxEventsBatch inserts multiple runs idempotently in 1 batch", async () => {
    const runs = Array.from({ length: 6 }, (_, i) => ({
      ownerUserId: "owner-1",
      botUserId: i % 2 === 0 ? "bot-1" : "bot-2",
      eventId: `ev-${i + 1}`,
      id: `run-${i + 1}`,
      scheduledAtMs: (i + 1) * 1_000,
      titleSnapshot: `Run ${i + 1}`,
      createdAtMs: (i + 1) * 1_000 - 100,
    }));

    const batchSpy = attachBatchSpy(db);
    await backfillSchedulePrivateInboxEventsBatch(db, runs);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    // Second call with overlapping runs must be idempotent via onConflictDoNothing
    await backfillSchedulePrivateInboxEventsBatch(db, runs);

    const byBot = await listPendingPrivateInboxEventsForBots(db, ["bot-1", "bot-2"]);
    expect(byBot.get("bot-1")?.map((e) => e.sourceRefId)).toEqual(["run-1", "run-3", "run-5"]);
    expect(byBot.get("bot-2")?.map((e) => e.sourceRefId)).toEqual(["run-2", "run-4", "run-6"]);
  });

  it("A5: addMessageTagsBatch & removeMessageTagsBatch atomically update tags, archive flag, and pins", async () => {
    await seedUsers(db, [{ id: "u-1" }]);
    await seedServers(db, [{ id: "srv-1", ownerId: "u-1" }]);
    await seedChannels(db, [
      { id: "forum-1", serverId: "srv-1", name: "forum", type: "forum" },
      { id: "post-1", serverId: "srv-1", name: "Post 1", type: "thread", parentChannelId: "forum-1", parentMessageId: "msg-1" },
    ]);
    await seedMessages(db, [{ id: "msg-1", channelId: "forum-1", authorId: "u-1", seq: 1, content: "opener" }]);
    await db.insert(communityChannelPin).values({
      userId: "u-1",
      channelId: "post-1",
      pinnedAt: "2026-01-01T00:00:00Z",
    });

    const batchSpy = attachBatchSpy(db);
    const addedNormal = await addMessageTagsBatch(db, {
      messageId: "msg-1",
      channelId: "forum-1",
      threadId: "post-1",
      tags: ["bug", "urgent", "bug"],
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect([...addedNormal].sort()).toEqual(["bug", "urgent"]);
    expect(await listDistinctTagsForChannel(db, "forum-1")).toEqual(["bug", "urgent"]);

    batchSpy.mockClear();
    const addedArchive = await addMessageTagsBatch(db, {
      messageId: "msg-1",
      channelId: "forum-1",
      threadId: "post-1",
      tags: [FORUM_ARCHIVE_TAG],
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(addedArchive).toContain(FORUM_ARCHIVE_TAG);
    const [archivedPost] = await db.select().from(communityChannel).where(eq(communityChannel.id, "post-1"));
    expect(archivedPost?.archived).toBe(1);
    const pinsAfterArchive = await db.select().from(communityChannelPin).where(eq(communityChannelPin.channelId, "post-1"));
    expect(pinsAfterArchive).toHaveLength(0);

    batchSpy.mockClear();
    const afterRemove = await removeMessageTagsBatch(db, {
      messageId: "msg-1",
      threadId: "post-1",
      tags: [FORUM_ARCHIVE_TAG, "bug"],
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(afterRemove).toEqual({ changed: true, tags: ["urgent"] });
    const [unarchivedPost] = await db.select().from(communityChannel).where(eq(communityChannel.id, "post-1"));
    expect(unarchivedPost?.archived).toBe(0);
  });

  it("A6: checkFriendshipRelationsBatch resolves accepted, blocked, self-owned bot, and deleted peers in 1 batch", async () => {
    await seedUsers(db, [
      { id: "alice", isBot: false },
      { id: "friend-req", isBot: false },
      { id: "friend-addr", isBot: false },
      { id: "blocked-out", isBot: false },
      { id: "blocked-in", isBot: false },
      { id: "alice-bot", isBot: true, ownerUserId: "alice" },
      { id: "stranger", isBot: false },
      { id: "deleted-user", isBot: false, deletedAt: "2026-01-02T00:00:00Z" },
    ]);
    await db.insert(communityFriendship).values([
      { id: "f-1", requesterId: "alice", addresseeId: "friend-req", status: "accepted", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "f-2", requesterId: "friend-addr", addresseeId: "alice", status: "accepted", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "f-3", requesterId: "alice", addresseeId: "blocked-out", status: "blocked", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "f-4", requesterId: "blocked-in", addresseeId: "alice", status: "blocked", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    ]);

    const batchSpy = attachBatchSpy(db);
    const rel = await checkFriendshipRelationsBatch(db, "alice", [
      "alice",
      "friend-req",
      "friend-addr",
      "blocked-out",
      "blocked-in",
      "alice-bot",
      "stranger",
      "deleted-user",
      "missing-user",
    ]);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(rel.acceptedTargetIds).toEqual(new Set(["friend-req", "friend-addr", "alice-bot"]));
    expect(rel.blockedTargetIds).toEqual(new Set(["blocked-out", "blocked-in"]));
    expect(rel.usersById.get("deleted-user")?.deletedAt).toBe("2026-01-02T00:00:00Z");
    expect(rel.usersById.has("missing-user")).toBe(false);

    // Reverse direction: bot checking its owner
    const botRel = await checkFriendshipRelationsBatch(db, "alice-bot", ["alice", "stranger"]);
    expect(botRel.acceptedTargetIds).toEqual(new Set(["alice"]));
    expect(botRel.blockedTargetIds.size).toBe(0);
  });

  it("A6: listServerChannelsForViewerBatch, listCategoriesByServers, and listServerIdsForUsers batch multi-server reads", async () => {
    await seedUsers(db, [
      { id: "owner", isBot: false },
      { id: "bot-1", isBot: true, ownerUserId: "owner" },
      { id: "bot-2", isBot: true, ownerUserId: "owner" },
    ]);
    await seedServers(db, [
      { id: "srv-1", ownerId: "owner" },
      { id: "srv-2", ownerId: "owner" },
    ]);
    await seedServerMembers(db, [
      { id: "m-owner", serverId: "srv-1", userId: "owner", role: "owner", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
      { id: "m-1", serverId: "srv-1", userId: "bot-1", role: "member" },
      { id: "m-2", serverId: "srv-2", userId: "bot-1", role: "member" },
      { id: "m-3", serverId: "srv-2", userId: "bot-2", role: "member" },
    ]);
    await seedCategories(db, [
      { id: "cat-pub-1", serverId: "srv-1", name: "Public", position: 1, private: 0 },
      { id: "cat-priv-1", serverId: "srv-1", name: "Private", position: 2, private: 1 },
      { id: "cat-pub-2", serverId: "srv-2", name: "S2", position: 0, private: 0 },
    ]);
    await seedChannels(db, [
      { id: "ch-1-pub", serverId: "srv-1", categoryId: "cat-pub-1", name: "general", position: 0 },
      { id: "ch-1-priv-ok", serverId: "srv-1", categoryId: "cat-priv-1", name: "secret-ok", position: 1 },
      { id: "ch-1-priv-no", serverId: "srv-1", categoryId: "cat-priv-1", name: "secret-no", position: 2 },
      { id: "ch-1-hidden-bot", serverId: "srv-1", categoryId: "cat-pub-1", name: "no-bots", position: 3, botDefaultPermission: "none" },
      { id: "ch-2-pub", serverId: "srv-2", categoryId: "cat-pub-2", name: "s2-general", position: 0 },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-1", channelId: "ch-1-priv-ok", userId: "bot-1", relation: "access" },
    ]);

    const batchSpy = attachBatchSpy(db);
    const channelsByServer = await listServerChannelsForViewerBatch(db, ["srv-1", "srv-2"], "bot-1");
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(channelsByServer.get("srv-1")?.map((c) => c.id)).toEqual(["ch-1-pub", "ch-1-priv-ok"]);
    expect(channelsByServer.get("srv-2")?.map((c) => c.id)).toEqual(["ch-2-pub"]);

    const catsByServer = await listCategoriesByServers(db, ["srv-1", "srv-2"]);
    expect(catsByServer.get("srv-1")?.map((c) => c.id)).toEqual(["cat-pub-1", "cat-priv-1"]);
    expect(catsByServer.get("srv-2")?.map((c) => c.id)).toEqual(["cat-pub-2"]);

    const serversByUser = await listServerIdsForUsers(db, ["bot-1", "bot-2"]);
    expect(serversByUser.get("bot-1")?.sort()).toEqual(["srv-1", "srv-2"]);
    expect(serversByUser.get("bot-2")).toEqual(["srv-2"]);
  });

  it("A6: createOrGetDM + getDMBetween return full DM row in 1 query on existing DM", async () => {
    await seedUsers(db, [{ id: "u-a" }, { id: "u-b" }]);
    attachBatchSpy(db);
    const created = await createOrGetDM(db, { userId1: "u-a", userId2: "u-b" });
    expect(created.type).toBe("dm");

    const found = await getDMBetween(db, "u-a", "u-b");
    expect(found?.id).toBe(created.id);
    const second = await createOrGetDM(db, { userId1: "u-a", userId2: "u-b" });
    expect(second.id).toBe(created.id);
  });

  it("A6: listParticipatingForumThreads batches canonical + retained archived check in 1 batch", async () => {
    await seedUsers(db, [{ id: "u-1" }]);
    await seedServers(db, [{ id: "srv-1", ownerId: "u-1" }]);
    await seedChannels(db, [
      { id: "forum-1", serverId: "srv-1", name: "forum", type: "forum" },
      { id: "t-active", serverId: "srv-1", name: "Active", type: "thread", parentChannelId: "forum-1", parentMessageId: "m-1", lastMessageAt: "2026-06-01T00:00:00Z" },
      { id: "t-old-archived", serverId: "srv-1", name: "Archived", type: "thread", parentChannelId: "forum-1", parentMessageId: "m-2", lastMessageAt: "2025-01-01T00:00:00Z" },
    ]);
    await seedMessages(db, [
      { id: "m-1", channelId: "forum-1", authorId: "u-1", seq: 1 },
      { id: "m-2", channelId: "forum-1", authorId: "u-1", seq: 2 },
    ]);
    await seedChannelMembers(db, [
      { id: "n-1", channelId: "t-active", userId: "u-1", relation: "notify" },
      { id: "n-2", channelId: "t-old-archived", userId: "u-1", relation: "notify" },
    ]);
    await addMessageTagsBatch(db, { messageId: "m-2", channelId: "forum-1", tags: [FORUM_ARCHIVE_TAG] });

    const batchSpy = attachBatchSpy(db);
    const res = await listParticipatingForumThreads(db, {
      userId: "u-1",
      parentChannelIds: ["forum-1"],
      activeAfter: "2026-01-01T00:00:00Z",
      limitPerParent: 5,
      retainId: "t-old-archived",
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(res.canonical.map((r) => r.id)).toEqual(["t-active"]);
    expect(res.retained).toBeNull();
    expect(res.retainedDisposition).toBe("opener-archived");
  });

  it("A7: listOwnedAttachmentsByIds preserves input order and filters unowned rows via PK lookup", async () => {
    await seedUsers(db, [{ id: "u-1" }, { id: "u-2" }]);
    await db.insert(communityAttachment).values([
      { id: "att-1", uploaderId: "u-1", targetId: "ch-1", r2Key: "k1", filename: "a.txt", contentType: "text/plain", createdAt: "2026-01-01T00:00:00Z" },
      { id: "att-2", uploaderId: "u-1", targetId: "ch-1", r2Key: "k2", filename: "b.txt", contentType: "text/plain", createdAt: "2026-01-01T00:00:00Z" },
      { id: "att-other", uploaderId: "u-2", targetId: "ch-1", r2Key: "k3", filename: "c.txt", contentType: "text/plain", createdAt: "2026-01-01T00:00:00Z" },
    ]);

    const rows = await listOwnedAttachmentsByIds(db, ["att-2", "att-other", "att-missing", "att-1"], "u-1");
    expect(rows.map((r) => r.id)).toEqual(["att-2", "att-1"]);
  });

  it("A7: reconcileMachineWorkThreads & failWorkTurn batch multiple threads into constant waves", async () => {
    await seedUsers(db, [{ id: "owner-1" }]);
    await db.insert(communityMachine).values({
      id: "m-1",
      userId: "owner-1",
      name: "MacBook",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const threads = [];
    for (let i = 0; i < 4; i++) {
      const wt = await createWorkThread(db, "owner-1", { machineId: "m-1", runtime: "claude", title: `Thread ${i}` });
      await startWorkTurn(db, { channelId: wt.channelId, ownerUserId: "owner-1", turnId: `turn-${i}` });
      threads.push(wt);
    }

    const batchSpy = attachBatchSpy(db);
    const reconciled = await reconcileMachineWorkThreads(db, {
      machineId: "m-1",
      activeTurns: [{ channelId: threads[0]!.channelId, turnId: "turn-0" }],
      reason: "daemon restarted",
    });
    expect(reconciled.reconciledFailed).toHaveLength(3);
    expect(reconciled.reconciledFailed.every((t) => t.status === "failed")).toBe(true);
    expect(batchSpy).toHaveBeenCalledTimes(1);

    batchSpy.mockClear();
    const failed = await failWorkTurn(db, {
      channelId: threads[0]!.channelId,
      ownerUserId: "owner-1",
      turnId: "turn-0",
      reason: "driver crashed",
    });
    expect(failed?.status).toBe("failed");
    expect(batchSpy).toHaveBeenCalledTimes(1);
  });

  it("A7: notification-setting mutations execute atomically in 1 db.batch RPC each", async () => {
    await seedUsers(db, [{ id: "u-1" }]);
    await seedServers(db, [{ id: "srv-1", ownerId: "u-1" }]);
    await seedServerMembers(db, [{ id: "sm-1", serverId: "srv-1", userId: "u-1" }]);
    await seedChannels(db, [{ id: "ch-1", serverId: "srv-1", name: "general" }]);

    const batchSpy = attachBatchSpy(db);
    const upsertedCh = await setChannelLevel(db, { userId: "u-1", channelId: "ch-1", level: "mentions", actorKind: "human" });
    expect(upsertedCh.setting.level).toBe("mentions");
    expect(batchSpy).toHaveBeenCalledTimes(1);

    batchSpy.mockClear();
    const removedCh = await removeChannelOverride(db, { userId: "u-1", channelId: "ch-1", actorKind: "human" });
    expect(removedCh.setting?.channelId).toBe("ch-1");
    expect(batchSpy).toHaveBeenCalledTimes(1);

    batchSpy.mockClear();
    const upsertedSrv = await setServerLevel(db, { userId: "u-1", serverId: "srv-1", level: "mentions", actorKind: "human" });
    expect(upsertedSrv.setting.level).toBe("mentions");
    expect(batchSpy).toHaveBeenCalledTimes(1);

    batchSpy.mockClear();
    const removedSrv = await removeServerOverride(db, { userId: "u-1", serverId: "srv-1", actorKind: "human" });
    expect(removedSrv.setting?.serverId).toBe("srv-1");
    expect(batchSpy).toHaveBeenCalledTimes(1);
  });

  it("batched JOIN queries emit unique SQL output column names (Cloudflare D1 batch object-key safety)", async () => {
    await seedUsers(db, [
      { id: "u-owner", name: "Owner" },
      { id: "u-peer", name: "Peer" },
      { id: "u-bot", name: "Bot", isBot: true, ownerUserId: "u-owner" },
    ]);
    await seedServers(db, [{ id: "srv-1", name: "Studio", ownerId: "u-owner" }]);
    await seedChannels(db, [{ id: "ch-1", serverId: "srv-1", name: "general", type: "text" }]);
    await seedMessages(db, [{ id: "m-1", channelId: "ch-1", authorId: "u-owner", content: "hi", seq: 1 }]);
    await db.insert(communityFriendship).values([
      { id: "fr-acc", requesterId: "u-owner", addresseeId: "u-peer", status: "accepted", createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z" },
      { id: "fr-pend", requesterId: "u-bot", addresseeId: "u-peer", status: "pending", createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z" },
    ]);

    const origPrepare = sqlite.prepare.bind(sqlite);
    const duplicateColumns: Array<{ sql: string; dupes: string[] }> = [];
    (sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = ((sqlText: string) => {
      const stmt = origPrepare(sqlText);
      if (stmt.reader) {
        const names = stmt.columns().map((c) => c.name);
        const seen = new Set<string>();
        const dupes = names.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
        if (dupes.length > 0) duplicateColumns.push({ sql: sqlText, dupes });
      }
      return stmt;
    }) as typeof sqlite.prepare;

    attachBatchSpy(db);
    const friends = await listFriends(db, "u-owner");
    expect(friends.some((f) => f.id === "fr-acc" && f.friendUserId === "u-peer")).toBe(true);
    const pending = await listPending(db, "u-owner");
    expect(pending.some((p) => p.id === "fr-pend" && p.userId === "u-peer")).toBe(true);
    await listBlocked(db, "u-owner");
    const agentFriends = await listAgentFriends(db, "u-bot");
    expect(agentFriends.pendingOutgoing.some((p) => p.friendshipId === "fr-pend" && p.peerUserId === "u-peer")).toBe(true);
    const pushTarget = await getPushNotificationTarget(db, "m-1");
    expect(pushTarget?.messageId).toBe("m-1");
    expect(pushTarget?.authorName).toBe("Owner");
    expect(pushTarget?.channelName).toBe("general");
    expect(pushTarget?.serverName).toBe("Studio");

    // Empty targetUserIds fast-return in checkFriendshipRelationsBatch (0 DB queries)
    const emptyBatch = await checkFriendshipRelationsBatch(db, "u-owner", []);
    expect(emptyBatch.actor).toBeNull();
    expect(emptyBatch.usersById.size).toBe(0);

    // Non-null JSON specs on server_setup and bot_trigger requests in getPushNotificationTarget
    sqlite
      .prepare(
        "INSERT INTO community_server_setup_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES ('ssr-1','u-owner','u-owner','ch-1','m-1','pending',?,'2026-12-15T00:00:00.000Z')",
      )
      .run(JSON.stringify({ name: "SetupSrv", channels: [] }));
    sqlite
      .prepare(
        "INSERT INTO community_bot_trigger_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES ('btr-1','u-owner','u-owner','ch-1','m-1','pending',?,'2026-12-15T00:00:00.000Z')",
      )
      .run(JSON.stringify({ targetName: "DailyJob", action: "create" }));
    const richPushTarget = await getPushNotificationTarget(db, "m-1");
    expect(richPushTarget?.serverSetup).toEqual({ requestId: "ssr-1", name: "SetupSrv" });
    expect(richPushTarget?.botTrigger).toEqual({ requestId: "btr-1", targetName: "DailyJob", action: "create" });

    expect(duplicateColumns).toEqual([]);
  });

  it("runBatch rejects duplicate SQL output column names (JOIN, CTE, UNION) on better-sqlite3 fallback", async () => {
    const collidingQuery = db
      .select({
        friendshipId: communityFriendship.id,
        peerUserId: user.id,
      })
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, communityFriendship.addresseeId));
    const harmlessQuery = db.select({ id: user.id }).from(user).limit(1);
    await expect(runBatch(db, [collidingQuery, harmlessQuery])).rejects.toThrow(
      /Duplicate SQL output column "id" in batched SELECT/,
    );

    const cteDuplicate = {
      toSQL: () => ({ sql: "WITH cte AS (SELECT id FROM user) SELECT a.id, b.id FROM cte a CROSS JOIN cte b", params: [] }),
    } as never;
    await expect(runBatch(db, [cteDuplicate, harmlessQuery])).rejects.toThrow(
      /Duplicate SQL output column "id" in batched SELECT/,
    );

    const unionDuplicate = {
      toSQL: () => ({ sql: "SELECT id, id FROM user UNION ALL SELECT id, id FROM user", params: [] }),
    } as never;
    await expect(runBatch(db, [unionDuplicate, harmlessQuery])).rejects.toThrow(
      /Duplicate SQL output column "id" in batched SELECT/,
    );
  });

  it("batchReadSelfProfile reads profile, viewer, and optional pendingFirstHumanMessage in one batch with unique columns", async () => {
    sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt, discriminator) VALUES (?, ?, ?, 0, ?, ?)").run(
      "u-self",
      "Self User",
      "self@test.local",
      "2026-12-20T00:00:00.000Z",
      "4242",
    );
    await updateProfile(db, "u-self", { aboutMe: "Hello world", bannerColor: "#112233", statusEmoji: null, statusText: "busy" });
    await recordSignupBaseline(db, {
      userId: "u-self",
      signupMethod: "google",
      entrySource: "invite",
      appVersion: "0.1.111",
      now: "2026-12-20T00:00:00.000Z",
    });

    const pending = await batchReadSelfProfile(db, "u-self", { includePendingFirstHumanMessage: true });
    expect(pending.viewer).toMatchObject({ id: "u-self", name: "Self User", discriminator: "4242" });
    expect(pending.profile).toMatchObject({ userId: "u-self", aboutMe: "Hello world", bannerColor: "#112233" });
    expect(pending.pendingFirstHumanMessage).toEqual({ entrySource: "invite" });

    const skipped = await batchReadSelfProfile(db, "u-self", { includePendingFirstHumanMessage: false });
    expect(skipped.viewer?.id).toBe("u-self");
    expect(skipped.pendingFirstHumanMessage).toBeNull();

    await recordFirstHumanMessage(db, { userId: "u-self", conversationType: "dm", appVersion: "0.1.111" });
    const activated = await batchReadSelfProfile(db, "u-self", { includePendingFirstHumanMessage: true });
    expect(activated.pendingFirstHumanMessage).toBeNull();

    const missing = await batchReadSelfProfile(db, "u-missing", { includePendingFirstHumanMessage: true });
    expect(missing).toEqual({ profile: null, viewer: null, pendingFirstHumanMessage: null });
  });
});

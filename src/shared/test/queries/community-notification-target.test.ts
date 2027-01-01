import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { communityAttachment, communityMessageAttachment } from "../../src/db/community-schema";
import {
  getPushNotificationTarget,
  getPushNotificationTargetsByIds,
  isOwnedBotDmChannel,
} from "../../src/db/queries/community/notification-target";
import {
  DECISION_CARD_EMBED_KIND,
  DecisionCardEmbedSchema,
  DecisionCardInputSchema,
  buildDecisionCardEmbed,
} from "../../src/community/decision-card";
import { buildCommunityNotificationCopy } from "../../src/lib/community-notification-copy";
import { createMigratedDb } from "../helpers/migrated-db";
import { seedChannels, seedMessages, seedServers, seedUsers } from "../helpers/community-fixtures";

describe("community notification target query", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    await seedUsers(db, [
      { id: "author-1", name: "Alice" },
      { id: "author-blank", name: "   " },
    ]);
    await seedServers(db, [
      { id: "server-1", name: "Studio", ownerId: "author-1" },
      { id: "server-blank", name: "   ", ownerId: "author-1" },
    ]);
    await seedChannels(db, [
      { id: "dm-1", type: "dm" },
      { id: "channel-1", serverId: "server-1", name: "general" },
      { id: "forum-1", serverId: "server-1", name: "announcements", type: "forum" },
      { id: "post-1", serverId: "server-1", name: "Release notes", type: "thread", parentChannelId: "forum-1" },
      { id: "thread-1", serverId: "server-1", name: "Focused work", type: "thread", parentChannelId: "channel-1" },
      { id: "channel-blank", serverId: "server-blank", name: "   " },
      { id: "thread-blank", serverId: "server-blank", type: "thread", parentChannelId: "channel-blank" },
      { id: "thread-orphan", serverId: "server-missing", name: "Still pushable", type: "thread", parentChannelId: "parent-missing" },
    ]);
    await seedMessages(db, [
      { id: "message-dm", authorId: "author-1", content: "**hello**", channelId: "dm-1", seq: 11 },
      { id: "message-channel", authorId: "author-1", content: "**hello**", channelId: "channel-1", seq: 12 },
      { id: "message-thread", authorId: "author-1", content: "**hello**", channelId: "thread-1", seq: 13 },
      { id: "message-post", authorId: "author-1", content: "**hello**", channelId: "post-1", seq: 14 },
      { id: "message-fallback", authorId: "author-blank", content: "**hello**", channelId: "thread-blank", seq: 15 },
      { id: "message-orphan", authorId: "author-1", content: "**hello**", channelId: "thread-orphan", seq: 16 },
    ]);
    await db.insert(communityAttachment).values([
      {
        id: "attachment-2",
        uploaderId: "author-1",
        r2Key: "k2",
        filename: "",
        contentType: "application/pdf",
        createdAt: "2026-09-12T00:00:01.000Z",
      },
      {
        id: "attachment-1",
        uploaderId: "author-1",
        r2Key: "k1",
        filename: "",
        contentType: "image/png",
        createdAt: "2026-09-12T00:00:00.000Z",
      },
    ]);
    await db.insert(communityMessageAttachment).values([
      { messageId: "message-channel", attachmentId: "attachment-2", position: 1 },
      { messageId: "message-channel", attachmentId: "attachment-1", position: 0 },
    ]);
  });

  afterEach(() => sqlite.close());

  it("loads a DM target without server presentation fields", async () => {
    await expect(getPushNotificationTarget(db, "message-dm")).resolves.toEqual({
      messageId: "message-dm",
      channelId: "dm-1",
      createdAt: expect.any(String),
      seq: 11,
      authorId: "author-1",
      authorName: "Alice",
      canDirectReply: true,
      directReplySignTarget: {
        conversationKind: "dm",
        dmRecipientHandle: "alice#0001",
      },
      content: "**hello**",
      conversationKind: "dm",
      serverName: null,
      channelName: null,
      parentChannelName: null,
      attachments: [],
    });
  });

  it("loads a top-level server channel and ordered attachment types", async () => {
    await expect(getPushNotificationTarget(db, "message-channel")).resolves.toEqual({
      messageId: "message-channel",
      channelId: "channel-1",
      createdAt: expect.any(String),
      serverId: "server-1",
      seq: 12,
      authorId: "author-1",
      authorName: "Alice",
      canDirectReply: true,
      directReplySignTarget: {
        conversationKind: "channel",
        conversationRef: "/Studio#0001/general",
      },
      content: "**hello**",
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
      parentChannelName: null,
      attachments: [{ id: "attachment-1", name: "", contentType: "image/png", sizeBytes: null }, { id: "attachment-2", name: "", contentType: "application/pdf", sizeBytes: null }],
    });
  });

  it.each([
    ["message-thread", "thread-1", 13, "Focused work", "general"],
    ["message-post", "post-1", 14, "Release notes", "announcements"],
  ])(
    "loads parent and child names for %s",
    async (messageId, channelId, seq, channelName, parentChannelName) => {
      await expect(getPushNotificationTarget(db, messageId)).resolves.toEqual({
        messageId,
        channelId,
        createdAt: expect.any(String),
        serverId: "server-1",
        seq,
        authorId: "author-1",
        authorName: "Alice",
        canDirectReply: true,
        content: "**hello**",
        conversationKind: "thread",
        serverName: "Studio",
        channelName,
        parentChannelName,
        attachments: [],
      });
    },
  );

  it("preserves blank and missing names for deterministic payload fallbacks", async () => {
    await expect(getPushNotificationTarget(db, "message-fallback")).resolves.toEqual({
      messageId: "message-fallback",
      channelId: "thread-blank",
      createdAt: expect.any(String),
      serverId: "server-blank",
      seq: 15,
      authorId: "author-blank",
      authorName: "   ",
      canDirectReply: true,
      content: "**hello**",
      conversationKind: "thread",
      serverName: "   ",
      channelName: null,
      parentChannelName: "   ",
      attachments: [],
    });
  });

  it("does not filter an eligible message when parent and server rows are missing", async () => {
    await expect(getPushNotificationTarget(db, "message-orphan")).resolves.toEqual({
      messageId: "message-orphan",
      channelId: "thread-orphan",
      createdAt: expect.any(String),
      serverId: "server-missing",
      seq: 16,
      authorId: "author-1",
      authorName: "Alice",
      canDirectReply: true,
      content: "**hello**",
      conversationKind: "thread",
      serverName: null,
      channelName: "Still pushable",
      parentChannelName: null,
      attachments: [],
    });
  });

  it("parses JSON string embeds so decision card notifications render the short summary (including legacy cards without summary)", async () => {
    const newCard = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "定一下时间",
        questions: [{ question: "哪天开会？", options: [{ label: "周四", recommended: true }, { label: "周五" }] }],
      }),
      [{ userId: "u_gus", handle: "gus#1813" }],
    );
    sqlite.prepare(
      "INSERT INTO community_message (id, author_id, content, channel_id, type, embeds, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')",
    ).run("message-question", "author-1", "定一下时间", "channel-1", "question", JSON.stringify([newCard]));

    const target = await getPushNotificationTarget(db, "message-question");
    expect(target?.embeds).toEqual([newCard]);
    expect(buildCommunityNotificationCopy(target!)).toEqual({
      title: "Studio · #general",
      body: "Alice: 定一下时间",
    });

    const legacyCard = DecisionCardEmbedSchema.parse({
      kind: DECISION_CARD_EMBED_KIND,
      version: 1,
      assignees: [{ userId: "u_gus", handle: "gus#1813" }],
      questions: [
        {
          id: "q1",
          question: "哪天开会？",
          multiSelect: false,
          allowOther: true,
          options: [{ id: "o1", label: "周四", recommended: true }, { id: "o2", label: "周五" }],
        },
      ],
    });
    sqlite.prepare(
      "INSERT INTO community_message (id, author_id, content, channel_id, type, embeds, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')",
    ).run("message-question-legacy", "author-1", "@gus#1813 legacy verbose\n周四 / 周五", "channel-1", "question", JSON.stringify([legacyCard]));

    const legacyTarget = await getPushNotificationTarget(db, "message-question-legacy");
    expect(legacyTarget?.embeds).toEqual([legacyCard]);
    expect(buildCommunityNotificationCopy(legacyTarget!)).toEqual({
      title: "Studio · #general",
      body: "Alice: 哪天开会？",
    });
  });

  it("returns null for a deleted or missing message", async () => {
    await expect(getPushNotificationTarget(db, "missing")).resolves.toBeNull();
  });

  it("batches multiple distinct message targets in one round-trip with exact single-query parity", async () => {
    expect((await getPushNotificationTargetsByIds(db, [])).size).toBe(0);
    const single = await getPushNotificationTargetsByIds(db, ["message-dm"]);
    expect(single.get("message-dm")).toEqual(await getPushNotificationTarget(db, "message-dm"));

    const batch = await getPushNotificationTargetsByIds(db, [
      "message-dm",
      "message-channel",
      "missing",
      "message-dm",
    ]);
    expect([...batch.keys()]).toEqual(["message-dm", "message-channel", "missing"]);
    expect(batch.get("message-dm")).toEqual(await getPushNotificationTarget(db, "message-dm"));
    expect(batch.get("message-channel")).toEqual(await getPushNotificationTarget(db, "message-channel"));
    expect(batch.get("missing")).toBeNull();
  });

  it("loads sticker displayMode and maps DM side-threads to dm_thread with topic preserved", async () => {
    await seedChannels(db, [
      { id: "dm-thread-1", type: "thread", parentChannelId: "dm-1", name: "Fix OAuth" },
    ]);
    await seedMessages(db, [
      { id: "message-dm-thread", authorId: "author-1", content: "", channelId: "dm-thread-1", seq: 3 },
    ]);
    await db.insert(communityAttachment).values({
      id: "attachment-sticker",
      uploaderId: "author-1",
      r2Key: "memes/author-1/st.webp",
      filename: "raw_sticker_99.webp",
      contentType: "image/webp",
      displayMode: "sticker",
      createdAt: "2026-09-12T00:00:02.000Z",
    });
    await db.insert(communityMessageAttachment).values({
      messageId: "message-dm-thread",
      attachmentId: "attachment-sticker",
      position: 0,
    });

    const target = await getPushNotificationTarget(db, "message-dm-thread");
    expect(target).toMatchObject({
      messageId: "message-dm-thread",
      channelId: "dm-thread-1",
      conversationKind: "dm_thread",
      channelName: "Fix OAuth",
      attachments: [{
        id: "attachment-sticker",
        name: "raw_sticker_99.webp",
        contentType: "image/webp",
        sizeBytes: null,
        displayMode: "sticker",
      }],
    });
    expect(buildCommunityNotificationCopy(target!)).toEqual({
      title: "Alice · Fix OAuth",
      body: "Sticker",
    });

    await seedChannels(db, [
      { id: "group-dm-1", type: "group_dm", name: "Launch Crew" },
      { id: "group-dm-thread-1", type: "thread", parentChannelId: "group-dm-1", name: "QA" },
    ]);
    await seedMessages(db, [
      { id: "message-group-thread", authorId: "author-1", content: "Ship it", channelId: "group-dm-thread-1", seq: 2 },
    ]);
    const groupTarget = await getPushNotificationTarget(db, "message-group-thread");
    expect(groupTarget?.conversationKind).toBe("group_dm_thread");
    expect(buildCommunityNotificationCopy(groupTarget!)).toEqual({
      title: "Launch Crew · QA",
      body: "Alice: Ship it",
    });
  });

  it("projects canonical human-indistinguishable bot avatars, safe push media thumbs, and fail-closed canDirectReply", async () => {
    const thumbKey = `attachment-thumbnails/sha256/${"a".repeat(64)}`;
    const fileKey = `attachments/sha256/${"b".repeat(64)}`;
    sqlite.prepare(
      "INSERT INTO user (id, name, email, discriminator, isBot, image, avatarVersion) VALUES ('bot-hidden', 'Helper', 'helper@bot.test', '7777', 1, '/api/community/bots/bot-hidden/avatar?v=3', 3)",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_message (id, author_id, content, channel_id, seq, type, created_at) VALUES ('msg-bot-thumb', 'bot-hidden', 'Preview ready', 'channel-1', 20, 'chat', '2026-09-12T00:00:05Z'), ('msg-file-img', 'author-1', 'Small png', 'channel-1', 21, 'chat', '2026-09-12T00:00:06Z'), ('msg-sys', 'author-1', 'Thread created', 'channel-1', 22, 'thread_created', '2026-09-12T00:00:07Z'), ('msg-forum-root', 'author-1', 'Root', 'forum-1', 23, 'chat', '2026-09-12T00:00:08Z')",
    ).run();
    await db.insert(communityAttachment).values([
      {
        id: "att-thumb",
        uploaderId: "bot-hidden",
        r2Key: `attachments/sha256/${"c".repeat(64)}`,
        thumbnailR2Key: thumbKey,
        filename: "video.mp4",
        contentType: "video/mp4",
        size: 1_500_000,
        createdAt: "2026-09-12T00:00:05.000Z",
      },
      {
        id: "att-small-png",
        uploaderId: "author-1",
        r2Key: fileKey,
        filename: "card.png",
        contentType: "image/png",
        size: 64_000,
        createdAt: "2026-09-12T00:00:06.000Z",
      },
    ]);
    await db.insert(communityMessageAttachment).values([
      { messageId: "msg-bot-thumb", attachmentId: "att-thumb", position: 0 },
      { messageId: "msg-file-img", attachmentId: "att-small-png", position: 0 },
    ]);

    const botTarget = await getPushNotificationTarget(db, "msg-bot-thumb");
    // Hide My Bots: avatar URL is canonical /users/.../avatar (never /bots/...), and no isBot or #7777 leaks.
    expect(botTarget?.authorAvatarUrl).toBe("/api/community/users/bot-hidden/avatar?v=3");
    expect(botTarget).not.toHaveProperty("isBot");
    expect(botTarget?.firstMediaThumb).toEqual({
      attachmentId: "att-thumb",
      kind: "thumb",
      r2Key: thumbKey,
      contentType: "image/jpeg",
      sizeBytes: null,
    });
    expect(botTarget?.canDirectReply).toBe(true);

    const imgTarget = await getPushNotificationTarget(db, "msg-file-img");
    expect(imgTarget?.firstMediaThumb).toEqual({
      attachmentId: "att-small-png",
      kind: "file",
      r2Key: fileKey,
      contentType: "image/png",
      sizeBytes: 64_000,
    });

    const sysTarget = await getPushNotificationTarget(db, "msg-sys");
    expect(sysTarget?.canDirectReply).toBe(false);
    const forumTarget = await getPushNotificationTarget(db, "msg-forum-root");
    expect(forumTarget?.canDirectReply).toBe(false);
  });

  it("batch-hydrates serverSetup, botTrigger, and multi-attachment ordering across messages", async () => {
    await seedMessages(db, [
      { id: "msg-setup", authorId: "author-1", content: "setup", channelId: "dm-1", seq: 21 },
      { id: "msg-trigger", authorId: "author-1", content: "trigger", channelId: "dm-1", seq: 22 },
    ]);
    sqlite.prepare(
      "INSERT INTO community_server_setup_request (id, message_id, channel_id, requester_id, owner_id,"
      + " status, spec, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, '2026-09-12T00:00:00Z')",
    ).run("ssr-1", "msg-setup", "dm-1", "author-1", "author-1", JSON.stringify({ name: "Ops Hub" }));
    sqlite.prepare(
      "INSERT INTO community_bot_trigger_request (id, message_id, channel_id, requester_id, owner_id,"
      + " status, spec, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, '2026-09-12T00:00:00Z')",
    ).run(
      "btr-1",
      "msg-trigger",
      "dm-1",
      "author-1",
      "author-1",
      JSON.stringify({ targetName: "Nightly", action: "create" }),
    );
    const batch = await getPushNotificationTargetsByIds(db, [
      "message-channel",
      "msg-setup",
      "msg-trigger",
      "missing",
    ]);
    expect(batch.get("message-channel")?.attachments?.map((a) => a.id)).toEqual([
      "attachment-1",
      "attachment-2",
    ]);
    expect(batch.get("msg-setup")?.serverSetup).toEqual({ requestId: "ssr-1", name: "Ops Hub" });
    expect(batch.get("msg-trigger")?.botTrigger).toEqual({
      requestId: "btr-1",
      targetName: "Nightly",
      action: "create",
    });
    expect(batch.get("missing")).toBeNull();
  });

  it("batch-hydrates >100 message IDs cleanly under the D1 100-parameter bound ceiling", async () => {
    const ids = Array.from({ length: 120 }, (_, idx) => `msg-bulk-${idx}`);
    await seedMessages(
      db,
      ids.map((id, idx) => ({
        id,
        authorId: "author-1",
        content: `Bulk #${idx}`,
        channelId: "channel-1",
        seq: 100 + idx,
      })),
    );
    const result = await getPushNotificationTargetsByIds(db, [...ids, "msg-bulk-missing"]);
    expect(result.size).toBe(121);
    expect(result.get("msg-bulk-0")?.content).toBe("Bulk #0");
    expect(result.get("msg-bulk-119")?.content).toBe("Bulk #119");
    expect(result.get("msg-bulk-missing")).toBeNull();
  });

  it("populates directReplyProtectedOwnerId only for owned bots (without exposing isBot) and detects owned-bot DM channels/threads", async () => {
    sqlite.prepare(
      "INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId) VALUES "
      + "('owner-1', 'Owner', 'owner@test.local', '1001', 0, NULL), "
      + "('owner-2', 'Other', 'other@test.local', '1002', 0, NULL), "
      + "('bot-owned', 'Elwira', 'elwira@bot.test', '8700', 1, 'owner-1'), "
      + "('bot-other', 'OtherBot', 'other@bot.test', '8701', 1, 'owner-2')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, created_at) VALUES "
      + "('dm-owned-bot', NULL, NULL, 'dm', NULL, '2026-09-12T00:00:00Z'), "
      + "('dm-owned-bot-thread', NULL, 'Task', 'thread', 'dm-owned-bot', '2026-09-12T00:00:00Z'), "
      + "('dm-human', NULL, NULL, 'dm', NULL, '2026-09-12T00:00:00Z'), "
      + "('dm-other-bot', NULL, NULL, 'dm', NULL, '2026-09-12T00:00:00Z')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES "
      + "('cm-1', 'dm-owned-bot', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-2', 'dm-owned-bot', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-3', 'dm-human', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-4', 'dm-human', 'owner-2', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-5', 'dm-other-bot', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-6', 'dm-other-bot', 'bot-other', 'access', 'added', '2026-09-12T00:00:00Z')",
    ).run();
    await seedMessages(db, [
      { id: "msg-owned-bot", authorId: "bot-owned", content: "Ready", channelId: "dm-owned-bot", seq: 1 },
      { id: "msg-human-dm", authorId: "owner-2", content: "Hi", channelId: "dm-human", seq: 1 },
    ]);

    const ownedBotTarget = await getPushNotificationTarget(db, "msg-owned-bot");
    expect(ownedBotTarget?.directReplyProtectedOwnerId).toBe("owner-1");
    expect(ownedBotTarget).not.toHaveProperty("isBot");

    const humanTarget = await getPushNotificationTarget(db, "msg-human-dm");
    expect(humanTarget?.directReplyProtectedOwnerId).toBeUndefined();

    const batch = await getPushNotificationTargetsByIds(db, ["msg-owned-bot", "msg-human-dm"]);
    expect(batch.get("msg-owned-bot")?.directReplyProtectedOwnerId).toBe("owner-1");
    expect(batch.get("msg-human-dm")?.directReplyProtectedOwnerId).toBeUndefined();

    expect(await isOwnedBotDmChannel(db, "dm-owned-bot", "owner-1")).toBe(true);
    expect(await isOwnedBotDmChannel(db, "dm-owned-bot-thread", "owner-1")).toBe(true);
    expect(await isOwnedBotDmChannel(db, "dm-owned-bot", "owner-2")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "dm-human", "owner-1")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "dm-other-bot", "owner-1")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "channel-1", "owner-1")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "missing-ch", "owner-1")).toBe(false);

    // Non-member owner probing a DM between their bot and someone else returns false (falls through to 403).
    sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, created_at) VALUES "
      + "('dm-bot-thirdparty', NULL, NULL, 'dm', NULL, '2026-09-12T00:00:00Z')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES "
      + "('cm-7', 'dm-bot-thirdparty', 'owner-2', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-8', 'dm-bot-thirdparty', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z')",
    ).run();
    expect(await isOwnedBotDmChannel(db, "dm-bot-thirdparty", "owner-1")).toBe(false);

    // Pure owned-bot group_dm & group_dm_thread return true; mixed human+bot and human-only group_dm return false.
    sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, created_at) VALUES "
      + "('gdm-pure-bot', NULL, 'My Bots', 'group_dm', NULL, '2026-09-12T00:00:00Z'), "
      + "('gdm-pure-bot-thread', NULL, 'Subtask', 'thread', 'gdm-pure-bot', '2026-09-12T00:00:00Z'), "
      + "('gdm-mixed', NULL, 'Team + Bot', 'group_dm', NULL, '2026-09-12T00:00:00Z'), "
      + "('gdm-human', NULL, 'Friends', 'group_dm', NULL, '2026-09-12T00:00:00Z')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES "
      + "('cm-9', 'gdm-pure-bot', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-10', 'gdm-pure-bot', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-11', 'gdm-mixed', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-12', 'gdm-mixed', 'owner-2', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-13', 'gdm-mixed', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-14', 'gdm-human', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-15', 'gdm-human', 'owner-2', 'access', 'added', '2026-09-12T00:00:00Z')",
    ).run();
    expect(await isOwnedBotDmChannel(db, "gdm-pure-bot", "owner-1")).toBe(true);
    expect(await isOwnedBotDmChannel(db, "gdm-pure-bot-thread", "owner-1")).toBe(true);
    expect(await isOwnedBotDmChannel(db, "gdm-mixed", "owner-1")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "gdm-human", "owner-1")).toBe(false);

    // Zero Hide My Bots oracle: group_dm containing a foreign bot or orphan bot is treated identically to a human peer (false).
    sqlite.prepare(
      "INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId) VALUES "
      + "('bot-orphan', 'OrphanBot', 'orphan@bot.test', '8702', 1, NULL)",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, created_at) VALUES "
      + "('gdm-mixed-foreign-bot', NULL, 'Cross Bots', 'group_dm', NULL, '2026-09-12T00:00:00Z'), "
      + "('gdm-mixed-orphan-bot', NULL, 'Orphan Group', 'group_dm', NULL, '2026-09-12T00:00:00Z')",
    ).run();
    sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES "
      + "('cm-16', 'gdm-mixed-foreign-bot', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-17', 'gdm-mixed-foreign-bot', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-18', 'gdm-mixed-foreign-bot', 'bot-other', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-19', 'gdm-mixed-orphan-bot', 'owner-1', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-20', 'gdm-mixed-orphan-bot', 'bot-owned', 'access', 'added', '2026-09-12T00:00:00Z'), "
      + "('cm-21', 'gdm-mixed-orphan-bot', 'bot-orphan', 'access', 'added', '2026-09-12T00:00:00Z')",
    ).run();
    expect(await isOwnedBotDmChannel(db, "gdm-mixed-foreign-bot", "owner-1")).toBe(false);
    expect(await isOwnedBotDmChannel(db, "gdm-mixed-orphan-bot", "owner-1")).toBe(false);

    // Server channel & server thread directReplySignTarget canonical ref derivation.
    sqlite.prepare(
      "UPDATE community_server SET discriminator = '5620' WHERE id = 'server-1'",
    ).run();
    sqlite.prepare(
      "UPDATE community_channel SET parent_message_id = 'message-channel' WHERE id = 'thread-1'",
    ).run();
    const srvChanTarget = await getPushNotificationTarget(db, "message-channel");
    expect(srvChanTarget?.directReplySignTarget).toEqual({
      conversationKind: "channel",
      conversationRef: "/Studio#5620/general",
    });
    const srvThreadTarget = await getPushNotificationTarget(db, "message-thread");
    expect(srvThreadTarget?.directReplySignTarget).toEqual({
      conversationKind: "thread",
      conversationRef: "/Studio#5620/general/#12",
      threadRootSeq: 12,
    });
  });
});

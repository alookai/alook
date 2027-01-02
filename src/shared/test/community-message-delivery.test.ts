import { BUSINESS_SCHEMA_VERSION } from "../src/business-schema-version";
import { describe, expect, it } from "vitest";
import {
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  MESSAGE_DELIVERY_MAX_USERS,
  parseMessageDeliveryBatch,
  prepareMessageDeliveryChunks,
  serializeMessageDeliveryBatch,
} from "../src/community/message-delivery";

const messageEvent = {
  type: "community:message.create" as const,
  profiles: [{ id: "u1", name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 }],
  channelId: "thread-1",
  serverId: "server-1",
  parentChannelId: "forum-1",
  message: {
    id: "message-1", channelId: "thread-1", replyToId: null, clientNonce: null, attachments: [],
    seq: 4,
    authorId: "u1",
    authorName: "Alice",
    authorAvatarVersion: 0,
    content: "hello",
    type: "chat" as const,
    createdAt: "2026-08-18T00:00:00.000Z",
  },
};

const valid = {
  communityContract: BUSINESS_SCHEMA_VERSION,
  messageId: "message-1",
  messageEvent,
  contentUserIds: ["u1", "u2"],
  unreadPlainUserIds: [],
  unreadMentionUserIds: ["u2"],
  mentionUserIds: ["u2"],
  parentProjection: {
    type: "community:channel.child_update" as const,
    parentChannelId: "forum-1",
    channelId: "thread-1",
    changes: { messageCount: 4, lastMessageAt: "2026-08-18T00:00:00.000Z" },
  },
  parentProjectionUserIds: ["u1", "u2", "u3"],
};

describe("message delivery batch", () => {
  it("accepts the committed join set and rejects incomplete or unrelated roster changes", () => {
    const joined = { ...valid, joinedParticipantUserIds: ["u1", "u2"], rosterRefreshUserId: "u1" };
    expect(parseMessageDeliveryBatch(joined)).toEqual({ ok: true, batch: joined });
    for (const batch of [
      { ...joined, rosterRefreshUserId: undefined },
      { ...valid, rosterRefreshUserId: "u1" },
      { ...joined, joinedParticipantUserIds: ["u1", "u1"] },
      { ...joined, joinedParticipantUserIds: ["outside"] },
      { ...joined, messageEvent: { ...messageEvent, serverId: undefined, parentChannelId: undefined }, memberAdded: undefined, parentProjection: undefined, parentProjectionUserIds: undefined },
    ]) expect(parseMessageDeliveryBatch(batch)).toEqual({ ok: false, reason: "invalid-payload" });
  });
  it("accepts a strict message-specific batch with separate parent audience", () => {
    expect(parseMessageDeliveryBatch(valid)).toEqual({ ok: true, batch: valid });
  });

  it("accepts passive unread targets that are in content and disjoint from active unread lists", () => {
    const withPassive = {
      ...valid,
      contentUserIds: ["u1", "u2", "u3"],
      unreadPassiveUserIds: ["u3"],
    };
    expect(parseMessageDeliveryBatch(withPassive)).toEqual({ ok: true, batch: withPassive });
    for (const invalidBatch of [
      { ...withPassive, unreadPassiveUserIds: ["outside"] },
      { ...withPassive, unreadPassiveUserIds: ["u2"] },
      { ...withPassive, unreadPlainUserIds: ["u1"], unreadPassiveUserIds: ["u1"] },
      { ...withPassive, unreadPassiveUserIds: ["u3", "u3"] },
    ]) {
      expect(parseMessageDeliveryBatch(invalidBatch)).toEqual({ ok: false, reason: "invalid-payload" });
    }
  });

  it("accepts a thread mention-only nonparticipant", () => {
    const batch = {
      ...valid,
      contentUserIds: ["u1"],
      unreadMentionUserIds: [],
      mentionUserIds: ["parent-visible-nonparticipant"],
    };
    expect(parseMessageDeliveryBatch(batch).ok).toBe(true);
  });

  it("accepts up to 400 distinct targets and rejects 401 targets", () => {
    expect(MESSAGE_DELIVERY_MAX_USERS).toBe(400);
    const maxTargets = Array.from({ length: 400 }, (_, index) => `u${index}`);
    expect(parseMessageDeliveryBatch({
      ...valid,
      contentUserIds: maxTargets,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }).ok).toBe(true);

    const splitOverMax = parseMessageDeliveryBatch({
      ...valid,
      contentUserIds: maxTargets,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: ["extra-401"],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    });
    expect(splitOverMax).toEqual({ ok: false, reason: "too-many-targets" });
  });

  it("reports invalid-contract when communityContract mismatches the current schema version", () => {
    expect(parseMessageDeliveryBatch({
      ...valid,
      communityContract: BUSINESS_SCHEMA_VERSION + 1,
    })).toEqual({ ok: false, reason: "invalid-contract" });
    expect(parseMessageDeliveryBatch({
      ...valid,
      communityContract: BUSINESS_SCHEMA_VERSION - 1,
    })).toEqual({ ok: false, reason: "invalid-contract" });
  });

  it.each([
    { ...valid, extra: true },
    { ...valid, messageId: "other" },
    { ...valid, contentUserIds: ["u1", "u1"] },
    { ...valid, unreadPlainUserIds: ["outside"] },
    { ...valid, unreadPlainUserIds: ["u2"], unreadMentionUserIds: ["u2"] },
    { ...valid, parentProjectionUserIds: undefined },
    { ...valid, memberAdded: { userId: "u1", serverId: "server-1", channelId: "other" } },
    { ...valid, memberAdded: { userId: "u1", serverId: "other", channelId: "thread-1" } },
    {
      ...valid,
      messageEvent: { ...messageEvent, serverId: undefined, parentChannelId: undefined },
      memberAdded: { userId: "u1", serverId: "server-1", channelId: "thread-1" },
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    },
  ])("rejects an invalid batch", (batch) => {
    expect(parseMessageDeliveryBatch(batch).ok).toBe(false);
  });

  it("honors knownByteLength fast-path bounds without re-stringifying", () => {
    expect(parseMessageDeliveryBatch(valid, { knownByteLength: 256 }).ok).toBe(true);
    expect(
      parseMessageDeliveryBatch(valid, { knownByteLength: MESSAGE_DELIVERY_BODY_MAX_BYTES + 1 }),
    ).toEqual({ ok: false, reason: "oversized" });

    // Non-finite or negative knownByteLength must fall back to measuring bytes.
    for (const invalidHint of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(parseMessageDeliveryBatch(valid, { knownByteLength: invalidHint }).ok).toBe(true);
      const oversized = {
        ...valid,
        messageEvent: {
          ...messageEvent,
          message: { ...messageEvent.message, content: "x".repeat(MESSAGE_DELIVERY_BODY_MAX_BYTES) },
        },
      };
      expect(parseMessageDeliveryBatch(oversized, { knownByteLength: invalidHint })).toEqual({
        ok: false,
        reason: "oversized",
      });
    }
  });

  it("prepareMessageDeliveryChunks validates once and packs multi-chunk batches with exact byte parity", () => {
    const users = Array.from({ length: 120 }, (_, i) => `user-${String(i).padStart(3, "0")}`);
    const multi = {
      ...valid,
      contentUserIds: users,
      unreadPlainUserIds: users.slice(1, 60),
      unreadMentionUserIds: users.slice(60, 80),
      unreadPassiveUserIds: users.slice(80, 100),
      mentionUserIds: users.slice(60, 85),
      joinedParticipantUserIds: [users[0]!, users[75]!],
      rosterRefreshUserId: users[0]!,
      parentProjectionUserIds: users.slice(50, 90),
    };
    const chunks = prepareMessageDeliveryChunks(multi, 50);
    expect(chunks.map((c) => c.batch.contentUserIds.length)).toEqual([50, 50, 20]);
    expect(chunks[0]!.batch.unreadPassiveUserIds).toBeUndefined();
    expect(chunks[0]!.batch.parentProjection).toBeUndefined();
    expect(chunks[1]!.batch.unreadPassiveUserIds).toHaveLength(20);
    expect(chunks[1]!.batch.parentProjection).toBeDefined();
    for (const chunk of chunks) {
      const parsed = parseMessageDeliveryBatch(JSON.parse(chunk.serializedBody));
      expect(parsed).toEqual({ ok: true, batch: chunk.batch });
      expect(Buffer.byteLength(chunk.serializedBody, "utf8")).toBeLessThanOrEqual(MESSAGE_DELIVERY_BODY_MAX_BYTES);
    }

    expect(prepareMessageDeliveryChunks({
      ...valid,
      contentUserIds: [],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    })).toEqual([]);

    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      communityContract: (BUSINESS_SCHEMA_VERSION + 1) as typeof BUSINESS_SCHEMA_VERSION,
    })).toThrow("invalid-contract");
    expect(() => prepareMessageDeliveryChunks({ ...valid, messageId: "" })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      contentUserIds: ["u1", "u1"],
    })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      unreadPlainUserIds: ["u2"],
      unreadMentionUserIds: ["u2"],
    })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      messageEvent: { ...messageEvent, message: { ...messageEvent.message, id: "mismatch" } },
    })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      parentProjectionUserIds: undefined,
    })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      parentProjection: { ...valid.parentProjection, channelId: "other-channel" },
    })).toThrow("invalid-payload");
    expect(() => prepareMessageDeliveryChunks({
      ...valid,
      joinedParticipantUserIds: ["u1"],
      rosterRefreshUserId: undefined,
    })).toThrow("invalid-payload");

    const huge = {
      ...valid,
      messageEvent: {
        ...messageEvent,
        message: { ...messageEvent.message, content: "x".repeat(MESSAGE_DELIVERY_BODY_MAX_BYTES) },
      },
    };
    expect(() => prepareMessageDeliveryChunks(huge)).toThrow("oversized");
    expect(() => serializeMessageDeliveryBatch(huge)).toThrow("oversized");

    // Non-finite, zero, and negative maxChunkUsers clamp safely without looping infinitely.
    expect(prepareMessageDeliveryChunks(valid, Number.NaN)).toHaveLength(1);
    expect(prepareMessageDeliveryChunks(valid, Number.POSITIVE_INFINITY)).toHaveLength(1);
    expect(prepareMessageDeliveryChunks(valid, 0).map((c) => c.batch.contentUserIds.length)).toEqual([1, 1, 0]);
    expect(prepareMessageDeliveryChunks(valid, -5).map((c) => c.batch.contentUserIds.length)).toEqual([1, 1, 0]);
  });
});

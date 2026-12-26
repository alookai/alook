import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import { AlookSchemaMismatchError } from "./errors"
import { communityReadTarget, decodeCommunityReadResponse } from "./read-response"

const confirmed = () =>
  new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })

const at = "2026-10-01T00:00:01.000Z"

const channelFixture = (overrides: Record<string, unknown> = {}) => ({
  id: "ch1",
  type: "text",
  serverId: "srv1",
  categoryId: null,
  name: "general",
  topic: "",
  parentChannelId: null,
  parentMessageId: null,
  creatorId: "u1",
  position: 0,
  archived: false,
  createdAt: at,
  lastMessageAt: null,
  messageCount: 0,
  ...overrides,
})

const profileFixture = {
  id: "u1",
  name: "Alice",
  discriminator: "0001",
  avatar: null,
  avatarVersion: 0,
  statusEmoji: null,
  statusText: "",
}

const messageFixture = (overrides: Record<string, unknown> = {}) => ({
  id: "m1",
  channelId: "ch1",
  seq: 1,
  authorId: "u1",
  type: "chat",
  createdAt: at,
  content: "hello",
  replyToId: null,
  clientNonce: null,
  attachments: [],
  ...overrides,
})

describe("communityReadTarget & decodeCommunityReadResponse", () => {
  it("matches all supported read/write resource routes and ignores unrelated paths", () => {
    expect(communityReadTarget("/api/community/channels/ch%2F1/messages", "post")).toEqual({
      channelId: "ch/1",
      resource: "posted",
    })
    expect(communityReadTarget("/api/community/channels/ch1/read", "put")).toEqual({
      channelId: "ch1",
      resource: "read",
    })
    expect(communityReadTarget("/api/community/messages/m1", "GET")).toEqual({
      channelId: "",
      messageId: "m1",
      resource: "message",
    })
    expect(communityReadTarget("/api/community/channels/ch1/messages?entry=1")).toEqual({
      channelId: "ch1",
      resource: "entry",
    })
    expect(communityReadTarget("/api/community/channels/ch1")).toEqual({
      channelId: "ch1",
      resource: "metadata",
    })
    expect(communityReadTarget("/api/community/channels/ch1/threads")).toEqual({
      channelId: "ch1",
      resource: "threads",
    })
    expect(communityReadTarget("/api/community/channels/ch1/members?relation=notify")).toEqual({
      channelId: "ch1",
      resource: "members",
    })
    expect(communityReadTarget("/api/community/bots", "GET")).toBeNull()
    expect(communityReadTarget("/api/community/channels/ch1", "DELETE")).toBeNull()
    expect(communityReadTarget("/api/community/messages/search", "GET")).toBeNull()
    expect(decodeCommunityReadResponse("/api/community/bots", "GET", confirmed(), { bots: [] })).toEqual({ bots: [] })
  })

  it("throws AlookSchemaMismatchError when body contractVersion is ahead of client", () => {
    expect(() =>
      decodeCommunityReadResponse(
        "/api/community/channels/ch1/read",
        "PUT",
        confirmed(),
        { contractVersion: BUSINESS_SCHEMA_VERSION + 1 },
      ),
    ).toThrow(AlookSchemaMismatchError)
  })

  it("rejects mismatched entry flag, contract header, and contract version", () => {
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/messages?entry=0", "GET", confirmed(), {}),
    ).toThrow("Community entry protocol confirmation mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/read", "PUT", new Response(), {
        contractVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ).toThrow("Community read protocol confirmation mismatch")
    expect(() =>
      decodeCommunityReadResponse(
        "/api/community/channels/ch1/read",
        "PUT",
        confirmed(),
        { contractVersion: BUSINESS_SCHEMA_VERSION },
        BUSINESS_SCHEMA_VERSION - 1,
      ),
    ).toThrow("Community read protocol confirmation mismatch")
  })

  it("decodes entry, message, metadata, posted, messages, read, threads, and members resources", () => {
    const entryPayload = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      viewerId: "u1",
      peer: null,
      profiles: [profileFixture],
      channel: channelFixture({ lastMessageAt: at, messageCount: 1 }),
      access: { channelId: "ch1", canRead: true, canSend: true, canCreateDiscussion: true },
      readState: { channelId: "ch1", lastReadMessageId: "m1", lastReadAt: at, lastReadSeq: 1 },
      readStateRevision: 1,
      newBoundary: { afterSeq: 1, target: null },
      selection: { reason: "tail", anchorMessageId: null },
      surfaceReceipt: { channelId: "ch1", surfaceKind: "channel" },
      messages: [messageFixture()],
      page: { hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1 },
    }
    expect(
      decodeCommunityReadResponse("/api/community/channels/ch1/messages?entry=1&newAfterSeq=1", "GET", confirmed(), entryPayload),
    ).toMatchObject({ channelId: "ch1" })
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/messages?entry=1&newAfterSeq=9", "GET", confirmed(), entryPayload),
    ).toThrow("Community entry New snapshot mismatch")

    const singleMessage = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      message: messageFixture(),
      profiles: [profileFixture],
    }
    expect(decodeCommunityReadResponse("/api/community/messages/m1", "GET", confirmed(), singleMessage)).toEqual(singleMessage)
    expect(() =>
      decodeCommunityReadResponse("/api/community/messages/other", "GET", confirmed(), singleMessage),
    ).toThrow("Community message resource scope mismatch")

    const metadata = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      channel: channelFixture(),
      access: { channelId: "ch1", canRead: true, canSend: true, canCreateDiscussion: true },
    }
    expect(decodeCommunityReadResponse("/api/community/channels/ch1", "GET", confirmed(), metadata)).toMatchObject({
      id: "ch1",
      accessDecision: metadata.access,
    })

    const threadChannel = channelFixture({
      id: "th1",
      type: "thread",
      parentChannelId: "ch1",
      parentMessageId: "m1",
    })
    const posted = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      message: messageFixture({ replyToId: "m0" }),
      profiles: [profileFixture],
      relatedMessages: [messageFixture({ id: "m0", seq: 0 })],
      deduped: false,
      threadId: "th1",
      thread: threadChannel,
      initialReply: {
        message: messageFixture({ id: "m2", channelId: "th1", seq: 1 }),
        profiles: [profileFixture],
        deduped: false,
      },
    }
    expect(decodeCommunityReadResponse("/api/community/channels/ch1/messages", "POST", confirmed(), posted)).toMatchObject({
      deduped: false,
      threadId: "th1",
    })
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/messages", "POST", confirmed(), {
        ...posted,
        thread: { ...threadChannel, parentChannelId: "other" },
      }),
    ).toThrow("Community posted thread scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/messages", "POST", confirmed(), {
        ...posted,
        initialReply: { message: messageFixture({ id: "m2", channelId: "wrong" }), profiles: [profileFixture], deduped: false },
      }),
    ).toThrow("Community posted initial reply scope mismatch")

    const messagesPayload = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      messages: [messageFixture()],
      profiles: [profileFixture],
      relatedMessages: [],
      refs: { servers: [], channels: [], resolvedRefs: [] },
      page: { hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1 },
      surfaceReceipt: { channelId: "ch1", surfaceKind: "channel" },
    }
    expect(decodeCommunityReadResponse("/api/community/channels/ch1/messages", "GET", confirmed(), messagesPayload)).toMatchObject({
      latestSeq: 1,
      hasMoreOlder: false,
    })

    const readPayload = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      changed: true,
      targetSeq: 5,
      revision: 2,
    }
    expect(decodeCommunityReadResponse("/api/community/channels/ch1/read", "PUT", confirmed(), readPayload)).toEqual({
      changed: true,
      targetSeq: 5,
      revision: 2,
    })
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/other/read", "PUT", confirmed(), readPayload),
    ).toThrow("Community read resource scope mismatch")

    const member = {
      channelId: "th1",
      userId: "u1",
      relation: "notify" as const,
      source: "spoke",
      isCreator: true,
      role: null,
      memberId: null,
    }
    const threadsPayload = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch1",
      channel: channelFixture({ type: "forum" }),
      threads: [threadChannel],
      included: {
        messages: [messageFixture(), messageFixture({ id: "r1", channelId: "th1" })],
        members: [member],
        profiles: [profileFixture],
        tags: [{ messageId: "m1", tag: "bug" }],
        participantCounts: [{ channelId: "th1", count: 1 }],
      },
      page: { hasMore: false, nextCursor: null },
    }
    expect(decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), threadsPayload)).toEqual(
      threadsPayload,
    )
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        threads: [{ ...threadChannel, serverId: "other" }],
      }),
    ).toThrow("Thread resource scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        included: { ...threadsPayload.included, messages: [messageFixture({ channelId: "other" })] },
      }),
    ).toThrow("Included message scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        included: { ...threadsPayload.included, tags: [{ messageId: "other", tag: "bug" }] },
      }),
    ).toThrow("Included tag scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        included: { ...threadsPayload.included, participantCounts: [{ channelId: "other", count: 1 }] },
      }),
    ).toThrow("Participant count scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        included: { ...threadsPayload.included, members: [{ ...member, relation: "access" }] },
      }),
    ).toThrow("Included member scope mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/ch1/threads", "GET", confirmed(), {
        ...threadsPayload,
        included: { ...threadsPayload.included, members: [{ ...member, userId: "u_missing" }] },
      }),
    ).toThrow("Included member profile missing")

    const membersPayload = {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "th1",
      relation: "notify" as const,
      members: [member],
      profiles: [profileFixture],
    }
    expect(
      decodeCommunityReadResponse("/api/community/channels/th1/members?relation=notify", "GET", confirmed(), membersPayload),
    ).toEqual(membersPayload)
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/th1/members?relation=access", "GET", confirmed(), membersPayload),
    ).toThrow("Community member relation mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/th1/members?relation=notify", "GET", confirmed(), {
        ...membersPayload,
        members: [{ ...member, relation: "access" }],
      }),
    ).toThrow("Community member resource relation mismatch")
    expect(() =>
      decodeCommunityReadResponse("/api/community/channels/th1/members?relation=notify", "GET", confirmed(), {
        ...membersPayload,
        profiles: [],
      }),
    ).toThrow("Community member profile missing")
  })
})

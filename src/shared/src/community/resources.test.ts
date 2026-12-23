import { describe, expect, it } from "vitest"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "./contract"
import { CommunityDmsReadSchema } from "./dms"
import {
  CommunityReactionDetailsReadSchema,
  CommunitySelfProfileReadSchema,
  CommunityServerMembersReadSchema,
  CommunityUserCardReadSchema,
  CommunityUserSearchReadSchema,
} from "./profile-reads"
import {
  CommunityCategoryResourceSchema,
  CommunityChannelReadSchema,
  CommunityChannelResourceSchema,
  CommunityConversationEntryReadSchema,
  CommunityMembersReadSchema,
  CommunityMessageResourceSchema,
  CommunityMessagesReadSchema,
  CommunityReadAdvanceSchema,
  CommunityReadErrorSchema,
  CommunityResourceProfileSchema,
  CommunityServerResourceSchema,
  CommunityThreadsReadSchema,
} from "./resources"
import {
  isWorkThreadApprovalCardType,
  isWorkThreadOwnerUnreadCandidate,
  isWorkThreadUnreadTarget,
  WORK_THREAD_APPROVAL_CARD_TYPES,
} from "./work-threads"

const timestamp = "2026-12-11T12:00:00.000Z"

const baseProfile = {
  id: "u1",
  name: "Alice",
  discriminator: "0001",
  avatar: null,
  avatarVersion: 1,
}

const baseChannel = {
  id: "c1",
  type: "text" as const,
  serverId: "s1",
  categoryId: null,
  name: "general",
  topic: "",
  parentChannelId: null,
  parentMessageId: null,
  creatorId: "u1",
  position: 0,
  archived: false,
  createdAt: timestamp,
  lastMessageAt: null,
  messageCount: 1,
}

const baseMessage = {
  id: "m1",
  channelId: "c1",
  seq: 1,
  authorId: "u1",
  createdAt: timestamp,
  type: "chat" as const,
  content: "hello",
  replyToId: null,
  clientNonce: null,
  attachments: [],
}

describe("community read schemas forward compatibility", () => {
  it("strips additive unknown fields on core community resource schemas without throwing", () => {
    const server = CommunityServerResourceSchema.parse({
      id: "s1",
      position: 0,
      name: "Demo",
      discriminator: "1234",
      description: "",
      ownerId: "u1",
      icon: null,
      official: false,
      isOwner: true,
      futureBannerUrl: "https://example.test/banner.png",
    })
    expect(server).not.toHaveProperty("futureBannerUrl")

    const category = CommunityCategoryResourceSchema.parse({
      id: "cat1",
      serverId: "s1",
      name: "General",
      position: 0,
      private: false,
      creatorId: "u1",
      futureCollapsed: true,
    })
    expect(category).not.toHaveProperty("futureCollapsed")

    const channel = CommunityChannelResourceSchema.parse({
      ...baseChannel,
      pinnedAt: timestamp,
      futureChannelFlag: true,
    })
    expect(channel.pinnedAt).toBe(timestamp)
    expect(channel).not.toHaveProperty("futureChannelFlag")

    const profile = CommunityResourceProfileSchema.parse({
      ...baseProfile,
      futureBadge: "founder",
    })
    expect(profile).not.toHaveProperty("futureBadge")

    const message = CommunityMessageResourceSchema.parse({
      ...baseMessage,
      futureEditedReason: "typo",
      attachments: [{
        id: "att1",
        name: "photo.png",
        url: "/api/files/att1",
        thumbnailUrl: null,
        contentType: "image/png",
        sizeBytes: 100,
        width: 10,
        height: 10,
        futureBlurhash: "LEHV6nWB2yk8",
      }],
      reactions: [{
        emoji: "👍",
        count: 1,
        me: true,
        userIds: ["u1"],
        futureCustom: false,
      }],
      thread: {
        id: "t1",
        name: "Side thread",
        messageCount: 2,
        creatorId: "u1",
        createdAt: timestamp,
        archived: false,
        pinnedAt: timestamp,
        futurePinnedOrder: 1,
      },
    })
    expect(message).not.toHaveProperty("futureEditedReason")
    expect(message.attachments[0]).not.toHaveProperty("futureBlurhash")
    expect(message.reactions?.[0]).not.toHaveProperty("futureCustom")
    expect(message.thread).toMatchObject({
      id: "t1",
      creatorId: "u1",
      createdAt: timestamp,
      archived: false,
    })
    expect(message.thread).not.toHaveProperty("futurePinnedOrder")

    const legacyThreadMessage = CommunityMessageResourceSchema.parse({
      ...baseMessage,
      thread: {
        id: "t2",
        name: "Legacy thread",
        messageCount: 0,
      },
    })
    expect(legacyThreadMessage.thread).toEqual({
      id: "t2",
      name: "Legacy thread",
      messageCount: 0,
    })
  })

  it("strips additive unknown fields on HTTP read response envelopes", () => {
    const channelRead = CommunityChannelReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "c1",
      channel: { ...baseChannel, futureField: 1 },
      access: { channelId: "c1", canRead: true, canSend: true, canCreateDiscussion: true, futureScope: "full" },
      futureEnvelopeField: "ignored",
    })
    expect(channelRead).not.toHaveProperty("futureEnvelopeField")
    expect(channelRead.access).not.toHaveProperty("futureScope")

    const messagesRead = CommunityMessagesReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "c1",
      messages: [{ ...baseMessage, futureMessageTag: "v2" }],
      profiles: [{ ...baseProfile, futureProfileMeta: 1 }],
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1, futureCursor: "x" },
      surfaceReceipt: { channelId: "c1", surfaceKind: "channel", futureReceipt: true },
      futureTopLevel: true,
    })
    expect(messagesRead).not.toHaveProperty("futureTopLevel")
    expect(messagesRead.page).not.toHaveProperty("futureCursor")
    expect(messagesRead.surfaceReceipt).not.toHaveProperty("futureReceipt")

    const entryRead = CommunityConversationEntryReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "c1",
      viewerId: "u1",
      peer: null,
      channel: { ...baseChannel, futureChannelField: "x" },
      access: { channelId: "c1", canRead: true, canSend: true, canCreateDiscussion: true, futureAccess: true },
      readState: { channelId: "c1", lastReadMessageId: "m1", lastReadAt: timestamp, lastReadSeq: 1, futureReadFlag: 1 },
      readStateRevision: 1,
      newBoundary: { afterSeq: 1, target: null, futureBoundary: "next" },
      selection: { reason: "tail", anchorMessageId: null, futureHint: true },
      messages: [{ ...baseMessage, futureField: true }],
      profiles: [{ ...baseProfile, futureField: true }],
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1 },
      surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
      futureEntryField: "ok",
    })
    expect(entryRead).not.toHaveProperty("futureEntryField")
    expect(entryRead.readState).not.toHaveProperty("futureReadFlag")
    expect(entryRead.newBoundary).not.toHaveProperty("futureBoundary")
    expect(entryRead.selection).not.toHaveProperty("futureHint")

    const threadsRead = CommunityThreadsReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "f1",
      channel: { ...baseChannel, id: "f1", type: "forum" },
      threads: [{ ...baseChannel, id: "t1", type: "thread", parentChannelId: "f1", parentMessageId: "m1", futureSortKey: 99 }],
      included: {
        messages: [{ ...baseMessage, channelId: "f1" }],
        profiles: [baseProfile],
        members: [],
        tags: [{ messageId: "m1", tag: "bug", futureColor: "red" }],
        participantCounts: [{ channelId: "t1", count: 1, futureActive: 1 }],
        futureIncluded: true,
      },
      page: { nextCursor: null, hasMore: false, futureTotal: 1 },
      futureThreadsField: true,
    })
    expect(threadsRead).not.toHaveProperty("futureThreadsField")
    expect(threadsRead.threads[0]).not.toHaveProperty("futureSortKey")
    expect(threadsRead.included.tags[0]).not.toHaveProperty("futureColor")
    expect(threadsRead.included.participantCounts[0]).not.toHaveProperty("futureActive")

    const membersRead = CommunityMembersReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "c1",
      relation: "access",
      members: [{ channelId: "c1", userId: "u1", relation: "access", source: "explicit", isCreator: true, role: "owner", memberId: "mem1", futureLabel: "lead" }],
      profiles: [baseProfile],
      page: { nextCursor: null, hasMore: false, futurePage: 1 },
      futureMembersField: 1,
    })
    expect(membersRead).not.toHaveProperty("futureMembersField")
    expect(membersRead.members[0]).not.toHaveProperty("futureLabel")

    const readAdvance = CommunityReadAdvanceSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId: "c1",
      changed: true,
      targetSeq: 1,
      revision: 2,
      futureAck: true,
    })
    expect(readAdvance).not.toHaveProperty("futureAck")

    const readError = CommunityReadErrorSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      error: { code: "not_found", message: "missing", retryable: false, futureTraceId: "t-1" },
      futureErrorEnvelope: true,
    })
    expect(readError).not.toHaveProperty("futureErrorEnvelope")
    expect(readError.error).not.toHaveProperty("futureTraceId")
  })

  it("strips additive unknown fields on DM and profile read schemas while still rejecting invalid payloads", () => {
    const dmChannel = { ...baseChannel, id: "dm1", type: "dm" as const, serverId: null, name: null }
    const dms = CommunityDmsReadSchema.parse({
      conversations: [{
        id: "dm1",
        userId: "u2",
        channel: { ...dmChannel, futureDmMeta: true },
        profile: { ...baseProfile, id: "u2", futurePresence: "idle" },
        memberships: [
          { channelId: "dm1", userId: "u1", relation: "access", source: "explicit", isCreator: true, role: null, memberId: null },
          { channelId: "dm1", userId: "u2", relation: "access", source: "explicit", isCreator: false, role: null, memberId: null },
        ],
        preview: "hi",
        activityAt: timestamp,
        pinnedAt: timestamp,
        unread: false,
        futurePinnedOrder: 0,
      }],
      futureDmsField: true,
    })
    expect(dms).not.toHaveProperty("futureDmsField")
    expect(dms.conversations[0]).not.toHaveProperty("futurePinnedOrder")

    const selfProfile = CommunitySelfProfileReadSchema.parse({
      ...baseProfile,
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
      futureAccent: "#000",
    })
    expect(selfProfile).not.toHaveProperty("futureAccent")

    const userCard = CommunityUserCardReadSchema.parse({
      id: "b1",
      name: "Helper",
      discriminator: "0002",
      image: null,
      avatarVersion: 1,
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
      mutualServers: 1,
      kind: "bot",
      runtime: "codex",
      ownerProfile: { id: "u1", handle: "alice#0001", futureOwnerField: true },
      ownedByViewer: true,
      futureCardField: true,
    })
    expect(userCard).not.toHaveProperty("futureCardField")

    const serverMembers = CommunityServerMembersReadSchema.parse({
      viewerId: "u1",
      serverId: "s1",
      members: [{
        id: "mem1",
        userId: "u1",
        name: "Alice",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 1,
        statusEmoji: null,
        statusText: null,
        role: "owner",
        status: "online",
        sub: "alice",
        futureMemberField: true,
      }],
      hasMore: false,
      limit: 50,
      total: 1,
      futurePageField: true,
    })
    expect(serverMembers).not.toHaveProperty("futurePageField")

    const userSearch = CommunityUserSearchReadSchema.parse({
      users: [{ id: "u1", name: "Alice", discriminator: "0001", avatarVersion: 1, image: null, futureScore: 10 }],
      futureSearchField: true,
    })
    expect(userSearch).not.toHaveProperty("futureSearchField")

    const reactionDetails = CommunityReactionDetailsReadSchema.parse({
      messageId: "m1",
      scope: { kind: "dm", channelId: "dm1", futureScopeField: true },
      actors: [{ userId: "u1", profile: { ...baseProfile, futureActorField: true }, futureRowField: true }],
      futureReactionField: true,
    })
    expect(reactionDetails).not.toHaveProperty("futureReactionField")

    expect(CommunityChannelResourceSchema.safeParse({ ...baseChannel, id: "" }).success).toBe(false)
    expect(CommunityReadErrorSchema.safeParse({ contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION, error: { code: "unknown_code", message: "bad", retryable: false } }).success).toBe(false)
  })
})

describe("work_thread owner unread candidates and newBoundary.target validation", () => {
  const workChannel = {
    ...baseChannel,
    id: "wt-1",
    type: "work_thread" as const,
    serverId: null,
    name: "Work Thread",
  }
  const peerProfile = {
    id: "bot-peer",
    name: "HelperBot",
    discriminator: "0002",
    avatar: null,
    avatarVersion: 0,
  }
  const sampleBotCreation = {
    requestId: "req-bot-1",
    status: "pending" as const,
    requesterId: "u1",
    ownerUserId: "u1",
    createdAt: timestamp,
    resolvedAt: null,
    bots: [{
      itemId: "item-1",
      name: "Helper",
      description: "Desc",
      model: "claude-sonnet-4-6",
      reasoningEffort: "medium" as const,
      backendId: "claude",
      reason: "Need helper",
      machineId: "mach-1",
      machineName: "Dev",
      createdBot: null,
    }],
  }
  const sampleServerSetup = {
    requestId: "req-srv-1",
    status: "pending" as const,
    requesterId: "u1",
    ownerUserId: "u1",
    createdAt: timestamp,
    resolvedAt: null,
    name: "Team",
    description: "",
    reason: "Setup",
    members: [{
      userId: "u1",
      name: "Alice",
      discriminator: "0001",
      isBot: false,
      isOwner: true,
    }],
    createdServer: null,
  }
  const sampleWebhookTrigger = {
    requestId: "req-trg-1",
    status: "pending" as const,
    requesterId: "u1",
    ownerUserId: "u1",
    createdAt: timestamp,
    resolvedAt: null,
    action: "create" as const,
    provider: "github" as const,
    category: "webhook" as const,
    transport: "cloud_webhook" as const,
    targetTriggerId: null,
    targetName: "PR Hook",
    reason: "Watch PRs",
  }
  const sampleEmailTriggerEmbed = {
    kind: "bot_trigger_request" as const,
    payload: {
      requestId: "req-email-1",
      status: "pending" as const,
      requesterId: "u1",
      ownerUserId: "u1",
      createdAt: timestamp,
      resolvedAt: null,
      action: "create" as const,
      provider: "gmail" as const,
      category: "email" as const,
      transport: "daemon_poll" as const,
      targetTriggerId: null,
      targetName: "Inbox Mail",
      reason: "Watch inbox",
    },
  }

  const makeEntry = (
    channel: typeof baseChannel | typeof workChannel,
    message: Record<string, unknown>,
    targetAuthorId = "u1",
  ) => ({
    contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
    channelId: channel.id,
    viewerId: "u1",
    peer: null,
    channel,
    access: { channelId: channel.id, canRead: true, canSend: true, canCreateDiscussion: false },
    readState: { channelId: channel.id, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 1 },
    readStateRevision: 1,
    newBoundary: {
      afterSeq: 1,
      target: { id: "m-target", channelId: channel.id, seq: 2, authorId: targetAuthorId },
    },
    selection: { reason: "tail" as const, anchorMessageId: null },
    messages: [{
      ...baseMessage,
      id: "m-target",
      channelId: channel.id,
      seq: 2,
      authorId: targetAuthorId,
      ...message,
    }],
    profiles: targetAuthorId === "u1" ? [baseProfile] : [baseProfile, peerProfile],
    page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 2 },
    surfaceReceipt: { channelId: channel.id, surfaceKind: channel.type === "work_thread" ? "work_thread" as const : "channel" as const },
  })

  it("validates shared approval card helpers and owner unread candidate shapes including direct raw type", () => {
    expect(WORK_THREAD_APPROVAL_CARD_TYPES).toEqual([
      "bot_creation_request",
      "server_setup_request",
      "bot_trigger_request",
    ])
    for (const type of WORK_THREAD_APPROVAL_CARD_TYPES) {
      expect(isWorkThreadApprovalCardType(type)).toBe(true)
      expect(isWorkThreadOwnerUnreadCandidate({ type })).toBe(true)
      expect(isWorkThreadUnreadTarget({ authorId: "u1", type, content: "" }, "u1")).toBe(true)
    }
    expect(isWorkThreadApprovalCardType("chat")).toBe(false)
    expect(isWorkThreadApprovalCardType(null)).toBe(false)
    expect(isWorkThreadOwnerUnreadCandidate({ type: "system", authorRole: "work_agent" })).toBe(false)
    expect(isWorkThreadOwnerUnreadCandidate({ type: "chat", authorRole: "work_agent" })).toBe(true)
    expect(isWorkThreadOwnerUnreadCandidate({ type: "chat", embeds: [sampleEmailTriggerEmbed] })).toBe(true)
    expect(isWorkThreadOwnerUnreadCandidate({ type: "chat", authorRole: "member" })).toBe(false)

    // SQL/JS parity on NO_REPLY, empty, attachments, system, deleted, and invited peer messages
    expect(isWorkThreadUnreadTarget({ authorId: "u1", type: "chat", authorRole: "work_agent", content: " NO_REPLY\r\n" }, "u1")).toBe(false)
    expect(isWorkThreadUnreadTarget({ authorId: "u1", type: "chat", authorRole: "work_agent", content: "`NO_REPLY`\n", embeds: [{ kind: "work_turn" }] }, "u1")).toBe(false)
    expect(isWorkThreadUnreadTarget({ authorId: "u1", type: "chat", authorRole: "work_agent", content: "   ", embeds: [] }, "u1")).toBe(false)
    expect(isWorkThreadUnreadTarget({ authorId: "u1", type: "chat", authorRole: "work_agent", content: "", attachments: [{ id: "a1" }] }, "u1")).toBe(true)
    expect(isWorkThreadUnreadTarget({ authorId: "u1", type: "question", authorRole: "work_agent", content: "" }, "u1")).toBe(true)
    expect(isWorkThreadUnreadTarget({ authorId: "bot-peer", type: "chat", content: "NO_REPLY" }, "u1")).toBe(true)
    expect(isWorkThreadUnreadTarget({ authorId: "bot-peer", type: "chat", content: "   " }, "u1")).toBe(false)
    expect(isWorkThreadUnreadTarget({ authorId: "bot-peer", type: "system", content: "Joined" }, "u1")).toBe(false)
    expect(isWorkThreadUnreadTarget({ authorId: "bot-peer", type: "chat", content: "Deleted", deletedAt: timestamp }, "u1")).toBe(false)
  })

  it.each([
    ["work_turn embed", { embeds: [{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }] }],
    ["non-embed authorRole work_agent", { authorRole: "work_agent", content: "Plain assistant reply" }],
    ["botCreation approval card", { botCreation: sampleBotCreation }],
    ["serverSetup approval card", { serverSetup: sampleServerSetup }],
    ["webhook botTrigger approval card", { botTrigger: sampleWebhookTrigger }],
    ["email bot_trigger_request embed", { embeds: [sampleEmailTriggerEmbed] }],
  ] as const)("accepts owner-authored work_thread newBoundary.target for %s", (_label, patch) => {
    const parsed = CommunityConversationEntryReadSchema.parse(makeEntry(workChannel, patch))
    expect(parsed.newBoundary.target?.id).toBe("m-target")
  })

  it("accepts invited peer target in work_thread and rejects plain owner chat, system messages, and non-work_thread self targets", () => {
    expect(CommunityConversationEntryReadSchema.safeParse(
      makeEntry(workChannel, { content: "Peer reply" }, "bot-peer"),
    ).success).toBe(true)

    expect(CommunityConversationEntryReadSchema.safeParse(
      makeEntry(workChannel, { content: "Plain owner prompt" }),
    ).success).toBe(false)

    expect(CommunityConversationEntryReadSchema.safeParse(
      makeEntry(workChannel, { type: "system", authorRole: "work_agent", content: "System note" }),
    ).success).toBe(false)

    expect(CommunityConversationEntryReadSchema.safeParse(
      makeEntry(workChannel, { type: "system", content: "Peer joined" }, "bot-peer"),
    ).success).toBe(false)

    expect(CommunityConversationEntryReadSchema.safeParse(
      makeEntry(baseChannel, { type: "system", content: "Peer system" }, "bot-peer"),
    ).success).toBe(false)

    for (const patch of [
      { authorRole: "work_agent" },
      { embeds: [{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }] },
      { botCreation: sampleBotCreation },
    ]) {
      expect(CommunityConversationEntryReadSchema.safeParse(makeEntry(baseChannel, patch)).success).toBe(false)
    }

    // Additive optional authorRole preserves .strip() forward-compatibility
    const parsedWithRole = CommunityMessageResourceSchema.parse({
      ...baseMessage,
      authorRole: "work_agent",
      futureUnknownField: true,
    })
    expect(parsedWithRole.authorRole).toBe("work_agent")
    expect(parsedWithRole).not.toHaveProperty("futureUnknownField")
    expect(CommunityMessageResourceSchema.parse(baseMessage).authorRole).toBeUndefined()
  })
})

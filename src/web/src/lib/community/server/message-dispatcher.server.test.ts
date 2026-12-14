import { beforeEach, describe, expect, it, vi } from "vitest"

const mockWaitUntil = vi.fn()
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ ctx: { waitUntil: mockWaitUntil }, env: {} }),
}))

const mockGetResourceProfiles = vi.fn()
const mockGetMessage = vi.fn()
const mockGetMessagesByIdsInScope = vi.fn()
const mockGetMessageClientNonceForDelivery = vi.fn()
const mockGetChannel = vi.fn()
const mockListAttention = vi.fn()
const mockListAttachments = vi.fn()
const mockRelatedAttachments = vi.fn()
const mockRelatedReactions = vi.fn()
const mockResolveRecipients = vi.fn()
const mockResolveNotificationRecipients = vi.fn()
const mockResolveEligibility = vi.fn()
const mockFindWakeCandidates = vi.fn()
const mockResolveUnreadNoticeChannel = vi.fn()
const mockListActivePushTargetsForUsers = vi.fn()
const mockLogWarn = vi.fn()
const mockHydrateCreation = vi.fn()

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => ({
      child() { return this },
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: (...args: unknown[]) => mockLogWarn(...args),
    }),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (run: () => Promise<unknown>) => run(),
    queries: {
      communityUserProfile: { getResourceProfiles: (...args: unknown[]) => mockGetResourceProfiles(...args) },
      communityMessage: {
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
        getMessagesByIdsInScope: (...args: unknown[]) =>
          mockGetMessagesByIdsInScope(...args),
        getMessageClientNonceForDelivery: (...args: unknown[]) =>
          mockGetMessageClientNonceForDelivery(...args),
      },
      communityChannel: {
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
      },
      communityMention: {
        listMessageAttentionTargets: (...args: unknown[]) => mockListAttention(...args),
      },
      communityReaction: { listReactionsByMessageIds: (...args: unknown[]) => mockRelatedReactions(...args) },
      communityAttachment: {
        listByMessageIds: (...args: unknown[]) => mockRelatedAttachments(...args),
        listMessageAttachments: (...args: unknown[]) => mockListAttachments(...args),
      },
      communityMembersResolver: {
        resolveChannelContentRecipientUserIds: (...args: unknown[]) => mockResolveRecipients(...args),
        resolveChannelNotificationRecipientUserIds: (...args: unknown[]) => mockResolveNotificationRecipients(...args),
      },
      communityNotificationEligibility: {
        resolveNotificationEligibilityForUsers: (...args: unknown[]) => mockResolveEligibility(...args),
      },
      communityNotificationSetting: {
        policyAllows: actual.queries.communityNotificationSetting.policyAllows,
      },
      communityBotCreation: { hydrateCreationRequestsForDmMessages: (...args: unknown[]) => mockHydrateCreation(...args) },
      communityBot: {
        findWakeCandidates: (...args: unknown[]) => mockFindWakeCandidates(...args),
      },
      communityAgentInbox: {
        resolveUnreadNoticeChannel: (...args: unknown[]) => mockResolveUnreadNoticeChannel(...args),
      },
      communityPushDevice: {
        listActivePushTargetsForUsers: (...args: unknown[]) => mockListActivePushTargetsForUsers(...args),
      },
    },
  }
})

const mockSendMessageDeliveryBatch = vi.fn()
vi.mock("./message-delivery-transport.server", () => ({
  sendMessageDeliveryBatch: (...args: unknown[]) => mockSendMessageDeliveryBatch(...args),
}))
const mockEnqueueQueueTasks = vi.fn()
vi.mock("./queue-producer.server", () => ({
  enqueueQueueTasks: (...args: unknown[]) => mockEnqueueQueueTasks(...args),
}))
const mockSendDirectMachineWakes = vi.fn()
const mockRecordDirectWakeAudits = vi.fn()
vi.mock("./wake-delivery-transport.server", () => ({
  sendDirectMachineWakes: (...args: unknown[]) => mockSendDirectMachineWakes(...args),
  recordDirectWakeAudits: (...args: unknown[]) => mockRecordDirectWakeAudits(...args),
}))
import { buildLocalMachineWakeCommands, dispatchCommittedMessage, planCommittedMessage } from "./message-dispatcher.server"
import { BUSINESS_SCHEMA_VERSION, deriveCommunityDeliveryOperationId } from "@alook/shared"

const message = {
  id: "msg_1",
  authorId: "author_1",
  authorName: "Author",
  authorEmail: "a@example.test",
  authorImage: null,
  authorAvatarVersion: 0,
  content: "hello",
  type: "default",
  mentionType: null,
  replyToId: null,
  embeds: null,
  createdAt: "2026-08-18T00:00:00.000Z",
  channelId: "c1",
  clientNonce: "nonce_1",
  seq: 7,
}

function messageContextRow(overrides: Partial<{
  id: string
  authorId: string
  authorName: string
  authorDiscriminator: string
  authorIsBot: boolean
  content: string
  type: string
  replyToId: string | null
  seq: number
  createdAt: string
  channelId: string
}> = {}) {
  return {
    ...message, id: "context_1", friendshipId: null,
    authorId: "human_1",
    authorName: "Private Human Name",
    authorDiscriminator: "1234",
    authorIsBot: false,
    content: "context",
    type: "default",
    replyToId: null,
    seq: 1,
    createdAt: "2026-08-17T00:00:00.000Z",
    channelId: "c1",
    ...overrides,
  }
}

const channel = {
  id: "c1",
  serverId: "s1",
  categoryId: null,
  name: "general",
  type: "text",
  topic: "",
  position: 0,
  parentChannelId: null,
  creatorId: "author_1",
  messageCount: 7,
  archived: false,
  parentMessageId: null,
  lastMessageAt: "2026-08-18T00:00:00.000Z",
  createdAt: "2026-08-01T00:00:00.000Z",
}

function state(overrides: Partial<{
  currentLevel: "all" | "mentions" | "nothing"
  hasAttention: boolean
  isUnread: boolean
  isReadable: boolean
}> = {}) {
  return {
    currentLevel: "all" as const,
    hasAttention: false,
    isUnread: true,
    isReadable: true,
    ...overrides,
  }
}

describe("planCommittedMessage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetResourceProfiles.mockImplementation(async (_db: unknown, ids: string[]) =>
      ids.map(id => ({ id, name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 })),
    )
    mockGetMessage.mockResolvedValue(message)
    mockHydrateCreation.mockResolvedValue(new Map())
    mockGetMessagesByIdsInScope.mockResolvedValue([])
    mockGetMessageClientNonceForDelivery.mockResolvedValue("nonce_1")
    mockGetChannel.mockResolvedValue(channel)
    mockListAttachments.mockResolvedValue([])
    mockRelatedAttachments.mockResolvedValue([])
    mockRelatedReactions.mockResolvedValue([])
    mockListAttention.mockResolvedValue([
      { userId: "u_mentions", kind: "mention" },
      { userId: "u_mention_only", kind: "mention" },
      { userId: "bot_1", kind: "mention" },
    ])
    mockResolveRecipients.mockImplementation(async (_db, channelId: string) =>
      channelId === "c1"
        ? ["author_1", "u_all", "u_mentions", "bot_1"]
        : [],
    )
    mockResolveNotificationRecipients.mockImplementation((db, id, run) => run("thread-participants", () => mockResolveRecipients(db, id)))
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["u_all", state()],
      ["u_mentions", state({ currentLevel: "mentions", hasAttention: true })],
      ["u_mention_only", state({ currentLevel: "mentions", hasAttention: true })],
      ["bot_1", state({ hasAttention: true })],
    ]))
    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "bot_1",
        name: "Bot",
        discriminator: "0001",
        instruction: "Own support triage",
        machineId: "m1",
        runtime: "codex",
      },
    ])
    mockListActivePushTargetsForUsers.mockImplementation(async (_db: unknown, userIds: string[]) =>
      userIds.map((userId) => ({ userId, installationId: `inst_${userId}` })),
    )
    mockSendMessageDeliveryBatch.mockResolvedValue(undefined)
    mockEnqueueQueueTasks.mockResolvedValue(undefined)
    mockResolveUnreadNoticeChannel.mockResolvedValue("/Alook#5620/general")
    mockSendDirectMachineWakes.mockResolvedValue({ attempted: true })
    mockRecordDirectWakeAudits.mockResolvedValue(undefined)
  })

  it("derives content, notification, mention, and bot targets from one D1 plan while excluding known bots from browser WS fanout", async () => {
    mockGetMessage.mockResolvedValue({ ...message, content: "@Bot#0001 hello" })
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "u_all", "u_mentions"])
    expect(plan.unreadPlainUserIds).toEqual(["u_all"])
    expect(plan.unreadMentionUserIds).toEqual(["u_mentions"])
    expect(plan.mentionUserIds).toEqual(["u_mentions", "u_mention_only"])
    expect(plan.wakeBotUserIds).toEqual(["bot_1"])
    expect(plan).not.toHaveProperty("wakeGateInput")
    expect(plan.pushUserIds).toEqual(["u_all", "u_mentions", "u_mention_only"])
    expect(plan.messageEvent).toMatchObject({
      type: "community:message.create",
      channelId: "c1",
      serverId: "s1",
      message: { id: "msg_1", seq: 7, clientNonce: "nonce_1" },
    })
    expect(mockResolveEligibility).toHaveBeenCalledWith(
      {},
      ["u_all", "u_mentions", "bot_1", "u_mention_only"],
      "msg_1",
    )
    expect(mockFindWakeCandidates).toHaveBeenCalledWith({}, {
      recipients: ["u_all", "u_mentions", "bot_1"],
      channelId: "c1",
      newSeq: 7,
    })
  })

  it("runs content-recipient phases through the dispatcher retry callback", async () => {
    mockResolveRecipients.mockImplementation((
      _db: unknown,
      _channelId: string,
      run: (phase: "channel-type", query: () => Promise<string[]>) => Promise<string[]>,
    ) => run("channel-type", async () => ["author_1"]))
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map())
    mockFindWakeCandidates.mockResolvedValue([])

    const plan = await planCommittedMessage({} as never, "msg_1")

    expect(plan.contentUserIds).toEqual(["author_1"])
  })

  it("rejects a committed message whose channel lookup resolves outside its scope", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, id: "other_channel" })

    await expect(planCommittedMessage({} as never, "msg_1"))
      .rejects.toThrow("committed message scope not found")
  })

  it("delivers content to passive readers without adding unread, mention, or wake candidates", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, type: "thread", parentChannelId: "parent" })
    mockResolveRecipients.mockResolvedValue(["author_1", "reader", "passive_bot", "u_all"])
    mockResolveNotificationRecipients.mockResolvedValue(["author_1", "u_all"])
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map([["u_all", state()]]))
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "passive_bot",
      name: "Passive",
      discriminator: "0002",
      instruction: "",
      machineId: "m2",
      runtime: "codex",
    }])
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toContain("reader")
    expect(plan.contentUserIds).not.toContain("passive_bot")
    expect(plan.unreadPlainUserIds).toEqual(["u_all"])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.mentionUserIds).toEqual([])
    expect(plan.wakeBotUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual(["u_all"])
    expect(mockResolveEligibility).toHaveBeenCalledWith({}, ["u_all"], "msg_1")
    expect(mockFindWakeCandidates).toHaveBeenCalledWith({}, expect.objectContaining({ recipients: ["u_all"] }))
  })

  it("rehydrates attachment dimensions and reply preview from committed rows", async () => {
    mockGetMessage.mockResolvedValue({ ...message, replyToId: "reply_1" })
    mockGetMessagesByIdsInScope.mockResolvedValue([messageContextRow({
      id: "reply_1",
      authorName: "Earlier",
      content: "previous message",
    })])
    mockListAttachments.mockResolvedValue([{
      id: "att_1",
      messageId: "msg_1",
      r2Key: "channel/c1/photo.png",
      targetId: "c1",
      filename: "photo.png",
      thumbnailR2Key: "thumb",
      contentType: "image/png",
      size: 1000,
      width: 1920,
      height: 1080,
    }])
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.messageEvent.message.replyTo).toMatchObject({
      id: "reply_1",
      authorName: "Earlier",
    })
    expect(plan.messageEvent.message.attachments).toEqual([
      expect.objectContaining({
        id: "att_1",
        width: 1920,
        height: 1080,
        thumbnailUrl: "/api/community/channels/c1/attachments/att_1/thumbnail",
      }),
    ])
  })

  it("keeps a reply target when @everyone collapses its stored attention row to mention", async () => {
    mockGetMessage.mockResolvedValue({
      ...message,
      content: "",
      type: "system",
      mentionType: "everyone",
      replyToId: "reply_1",
    })
    mockGetMessagesByIdsInScope.mockResolvedValue([messageContextRow({
      id: "reply_1",
      authorId: "bot_1",
      authorName: "Bot",
      authorDiscriminator: "0001",
      authorIsBot: true,
      content: "previous message",
    })])
    mockListAttention.mockResolvedValue([{ userId: "bot_1", kind: "mention" }])
    mockListAttachments.mockResolvedValue([{
      id: "att_1",
      messageId: "msg_1",
      r2Key: "channel/c1/photo.png",
      targetId: "c1",
      filename: "private-name.png",
      thumbnailR2Key: null,
      contentType: "image/png",
      size: 1000,
      width: 100,
      height: 100,
    }])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: null,
      discriminator: "0001",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
    }])

    const plan = await planCommittedMessage({} as never, "msg_1")

    expect(plan.wakeBotUserIds).toEqual(["bot_1"])
    expect(plan.unreadPlainUserIds).toEqual([])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.mentionUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual([])
    expect(plan.messageEvent.message.replyTo).toMatchObject({
      id: "reply_1",
      authorName: "Bot",
    })
  })

  it("delivers group_dm system events to bots and live timelines without human unread or push", async () => {
    mockGetMessage.mockResolvedValue({
      ...message,
      channelId: "grp12345",
      type: "system",
      content: "Created the group and added Alice, Bot",
    })
    mockGetChannel.mockResolvedValue({
      ...channel,
      id: "grp12345",
      serverId: null,
      type: "group_dm",
      name: null,
    })
    mockResolveRecipients.mockResolvedValue(["author_1", "human_peer", "bot_1"])
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["human_peer", state()],
      ["bot_1", state({ isBot: true })],
    ]))
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
    }])

    const plan = await planCommittedMessage({} as never, "msg_1")

    expect(plan.contentUserIds).toEqual(["author_1", "human_peer"])
    expect(plan.wakeBotUserIds).toEqual(["bot_1"])
    expect(plan.unreadPlainUserIds).toEqual([])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.mentionUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual([])
  })

  it("keeps forum-thread participants, mention-only attention, and parent access distinct", async () => {
    mockGetMessage.mockResolvedValue({ ...message, channelId: "t1" })
    mockGetChannel.mockResolvedValue({
      ...channel,
      id: "t1",
      type: "thread",
      parentChannelId: "forum_1",
      messageCount: 3,
    })
    mockListAttention.mockResolvedValue([{ userId: "parent_viewer", kind: "mention" }])
    mockResolveRecipients.mockResolvedValue(["author_1", "participant_1", "parent_viewer"])
    mockResolveNotificationRecipients.mockImplementation(
      (_db: unknown, _id: string, run: (phase: "thread-participants", query: () => Promise<string[]>) => Promise<string[]>) =>
        run("thread-participants", async () => ["author_1", "participant_1"]),
    )
    mockResolveEligibility.mockResolvedValue(new Map([
      ["participant_1", state()],
      ["author_1", state()],
      ["parent_viewer", state({ hasAttention: true })],
    ]))
    mockFindWakeCandidates.mockResolvedValue([])

    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "participant_1", "parent_viewer"])
    expect(plan.unreadPlainUserIds).toEqual(["participant_1"])
    expect(plan.mentionUserIds).toEqual(["parent_viewer"])
    expect(plan.pushUserIds).toEqual(["participant_1", "parent_viewer"])
    expect(plan.parentProjectionUserIds).toEqual(["author_1", "participant_1", "parent_viewer"])
    expect(mockResolveRecipients).toHaveBeenCalledTimes(1)
    expect(plan.parentProjection).toMatchObject({
      parentChannelId: "forum_1",
      channelId: "t1",
      changes: { messageCount: 3 },
    })
  })

  it("uses the resolved access snapshot for a private server channel", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "private_member"])
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["private_member", state()],
    ]))
    mockFindWakeCandidates.mockResolvedValue([])

    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "private_member"])
    expect(plan.unreadPlainUserIds).toEqual(["private_member"])
    expect(plan.pushUserIds).toEqual(["private_member"])
  })

  it("carries the same owner identity in requester realtime and canonical REST projections", async () => {
    const botCreation = { requestId: "request", requesterId: "author_1", ownerUserId: "owner", status: "pending", createdAt: message.createdAt, resolvedAt: null,
      bots: [{ itemId: "item", name: "Reviewer", machineId: "machine", machineName: "Work Mac", backendId: "codex", model: "custom/model", reasoningEffort: null, description: "Review sources", reason: "Independent review", createdBot: null }] }
    mockGetMessage.mockResolvedValue({ ...message, type: "bot_creation_request" })
    mockGetChannel.mockResolvedValue({ ...channel, type: "dm", serverId: null })
    mockResolveRecipients.mockResolvedValue(["author_1", "owner"])
    mockHydrateCreation.mockResolvedValue(new Map([[message.id, botCreation]]))
    const plan = await planCommittedMessage({} as never, message.id)
    expect(plan.messageEvent.message.botCreation).toEqual(botCreation)
    expect(plan.messageEvent.message.botCreation).not.toHaveProperty("canDecide")
    expect(mockHydrateCreation).toHaveBeenCalledWith(expect.anything(), [message.id], "author_1")
  })

  it("plans a DM from its two resolved members without server projections", async () => {
    mockGetChannel.mockResolvedValue({
      ...channel,
      serverId: null,
      type: "dm",
      parentChannelId: null,
    })
    mockResolveRecipients.mockResolvedValue(["author_1", "dm_peer"])
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["dm_peer", state()],
    ]))
    mockFindWakeCandidates.mockResolvedValue([])

    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "dm_peer"])
    expect(plan.pushUserIds).toEqual(["dm_peer"])
    expect(plan.messageEvent).not.toHaveProperty("serverId")
    expect(plan).not.toHaveProperty("parentProjection")
    expect(mockHydrateCreation).not.toHaveBeenCalled()
  })

  it("keeps a human author in content while excluding them from every side effect, and excludes bot authors from browser WS fanout", async () => {
    mockListAttention.mockResolvedValue([{ userId: "author_1", kind: "mention" }])
    mockResolveRecipients.mockResolvedValue(["author_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["author_1", state({ hasAttention: true })]]))
    mockFindWakeCandidates.mockResolvedValue([])

    const humanPlan = await planCommittedMessage({} as never, "msg_1")
    expect(humanPlan.contentUserIds).toEqual(["author_1"])
    expect(humanPlan.unreadPlainUserIds).toEqual([])
    expect(humanPlan.unreadMentionUserIds).toEqual([])
    expect(humanPlan.mentionUserIds).toEqual([])
    expect(humanPlan.wakeBotUserIds).toEqual([])
    expect(humanPlan.pushUserIds).toEqual([])
    expect(mockFindWakeCandidates).toHaveBeenCalledWith({}, {
      recipients: [],
      channelId: "c1",
      newSeq: 7,
    })

    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "author_1",
        name: "Author Bot",
        discriminator: "0003",
        instruction: "",
        machineId: "m1",
        runtime: "codex",
      },
    ])
    const botPlan = await planCommittedMessage({} as never, "msg_1")
    expect(botPlan.contentUserIds).toEqual([])
    expect(botPlan.wakeBotUserIds).toEqual([])
    expect(botPlan.pushUserIds).toEqual([])
  })

  it("produces an empty plan when the committed scope currently has no readable audience", async () => {
    mockResolveRecipients.mockResolvedValue([])
    mockListAttention.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map())
    mockFindWakeCandidates.mockResolvedValue([])

    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual([])
    expect(plan.unreadPlainUserIds).toEqual([])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.mentionUserIds).toEqual([])
    expect(plan.wakeBotUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual([])
  })

  it("filters muted, caught-up, and unread-ineligible users consistently", async () => {
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["u_all", state({ currentLevel: "nothing" })],
      ["u_mentions", state({ currentLevel: "mentions", hasAttention: false })],
      ["u_mention_only", state({ hasAttention: true, isUnread: false })],
      ["bot_1", state({ isReadable: false })],
    ]))
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.unreadPlainUserIds).toEqual([])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.unreadPassiveUserIds).toEqual(["u_all", "u_mentions"])
    expect(plan.mentionUserIds).toEqual([])
    expect(plan.wakeBotUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual([])
  })

  it("excludes readable unread muted and mention-only bots from unreadPassiveUserIds", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all", "bot_muted", "bot_mentions"])
    mockResolveNotificationRecipients.mockResolvedValue(["author_1", "u_all", "bot_muted", "bot_mentions"])
    mockFindWakeCandidates.mockResolvedValue([])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["u_all", state({ currentLevel: "nothing", isBot: false })],
      ["bot_muted", state({ currentLevel: "nothing", isBot: true })],
      ["bot_mentions", state({ currentLevel: "mentions", hasAttention: false, isBot: true })],
    ]))
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.unreadPlainUserIds).toEqual([])
    expect(plan.unreadMentionUserIds).toEqual([])
    expect(plan.unreadPassiveUserIds).toEqual(["u_all"])
    expect(plan.wakeBotUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual([])
  })

  it("accepts only an in-scope structural participant outcome", async () => {
    const plan = await planCommittedMessage(
      {} as never,
      "msg_1",
      { joinedParticipantUserIds: ["u_all"] },
    )
    expect(plan.joinedParticipantUserIds).toEqual(["u_all"])
    expect(plan.rosterRefreshUserId).toBe("u_all")
    expect(plan.communityContract).toBe(BUSINESS_SCHEMA_VERSION)
    await expect(planCommittedMessage(
      {} as never,
      "msg_1",
      { joinedParticipantUserIds: ["outside"] },
    )).rejects.toThrow("outside message scope")
  })

  it("removes a stale participant that no longer has readable access", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_mentions"])
    mockResolveNotificationRecipients.mockResolvedValue(["author_1", "u_all", "u_mentions", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["author_1", state()],
      ["u_all", state({ isReadable: false })],
      ["u_mentions", state({ hasAttention: true })],
      ["u_mention_only", state({ hasAttention: true })],
      ["bot_1", state({ isReadable: false })],
    ]))
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "u_mentions"])
    expect(plan.wakeBotUserIds).toEqual([])
    expect(plan.pushUserIds).toEqual(["u_mentions", "u_mention_only"])
  })

  it("deduplicates notification and attention candidates without consulting passive readers", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, type: "thread", parentChannelId: "parent" })
    mockResolveRecipients.mockResolvedValue(["author_1", "reader", "u_all", "u_mentions"])
    mockResolveNotificationRecipients.mockResolvedValue(["author_1", "u_all", "u_all", "u_mentions", "outside"])
    mockListAttention.mockResolvedValue([
      { userId: "author_1", kind: "mention" },
      { userId: "u_mentions", kind: "mention" },
      { userId: "u_mentions", kind: "mention" },
      { userId: "u_mention_only", kind: "mention" },
    ])
    const plan = await planCommittedMessage({} as never, "msg_1")
    expect(mockResolveEligibility).toHaveBeenCalledWith({}, ["u_all", "u_mentions", "outside", "u_mention_only"], "msg_1")
    expect(plan.contentUserIds).toEqual(["author_1", "reader", "u_all", "u_mentions"])
    expect(plan.unreadPlainUserIds).toEqual(["u_all"])
    expect(plan.unreadMentionUserIds).toEqual(["u_mentions"])
    expect(plan.mentionUserIds).toEqual(["u_mentions", "u_mention_only"])
    expect(plan.pushUserIds).toEqual(["u_all", "u_mentions", "u_mention_only"])
    expect(plan.wakeBotUserIds).toEqual([])
  })

  it.each(["text", "forum", "dm"])("reuses the content audience for %s notification planning", async (type) => {
    mockGetChannel.mockResolvedValue({ ...channel, type })
    await planCommittedMessage({} as never, "msg_1")
    expect(mockResolveRecipients).toHaveBeenCalledOnce()
    expect(mockResolveNotificationRecipients).not.toHaveBeenCalled()
  })

  it("is stable when rerun from the same committed facts", async () => {
    const first = await planCommittedMessage({} as never, "msg_1")
    const second = await planCommittedMessage({} as never, "msg_1")
    expect(second).toEqual(first)
    expect(first.operationId).toBe(await deriveCommunityDeliveryOperationId("msg_1"))
  })
})

describe("dispatchCommittedMessage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetResourceProfiles.mockImplementation(async (_db: unknown, ids: string[]) =>
      ids.map(id => ({ id, name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 })),
    )
    mockGetMessage.mockResolvedValue(message)
    mockGetChannel.mockResolvedValue(channel)
    mockGetMessagesByIdsInScope.mockResolvedValue([])
    mockGetMessageClientNonceForDelivery.mockResolvedValue("nonce_1")
    mockListAttachments.mockResolvedValue([])
    mockRelatedAttachments.mockResolvedValue([])
    mockRelatedReactions.mockResolvedValue([])
    mockListAttention.mockResolvedValue([])
    mockResolveRecipients.mockResolvedValue(["author_1"])
    mockResolveNotificationRecipients.mockImplementation(
      (db, id, run) => run("thread-participants", () => mockResolveRecipients(db, id)),
    )
    mockResolveEligibility.mockResolvedValue(new Map())
    mockFindWakeCandidates.mockResolvedValue([])
    mockListActivePushTargetsForUsers.mockImplementation(async (_db: unknown, userIds: string[]) =>
      userIds.map((userId) => ({ userId, installationId: `inst_${userId}` })),
    )
    mockSendMessageDeliveryBatch.mockResolvedValue(undefined)
    mockEnqueueQueueTasks.mockResolvedValue(undefined)
    mockResolveUnreadNoticeChannel.mockResolvedValue("/Alook#5620/general")
    mockSendDirectMachineWakes.mockResolvedValue({ attempted: true })
    mockRecordDirectWakeAudits.mockResolvedValue(undefined)
  })

  it("registers one fail-open dispatch and sends browser plus queue plans", async () => {
    const work = dispatchCommittedMessage({} as never, "msg_1")
    expect(mockWaitUntil).toHaveBeenCalledWith(work)
    await expect(work).resolves.toBeUndefined()
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledTimes(1)
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "msg_1", communityContract: BUSINESS_SCHEMA_VERSION }),
      await deriveCommunityDeliveryOperationId("msg_1"),
    )
    expect(Object.keys(mockSendMessageDeliveryBatch.mock.calls[0]![0]).sort()).toEqual([
      "communityContract", "contentUserIds", "mentionUserIds", "messageEvent", "messageId",
      "unreadMentionUserIds", "unreadPlainUserIds",
    ])
    expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([])
  })

  it("forwards parent projections in the browser delivery batch reusing the thread content audience", async () => {
    mockGetMessage.mockResolvedValue({ ...message, channelId: "t1" })
    mockGetChannel.mockResolvedValue({
      ...channel,
      id: "t1",
      type: "thread",
      parentChannelId: "forum_1",
      messageCount: 3,
    })
    mockResolveRecipients.mockResolvedValue(["author_1", "parent_viewer"])
    mockResolveNotificationRecipients.mockImplementation(
      (_db: unknown, _id: string, run: (phase: "thread-participants", query: () => Promise<string[]>) => Promise<string[]>) =>
        run("thread-participants", async () => ["author_1"]),
    )

    await dispatchCommittedMessage({} as never, "msg_1", {
      joinedParticipantUserIds: ["author_1"],
    })

    expect(mockResolveRecipients).toHaveBeenCalledTimes(1)
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        parentProjection: expect.objectContaining({
          parentChannelId: "forum_1",
          channelId: "t1",
        }),
        parentProjectionUserIds: ["author_1", "parent_viewer"],
        communityContract: BUSINESS_SCHEMA_VERSION,
        joinedParticipantUserIds: ["author_1"],
        rosterRefreshUserId: "author_1",
      }),
      await deriveCommunityDeliveryOperationId("msg_1"),
    )
    expect(Object.keys(mockSendMessageDeliveryBatch.mock.calls[0]![0]).sort()).toEqual([
      "communityContract", "contentUserIds", "joinedParticipantUserIds", "mentionUserIds",
      "messageEvent", "messageId", "parentProjection", "parentProjectionUserIds",
      "rosterRefreshUserId", "unreadMentionUserIds", "unreadPlainUserIds",
    ])
  })

  it("dispatches gated bot wakes directly to ws-do while keeping mobile-push on the queue", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all", "bot_1"])
    mockListAttention.mockResolvedValue([{ userId: "bot_1", kind: "mention" }])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["u_all", state()],
      ["bot_1", state({ hasAttention: true })],
    ]))
    mockListActivePushTargetsForUsers.mockResolvedValue([
      { userId: "u_all", installationId: "inst_u_all" },
    ])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "Own support triage",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])

    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(1)
    expect(mockSendDirectMachineWakes).toHaveBeenCalledWith("m1", [
      expect.objectContaining({
        type: "agent:wake",
        agentId: "bot_1",
        unreadNotice: expect.objectContaining({
          kind: "unread_notice",
          channel: "/Alook#5620/general",
          latestSeq: 7,
          channelId: "c1",
        }),
      }),
    ])
    expect(mockEnqueueQueueTasks).toHaveBeenCalledTimes(1)
    expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([
      { version: 1, kind: "mobile-push", messageId: "msg_1", userId: "u_all", installationId: "inst_u_all" },
    ])
    expect(mockRecordDirectWakeAudits).toHaveBeenCalledTimes(1)
  })

  it("does not reject the committed mutation when planning or transport fails", async () => {
    mockGetMessage.mockRejectedValueOnce(new Error("D1 unavailable"))
    await expect(dispatchCommittedMessage({} as never, "msg_1")).resolves.toBeUndefined()

    mockGetMessage.mockResolvedValue(message)
    mockSendMessageDeliveryBatch.mockRejectedValueOnce(new Error("ws unavailable"))
    await expect(dispatchCommittedMessage({} as never, "msg_1")).resolves.toBeUndefined()
  })

  it("logs a queue rejection while preserving fail-open dispatch", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all"])
    mockResolveEligibility.mockResolvedValue(new Map([["u_all", state()]]))
    mockListActivePushTargetsForUsers.mockResolvedValue([
      { userId: "u_all", installationId: "inst_u_all" },
    ])
    mockEnqueueQueueTasks.mockImplementation(async (tasks: Array<{ kind: string }>) => {
      if (tasks.some((task) => task.kind === "mobile-push")) {
        throw new Error("queue unavailable")
      }
    })

    await expect(dispatchCommittedMessage({} as never, "msg_1")).resolves.toBeUndefined()

    expect(mockLogWarn).toHaveBeenCalledWith("committed_message_push_queue_delivery_failed", {
      messageId: "msg_1",
      err: "Error: queue unavailable",
    })
  })

  it("logs a bot-wake fallback queue rejection while preserving fail-open dispatch", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["bot_1", state()]]))
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])
    mockSendDirectMachineWakes.mockRejectedValueOnce(new Error("ws-do 503"))
    mockEnqueueQueueTasks.mockImplementation(async (tasks: Array<{ kind: string }>) => {
      if (tasks.some((task) => task.kind === "bot-wake")) {
        throw new Error("wake queue unavailable")
      }
    })

    await expect(dispatchCommittedMessage({} as never, "msg_1")).resolves.toBeUndefined()

    expect(mockLogWarn).toHaveBeenCalledWith("committed_message_direct_wake_fallback", expect.objectContaining({
      messageId: "msg_1",
      machineId: "m1",
      botCount: 1,
    }))
    expect(mockLogWarn).toHaveBeenCalledWith("committed_message_wake_queue_delivery_failed", {
      messageId: "msg_1",
      err: "Error: wake queue unavailable",
    })
    expect(mockRecordDirectWakeAudits).not.toHaveBeenCalled()
  })

  it("batches multiple bots on the same machine into one direct ws-do wake call and resolves channel ref once", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1", "bot_2"])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["bot_1", state()],
      ["bot_2", state()],
    ]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "bot_1",
        name: "Bot1",
        discriminator: "0001",
        ownerUserId: "owner_1",
        instruction: "",
        machineId: "m1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot_2",
        name: "Bot2",
        discriminator: "0002",
        ownerUserId: "owner_1",
        instruction: "",
        machineId: "m1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 2,
      },
    ])

    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1)
    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(1)
    expect(mockSendDirectMachineWakes).toHaveBeenCalledWith("m1", [
      expect.objectContaining({ type: "agent:wake", agentId: "bot_1" }),
      expect.objectContaining({ type: "agent:wake", agentId: "bot_2" }),
    ])
    expect(mockEnqueueQueueTasks).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ kind: "bot-wake" })]),
    )
  })

  it("does not fall back to alook-queue when a machine is offline (attempted: false)", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["bot_1", state()]]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])
    mockSendDirectMachineWakes.mockResolvedValueOnce({ attempted: false })

    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(1)
    expect(mockEnqueueQueueTasks).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ kind: "bot-wake" })]),
    )
  })

  it("isolates per-machine direct failure to fallback only that machine's bots without re-enqueuing succeeded machines", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_ok", "bot_fail_1", "bot_fail_2"])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["bot_ok", state()],
      ["bot_fail_1", state()],
      ["bot_fail_2", state()],
    ]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "bot_ok",
        name: "OkBot",
        discriminator: "0001",
        ownerUserId: "owner_1",
        instruction: "",
        machineId: "m_ok",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 0,
      },
      {
        botUserId: "bot_fail_1",
        name: "FailBot1",
        discriminator: "0002",
        ownerUserId: "owner_2",
        instruction: "",
        machineId: "m_fail",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 0,
      },
      {
        botUserId: "bot_fail_2",
        name: "FailBot2",
        discriminator: "0003",
        ownerUserId: "owner_2",
        instruction: "",
        machineId: "m_fail",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 0,
      },
    ])
    mockSendDirectMachineWakes.mockImplementation(async (machineId: string) => {
      if (machineId === "m_fail") throw new Error("sendWakeBatchToMachine: ws-do route returned 400")
      return { attempted: true }
    })

    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(2)
    expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([
      { version: 1, kind: "bot-wake", messageId: "msg_1", botUserId: "bot_fail_1" },
      { version: 1, kind: "bot-wake", messageId: "msg_1", botUserId: "bot_fail_2" },
    ])
    expect(mockRecordDirectWakeAudits).toHaveBeenCalledTimes(1)
    expect(mockRecordDirectWakeAudits).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ botUserId: "bot_ok" }),
    ], expect.any(Map))
  })

  it("schedules wake trigger audit in waitUntil without blocking direct wake completion", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["bot_1", state()]]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])

    let releaseAudit!: () => void
    mockRecordDirectWakeAudits.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseAudit = resolve }),
    )

    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(1)
    expect(mockRecordDirectWakeAudits).toHaveBeenCalledTimes(1)
    expect(mockWaitUntil.mock.calls.length).toBeGreaterThanOrEqual(2)
    releaseAudit()
  })

  it("falls back to alook-queue when channel ref lookup transiently fails and skips when permanently unresolvable", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["bot_1", state()]]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])

    mockResolveUnreadNoticeChannel.mockRejectedValueOnce(new Error("D1 transient"))
    await dispatchCommittedMessage({} as never, "msg_1")
    expect(mockSendDirectMachineWakes).not.toHaveBeenCalled()
    expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([
      { version: 1, kind: "bot-wake", messageId: "msg_1", botUserId: "bot_1" },
    ])

    vi.clearAllMocks()
    mockGetMessage.mockResolvedValue(message)
    mockGetChannel.mockResolvedValue(channel)
    mockGetMessagesByIdsInScope.mockResolvedValue([])
    mockGetMessageClientNonceForDelivery.mockResolvedValue("nonce_1")
    mockListAttachments.mockResolvedValue([])
    mockListAttention.mockResolvedValue([])
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([["bot_1", state()]]))
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])
    mockGetResourceProfiles.mockResolvedValue([{ id: "author_1", name: "Author", discriminator: "0001", avatar: null, avatarVersion: 0 }])
    mockSendMessageDeliveryBatch.mockResolvedValue(undefined)
    mockResolveUnreadNoticeChannel.mockResolvedValueOnce(null)

    await dispatchCommittedMessage({} as never, "msg_1")
    expect(mockSendDirectMachineWakes).not.toHaveBeenCalled()
    expect(mockEnqueueQueueTasks).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ kind: "bot-wake" })]),
    )
  })

  it("dispatches browser, mobile push, and direct bot wakes concurrently", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["u_all", state()],
      ["bot_1", state()],
    ]))
    mockListActivePushTargetsForUsers.mockResolvedValue([
      { userId: "u_all", installationId: "inst_u_all" },
    ])
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])
    await dispatchCommittedMessage({} as never, "msg_1")

    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledOnce()
    expect(mockSendDirectMachineWakes).toHaveBeenCalledOnce()
    expect(mockEnqueueQueueTasks).toHaveBeenCalledTimes(1)
    expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([
      { version: 1, kind: "mobile-push", messageId: "msg_1", userId: "u_all", installationId: "inst_u_all" },
    ])
  })

  it("dispatches direct bot-wake without waiting for reply hydration, profile hydration, or push device lookups", async () => {
    mockGetMessage.mockResolvedValue({ ...message, replyToId: "reply_1" })
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all", "bot_1"])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["u_all", state()],
      ["bot_1", state()],
    ]))
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])

    let releaseReply!: (rows: unknown[]) => void
    let releaseProfiles!: (rows: unknown[]) => void
    let releasePushTargets!: (rows: Array<{ userId: string; installationId: string }>) => void
    mockGetMessagesByIdsInScope.mockImplementation(
      () => new Promise((resolve) => { releaseReply = resolve }),
    )
    mockGetResourceProfiles.mockImplementation(
      () => new Promise((resolve) => { releaseProfiles = resolve }),
    )
    mockListActivePushTargetsForUsers.mockImplementation(
      () => new Promise((resolve) => { releasePushTargets = resolve }),
    )

    const work = dispatchCommittedMessage({} as never, "msg_1")

    await vi.waitFor(() => {
      expect(mockSendDirectMachineWakes).toHaveBeenCalledWith("m1", [
        expect.objectContaining({ type: "agent:wake", agentId: "bot_1" }),
      ])
    })
    expect(mockSendMessageDeliveryBatch).not.toHaveBeenCalled()
    expect(mockEnqueueQueueTasks).not.toHaveBeenCalled()

    releasePushTargets([{ userId: "u_all", installationId: "inst_u_all" }])
    await vi.waitFor(() => {
      expect(mockEnqueueQueueTasks).toHaveBeenCalledWith([
        { version: 1, kind: "mobile-push", messageId: "msg_1", userId: "u_all", installationId: "inst_u_all" },
      ])
    })
    expect(mockSendMessageDeliveryBatch).not.toHaveBeenCalled()

    releaseReply([messageContextRow({ id: "reply_1" })])
    await vi.waitFor(() => {
      expect(mockGetResourceProfiles).toHaveBeenCalledTimes(1)
    })
    releaseProfiles([
      { id: "author_1", name: "Author", discriminator: "0001", avatar: null, avatarVersion: 0 },
      { id: "human_1", name: "Human", discriminator: "1234", avatar: null, avatarVersion: 0 },
    ])

    await expect(work).resolves.toBeUndefined()
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledOnce()
  })

  it("starts non-DM wake ChannelRef lookup in parallel with audience resolution using preloaded core.channel", async () => {
    mockResolveRecipients.mockResolvedValue(["author_1", "u_all", "bot_1"])
    mockListActivePushTargetsForUsers.mockResolvedValue([])
    let releaseEligibility!: (map: Map<string, ReturnType<typeof state>>) => void
    mockResolveEligibility.mockImplementationOnce(
      () => new Promise((resolve) => { releaseEligibility = resolve }),
    )
    mockFindWakeCandidates.mockResolvedValue([{
      botUserId: "bot_1",
      name: "Bot",
      discriminator: "0001",
      ownerUserId: "owner_1",
      instruction: "",
      machineId: "m1",
      runtime: "codex",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
    }])

    const work = dispatchCommittedMessage({} as never, "msg_1")

    await vi.waitFor(() => {
      expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1)
    })
    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledWith(
      expect.anything(),
      { channelId: channel.id, channel },
    )
    expect(mockSendDirectMachineWakes).not.toHaveBeenCalled()

    releaseEligibility(new Map([
      ["u_all", state()],
      ["bot_1", { ...state(), isBot: true }],
    ]))
    await work
    expect(mockSendDirectMachineWakes).toHaveBeenCalledTimes(1)
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        contentUserIds: ["author_1", "u_all"],
        unreadPlainUserIds: ["u_all"],
      }),
      expect.any(String),
    )
  })

  it("excludes unbound isBot recipients from browser WS fanout while preserving rosterRefreshUserId for bot-joined threads", async () => {
    const threadChannel = { ...channel, id: "t1", type: "thread", parentChannelId: "forum_1" }
    mockGetMessage.mockResolvedValue({ ...message, channelId: "t1" })
    mockGetChannel.mockResolvedValue(threadChannel)
    let releaseContent!: (ids: string[]) => void
    let releaseNotify!: (ids: string[]) => void
    mockResolveRecipients.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => { releaseContent = resolve }),
    )
    mockResolveNotificationRecipients.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => { releaseNotify = resolve }),
    )
    mockResolveEligibility.mockResolvedValue(new Map([
      ["human_reader", state()],
      ["unbound_bot", { ...state(), isBot: true }],
    ]))
    mockFindWakeCandidates.mockResolvedValue([])
    mockListActivePushTargetsForUsers.mockResolvedValue([])

    const work = dispatchCommittedMessage({} as never, "msg_1", {
      joinedParticipantUserIds: ["unbound_bot"],
    })

    await vi.waitFor(() => {
      expect(mockResolveRecipients).toHaveBeenCalledWith(expect.anything(), "t1", expect.any(Function), threadChannel)
      expect(mockResolveNotificationRecipients).toHaveBeenCalledWith(expect.anything(), "t1", expect.any(Function), threadChannel)
    })
    releaseContent(["author_1", "human_reader", "unbound_bot"])
    releaseNotify(["author_1", "human_reader", "unbound_bot"])
    await work

    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        contentUserIds: ["author_1", "human_reader"],
        unreadPlainUserIds: ["human_reader"],
        joinedParticipantUserIds: [],
        rosterRefreshUserId: "unbound_bot",
        parentProjectionUserIds: ["author_1", "human_reader"],
      }),
      expect.any(String),
    )
  })

  it("buildLocalMachineWakeCommands emits agent:wake only for eligible bots on verifiedLocalMachineId", async () => {
    mockGetMessage.mockResolvedValue(message)
    mockGetChannel.mockResolvedValue({ id: "c1", type: "text", serverId: "srv_1", name: "general", parentChannelId: null })
    mockListAttention.mockResolvedValue([{ userId: "bot_local" }])
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_local", "bot_muted", "bot_remote"])
    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "bot_local",
        name: "LocalBot",
        discriminator: "0001",
        ownerUserId: "author_1",
        machineId: "cm_same",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot_muted",
        name: "MutedBot",
        discriminator: "0002",
        ownerUserId: "author_1",
        machineId: "cm_same",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot_remote",
        name: "RemoteBot",
        discriminator: "0003",
        ownerUserId: "author_1",
        machineId: "cm_other",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["bot_local", { isReadable: true, isUnread: true, currentLevel: "all", hasAttention: true, isBot: true }],
      ["bot_muted", { isReadable: true, isUnread: true, currentLevel: "none", hasAttention: false, isBot: true }],
    ]))
    mockResolveUnreadNoticeChannel.mockResolvedValue("/srv#0001/general")

    const wakes = await buildLocalMachineWakeCommands({} as never, "msg_1", "cm_same")
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      type: "agent:wake",
      agentId: "bot_local",
      unreadNotice: {
        kind: "unread_notice",
        channel: "/srv#0001/general",
        latestSeq: 7,
        channelId: "c1",
      },
    })
    // Remote machine bot was filtered out before eligibility lookup.
    expect(mockResolveEligibility).toHaveBeenCalledWith(expect.anything(), ["bot_local", "bot_muted"], "msg_1")
  })

  it("buildLocalMachineWakeCommands reuses in-flight dispatchCommittedMessage reads on the same db", async () => {
    const requestDb = {} as never
    mockGetMessage.mockResolvedValue(message)
    mockGetChannel.mockResolvedValue({ id: "c1", type: "text", serverId: "srv_1", name: "general", parentChannelId: null })
    mockListAttention.mockResolvedValue([{ userId: "bot_local" }])
    mockResolveRecipients.mockResolvedValue(["author_1", "bot_local", "bot_remote"])
    mockFindWakeCandidates.mockResolvedValue([
      {
        botUserId: "bot_local",
        name: "LocalBot",
        discriminator: "0001",
        ownerUserId: "author_1",
        machineId: "cm_same",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot_remote",
        name: "RemoteBot",
        discriminator: "0003",
        ownerUserId: "author_1",
        machineId: "cm_other",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    mockResolveEligibility.mockResolvedValue(new Map([
      ["bot_local", { isReadable: true, isUnread: true, currentLevel: "all", hasAttention: true, isBot: true }],
      ["bot_remote", { isReadable: true, isUnread: true, currentLevel: "all", hasAttention: false, isBot: true }],
    ]))
    mockResolveUnreadNoticeChannel.mockResolvedValue("/srv#0001/general")

    const dispatchWork = dispatchCommittedMessage(requestDb, "msg_1")
    const wakes = await buildLocalMachineWakeCommands(requestDb, "msg_1", "cm_same")
    await dispatchWork

    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      type: "agent:wake",
      agentId: "bot_local",
      unreadNotice: {
        kind: "unread_notice",
        channel: "/srv#0001/general",
        latestSeq: 7,
        channelId: "c1",
      },
    })
    // Every query in the shared core/audience/ref pipeline runs exactly once across
    // dispatchCommittedMessage + buildLocalMachineWakeCommands.
    expect(mockGetMessage).toHaveBeenCalledTimes(1)
    expect(mockGetChannel).toHaveBeenCalledTimes(1)
    expect(mockListAttention).toHaveBeenCalledTimes(1)
    expect(mockResolveRecipients).toHaveBeenCalledTimes(1)
    expect(mockFindWakeCandidates).toHaveBeenCalledTimes(1)
    expect(mockResolveEligibility).toHaveBeenCalledTimes(1)
    expect(mockResolveUnreadNoticeChannel).toHaveBeenCalledTimes(1)
  })

  it("reuses committed message, channel, attachments, clientNonce, and authorResourceProfile to skip redundant D1 reads", async () => {
    await dispatchCommittedMessage({} as never, "msg_1")
    const fallbackCall = mockSendMessageDeliveryBatch.mock.calls[0]!
    vi.clearAllMocks()

    let releaseAttention!: (rows: unknown[]) => void
    mockListAttention.mockImplementationOnce(
      () => new Promise((resolve) => { releaseAttention = resolve }),
    )
    mockResolveRecipients.mockResolvedValueOnce(["author_1"])

    const authorResourceProfile = {
      id: "author_1",
      name: "Alice",
      discriminator: "0042",
      avatar: null,
      avatarVersion: 0,
    }
    const work = dispatchCommittedMessage({} as never, "msg_1", {}, {
      message: message as never,
      channel: channel as never,
      attachments: [],
      clientNonce: "nonce_1",
      authorResourceProfile,
    })

    await vi.waitFor(() => expect(mockResolveRecipients).toHaveBeenCalledTimes(1))
    releaseAttention([])
    await work

    expect(mockGetMessage).not.toHaveBeenCalled()
    expect(mockGetChannel).not.toHaveBeenCalled()
    expect(mockListAttachments).not.toHaveBeenCalled()
    expect(mockGetMessageClientNonceForDelivery).not.toHaveBeenCalled()
    expect(mockGetResourceProfiles).not.toHaveBeenCalled()
    expect(mockListAttention).toHaveBeenCalledTimes(1)
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledTimes(1)
    expect(mockSendMessageDeliveryBatch.mock.calls[0]).toEqual(fallbackCall)
  })

  it("falls back to D1 when committed context has mismatched message or channel IDs or omits fields", async () => {
    await dispatchCommittedMessage({} as never, "msg_1", {}, {
      message: { ...message, id: "other_msg" } as never,
      channel: { ...channel, id: "other_channel" } as never,
    })

    expect(mockGetMessage).toHaveBeenCalledWith(expect.anything(), "msg_1")
    expect(mockGetChannel).toHaveBeenCalledWith(expect.anything(), "c1")
    expect(mockListAttachments).toHaveBeenCalledWith(expect.anything(), "msg_1")
    expect(mockGetMessageClientNonceForDelivery).toHaveBeenCalledWith(expect.anything(), "msg_1")
    expect(mockSendMessageDeliveryBatch).toHaveBeenCalledTimes(1)
  })

})

import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  MAX_CHANNEL_TOPIC_LENGTH,
  MAX_FORUM_TAG_LENGTH,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import {
  createRouteRequester,
  makeHumanSession,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockCheckRateLimit = vi.fn()
const mockResolveTargetForMember = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>(
    "../../services/resolve-ref",
  )
  return {
    ...actual,
    resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args),
  }
})

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: { findActiveAgentRunnerKeyByBearer: vi.fn() },
  user: { getUserInternal: vi.fn(), getUsersByIds: vi.fn() },
  communityBot: { getBotBinding: vi.fn(), getBotOwnedBy: vi.fn() },
  communityServer: { getServer: vi.fn(), resolveServerByNameForMember: vi.fn() },
  communityCategory: { getCategory: vi.fn(), listCategoriesByServer: vi.fn() },
  communityMember: {
    getMember: vi.fn(),
    getMembersByUserIds: vi.fn(),
    findRestrictedBotsForPrivateChannelAdd: vi.fn(),
    listMemberUserIds: vi.fn(),
    listOwnerBotsInPrivateChannel: vi.fn(async () => []),
  },
  communityDm: { getDMPeer: vi.fn() },
  communityFriendship: { isBlocked: vi.fn() },
  communityChannel: {
    getChannel: vi.fn(),
    getChannelType: vi.fn(),
    updateChannel: vi.fn(),
    resolveChannelAccessContext: vi.fn(),
    getMessageSurfaceAccessContext: vi.fn(),
    getDirectChildThreadsByIds: vi.fn(),
    isChannelMember: vi.fn(),
    clearChannelPermissionOverride: vi.fn(),
    deleteChannelMemberAndChildParticipants: vi.fn(),
    createChannelMember: vi.fn(),
    listServerChannelPermissionStates: vi.fn(),
  },
  communityMessage: {
    getMessage: vi.fn(),
    getMessageByChannelAndSeq: vi.fn(),
  },
  communityPin: { pinMessage: vi.fn() },
  communityThread: { listParticipantsForChannels: vi.fn() },
  communityIdempotency: { get: vi.fn(), put: vi.fn() },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const req = createRouteRequester(app, "channels-err-secret", { token: "tok_ch_err" })

async function expectErrorCode(
  res: Response,
  status: number,
  expectedCode: string,
  expectedParams?: Record<string, unknown>,
) {
  expect(res.status).toBe(status)
  const json = (await res.json()) as {
    code?: string
    params?: Record<string, unknown>
    error?: string | { domainCode?: string; code?: string; params?: Record<string, unknown> }
  }
  const actualCode =
    json.code ?? (typeof json.error === "object" ? json.error?.domainCode ?? json.error?.code : undefined)
  expect(actualCode).toBe(expectedCode)
  if (expectedParams) {
    const actualParams = json.params ?? (typeof json.error === "object" ? json.error?.params : undefined)
    expect(actualParams).toEqual(expectedParams)
  }
}

function setAccess(
  channel: Record<string, unknown>,
  opts: {
    role?: string
    isPrivate?: boolean
    anchor?: Record<string, unknown>
    canWrite?: boolean
    canManage?: boolean
  } = {},
) {
  const fullChannel = {
    id: "ch_1",
    serverId: "srv_1",
    type: "text",
    name: "general",
    categoryId: null,
    parentChannelId: null,
    parentMessageId: null,
    creatorId: "human_1",
    archived: 0,
    postingPolicy: "everyone",
    botDefaultPermission: "write",
    defaultNotificationLevel: null,
    ...channel,
  }
  const anchor = opts.anchor ? { ...fullChannel, ...opts.anchor } : fullChannel
  q.communityChannel.getChannel.mockResolvedValue(fullChannel)
  q.communityMember.getMember.mockResolvedValue({
    id: "mem_1",
    userId: "human_1",
    role: opts.role ?? "owner",
  })
  q.communityChannel.resolveChannelAccessContext.mockResolvedValue({
    channel: fullChannel,
    anchor,
    member: { id: "mem_1", userId: "human_1", role: opts.role ?? "owner" },
    isPrivate: opts.isPrivate ?? false,
    isChannelMember: true,
    isCreator: fullChannel.creatorId === "human_1",
    canManage: opts.canManage ?? true,
    canWrite: opts.canWrite ?? true,
    writeBlockedReason: null,
  })
  q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(undefined)
}

describe("community/channels coded 4xx error responses", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ userId: "human_1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityFriendship.isBlocked.mockResolvedValue(false)
    q.communityChannel.isChannelMember.mockResolvedValue(false)
    setAccess({})
  })

  it("emits coded 4xx errors for access/pins, upload rate limits, create, and batch", async () => {
    setAccess({ creatorId: "other_user" }, { role: "member" })
    await expectErrorCode(
      await req.human("PUT", "/api/community/channels/ch_1/permissions/u_2", {
        body: { permission: "write" },
      }),
      403,
      "admin_permission_required",
    )

    setAccess({ type: "text" }, { role: "owner", isPrivate: true })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("PUT", "/api/community/channels/ch_1/permissions/u_2", {
        body: { permission: "write" },
      }),
      404,
      "not_server_member",
    )

    q.communityChannel.isChannelMember.mockResolvedValueOnce(false)
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "u_2", role: "member", userIsBot: 0 },
    ])
    await expectErrorCode(
      await req.human("PUT", "/api/community/channels/ch_1/permissions/u_2", {
        body: { permission: "write" },
      }),
      400,
      "user_lacks_private_channel_access",
    )

    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "u_2", role: "member", userIsBot: 0 },
    ])
    q.communityChannel.clearChannelPermissionOverride.mockResolvedValueOnce({
      removed: false,
      removedFollows: [],
      removedMarks: [],
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/permissions/u_2"),
      404,
      "permission_override_not_found",
    )

    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "u_2", role: "member", userIsBot: 0 },
    ])
    q.communityChannel.clearChannelPermissionOverride.mockResolvedValueOnce({
      removed: false,
      removedFollows: [],
      removedMarks: [],
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/posters/u_2"),
      404,
      "poster_grant_not_found",
    )

    setAccess({ serverId: null, type: "group_dm" })
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/permissions"),
      400,
      "server_channel_only",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/posters"),
      400,
      "server_channel_only",
    )

    setAccess({})
    await expectErrorCode(
      await req.human("PUT", "/api/community/channels/ch_1/permissions/u_2", {
        body: { permission: "bad" },
      }),
      400,
      "invalid_channel_permission",
    )

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/pins", {
        body: { messageId: "msg_404" },
      }),
      404,
      "message_not_found",
    )

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 12 })
    await expectErrorCode(
      await req.bot("POST", "/api/community/channels/ch_1/attachments?target=%2Falpha%230001%2Fall"),
      429,
      "rate_limited",
    )

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 9 })
    await expectErrorCode(
      await req.bot("POST", "/api/community/channels/ch_1/attachments"),
      429,
      "rate_limited",
    )

    await expectErrorCode(
      await req.human("POST", "/api/community/channels", { body: { type: "text", name: "news" } }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/channels", { body: { type: "thread", name: "side" } }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/channels", { body: { type: "voice" } }),
      400,
      "invalid_channel_type",
    )

    await expectErrorCode(
      await req.human("POST", "/api/community/channels/participants/batch", {
        rawBody: "{bad",
        headers: { "Content-Type": "application/json" },
      }),
      400,
      "invalid_request",
    )

    q.communityChannel.getDirectChildThreadsByIds.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/participants/batch", {
        body: { parentChannelId: "ch_1", channelIds: [], limitPerChannel: 99 },
      }),
      400,
      "invalid_request",
    )
  })

  it("emits coded 4xx errors for channel item PATCH, DELETE, presence, read, and threads", async () => {
    setAccess({ type: "text", parentChannelId: null })
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "ch_1" })
    await expectErrorCode(
      await req.bot(
        "PATCH",
        "/api/community/channels/resolve?ref=%2Falpha%230001%2Fgeneral%2F%235",
        { body: { name: "renamed" } },
      ),
      400,
      "only_side_threads_renameable",
    )

    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        rawBody: "[]",
        headers: { "Content-Type": "application/json" },
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: { name: 123 } }),
      400,
      "invalid_channel_name",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: { topic: 123 } }),
      400,
      "invalid_channel_topic",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { topic: "t".repeat(MAX_CHANNEL_TOPIC_LENGTH + 1) },
      }),
      400,
      "channel_topic_too_long",
      { max: MAX_CHANNEL_TOPIC_LENGTH },
    )

    setAccess({ creatorId: "other_user" }, { role: "member", canManage: true })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: { categoryId: "cat_1" } }),
      403,
      "admin_permission_required",
    )

    setAccess({}, { role: "owner", isPrivate: false })
    q.communityCategory.getCategory.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { categoryId: "cat_missing" },
      }),
      404,
      "category_not_found",
    )

    q.communityCategory.getCategory.mockResolvedValueOnce({
      id: "cat_priv",
      serverId: "srv_1",
      private: 1,
    })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: { categoryId: "cat_priv" } }),
      400,
      "channel_privacy_boundary",
    )

    setAccess({ type: "thread", parentChannelId: "ch_parent" })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { postingPolicy: "everyone" },
      }),
      400,
      "top_level_server_channel_only",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { botDefaultPermission: "read" },
      }),
      400,
      "top_level_server_channel_only",
    )

    setAccess({}, { role: "owner" })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { postingPolicy: "invalid" },
      }),
      400,
      "invalid_posting_policy",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { botDefaultPermission: "invalid" },
      }),
      400,
      "invalid_channel_permission",
    )

    setAccess({ creatorId: "other_user" }, { role: "member", canManage: true })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { postingPolicy: "admins_only" },
      }),
      403,
      "admin_permission_required",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { botDefaultPermission: "none" },
      }),
      403,
      "admin_permission_required",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", {
        body: { defaultNotificationLevel: "mentions" },
      }),
      403,
      "admin_permission_required",
    )

    setAccess({}, { role: "owner" })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: {} }),
      400,
      "no_changes_provided",
    )

    q.communityChannel.updateChannel.mockRejectedValueOnce(new Error("UNIQUE constraint failed"))
    await expectErrorCode(
      await req.human("PATCH", "/api/community/channels/ch_1", { body: { name: "general" } }),
      409,
      "channel_name_exists",
    )

    setAccess({ type: "thread", parentChannelId: "dm_1", serverId: null })
    q.communityChannel.getChannelType.mockResolvedValue("dm")
    q.communityDm.getDMPeer.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1"),
      403,
      "forbidden",
    )

    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "bot_1" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: 1 })
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1"),
      403,
      "blocked",
    )

    setAccess({ type: "dm", serverId: null })
    q.communityDm.getDMPeer.mockResolvedValue(null)
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/presence"),
      403,
      "forbidden",
    )

    q.communityDm.getDMPeer.mockResolvedValue({ otherUserId: "u_2" })
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/presence"),
      403,
      "blocked",
    )

    setAccess({ id: "ch_1", type: "text" })
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_other",
      channelId: "ch_other",
      createdAt: "2027-01-01T00:00:00.000Z",
      seq: 1,
    })
    await expectErrorCode(
      await req.human("PUT", "/api/community/channels/ch_1/read", {
        body: { lastReadMessageId: "msg_other" },
      }),
      400,
      "message_not_in_channel",
    )

    setAccess({ id: "ch_forum", type: "forum" })
    await expectErrorCode(
      await req.human(
        "GET",
        `/api/community/channels/ch_forum/threads?tag=${"t".repeat(MAX_FORUM_TAG_LENGTH + 1)}`,
      ),
      400,
      "forum_tag_too_long",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_forum/threads?order=bad"),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_forum/threads?include=bogus"),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_forum/threads?order=createdAt&archived=true"),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_forum/threads?order=createdAt&cursor=bad"),
      400,
      "invalid_cursor",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_forum/threads?cursor=bad"),
      400,
      "invalid_cursor",
    )
  })

  it("emits coded 4xx errors for channel members, participants, and messages routes", async () => {
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "dm", channelId: "dm_1" })
    await expectErrorCode(
      await req.bot("GET", "/api/community/channels/resolve/members?ref=%2Falpha%230001%2Fall"),
      400,
      "dm_ref_unsupported",
    )

    setAccess({ type: "group_dm", serverId: null })
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: { userIds: [] } }),
      400,
      "invalid_request",
    )

    setAccess({ type: "thread", parentChannelId: "ch_parent" })
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: { userId: "u_2" } }),
      400,
      "thread_members_inherited",
    )
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/members/u_2"),
      400,
      "thread_members_inherited",
    )

    setAccess({ type: "text" }, { isPrivate: false })
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: { userId: "u_2" } }),
      400,
      "channel_not_private",
    )
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/members/human_1"),
      400,
      "public_channel_cannot_leave",
    )

    setAccess({ type: "text" }, { isPrivate: true })
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: {} }),
      400,
      "invalid_request",
    )

    q.communityMember.getMember.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: { userId: "u_2" } }),
      400,
      "not_server_member",
    )

    q.communityMember.getMember.mockResolvedValueOnce({
      id: "mem_2",
      userId: "bot_2",
      role: "member",
    })
    q.communityMember.findRestrictedBotsForPrivateChannelAdd.mockResolvedValueOnce(new Set(["bot_2"]))
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/members", { body: { userId: "bot_2" } }),
      403,
      "bot_private_channel_restricted",
    )

    setAccess({ type: "group_dm", serverId: null, creatorId: "u_owner" })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/members/u_owner"),
      400,
      "cannot_remove_group_owner",
    )

    setAccess({ type: "text", creatorId: "u_creator" }, { isPrivate: true })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/members/u_creator"),
      400,
      "cannot_remove_channel_creator",
    )

    setAccess({ type: "text", creatorId: "human_1" }, { isPrivate: true })
    q.communityChannel.deleteChannelMemberAndChildParticipants.mockResolvedValueOnce({
      status: "not-found",
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/members/u_missing"),
      404,
      "member_not_found",
    )

    setAccess({ type: "thread", parentChannelId: null })
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/participants", { body: {} }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/ch_1/participants", {
        body: { userId: "u_2" },
      }),
      400,
      "thread_missing_parent",
    )

    setAccess({ type: "text" })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/channels/ch_1/participants/human_1"),
      400,
      "not_a_thread",
    )

    await expectErrorCode(
      await req.human("GET", "/api/community/channels/resolve/messages"),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages?entry=0"),
      400,
      "invalid_request",
    )

    const contractHeaders = {
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION),
    }
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages?before=bad-cursor", {
        headers: contractHeaders,
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages?tag=%20", {
        headers: contractHeaders,
      }),
      400,
      "forum_tag_required",
    )
    await expectErrorCode(
      await req.human(
        "GET",
        `/api/community/channels/ch_1/messages?tag=${"x".repeat(MAX_FORUM_TAG_LENGTH + 1)}`,
        { headers: contractHeaders },
      ),
      400,
      "forum_tag_too_long",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages?entry=1&newAfterSeq=nope", {
        headers: contractHeaders,
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/channels/resolve/messages", {
        body: { content: "hi" },
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages/seq/abc"),
      400,
      "invalid_seq",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/resolve/messages/seq/1"),
      400,
      "invalid_request",
    )

    q.communityMessage.getMessageByChannelAndSeq.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("GET", "/api/community/channels/ch_1/messages/seq/99"),
      404,
      "message_not_found",
    )
  })
})

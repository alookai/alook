import {
  AGENT_EVENT_PROMPT_MAX_LENGTH,
  FORUM_SIDEBAR_ACTIVE_WITHIN,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_INVITE_EXPIRY_DAYS,
  MAX_INVITE_MAX_USES,
  MAX_SERVER_BAN_REASON_LENGTH,
  MAX_SERVER_DESCRIPTION_LENGTH,
  MAX_SERVER_NAME_LENGTH,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockHandleServerIconUpload = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("../../services/server-icon-upload", () => ({
  handleServerIconUpload: (...args: unknown[]) => mockHandleServerIconUpload(...args),
}))
vi.mock("../../services/media-cleanup", async () => {
  const actual = await vi.importActual<typeof import("../../services/media-cleanup")>(
    "../../services/media-cleanup",
  )
  return { ...actual, deleteCommunityMediaObjects: vi.fn(async () => undefined) }
})

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: { findActiveAgentRunnerKeyByBearer: vi.fn(), getBotPresenceStates: vi.fn() },
  user: { getUserInternal: vi.fn(), getUsersByIds: vi.fn(), getUsersByIdsInternal: vi.fn() },
  communityBot: { getBotBinding: vi.fn(), getBotOwnedBy: vi.fn(), getBotWakeContext: vi.fn() },
  communityServer: {
    getServer: vi.fn(),
    updateServer: vi.fn(),
    updateServerIconIfCurrent: vi.fn(),
    resolveServerByNameForMember: vi.fn(),
    transferServerOwnership: vi.fn(),
  },
  communityPartnerThemePack: { getPartnerThemePackById: vi.fn() },
  communityMember: {
    getMember: vi.fn(),
    getMemberById: vi.fn(),
    getMembersByUserIds: vi.fn(),
    listMemberUserIds: vi.fn(),
    listOwnerBotsInServer: vi.fn(),
    removeMemberAndOwnerBots: vi.fn(),
    updateRole: vi.fn(),
    searchMembers: vi.fn(),
    listMembersPaginated: vi.fn(),
    countMembers: vi.fn(),
  },
  communityCategory: {
    countServerCategories: vi.fn(),
    createCategory: vi.fn(),
    getCategory: vi.fn(),
    updateCategory: vi.fn(),
    hasChannels: vi.fn(),
    deleteCategory: vi.fn(),
    getCategoriesByIds: vi.fn(),
    reorderCategories: vi.fn(),
    listCategoriesByServer: vi.fn(),
  },
  communityChannel: {
    listServerChannels: vi.fn(),
    listServerChannelsForViewer: vi.fn(),
    getServerRootChannelsByIds: vi.fn(),
    reorderChannels: vi.fn(),
  },
  communityInvite: { createInvite: vi.fn() },
  communityBan: { banUserFromServer: vi.fn(), unbanUserFromServer: vi.fn() },
  communityUserProfile: { resolveHiddenBotIds: vi.fn(async () => new Set<string>()) },
  communityIdempotency: { get: vi.fn(), put: vi.fn() },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const req = createRouteRequester(app, "servers-err-secret", { token: "tok_srv_err" })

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

describe("community/servers coded 4xx error responses", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ userId: "human_1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "user_2", isBot: true, ownerUserId: "human_1" },
    ])
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityServer.getServer.mockResolvedValue({
      id: "srv_1",
      name: "alpha",
      discriminator: "0001",
      ownerId: "human_1",
      theme: null,
      icon: null,
      defaultNotificationLevel: "all",
    })
    q.communityMember.getMember.mockResolvedValue({
      id: "mem_1",
      userId: "human_1",
      role: "owner",
    })
    q.communityCategory.countServerCategories.mockResolvedValue(0)
    q.communityChannel.listServerChannelsForViewer.mockResolvedValue([])
  })

  it("emits coded 4xx errors for server PATCH, DELETE, leave, and ownership transfer", async () => {
    const cases: Array<[Record<string, unknown>, string, Record<string, unknown>?]> = [
      [{ name: 42 }, "invalid_server_name"],
      [
        { name: "a".repeat(MAX_SERVER_NAME_LENGTH + 1) },
        "server_name_length",
        { max: MAX_SERVER_NAME_LENGTH },
      ],
      [{ name: "---" }, "server_name_required"],
      [{ name: ".dm" }, "server_name_reserved", { name: ".dm" }],
      [{ description: 123 }, "invalid_server_description"],
      [
        { description: "x".repeat(MAX_SERVER_DESCRIPTION_LENGTH + 1) },
        "server_description_too_long",
        { max: MAX_SERVER_DESCRIPTION_LENGTH },
      ],
      [{ invitePolicy: "invalid" }, "invalid_invite_policy"],
      [{ privateChannelCreatePolicy: "invalid" }, "invalid_private_channel_policy"],
      [{ defaultNotificationLevel: "invalid" }, "invalid_notification_level"],
      [{}, "no_changes_provided"],
    ]
    for (const [body, expectedCode, expectedParams] of cases) {
      await expectErrorCode(
        await req.human("PATCH", "/api/community/servers/srv_1", { body }),
        400,
        expectedCode,
        expectedParams,
      )
    }

    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "partner-bad",
      status: "active",
      eligibleServerIdsJson: "not-json",
    })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1", {
        body: { theme: "partner-bad" },
      }),
      400,
      "server_theme_pack_unavailable",
    )

    q.communityMember.getMember.mockResolvedValueOnce({
      id: "mem_2",
      userId: "human_1",
      role: "admin",
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/servers/srv_1"),
      403,
      "server_owner_only_delete",
    )

    await expectErrorCode(
      await req.bot("POST", "/api/community/servers/srv_1/leave"),
      403,
      "bot_leave_by_handle_only",
    )
    await expectErrorCode(
      await req.bot("POST", "/api/community/servers/resolve/leave?server=badhandle"),
      400,
      "invalid_server_handle",
    )
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.bot("POST", "/api/community/servers/resolve/leave?server=alpha%230001"),
      404,
      "server_not_found",
    )

    const transferReasons: Array<[string, number, string]> = [
      ["not_found", 404, "server_not_found"],
      ["not_owner", 403, "server_owner_only_transfer"],
      ["same_user", 400, "server_transfer_to_self"],
      ["target_not_member", 400, "server_transfer_target_not_member"],
      ["target_is_bot", 400, "server_transfer_to_bot"],
    ]
    for (const [reason, status, code] of transferReasons) {
      q.communityServer.transferServerOwnership.mockResolvedValueOnce({ ok: false, reason })
      q.communityMember.getMembersByUserIds.mockResolvedValueOnce([])
      await expectErrorCode(
        await req.human("POST", "/api/community/servers/srv_1/transfer-ownership", {
          body: { targetUserId: "user_2" },
        }),
        status,
        code,
      )
    }
    await expectErrorCode(
      await req.human("GET", "/api/community/servers/channels"),
      404,
      "not_found",
    )
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/channels?view=recent&limit=0"),
      400,
      "invalid_request",
    )
  })

  it("emits coded 4xx errors for categories, channel reorder, sidebar query, and CLI list", async () => {
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/categories", { body: {} }),
      400,
      "category_name_required",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/categories", {
        body: { name: "c".repeat(MAX_CATEGORY_NAME_LENGTH + 1) },
      }),
      400,
      "category_name_length",
      { max: MAX_CATEGORY_NAME_LENGTH },
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", {
        body: { categoryIds: [] },
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", {
        body: { categoryIds: ["cat_1", "cat_1"] },
      }),
      400,
      "invalid_request",
    )

    q.communityCategory.getCategoriesByIds.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", {
        body: { categoryIds: ["cat_1"] },
      }),
      404,
      "category_not_found",
    )

    q.communityCategory.getCategoriesByIds.mockResolvedValueOnce([
      { id: "cat_1", serverId: "srv_other" },
    ])
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", {
        body: { categoryIds: ["cat_1"] },
      }),
      400,
      "category_wrong_server",
    )

    q.communityCategory.getCategoriesByIds.mockResolvedValueOnce([
      { id: "cat_1", serverId: "srv_1" },
    ])
    q.communityCategory.reorderCategories.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", {
        body: { categoryIds: ["cat_1"] },
      }),
      409,
      "category_order_conflict",
    )

    q.communityCategory.getCategory.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_missing", {
        body: { name: "Renamed" },
      }),
      404,
      "category_not_found",
    )

    q.communityCategory.getCategory.mockResolvedValue({ id: "cat_1", serverId: "srv_1" })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_1", {
        body: { name: 99 },
      }),
      400,
      "invalid_category_name",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_1", {
        body: { name: "z".repeat(MAX_CATEGORY_NAME_LENGTH + 1) },
      }),
      400,
      "category_name_length",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_1", { body: {} }),
      400,
      "no_changes_provided",
    )

    q.communityCategory.updateCategory.mockRejectedValueOnce(new Error("UNIQUE constraint failed"))
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_1", {
        body: { name: "Dup" },
      }),
      409,
      "category_name_exists",
    )

    q.communityChannel.getServerRootChannelsByIds.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/channels/reorder", {
        body: { channelIds: ["ch_1"] },
      }),
      404,
      "channel_not_found",
    )

    q.communityChannel.getServerRootChannelsByIds.mockResolvedValueOnce([
      { id: "ch_1", categoryId: "cat_1" },
    ])
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/channels/reorder", {
        body: { channelIds: ["ch_1"], move: { channelId: "ch_1", categoryId: "cat_missing" } },
      }),
      404,
      "category_not_found",
    )

    await expectErrorCode(
      await req.human("GET", "/api/community/servers/srv_1/channels?type=bad"),
      400,
      "invalid_request",
    )
    const sbBase =
      "/api/community/servers/srv_1/channels?type=thread&parentType=forum"
      + `&participating=true&activeWithin=${FORUM_SIDEBAR_ACTIVE_WITHIN}&include=parentMessage`
    await expectErrorCode(
      await req.human("GET", `${sbBase}&limitPerParent=999`),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("GET", `${sbBase}&limitPerParent=2&retainId=`),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/channels?server=alpha%230001&channel=c"),
      400,
      "invalid_request",
    )
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/channels?server=alpha%230001"),
      404,
      "server_not_found",
    )
    await expectErrorCode(
      await req.bot(
        "GET",
        "/api/community/servers/resolve/channels?channel=%2Falpha%230001%2Fall&limit=0",
      ),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/channels"),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/channels?server=bad"),
      400,
      "invalid_server_handle",
    )
  })

  it("emits coded 4xx errors for icon conflicts, invites, members/bans, and onboarding", async () => {
    const execCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext
    mockHandleServerIconUpload.mockResolvedValue({ ok: true, key: "icons/srv_1/new.png" })
    q.communityServer.updateServerIconIfCurrent.mockResolvedValueOnce(false)
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", icon: null })
    q.communityServer.getServer.mockResolvedValueOnce(null)
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/icon", { execCtx }),
      404,
      "server_not_found",
    )

    q.communityServer.updateServerIconIfCurrent.mockResolvedValueOnce(false)
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", icon: null })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", icon: "icons/srv_1/other.png" })
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/icon", { execCtx }),
      409,
      "server_icon_conflict",
    )

    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/invites", {
        body: { maxUses: MAX_INVITE_MAX_USES + 1 },
      }),
      400,
      "invite_invalid_max_uses",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/invites", {
        body: { expiresAt: 12345 },
      }),
      400,
      "invite_invalid_expiry",
    )
    const farFuture = new Date(Date.now() + (MAX_INVITE_EXPIRY_DAYS + 5) * 86_400_000).toISOString()
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/invites", {
        body: { expiresAt: farFuture },
      }),
      400,
      "invite_expiry_out_of_range",
    )

    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/members?server=bad"),
      400,
      "invalid_server_handle",
    )
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.bot("GET", "/api/community/servers/resolve/members?server=alpha%230001"),
      404,
      "server_not_found",
    )
    await expectErrorCode(
      await req.human("GET", "/api/community/servers/srv_1/members?q=al&cursor=not-valid"),
      400,
      "invalid_cursor",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/members", {
        rawBody: "null",
        headers: { "Content-Type": "application/json" },
      }),
      400,
      "invalid_request",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/members/mem_2", {
        body: { role: "superadmin" },
      }),
      400,
      "invalid_member_role",
    )
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/members/mem_1", {
        body: { role: "member" },
      }),
      400,
      "cannot_change_own_role",
    )

    q.communityMember.getMemberById.mockResolvedValueOnce({
      id: "mem_2",
      userId: "user_2",
      role: "owner",
    })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/members/mem_2", {
        body: { role: "member" },
      }),
      403,
      "cannot_change_owner_role",
    )

    q.communityMember.getMember.mockResolvedValueOnce({
      id: "mem_1",
      userId: "human_1",
      role: "admin",
    })
    q.communityMember.getMemberById.mockResolvedValueOnce({
      id: "mem_2",
      userId: "user_2",
      role: "admin",
    })
    await expectErrorCode(
      await req.human("PATCH", "/api/community/servers/srv_1/members/mem_2", {
        body: { role: "member" },
      }),
      403,
      "owner_only_change_admin_role",
    )

    await expectErrorCode(
      await req.human("DELETE", "/api/community/servers/srv_1/members/mem_1"),
      400,
      "cannot_kick_self",
    )
    q.communityMember.getMemberById.mockResolvedValueOnce({
      id: "mem_2",
      userId: "user_2",
      role: "owner",
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/servers/srv_1/members/mem_2"),
      403,
      "cannot_kick_owner",
    )

    q.communityMember.getMember.mockResolvedValueOnce({
      id: "mem_1",
      userId: "human_1",
      role: "admin",
    })
    q.communityMember.getMemberById.mockResolvedValueOnce({
      id: "mem_2",
      userId: "user_2",
      role: "admin",
    })
    await expectErrorCode(
      await req.human("DELETE", "/api/community/servers/srv_1/members/mem_2"),
      403,
      "owner_only_remove_admin",
    )

    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "human_1" },
      }),
      400,
      "cannot_ban_self",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "user_2", reason: 123 },
      }),
      400,
      "invalid_ban_reason",
    )
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "user_2", reason: "r".repeat(MAX_SERVER_BAN_REASON_LENGTH + 1) },
      }),
      400,
      "ban_reason_too_long",
      { max: MAX_SERVER_BAN_REASON_LENGTH },
    )

    q.user.getUserInternal.mockResolvedValue({ id: "user_2", isBot: false, deletedAt: null })
    q.communityMember.getMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      .mockResolvedValueOnce({ id: "mem_2", userId: "user_2", role: "owner" })
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "user_2" },
      }),
      403,
      "cannot_ban_owner",
    )

    q.communityMember.getMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "admin" })
      .mockResolvedValueOnce({ id: "mem_2", userId: "user_2", role: "admin" })
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "user_2" },
      }),
      403,
      "owner_only_ban_admin",
    )

    q.communityMember.getMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "admin" })
      .mockResolvedValueOnce(null)
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "user_2" })
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/bans", {
        body: { userId: "user_2" },
      }),
      403,
      "cannot_ban_owner",
    )

    const onboardBase = {
      leadBotId: "bot_1",
      bots: [{ id: "bot_1", wakePrompt: "Hello team" }],
      action: { type: "finalize" as const },
    }
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
    })
    q.communityBot.getBotWakeContext.mockResolvedValueOnce({ state: "bot_inactive" })
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/onboard", { body: onboardBase }),
      409,
      "onboarding_bot_not_ready",
    )

    q.communityBot.getBotWakeContext.mockResolvedValue({ state: "ready" })
    q.communityChannel.listServerChannels.mockResolvedValueOnce([])
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/onboard", { body: onboardBase }),
      409,
      "onboarding_missing_public_channel",
    )

    q.communityChannel.listServerChannels.mockResolvedValueOnce([
      { id: "ch_all", name: "all", type: "text", categoryId: null },
    ])
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/onboard", { body: onboardBase }),
      409,
      "onboarding_missing_tasks_forum",
    )

    q.communityChannel.listServerChannels.mockResolvedValueOnce([
      { id: "ch_all", name: "all", type: "text", categoryId: "cat_priv" },
      { id: "ch_tasks", name: "tasks", type: "forum", categoryId: "cat_priv" },
    ])
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_priv", serverId: "srv_1", private: 1 },
    ])
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/onboard", { body: onboardBase }),
      409,
      "onboarding_tasks_forum_must_be_public",
    )

    q.communityChannel.listServerChannels.mockResolvedValueOnce([
      { id: "ch_all", name: "all", type: "text", categoryId: null },
      { id: "ch_tasks", name: "tasks", type: "forum", categoryId: null },
    ])
    await expectErrorCode(
      await req.human("POST", "/api/community/servers/srv_1/onboard", {
        body: {
          ...onboardBase,
          bots: [{ id: "bot_1", wakePrompt: "w".repeat(AGENT_EVENT_PROMPT_MAX_LENGTH - 5) }],
        },
      }),
      400,
      "onboarding_wake_prompt_too_long",
    )
  })
})

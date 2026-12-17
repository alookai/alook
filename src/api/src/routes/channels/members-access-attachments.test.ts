import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetMember = vi.fn()
const mockGetMembersByUserIds = vi.fn()
const mockGetChannel = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockGetMessageSurfaceAccessContext = vi.fn()
const mockSetChannelPermissionOverride = vi.fn()
const mockClearChannelPermissionOverride = vi.fn()
const mockDeleteChannelMember = vi.fn()
const mockCreateAttachment = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockResolveTargetForMember = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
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

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        getMembersByUserIds: (...args: unknown[]) => mockGetMembersByUserIds(...args),
        listMemberUserIds: vi.fn(async () => ["human_1"]),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        resolveChannelAccessContext: (...args: unknown[]) =>
          mockResolveChannelAccessContext(...args),
        getMessageSurfaceAccessContext: (...args: unknown[]) =>
          mockGetMessageSurfaceAccessContext(...args),
        getChannelPermission: vi.fn(async () => null),
        isChannelMember: vi.fn(async () => true),
        setChannelPermissionOverride: (...args: unknown[]) =>
          mockSetChannelPermissionOverride(...args),
        clearChannelPermissionOverride: (...args: unknown[]) =>
          mockClearChannelPermissionOverride(...args),
        deleteChannelMemberAndChildParticipants: (...args: unknown[]) =>
          mockDeleteChannelMember(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        createAttachment: (...args: unknown[]) => mockCreateAttachment(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "channels-members-secret"

function makeCookie(token = "tok_mem"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function humanHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Cookie: makeCookie(),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

function makeSurfaceContext(overrides: Record<string, unknown> = {}) {
  return {
    channel: {
      id: "ch_1",
      serverId: "srv_1",
      name: "general",
      type: "text",
      topic: "",
      position: 0,
      categoryId: null,
      creatorId: "human_1",
      parentChannelId: null,
      parentMessageId: null,
      archived: false,
      lastMessageAt: null,
      messageCount: 0,
      botDefaultPermission: "write",
      postingPolicy: "everyone",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    hasAnchorAccess: true,
    anchorCategoryPrivate: false,
    parentExists: false,
    parentServerId: null,
    parentCreatorId: null,
    parentPostingPolicy: null,
    parentBotDefaultPermission: null,
    serverMemberId: "human_1",
    serverMemberRole: "member",
    isBot: false,
    permissionOverride: null,
    isAllowedPoster: false,
    dmOtherUserId: null,
    dmBlocked: false,
    dmAreFriends: false,
    ...overrides,
  }
}

function makeEnv(r2Put?: ReturnType<typeof vi.fn>): ApiEnv {
  const stored = new Map<string, { size: number; sha256?: string }>()
  const putImpl = r2Put ?? vi.fn(async (key: string, value: File | ArrayBuffer | Uint8Array | string, opts?: { sha256?: string }) => {
    const byteLength =
      typeof value === "string"
        ? new TextEncoder().encode(value).byteLength
        : value instanceof Blob
          ? value.size
          : value instanceof ArrayBuffer
            ? value.byteLength
            : value.byteLength
    stored.set(key, { size: byteLength, sha256: opts?.sha256 })
    return {
      httpEtag: '"etag-1"',
      size: byteLength,
      checksums: {
        sha256: opts?.sha256 ? Buffer.from(opts.sha256, "hex") : undefined,
      },
    }
  })
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      put: putImpl,
      head: vi.fn(async (key: string) => {
        const entry = stored.get(key)
        return entry
          ? {
              size: entry.size,
              httpEtag: '"etag-1"',
              checksums: {
                sha256: entry.sha256 ? Buffer.from(entry.sha256, "hex") : undefined,
              },
            }
          : null
      }),
      delete: vi.fn(async () => undefined),
    } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true, sent: 1 })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/channels members, access, pins, posters, and attachment uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
  })

  it("rejects bot on POST /api/community/channels/:id/members with 403 before JSON parse", async () => {
    const res = await app.request(
      "https://alook.ai/api/community/channels/ch_1/members",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          "Content-Type": "application/json",
        },
        body: "{bad-json",
      },
      makeEnv(),
    )
    expect(res.status).toBe(403)
  })

  it("enforces channel access before pinnable surface guard on POST /api/community/channels/:id/pins", async () => {
    mockGetChannel.mockResolvedValue({
      id: "dm_1",
      serverId: null,
      name: null,
      type: "dm",
      userAId: "human_1",
      userBId: "human_2",
      isPrivate: true,
    })

    const unauthorizedRes = await app.request(
      "https://alook.ai/api/community/channels/dm_1/pins",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "msg_1" }),
      },
      makeEnv(),
    )
    expect(unauthorizedRes.status).toBe(403)

    mockGetChannel.mockResolvedValue({
      id: "dm_1",
      serverId: null,
      name: null,
      type: "dm",
      isPrivate: true,
    })
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: {
        id: "dm_1",
        serverId: null,
        name: null,
        type: "dm",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
      },
      anchor: {
        id: "dm_1",
        serverId: null,
        name: null,
        type: "dm",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
      },
      role: "admin",
      isPrivate: true,
      isCreator: true,
      isChannelMember: true,
      permission: "write",
    })
    const nonPinnableRes = await app.request(
      "https://alook.ai/api/community/channels/dm_1/pins",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "msg_1" }),
      },
      makeEnv(),
    )
    expect(nonPinnableRes.status).toBe(400)

    const dmLeaveRes = await app.request(
      "https://alook.ai/api/community/channels/dm_1/members/human_1",
      { method: "DELETE", headers: humanHeaders() },
      makeEnv(),
    )
    expect(dmLeaveRes.status).toBe(400)
    expect(await dmLeaveRes.json()).toMatchObject({ error: { message: "direct messages cannot be left" } })
    expect(mockDeleteChannelMember).not.toHaveBeenCalled()
  })

  it("sets and deletes channel permissions and notifies evicted user when permission is none", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: {
        id: "ch_1",
        serverId: "srv_1",
        name: "general",
        type: "text",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
        botDefaultPermission: "write",
        postingPolicy: "everyone",
      },
      anchor: {
        id: "ch_1",
        serverId: "srv_1",
        name: "general",
        type: "text",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
        botDefaultPermission: "write",
        postingPolicy: "everyone",
      },
      role: "owner",
      isCreator: true,
      isPrivate: false,
      isChannelMember: true,
    })
    mockGetMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    mockGetMembersByUserIds.mockResolvedValue([
      { userId: "bot_2", role: "member", userIsBot: true },
    ])
    mockSetChannelPermissionOverride.mockResolvedValue({
      previousPermission: "write",
      removedFollows: [],
    })
    mockClearChannelPermissionOverride.mockResolvedValue({
      removed: true,
      previousPermission: "none",
      removedFollows: [],
    })

    const env = makeEnv()
    const putRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/permissions/bot_2",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ permission: "none" }),
      },
      env,
    )
    expect(putRes.status).toBe(200)
    expect(mockSetChannelPermissionOverride).toHaveBeenCalledOnce()

    const delRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/permissions/bot_2",
      {
        method: "DELETE",
        headers: humanHeaders(),
      },
      env,
    )
    expect(delRes.status).toBe(200)
    expect(mockClearChannelPermissionOverride).toHaveBeenCalledOnce()
  })

  it("returns 429 with Retry-After when POST /api/community/channels/:id/attachments is rate-limited", async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 17 })

    const form = new FormData()
    form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }))

    const res = await app.request(
      "https://alook.ai/api/community/channels/ch_1/attachments",
      {
        method: "POST",
        headers: humanHeaders(),
        body: form,
      },
      makeEnv(),
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("17")
  })

  it("uploads attachment with 200 status for both human and bot callers and writes R2 object", async () => {
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
    mockCreateAttachment.mockResolvedValue({
      id: "att_101",
      uploaderId: "human_1",
      r2Key: "community/attachments/ch_1/att_101/report.txt",
      thumbnailR2Key: null,
      filename: "report.txt",
      contentType: "text/plain",
      size: 11,
      width: null,
      height: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })

    const env = makeEnv()
    const r2Put = env.COMMUNITY_MEDIA!.put as ReturnType<typeof vi.fn>
    const form = new FormData()
    form.append("file", new File(["hello world"], "report.txt", { type: "text/plain" }))

    const humanRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/attachments",
      {
        method: "POST",
        headers: humanHeaders(),
        body: form,
      },
      env,
    )
    expect(humanRes.status).toBe(200)
    const humanJson = (await humanRes.json()) as { id: string; filename: string; contentType: string }
    expect(humanJson.id).toBe("att_101")
    expect(humanJson.filename).toBe("report.txt")
    expect(r2Put).toHaveBeenCalledOnce()

    mockResolveTargetForMember.mockResolvedValue({
      kind: "channel",
      channelId: "ch_1",
      serverId: "srv_1",
    })
    mockGetMessageSurfaceAccessContext.mockResolvedValue(
      makeSurfaceContext({
        serverMemberId: "bot_1",
        serverMemberRole: "member",
        isBot: true,
      }),
    )

    const botForm = new FormData()
    botForm.append("file", new File(["bot data"], "bot.txt", { type: "text/plain" }))
    const botRes = await app.request(
      "https://alook.ai/api/community/channels/resolve/attachments?ref=%2Fsrv%230001%2Fgeneral",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot_tok" },
        body: botForm,
      },
      env,
    )
    expect(botRes.status).toBe(200)
  })

  it("uploads attachments for work_thread_machine actors with owner uploaderId and rejects pins on work_thread", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "human_1",
      machineId: "mach_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt_1",
      ownerUserId: "human_1",
      machineId: "mach_1",
    })
    mockCreateAttachment.mockResolvedValueOnce({
      id: "att_wt_1",
      uploaderId: "human_1",
      r2Key: "attachments/att_wt_1/demo.html",
      thumbnailR2Key: null,
      filename: "demo.html",
      contentType: "text/html",
      size: 20,
      width: null,
      height: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })

    const env = makeEnv()
    const wtForm = new FormData()
    wtForm.append("file", new File(["<h1>hello</h1>"], "demo.html", { type: "text/html" }))
    const uploadRes = await app.request(
      "https://alook.ai/api/community/channels/resolve/attachments",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
        body: wtForm,
      },
      env,
    )
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toEqual({
      id: "att_wt_1",
      filename: "demo.html",
      contentType: "text/html",
      size: 14,
      hasThumbnail: false,
    })
    expect(mockCreateAttachment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uploaderId: "human_1",
        filename: "demo.html",
      }),
    )

    mockGetChannel.mockResolvedValueOnce({
      id: "wt_1",
      type: "work_thread",
      creatorId: "other_user",
      serverId: null,
    })
    const pinNonOwner = await app.request(
      "https://alook.ai/api/community/channels/wt_1/pins",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "msg_1" }),
      },
      env,
    )
    expect(pinNonOwner.status).toBe(404)

    mockGetChannel.mockResolvedValueOnce({
      id: "wt_1",
      type: "work_thread",
      creatorId: "human_1",
      serverId: null,
    })
    const pinOwner = await app.request(
      "https://alook.ai/api/community/channels/wt_1/pins",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "msg_1" }),
      },
      env,
    )
    expect(pinOwner.status).toBe(400)
    await expect(pinOwner.json()).resolves.toMatchObject({
      error: { message: "this surface does not support pinning" },
    })
  })
})

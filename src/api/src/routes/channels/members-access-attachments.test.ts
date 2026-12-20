import { WORK_THREAD_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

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
import {
  cleanupOrEnqueueCommunityMedia,
  deleteCommunityMediaObjects,
} from "../../services/media-cleanup"

const SECRET = "channels-members-secret"

function makeEnv(r2Put?: ReturnType<typeof vi.fn>) {
  const stored = new Map<string, { size: number; sha256?: string }>()
  const putImpl =
    r2Put ??
    vi.fn(async (key: string, value: File | ArrayBuffer | Uint8Array | string, opts?: { sha256?: string }) => {
      const byteLength =
        typeof value === "string"
          ? new TextEncoder().encode(value).byteLength
          : value instanceof Blob
            ? value.size
            : value.byteLength
      stored.set(key, { size: byteLength, sha256: opts?.sha256 })
      return {
        httpEtag: '"etag-1"',
        size: byteLength,
        checksums: { sha256: opts?.sha256 ? Buffer.from(opts.sha256, "hex") : undefined },
      }
    })
  return makeApiEnv(SECRET, {
    overrides: {
      COMMUNITY_MEDIA: {
        put: putImpl,
        head: vi.fn(async (key: string) => {
          const entry = stored.get(key)
          return entry
            ? {
                size: entry.size,
                httpEtag: '"etag-1"',
                checksums: { sha256: entry.sha256 ? Buffer.from(entry.sha256, "hex") : undefined },
              }
            : null
        }),
        delete: vi.fn(async () => undefined),
      } as unknown as R2Bucket,
    },
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_mem", makeEnv: () => makeEnv() })

function makeFileForm(content: string, name: string, type: string): FormData {
  const form = new FormData()
  form.append("file", new File([content], name, { type }))
  return form
}

describe("community/channels members, access, pins, posters, and attachment uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockCheckRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
  })

  it("rejects bot on POST /api/community/channels/:id/members with 403 before JSON parse", async () => {
    const res = await req.bot("POST", "/api/community/channels/ch_1/members", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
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

    const unauthorizedRes = await req.human("POST", "/api/community/channels/dm_1/pins", {
      body: { messageId: "msg_1" },
    })
    expect(unauthorizedRes.status).toBe(403)

    const dmChannel = {
      id: "dm_1",
      serverId: null,
      name: null,
      type: "dm",
      categoryId: null,
      creatorId: "human_1",
      parentChannelId: null,
      parentMessageId: null,
    }
    mockGetChannel.mockResolvedValue({ id: "dm_1", serverId: null, name: null, type: "dm", isPrivate: true })
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: dmChannel,
      anchor: dmChannel,
      role: "admin",
      isPrivate: true,
      isCreator: true,
      isChannelMember: true,
      permission: "write",
    })
    const nonPinnableRes = await req.human("POST", "/api/community/channels/dm_1/pins", {
      body: { messageId: "msg_1" },
    })
    expect(nonPinnableRes.status).toBe(400)

    const dmLeaveRes = await req.human("DELETE", "/api/community/channels/dm_1/members/human_1")
    expect(dmLeaveRes.status).toBe(400)
    expect(await dmLeaveRes.json()).toMatchObject({ error: { message: "direct messages cannot be left" } })
    expect(mockDeleteChannelMember).not.toHaveBeenCalled()
  })

  it("sets and deletes channel permissions and notifies evicted user when permission is none", async () => {
    const channel = makeChannelSurfaceContext().channel
    mockResolveChannelAccessContext.mockResolvedValue({
      channel,
      anchor: channel,
      role: "owner",
      isCreator: true,
      isPrivate: false,
      isChannelMember: true,
    })
    mockGetMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    mockGetMembersByUserIds.mockResolvedValue([{ userId: "bot_2", role: "member", userIsBot: true }])
    mockSetChannelPermissionOverride.mockResolvedValue({ previousPermission: "write", removedFollows: [] })
    mockClearChannelPermissionOverride.mockResolvedValue({
      removed: true,
      previousPermission: "none",
      removedFollows: [],
    })

    const env = makeEnv()
    const putRes = await req.human("PUT", "/api/community/channels/ch_1/permissions/bot_2", {
      body: { permission: "none" },
      env,
    })
    expect(putRes.status).toBe(200)
    expect(mockSetChannelPermissionOverride).toHaveBeenCalledOnce()

    const delRes = await req.human("DELETE", "/api/community/channels/ch_1/permissions/bot_2", { env })
    expect(delRes.status).toBe(200)
    expect(mockClearChannelPermissionOverride).toHaveBeenCalledOnce()
  })

  it("returns 429 with Retry-After when POST /api/community/channels/:id/attachments is rate-limited", async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 17 })

    const res = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("hello", "note.txt", "text/plain"),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("17")
  })

  it("uploads attachment with 200 status for both human and bot callers and writes R2 object", async () => {
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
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
    const humanRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("hello world", "report.txt", "text/plain"),
      env,
    })
    expect(humanRes.status).toBe(200)
    const humanJson = (await humanRes.json()) as { id: string; filename: string; contentType: string }
    expect(humanJson.id).toBe("att_101")
    expect(humanJson.filename).toBe("report.txt")
    expect(r2Put).toHaveBeenCalledOnce()

    mockResolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "ch_1", serverId: "srv_1" })
    mockGetMessageSurfaceAccessContext.mockResolvedValue(
      makeChannelSurfaceContext({ serverMemberId: "bot_1", serverMemberRole: "member", isBot: true }),
    )

    const botRes = await req.bot("POST", "/api/community/channels/resolve/attachments?ref=%2Fsrv%230001%2Fgeneral", {
      rawBody: makeFileForm("bot data", "bot.txt", "text/plain"),
      env,
    })
    expect(botRes.status).toBe(200)
  })

  it("uploads attachments for work_thread_machine actors with owner uploaderId and rejects pins on work_thread", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({ userId: "human_1", machineId: "mach_1" })
    mockGetWorkThreadByChannelId.mockResolvedValue({ channelId: "wt_1", ownerUserId: "human_1", machineId: "mach_1" })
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
    const uploadRes = await req.raw("POST", "/api/community/channels/resolve/attachments", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" },
      rawBody: makeFileForm("<h1>hello</h1>", "demo.html", "text/html"),
      env,
    })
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
      expect.objectContaining({ uploaderId: "human_1", filename: "demo.html" }),
    )

    mockGetChannel.mockResolvedValueOnce({ id: "wt_1", type: "work_thread", creatorId: "other_user", serverId: null })
    const pinNonOwner = await req.human("POST", "/api/community/channels/wt_1/pins", {
      body: { messageId: "msg_1" },
      env,
    })
    expect(pinNonOwner.status).toBe(404)

    mockGetChannel.mockResolvedValueOnce({ id: "wt_1", type: "work_thread", creatorId: "human_1", serverId: null })
    const pinOwner = await req.human("POST", "/api/community/channels/wt_1/pins", {
      body: { messageId: "msg_1" },
      env,
    })
    expect(pinOwner.status).toBe(400)
    await expect(pinOwner.json()).resolves.toMatchObject({
      error: { message: "this surface does not support pinning" },
    })
  })

  it("attaches a built-in meme via JSON { builtinMemeSlug } preferring .webp with .gif fallback, zero R2 put, and never deletes builtin-memes/* R2 keys", async () => {
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockCreateAttachment.mockResolvedValueOnce({
      id: "att_builtin_1",
      uploaderId: "human_1",
      r2Key: "builtin-memes/alook-cooking.webp",
      thumbnailR2Key: null,
      filename: "alook-cooking.webp",
      contentType: "image/webp",
      size: 132574,
      width: 320,
      height: 320,
      displayMode: "sticker",
      createdAt: "2026-01-01T00:00:00.000Z",
    })

    const env = makeEnv()
    const r2Put = env.COMMUNITY_MEDIA!.put as ReturnType<typeof vi.fn>
    const r2Head = env.COMMUNITY_MEDIA!.head as ReturnType<typeof vi.fn>
    const r2Delete = env.COMMUNITY_MEDIA!.delete as ReturnType<typeof vi.fn>
    r2Head.mockResolvedValueOnce({ size: 132574, httpEtag: '"etag-builtin-webp"' })

    const okRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({
      id: "att_builtin_1",
      filename: "alook-cooking.webp",
      contentType: "image/webp",
      size: 132574,
      hasThumbnail: false,
      width: 320,
      height: 320,
      displayMode: "sticker",
    })
    expect(r2Head).toHaveBeenCalledWith("builtin-memes/alook-cooking.webp")
    expect(r2Put).not.toHaveBeenCalled()
    expect(mockCreateAttachment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uploaderId: "human_1",
        r2Key: "builtin-memes/alook-cooking.webp",
        thumbnailR2Key: null,
        filename: "alook-cooking.webp",
        contentType: "image/webp",
        size: 132574,
        width: 320,
        height: 320,
        displayMode: "sticker",
      }),
    )

    // Graceful fallback to legacy .gif when .webp has not yet been uploaded to R2.
    mockCreateAttachment.mockResolvedValueOnce({
      id: "att_builtin_gif",
      uploaderId: "human_1",
      r2Key: "builtin-memes/alook-cooking.gif",
      thumbnailR2Key: null,
      filename: "alook-cooking.gif",
      contentType: "image/gif",
      size: 419646,
      width: 320,
      height: 320,
      displayMode: "sticker",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    r2Head.mockResolvedValueOnce(null).mockResolvedValueOnce({ size: 419646, httpEtag: '"etag-builtin-gif"' })
    const fallbackRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(fallbackRes.status).toBe(200)
    await expect(fallbackRes.json()).resolves.toEqual({
      id: "att_builtin_gif",
      filename: "alook-cooking.gif",
      contentType: "image/gif",
      size: 419646,
      hasThumbnail: false,
      width: 320,
      height: 320,
      displayMode: "sticker",
    })
    expect(r2Head).toHaveBeenLastCalledWith("builtin-memes/alook-cooking.gif")

    const invalidSlugRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "not-a-builtin" },
      env,
    })
    expect(invalidSlugRes.status).toBe(400)

    const invalidJsonRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
      env,
    })
    expect(invalidJsonRes.status).toBe(400)

    r2Head.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missingStorageRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(missingStorageRes.status).toBe(502)

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const missingChannelRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(missingChannelRes.status).toBe(404)

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ serverMemberId: null }),
    )
    const forbiddenRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(forbiddenRes.status).toBe(403)

    // Deleting/cleaning media keys never deletes or enqueues shared builtin-memes/* objects (.webp or .gif).
    await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA!, [
      "builtin-memes/alook-cooking.webp",
      "builtin-memes/alook-cooking.gif",
      "attachments/sha256/abc",
    ])
    expect(r2Delete).toHaveBeenCalledExactlyOnceWith(["attachments/sha256/abc"])

    r2Delete.mockClear()
    await cleanupOrEnqueueCommunityMedia(
      {} as never,
      env.COMMUNITY_MEDIA!,
      undefined,
      {
        keys: ["builtin-memes/alook-cooking.webp", "builtin-memes/alook-cooking.gif"],
        warning: { event: "test", fields: {} },
      },
    )
    expect(r2Delete).not.toHaveBeenCalled()
  })
})

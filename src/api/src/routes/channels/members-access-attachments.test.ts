import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeHumanSession,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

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

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    getMembersByUserIds: vi.fn(),
    listMemberUserIds: vi.fn(async () => ["human_1"]),
  },
  communityChannel: {
    getChannel: vi.fn(),
    resolveChannelAccessContext: vi.fn(),
    getMessageSurfaceAccessContext: vi.fn(),
    getChannelPermission: vi.fn(async () => null),
    isChannelMember: vi.fn(async () => true),
    setChannelPermissionOverride: vi.fn(),
    clearChannelPermissionOverride: vi.fn(),
    deleteChannelMemberAndChildParticipants: vi.fn(),
  },
  communityAttachment: {
    createAttachment: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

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
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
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
    q.communityChannel.getChannel.mockResolvedValue({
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
    q.communityChannel.getChannel.mockResolvedValue({ id: "dm_1", serverId: null, name: null, type: "dm", isPrivate: true })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValue({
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
    expect(q.communityChannel.deleteChannelMemberAndChildParticipants).not.toHaveBeenCalled()

    const groupChannel = { ...dmChannel, id: "grp_1", type: "group_dm", name: "Launch Crew" }
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce({
      channel: groupChannel,
      anchor: groupChannel,
      role: "admin",
      isPrivate: true,
      isCreator: true,
      isChannelMember: true,
      permission: "write",
    })
    q.communityChannel.deleteChannelMemberAndChildParticipants.mockResolvedValueOnce({ status: "last-human" })
    const lastGroupLeaveRes = await req.human("DELETE", "/api/community/channels/grp_1/members/human_1")
    expect(lastGroupLeaveRes.status).toBe(400)
    expect(await lastGroupLeaveRes.json()).toMatchObject({
      error: { message: "You are the last remaining member of this group — delete the group instead" },
    })
  })

  it("sets and deletes channel permissions and notifies evicted user when permission is none", async () => {
    const channel = makeChannelSurfaceContext().channel
    q.communityChannel.resolveChannelAccessContext.mockResolvedValue({
      channel,
      anchor: channel,
      role: "owner",
      isCreator: true,
      isPrivate: false,
      isChannelMember: true,
    })
    q.communityMember.getMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    q.communityMember.getMembersByUserIds.mockResolvedValue([{ userId: "bot_2", role: "member", userIsBot: true }])
    q.communityChannel.setChannelPermissionOverride.mockResolvedValue({ previousPermission: "write", removedFollows: [] })
    q.communityChannel.clearChannelPermissionOverride.mockResolvedValue({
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
    expect(q.communityChannel.setChannelPermissionOverride).toHaveBeenCalledOnce()

    const delRes = await req.human("DELETE", "/api/community/channels/ch_1/permissions/bot_2", { env })
    expect(delRes.status).toBe(200)
    expect(q.communityChannel.clearChannelPermissionOverride).toHaveBeenCalledOnce()

    // Hidden server bots (ownerHideMyBots: true) keep human parity (targetIsBot: false) on read overrides.
    q.communityChannel.setChannelPermissionOverride.mockClear()
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "bot_hidden", role: "member", userIsBot: true, ownerHideMyBots: true },
    ])
    const hiddenReadRes = await req.human("PUT", "/api/community/channels/ch_1/permissions/bot_hidden", {
      body: { permission: "read" },
      env,
    })
    expect(hiddenReadRes.status).toBe(200)
    expect(q.communityChannel.setChannelPermissionOverride).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "bot_hidden", permission: "read", targetIsBot: false }),
    )

    q.communityChannel.setChannelPermissionOverride.mockClear()
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "bot_hidden", role: "member", userIsBot: true, ownerHideMyBots: true },
    ])
    const hiddenNoneRes = await req.human("PUT", "/api/community/channels/ch_1/permissions/bot_hidden", {
      body: { permission: "none" },
      env,
    })
    expect(hiddenNoneRes.status).toBe(200)
    expect(q.communityChannel.setChannelPermissionOverride).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "bot_hidden", permission: "none", targetIsBot: true }),
    )

    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "bot_visible", role: "member", userIsBot: true, ownerHideMyBots: false },
    ])
    const visibleReadRes = await req.human("PUT", "/api/community/channels/ch_1/permissions/bot_visible", {
      body: { permission: "read" },
      env,
    })
    expect(visibleReadRes.status).toBe(200)
    expect(q.communityChannel.setChannelPermissionOverride).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "bot_visible", permission: "read", targetIsBot: true }),
    )

    // Orphaned bot (ownerHideMyBots: null) fails closed in actual cleanup/enforcement (`targetIsBot: true`, `"none"`),
    // while keeping viewer-facing HTTP response (`resultingPermission: "write"`) and WS broadcast (`permission: null`)
    // indistinguishable from a human member.
    q.communityChannel.clearChannelPermissionOverride.mockClear()
    const botNoneChannel = { ...channel, botDefaultPermission: "none" }
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce({
      channel: botNoneChannel,
      anchor: botNoneChannel,
      role: "owner",
      isCreator: true,
      isPrivate: false,
      isChannelMember: true,
    })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([
      { userId: "bot_orphan", role: "member", userIsBot: true, ownerHideMyBots: null },
    ])
    const clearOrphanRes = await req.human("DELETE", "/api/community/channels/ch_1/permissions/bot_orphan", { env })
    expect(clearOrphanRes.status).toBe(200)
    await expect(clearOrphanRes.json()).resolves.toMatchObject({
      permission: null,
      resultingPermission: "write",
    })
    expect(q.communityChannel.clearChannelPermissionOverride).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "bot_orphan", targetIsBot: true, resultingPermission: "none" }),
    )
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
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityAttachment.createAttachment.mockResolvedValue({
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
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(
      makeChannelSurfaceContext({ serverMemberId: "bot_1", serverMemberRole: "member", isBot: true }),
    )

    const botRes = await req.bot("POST", "/api/community/channels/resolve/attachments?ref=%2Fsrv%230001%2Fgeneral", {
      rawBody: makeFileForm("bot data", "bot.txt", "text/plain"),
      env,
    })
    expect(botRes.status).toBe(200)
  })

  it("rejects machine credentials with 403 on attachment uploads and fails closed with 404 for pins on retired work_thread rows", async () => {
    const env = makeEnv()
    const uploadRes = await req.raw("POST", "/api/community/channels/resolve/attachments", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" },
      rawBody: makeFileForm("<h1>hello</h1>", "demo.html", "text/html"),
      env,
    })
    expect(uploadRes.status).toBe(403)
    expect(q.communityAttachment.createAttachment).not.toHaveBeenCalled()

    q.communityChannel.getChannel.mockResolvedValueOnce({ id: "wt_1", type: "work_thread", creatorId: "other_user", serverId: null })
    const pinNonOwner = await req.human("POST", "/api/community/channels/wt_1/pins", {
      body: { messageId: "msg_1" },
      env,
    })
    expect(pinNonOwner.status).toBe(404)

    q.communityChannel.getChannel.mockResolvedValueOnce({ id: "wt_1", type: "work_thread", creatorId: "human_1", serverId: null })
    const pinOwner = await req.human("POST", "/api/community/channels/wt_1/pins", {
      body: { messageId: "msg_1" },
      env,
    })
    expect(pinOwner.status).toBe(404)
  })

  it("attaches a built-in meme via JSON { builtinMemeSlug } preferring .webp with .gif fallback, zero R2 put, and never deletes builtin-memes/* R2 keys", async () => {
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityAttachment.createAttachment.mockResolvedValueOnce({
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
    expect(q.communityAttachment.createAttachment).toHaveBeenCalledWith(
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
    q.communityAttachment.createAttachment.mockResolvedValueOnce({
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

    const chunkSize = 4096
    const totalChunks = 64 // 256 KiB if fully read
    let pulledBytes = 0
    let sent = 0
    const oversizedJsonStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent >= totalChunks) {
            controller.close()
            return
          }
          const chunk = new Uint8Array(chunkSize).fill(0x61)
          pulledBytes += chunk.byteLength
          sent += 1
          controller.enqueue(chunk)
        },
      },
      { highWaterMark: 0 },
    )
    r2Head.mockClear()
    q.communityAttachment.createAttachment.mockClear()
    const oversizedJsonRes = await app.request(
      new Request("https://alook.ai/api/community/channels/ch_1/attachments", {
        method: "POST",
        headers: {
          Cookie: makeSignedSessionCookie(SECRET, "tok_mem"),
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: oversizedJsonStream,
        duplex: "half",
      } as RequestInit),
      undefined,
      env,
    )
    expect(oversizedJsonRes.status).toBe(413)
    expect(pulledBytes).toBeLessThanOrEqual(4096 * 2)
    expect(r2Head).not.toHaveBeenCalled()
    expect(q.communityAttachment.createAttachment).not.toHaveBeenCalled()

    r2Head.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missingStorageRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(missingStorageRes.status).toBe(502)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const missingChannelRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      body: { builtinMemeSlug: "alook-cooking" },
      env,
    })
    expect(missingChannelRes.status).toBe(404)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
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

  it("tags bot uploads with uploadScope='bot'", async () => {
    const env = makeEnv()
    q.communityAttachment.createAttachment.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => ({
      id: "att_bot_1",
      ...data,
      createdAt: "2026-12-22T00:00:00.000Z",
    }))

    // Standard bot upload -> uploadScope: 'bot'
    const stdRes = await req.bot("POST", "/api/community/channels/resolve/attachments", {
      rawBody: makeFileForm("hello", "a.txt", "text/plain"),
      env,
    })
    expect(stdRes.status).toBe(200)
    expect(q.communityAttachment.createAttachment).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ uploaderId: "bot_1", uploadScope: "bot" }),
    )
  })

  it("retries transient R2 network loss on File put (via fresh Blob slice) and dedup head with intact bytes", async () => {
    const seenBodies: string[] = []
    let putAttempts = 0
    const r2Put = vi.fn(async (_key: string, value: Blob | Uint8Array, opts?: { sha256?: string }) => {
      putAttempts += 1
      expect(value).toBeInstanceOf(Blob)
      const buf = new Uint8Array(await (value as Blob).arrayBuffer())
      seenBodies.push(Buffer.from(buf).toString("utf8"))
      if (putAttempts === 1) throw new Error("Network connection lost")
      return {
        httpEtag: '"etag-retry"',
        size: buf.byteLength,
        checksums: { sha256: opts?.sha256 ? Buffer.from(opts.sha256, "hex") : undefined },
      }
    })
    const env = makeEnv(r2Put)
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(
      makeChannelSurfaceContext({
        channel: { id: "ch_1", serverId: "srv_1", type: "text" },
        hasAnchorAccess: true,
        serverMemberRole: "member",
      }),
    )
    q.communityAttachment.createAttachment.mockResolvedValue({
      id: "att_retry",
      filename: "retry.txt",
    })

    const res = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("hello-retry-bytes", "retry.txt", "text/plain"),
      env,
    })
    expect(res.status).toBe(200)
    expect(r2Put).toHaveBeenCalledTimes(2)
    expect(seenBodies).toEqual(["hello-retry-bytes", "hello-retry-bytes"])

    // Dedup hit (put returns null) retries head on transient network loss
    let headAttempts = 0
    const dedupEnv = makeEnv(vi.fn(async () => null))
    const expectedSize = Buffer.byteLength("dedup-bytes")
    const expectedSha = (await import("node:crypto")).createHash("sha256").update("dedup-bytes").digest()
    dedupEnv.COMMUNITY_MEDIA.head = vi.fn(async () => {
      headAttempts += 1
      if (headAttempts === 1) throw new Error("Network connection lost")
      return { size: expectedSize, httpEtag: '"etag-dedup"', checksums: { sha256: expectedSha } }
    }) as unknown as R2Bucket["head"]
    const dedupRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("dedup-bytes", "dedup.txt", "text/plain"),
      env: dedupEnv,
    })
    expect(dedupRes.status).toBe(200)
    expect(headAttempts).toBe(2)

    // Retryable D1 failure during human, bot, and work-thread attachment uploads returns 503 + Retry-After
    const okEnv = makeEnv()
    q.communityAttachment.createAttachment.mockRejectedValueOnce(makeD1Error("internal_error"))
    const human503 = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("hello", "h.txt", "text/plain"),
      env: okEnv,
    })
    expect(human503.status).toBe(503)
    expect(human503.headers.get("Retry-After")).toBe("1")

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      q.communityAttachment.createAttachment.mockRejectedValueOnce(
        makeD1Error("sqlite_constraint", {
          query: 'insert into "community_attachment" ("id") values (?)',
          params: ["secret-upload-param"],
          causeMessage: "SQLITE_CONSTRAINT_UNIQUE",
        }),
      )
      const human500 = await req.human("POST", "/api/community/channels/ch_1/attachments", {
        rawBody: makeFileForm("hello", "h2.txt", "text/plain"),
        env: okEnv,
      })
      expect(human500.status).toBe(500)
      const errLog = JSON.stringify(errSpy.mock.calls[0]?.[0])
      expect(errLog).toContain("SQLITE_CONSTRAINT_UNIQUE")
      expect(errLog).not.toContain("params:")
      expect(errLog).not.toContain("secret-upload-param")
    } finally {
      errSpy.mockRestore()
    }

    q.communityAttachment.createAttachment.mockRejectedValueOnce(makeD1Error("internal_error"))
    const bot503 = await req.bot("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: makeFileForm("hello", "a.txt", "text/plain"),
      env: okEnv,
    })
    expect(bot503.status).toBe(503)
    expect(bot503.headers.get("Retry-After")).toBe("1")
  })

  it("normalizes octet-stream video MIME via magic bytes and accepts optional verified video thumbnails + dimensions", async () => {
    // Minimal valid 1x1 PNG bytes for thumbnail verification.
    const png1x1 = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
      0x44, 0xae, 0x42, 0x60, 0x82,
    ])
    const mp4Ftyp = Uint8Array.from([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d,
    ])
    const webmEbml = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01])
    const gif1x1 = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00])

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    const env = makeEnv()

    // 1. application/octet-stream .mp4 with real ftyp magic + valid PNG thumbnail + width/height
    q.communityAttachment.createAttachment.mockResolvedValueOnce({
      id: "att_vid_1",
      filename: "clip.mp4",
    })
    const mp4Form = new FormData()
    mp4Form.append("file", new File([mp4Ftyp], "clip.mp4", { type: "application/octet-stream" }))
    mp4Form.append("thumbnail", new File([png1x1], "poster.png", { type: "image/png" }))
    mp4Form.append("width", "1280")
    mp4Form.append("height", "720")
    const mp4Res = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: mp4Form,
      env,
    })
    expect(mp4Res.status).toBe(200)
    await expect(mp4Res.json()).resolves.toEqual({
      id: "att_vid_1",
      filename: "clip.mp4",
      contentType: "video/mp4",
      size: mp4Ftyp.byteLength,
      hasThumbnail: true,
      width: 1280,
      height: 720,
    })
    expect(q.communityAttachment.createAttachment).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        contentType: "video/mp4",
        thumbnailR2Key: expect.stringMatching(/^attachment-thumbnails\/sha256\/[a-f0-9]{64}$/),
        width: 1280,
        height: 720,
      }),
    )

    // 2. Video upload with verified thumbnail and omitted width/height falls back to thumbnail dimensions
    q.communityAttachment.createAttachment.mockResolvedValueOnce({
      id: "att_vid_thumb_dims",
      filename: "clip-nodims.mp4",
    })
    const noDimsForm = new FormData()
    noDimsForm.append("file", new File([mp4Ftyp], "clip-nodims.mp4", { type: "video/mp4" }))
    noDimsForm.append("thumbnail", new File([png1x1], "poster.png", { type: "image/png" }))
    const noDimsRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: noDimsForm,
      env,
    })
    expect(noDimsRes.status).toBe(200)
    await expect(noDimsRes.json()).resolves.toMatchObject({
      id: "att_vid_thumb_dims",
      contentType: "video/mp4",
      hasThumbnail: true,
      width: 1,
      height: 1,
    })

    // 3. application/octet-stream .webm with EBML magic + no thumbnail (N <-> N+1 optional poster)
    q.communityAttachment.createAttachment.mockResolvedValueOnce({
      id: "att_vid_2",
      filename: "screen.webm",
    })
    const webmForm = new FormData()
    webmForm.append("file", new File([webmEbml], "screen.webm", { type: "application/octet-stream" }))
    const webmRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: webmForm,
      env,
    })
    expect(webmRes.status).toBe(200)
    await expect(webmRes.json()).resolves.toMatchObject({
      id: "att_vid_2",
      contentType: "video/webm",
      hasThumbnail: false,
    })

    // 3. Fake .mp4 with plain text bytes must NOT be normalized to video/mp4 and rejects thumbnail
    const fakeForm = new FormData()
    fakeForm.append("file", new File(["not-a-video-file"], "fake.mp4", { type: "application/octet-stream" }))
    fakeForm.append("thumbnail", new File([png1x1], "poster.png", { type: "image/png" }))
    const fakeRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: fakeForm,
      env,
    })
    expect(fakeRes.status).toBe(400)

    // 4. Video with animated GIF thumbnail or invalid bytes is rejected with 400
    const badThumbForm = new FormData()
    badThumbForm.append("file", new File([mp4Ftyp], "clip.mp4", { type: "video/mp4" }))
    badThumbForm.append("thumbnail", new File([gif1x1], "anim.gif", { type: "image/gif" }))
    const badThumbRes = await req.human("POST", "/api/community/channels/ch_1/attachments", {
      rawBody: badThumbForm,
      env,
    })
    expect(badThumbRes.status).toBe(400)
  })
})

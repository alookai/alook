import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  PII_ATTACHMENT_FILTERS_HEADER,
  encodePiiAttachmentFiltersHeader,
  serializePiiAttachmentFilters,
} from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }))

const mockR2Delete = vi.fn(async () => undefined)
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({
    env: { DB: {}, COMMUNITY_MEDIA: { put: vi.fn(), delete: (...a: unknown[]) => mockR2Delete(...(a as [])) } },
  })),
}))
const primaryDb = { __db: "primary" }
const replicaDb = { __db: "replica" }
const mockGetPrimaryDb = vi.fn(() => primaryDb)
vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => replicaDb),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
// Unified actor: a request with no `crk_` bearer falls through to the human
// withAuth path. Mock Better-Auth to resolve "no session" so a no-auth request
// yields the human-path 401 — the real unified-actor contract.
vi.mock("@/lib/auth", () => ({
  createAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
  getAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
}))

const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockCreateMessage = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUserByNameAndDiscriminator = vi.fn()
const mockGetBotBinding = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockGetDM = vi.fn()
const mockGetDMBetween = vi.fn()
const mockGetDMPeer = vi.fn()
const mockAreFriends = vi.fn()
const mockCreateAttachment = vi.fn()
const mockLogError = vi.fn()

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => ({ error: (...args: unknown[]) => mockLogError(...args) }),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityMachine: {
        findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a),
        findActiveCredentialByBearer: (...a: unknown[]) => mockFindActiveCredentialByBearer(...a),
      },
      communityWorkThread: {
        getWorkThreadByChannelId: (...a: unknown[]) => mockGetWorkThreadByChannelId(...a),
      },
      communityMessage: {
        createMessage: (...a: unknown[]) => mockCreateMessage(...a),
      },
      user: {
        getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a),
        getUserByNameAndDiscriminator: (...a: unknown[]) =>
          mockGetUserByNameAndDiscriminator(...a),
      },
      communityBot: { getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a) },
      communityServer: { resolveServerByNameForMember: (...a: unknown[]) => mockResolveServerByNameForMember(...a) },
      communityChannel: {
        resolveChannelByNameForMember: (...a: unknown[]) => mockResolveChannelByNameForMember(...a),
        getChannelForMember: (...a: unknown[]) => mockGetChannelForMember(...a),
      },
      communityDm: {
        getDM: (...a: unknown[]) => mockGetDM(...a),
        getDMBetween: (...a: unknown[]) => mockGetDMBetween(...a),
        getDMPeer: (...a: unknown[]) => mockGetDMPeer(...a),
      },
      communityFriendship: {
        isBlocked: async () => false,
        areFriends: (...a: unknown[]) => mockAreFriends(...a),
      },
      communityAttachment: {
        createAttachment: (...a: unknown[]) => mockCreateAttachment(...a),
      },
    },
  }
})

const mockHandleAttachmentUpload = vi.fn()
const mockRunAttachmentUpload = vi.fn()
vi.mock("@/lib/community/server/upload.server", () => ({
  handleAttachmentUpload: (...a: unknown[]) => mockHandleAttachmentUpload(...a),
  runAttachmentUpload: (...a: unknown[]) => mockRunAttachmentUpload(...a),
}))

import { POST } from "./route"
import { checkRateLimit } from "@/lib/rate-limit"

// The path `[id]` carries the `resolve` placeholder for a bot (it addresses by
// `?target=`); a human puts the real channelId there.
function botReq(target: string | null, headers: Record<string, string> = {}): NextRequest {
  const q = target !== null ? `?target=${encodeURIComponent(target)}` : ""
  return new NextRequest(`http://localhost/api/community/channels/resolve/attachments${q}`, {
    method: "POST",
    headers: { ...(new Headers(headers).has("Authorization") ? {} : { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }), ...headers },
  })
}
const botCtx = { params: { id: "resolve" } } as any

describe("POST /api/community/channels/[id]/attachments — bot arm (folds attachmentUpload)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({ userId: "owner_1", machineId: "m_1", agentId: "bot_1", botUser: { isBot: true, deletedAt: null }, binding: { machineId: "m_1", isActive: true } })
    mockGetUserInternal.mockResolvedValue({ isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: true })
    mockCreateAttachment.mockResolvedValue({
      id: "att_1",
      filename: "hi.png",
      contentType: "image/png",
      size: 10,
      hasThumbnail: false,
    })
    mockHandleAttachmentUpload.mockResolvedValue({
      ok: true,
      r2Key: "channel/c1/uuid/hi.png",
      thumbnailR2Key: null,
      filename: "hi.png",
      contentType: "image/png",
      size: 10,
    })
  })

  it("shares the owner's upload cap across bots and stops before storage", async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce({ allowed: false, retryAfterSec: 9 })
    const response = await POST(botReq(null, { Authorization: "Bearer crk_abc" }), botCtx)
    expect(response.status).toBe(429)
    expect(response.headers.get("Retry-After")).toBe("9")
    expect(checkRateLimit).toHaveBeenCalledWith(expect.anything(), "community:upload", "owner_1")
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })

  it("401 without Authorization", async () => {
    const res = await POST(botReq("/studio#0042/general"), botCtx)
    expect(res.status).toBe(401)
  })

  it("accepts target-free upload with the existing response and uploader identity", async () => {
    const res = await POST(botReq(null, { Authorization: "Bearer crk_abc" }), botCtx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "att_1", filename: "hi.png", contentType: "image/png", size: 10, hasThumbnail: false })
    expect(mockResolveServerByNameForMember).not.toHaveBeenCalled()
    expect(mockCreateAttachment).toHaveBeenCalledWith(primaryDb, expect.objectContaining({ uploaderId: "bot_1" }))
  })

  it("rejects a target-free upload without authentication", async () => {
    expect((await POST(botReq(null), botCtx)).status).toBe(401)
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
  })

  it("preserves rejection of an explicitly empty legacy target", async () => {
    expect((await POST(botReq("", { Authorization: "Bearer crk_abc" }), botCtx)).status).toBe(400)
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
  })

  it("returns id + filename + contentType + size — no url, no r2Key", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "srv_1", parentChannelId: null },
    ])
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "srv_1", parentChannelId: null })

    const res = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      id: "att_1",
      filename: "hi.png",
      contentType: "image/png",
      size: 10,
      hasThumbnail: false,
    })
    // No leaked internals.
    expect(body.url).toBeUndefined()
    expect(body.r2Key).toBeUndefined()
    // Uploader tag threaded to the R2 primitive; the resolved id is used (not
    // the placeholder path id).
    expect(mockHandleAttachmentUpload).toHaveBeenCalledWith(expect.anything(), expect.anything())
    expect(mockGetPrimaryDb).toHaveBeenCalledOnce()
    expect(mockCreateAttachment).toHaveBeenCalledWith(primaryDb, expect.objectContaining({
      uploaderId: "bot_1",
      r2Key: "channel/c1/uuid/hi.png",
    }))
  })

  it("denies a bot DM attachment upload after unfriend", async () => {
    mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_1" })
    mockGetDMBetween.mockResolvedValue({ id: "dm_1", type: "dm" })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: null, createdAt: "2026-09-22" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
    mockAreFriends.mockResolvedValue(false)

    const res = await POST(botReq("/.dm/Peer#0001", {
      Authorization: "Bearer crk_abc",
    }), botCtx)

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "accepted friendship required" })
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })

  it("persists thumbnail key and dimensions, returning hasThumbnail true", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "srv_1", parentChannelId: null },
    ])
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "srv_1", parentChannelId: null })
    mockHandleAttachmentUpload.mockResolvedValue({
      ok: true,
      r2Key: "channel/c1/uuid/hi.png",
      thumbnailR2Key: "channel/c1/uuid/hi.png.thumbnail.jpg",
      filename: "hi.png",
      contentType: "image/png",
      size: 10,
      width: 640,
      height: 480,
    })
    const response = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(await response.json()).toMatchObject({ hasThumbnail: true })
    expect(mockCreateAttachment).toHaveBeenCalledWith(primaryDb, expect.objectContaining({
      thumbnailR2Key: "channel/c1/uuid/hi.png.thumbnail.jpg",
      width: 640,
      height: 480,
    }))
  })

  it("createAttachment throws → 500 JSON envelope, shared R2 content preserved", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "srv_1", parentChannelId: null },
    ])
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "srv_1", parentChannelId: null })
    mockCreateAttachment.mockRejectedValueOnce(new Error("d1_transient"))

    const res = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "internal error", code: "internal" })
    expect(mockR2Delete).not.toHaveBeenCalled()
  })

  it("D1 failure preserves original and thumbnail shared objects", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "srv_1", parentChannelId: null },
    ])
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "srv_1", parentChannelId: null })
    mockHandleAttachmentUpload.mockResolvedValue({
      ok: true,
      r2Key: "original-key",
      thumbnailR2Key: "thumbnail-key",
      filename: "hi.png",
      contentType: "image/png",
      size: 10,
    })
    mockCreateAttachment.mockRejectedValueOnce(new Error("d1"))
    expect((await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)).status).toBe(500)
    expect(mockR2Delete).not.toHaveBeenCalled()
  })

  it("pre-R2 throw (resolveTargetForMember errors) → 500 JSON, R2 delete NOT called", async () => {
    mockResolveServerByNameForMember.mockRejectedValueOnce(new Error("d1_outage"))
    const res = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "internal error", code: "internal" })
    expect(mockR2Delete).not.toHaveBeenCalled()
  })

  it("propagates handler failure response verbatim", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "srv_1", parentChannelId: null },
    ])
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "srv_1", parentChannelId: null })
    mockHandleAttachmentUpload.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "file too large" }), { status: 413 }),
    })

    const res = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(res.status).toBe(413)
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })

  it("persists validated X-Alook-Pii-Filters on bot uploads and fails closed (400) on malformed headers", async () => {
    const filters = [
      { filterId: "builtin.emails", filterName: "Email addresses" },
      { filterId: "custom.cn", filterName: "自定义隐私" }, // cjk-fixture
    ]
    const header = encodePiiAttachmentFiltersHeader(filters)
    const okRes = await POST(
      botReq(null, { Authorization: "Bearer crk_abc", [PII_ATTACHMENT_FILTERS_HEADER]: header }),
      botCtx,
    )
    expect(okRes.status).toBe(200)
    expect(mockCreateAttachment).toHaveBeenCalledWith(
      primaryDb,
      expect.objectContaining({
        uploaderId: "bot_1",
        piiFilters: serializePiiAttachmentFilters(filters),
      }),
    )

    mockCreateAttachment.mockClear()
    mockHandleAttachmentUpload.mockClear()
    const badRes = await POST(
      botReq(null, { Authorization: "Bearer crk_abc", [PII_ATTACHMENT_FILTERS_HEADER]: "not-valid-base64!" }),
      botCtx,
    )
    expect(badRes.status).toBe(400)
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })
  it("4A: overlaps bot target authorization with rate limit while keeping 429 precedence before storage", async () => {
    let rateResolved = false
    let targetStartedBeforeRateResolved = false
    let resolveRate!: (v: { allowed: false; retryAfterSec: number }) => void
    vi.mocked(checkRateLimit).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRate = resolve
        }),
    )
    mockResolveServerByNameForMember.mockImplementationOnce(async () => {
      targetStartedBeforeRateResolved = !rateResolved
      rateResolved = true
      resolveRate({ allowed: false, retryAfterSec: 7 })
      return []
    })

    const res = await POST(botReq("/studio#0042/general", { Authorization: "Bearer crk_abc" }), botCtx)
    expect(targetStartedBeforeRateResolved).toBe(true)
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("7")
    expect(mockHandleAttachmentUpload).not.toHaveBeenCalled()
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })
})

describe("POST /api/community/channels/[id]/attachments — human arm (re-homes channels/[id]/upload)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("delegates to runAttachmentUpload with the id-in-path ctx, returns its response unchanged", async () => {
    const helperResponse = new Response(JSON.stringify({ url: "/api/community/media/x", filename: "a.png" }), { status: 200 })
    mockRunAttachmentUpload.mockResolvedValueOnce(helperResponse)

    // Human session resolves — withAuth adopts { userId }.
    const { getAuth } = await import("@/lib/auth")
    ;(getAuth as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      api: {
        getSession: vi.fn(async () => ({
          headers: new Headers(),
          response: { user: { id: "u1", email: "u@t.com", isBot: false, deletedAt: null } },
        })),
      },
    })

    const req = new NextRequest("http://localhost/api/community/channels/c1/attachments", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [PII_ATTACHMENT_FILTERS_HEADER]: encodePiiAttachmentFiltersHeader([
          { filterId: "spoof", filterName: "Spoofed" },
        ]),
      },
    })
    const res = await POST(req, { params: { id: "c1" } } as any)
    expect(res).toBe(helperResponse)
    expect(mockRunAttachmentUpload).toHaveBeenCalledOnce()
    const args = mockRunAttachmentUpload.mock.calls[0]
    expect(args[0]).toBe(req)
    // The human arm forwards the id-in-path so the shared trunk resolves surface.
    expect(args[1]).toMatchObject({ userId: "u1", params: { id: "c1" } })
    // Bot-only pending-row insert never runs on the human arm.
    expect(mockCreateAttachment).not.toHaveBeenCalled()
  })
})

describe("POST /api/community/channels/[id]/attachments — work_thread_machine arm", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("uploads attachment owned by ownerUserId without posting a duplicate standalone empty message", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValueOnce({
      credentialId: "cred_1",
      userId: "owner_1",
      machineId: "mach_1",
      credentialHash: "h1",
      doName: "do_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_1",
      ownerUserId: "owner_1",
      machineId: "mach_1",
    })
    mockHandleAttachmentUpload.mockResolvedValueOnce({
      ok: true,
      r2Key: "wt/demo.html",
      thumbnailR2Key: null,
      filename: "demo.html",
      contentType: "text/html",
      size: 96,
    })
    mockCreateAttachment.mockResolvedValueOnce({
      id: "att_wt_1",
      filename: "demo.html",
    })

    const req = new NextRequest("http://localhost/api/community/channels/resolve/attachments", {
      method: "POST",
      headers: {
        Authorization: "Bearer cmk_machine_secret",
        "X-Work-Thread-Id": "wt_1",
      },
    })
    const res = await POST(req, botCtx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      id: "att_wt_1",
      filename: "demo.html",
      contentType: "text/html",
      size: 96,
      hasThumbnail: false,
    })
    expect(body.messageId).toBeUndefined()
    expect(mockCreateAttachment).toHaveBeenCalledWith(primaryDb, expect.objectContaining({
      uploaderId: "owner_1",
      r2Key: "wt/demo.html",
    }))
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })
})

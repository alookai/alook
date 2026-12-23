import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeExecutionCtx,
  makeHumanSession,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(),
  },
  communityServer: {
    getServer: vi.fn(),
    updateServerIconIfCurrent: vi.fn(),
    listUserServerSummariesByIds: vi.fn(),
  },
  communityInvite: {
    listServerInvites: vi.fn(),
    listServerManagerUserIds: vi.fn(),
    createInvite: vi.fn(),
  },
  communityChannel: {
    listReadableMessageChannelsForUser: vi.fn(),
    listChannelMembershipsForUserInChannels: vi.fn(),
  },
  communityMessage: {
    getMessagesByIdsInChannels: vi.fn(),
  },
  communityUserProfile: {
    getResourceProfiles: vi.fn(),
  },
  reliability: {
    claimIdempotencyKey: vi.fn(),
    completeIdempotencyKey: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "servers-ii-secret"

function makeEnv(overrides: Partial<ApiEnv> = {}) {
  return makeApiEnv(SECRET, {
    overrides: {
      COMMUNITY_MEDIA: {
        get: vi.fn(),
        put: vi.fn(async () => ({ httpEtag: '"etag-1"' })),
        delete: vi.fn(async () => undefined),
      } as unknown as R2Bucket,
      ...overrides,
    },
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_ii", makeEnv: () => makeEnv() })
const cookieHeader = (extra: Record<string, string> = {}) => ({
  Cookie: makeSignedSessionCookie(SECRET, "tok_ii"),
  ...extra,
})

describe("community/servers invites and icon routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMember.getMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])
    q.communityInvite.listServerManagerUserIds.mockResolvedValue(["human_1"])
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", ownerId: "human_1", invitePolicy: "everyone" })
    q.communityChannel.listReadableMessageChannelsForUser.mockResolvedValue([])
    q.communityMessage.getMessagesByIdsInChannels.mockResolvedValue([])
    q.communityChannel.listChannelMembershipsForUserInChannels.mockResolvedValue([])
    q.communityServer.listUserServerSummariesByIds.mockResolvedValue([
      {
        id: "srv_1",
        name: "studio",
        discriminator: "0042",
        description: "",
        ownerId: "human_1",
        icon: null,
        official: false,
        role: "owner",
        memberId: "mem_1",
      },
    ])
    q.communityUserProfile.getResourceProfiles.mockResolvedValue([
      {
        id: "human_1",
        name: "Alice",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
      },
    ])
  })

  it("handles icon 307 redirect, conditional 304, HEAD body cancel, and CAS POST upload with cleanup", async () => {
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", icon: "server-icon/srv_1/old-key" })
    const redirectRes = await req.raw("GET", "/api/community/servers/srv_1/icon?v=stale", {
      headers: cookieHeader(),
    })
    expect(redirectRes.status).toBe(307)
    expect(redirectRes.headers.get("Location")).toBe(
      "/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
    )

    const cancel = vi.fn(async () => undefined)
    const r2Get = vi.fn(async (_key: string, opts?: { onlyIf?: Headers }) => {
      if (opts?.onlyIf?.get("if-none-match") === '"etag-old"') {
        return { httpEtag: '"etag-old"', httpMetadata: { contentType: "image/png" } }
      }
      return { httpEtag: '"etag-old"', httpMetadata: { contentType: "image/png" }, body: { cancel } }
    })
    const mediaEnv = makeEnv({
      COMMUNITY_MEDIA: {
        get: r2Get,
        put: vi.fn(async () => ({ httpEtag: '"etag-new"' })),
        delete: vi.fn(async () => undefined),
      } as unknown as R2Bucket,
    })

    const notModified = await req.raw(
      "GET",
      "/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
      { headers: cookieHeader({ "If-None-Match": '"etag-old"' }), env: mediaEnv },
    )
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")
    expect(notModified.headers.get("Set-Cookie")).toBeNull()

    const headRes = await req.raw(
      "HEAD",
      "/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
      { headers: cookieHeader(), env: mediaEnv },
    )
    expect(headRes.status).toBe(200)
    expect(cancel).toHaveBeenCalledOnce()

    const form = new FormData()
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "icon.png", { type: "image/png" }))
    const waitUntil = vi.fn()
    q.communityServer.updateServerIconIfCurrent.mockResolvedValueOnce({ id: "srv_1" })
    const uploadRes = await req.human("POST", "/api/community/servers/srv_1/icon", {
      rawBody: form,
      env: mediaEnv,
      execCtx: { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    })
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toMatchObject({
      url: expect.stringContaining("/api/community/servers/srv_1/icon?v="),
    })
    expect(waitUntil).toHaveBeenCalled()
  })

  it("lists invites with contract bundle and creates invites with idempotency and cap 409", async () => {
    q.communityInvite.listServerInvites.mockResolvedValueOnce([
      { id: "inv_1", token: "tok123", maxUses: 5, uses: 0, expiresAt: null, createdAt: "2026-01-01T00:00:00.000Z", creatorId: "human_1" },
    ])
    const listRes = await req.human("GET", "/api/community/servers/srv_1/invites")
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      serverId: "srv_1",
    })

    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", ownerId: "human_1", invitePolicy: "everyone" })
    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    q.communityInvite.createInvite.mockResolvedValueOnce({
      id: "inv_2",
      token: "tok456",
      maxUses: 10,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const createRes = await req.human("POST", "/api/community/servers/srv_1/invites", {
      headers: { "Idempotency-Key": "inv-k1" },
      body: { maxUses: 10 },
    })
    expect(createRes.status).toBe(201)
    expect(q.reliability.completeIdempotencyKey).toHaveBeenCalledOnce()

    q.communityInvite.createInvite.mockResolvedValueOnce(null)
    expect((await req.human("POST", "/api/community/servers/srv_1/invites", { body: {} })).status).toBe(409)
  })

  it("blocks non-member GET /:id/icon with 403 before 307 or R2 read (RedTeam #3)", async () => {
    q.communityMember.getMember.mockResolvedValueOnce(null)
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", icon: "server-icon/srv_1/secret-key" })
    const env = makeEnv()
    const res = await req.raw("GET", "/api/community/servers/srv_1/icon?v=stale", {
      headers: cookieHeader(),
      env,
    })
    expect(res.status).toBe(403)
    expect(res.headers.get("Location")).toBeNull()
    expect(env.COMMUNITY_MEDIA.get).not.toHaveBeenCalled()
  })

  it("enforces invitePolicy & creator scoping on GET /:id/invites and narrows INVITE_CREATE fanout to admins + creator (RedTeam #2)", async () => {
    const allInvites = [
      { id: "inv_admin", token: "tok_admin", maxUses: 5, uses: 0, expiresAt: null, createdAt: "2026-01-01T00:00:00.000Z", creatorId: "owner_1" },
      { id: "inv_self", token: "tok_self", maxUses: 5, uses: 0, expiresAt: null, createdAt: "2026-01-01T00:00:00.000Z", creatorId: "human_1" },
    ]

    // Non-admin under admins_only -> 403
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "admins_only" })
    expect((await req.human("GET", "/api/community/servers/srv_1/invites")).status).toBe(403)

    // Non-admin under everyone -> only sees own invite, not admin's token
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "everyone" })
    q.communityInvite.listServerInvites.mockResolvedValueOnce(allInvites)
    const filteredList = await req.human("GET", "/api/community/servers/srv_1/invites")
    expect(filteredList.status).toBe(200)
    await expect(filteredList.json()).resolves.toMatchObject({
      invites: [{ id: "inv_self", token: "tok_self" }],
    })

    // POST /:id/invites fans out INVITE_CREATE ONLY to admins + creator (not regular members)
    const deliveredUsers: string[] = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/rate-limit/check")) return Response.json({ allowed: true })
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { userIds?: string[] }
      if (Array.isArray(parsed.userIds)) deliveredUsers.push(...parsed.userIds)
      return Response.json({ sent: 1 })
    })
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "everyone" })
    q.communityInvite.listServerManagerUserIds.mockResolvedValueOnce(["owner_1", "admin_1"])
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["owner_1", "admin_1", "human_1", "bystander_1"])
    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    q.communityInvite.createInvite.mockResolvedValueOnce({
      id: "inv_new",
      token: "tok_new",
      maxUses: null,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const exec = makeExecutionCtx()
    const createRes = await req.human("POST", "/api/community/servers/srv_1/invites", {
      body: {},
      env: makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher }),
      execCtx: exec.ctx,
    })
    expect(createRes.status).toBe(201)
    await exec.flush()
    expect(q.communityMember.listMemberUserIds).not.toHaveBeenCalled()
    expect(deliveredUsers.sort()).toEqual(["admin_1", "human_1", "owner_1"])
    expect(deliveredUsers).not.toContain("bystander_1")
  })

  it("rate-limits POST /:id/icon and POST /:id/invites with 429 + Retry-After before DB or body reads", async () => {
    const rateLimitedEnv = makeEnv({
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 41 })),
      } as unknown as Fetcher,
    })

    for (const path of ["/api/community/servers/srv_1/icon", "/api/community/servers/srv_1/invites"]) {
      let bodyPulls = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyPulls += 1
            controller.enqueue(new TextEncoder().encode("{}"))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      const res = await app.request(
        new Request(`https://alook.ai${path}`, {
          method: "POST",
          headers: cookieHeader({
            "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
            "Content-Type": path.endsWith("/icon") ? "multipart/form-data; boundary=---b" : "application/json",
          }),
          body: stream,
          duplex: "half",
        } as RequestInit),
        undefined,
        rateLimitedEnv,
      )
      expect(res.status, path).toBe(429)
      expect(res.headers.get("Retry-After")).toBe("41")
      expect(bodyPulls, path).toBe(0)
    }
    expect(q.communityMember.getMember).not.toHaveBeenCalled()
    expect(q.communityInvite.createInvite).not.toHaveBeenCalled()
  })

  it("aborts oversized chunked POST /:id/invites body early with 413 while preserving empty-body 201", async () => {
    const chunkSize = 4096
    const totalChunks = 64 // 256 KiB if fully read
    let pulledBytes = 0
    let sent = 0
    const body = new ReadableStream<Uint8Array>(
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

    const oversizedRes = await app.request(
      new Request("https://alook.ai/api/community/servers/srv_1/invites", {
        method: "POST",
        headers: cookieHeader({
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        }),
        body,
        duplex: "half",
      } as RequestInit),
      undefined,
      makeEnv(),
    )
    expect(oversizedRes.status).toBe(413)
    expect(pulledBytes).toBeLessThanOrEqual(4096 * 2)
    expect(q.communityInvite.createInvite).not.toHaveBeenCalled()

    q.communityInvite.createInvite.mockResolvedValueOnce({
      id: "inv_empty",
      token: "tok_empty",
      maxUses: null,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const emptyRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: cookieHeader({ "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) }),
      },
      makeEnv(),
    )
    expect(emptyRes.status).toBe(201)
  })

  it("bounds Idempotency-Key body reads on POST /:id/invites (413 early abort before claimIdempotencyKey) and supports empty-body create + replay", async () => {
    q.reliability.claimIdempotencyKey.mockReset()
    const chunkSize = 4096
    const totalChunks = 64
    let pulledBytes = 0
    let sent = 0
    const canceled = vi.fn()
    const oversizedChunked = new ReadableStream<Uint8Array>(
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
        cancel: canceled,
      },
      { highWaterMark: 0 },
    )

    const chunkedRes = await app.request(
      new Request("https://alook.ai/api/community/servers/srv_1/invites", {
        method: "POST",
        headers: cookieHeader({
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-oversized-chunked",
        }),
        body: oversizedChunked,
        duplex: "half",
      } as RequestInit),
      undefined,
      makeEnv(),
    )
    expect(chunkedRes.status).toBe(413)
    expect(pulledBytes).toBeLessThanOrEqual(4096 * 3)
    expect(canceled).toHaveBeenCalledOnce()
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()
    expect(q.communityInvite.createInvite).not.toHaveBeenCalled()

    let declaredPulls = 0
    const declaredStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          declaredPulls += 1
          controller.enqueue(new Uint8Array(10))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const declaredRes = await app.request(
      new Request("https://alook.ai/api/community/servers/srv_1/invites", {
        method: "POST",
        headers: cookieHeader({
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "Content-Length": String(4097),
          "Idempotency-Key": "idem-oversized-cl",
        }),
        body: declaredStream,
        duplex: "half",
      } as RequestInit),
      undefined,
      makeEnv(),
    )
    expect(declaredRes.status).toBe(413)
    expect(declaredPulls).toBe(0)
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()

    const emptyInvite = {
      id: "inv_idem_empty",
      token: "tok_idem_empty",
      maxUses: null,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    q.communityInvite.createInvite.mockResolvedValueOnce(emptyInvite)
    const createdRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: cookieHeader({
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Idempotency-Key": "idem-empty-ok",
        }),
      },
      makeEnv(),
    )
    expect(createdRes.status).toBe(201)
    expect(q.reliability.completeIdempotencyKey).toHaveBeenCalledOnce()
    const savedPayload = JSON.stringify({ invite: emptyInvite })

    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({
      kind: "replay",
      statusCode: 201,
      responseJson: savedPayload,
    })
    const replayRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: cookieHeader({
          "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION),
          "Idempotency-Key": "idem-empty-ok",
        }),
      },
      makeEnv(),
    )
    expect(replayRes.status).toBe(201)
    expect(replayRes.headers.get("Idempotency-Replayed")).toBe("true")
    await expect(replayRes.json()).resolves.toEqual({ invite: emptyInvite })
    expect(q.communityInvite.createInvite).toHaveBeenCalledTimes(1)
  })
})

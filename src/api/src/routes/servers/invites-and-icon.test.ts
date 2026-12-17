import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetMember = vi.fn()
const mockGetServer = vi.fn()
const mockUpdateServerIconIfCurrent = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockListServerManagerUserIds = vi.fn()
const mockListServerInvites = vi.fn()
const mockCreateInvite = vi.fn()
const mockListReadableMessageChannelsForUser = vi.fn()
const mockGetMessagesByIdsInChannels = vi.fn()
const mockListUserServerSummariesByIds = vi.fn()
const mockListChannelMembershipsForUserInChannels = vi.fn()
const mockGetResourceProfiles = vi.fn()
const mockClaimIdempotencyKey = vi.fn()
const mockCompleteIdempotencyKey = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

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
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
        updateServerIconIfCurrent: (...args: unknown[]) => mockUpdateServerIconIfCurrent(...args),
        listUserServerSummariesByIds: (...args: unknown[]) =>
          mockListUserServerSummariesByIds(...args),
      },
      communityInvite: {
        ...actual.queries.communityInvite,
        listServerInvites: (...args: unknown[]) => mockListServerInvites(...args),
        listServerManagerUserIds: (...args: unknown[]) => mockListServerManagerUserIds(...args),
        createInvite: (...args: unknown[]) => mockCreateInvite(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listReadableMessageChannelsForUser: (...args: unknown[]) =>
          mockListReadableMessageChannelsForUser(...args),
        listChannelMembershipsForUserInChannels: (...args: unknown[]) =>
          mockListChannelMembershipsForUserInChannels(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessagesByIdsInChannels: (...args: unknown[]) => mockGetMessagesByIdsInChannels(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getResourceProfiles: (...args: unknown[]) => mockGetResourceProfiles(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        claimIdempotencyKey: (...args: unknown[]) => mockClaimIdempotencyKey(...args),
        completeIdempotencyKey: (...args: unknown[]) => mockCompleteIdempotencyKey(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "servers-ii-secret"

function makeCookie(token = "tok_ii"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      get: vi.fn(),
      put: vi.fn(async () => ({ httpEtag: '"etag-1"' })),
      delete: vi.fn(async () => undefined),
    } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
    ...overrides,
  } as ApiEnv
}

describe("community/servers invites and icon routes", () => {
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
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    mockListMemberUserIds.mockResolvedValue(["human_1"])
    mockListServerManagerUserIds.mockResolvedValue(["human_1"])
    mockGetServer.mockResolvedValue({ id: "srv_1", ownerId: "human_1", invitePolicy: "everyone" })
    mockListReadableMessageChannelsForUser.mockResolvedValue([])
    mockGetMessagesByIdsInChannels.mockResolvedValue([])
    mockListChannelMembershipsForUserInChannels.mockResolvedValue([])
    mockListUserServerSummariesByIds.mockResolvedValue([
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
    mockGetResourceProfiles.mockResolvedValue([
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
    mockGetServer.mockResolvedValue({ id: "srv_1", icon: "server-icon/srv_1/old-key" })
    const redirectRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/icon?v=stale",
      { headers: { Cookie: makeCookie() } },
      makeEnv(),
    )
    expect(redirectRes.status).toBe(307)
    expect(redirectRes.headers.get("Location")).toBe(
      "/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
    )

    const cancel = vi.fn(async () => undefined)
    const r2Get = vi.fn(async (_key: string, opts?: { onlyIf?: Headers }) => {
      if (opts?.onlyIf?.get("if-none-match") === '"etag-old"') {
        return { httpEtag: '"etag-old"', httpMetadata: { contentType: "image/png" } }
      }
      return {
        httpEtag: '"etag-old"',
        httpMetadata: { contentType: "image/png" },
        body: { cancel },
      }
    })
    const mediaEnv = makeEnv({
      COMMUNITY_MEDIA: {
        get: r2Get,
        put: vi.fn(async () => ({ httpEtag: '"etag-new"' })),
        delete: vi.fn(async () => undefined),
      } as unknown as R2Bucket,
    })

    const notModified = await app.request(
      "https://alook.ai/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
      { headers: { Cookie: makeCookie(), "If-None-Match": '"etag-old"' } },
      mediaEnv,
    )
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")
    expect(notModified.headers.get("Set-Cookie")).toBeNull()

    const headRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/icon?v=server-icon%2Fsrv_1%2Fold-key",
      { method: "HEAD", headers: { Cookie: makeCookie() } },
      mediaEnv,
    )
    expect(headRes.status).toBe(200)
    expect(cancel).toHaveBeenCalledOnce()

    const form = new FormData()
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "icon.png", { type: "image/png" }))
    const waitUntil = vi.fn()
    mockUpdateServerIconIfCurrent.mockResolvedValueOnce({ id: "srv_1" })
    const uploadRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/icon",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: form,
      },
      mediaEnv,
      { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    )
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toMatchObject({
      url: expect.stringContaining("/api/community/servers/srv_1/icon?v="),
    })
    expect(waitUntil).toHaveBeenCalled()
  })

  it("lists invites with contract bundle and creates invites with idempotency and cap 409", async () => {
    mockListServerInvites.mockResolvedValueOnce([
      {
        id: "inv_1",
        token: "tok123",
        maxUses: 5,
        uses: 0,
        expiresAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        creatorId: "human_1",
      },
    ])
    const listRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      serverId: "srv_1",
    })

    mockGetServer.mockResolvedValue({ id: "srv_1", ownerId: "human_1", invitePolicy: "everyone" })
    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockCreateInvite.mockResolvedValueOnce({
      id: "inv_2",
      token: "tok456",
      maxUses: 10,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const createRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "Idempotency-Key": "inv-k1",
        },
        body: JSON.stringify({ maxUses: 10 }),
      },
      makeEnv(),
    )
    expect(createRes.status).toBe(201)
    expect(mockCompleteIdempotencyKey).toHaveBeenCalledOnce()

    mockCreateInvite.mockResolvedValueOnce(null)
    const capRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
      makeEnv(),
    )
    expect(capRes.status).toBe(409)
  })

  it("blocks non-member GET /:id/icon with 403 before 307 or R2 read (RedTeam #3)", async () => {
    mockGetMember.mockResolvedValueOnce(null)
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", icon: "server-icon/srv_1/secret-key" })
    const env = makeEnv()
    const res = await app.request(
      "https://alook.ai/api/community/servers/srv_1/icon?v=stale",
      { headers: { Cookie: makeCookie() } },
      env,
    )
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
    mockGetMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "admins_only" })
    const deniedList = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(deniedList.status).toBe(403)

    // Non-admin under everyone -> only sees own invite, not admin's token
    mockGetMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "everyone" })
    mockListServerInvites.mockResolvedValueOnce(allInvites)
    const filteredList = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(filteredList.status).toBe(200)
    await expect(filteredList.json()).resolves.toMatchObject({
      invites: [{ id: "inv_self", token: "tok_self" }],
    })

    // POST /:id/invites fans out INVITE_CREATE ONLY to admins + creator (not regular members)
    const deliveredUsers: string[] = []
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { userIds?: string[] }
      if (Array.isArray(parsed.userIds)) deliveredUsers.push(...parsed.userIds)
      return Response.json({ sent: 1 })
    })
    mockGetMember.mockResolvedValueOnce({ id: "mem_2", userId: "human_1", role: "member" })
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", invitePolicy: "everyone" })
    mockListServerManagerUserIds.mockResolvedValueOnce(["owner_1", "admin_1"])
    mockListMemberUserIds.mockResolvedValueOnce(["owner_1", "admin_1", "human_1", "bystander_1"])
    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockCreateInvite.mockResolvedValueOnce({
      id: "inv_new",
      token: "tok_new",
      maxUses: null,
      uses: 0,
      expiresAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const waitUntilPromises: Promise<unknown>[] = []
    const createRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/invites",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
      makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher }),
      {
        waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p) },
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext,
    )
    expect(createRes.status).toBe(201)
    await Promise.all(waitUntilPromises)
    expect(mockListMemberUserIds).not.toHaveBeenCalled()
    expect(deliveredUsers.sort()).toEqual(["admin_1", "human_1", "owner_1"])
    expect(deliveredUsers).not.toContain("bystander_1")
  })
})

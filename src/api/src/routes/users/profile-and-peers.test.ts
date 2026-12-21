import { MAX_SERVER_RAIL_REQUEST_BYTES, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUserSelf = vi.fn()
const mockUpdateUser = vi.fn()
const mockSearchUsersByName = vi.fn()
const mockGetLiveHumanAvatarState = vi.fn()
const mockPublishHumanAvatar = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotBindingWithOwner = vi.fn()
const mockGetLiveBotAvatar = vi.fn()
const mockPublishOwnedBotAvatar = vi.fn()
const mockGetProfile = vi.fn()
const mockGetPublicProfileForViewer = vi.fn()
const mockUpdateProfile = vi.fn()
const mockUpdateBotProfileAboutMe = vi.fn()
const mockListMemberServerIds = vi.fn()
const mockBlock = vi.fn()
const mockUnblock = vi.fn()
const mockListChannelRefDirectoryForUser = vi.fn()
const mockListFolders = vi.fn()
const mockReadServerRailSnapshot = vi.fn()
const mockApplyServerRailProjection = vi.fn()
const mockGetCoMemberUserIds = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockListGroupDmPeerUserIds = vi.fn()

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
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUserSelf: (...args: unknown[]) => mockGetUserSelf(...args),
        updateUser: (...args: unknown[]) => mockUpdateUser(...args),
        searchUsersByName: (...args: unknown[]) => mockSearchUsersByName(...args),
        getLiveHumanAvatarState: (...args: unknown[]) => mockGetLiveHumanAvatarState(...args),
        getLiveUserAvatarState: (...args: unknown[]) => mockGetLiveHumanAvatarState(...args),
        publishHumanAvatar: (...args: unknown[]) => mockPublishHumanAvatar(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getBotBindingWithOwner: (...args: unknown[]) => mockGetBotBindingWithOwner(...args),
        getLiveBotAvatar: (...args: unknown[]) => mockGetLiveBotAvatar(...args),
        publishOwnedBotAvatar: (...args: unknown[]) => mockPublishOwnedBotAvatar(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getProfile: (...args: unknown[]) => mockGetProfile(...args),
        getPublicProfileForViewer: (...args: unknown[]) => mockGetPublicProfileForViewer(...args),
        updateProfile: (...args: unknown[]) => mockUpdateProfile(...args),
        updateBotProfileAboutMe: (...args: unknown[]) => mockUpdateBotProfileAboutMe(...args),
        getResourceProfiles: vi.fn(async () => []),
      },
      communityMember: {
        ...actual.queries.communityMember,
        listMemberServerIds: (...args: unknown[]) => mockListMemberServerIds(...args),
        getCoMemberUserIds: (...args: unknown[]) => mockGetCoMemberUserIds(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        block: (...args: unknown[]) => mockBlock(...args),
        unblock: (...args: unknown[]) => mockUnblock(...args),
        getFriendUserIds: (...args: unknown[]) => mockGetFriendUserIds(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        listDmPeerUserIds: (...args: unknown[]) => mockListDmPeerUserIds(...args),
        listGroupDmPeerUserIds: (...args: unknown[]) => mockListGroupDmPeerUserIds(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChannelRefDirectoryForUser: (...args: unknown[]) =>
          mockListChannelRefDirectoryForUser(...args),
        listReadableMessageChannelsForUser: vi.fn(async () => []),
        listChannelMembershipsForUserInChannels: vi.fn(async () => []),
      },
      communityServer: {
        ...actual.queries.communityServer,
        listUserServerSummariesByIds: vi.fn(async () => []),
        listUserServers: vi.fn(async () => []),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessagesByIdsInChannels: vi.fn(async () => []),
      },
      communityServerFolder: {
        ...actual.queries.communityServerFolder,
        listFolders: (...args: unknown[]) => mockListFolders(...args),
      },
      communityServerRail: {
        ...actual.queries.communityServerRail,
        readServerRailSnapshot: (...args: unknown[]) => mockReadServerRailSnapshot(...args),
        applyServerRailProjection: (...args: unknown[]) => mockApplyServerRailProjection(...args),
      },
    },
  }
})

import { app } from "../../app"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import { uploadCommunityImageFile } from "../../services/server-icon-upload"

const SECRET = "users-profile-test-secret"
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  const r2Store = new Map<string, { body: Uint8Array; contentType: string; etag: string }>()
  return makeApiEnv(SECRET, {
    overrides: {
      EMAIL_BUCKET: {} as R2Bucket,
      COMMUNITY_MEDIA: {
        put: vi.fn(async (key: string, value: File | ArrayBuffer | Uint8Array, opts?: R2PutOptions) => {
          const buf =
            value instanceof Uint8Array
              ? value
              : value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : new Uint8Array(await value.arrayBuffer())
          const contentType =
            opts?.httpMetadata && !(opts.httpMetadata instanceof Headers)
              ? (opts.httpMetadata.contentType ?? "application/octet-stream")
              : "application/octet-stream"
          r2Store.set(key, { body: buf, contentType, etag: '"etag-1"' })
          return { key, httpEtag: '"etag-1"', size: buf.byteLength } as R2Object
        }),
        head: vi.fn(async (key: string) => {
          const entry = r2Store.get(key)
          return entry ? ({ key, httpEtag: entry.etag, size: entry.body.byteLength } as R2Object) : null
        }),
        get: vi.fn(async (key: string) => {
          const entry = r2Store.get(key)
          if (!entry) return null
          return {
            key,
            httpEtag: entry.etag,
            size: entry.body.byteLength,
            httpMetadata: { contentType: entry.contentType },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(entry.body)
                controller.close()
              },
            }),
            arrayBuffer: async () => entry.body.slice().buffer,
          } as unknown as R2ObjectBody
        }),
        delete: vi.fn(async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) r2Store.delete(k)
        }),
      } as unknown as R2Bucket,
      BUG_REPORTS: {} as R2Bucket,
      TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
      CACHE_KV: {} as KVNamespace,
      ...overrides,
    },
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_user", makeEnv: () => makeEnv() })

function makePngForm(filename: string): FormData {
  const form = new FormData()
  form.append("file", new File([PNG_MAGIC], filename, { type: "image/png" }))
  return form
}

describe("community/users profile, avatar, peers, search, rail & directory routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u_alice", email: "alice@example.test" }),
    )
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ userId: "u_owner", agentId: "b_1" }),
    )
    mockGetUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockGetCoMemberUserIds.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockListDmPeerUserIds.mockResolvedValue([])
    mockListGroupDmPeerUserIds.mockResolvedValue([])
  })

  it("handles GET /users/search for tagged and prefix queries plus length validation", async () => {
    const env = makeEnv()
    mockSearchUsersByName.mockResolvedValue([
      { id: "u_bob", name: "Bob", image: null, avatarVersion: 2, discriminator: "0042" },
    ])

    expect((await req.human("GET", "/api/community/users/search", { env })).status).toBe(400)

    const taggedRes = await req.human("GET", "/api/community/users/search?q=Bob%230042", { env })
    expect(taggedRes.status).toBe(200)
    expect(mockSearchUsersByName).toHaveBeenCalledWith(expect.anything(), "Bob", {
      excludeUserId: "u_alice",
      discriminator: "0042",
      limit: 20,
    })
    const body = (await taggedRes.json()) as { users: Array<{ id: string; discriminator: string }> }
    expect(body.users[0]).toMatchObject({ id: "u_bob", discriminator: "0042" })
  })

  it("handles GET/PATCH /users/me/profile with bot 403 field guard, human rename session_data clear, and bot machine push", async () => {
    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    const env = makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher })

    mockGetProfile.mockResolvedValue({ aboutMe: "Hello", bannerColor: "#112233", statusEmoji: null, statusText: null })
    mockGetUserSelf.mockResolvedValue({ id: "u_alice", name: "Alice", image: null, avatarVersion: 0, discriminator: "1234" })

    const getRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(getRes.status).toBe(200)
    expect(
      getRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=v1.u_alice.")),
    ).toBe(true)
    await expect(getRes.json()).resolves.toMatchObject({ id: "u_alice", name: "Alice" })

    expect(
      (await req.bot("PATCH", "/api/community/users/me/profile", { bearer: "crk_valid", body: { name: "RenamedBot" }, env })).status,
    ).toBe(403)

    mockGetPublicProfileForViewer.mockResolvedValue({
      id: "u_alice",
      name: "Alice New",
      discriminator: "1234",
      image: null,
      avatarVersion: 0,
      aboutMe: "Updated bio",
      bannerColor: "#aabbcc",
      statusEmoji: null,
      statusText: null,
      identity: { kind: "human" },
    })
    const renameRes = await req.human("PATCH", "/api/community/users/me/profile", {
      headers: { Cookie: `${makeSignedSessionCookie(SECRET, "tok_user")}; __Secure-better-auth.session_data.0=chunk0` },
      body: { name: "  Alice   New  ", aboutMe: "Updated bio", bannerColor: "#aabbcc" },
      env,
    })
    expect(renameRes.status).toBe(200)
    expect(mockUpdateUser).toHaveBeenCalledWith(expect.anything(), "u_alice", { name: "Alice New" })
    const setCookies = renameRes.headers.getSetCookie()
    expect(setCookies.some((c) => c.startsWith("__Secure-better-auth.session_data=; Max-Age=0"))).toBe(true)
    expect(setCookies.some((c) => c.startsWith("__Secure-better-auth.session_data.0=; Max-Age=0"))).toBe(true)

    mockGetBotBindingWithOwner.mockResolvedValue({ isActive: true, machineId: "m_1", ownerUserId: "u_owner" })
    mockGetUserPublic.mockResolvedValue({ id: "u_owner", name: "Owner", discriminator: "0001" })
    mockGetPublicProfileForViewer.mockResolvedValue({
      id: "b_1",
      name: "Helper",
      discriminator: "9999",
      image: null,
      avatarVersion: 0,
      aboutMe: "Bot bio",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
      identity: { kind: "bot", ownerProfile: { id: "u_owner" }, ownedByViewer: false },
    })
    const botPatch = await req.bot("PATCH", "/api/community/users/me/profile", {
      bearer: "crk_valid",
      body: { aboutMe: "Bot bio" },
      env,
    })
    expect(botPatch.status).toBe(200)
    expect(mockUpdateBotProfileAboutMe).toHaveBeenCalledWith(expect.anything(), "b_1", "Bot bio")
    expect(wsFetch).toHaveBeenCalledWith(expect.stringContaining("/community-machine/by-id/m_1/push"), expect.anything())
  })

  it("handles POST /users/me/avatar for human and bot plus GET /users/:userId/avatar 307 redirect", async () => {
    const env = makeEnv()
    mockPublishHumanAvatar.mockImplementation(async (_db, _uid, input: { objectKey: string }) => {
      const current = {
        id: "u_alice",
        image: "/api/community/users/u_alice/avatar",
        avatarVersion: 3,
        avatarObjectKey: input.objectKey,
      }
      mockGetLiveHumanAvatarState.mockResolvedValue(current)
      return {
        previous: { id: "u_alice", image: null, avatarVersion: 2, avatarObjectKey: null },
        current,
      }
    })

    const uploadRes = await req.human("POST", "/api/community/users/me/avatar", { rawBody: makePngForm("a.png"), env })
    expect(uploadRes.status).toBe(200)
    await expect(uploadRes.json()).resolves.toEqual({ url: "/api/community/users/u_alice/avatar?v=3", avatarVersion: 3 })
    expect(
      uploadRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-better-auth.session_data=; Max-Age=0")),
    ).toBe(true)

    const staleRedirect = await req.raw("GET", "/api/community/users/u_alice/avatar?v=1", {
      headers: { Cookie: makeSignedSessionCookie(SECRET, "tok_user") },
      env,
    })
    expect(staleRedirect.status).toBe(307)
    expect(staleRedirect.headers.get("Location")).toBe("/api/community/users/u_alice/avatar?v=3")

    mockGetBotOwnedBy.mockResolvedValue({ id: "b_1" })
    mockPublishOwnedBotAvatar.mockImplementation(async (_db, _bid, _oid, input: { objectKey: string }) => {
      mockGetLiveBotAvatar.mockResolvedValue({
        id: "b_1",
        image: "/api/community/bots/b_1/avatar",
        avatarVersion: 2,
        avatarObjectKey: input.objectKey,
      })
      return {
        previous: { avatarVersion: 1, avatarObjectKey: null },
        current: { avatarVersion: 2, avatarObjectKey: input.objectKey },
      }
    })
    const botUpload = await req.bot("POST", "/api/community/users/me/avatar", {
      bearer: "crk_valid",
      rawBody: makePngForm("b.png"),
      env,
    })
    expect(botUpload.status).toBe(200)
    await expect(botUpload.json()).resolves.toEqual({ url: "/api/community/users/b_1/avatar?v=2", avatarVersion: 2 })
  })

  it("handles GET /:userId/profile, POST /:userId/block|unblock, channel-directory, server-folders & PATCH server-rail", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true }))
    const env = makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher })

    mockGetPublicProfileForViewer.mockResolvedValue({
      id: "u_bob",
      name: "Bob",
      discriminator: "0002",
      image: null,
      avatarVersion: 0,
      aboutMe: "",
      bannerColor: null,
      statusEmoji: null,
      statusText: null,
      identity: {
        kind: "bot",
        ownerProfile: { id: "u_alice", name: "Alice", discriminator: "1234", handle: "Alice#1234", image: null, avatarVersion: 0 },
        ownedByViewer: true,
        runtime: { model: "claude-sonnet" },
      },
    })
    mockListMemberServerIds.mockResolvedValueOnce(["s1", "s2"]).mockResolvedValueOnce(["s2", "s3"])
    const cardRes = await req.human("GET", "/api/community/users/u_bob/profile", { env })
    expect(cardRes.status).toBe(200)
    const cardJson = (await cardRes.json()) as { mutualServers: number; runtime?: unknown }
    expect(cardJson.mutualServers).toBe(1)
    expect(cardJson.runtime).toBeUndefined()

    expect((await req.human("POST", "/api/community/users/u_alice/block", { env })).status).toBe(400)

    mockGetUserPublic.mockResolvedValue({ id: "u_bob", name: "Bob", discriminator: "0002" })
    mockBlock.mockResolvedValue({ row: { id: "f1", status: "blocked" }, removedFriendshipId: "f_old", broadcasts: [] })
    expect((await req.human("POST", "/api/community/users/u_bob/block", { env })).status).toBe(200)
    expect(wsFetch).toHaveBeenCalled()

    mockUnblock.mockResolvedValue({ id: "f1" })
    const unblockRes = await req.human("POST", "/api/community/users/u_bob/unblock", { env })
    expect(unblockRes.status).toBe(200)
    await expect(unblockRes.json()).resolves.toEqual({ ok: true, removed: { id: "f1" } })

    mockListChannelRefDirectoryForUser.mockResolvedValue([])
    expect((await req.human("GET", "/api/community/users/me/channel-directory", { env })).status).toBe(200)

    mockListFolders.mockResolvedValue([])
    expect((await req.human("GET", "/api/community/users/me/server-folders", { env })).status).toBe(200)

    const oversizedRail = await req.human("PATCH", "/api/community/users/me/server-rail", {
      headers: { "Content-Type": "application/json" },
      rawBody: "x".repeat(MAX_SERVER_RAIL_REQUEST_BYTES + 1),
      env,
    })
    expect(oversizedRail.status).toBe(413)

    mockReadServerRailSnapshot.mockResolvedValue({
      topOrder: [{ kind: "server", id: "s1" }, { kind: "server", id: "s2" }],
      serverIds: ["s1", "s2"],
      folderIds: [],
      folders: {},
    })
    mockApplyServerRailProjection.mockResolvedValue(undefined)
    const railRes = await req.human("PATCH", "/api/community/users/me/server-rail", {
      body: { commands: [{ kind: "reorder-top-level", entries: [{ kind: "server", id: "s2" }, { kind: "server", id: "s1" }] }] },
      env,
    })
    expect(railRes.status).toBe(200)
    expect(mockApplyServerRailProjection).toHaveBeenCalledOnce()
    expect(wsFetch).toHaveBeenCalledWith(
      expect.stringContaining("/broadcast"),
      expect.objectContaining({ body: expect.stringContaining(WS_EVENTS.SERVER_RAIL_CHANGED) }),
    )
  })

  it("rejects disguised HTML avatar uploads via magic-byte sniffing and sets nosniff + sandbox CSP on media responses", async () => {
    const putMock = vi.fn(async () => {})
    const form = new FormData()
    form.append("file", new File(["<svg onload=alert(1)>"], "evil.png", { type: "image/png" }))
    const badRes = await uploadCommunityImageFile(
      new Request("https://alook.ai/api/community/users/me/avatar", { method: "POST", body: form }),
      { put: putMock } as unknown as R2Bucket,
      { id: "f1", key: "user-avatar/u1/f1", url: "/api/community/users/u1/avatar", label: "avatar" },
    )
    expect(badRes).toMatchObject({ ok: false, status: 400 })
    expect(putMock).not.toHaveBeenCalled()

    const mediaRes = await getConditionalMediaResponse(
      {
        get: vi.fn(async () => ({
          httpEtag: '"etag-1"',
          httpMetadata: { contentType: "image/png" },
          body: PNG_MAGIC,
        })),
      } as unknown as R2Bucket,
      "user-avatar/u1/f1",
      new Request("https://alook.ai/api/community/users/u1/avatar"),
      { cacheControl: "private, max-age=60" },
    )
    expect(mediaRes?.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(mediaRes?.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
  })
})

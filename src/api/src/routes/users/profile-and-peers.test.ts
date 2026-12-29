import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, MAX_SERVER_RAIL_REQUEST_BYTES, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeFakeR2Bucket,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUserPublic: vi.fn(),
    getUserSelf: vi.fn(),
    updateUser: vi.fn(),
    searchUsersByName: vi.fn(),
    getLiveHumanAvatarState: vi.fn(),
    getLiveUserAvatarState: (...args: unknown[]) => q.user.getLiveHumanAvatarState(...args),
    publishHumanAvatar: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getBotBindingWithOwner: vi.fn(),
    getLiveBotAvatar: vi.fn(),
    publishOwnedBotAvatar: vi.fn(),
  },
  communityUserProfile: {
    getProfile: vi.fn(),
    getNotifyBotMemoryUpdates: vi.fn(async () => true),
    getPublicProfileForViewer: vi.fn(),
    getPublicProfileCardInputs: vi.fn(),
    updateProfile: vi.fn(),
    updateBotProfileAboutMe: vi.fn(),
    getResourceProfiles: vi.fn(async () => []),
  },
  communityMember: {
    listMemberServerIds: vi.fn(),
    getCoMemberUserIds: vi.fn(),
  },
  communityFriendship: {
    block: vi.fn(),
    unblock: vi.fn(),
    getFriendUserIds: vi.fn(),
  },
  communityDm: {
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityChannel: {
    listChannelRefDirectoryForUser: vi.fn(),
    listReadableMessageChannelsForUser: vi.fn(async () => []),
    listChannelMembershipsForUserInChannels: vi.fn(async () => []),
  },
  communityServer: {
    listUserServerSummariesByIds: vi.fn(async () => []),
    listUserServers: vi.fn(async () => []),
  },
  communityMessage: {
    getMessagesByIdsInChannels: vi.fn(async () => []),
  },
  communityServerFolder: {
    listFolders: vi.fn(),
  },
  communityServerRail: {
    readServerRailSnapshot: vi.fn(),
    applyServerRailProjection: vi.fn(),
  },
  communityBatchReads: {
    batchReadSelfProfile: vi.fn(),
  },
  productAnalytics: {
    getPendingFirstHumanMessage: vi.fn(async () => null),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import { uploadCommunityImageFile } from "../../services/server-icon-upload"

const SECRET = "users-profile-test-secret"
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return makeApiEnv(SECRET, {
    overrides: {
      EMAIL_BUCKET: {} as R2Bucket,
      COMMUNITY_MEDIA: makeFakeR2Bucket().bucket,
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
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u_alice", email: "alice@example.test" }),
    )
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ userId: "u_owner", agentId: "b_1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMember.getCoMemberUserIds.mockResolvedValue([])
    q.communityFriendship.getFriendUserIds.mockResolvedValue([])
    q.communityDm.listDmPeerUserIds.mockResolvedValue([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
  })

  it("handles GET /users/search for tagged and prefix queries plus length validation", async () => {
    const env = makeEnv()
    q.user.searchUsersByName.mockResolvedValue([
      { id: "u_bob", name: "Bob", image: null, avatarVersion: 2, discriminator: "0042" },
    ])

    expect((await req.human("GET", "/api/community/users/search", { env })).status).toBe(400)

    const taggedRes = await req.human("GET", "/api/community/users/search?q=Bob%230042", { env })
    expect(taggedRes.status).toBe(200)
    expect(q.user.searchUsersByName).toHaveBeenCalledWith(expect.anything(), "Bob", {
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

    q.communityUserProfile.getProfile.mockResolvedValue({
      aboutMe: "Hello",
      bannerColor: "#112233",
      statusEmoji: null,
      statusText: null,
      notifyBotMemoryUpdates: 0,
    })
    q.user.getUserSelf.mockResolvedValue({ id: "u_alice", name: "Alice", image: null, avatarVersion: 0, discriminator: "1234" })

    const getRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(getRes.status).toBe(200)
    expect(
      getRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=v1.u_alice.")),
    ).toBe(true)
    await expect(getRes.json()).resolves.toMatchObject({ id: "u_alice", name: "Alice", notifyBotMemoryUpdates: false })

    expect(
      (await req.bot("PATCH", "/api/community/users/me/profile", { bearer: "crk_valid", body: { name: "RenamedBot" }, env })).status,
    ).toBe(403)

    q.communityUserProfile.updateProfile.mockResolvedValueOnce({
      userId: "u_alice",
      aboutMe: "Updated bio",
      bannerColor: "#aabbcc",
      statusEmoji: null,
      statusText: "",
      notifyBotMemoryUpdates: 0,
    })
    q.communityUserProfile.getPublicProfileForViewer.mockResolvedValue({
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
    await expect(renameRes.json()).resolves.toMatchObject({
      id: "u_alice",
      name: "Alice New",
      notifyBotMemoryUpdates: false,
    })
    expect(q.communityUserProfile.getNotifyBotMemoryUpdates).not.toHaveBeenCalled()
    expect(q.user.updateUser).toHaveBeenCalledWith(expect.anything(), "u_alice", { name: "Alice New" })
    const setCookies = renameRes.headers.getSetCookie()
    expect(setCookies.some((c) => c.startsWith("__Secure-better-auth.session_data=; Max-Age=0"))).toBe(true)
    expect(setCookies.some((c) => c.startsWith("__Secure-better-auth.session_data.0=; Max-Age=0"))).toBe(true)

    q.communityUserProfile.getNotifyBotMemoryUpdates.mockResolvedValueOnce(false)
    const nameOnlyRes = await req.human("PATCH", "/api/community/users/me/profile", {
      body: { name: "Alice Renamed" },
      env,
    })
    expect(nameOnlyRes.status).toBe(200)
    await expect(nameOnlyRes.json()).resolves.toMatchObject({ notifyBotMemoryUpdates: false })
    expect(q.communityUserProfile.getNotifyBotMemoryUpdates).toHaveBeenCalledWith(expect.anything(), "u_alice")

    q.communityBot.getBotBindingWithOwner.mockResolvedValue({ isActive: true, machineId: "m_1", ownerUserId: "u_owner" })
    q.user.getUserPublic.mockResolvedValue({ id: "u_owner", name: "Owner", discriminator: "0001" })
    q.communityUserProfile.getPublicProfileForViewer.mockResolvedValue({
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
    expect(q.communityUserProfile.updateBotProfileAboutMe).toHaveBeenCalledWith(expect.anything(), "b_1", "Bot bio")
    expect(wsFetch).toHaveBeenCalledWith(expect.stringContaining("/community-machine/by-id/m_1/push"), expect.anything())
  })

  it("batches GET /users/me/profile in one D1 wave when db.batch is available and filters pendingFirstHumanMessage by 30d window", async () => {
    const dbServices = await import("../../services/db")
    const batchDb = { batch: vi.fn() }
    vi.mocked(dbServices.getDb)
      .mockReturnValueOnce(batchDb as never)
      .mockReturnValueOnce(batchDb as never)
      .mockReturnValueOnce(batchDb as never)
      .mockReturnValueOnce(batchDb as never)
      .mockReturnValueOnce(batchDb as never)
    const env = makeEnv()

    const recentCreatedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
    q.communityBatchReads.batchReadSelfProfile.mockResolvedValueOnce({
      profile: { aboutMe: "Batched bio", bannerColor: "#112233", statusEmoji: null, statusText: null },
      viewer: { id: "u_alice", name: "Alice", image: null, avatarVersion: 1, discriminator: "1234", createdAt: recentCreatedAt },
      pendingFirstHumanMessage: { entrySource: "web_landing" },
    })
    const recentRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(recentRes.status).toBe(200)
    await expect(recentRes.json()).resolves.toMatchObject({
      id: "u_alice",
      aboutMe: "Batched bio",
      pendingFirstHumanMessage: "web_landing",
    })
    expect(q.communityBatchReads.batchReadSelfProfile).toHaveBeenLastCalledWith(batchDb, "u_alice", { includePendingFirstHumanMessage: true })
    expect(q.communityUserProfile.getProfile).not.toHaveBeenCalled()
    expect(q.user.getUserSelf).not.toHaveBeenCalled()

    const oldCreatedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString()
    q.communityBatchReads.batchReadSelfProfile.mockResolvedValueOnce({
      profile: null,
      viewer: { id: "u_alice", name: "Alice", image: null, avatarVersion: 1, discriminator: "1234", createdAt: oldCreatedAt },
      pendingFirstHumanMessage: { entrySource: "web_landing" },
    })
    const oldRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(oldRes.status).toBe(200)
    const oldBody = (await oldRes.json()) as Record<string, unknown>
    expect(oldBody.pendingFirstHumanMessage).toBeUndefined()

    q.communityBatchReads.batchReadSelfProfile.mockResolvedValueOnce({
      profile: null,
      viewer: { id: "b_1", name: "Helper", image: null, avatarVersion: 0, discriminator: "9999", createdAt: recentCreatedAt },
      pendingFirstHumanMessage: null,
    })
    const botRes = await req.bot("GET", "/api/community/users/me/profile", { bearer: "crk_valid", env })
    expect(botRes.status).toBe(200)
    expect(q.communityBatchReads.batchReadSelfProfile).toHaveBeenLastCalledWith(batchDb, "b_1", { includePendingFirstHumanMessage: false })

    q.communityBatchReads.batchReadSelfProfile.mockResolvedValueOnce({
      profile: null,
      viewer: null,
      pendingFirstHumanMessage: null,
    })
    const missingRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(missingRes.status).toBe(404)

    // Retryable D1 transient errors must rethrow directly without triggering the rollout-skew 2-query fallback
    q.communityBatchReads.batchReadSelfProfile.mockClear()
    q.communityBatchReads.batchReadSelfProfile.mockRejectedValueOnce(new Error("D1_ERROR: database is locked"))
    const transientRes = await req.human("GET", "/api/community/users/me/profile", { env })
    expect(transientRes.status).toBe(503)
    expect(transientRes.headers.get("Retry-After")).toBe("1")
    expect(q.communityBatchReads.batchReadSelfProfile).toHaveBeenCalledTimes(1)
  })

  it("handles POST /users/me/avatar for human and bot plus GET /users/:userId/avatar 307 redirect", async () => {
    const env = makeEnv()
    q.user.publishHumanAvatar.mockImplementation(async (_db, _uid, input: { objectKey: string }) => {
      const current = {
        id: "u_alice",
        image: "/api/community/users/u_alice/avatar",
        avatarVersion: 3,
        avatarObjectKey: input.objectKey,
      }
      q.user.getLiveHumanAvatarState.mockResolvedValue(current)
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

    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "b_1" })
    q.communityBot.publishOwnedBotAvatar.mockImplementation(async (_db, _bid, _oid, input: { objectKey: string }) => {
      q.communityBot.getLiveBotAvatar.mockResolvedValue({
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

    q.communityUserProfile.getPublicProfileForViewer.mockResolvedValue({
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
    q.communityMember.listMemberServerIds.mockResolvedValueOnce(["s1", "s2"]).mockResolvedValueOnce(["s2", "s3"])
    const cardRes = await req.human("GET", "/api/community/users/u_bob/profile", { env })
    expect(cardRes.status).toBe(200)
    const cardJson = (await cardRes.json()) as { mutualServers: number; runtime?: unknown }
    expect(cardJson.mutualServers).toBe(1)
    expect(cardJson.runtime).toBeUndefined()

    expect((await req.human("POST", "/api/community/users/u_alice/block", { env })).status).toBe(400)

    q.user.getUserPublic.mockResolvedValue({ id: "u_bob", name: "Bob", discriminator: "0002" })
    q.communityFriendship.block.mockResolvedValue({ row: { id: "f1", status: "blocked" }, removedFriendshipId: "f_old", broadcasts: [] })
    expect((await req.human("POST", "/api/community/users/u_bob/block", { env })).status).toBe(200)
    expect(wsFetch).toHaveBeenCalled()

    q.communityFriendship.unblock.mockResolvedValue({ id: "f1" })
    const unblockRes = await req.human("POST", "/api/community/users/u_bob/unblock", { env })
    expect(unblockRes.status).toBe(200)
    await expect(unblockRes.json()).resolves.toEqual({ ok: true, removed: { id: "f1" } })

    q.communityChannel.listChannelRefDirectoryForUser.mockResolvedValue([])
    expect((await req.human("GET", "/api/community/users/me/channel-directory", { env })).status).toBe(200)

    q.communityServerFolder.listFolders.mockResolvedValue([])
    expect((await req.human("GET", "/api/community/users/me/server-folders", { env })).status).toBe(200)

    const oversizedRail = await req.human("PATCH", "/api/community/users/me/server-rail", {
      headers: { "Content-Type": "application/json" },
      rawBody: "x".repeat(MAX_SERVER_RAIL_REQUEST_BYTES + 1),
      env,
    })
    expect(oversizedRail.status).toBe(413)

    q.communityServerRail.readServerRailSnapshot.mockResolvedValue({
      topOrder: [{ kind: "server", id: "s1" }, { kind: "server", id: "s2" }],
      serverIds: ["s1", "s2"],
      folderIds: [],
      folders: {},
    })
    q.communityServerRail.applyServerRailProjection.mockResolvedValue(undefined)
    const railRes = await req.human("PATCH", "/api/community/users/me/server-rail", {
      body: { commands: [{ kind: "reorder-top-level", entries: [{ kind: "server", id: "s2" }, { kind: "server", id: "s1" }] }] },
      env,
    })
    expect(railRes.status).toBe(200)
    expect(q.communityServerRail.applyServerRailProjection).toHaveBeenCalledOnce()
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

  it("rate-limits POST /users/me/avatar (human & bot) with 429 + Retry-After before reading multipart body or touching R2", async () => {
    const { bucket, put } = makeFakeR2Bucket()
    const env = makeEnv({
      COMMUNITY_MEDIA: bucket,
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 31 })),
      } as unknown as Fetcher,
    })

    for (const kind of ["human", "bot"] as const) {
      let bodyPulls = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyPulls += 1
            controller.enqueue(PNG_MAGIC)
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      const res = kind === "human"
        ? await app.request(
            new Request("https://alook.ai/api/community/users/me/avatar", {
              method: "POST",
              headers: {
                Cookie: makeSignedSessionCookie(SECRET, "tok_user"),
                [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
                "Content-Type": "multipart/form-data; boundary=---test",
              },
              body: stream,
              duplex: "half",
            } as RequestInit),
            undefined,
            env,
          )
        : await app.request(
            new Request("https://alook.ai/api/community/users/me/avatar", {
              method: "POST",
              headers: {
                Authorization: "Bearer crk_bot_tok",
                "Content-Type": "multipart/form-data; boundary=---test",
              },
              body: stream,
              duplex: "half",
            } as RequestInit),
            undefined,
            env,
          )
      expect(res.status, kind).toBe(429)
      expect(res.headers.get("Retry-After")).toBe("31")
      expect(bodyPulls, kind).toBe(0)
    }
    expect(put).not.toHaveBeenCalled()
  })

  it("aborts oversized (>2 MiB) multipart stream early with 413 in uploadCommunityImageFile without buffering 25 MiB", async () => {
    const putMock = vi.fn(async () => {})
    const boundary = "----alook-bound-test"
    const header = new TextEncoder().encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.png"\r\nContent-Type: image/png\r\n\r\n`,
    )
    const chunkSize = 256 * 1024
    const totalChunks = 100 // ~25 MiB if fully read
    let pulledBytes = 0
    let chunkIndex = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex === 0) {
          pulledBytes += header.byteLength
          controller.enqueue(header)
          chunkIndex += 1
          return
        }
        if (chunkIndex <= totalChunks) {
          const chunk = new Uint8Array(chunkSize)
          pulledBytes += chunk.byteLength
          controller.enqueue(chunk)
          chunkIndex += 1
          return
        }
        controller.close()
      },
    })

    const res = await uploadCommunityImageFile(
      new Request("https://alook.ai/api/community/users/me/avatar", {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
        duplex: "half",
      } as RequestInit),
      { put: putMock } as unknown as R2Bucket,
      { id: "f1", key: "user-avatar/u1/f1", url: "/api/community/users/u1/avatar", label: "avatar" },
    )
    expect(res).toMatchObject({ ok: false, status: 413 })
    expect(putMock).not.toHaveBeenCalled()
    expect(pulledBytes).toBeLessThan(2 * 1024 * 1024)
  })

  it("aborts oversized chunked PATCH /users/me/server-rail stream early with 413 without reading past MAX_SERVER_RAIL_REQUEST_BYTES", async () => {
    const env = makeEnv()
    const chunkSize = 64 * 1024
    const totalChunks = 32 // 2 MiB if fully read
    let pulledBytes = 0
    let sent = 0
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent >= totalChunks) {
            controller.close()
            return
          }
          const chunk = new Uint8Array(chunkSize).fill(0x78)
          pulledBytes += chunk.byteLength
          sent += 1
          controller.enqueue(chunk)
        },
      },
      { highWaterMark: 0 },
    )

    const res = await app.request(
      new Request("https://alook.ai/api/community/users/me/server-rail", {
        method: "PATCH",
        headers: {
          Cookie: makeSignedSessionCookie(SECRET, "tok_user"),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body,
        duplex: "half",
      } as RequestInit),
      undefined,
      env,
    )
    expect(res.status).toBe(413)
    expect(pulledBytes).toBeLessThanOrEqual(MAX_SERVER_RAIL_REQUEST_BYTES + chunkSize)
    expect(q.communityServerRail.applyServerRailProjection).not.toHaveBeenCalled()
  })

  it("broadcasts FRIEND_UNBLOCK to both sides on POST /users/:userId/unblock only when a block existed", async () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") wsPayloads.push(JSON.parse(init.body) as Record<string, unknown>)
        return Response.json({ sent: 1 })
      }),
    })

    q.communityFriendship.unblock.mockResolvedValueOnce({ id: "blk_1" })
    const res = await req.human("POST", "/api/community/users/u_target/unblock", { env })
    expect(res.status).toBe(200)
    const deliveries = wsPayloads.flatMap((p) => (Array.isArray(p.deliveries) ? p.deliveries : []))
    expect(deliveries).toEqual([
      {
        userId: "u_target",
        event: expect.objectContaining({ type: WS_EVENTS.FRIEND_UNBLOCK, userId: "u_alice" }),
      },
      {
        userId: "u_alice",
        event: expect.objectContaining({
          type: WS_EVENTS.FRIEND_UNBLOCK,
          userId: "u_target",
          unblockedByViewer: true,
        }),
      },
    ])

    wsPayloads.length = 0
    q.communityFriendship.unblock.mockResolvedValueOnce(null)
    const noopRes = await req.human("POST", "/api/community/users/u_target/unblock", { env })
    expect(noopRes.status).toBe(200)
    expect(wsPayloads).toEqual([])
  })

  it("batches GET /:userId/profile in one D1 wave when db.batch is available", async () => {
    const dbServices = await import("../../services/db")
    const batchDb = { batch: vi.fn() }
    vi.mocked(dbServices.getDb)
      .mockReturnValueOnce(batchDb as never)
      .mockReturnValueOnce(batchDb as never)
    const env = makeEnv()

    q.communityMember.listMemberServerIds.mockClear()
    q.communityUserProfile.getPublicProfileForViewer.mockClear()
    q.communityUserProfile.getPublicProfileCardInputs.mockResolvedValueOnce({
      profile: {
        id: "b_own",
        name: "Helper",
        discriminator: "6011",
        image: null,
        avatarVersion: 1,
        aboutMe: "Own bot bio",
        bannerColor: null,
        statusEmoji: "🔥",
        statusText: "Working",
        identity: {
          kind: "bot",
          runtime: "claude",
          ownerProfile: { id: "u_alice", handle: "Alice#1234" },
          ownedByViewer: true,
        },
      },
      viewerServerIds: ["s1", "s2"],
      targetServerIds: ["s2", "s3"],
    })
    const cardRes = await req.human("GET", "/api/community/users/b_own/profile?serverId=s2", {
      headers: { "x-alook-profile-runtime": "1" },
      env,
    })
    expect(cardRes.status).toBe(200)
    await expect(cardRes.json()).resolves.toMatchObject({
      id: "b_own",
      kind: "bot",
      runtime: "claude",
      ownedByViewer: true,
      aboutMe: "Own bot bio",
      mutualServers: 1,
    })
    expect(q.communityUserProfile.getPublicProfileCardInputs).toHaveBeenCalledWith(batchDb, "b_own", "u_alice")
    expect(q.communityUserProfile.getPublicProfileForViewer).not.toHaveBeenCalled()
    expect(q.communityMember.listMemberServerIds).not.toHaveBeenCalled()

    q.communityUserProfile.getPublicProfileCardInputs.mockClear()
    const unauthRes = await req.raw("GET", "/api/community/users/b_own/profile", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      env,
    })
    expect(unauthRes.status).toBe(401)
    expect(q.communityUserProfile.getPublicProfileCardInputs).not.toHaveBeenCalled()

    const botActorRes = await req.human("GET", "/api/community/users/b_own/profile", {
      headers: { "x-alook-bot-id": "b_1" },
      env,
    })
    expect(botActorRes.status).toBe(403)
    expect(q.communityUserProfile.getPublicProfileCardInputs).not.toHaveBeenCalled()

    q.communityUserProfile.getPublicProfileCardInputs.mockResolvedValueOnce({
      profile: null,
      viewerServerIds: ["s1"],
      targetServerIds: [],
    })
    const missingRes = await req.human("GET", "/api/community/users/u_missing/profile", { env })
    expect(missingRes.status).toBe(404)
  })
})

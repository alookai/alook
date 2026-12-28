import { BUSINESS_SCHEMA_VERSION, COMMUNITY_DELIVERY_OPERATION_ID_HEADER, deriveCommunityDeliveryOperationId, WS_EVENTS, type MessageDeliveryBatch } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockSharedDbQueries } from "../routes/route-test-helpers"
import { broadcastCommunityDeliveries, broadcastToUsers } from "./broadcast"
import { publishServerMemberLeaves } from "./fanout"
import { API_IDEMPOTENCY_REPLAYED_HEADER, withIdempotency } from "./idempotency"
import { sendMessageDeliveryBatch } from "./message-delivery-transport"
import { offlineMachineOwnedBotRuntime, syncServerRoomPresence } from "./presence"
import { getConditionalMediaResponse } from "./r2-conditional-media"
import { checkRateLimit, resolveRateLimitMaxMultiplier } from "./rate-limit"

const mockClaimIdempotencyKey = vi.fn()
const mockCompleteIdempotencyKey = vi.fn()
const mockReleaseIdempotencyKey = vi.fn()
const mockListMemberUserIds = vi.fn()

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    communityMember: { listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args) },
    reliability: {
      claimIdempotencyKey: (...args: unknown[]) => mockClaimIdempotencyKey(...args),
      completeIdempotencyKey: (...args: unknown[]) => mockCompleteIdempotencyKey(...args),
      releaseIdempotencyKey: (...args: unknown[]) => mockReleaseIdempotencyKey(...args),
    },
  }),
)

describe("shared Phase 2 services", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("clamps RATE_LIMIT_MAX_MULTIPLIER and delegates checkRateLimit to WS_DO_WORKER", async () => {
    expect(resolveRateLimitMaxMultiplier(undefined)).toBe(1)
    expect(resolveRateLimitMaxMultiplier("0")).toBe(1)
    expect(resolveRateLimitMaxMultiplier("1001")).toBe(1)
    expect(resolveRateLimitMaxMultiplier("abc")).toBe(1)
    expect(resolveRateLimitMaxMultiplier("100")).toBe(100)

    const seenBodies: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ allowed: true })
    })

    const ok = await checkRateLimit(
      { WS_DO_WORKER: { fetch: wsFetch }, RATE_LIMIT_MAX_MULTIPLIER: "10" },
      "community:msgSend",
      "user_1",
      { max: 5, windowMs: 10_000 },
    )
    expect(ok).toEqual({ allowed: true })
    await checkRateLimit(
      { WS_DO_WORKER: { fetch: wsFetch } },
      "auth:otpSend",
      "hash_1",
      { max: Number.NaN, windowMs: 999_999 },
    )
    await checkRateLimit(
      { WS_DO_WORKER: { fetch: wsFetch } },
      "auth:otpSend",
      "hash_2",
      { max: -3, windowMs: -10 },
    )
    await checkRateLimit(
      { WS_DO_WORKER: { fetch: wsFetch }, RATE_LIMIT_MAX_MULTIPLIER: "10" },
      "auth:otpSend",
      "hash_3",
      { max: 0.5, windowMs: 10_000 },
    )
    await checkRateLimit(
      { WS_DO_WORKER: { fetch: wsFetch }, RATE_LIMIT_MAX_MULTIPLIER: "10" },
      "auth:otpSend",
      "hash_4",
      { max: Number.MAX_SAFE_INTEGER, windowMs: 10_000 },
    )
    expect(seenBodies).toEqual([
      { name: "community:msgSend", key: "user_1", windowMs: 10_000, max: 50 },
      { name: "auth:otpSend", key: "hash_1", windowMs: 60_000, max: 5 },
      { name: "auth:otpSend", key: "hash_2", windowMs: 60_000, max: 5 },
      { name: "auth:otpSend", key: "hash_3", windowMs: 10_000, max: 50 },
      { name: "auth:otpSend", key: "hash_4", windowMs: 10_000, max: 50 },
    ])

    const failClosed = await checkRateLimit(
      {
        WS_DO_WORKER: {
          fetch: vi.fn(async () => new Response("err", { status: 503 })),
        },
      },
      "community:upload",
      "user_1",
    )
    expect(failClosed).toEqual({ allowed: false, retryAfterSec: 60 })
  })

  it("chunks bulk user broadcasts to 400 users and caps active outbound calls at 3", async () => {
    let active = 0
    let maxActive = 0
    const chunkSizes: number[] = []
    const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const parsed = JSON.parse(String(init?.body)) as { userIds: string[] }
      chunkSizes.push(parsed.userIds.length)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return Response.json({ sent: parsed.userIds.length })
    })
    const waitUntil = vi.fn()
    const userIds = Array.from({ length: 1_250 }, (_, i) => `u_${i}`)

    await broadcastToUsers(
      { env: { WS_DO_WORKER: { fetch: wsFetch } }, executionCtx: { waitUntil } },
      userIds,
      { type: WS_EVENTS.SERVER_RAIL_CHANGED },
    )

    expect(chunkSizes).toEqual([400, 400, 400, 50])
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(waitUntil).toHaveBeenCalledOnce()

    const deliveriesFetch = vi.fn(async () => Response.json({ sent: 1 }))
    await broadcastCommunityDeliveries(
      { env: { WS_DO_WORKER: { fetch: deliveriesFetch } } },
      [{ userId: "u_1", event: { type: WS_EVENTS.SERVER_RAIL_CHANGED } }],
    )
    expect(deliveriesFetch).toHaveBeenCalledOnce()
  })

  it("caps nested publishServerMemberLeaves fan-out to at most 6 simultaneous connections", async () => {
    const remainingMembers = Array.from({ length: 1_250 }, (_, i) => `u_${i}`)
    mockListMemberUserIds.mockResolvedValueOnce(remainingMembers)

    let active = 0
    let maxActive = 0
    const wsFetch = vi.fn(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return Response.json({ sent: 1 })
    })

    await publishServerMemberLeaves(
      { db: {} as Database, env: { WS_DO_WORKER: { fetch: wsFetch } } },
      "srv_1",
      ["leaving_1", "leaving_2", "leaving_3"],
    )

    expect(wsFetch).toHaveBeenCalledTimes(13)
    expect(maxActive).toBeLessThanOrEqual(6)
  })

  it("handles idempotency pass-through, invalid header, conflicts, replay, and lease release", async () => {
    const db = {} as Database
    const noKeyRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", { method: "POST", body: "{}" }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ ok: true }, { status: 201 }),
    )
    expect(noKeyRes.status).toBe(201)
    expect(mockClaimIdempotencyKey).not.toHaveBeenCalled()

    const badKeyRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { "Idempotency-Key": "bad key with spaces" },
        body: "{}",
      }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ ok: true }),
    )
    expect(badKeyRes.status).toBe(400)

    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "conflict_mismatch" })
    const mismatchRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { "Idempotency-Key": "k-1" },
        body: '{"name":"a"}',
      }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ ok: true }),
    )
    expect(mismatchRes.status).toBe(409)

    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "in_progress" })
    const inProgressRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { "Idempotency-Key": "k-2" },
        body: '{"name":"a"}',
      }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ ok: true }),
    )
    expect(inProgressRes.status).toBe(409)
    expect(inProgressRes.headers.get("Retry-After")).toBe("1")

    mockClaimIdempotencyKey.mockResolvedValueOnce({
      kind: "replay",
      statusCode: 201,
      responseJson: '{"server":{"id":"srv_1"}}',
    })
    const replayRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { "Idempotency-Key": "k-3" },
        body: '{"name":"a"}',
      }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ ok: false }),
    )
    expect(replayRes.status).toBe(201)
    expect(replayRes.headers.get(API_IDEMPOTENCY_REPLAYED_HEADER)).toBe("true")
    await expect(replayRes.json()).resolves.toEqual({ server: { id: "srv_1" } })

    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockReleaseIdempotencyKey.mockResolvedValueOnce(undefined)
    const serverErrRes = await withIdempotency(
      new Request("https://alook.ai/api/community/servers", {
        method: "POST",
        headers: { "Idempotency-Key": "k-4" },
        body: '{"name":"a"}',
      }),
      { resolveDb: () => db, userId: "u1", routeScope: "/api/community/servers" },
      async () => Response.json({ error: "boom" }, { status: 500 }),
    )
    expect(serverErrRes.status).toBe(500)
    expect(mockCompleteIdempotencyKey).not.toHaveBeenCalled()
    expect(mockReleaseIdempotencyKey).toHaveBeenCalledOnce()
  })

  it("retries strict 207 partial message delivery subsets and respects 50-user chunking", async () => {
    const operationId = await deriveCommunityDeliveryOperationId("msg_1")
    const calls: Array<{ opId: string | null; users: string[] }> = []
    let attempt = 0
    const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      attempt += 1
      const headers = init?.headers as Record<string, string>
      const body = JSON.parse(String(init?.body)) as MessageDeliveryBatch
      calls.push({
        opId: headers[COMMUNITY_DELIVERY_OPERATION_ID_HEADER] ?? null,
        users: body.contentUserIds,
      })
      if (attempt === 1) {
        return Response.json({ failedUserIds: ["u_2"] }, { status: 207 })
      }
      return Response.json({ failedUserIds: [] }, { status: 200 })
    })

    const batch: MessageDeliveryBatch = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "msg_1",
      messageEvent: {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch_1",
        profiles: [
          {
            id: "u_1",
            name: "Alice",
            discriminator: "0001",
            avatar: null,
            avatarVersion: 0,
            statusEmoji: null,
            statusText: null,
          },
        ],
        message: {
          id: "msg_1",
          channelId: "ch_1",
          type: "chat",
          authorId: "u_1",
          authorName: "Alice",
          authorAvatar: null,
          authorAvatarVersion: 0,
          content: "hi",
          seq: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          mentionType: null,
          replyToId: null,
          clientNonce: null,
          attachments: [],
        },
      },
      contentUserIds: ["u_1", "u_2"],
      unreadPlainUserIds: ["u_2"],
      unreadMentionUserIds: [],
      mentionUserIds: [],
    }

    await sendMessageDeliveryBatch({ WS_DO_WORKER: { fetch: wsFetch } }, batch, operationId)
    expect(calls).toEqual([
      { opId: operationId, users: ["u_1", "u_2"] },
      { opId: operationId, users: ["u_2"] },
    ])
  })

  it("cancels R2 body streams on HEAD conditional media reads", async () => {
    const cancel = vi.fn(async () => undefined)
    const bucket = {
      get: vi.fn(async () => ({
        httpEtag: '"etag-head"',
        httpMetadata: { contentType: "image/png" },
        body: { cancel },
      })),
    } as unknown as Pick<R2Bucket, "get">

    const headRes = await getConditionalMediaResponse(
      bucket,
      "server-icon/s1/i1",
      new Request("https://alook.ai/api/community/servers/s1/icon?v=k", { method: "HEAD" }),
      { cacheControl: "private, max-age=31536000, immutable", includeContentTypeOn304: true },
    )
    expect(headRes?.status).toBe(200)
    expect(headRes?.body).toBeNull()
    expect(headRes?.headers.get("ETag")).toBe('"etag-head"')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("syncServerRoomPresence and offlineMachineOwnedBotRuntime send WS DO calls and swallow errors", async () => {
    const calls: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ ok: true })
    })
    const env = { WS_DO_WORKER: { fetch: wsFetch } }

    await syncServerRoomPresence(env, [], ["bot_1"], true)
    await syncServerRoomPresence(env, ["srv_1"], [], true)
    expect(calls).toEqual([])

    await syncServerRoomPresence(env, ["srv_1", "srv_2", "srv_1"], ["bot_1"], true)
    await syncServerRoomPresence(env, ["srv_1"], ["bot_1", "bot_2"], false)
    expect(calls).toEqual([
      {
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv_1", "srv_2"], userId: "bot_1", online: true },
      },
      {
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv_1"], userIds: ["bot_1", "bot_2"], online: false },
      },
    ])

    const failingEnv = { WS_DO_WORKER: { fetch: vi.fn(async () => { throw new Error("ws_down") }) } }
    await expect(syncServerRoomPresence(failingEnv, ["srv_1"], ["bot_1"], false)).resolves.toBeUndefined()

    calls.length = 0
    await offlineMachineOwnedBotRuntime(env, "u_owner", "cm_1")
    expect(calls).toEqual([
      {
        url: expect.stringContaining("/presence/owned-bot-runtime"),
        body: { ownerUserId: "u_owner", mutation: { op: "offline_machine", machineId: "cm_1" } },
      },
    ])
    await expect(offlineMachineOwnedBotRuntime(failingEnv, "u_owner", "cm_1")).resolves.toBeUndefined()
  })
})

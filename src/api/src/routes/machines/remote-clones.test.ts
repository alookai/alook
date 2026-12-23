import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppEnv } from "../../types"

const mockGetMachineByIdForUser = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockWsDoFetch = vi.fn()
const mockCheckRateLimit = vi.fn<(...args: unknown[]) => Promise<{ allowed: boolean; retryAfterSec?: number }>>(async () => ({ allowed: true, retryAfterSec: 0 }))
const mockGetPrimaryDb = vi.fn((..._args: unknown[]) => ({}))
const mockGetDb = vi.fn((..._args: unknown[]) => ({}))

let currentActor: Record<string, unknown> | null = null
let currentDaemonAuth: { userId: string; machineId: string } | null = null

vi.mock("@alook/shared/db", () => ({
  queries: {
    communityMachine: { getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args) },
    communityBot: { getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args) },
    communityWorkThread: { getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args) },
  },
}))
vi.mock("../../middleware/auth", () => ({
  requireCommunityActor: () => async (c: any, next: any) => {
    if (!currentActor) return c.json({ error: "unauthorized" }, 401)
    c.set("actor", currentActor); await next()
  },
  requireDaemonAuth: () => async (c: any, next: any) => {
    if (!currentDaemonAuth) return c.json({ error: "unauthorized" }, 401)
    c.set("daemonAuth", currentDaemonAuth); await next()
  },
}))
vi.mock("../../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
vi.mock("../../services/ws-do-client", () => ({ wsDoFetch: (...args: unknown[]) => mockWsDoFetch(...args) }))
vi.mock("../../services/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args) }))

import { machineRemoteClonesRoutes } from "./remote-clones"

const SAME_HOST_HINT =
  "This machine is on the same physical computer as you — omit --machine (or pass --machine self) to run locally instead."

const PUB_A = "A".repeat(43)
const SAMPLE_ENV = { epk: PUB_A, iv: "a".repeat(16), tag: "b".repeat(22), ct: "Y2lwaGVydGV4dA" }

function makeApp() {
  return new Hono<AppEnv>().route("/api/community/machines", machineRemoteClonesRoutes)
}

function makeEnv() {
  return { DB: {} } as any
}

describe("POST /api/community/machines/:id/local-clones/tunnel & work-tunnel", () => {
  const postTunnel = (machineId: string, body: unknown = { requestId: "req_1", envelope: SAMPLE_ENV }) =>
    makeApp().fetch(
      new Request(`http://localhost/api/community/machines/${machineId}/local-clones/tunnel`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
      makeEnv(),
    )

  const postWorkTunnel = (
    machineId: string,
    workThreadId?: string,
    body: unknown = { requestId: "req_wt_1", envelope: SAMPLE_ENV },
  ) =>
    makeApp().fetch(
      new Request(`http://localhost/api/community/machines/${machineId}/work-tunnel`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(workThreadId !== undefined ? { "x-work-thread-id": workThreadId } : {}),
        },
        body: JSON.stringify(body),
      }),
      makeEnv(),
    )

  beforeEach(() => {
    vi.clearAllMocks()
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true }
    currentDaemonAuth = { userId: "owner_1", machineId: "cm_A" }
    mockGetMachineByIdForUser.mockImplementation(async (_db: unknown, _owner: string, id: string) =>
      id === "cm_A"
        ? { id: "cm_A", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A, hostFingerprint: "a".repeat(64) }) }
        : id === "cm_B"
          ? { id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: "B".repeat(43), hostFingerprint: "b".repeat(64) }) }
          : id === "cm_A2"
            ? { id: "cm_A2", status: "online", metadata: JSON.stringify({ e2eePubKey: "C".repeat(43), hostFingerprint: "a".repeat(64) }) }
            : null,
    )
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", name: "Elwira", discriminator: "8700", isActive: true, allowRemoteMachines: true, machineId: "cm_A" })
    mockGetWorkThreadByChannelId.mockResolvedValue({ channelId: "wt_1", ownerUserId: "owner_1", machineId: "cm_A" })
    mockWsDoFetch.mockResolvedValue(Response.json({ type: "machine:tunnel_res", requestId: "req_1", status: 200, envelope: SAMPLE_ENV }, { status: 200 }))
  })

  it("rejects non-bot, delegated human, inactive bot, self-machine, oversized body, and disabled allowRemoteMachines", async () => {
    currentActor = { kind: "human", userId: "owner_1" }
    expect((await postTunnel("cm_B")).status).toBe(403)
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true, delegatedByUserId: "owner_1" }
    expect((await postTunnel("cm_B")).status).toBe(403)
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: false }
    expect((await postTunnel("cm_B")).status).toBe(403)

    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true }
    expect((await postTunnel("cm_A")).status).toBe(400)
    expect((await postTunnel("bad_id")).status).toBe(400)
    const sameHost = await postTunnel("cm_A2")
    expect(sameHost.status).toBe(400)
    await expect(sameHost.json()).resolves.toMatchObject({
      code: "SAME_HOST_FORBIDDEN",
      hint: SAME_HOST_HINT,
    })
    expect((await postTunnel("cm_B", { requestId: "req_big", envelope: { ...SAMPLE_ENV, ct: "x".repeat(780 * 1024) } })).status).toBe(413)

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", name: "Elwira", discriminator: "8700", isActive: true, allowRemoteMachines: false, machineId: "cm_A" })
    const dis = await postTunnel("cm_B")
    expect(dis.status).toBe(403)
    await expect(dis.json()).resolves.toMatchObject({ code: "REMOTE_MACHINES_DISABLED" })
    expect(mockWsDoFetch).not.toHaveBeenCalled()

    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    expect((await postTunnel("cm_B")).status).toBe(403)

    const badJsonRes = await makeApp().fetch(
      new Request("http://localhost/api/community/machines/cm_B/local-clones/tunnel", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{not-json",
      }),
      makeEnv(),
    )
    expect(badJsonRes.status).toBe(400)
    await expect(badJsonRes.json()).resolves.toMatchObject({ code: "INVALID_JSON" })

    const badSchemaRes = await postTunnel("cm_B", { requestId: "bad id!", envelope: SAMPLE_ENV })
    expect(badSchemaRes.status).toBe(400)
    await expect(badSchemaRes.json()).resolves.toMatchObject({ code: "INVALID_TUNNEL" })
  })

  it("enforces owner isolation (404), offline (503), missing source E2EE key (409), invalid status (502), and uses getPrimaryDb", async () => {
    mockGetMachineByIdForUser.mockResolvedValueOnce(null)
    expect((await postTunnel("cm_other")).status).toBe(404)
    expect(mockGetPrimaryDb).toHaveBeenCalled()
    expect(mockGetDb).not.toHaveBeenCalled()

    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "cm_B", status: "offline", metadata: null })
    expect((await postTunnel("cm_B")).status).toBe(503)

    mockGetMachineByIdForUser.mockImplementationOnce(async () => ({ id: "cm_B", status: "online" }))
      .mockImplementationOnce(async () => ({ id: "cm_A", status: "online", metadata: null }))
    const noKey = await postTunnel("cm_B")
    expect(noKey.status).toBe(409)
    await expect(noKey.json()).resolves.toMatchObject({ code: "E2EE_KEY_UNAVAILABLE" })

    mockWsDoFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect((await postTunnel("cm_B")).status).toBe(502)

    mockWsDoFetch.mockResolvedValueOnce(new Response("not-json", { status: 200 }))
    expect((await postTunnel("cm_B")).status).toBe(502)

    mockWsDoFetch.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }))
    expect((await postTunnel("cm_B")).status).toBe(504)

    mockWsDoFetch.mockRejectedValueOnce(new Error("socket failed"))
    expect((await postTunnel("cm_B")).status).toBe(503)

    const ok = await postTunnel("cm_B")
    expect(ok.status).toBe(200)
    const forwarded = JSON.parse(mockWsDoFetch.mock.calls.at(-1)![2].body)
    expect(forwarded).toMatchObject({
      type: "machine:tunnel_req", requestId: "req_1", kind: "rpc", agentId: "bot_1",
      sourceMachineId: "cm_A", sourcePubKey: PUB_A, envelope: SAMPLE_ENV,
    })
    expect(forwarded.mainBot).toBeUndefined()
  })

  it("authorizes work-tunnel via daemon auth + bound work thread and enforces owner/same-host isolation", async () => {
    expect((await postWorkTunnel("cm_B")).status).toBe(400)

    mockGetWorkThreadByChannelId.mockResolvedValueOnce(null)
    expect((await postWorkTunnel("cm_B", "wt_missing")).status).toBe(404)

    mockGetWorkThreadByChannelId.mockResolvedValueOnce({ channelId: "wt_1", ownerUserId: "other_owner", machineId: "cm_A" })
    expect((await postWorkTunnel("cm_B", "wt_1")).status).toBe(404)

    mockGetWorkThreadByChannelId.mockResolvedValueOnce({ channelId: "wt_1", ownerUserId: "owner_1", machineId: "cm_OTHER" })
    expect((await postWorkTunnel("cm_B", "wt_1")).status).toBe(404)

    expect((await postWorkTunnel("cm_A", "wt_1")).status).toBe(400)
    expect((await postWorkTunnel("cm_A2", "wt_1")).status).toBe(400)

    const ok = await postWorkTunnel("cm_B", "wt_1")
    expect(ok.status).toBe(200)
    const forwarded = JSON.parse(mockWsDoFetch.mock.calls.at(-1)![2].body)
    expect(forwarded).toMatchObject({
      type: "machine:tunnel_req",
      requestId: "req_wt_1",
      kind: "rpc",
      agentId: "work:wt_1",
      sourceMachineId: "cm_A",
      sourcePubKey: PUB_A,
      envelope: SAMPLE_ENV,
    })
    expect(forwarded.mainBot).toBeUndefined()
  })
})

function makeFakeR2Bucket() {
  const store = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>()
  return {
    store,
    head: vi.fn(async (key: string) => {
      const entry = store.get(key)
      return entry ? { key, size: entry.bytes.byteLength, customMetadata: entry.customMetadata } : null
    }),
    put: vi.fn(async (key: string, value: Uint8Array, opts?: { onlyIf?: { etagDoesNotMatch?: string }; customMetadata?: Record<string, string> }) => {
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && store.has(key)) return null
      const bytes = new Uint8Array(value)
      store.set(key, { bytes, customMetadata: opts?.customMetadata })
      return { key, size: bytes.byteLength }
    }),
    get: vi.fn(async (key: string) => {
      const entry = store.get(key)
      if (!entry) return null
      const bytes = new Uint8Array(entry.bytes)
      return {
        key,
        size: bytes.byteLength,
        customMetadata: entry.customMetadata,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes)
            controller.close()
          },
        }),
      }
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key)
    }),
  }
}

describe("ephemeral E2EE transfer tickets & transfer-blobs R2 relay", () => {
  const SECRET = "test-remote-transfer-secret-32-bytes"
  let bucket: ReturnType<typeof makeFakeR2Bucket>

  const makeTransferEnv = (overrides?: Record<string, unknown>) =>
    ({ DB: {}, COMMUNITY_MEDIA: bucket, BETTER_AUTH_SECRET: SECRET, ...overrides }) as any

  beforeEach(() => {
    vi.clearAllMocks()
    bucket = makeFakeR2Bucket()
    currentActor = { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "cm_A", isActive: true }
    currentDaemonAuth = { userId: "owner_1", machineId: "cm_A" }
    mockGetMachineByIdForUser.mockImplementation(async (_db: unknown, _owner: string, id: string) =>
      id === "cm_A"
        ? { id: "cm_A", status: "online", metadata: JSON.stringify({ e2eePubKey: PUB_A, hostFingerprint: "a".repeat(64) }) }
        : id === "cm_B"
          ? { id: "cm_B", status: "online", metadata: JSON.stringify({ e2eePubKey: "B".repeat(43), hostFingerprint: "b".repeat(64) }) }
          : null,
    )
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", name: "Elwira", discriminator: "8700", isActive: true, allowRemoteMachines: true, machineId: "cm_A" })
    mockGetWorkThreadByChannelId.mockResolvedValue({ channelId: "wt_1", ownerUserId: "owner_1", machineId: "cm_A" })
  })

  it("mints bot & work-thread transfer tickets, enforces single-write PUT, delete-on-read GET, and DELETE cleanup", async () => {
    const app = makeApp()
    const env = makeTransferEnv()

    const ticketRes = await app.fetch(
      new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
      env,
    )
    expect(ticketRes.status).toBe(200)
    const ticket = (await ticketRes.json()) as {
      transferId: string
      uploadToken: string
      downloadToken: string
      maxBytes: number
      expiresAt: string
    }
    expect(ticket.transferId).toMatch(/^tr_[a-f0-9]{32}$/)
    expect(ticket.maxBytes).toBe(25 * 1024 * 1024)

    // Work-thread ticket works too
    const wtTicketRes = await app.fetch(
      new Request("http://localhost/api/community/machines/cm_B/work-transfer-ticket", {
        method: "POST",
        headers: { "x-work-thread-id": "wt_1" },
      }),
      env,
    )
    expect(wtTicketRes.status).toBe(200)

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 42, 99])

    // Wrong token purpose rejected (download token cannot PUT)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.downloadToken}`, "Content-Length": String(payload.byteLength) },
          body: payload,
        }),
        env,
      )).status,
    ).toBe(401)

    // Missing Content-Length -> 411; oversized -> 413; zero length -> 400
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.uploadToken}` },
          body: payload,
        }),
        env,
      )).status,
    ).toBe(411)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.uploadToken}`, "Content-Length": String(26 * 1024 * 1024) },
          body: payload,
        }),
        env,
      )).status,
    ).toBe(413)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.uploadToken}`, "Content-Length": "0" },
        }),
        env,
      )).status,
    ).toBe(400)

    // Valid PUT succeeds and stores under ephemeral-transfer/<transferId>
    const putRes = await app.fetch(
      new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${ticket.uploadToken}`, "Content-Length": String(payload.byteLength) },
        body: payload,
      }),
      env,
    )
    expect(putRes.status).toBe(200)
    expect(bucket.store.has(`ephemeral-transfer/${ticket.transferId}`)).toBe(true)

    // Second PUT to same transferId rejected with 409 (no overwrite)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.uploadToken}`, "Content-Length": String(payload.byteLength) },
          body: payload,
        }),
        env,
      )).status,
    ).toBe(409)

    // Upload token cannot GET
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${ticket.uploadToken}` },
        }),
        env,
      )).status,
    ).toBe(401)

    // Valid GET returns exact bytes with Cache-Control: private, no-store + nosniff and deletes from R2 on stream completion
    const getRes = await app.fetch(
      new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${ticket.downloadToken}` },
      }),
      env,
    )
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get("Cache-Control")).toBe("private, no-store")
    expect(getRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(payload)
    expect(bucket.delete).toHaveBeenCalledWith(`ephemeral-transfer/${ticket.transferId}`)
    expect(bucket.store.has(`ephemeral-transfer/${ticket.transferId}`)).toBe(false)

    // Second GET returns 404 (already consumed)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${ticket.downloadToken}` },
        }),
        env,
      )).status,
    ).toBe(404)

    // Explicit DELETE works with uploadToken or downloadToken
    bucket.store.set(`ephemeral-transfer/${ticket.transferId}`, { bytes: payload })
    const delRes = await app.fetch(
      new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ticket.uploadToken}` },
      }),
      env,
    )
    expect(delRes.status).toBe(200)
    expect(bucket.store.has(`ephemeral-transfer/${ticket.transferId}`)).toBe(false)
  })

  it("rejects unavailable storage/secret (503), invalid transfer IDs (400), expired/tampered tokens (401), and expired R2 blobs (404)", async () => {
    const app = makeApp()
    expect(
      (await app.fetch(
        new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
        makeTransferEnv({ COMMUNITY_MEDIA: undefined }),
      )).status,
    ).toBe(503)

    const env = makeTransferEnv()
    const badId = "tr_not_hex"
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${badId}`, { method: "GET" }),
        env,
      )).status,
    ).toBe(400)
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/tr_${"a".repeat(32)}`, { method: "GET" }),
        env,
      )).status,
    ).toBe(401)

    const ticket = (await (await app.fetch(
      new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
      env,
    )).json()) as { transferId: string; downloadToken: string; uploadToken: string }

    // Tampered token rejected
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${ticket.downloadToken.slice(0, -2)}AA` },
        }),
        env,
      )).status,
    ).toBe(401)

    // Expired R2 object returns 404 and triggers delete
    bucket.store.set(`ephemeral-transfer/${ticket.transferId}`, {
      bytes: new Uint8Array([1, 2, 3]),
      customMetadata: { expiresAt: String(Date.now() - 1000) },
    })
    const expiredRes = await app.fetch(
      new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${ticket.downloadToken}` },
      }),
      env,
    )
    expect(expiredRes.status).toBe(404)
    expect(bucket.store.has(`ephemeral-transfer/${ticket.transferId}`)).toBe(false)

    // Cross-transferId token replay rejected with 401
    const otherId = `tr_${"b".repeat(32)}`
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${otherId}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${ticket.downloadToken}` },
        }),
        env,
      )).status,
    ).toBe(401)

    // Content-Length body mismatch rejected with 400
    expect(
      (await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${ticket.uploadToken}`, "Content-Length": "10" },
          body: new Uint8Array([1, 2, 3]),
        }),
        env,
      )).status,
    ).toBe(400)

    // Rate-limited transfer-ticket uses dedicated community:transferTicket bucket and returns 429 + Retry-After
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const rlRes = await app.fetch(
      new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
      env,
    )
    expect(rlRes.status).toBe(429)
    expect(rlRes.headers.get("Retry-After")).toBe("42")
    expect(mockCheckRateLimit).toHaveBeenLastCalledWith(env, "community:transferTicket", "owner_1")

    // Expired HMAC token rejected with 401 after TTL elapses
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now() + 200_000)
      expect(
        (await app.fetch(
          new Request(`http://localhost/api/community/machines/transfer-blobs/${ticket.transferId}`, {
            method: "GET",
            headers: { Authorization: `Bearer ${ticket.downloadToken}` },
          }),
          env,
        )).status,
      ).toBe(401)
    } finally {
      vi.useRealTimers()
    }

    // Workers FixedLengthStream streaming PUT path (zero 25 MiB buffer allocation) + mismatch rejection
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(public readonly expectedLength: number) {
        super()
      }
    }
    const prevFixed = (globalThis as Record<string, unknown>).FixedLengthStream
    ;(globalThis as Record<string, unknown>).FixedLengthStream = FakeFixedLengthStream
    try {
      const streamTicket = (await (await app.fetch(
        new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
        env,
      )).json()) as { transferId: string; uploadToken: string }
      const streamBucket = makeFakeR2Bucket()
      streamBucket.put = vi.fn(async (key: string, value: ReadableStream<Uint8Array> | Uint8Array) => {
        const chunks: Uint8Array[] = []
        if (value instanceof Uint8Array) {
          chunks.push(value)
        } else {
          for await (const c of value as AsyncIterable<Uint8Array>) chunks.push(c)
        }
        const joined = Buffer.concat(chunks)
        streamBucket.store.set(key, { bytes: joined })
        return { key, size: joined.byteLength }
      }) as typeof streamBucket.put
      const streamEnv = makeTransferEnv({ COMMUNITY_MEDIA: streamBucket })
      const data = new Uint8Array([9, 8, 7, 6, 5])
      const okStream = await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${streamTicket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${streamTicket.uploadToken}`, "Content-Length": String(data.byteLength) },
          body: data,
        }),
        streamEnv,
      )
      expect(okStream.status).toBe(200)
      expect(new Uint8Array(streamBucket.store.get(`ephemeral-transfer/${streamTicket.transferId}`)!.bytes)).toEqual(data)

      const mismatchTicket = (await (await app.fetch(
        new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
        streamEnv,
      )).json()) as { transferId: string; uploadToken: string }
      const badStream = await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${mismatchTicket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${mismatchTicket.uploadToken}`, "Content-Length": "10" },
          body: new Uint8Array([1, 2]),
        }),
        streamEnv,
      )
      expect(badStream.status).toBe(400)

      // Streaming FixedLengthStream PUT must NOT retry a single-use ReadableStream on R2 10001 error
      const noRetryTicket = (await (await app.fetch(
        new Request("http://localhost/api/community/machines/cm_B/transfer-ticket", { method: "POST" }),
        streamEnv,
      )).json()) as { transferId: string; uploadToken: string }
      const failOnceBucket = makeFakeR2Bucket()
      failOnceBucket.put = vi.fn(async () => {
        throw new Error("R2 internal error (10001)")
      }) as typeof failOnceBucket.put
      const failRes = await app.fetch(
        new Request(`http://localhost/api/community/machines/transfer-blobs/${noRetryTicket.transferId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${noRetryTicket.uploadToken}`, "Content-Length": "3" },
          body: new Uint8Array([1, 2, 3]),
        }),
        makeTransferEnv({ COMMUNITY_MEDIA: failOnceBucket }),
      )
      expect(failRes.status).toBe(500)
      expect(failOnceBucket.put).toHaveBeenCalledTimes(1)
    } finally {
      if (prevFixed === undefined) delete (globalThis as Record<string, unknown>).FixedLengthStream
      else (globalThis as Record<string, unknown>).FixedLengthStream = prevFixed
    }
  })
})

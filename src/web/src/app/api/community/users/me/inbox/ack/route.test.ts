import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} } })),
}))
const primaryDb = { primary: true }
const mockGetDb = vi.fn(() => ({ primary: false }))
const mockGetPrimaryDb = vi.fn(() => primaryDb)
vi.mock("@/lib/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
// Unified actor: a request with no `crk_` bearer falls through to the human
// withAuth path. Mock Better-Auth to resolve "no session" so a no-auth request
// yields the human-path 401 ("unauthorized") — the real unified-actor contract —
// instead of a 503 from unmocked session validation.
vi.mock("@/lib/auth", () => ({
  createAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
  getAuth: vi.fn(() => ({
    api: { getSession: vi.fn(async () => ({ headers: new Headers(), response: null })) },
  })),
}))

const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUserByNameAndDiscriminator = vi.fn()
const mockGetBotBinding = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockGetDM = vi.fn()
const mockGetDMBetween = vi.fn()
const mockGetDMPeer = vi.fn()
const mockIsBlocked = vi.fn()
const mockBumpReadCursor = vi.fn()

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMachine: { findActiveAgentRunnerKeyByBearer: (...a: unknown[]) => mockFindActiveAgentRunnerKeyByBearer(...a) },
  user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a), getUserByNameAndDiscriminator: (...a: unknown[]) => mockGetUserByNameAndDiscriminator(...a) },
  communityBot: { getBotBinding: (...a: unknown[]) => mockGetBotBinding(...a) },
  communityFriendship: { isBlocked: (...a: unknown[]) => mockIsBlocked(...a) },
  communityServer: { resolveServerByNameForMember: (...a: unknown[]) => mockResolveServerByNameForMember(...a) },
  communityChannel: { resolveChannelByNameForMember: (...a: unknown[]) => mockResolveChannelByNameForMember(...a), getChannel: (...a: unknown[]) => mockGetChannel(...a), getChannelForMember: (...a: unknown[]) => mockGetChannelForMember(...a) },
  communityDm: { getDM: (...a: unknown[]) => mockGetDM(...a), getDMBetween: (...a: unknown[]) => mockGetDMBetween(...a), getDMPeer: (...a: unknown[]) => mockGetDMPeer(...a) },
  communityReadState: { bumpReadCursor: (...a: unknown[]) => mockBumpReadCursor(...a) },
}))

import { POST } from "./route"

function req(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/community/users/me/inbox/ack", {
    method: "POST",
    headers: { "content-type": "application/json", ...(new Headers(headers).has("Authorization") ? {} : { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

describe("POST /api/community/users/me/inbox/ack", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", runtime: "claude", isActive: true })
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "srv_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "ch_1" }])
    mockGetChannelForMember.mockResolvedValue({ id: "ch_1", serverId: "srv_1", parentChannelId: null })
  })

  it("401 without Authorization", async () => {
    const res = await POST(req({ cursors: [{ channel: "/studio#0042/general", seq: 3 }] }))
    expect(res.status).toBe(401)
  })

  it("400 when cursors is empty (schema requires min 1)", async () => {
    const res = await POST(req({ cursors: [] }, { Authorization: "Bearer crk_abc" }))
    expect(res.status).toBe(400)
  })

  it("400 when a cursor uses seq 0 sentinel", async () => {
    const res = await POST(
      req({ cursors: [{ channel: "/studio#0042/general", seq: 0 }] }, { Authorization: "Bearer crk_abc" })
    )
    expect(res.status).toBe(400)
    expect(mockBumpReadCursor).not.toHaveBeenCalled()
  })

  it("never auto-creates a DM/thread as a side effect — resolves with createDmIfMissing/createThreadIfMissing false", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([])
    const res = await POST(
      req({ cursors: [{ channel: "/studio#0042/general", seq: 3 }] }, { Authorization: "Bearer crk_abc" })
    )
    // Best-effort: an unresolvable cursor is reported in `failed`, not a
    // request-level error. Still never bumps (nothing resolved).
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.applied).toEqual([])
    expect(body.failed).toEqual([
      { channel: "/studio#0042/general", seq: 3, code: "unresolvable", error: expect.any(String) },
    ])
    expect(mockBumpReadCursor).not.toHaveBeenCalled()
  })

  it("reports no_such_seq in failed[] (not a request error) when bumpReadCursor can't find that seq", async () => {
    mockBumpReadCursor.mockResolvedValue(null)
    const res = await POST(
      req({ cursors: [{ channel: "/studio#0042/general", seq: 99 }] }, { Authorization: "Bearer crk_abc" })
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.applied).toEqual([])
    expect(body.failed[0]).toMatchObject({ channel: "/studio#0042/general", seq: 99, code: "no_such_seq" })
    expect(body.failed[0].error).toMatch(/no message with seq #99/)
  })

  it("REGRESSION (the wedge): a bad cursor never stalls the good cursors behind it — good ones still apply and advance", async () => {
    // First cursor is a good top-level channel; SECOND resolves fine but its
    // channel doesn't resolve back (forum_post-style poison ref); THIRD is a
    // good DM. Under the old fail-fast this returned 404 and the DM after the
    // poison cursor never bumped — the exact mechanism that muted the bot.
    mockResolveChannelByNameForMember
      .mockResolvedValueOnce([{ id: "ch_1" }]) // /studio#0042/general → ok
      .mockResolvedValueOnce([]) // /studio#0042/badpost → unresolvable
    mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_1", discriminator: "0001" })
    mockGetUserInternal.mockImplementation((_db: unknown, id: string) =>
      Promise.resolve(id === "peer_1" ? { id: "peer_1", isBot: false, deletedAt: null } : { isBot: true, deletedAt: null })
    )
    mockGetDMBetween.mockResolvedValue({ id: "dm_1" })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: null, createdAt: "t" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
    mockIsBlocked.mockResolvedValue(false)
    mockBumpReadCursor.mockResolvedValue({ id: "m_1", createdAt: "t", seq: 1 })
    const res = await POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/general", seq: 3 },
            { channel: "/studio#0042/badpost", seq: 5 },
            { channel: "/.dm/peer#0001", seq: 1 },
          ],
        },
        { Authorization: "Bearer crk_abc" }
      )
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    // Both good cursors applied AND bumped — despite the poison cursor between them.
    expect(body.applied).toEqual([
      { channel: "/studio#0042/general", channelId: "ch_1", seq: 3 },
      { channel: "/.dm/peer#0001", channelId: "dm_1", seq: 1 },
    ])
    expect(body.failed).toEqual([
      { channel: "/studio#0042/badpost", seq: 5, code: "unresolvable", error: expect.any(String) },
    ])
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(2)
    expect(mockBumpReadCursor).toHaveBeenNthCalledWith(1, expect.anything(), "bot_1", { channelId: "ch_1" }, 3)
    expect(mockBumpReadCursor).toHaveBeenNthCalledWith(2, expect.anything(), "bot_1", { channelId: "dm_1" }, 1)
  })

  it("reports a forbidden cursor in failed[] while a sibling good cursor still applies", async () => {
    // First cursor resolves to a channel the bot isn't a member of; second is fine.
    mockResolveChannelByNameForMember
      .mockResolvedValueOnce([{ id: "ch_forbidden" }])
      .mockResolvedValueOnce([{ id: "ch_1" }])
    mockGetChannelForMember
      .mockResolvedValueOnce(null) // not a member of ch_forbidden → requireChannelMember fails
      .mockResolvedValueOnce({ id: "ch_1", serverId: "srv_1", parentChannelId: null })
    mockBumpReadCursor.mockResolvedValue({ id: "m_1", createdAt: "t", seq: 2 })
    const res = await POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/secret", seq: 7 },
            { channel: "/studio#0042/general", seq: 2 },
          ],
        },
        { Authorization: "Bearer crk_abc" }
      )
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.applied).toEqual([{ channel: "/studio#0042/general", channelId: "ch_1", seq: 2 }])
    expect(body.failed[0]).toMatchObject({ channel: "/studio#0042/secret", seq: 7, code: "forbidden" })
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(1)
  })

  it("propagates a genuine D1 exception as a 500 (never swallowed into failed[])", async () => {
    mockBumpReadCursor.mockRejectedValue(new Error("D1_ERROR: something non-retryable"))
    await expect(
      POST(req({ cursors: [{ channel: "/studio#0042/general", seq: 3 }] }, { Authorization: "Bearer crk_abc" }))
    ).rejects.toThrow()
  })

  it("200 { ok: true } advances the cursor for every scope in the request, channel and DM alike", async () => {
    mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_1", discriminator: "0001" })
    mockGetUserInternal.mockImplementation((_db: unknown, id: string) =>
      Promise.resolve(id === "peer_1" ? { id: "peer_1", isBot: false, deletedAt: null } : { isBot: true, deletedAt: null })
    )
    mockGetDMBetween.mockResolvedValue({ id: "dm_1" })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: null, createdAt: "t" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
    mockIsBlocked.mockResolvedValue(false)
    mockBumpReadCursor.mockResolvedValue({ id: "m_1", createdAt: "t", seq: 1 })
    const res = await POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/general", seq: 3 },
            { channel: "/.dm/peer#0001", seq: 1 },
          ],
        },
        { Authorization: "Bearer crk_abc" }
      )
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      applied: [
        { channel: "/studio#0042/general", channelId: "ch_1", seq: 3 },
        { channel: "/.dm/peer#0001", channelId: "dm_1", seq: 1 },
      ],
      failed: [],
    })
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(2)
    expect(mockBumpReadCursor).toHaveBeenNthCalledWith(1, expect.anything(), "bot_1", { channelId: "ch_1" }, 3)
    expect(mockBumpReadCursor).toHaveBeenNthCalledWith(2, expect.anything(), "bot_1", { channelId: "dm_1" }, 1)
  })

  it("reports an invalid DM handle in failed[] as unresolvable (not a request error)", async () => {
    const res = await POST(
      req({ cursors: [{ channel: "/.dm/peer_1", seq: 1 }] }, { Authorization: "Bearer crk_abc" })
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.failed[0]).toMatchObject({ channel: "/.dm/peer_1", seq: 1, code: "unresolvable" })
    expect(mockBumpReadCursor).not.toHaveBeenCalled()
  })

  it("processes distinct channels concurrently while preserving deterministic input order", async () => {
    mockResolveChannelByNameForMember.mockImplementation(async (_db: unknown, _srv: string, _uid: string, name: string) => [
      { id: name === "general" ? "ch_1" : "ch_2" },
    ])
    mockGetChannelForMember.mockImplementation(async (_db: unknown, channelId: string) => ({
      id: channelId,
      serverId: "srv_1",
      parentChannelId: null,
    }))
    let releaseFirst!: (value: unknown) => void
    const started: string[] = []
    mockBumpReadCursor.mockImplementation((_db: unknown, _uid: string, scope: { channelId: string }, seq: number) => {
      started.push(`${scope.channelId}:${seq}`)
      if (scope.channelId === "ch_1") {
        return new Promise((resolve) => { releaseFirst = resolve })
      }
      return Promise.resolve({ id: "m_2", createdAt: "t", seq })
    })

    const ackPromise = POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/general", seq: 3 },
            { channel: "/studio#0042/random", seq: 8 },
          ],
        },
        { Authorization: "Bearer crk_abc" },
      ),
    )

    await vi.waitFor(() => {
      expect(started).toEqual(["ch_1:3", "ch_2:8"])
    })
    releaseFirst({ id: "m_1", createdAt: "t", seq: 3 })

    const res = await ackPromise
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      applied: [
        { channel: "/studio#0042/general", channelId: "ch_1", seq: 3 },
        { channel: "/studio#0042/random", channelId: "ch_2", seq: 8 },
      ],
      failed: [],
    })
  })

  it("deduplicates channel resolution and serializes bumpReadCursor for duplicate channel refs in one batch", async () => {
    let releaseFirst!: (value: unknown) => void
    const events: string[] = []
    mockBumpReadCursor.mockImplementation((_db: unknown, _uid: string, scope: { channelId: string }, seq: number) => {
      events.push(`start:${scope.channelId}:${seq}`)
      if (seq === 3) {
        return new Promise((resolve) => {
          releaseFirst = (val) => {
            events.push(`end:${scope.channelId}:${seq}`)
            resolve(val)
          }
        })
      }
      events.push(`end:${scope.channelId}:${seq}`)
      return Promise.resolve(seq === 99 ? null : { id: `m_${seq}`, createdAt: "t", seq })
    })

    const ackPromise = POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/general", seq: 3 },
            { channel: "/studio#0042/general", seq: 5 },
            { channel: "/studio#0042/general", seq: 99 },
          ],
        },
        { Authorization: "Bearer crk_abc" },
      ),
    )

    await vi.waitFor(() => {
      expect(events).toEqual(["start:ch_1:3"])
    })
    releaseFirst({ id: "m_3", createdAt: "t", seq: 3 })

    const res = await ackPromise
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: false,
      applied: [
        { channel: "/studio#0042/general", channelId: "ch_1", seq: 3 },
        { channel: "/studio#0042/general", channelId: "ch_1", seq: 5 },
      ],
      failed: [
        {
          channel: "/studio#0042/general",
          channelId: "ch_1",
          seq: 99,
          code: "no_such_seq",
          error: "no message with seq #99 in /studio#0042/general",
        },
      ],
    })
    expect(events).toEqual([
      "start:ch_1:3",
      "end:ch_1:3",
      "start:ch_1:5",
      "end:ch_1:5",
      "start:ch_1:99",
      "end:ch_1:99",
    ])
    expect(mockResolveServerByNameForMember).toHaveBeenCalledTimes(1)
    expect(mockResolveChannelByNameForMember).toHaveBeenCalledTimes(1)
    expect(mockGetChannelForMember).toHaveBeenCalledTimes(1)
  })

  it("fast-paths cursors carrying channelId via single-mask surface access without ref resolution", async () => {
    mockGetChannel.mockImplementation(async (_db: unknown, channelId: string) => {
      if (channelId === "ch_fast") return { id: "ch_fast", serverId: "srv_1", type: "text", parentChannelId: null }
      if (channelId === "dm_fast") return { id: "dm_fast", serverId: null, type: "dm", parentChannelId: null }
      if (channelId === "ch_denied") return { id: "ch_denied", serverId: "srv_1", type: "text", parentChannelId: null }
      return null
    })
    mockGetChannelForMember.mockImplementation(async (_db: unknown, channelId: string) => (
      channelId === "ch_fast" ? { id: "ch_fast", serverId: "srv_1", parentChannelId: null } : null
    ))
    mockGetDM.mockResolvedValue({ id: "dm_fast", lastMessageAt: null, createdAt: "t" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
    mockGetUserInternal.mockImplementation((_db: unknown, id: string) =>
      Promise.resolve(id === "peer_1" ? { id: "peer_1", isBot: false, deletedAt: null } : { isBot: true, deletedAt: null }),
    )
    mockIsBlocked.mockResolvedValue(false)
    mockBumpReadCursor.mockResolvedValue({ id: "m_1", createdAt: "t", seq: 4 })

    const res = await POST(
      req(
        {
          cursors: [
            { channel: "/studio#0042/general", channelId: "ch_fast", seq: 4 },
            { channel: "/.dm/peer#0001", channelId: "dm_fast", seq: 2 },
            { channel: "/studio#0042/secret", channelId: "ch_denied", seq: 9 },
            { channel: "/studio#0042/missing", channelId: "ch_missing", seq: 1 },
          ],
        },
        { Authorization: "Bearer crk_abc" },
      ),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      ok: false,
      applied: [
        { channel: "/studio#0042/general", channelId: "ch_fast", seq: 4 },
        { channel: "/.dm/peer#0001", channelId: "dm_fast", seq: 2 },
      ],
      failed: [
        { channel: "/studio#0042/secret", channelId: "ch_denied", seq: 9, code: "forbidden", error: expect.any(String) },
        { channel: "/studio#0042/missing", channelId: "ch_missing", seq: 1, code: "unresolvable", error: expect.any(String) },
      ],
    })
    expect(mockGetPrimaryDb).toHaveBeenCalledOnce()
    expect(mockBumpReadCursor).toHaveBeenCalledWith(primaryDb, "bot_1", { channelId: "ch_fast" }, 4)
    expect(mockBumpReadCursor).toHaveBeenCalledWith(primaryDb, "bot_1", { channelId: "dm_fast" }, 2)
    expect(mockResolveServerByNameForMember).not.toHaveBeenCalled()
    expect(mockResolveChannelByNameForMember).not.toHaveBeenCalled()
    expect(mockGetUserByNameAndDiscriminator).not.toHaveBeenCalled()
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(2)
  })
})

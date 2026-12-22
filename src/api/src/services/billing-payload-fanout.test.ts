import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "@alook/shared/db"
import { mockSharedDbQueries } from "../routes/route-test-helpers"

const {
  mockGetBilling,
  mockBatchLoadMessageContext,
  mockListAttachmentsByMessageIds,
  mockListReactionsByMessageIds,
  mockListMemberUserIds,
  mockListReadableDmMemberUserIds,
} = vi.hoisted(() => ({
  mockGetBilling: vi.fn(),
  mockBatchLoadMessageContext: vi.fn(),
  mockListAttachmentsByMessageIds: vi.fn(),
  mockListReactionsByMessageIds: vi.fn(),
  mockListMemberUserIds: vi.fn(),
  mockListReadableDmMemberUserIds: vi.fn(),
}))

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    billing: { getBilling: mockGetBilling },
    communityBatchReads: { batchLoadMessageContext: mockBatchLoadMessageContext },
    communityAttachment: { listByMessageIds: mockListAttachmentsByMessageIds },
    communityReaction: { listReactionsByMessageIds: mockListReactionsByMessageIds },
    communityMember: { listMemberUserIds: mockListMemberUserIds },
    communityDm: { listReadableDmMemberUserIds: mockListReadableDmMemberUserIds },
  }),
)

import { closeAccountBilling } from "./account-deletion-billing"
import { fanOutToDM, publishServerMemberLeaves } from "./fanout"
import { loadApiMessageContext } from "./message-payload"

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("billing, message payload batching, and fanout lifetime regressions", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("fails immediately on non-retryable Stripe 4xx without retrying", async () => {
    mockGetBilling.mockResolvedValue({
      userId: "u_1",
      customerId: "cus_missing",
      subscriptionId: null,
      checkoutAttempt: null,
    })

    const fetchSpy = vi.fn(async () =>
      makeJsonResponse({ error: { message: "No such customer: cus_missing" } }, 404),
    )
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    await expect(
      closeAccountBilling({} as Database, { STRIPE_SECRET_KEY: "sk_test_123" }, "u_1"),
    ).rejects.toThrow("Stripe GET /customers/cus_missing returned 404: No such customer: cus_missing")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("cancels response bodies on retryable 5xx/429 and reuses stable Idempotency-Key on POST and DELETE retries", async () => {
    mockGetBilling.mockResolvedValue({
      userId: "u_1",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      checkoutAttempt: { id: "att_1", sessionId: "cs_1", startedAt: Math.floor(Date.now() / 1000) },
    })

    const postCancel = vi.fn(async () => {})
    const deleteCancel = vi.fn(async () => {})
    const postKeys: Array<string | undefined> = []
    const deleteKeys: Array<string | undefined> = []
    let postAttempts = 0
    let deleteAttempts = 0

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? "GET"
      const headers = (init?.headers ?? {}) as Record<string, string | undefined>

      if (method === "GET" && url.endsWith("/checkout/sessions/cs_1")) {
        return makeJsonResponse({
          id: "cs_1",
          status: "open",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_attempt_id: "att_1" },
        })
      }
      if (method === "POST" && url.endsWith("/checkout/sessions/cs_1/expire")) {
        postKeys.push(headers["Idempotency-Key"])
        postAttempts += 1
        if (postAttempts === 1) {
          return { ok: false, status: 503, body: { cancel: postCancel } } as unknown as Response
        }
        return makeJsonResponse({
          id: "cs_1",
          status: "expired",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_attempt_id: "att_1" },
        })
      }
      if (method === "GET" && url.endsWith("/customers/cus_1")) {
        return makeJsonResponse({
          id: "cus_1",
          livemode: false,
          metadata: { alook_user_id: "u_1" },
        })
      }
      if (method === "GET" && url.includes("/subscriptions?")) {
        return makeJsonResponse({ data: [], has_more: false })
      }
      if (method === "GET" && url.endsWith("/subscriptions/sub_1")) {
        return makeJsonResponse({
          id: "sub_1",
          status: "active",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_user_id: "u_1" },
        })
      }
      if (method === "DELETE" && url.endsWith("/subscriptions/sub_1")) {
        deleteKeys.push(headers["Idempotency-Key"])
        deleteAttempts += 1
        if (deleteAttempts === 1) {
          return { ok: false, status: 429, body: { cancel: deleteCancel } } as unknown as Response
        }
        return makeJsonResponse({
          id: "sub_1",
          status: "canceled",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_user_id: "u_1" },
        })
      }
      throw new Error(`Unexpected Stripe call: ${method} ${url}`)
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    await closeAccountBilling({} as Database, { STRIPE_SECRET_KEY: "sk_test_123" }, "u_1")

    expect(postCancel).toHaveBeenCalledTimes(1)
    expect(deleteCancel).toHaveBeenCalledTimes(1)
    expect(postKeys).toHaveLength(2)
    expect(postKeys[0]).toBeTruthy()
    expect(postKeys[0]).toBe(postKeys[1])
    expect(deleteKeys).toHaveLength(2)
    expect(deleteKeys[0]).toBeTruthy()
    expect(deleteKeys[0]).toBe(deleteKeys[1])
    expect(postKeys[0]).not.toBe(deleteKeys[0])
  })

  it("keeps prefetchedProfiles undefined for empty authorProfileIds and batches Wave 1 and Wave 2 reads", async () => {
    const batchDb = { batch: vi.fn() } as unknown as Database
    const replyRow = {
      id: "msg_reply_1",
      channelId: "ch_1",
      seq: 1,
      authorId: "u_2",
      content: "Original message",
      type: "text",
      replyToId: null,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      editedAt: null,
      friendshipId: null,
      piiFilters: null,
      metadata: null,
    }

    mockBatchLoadMessageContext
      .mockResolvedValueOnce({
        attachments: [],
        reactionsByMessage: {},
        replyRows: [replyRow],
        initialProfiles: [],
      })
      .mockResolvedValueOnce({
        attachments: [],
        reactionsByMessage: { msg_reply_1: [{ emoji: "🔥", count: 1, me: true, userIds: ["u_1"] }] },
        replyRows: [],
        initialProfiles: [],
      })

    const withEmptyAuthorIds = await loadApiMessageContext(
      batchDb,
      "u_1",
      ["msg_1"],
      async () => [],
      {
        replyTarget: { replyIds: ["msg_reply_1"], channelIds: ["ch_1"] },
        authorProfileIds: [],
      },
    )
    const ctx1 = withEmptyAuthorIds("ch_1")
    expect(ctx1.prefetchedProfiles).toBeUndefined()
    expect(ctx1.reactionsByMessage.msg_reply_1).toEqual([
      { emoji: "🔥", count: 1, me: true, userIds: ["u_1"] },
    ])
    expect(mockBatchLoadMessageContext).toHaveBeenCalledTimes(2)
    expect(mockBatchLoadMessageContext).toHaveBeenNthCalledWith(2, batchDb, {
      viewerId: "u_1",
      messageIds: ["msg_reply_1"],
      includeAttachments: true,
      includeReactions: true,
    })
    expect(mockListAttachmentsByMessageIds).not.toHaveBeenCalled()
    expect(mockListReactionsByMessageIds).not.toHaveBeenCalled()

    vi.clearAllMocks()
    const profile = {
      id: "u_1",
      name: "Alice",
      discriminator: "1234",
      avatar: null,
      avatarVersion: 0,
      isBot: false,
      statusEmoji: null,
      statusText: null,
    }
    mockBatchLoadMessageContext
      .mockResolvedValueOnce({
        attachments: [],
        reactionsByMessage: {},
        replyRows: [],
        initialProfiles: [profile],
      })
      .mockResolvedValueOnce({
        attachments: [],
        reactionsByMessage: {},
        replyRows: [],
        initialProfiles: [],
      })

    const readReplies = vi.fn(async () => [replyRow])
    const wave1Batched = await loadApiMessageContext(
      batchDb,
      "u_1",
      ["msg_2"],
      readReplies as unknown as Parameters<typeof loadApiMessageContext>[3],
      { authorProfileIds: ["u_1"] },
    )
    const ctx2 = wave1Batched("ch_1")
    expect(readReplies).toHaveBeenCalledTimes(1)
    expect(ctx2.prefetchedProfiles).toEqual([profile])
    expect(mockBatchLoadMessageContext).toHaveBeenCalledTimes(2)
    expect(mockBatchLoadMessageContext).toHaveBeenNthCalledWith(1, batchDb, {
      viewerId: "u_1",
      messageIds: ["msg_2"],
      includeAttachments: true,
      includeReactions: true,
      authorProfileIds: ["u_1"],
    })
  })

  it("registers publishServerMemberLeaves lifetime with executionCtx.waitUntil", async () => {
    mockListMemberUserIds.mockResolvedValue(["u_stay"])
    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    const waitUntil = vi.fn()

    const promise = publishServerMemberLeaves(
      {
        db: {} as Database,
        env: { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
        executionCtx: { waitUntil },
      },
      "srv_1",
      ["u_leave"],
    )

    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(waitUntil).toHaveBeenCalledWith(promise)
    await promise
    expect(wsFetch).toHaveBeenCalled()
  })

  it("fanOutToDM excludes blocked DM peers via listReadableDmMemberUserIds", async () => {
    mockListReadableDmMemberUserIds.mockResolvedValueOnce([])
    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    await fanOutToDM(
      {
        db: {} as Database,
        env: { WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher },
      },
      "dm_blocked",
      { type: "community:typing.start", channelId: "dm_blocked", userId: "u_a" },
    )
    expect(mockListReadableDmMemberUserIds).toHaveBeenCalledWith(expect.anything(), "dm_blocked")
    expect(wsFetch).not.toHaveBeenCalled()
  })
})

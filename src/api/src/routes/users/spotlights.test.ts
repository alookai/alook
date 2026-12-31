import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import { makeHumanHeaders, makeHumanSession, mockSharedDbQueries } from "../route-test-helpers"

const mockGetDb = vi.fn(() => ({ kind: "replica-db" }))
const mockGetPrimaryDb = vi.fn(() => ({ kind: "primary-db" }))
const mockCheckRateLimit = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()
const mockGetUserSpotlightState = vi.fn()
const mockGetFeatureSpotlightById = vi.fn()
const mockUpsertUserSpotlightDismissal = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: () => mockGetDb(),
  getPrimaryDb: () => mockGetPrimaryDb(),
}))
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
    communityFeatureSpotlight: {
      getUserSpotlightState: (...args: unknown[]) => mockGetUserSpotlightState(...args),
      getFeatureSpotlightById: (...args: unknown[]) => mockGetFeatureSpotlightById(...args),
      upsertUserSpotlightDismissal: (...args: unknown[]) => mockUpsertUserSpotlightDismissal(...args),
    },
  }),
)

import { app } from "../../app"

const SECRET = "spotlights-user-secret"
const HEADERS = makeHumanHeaders(SECRET, "tok_spot")
const CONTRACT_HEADERS = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

function makeEnv(writeDataPoint = vi.fn()): ApiEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_SECRET: SECRET,
    ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
  } as ApiEnv
}

describe("authenticated user spotlight state and dismissal routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "usr_human_1", email: "user@example.test" }),
    )
  })

  it("reads human spotlight state from replica DB with private no-store and blocks unauth/bots", async () => {
    const unauth = await app.request(
      "https://alook.ai/api/community/users/me/spotlights",
      { headers: CONTRACT_HEADERS },
      makeEnv(),
    )
    expect(unauth.status).toBe(401)

    const botHeaderRes = await app.request(
      "https://alook.ai/api/community/users/me/spotlights",
      { headers: { ...HEADERS, [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" } },
      makeEnv(),
    )
    expect(botHeaderRes.status).toBe(403)

    const machineKeyRes = await app.request(
      "https://alook.ai/api/community/users/me/spotlights",
      { headers: { ...CONTRACT_HEADERS, Authorization: "Bearer cmk_test_key" } },
      makeEnv(),
    )
    expect(machineKeyRes.status).toBe(403)

    mockGetUserSpotlightState.mockResolvedValueOnce({
      dismissedIds: ["rel-2611"],
      accountCreatedAt: "2026-12-01T00:00:00.000Z",
      hasSentMessage: true,
    })
    const writeDataPoint = vi.fn()
    const ok = await app.request(
      "https://alook.ai/api/community/users/me/spotlights",
      { headers: HEADERS },
      makeEnv(writeDataPoint),
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(mockGetUserSpotlightState).toHaveBeenCalledWith({ kind: "replica-db" }, "usr_human_1")
    await expect(ok.json()).resolves.toEqual({
      dismissedIds: ["rel-2611"],
      accountCreatedAt: "2026-12-01T00:00:00.000Z",
      hasSentMessage: true,
    })
    expect(writeDataPoint).toHaveBeenCalled()

    mockGetUserSpotlightState.mockRejectedValueOnce(new Error("d1-fail"))
    const err = await app.request(
      "https://alook.ai/api/community/users/me/spotlights",
      { headers: HEADERS },
      makeEnv(),
    )
    expect(err.status).toBe(500)
  })

  it("enforces guard order, rate limit, body bounds, primary DB write fence, and idempotent dismiss", async () => {
    // Unauth & bot rejected
    const unauth = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: CONTRACT_HEADERS },
      makeEnv(),
    )
    expect(unauth.status).toBe(401)

    const botDismiss = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: { ...HEADERS, [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" } },
      makeEnv(),
    )
    expect(botDismiss.status).toBe(403)

    // Invalid spotlight ID -> 400 before rate-limit
    const badId = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/123456/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(badId.status).toBe(400)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()

    // Rate limited -> 429 + Retry-After
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const limited = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(limited.status).toBe(429)
    expect(limited.headers.get("Retry-After")).toBe("42")

    // Invalid JSON / unknown field / invalid action emit invalid_body
    for (const badBody of ["{bad", "[]", '{"extra":1}', '{"action":"snooze"}']) {
      const writeErrMetrics = vi.fn()
      const res = await app.request(
        "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
        { method: "POST", headers: { ...HEADERS, "Content-Type": "application/json" }, body: badBody },
        makeEnv(writeErrMetrics),
      )
      expect(res.status).toBe(400)
      expect(writeErrMetrics.mock.calls.map((c) => (c[0] as { blobs: string[] }).blobs[9])).toContain(
        "invalid_body",
      )
    }

    // Oversized chunked stream (no Content-Length header, > 512 B) -> 413 + body_too_large
    const writeChunkMetrics = vi.fn()
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"action":"dismissed","pad":"${"x".repeat(300)}`))
        controller.enqueue(new TextEncoder().encode(`${"y".repeat(300)}"}`))
        controller.close()
      },
    })
    const chunkedTooBig = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      {
        method: "POST",
        headers: { ...HEADERS, "Content-Type": "application/json" },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit,
      makeEnv(writeChunkMetrics),
    )
    expect(chunkedTooBig.status).toBe(413)
    expect(writeChunkMetrics.mock.calls.map((c) => (c[0] as { blobs: string[] }).blobs[9])).toContain(
      "body_too_large",
    )

    // Missing, draft, or future-scheduled active spotlight -> 404 via primary DB (0 dismissal rows inserted)
    mockGetFeatureSpotlightById.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(missing.status).toBe(404)
    expect(mockGetFeatureSpotlightById).toHaveBeenCalledWith({ kind: "primary-db" }, "rel-2612")

    mockGetFeatureSpotlightById.mockResolvedValueOnce({
      id: "rel-draft",
      status: "draft",
      publishedAt: "2026-12-01T00:00:00.000Z",
    })
    const draft = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-draft/dismiss",
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
      makeEnv(),
    )
    expect(draft.status).toBe(404)

    mockGetFeatureSpotlightById.mockResolvedValueOnce({
      id: "rel-future",
      status: "active",
      publishedAt: "2099-01-01T00:00:00.000Z",
    })
    const future = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-future/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(future.status).toBe(404)
    expect(mockUpsertUserSpotlightDismissal).not.toHaveBeenCalled()

    // Valid active dismissal with empty body defaults to "dismissed" and uses primary DB
    mockGetFeatureSpotlightById.mockResolvedValueOnce({
      id: "rel-2612",
      status: "active",
      publishedAt: "2026-12-01T00:00:00.000Z",
    })
    mockUpsertUserSpotlightDismissal.mockResolvedValueOnce({
      userId: "usr_human_1",
      spotlightId: "rel-2612",
      action: "dismissed",
      dismissedAt: "2026-12-31T12:00:00.000Z",
    })
    const okDefault = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(okDefault.status).toBe(200)
    expect(okDefault.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(mockUpsertUserSpotlightDismissal).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({ userId: "usr_human_1", spotlightId: "rel-2612", action: "dismissed" }),
    )

    // Explicit cta_clicked action
    mockGetFeatureSpotlightById.mockResolvedValueOnce({
      id: "rel-2612",
      status: "archived",
      publishedAt: "2026-12-01T00:00:00.000Z",
    })
    mockUpsertUserSpotlightDismissal.mockResolvedValueOnce({
      userId: "usr_human_1",
      spotlightId: "rel-2612",
      action: "cta_clicked",
      dismissedAt: "2026-12-31T12:01:00.000Z",
    })
    const okAction = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      {
        method: "POST",
        headers: { ...HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cta_clicked" }),
      },
      makeEnv(),
    )
    expect(okAction.status).toBe(200)
    await expect(okAction.json()).resolves.toEqual({
      spotlightId: "rel-2612",
      action: "cta_clicked",
      dismissedAt: "2026-12-31T12:01:00.000Z",
    })

    // D1 write failure -> 500
    mockGetFeatureSpotlightById.mockResolvedValueOnce({
      id: "rel-2612",
      status: "active",
      publishedAt: "2026-12-01T00:00:00.000Z",
    })
    mockUpsertUserSpotlightDismissal.mockRejectedValueOnce(new Error("d1-write-boom"))
    const writeErr = await app.request(
      "https://alook.ai/api/community/users/me/spotlights/rel-2612/dismiss",
      { method: "POST", headers: HEADERS },
      makeEnv(),
    )
    expect(writeErr.status).toBe(500)
  })
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import { WS_EVENTS } from "@alook/shared"
import type { ApiEnv } from "../types"
import { makeApiEnv, makeMockDbServices, mockSharedDbQueries } from "./route-test-helpers"

const m = vi.hoisted(() => ({
  listUserFeedbackForOps: vi.fn(),
  replyToUserFeedback: vi.fn(),
  broadcastToUser: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/broadcast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/broadcast")>()
  return {
    ...actual,
    broadcastToUser: m.broadcastToUser,
  }
})
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    communityFeedback: {
      listUserFeedbackForOps: m.listUserFeedbackForOps,
      replyToUserFeedback: m.replyToUserFeedback,
    },
  }),
)

import { app } from "../app"

const OPS_TOKEN = "ops-secret-token-value-12345"
const makeEnv = (overrides: Partial<ApiEnv> = {}) =>
  makeApiEnv("internal-test-secret", {
    overrides: {
      ALOOK_OPS_FEEDBACK_TOKEN: OPS_TOKEN,
      ...overrides,
    },
  })

describe("internal ops user-feedback routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.broadcastToUser.mockResolvedValue(undefined)
  })

  it("fails closed with 404 when ALOOK_OPS_FEEDBACK_TOKEN is unset and 401 when bearer mismatches", async () => {
    const unsetEnv = makeEnv({ ALOOK_OPS_FEEDBACK_TOKEN: undefined })
    expect(
      (await app.request("http://localhost/api/internal/user-feedback", {
        headers: { Authorization: `Bearer ${OPS_TOKEN}`, "X-Alook-Internal": "1" },
      }, unsetEnv)).status,
    ).toBe(404)
    expect(
      (await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
        method: "POST",
        headers: { Authorization: `Bearer ${OPS_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Hi" }),
      }, unsetEnv)).status,
    ).toBe(404)

    const env = makeEnv()
    for (const authHeader of [undefined, "Basic abc", "Bearer short", `Bearer ${OPS_TOKEN}-wrong`]) {
      const headers = authHeader ? { Authorization: authHeader } : undefined
      expect(
        (await app.request("http://localhost/api/internal/user-feedback", { headers }, env)).status,
      ).toBe(401)
      expect(
        (await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Hi" }),
        }, env)).status,
      ).toBe(401)
    }
    expect(m.listUserFeedbackForOps).not.toHaveBeenCalled()
    expect(m.replyToUserFeedback).not.toHaveBeenCalled()
  })

  it("lists recent feedback with unreplied and limit filters", async () => {
    const env = makeEnv()
    const items = [
      {
        id: "fb_1",
        userId: "u_alice",
        handle: "Alice#1001",
        text: "Search in thread",
        createdAt: "2027-01-01T10:00:00.000Z",
        replyText: null,
        repliedAt: null,
      },
    ]
    m.listUserFeedbackForOps.mockResolvedValueOnce(items)

    const res = await app.request(
      "http://localhost/api/internal/user-feedback?unreplied=1&limit=15",
      { headers: { Authorization: `Bearer ${OPS_TOKEN}` } },
      env,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({ items })
    expect(m.listUserFeedbackForOps).toHaveBeenCalledWith(
      { kind: "read-db" },
      { unrepliedOnly: true, limit: 15 },
    )
  })

  it("validates reply payloads, persists on primary DB, pushes WS to target user only, and fails open on WS error", async () => {
    const env = makeEnv()
    const authHeaders = {
      Authorization: `Bearer ${OPS_TOKEN}`,
      "Content-Type": "application/json",
    }

    // Invalid feedback ID (> 64 chars) rejected before body parse / DB write
    expect(
      (await app.request(`http://localhost/api/internal/user-feedback/${"x".repeat(65)}/reply`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "Hi" }),
      }, env)).status,
    ).toBe(400)

    // Blank and oversized replies rejected before DB write
    expect(
      (await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "   " }),
      }, env)).status,
    ).toBe(400)
    expect(
      (await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "a".repeat(11 * 1024) }),
      }, env)).status,
    ).toBe(413)
    expect(
      (await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
        method: "POST",
        headers: authHeaders,
        body: "x".repeat(70 * 1024),
      }, env)).status,
    ).toBe(413)

    // Unknown feedback ID -> 404 without WS push
    m.replyToUserFeedback.mockResolvedValueOnce(null)
    expect(
      (await app.request("http://localhost/api/internal/user-feedback/missing/reply", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "Hello!" }),
      }, env)).status,
    ).toBe(404)
    expect(m.broadcastToUser).not.toHaveBeenCalled()

    // Valid reply -> persists on primary DB and pushes USER_FEEDBACK_REPLY to target userId
    const updated = {
      id: "fb_1",
      userId: "u_alice",
      text: "Add thread search",
      replyText: "Shipped today!",
      repliedAt: "2027-01-01T12:00:00.000Z",
    }
    m.replyToUserFeedback.mockResolvedValueOnce(updated)
    const okRes = await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "  Shipped today!  " }),
    }, env)
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ item: updated })
    expect(m.replyToUserFeedback).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "fb_1",
      { text: "Shipped today!" },
    )
    expect(m.broadcastToUser).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ env }),
      "u_alice",
      {
        type: WS_EVENTS.USER_FEEDBACK_REPLY,
        id: "fb_1",
        repliedAt: "2027-01-01T12:00:00.000Z",
      },
    )

    // Fail-open when WS push throws: API still returns 200 after D1 commit
    m.replyToUserFeedback.mockResolvedValueOnce(updated)
    m.broadcastToUser.mockRejectedValueOnce(new Error("ws unreachable"))
    const failOpenRes = await app.request("http://localhost/api/internal/user-feedback/fb_1/reply", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "Shipped today!" }),
    }, env)
    expect(failOpenRes.status).toBe(200)
  })
})

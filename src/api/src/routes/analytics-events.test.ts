import { createHmac } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { app } from "../app"
import { recordAnalyticsEvent } from "../services/analytics"
import type { ApiEnv } from "../types"
import { createRouteRequester, makeApiEnv, makeSignedSessionCookie } from "./route-test-helpers"

const SECRET = "analytics-events-test-secret-32chars!!"
const SAME_ORIGIN = { Origin: "https://alook.ai" }

function makeCompactSessionDataCookie(
  secret: string,
  token: string,
  user: { id: string; email: string; isBot?: boolean; deletedAt?: string | null },
  expiresAt = Date.now() + 60_000,
): string {
  const session = {
    version: "1",
    session: { token, expiresAt },
    user: { id: user.id, email: user.email, isBot: user.isBot ?? false, deletedAt: user.deletedAt ?? null },
  }
  const signingInput = JSON.stringify({ ...session, expiresAt })
  const sig = createHmac("sha256", secret).update(signingInput).digest("base64url")
  const encoded = Buffer.from(JSON.stringify({ session, expiresAt, signature: sig }), "utf8").toString("base64url")
  return `__Secure-better-auth.session_data=${encoded}`
}

function makeStrictZeroD1(): D1Database {
  const fail = () => {
    throw new Error("D1 must never be touched by analytics ingestion")
  }
  return {
    prepare: vi.fn(fail),
    batch: vi.fn(fail),
    exec: vi.fn(fail),
    dump: vi.fn(fail),
    withSession: vi.fn(fail),
  } as unknown as D1Database
}

describe("POST /api/analytics/events and recordAnalyticsEvent", () => {
  let writeDataPoint: ReturnType<typeof vi.fn>
  let strictDb: D1Database
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  beforeEach(() => {
    writeDataPoint = vi.fn()
    strictDb = makeStrictZeroD1()
    env = makeApiEnv(SECRET, {
      overrides: {
        DB: strictDb,
        ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      },
    })
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  it("writes exact WAE datapoints, returns 204, and enforces server-authoritative actorId with 0 D1 calls", async () => {
    const cookie = [
      makeSignedSessionCookie(SECRET, "tok_human"),
      makeCompactSessionDataCookie(SECRET, "tok_human", { id: "usr_real_42", email: "user@example.test" }),
    ].join("; ")

    const res = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, Cookie: cookie },
      body: {
        events: [
          {
            kind: "interaction",
            name: "ui.click",
            actorId: "spoofed_other_user",
            clientType: "web",
            platform: "macos",
            appVersion: "0.1.109",
            surface: "home",
            target: "hero_download",
            outcome: "ok",
            entrySource: "web_landing",
            durationMs: 12,
            value: 1,
          },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["interaction:ui.click:web"],
      blobs: [
        "interaction",
        "ui.click",
        "usr_real_42",
        "web",
        "macos",
        "0.1.109",
        "home",
        "hero_download",
        "ok",
        "",
        "web_landing",
      ],
      doubles: [12, 1],
    })
    expect(strictDb.prepare).not.toHaveBeenCalled()
    expect(strictDb.withSession).not.toHaveBeenCalled()
  })

  it("prevents unauthenticated user_id spoofing while preserving valid anon_ session IDs", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          { kind: "activity", name: "session.active", actorId: "usr_victim_999" },
          { kind: "activity", name: "session.active", actorId: "anon_sess_123456" },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[2]).toBe("")
    expect(writeDataPoint.mock.calls[1]?.[0].blobs[2]).toBe("anon_sess_123456")
  })

  it("skips malformed items without 500 and writes valid sibling events in the same batch", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          { kind: "invalid_kind", name: "bad" },
          { kind: "operation", name: "op.boot", errorCode: "contains spaces and alice@example.com" },
          { kind: "operation", name: "op.boot", outcome: "ok", durationMs: 85 },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[1]).toBe("op.boot")
    expect(writeDataPoint.mock.calls[0]?.[0].doubles).toEqual([85, 1])
  })

  it("fails open when ANALYTICS binding is missing, writeDataPoint throws, or rate limiter throws", async () => {
    const noBindingEnv = makeApiEnv(SECRET, {
      overrides: { DB: strictDb, ANALYTICS: undefined },
    })
    const resMissing = await req.raw("POST", "/api/analytics/events", {
      env: noBindingEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ kind: "operation", name: "op.boot", outcome: "ok" }] },
    })
    expect(resMissing.status).toBe(204)

    const throwingAnalytics = {
      writeDataPoint: vi.fn(() => {
        throw new Error("WAE exploded")
      }),
    } as unknown as AnalyticsEngineDataset
    const brokenRateLimitEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => {
        throw new Error("DO unreachable")
      }),
      overrides: { DB: strictDb, ANALYTICS: throwingAnalytics },
    })
    const resThrowing = await req.raw("POST", "/api/analytics/events", {
      env: brokenRateLimitEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ kind: "operation", name: "op.boot", outcome: "ok" }] },
    })
    expect(resThrowing.status).toBe(204)
    expect(throwingAnalytics.writeDataPoint).toHaveBeenCalledTimes(1)
  })

  it("enforces batch cap (25), byte cap (16 KiB), malformed JSON 400, and cross-site Origin 403", async () => {
    const crossOrigin = await req.raw("POST", "/api/analytics/events", {
      headers: { Origin: "https://evil.example" },
      body: { events: [{ kind: "operation", name: "op.boot" }] },
    })
    expect(crossOrigin.status).toBe(403)
    expect(writeDataPoint).not.toHaveBeenCalled()

    const malformed = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: "{not-json",
    })
    expect(malformed.status).toBe(400)

    const oversized = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: JSON.stringify({ events: [], pad: "x".repeat(17 * 1024) }),
    })
    expect(oversized.status).toBe(413)

    const thirtyEvents = Array.from({ length: 30 }, (_, i) => ({
      kind: "interaction" as const,
      name: "ui.click",
      target: `btn_${i}`,
    }))
    const capped = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: { events: thirtyEvents },
    })
    expect(capped.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(25)
  })

  it("enforces server-side privacy consent cookie for non-exempt kinds while keeping operation and lifecycle", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, Cookie: "alook_analytics_consent=v1.denied" },
      body: {
        events: [
          { kind: "activity", name: "session.active" },
          { kind: "interaction", name: "ui.click" },
          { kind: "feature", name: "feature.use" },
          { kind: "operation", name: "op.boot", outcome: "ok", durationMs: 50 },
          { kind: "lifecycle", name: "app.error", outcome: "error", errorCode: "chunk_load" },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls.map((c) => c[0].blobs[0])).toEqual(["operation", "lifecycle"])
  })

  it("recordAnalyticsEvent helper writes synchronously with api/server defaults and never throws", () => {
    expect(recordAnalyticsEvent(undefined, { kind: "operation", name: "op.api_req" })).toBe(false)
    expect(recordAnalyticsEvent(env, { kind: "operation", name: "invalid name!" })).toBe(false)

    const ok = recordAnalyticsEvent(env, {
      kind: "operation",
      name: "op.api_req",
      actorId: "usr_1",
      outcome: "ok",
      durationMs: 14,
    })
    expect(ok).toBe(true)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint.mock.calls[0]?.[0].indexes).toEqual(["operation:op.api_req:api"])
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[3]).toBe("api")
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[4]).toBe("server")
  })
})

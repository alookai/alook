import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mocks = vi.hoisted(() => ({
  r2Get: vi.fn(),
  getReadableAttachmentById: vi.fn(),
  resolveHumanSession: vi.fn(),
  resolveBotActor: vi.fn(),
}))

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/session-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/session-auth")>("../services/session-auth")
  return {
    ...actual,
    resolveHumanSession: (...args: unknown[]) => mocks.resolveHumanSession(...args),
  }
})

vi.mock("../services/bot-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/bot-auth")>("../services/bot-auth")
  return {
    ...actual,
    resolveBotActor: (...args: unknown[]) => mocks.resolveBotActor(...args),
  }
})

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityAttachment: {
        ...actual.queries.communityAttachment,
        getReadableAttachmentById: (...args: unknown[]) => mocks.getReadableAttachmentById(...args),
      },
    },
  }
})

import worker from "../index"
import { app } from "../app"
import { signHtmlPreviewToken } from "../services/html-preview-token"

function makeEnv(over: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { get: mocks.r2Get } as unknown as R2Bucket,
    BETTER_AUTH_SECRET: "preview-test-secret-at-least-16-chars",
    ALOOK_HTML_PREVIEW_ORIGIN: "https://preview.alook.page",
    ...over,
  } as ApiEnv
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext
}

function htmlRow(over: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    messageId: "msg_1",
    channelId: "c1",
    r2Key: "community/att_1.html",
    filename: "report.html",
    contentType: "text/html",
    size: 512,
    thumbnailR2Key: null,
    width: null,
    height: null,
    ...over,
  }
}

function r2Body(text: string) {
  const bytes = new TextEncoder().encode(text)
  return {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
  }
}

const IFRAME_PREVIEW_HEADERS = {
  "Sec-Fetch-Dest": "iframe",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "same-origin",
} as const

describe("GET /c/preview/channels/:id/attachments/:attachmentId", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveHumanSession.mockResolvedValue({
      kind: "ok",
      user: { id: "u1", email: "u1@example.test", isBot: false },
    })
  })

  it("redirects legacy /c/preview/* iframe requests with zero-HTML 302 to preview.alook.page/_att/<token> and serves isolated HTML on GET and HEAD", async () => {
    mocks.getReadableAttachmentById.mockResolvedValue(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body><p>Hello isolated</p></body></html>"))

    const shimRes = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      {
        headers: {
          Cookie: "__Secure-better-auth.session_token=live",
          ...IFRAME_PREVIEW_HEADERS,
          "Sec-Fetch-User": "?1",
        },
      },
      makeEnv(),
    )

    expect(shimRes.status).toBe(302)
    expect(mocks.getReadableAttachmentById).toHaveBeenCalledWith(expect.anything(), "att_1", "u1", {
      requireHuman: true,
      channelId: "c1",
    })
    expect(shimRes.headers.get("cache-control")).toBe("private, no-store")
    expect(shimRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(shimRes.headers.get("set-cookie")).toBeNull()
    expect(shimRes.headers.get("vary")).toContain("Sec-Fetch-Dest")
    expect(shimRes.headers.get("vary")).toContain("Sec-Fetch-Mode")
    expect(shimRes.headers.get("vary")).toContain("Sec-Fetch-Site")
    expect(await shimRes.text()).toBe("")

    const location = shimRes.headers.get("location") ?? ""
    expect(location).toMatch(/^https:\/\/preview\.alook\.page\/_att\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?v=1$/)

    const isolatedRes = await worker.fetch!(
      new Request(location, {
        headers: {
          Cookie: "__Secure-better-auth.session_token=should-be-ignored",
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(isolatedRes.status).toBe(200)
    expect(isolatedRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(isolatedRes.headers.get("content-disposition")).toContain("inline")
    expect(isolatedRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts;")
    expect(isolatedRes.headers.get("content-security-policy")).toContain("frame-ancestors https://alook.ai")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("allow-forms")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("allow-same-origin")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("https://alook.page")
    expect(isolatedRes.headers.get("cache-control")).toBe("private, no-store")
    expect(isolatedRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(isolatedRes.headers.get("set-cookie")).toBeNull()
    expect(isolatedRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(isolatedRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(isolatedRes.headers.get("x-dns-prefetch-control")).toBe("off")
    const body = await isolatedRes.text()
    expect(body).toContain("alook-html-ready")
    expect(body).toContain('const PARENT_ORIGIN = "https://alook.ai"')

    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body><p>Hello head</p></body></html>"))
    const headRes = await worker.fetch!(
      new Request(location, {
        method: "HEAD",
        headers: {
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("cache-control")).toBe("private, no-store")
    expect(headRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(headRes.headers.get("x-dns-prefetch-control")).toBe("off")
    expect(await headRes.text()).toBe("")
  })

  it("enforces private, no-store on unauthenticated 401 responses", async () => {
    mocks.resolveHumanSession.mockResolvedValueOnce({ kind: "none" })

    const res = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      {},
      makeEnv(),
    )

    expect(res.status).toBe(401)
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(res.headers.get("x-alook-community-contract")).toBeNull()
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
  })

  it("fails closed with 403 on missing or non-iframe Fetch-Metadata requests for GET and HEAD on /c/preview/*", async () => {
    const blockedHeaderSets: Record<string, string>[] = [
      {},
      { Cookie: "__Secure-better-auth.session_token=live" },
      { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Dest": "navigate", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-User": "?1" },
      { "Sec-Fetch-Dest": "iframe" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-origin" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
    ]
    for (const method of ["GET", "HEAD"] as const) {
      for (const headers of blockedHeaderSets) {
        const res = await app.request(
          "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
          {
            method,
            headers: { Cookie: "__Secure-better-auth.session_token=live", ...headers },
          },
          makeEnv(),
        )
        expect(res.status).toBe(403)
        expect(res.headers.get("cache-control")).toBe("private, no-store")
        expect(res.headers.get("x-content-type-options")).toBe("nosniff")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Dest")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Mode")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Site")
        if (method === "HEAD") {
          expect(await res.text()).toBe("")
        } else {
          expect(res.headers.get("content-type")).toContain("application/json")
        }
      }
    }
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("never falls back to raw download when ?preview=html is absent/tampered and rejects malformed percent-encoding with 404", async () => {
    for (const url of [
      "https://alook.ai/c/preview/channels/c1/attachments/att_1",
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=raw",
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=1",
      "https://alook.ai/c/preview/channels/c1/attachments/%E0%A4%A?preview=html",
    ]) {
      const res = await app.request(url, { headers: IFRAME_PREVIEW_HEADERS }, makeEnv())
      expect(res.status).toBe(404)
      expect(res.headers.get("cache-control")).toBe("private, no-store")
      expect(res.headers.get("x-alook-community-contract")).toBeNull()
      await expect(res.json()).resolves.toEqual({ error: "attachment not found" })
    }
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("rejects bot and isBot callers with 403 on both /c/preview/* and POST preview-token without touching DB or R2", async () => {
    mocks.resolveBotActor.mockResolvedValueOnce({
      kind: "ok",
      actor: { botUserId: "bot1", ownerUserId: "u1", machineId: "m1", isActive: true },
    })
    const shimBotRes = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      { headers: { Authorization: "Bearer crk_bot", ...IFRAME_PREVIEW_HEADERS } },
      makeEnv(),
    )
    expect(shimBotRes.status).toBe(403)
    expect(shimBotRes.headers.get("cache-control")).toBe("private, no-store")

    mocks.resolveHumanSession.mockResolvedValueOnce({
      kind: "ok",
      user: { id: "bot_u1", email: "bot-1@bots.alook.local", isBot: true },
    })
    const shimIsBotRes = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      { headers: { Cookie: "__Secure-better-auth.session_token=bot", ...IFRAME_PREVIEW_HEADERS } },
      makeEnv(),
    )
    expect(shimIsBotRes.status).toBe(403)

    mocks.resolveBotActor.mockResolvedValueOnce({
      kind: "ok",
      actor: { botUserId: "bot1", ownerUserId: "u1", machineId: "m1", isActive: true },
    })
    const tokenBotRes = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/preview-token",
      { method: "POST", headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(tokenBotRes.status).toBe(403)

    mocks.resolveHumanSession.mockResolvedValueOnce({
      kind: "ok",
      user: { id: "bot_u1", email: "bot-1@bots.alook.local", isBot: true },
    })
    const tokenIsBotRes = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/preview-token",
      {
        method: "POST",
        headers: {
          Cookie: "__Secure-better-auth.session_token=bot",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(tokenIsBotRes.status).toBe(403)

    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("mints scoped HMAC preview tokens via POST preview-token and enforces Fetch Metadata, legacy WebKit fallback, expiry, tamper, staging frame-ancestors, and live revocation on preview.alook.page", async () => {
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    const mintRes = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/preview-token?v=0.1.102",
      {
        method: "POST",
        headers: {
          Cookie: "__Secure-better-auth.session_token=live",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(mintRes.status).toBe(200)
    expect(mintRes.headers.get("cache-control")).toContain("no-store")
    const minted = (await mintRes.json()) as { previewUrl: string; origin: string; expiresAt: string }
    expect(minted.origin).toBe("https://preview.alook.page")
    expect(minted.previewUrl).toMatch(/^https:\/\/preview\.alook\.page\/_att\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?v=0\.1\.102$/)
    expect(Date.parse(minted.expiresAt)).toBeGreaterThan(Date.now())

    // Modern non-iframe & partial Fetch Metadata blocked on preview.alook.page
    const blockedPreviewHeaders: Record<string, string>[] = [
      { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Dest": "iframe" },
    ]
    for (const headers of blockedPreviewHeaders) {
      const blocked = await worker.fetch!(
        new Request(minted.previewUrl, { headers }),
        makeEnv(),
        makeCtx(),
      )
      expect(blocked.status).toBe(403)
      expect(blocked.headers.get("cache-control")).toBe("private, no-store")
      expect(blocked.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    }

    // Legacy WebKit (< macOS 13.4 / < iOS 16.4) with ALL Sec-Fetch-* absent is allowed on isolated preview host
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Legacy WebKit OK</body></html>"))
    const legacyWebKit = await worker.fetch!(
      new Request(minted.previewUrl),
      makeEnv(),
      makeCtx(),
    )
    expect(legacyWebKit.status).toBe(200)
    expect(legacyWebKit.headers.get("content-security-policy")).toContain("frame-ancestors https://alook.ai")
    expect(await legacyWebKit.text()).toContain("Legacy WebKit OK")

    // Tampered token returns 403
    const tamperedUrl = minted.previewUrl.replace(/(\.[A-Za-z0-9_-]+)\?/, "$1x?")
    const tamperedRes = await worker.fetch!(
      new Request(tamperedUrl, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(tamperedRes.status).toBe(403)

    // Non-canonical trailing-bit malleability on the 43rd base64url signature char is rejected
    const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const tokenPart = new URL(minted.previewUrl).pathname.slice("/_att/".length)
    const [encodedPart, sigPart] = tokenPart.split(".") as [string, string]
    expect(sigPart).toHaveLength(43)
    const lastIdx = base64UrlAlphabet.indexOf(sigPart[42]!)
    const malleableSig = `${sigPart.slice(0, 42)}${base64UrlAlphabet[lastIdx ^ 1]!}`
    expect(Buffer.from(malleableSig, "base64url").equals(Buffer.from(sigPart, "base64url"))).toBe(true)
    const malleableRes = await worker.fetch!(
      new Request(`https://preview.alook.page/_att/${encodedPart}.${malleableSig}`, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(malleableRes.status).toBe(403)

    // Non-loopback HTTP request to /_att/* fails closed with 403 no-store without echoing token in Location
    const httpPreviewRes = await worker.fetch!(
      new Request(minted.previewUrl, {
        headers: {
          "x-forwarded-proto": "http",
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(httpPreviewRes.status).toBe(403)
    expect(httpPreviewRes.headers.get("location")).toBeNull()
    expect(httpPreviewRes.headers.get("cache-control")).toBe("no-store")
    expect(httpPreviewRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(httpPreviewRes.headers.get("x-content-type-options")).toBe("nosniff")

    // Expired token returns 403
    const expired = signHtmlPreviewToken(makeEnv().BETTER_AUTH_SECRET!, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
      nowMs: Date.now() - 20 * 60_000,
      ttlSec: 60,
    })
    const expiredRes = await worker.fetch!(
      new Request(`https://preview.alook.page/_att/${expired.token}`, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(expiredRes.status).toBe(403)

    // Revoked member / deleted attachment returns 404 immediately even with a valid token
    mocks.getReadableAttachmentById.mockResolvedValueOnce(null)
    const revokedRes = await worker.fetch!(
      new Request(minted.previewUrl, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(revokedRes.status).toBe(404)
    expect(revokedRes.headers.get("cache-control")).toBe("private, no-store")

    // Staging preview host locks frame-ancestors and PARENT_ORIGIN to staging.alook.ai
    const stagingEnv = makeEnv({ ALOOK_HTML_PREVIEW_ORIGIN: "https://staging-preview.alook.page" })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Staging OK</body></html>"))
    const stagingToken = signHtmlPreviewToken(stagingEnv.BETTER_AUTH_SECRET!, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
    })
    const stagingRes = await worker.fetch!(
      new Request(`https://staging-preview.alook.page/_att/${stagingToken.token}`, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      stagingEnv,
      makeCtx(),
    )
    expect(stagingRes.status).toBe(200)
    expect(stagingRes.headers.get("content-security-policy")).toContain("frame-ancestors https://staging.alook.ai")
    expect(await stagingRes.text()).toContain('const PARENT_ORIGIN = "https://staging.alook.ai"')
  })

  it("returns 404/415/422/502 with private, no-store for unreadable, non-HTML, oversized, invalid, or missing-R2 attachments", async () => {
    mocks.getReadableAttachmentById.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: IFRAME_PREVIEW_HEADERS },
      makeEnv(),
    )
    expect(missing.status).toBe(404)
    expect(missing.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ filename: "a.png", contentType: "image/png" }))
    const nonHtml = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: IFRAME_PREVIEW_HEADERS },
      makeEnv(),
    )
    expect(nonHtml.status).toBe(415)
    expect(nonHtml.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ size: 2 * 1024 * 1024 + 1 }))
    const oversized = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: IFRAME_PREVIEW_HEADERS },
      makeEnv(),
    )
    expect(oversized.status).toBe(422)
    expect(oversized.headers.get("cache-control")).toBe("private, no-store")

    const validToken = signHtmlPreviewToken(makeEnv().BETTER_AUTH_SECRET!, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
    })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<style>body{height:100vh}</style>"))
    const viewportUnits = await worker.fetch!(
      new Request(`https://preview.alook.page/_att/${validToken.token}`, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(viewportUnits.status).toBe(422)

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(null)
    const missingR2 = await worker.fetch!(
      new Request(`https://preview.alook.page/_att/${validToken.token}`, {
        headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(missingR2.status).toBe(502)
  })
})

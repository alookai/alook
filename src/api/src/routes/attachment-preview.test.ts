import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeExecutionCtx,
  makeMockDbServices,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mocks = vi.hoisted(() => ({
  r2Get: vi.fn(),
  getReadableAttachmentById: vi.fn(),
  resolveHumanSession: vi.fn(),
  resolveBotActor: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/session-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/session-auth")>()),
  resolveHumanSession: mocks.resolveHumanSession,
}))
vi.mock("../services/bot-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/bot-auth")>()),
  resolveBotActor: mocks.resolveBotActor,
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    communityAttachment: { getReadableAttachmentById: mocks.getReadableAttachmentById },
  }),
)

import worker from "../index"
import { app } from "../app"
import { HTML_PREVIEW_SANDBOX_VERSION } from "@alook/shared/html-preview-rules"
import { handleHtmlPreviewHost, signHtmlPreviewToken } from "../services/html-preview-token"

const SECRET = "preview-test-secret-at-least-16-chars"
const PREVIEW_SHIM_URL = "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1"
const PREVIEW_TOKEN_URL = "https://alook.ai/api/community/channels/c1/attachments/att_1/preview-token"
const IFRAME_SAME_ORIGIN = { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin" } as const
const IFRAME_CROSS_SITE = { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" } as const
const CONTRACT_HEADER = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

const makeEnv = (over: Partial<ApiEnv> = {}): ApiEnv =>
  ({
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { get: mocks.r2Get } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        return url.includes("/rate-limit/check")
          ? Response.json({ allowed: true })
          : Response.json({ sent: 1 })
      }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
    ALOOK_HTML_PREVIEW_ORIGIN: "https://preview.alook.page",
    ...over,
  }) as ApiEnv

const fetchIsolated = (url: string, init?: RequestInit, env = makeEnv()) =>
  worker.fetch!(new Request(url, init) as never, env, makeExecutionCtx().ctx)

const htmlRow = (over: Record<string, unknown> = {}) => ({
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
})

const r2Body = (text: string) => {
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
      PREVIEW_SHIM_URL,
      { headers: { Cookie: "__Secure-better-auth.session_token=live", ...IFRAME_SAME_ORIGIN, "Sec-Fetch-User": "?1" } },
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

    const isolatedRes = await fetchIsolated(location, {
      headers: { Cookie: "__Secure-better-auth.session_token=should-be-ignored", ...IFRAME_CROSS_SITE },
    })
    expect(isolatedRes.status).toBe(200)
    expect(isolatedRes.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(isolatedRes.headers.get("content-disposition")).toContain("inline")
    expect(isolatedRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts;")
    expect(isolatedRes.headers.get("content-security-policy")).toContain("frame-ancestors https://alook.ai")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("allow-forms")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("allow-same-origin")
    expect(isolatedRes.headers.get("content-security-policy")).not.toContain("https://alook.page")
    const cacheControl = isolatedRes.headers.get("cache-control") ?? ""
    const maxAgeMatch = /^private, max-age=(\d+)$/.exec(cacheControl)
    expect(maxAgeMatch, `expected bounded private max-age, got: ${cacheControl}`).not.toBeNull()
    expect(Number(maxAgeMatch![1])).toBeGreaterThan(0)
    expect(Number(maxAgeMatch![1])).toBeLessThanOrEqual(900)
    expect(cacheControl).not.toContain("public")
    expect(isolatedRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(isolatedRes.headers.get("set-cookie")).toBeNull()
    expect(isolatedRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(isolatedRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(isolatedRes.headers.get("x-dns-prefetch-control")).toBe("off")
    const body = await isolatedRes.text()
    expect(body).toContain("alook-html-ready")
    expect(body).toContain('const PARENT_ORIGIN = "https://alook.ai"')

    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body><p>Hello head</p></body></html>"))
    const headRes = await fetchIsolated(location, { method: "HEAD", headers: IFRAME_CROSS_SITE })
    expect(headRes.status).toBe(200)
    const headCacheControl = headRes.headers.get("cache-control") ?? ""
    const headMaxAgeMatch = /^private, max-age=(\d+)$/.exec(headCacheControl)
    expect(headMaxAgeMatch, `expected bounded private max-age on HEAD, got: ${headCacheControl}`).not.toBeNull()
    expect(Number(headMaxAgeMatch![1])).toBeGreaterThan(0)
    expect(Number(headMaxAgeMatch![1])).toBeLessThanOrEqual(900)
    expect(headRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    expect(headRes.headers.get("x-dns-prefetch-control")).toBe("off")
    expect(await headRes.text()).toBe("")
  })

  it("enforces private, no-store on unauthenticated 401 responses", async () => {
    mocks.resolveHumanSession.mockResolvedValueOnce({ kind: "none" })

    const res = await app.request("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html", {}, makeEnv())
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
      IFRAME_CROSS_SITE,
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
    ]
    for (const method of ["GET", "HEAD"] as const) {
      for (const headers of blockedHeaderSets) {
        const res = await app.request(
          PREVIEW_SHIM_URL,
          { method, headers: { Cookie: "__Secure-better-auth.session_token=live", ...headers } },
          makeEnv(),
        )
        expect(res.status).toBe(403)
        expect(res.headers.get("cache-control")).toBe("private, no-store")
        expect(res.headers.get("x-content-type-options")).toBe("nosniff")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Dest")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Mode")
        expect(res.headers.get("vary")).toContain("Sec-Fetch-Site")
        if (method === "HEAD") expect(await res.text()).toBe("")
        else expect(res.headers.get("content-type")).toContain("application/json")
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
      const res = await app.request(url, { headers: IFRAME_SAME_ORIGIN }, makeEnv())
      expect(res.status).toBe(404)
      expect(res.headers.get("cache-control")).toBe("private, no-store")
      expect(res.headers.get("x-alook-community-contract")).toBeNull()
      await expect(res.json()).resolves.toEqual({ error: "attachment not found" })
    }
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("rejects bot and isBot callers with 403 on both /c/preview/* and POST preview-token without touching DB or R2", async () => {
    const botActor = { kind: "ok", actor: { botUserId: "bot1", ownerUserId: "u1", machineId: "m1", isActive: true } }
    const isBotSession = { kind: "ok", user: { id: "bot_u1", email: "bot-1@bots.alook.local", isBot: true } }

    mocks.resolveBotActor.mockResolvedValueOnce(botActor)
    const shimBotRes = await app.request(PREVIEW_SHIM_URL, { headers: { Authorization: "Bearer crk_bot", ...IFRAME_SAME_ORIGIN } }, makeEnv())
    expect(shimBotRes.status).toBe(403)
    expect(shimBotRes.headers.get("cache-control")).toBe("private, no-store")

    mocks.resolveHumanSession.mockResolvedValueOnce(isBotSession)
    const shimIsBotRes = await app.request(PREVIEW_SHIM_URL, { headers: { Cookie: "__Secure-better-auth.session_token=bot", ...IFRAME_SAME_ORIGIN } }, makeEnv())
    expect(shimIsBotRes.status).toBe(403)

    mocks.resolveBotActor.mockResolvedValueOnce(botActor)
    const tokenBotRes = await app.request(PREVIEW_TOKEN_URL, { method: "POST", headers: { Authorization: "Bearer crk_bot" } }, makeEnv())
    expect(tokenBotRes.status).toBe(403)

    mocks.resolveHumanSession.mockResolvedValueOnce(isBotSession)
    const tokenIsBotRes = await app.request(
      PREVIEW_TOKEN_URL,
      { method: "POST", headers: { Cookie: "__Secure-better-auth.session_token=bot", ...CONTRACT_HEADER } },
      makeEnv(),
    )
    expect(tokenIsBotRes.status).toBe(403)

    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("mints scoped HMAC preview tokens via POST preview-token and enforces Fetch Metadata, legacy WebKit fallback, expiry, tamper, staging frame-ancestors, and live revocation on preview.alook.page", async () => {
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    const mintRes = await app.request(
      `${PREVIEW_TOKEN_URL}?v=0.1.102`,
      { method: "POST", headers: { Cookie: "__Secure-better-auth.session_token=live", ...CONTRACT_HEADER } },
      makeEnv(),
    )
    expect(mintRes.status).toBe(200)
    expect(mintRes.headers.get("cache-control")).toContain("no-store")
    const minted = (await mintRes.json()) as { previewUrl: string; origin: string; expiresAt: string }
    expect(minted.origin).toBe("https://preview.alook.page")
    expect(minted.previewUrl).toMatch(/^https:\/\/preview\.alook\.page\/_att\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?v=0\.1\.102$/)
    expect(Date.parse(minted.expiresAt)).toBeGreaterThan(Date.now())

    // Modern non-iframe & partial Fetch Metadata blocked on preview.alook.page
    for (const headers of [
      { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Dest": "iframe" },
    ] as Record<string, string>[]) {
      const blocked = await fetchIsolated(minted.previewUrl, { headers })
      expect(blocked.status).toBe(403)
      expect(blocked.headers.get("cache-control")).toBe("private, no-store")
      expect(blocked.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")
    }

    // Legacy WebKit (< macOS 13.4 / < iOS 16.4) with ALL Sec-Fetch-* absent is allowed on isolated preview host
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Legacy WebKit OK</body></html>"))
    const legacyWebKit = await fetchIsolated(minted.previewUrl)
    expect(legacyWebKit.status).toBe(200)
    expect(legacyWebKit.headers.get("content-security-policy")).toContain("frame-ancestors https://alook.ai")
    expect(await legacyWebKit.text()).toContain("Legacy WebKit OK")

    // Tampered token returns 403
    const tamperedUrl = minted.previewUrl.replace(/(\.[A-Za-z0-9_-]+)\?/, "$1x?")
    expect((await fetchIsolated(tamperedUrl, { headers: IFRAME_CROSS_SITE })).status).toBe(403)

    // Non-canonical trailing-bit malleability on the 43rd base64url signature char is rejected
    const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const tokenPart = new URL(minted.previewUrl).pathname.slice("/_att/".length)
    const [encodedPart, sigPart] = tokenPart.split(".") as [string, string]
    expect(sigPart).toHaveLength(43)
    const lastIdx = base64UrlAlphabet.indexOf(sigPart[42]!)
    const malleableSig = `${sigPart.slice(0, 42)}${base64UrlAlphabet[lastIdx ^ 1]!}`
    expect(Buffer.from(malleableSig, "base64url").equals(Buffer.from(sigPart, "base64url"))).toBe(true)
    expect((await fetchIsolated(`https://preview.alook.page/_att/${encodedPart}.${malleableSig}`, { headers: IFRAME_CROSS_SITE })).status).toBe(403)

    // Non-loopback HTTP request to /_att/* fails closed with 403 no-store without echoing token in Location
    const httpPreviewRes = await fetchIsolated(minted.previewUrl, {
      headers: { "x-forwarded-proto": "http", ...IFRAME_CROSS_SITE },
    })
    expect(httpPreviewRes.status).toBe(403)
    expect(httpPreviewRes.headers.get("location")).toBeNull()
    expect(httpPreviewRes.headers.get("cache-control")).toBe("no-store")
    expect(httpPreviewRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(httpPreviewRes.headers.get("x-content-type-options")).toBe("nosniff")

    // Expired token returns 403
    const expired = signHtmlPreviewToken(SECRET, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
      nowMs: Date.now() - 20 * 60_000,
      ttlSec: 60,
    })
    expect((await fetchIsolated(`https://preview.alook.page/_att/${expired.token}`, { headers: IFRAME_CROSS_SITE })).status).toBe(403)

    // Revoked member / deleted attachment returns 404 immediately even with a valid token
    mocks.getReadableAttachmentById.mockResolvedValueOnce(null)
    const revokedRes = await fetchIsolated(minted.previewUrl, { headers: IFRAME_CROSS_SITE })
    expect(revokedRes.status).toBe(404)
    expect(revokedRes.headers.get("cache-control")).toBe("private, no-store")

    // Staging preview host locks frame-ancestors and PARENT_ORIGIN to staging.alook.ai
    const stagingEnv = makeEnv({ ALOOK_HTML_PREVIEW_ORIGIN: "https://staging-preview.alook.page" })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Staging OK</body></html>"))
    const stagingToken = signHtmlPreviewToken(SECRET, { attachmentId: "att_1", channelId: "c1", userId: "u1" })
    const stagingRes = await fetchIsolated(
      `https://staging-preview.alook.page/_att/${stagingToken.token}`,
      { headers: IFRAME_CROSS_SITE },
      stagingEnv,
    )
    expect(stagingRes.status).toBe(200)
    expect(stagingRes.headers.get("content-security-policy")).toContain("frame-ancestors https://staging.alook.ai")
    expect(await stagingRes.text()).toContain('const PARENT_ORIGIN = "https://staging.alook.ai"')
  })

  it("returns 404/415/422/502 with private, no-store for unreadable, non-HTML, oversized, invalid, or missing-R2 attachments", async () => {
    const shimUrl = "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html"

    mocks.getReadableAttachmentById.mockResolvedValueOnce(null)
    const missing = await app.request(shimUrl, { headers: IFRAME_SAME_ORIGIN }, makeEnv())
    expect(missing.status).toBe(404)
    expect(missing.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ filename: "a.png", contentType: "image/png" }))
    const nonHtml = await app.request(shimUrl, { headers: IFRAME_SAME_ORIGIN }, makeEnv())
    expect(nonHtml.status).toBe(415)
    expect(nonHtml.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ size: 2 * 1024 * 1024 + 1 }))
    const oversized = await app.request(shimUrl, { headers: IFRAME_SAME_ORIGIN }, makeEnv())
    expect(oversized.status).toBe(422)
    expect(oversized.headers.get("cache-control")).toBe("private, no-store")

    const validToken = signHtmlPreviewToken(SECRET, { attachmentId: "att_1", channelId: "c1", userId: "u1" })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<style>body{height:100vh}</style>"))
    const invalidHtmlRes = await fetchIsolated(`https://preview.alook.page/_att/${validToken.token}`, { headers: IFRAME_CROSS_SITE })
    expect(invalidHtmlRes.status).toBe(422)
    expect(invalidHtmlRes.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(null)
    const missingR2Res = await fetchIsolated(`https://preview.alook.page/_att/${validToken.token}`, { headers: IFRAME_CROSS_SITE })
    expect(missingR2Res.status).toBe(502)
    expect(missingR2Res.headers.get("cache-control")).toBe("private, no-store")
  })

  it("bounds isolated HTML preview Cache-Control to remaining token TTL [0, 900] and falls back to private, no-store below 1s", async () => {
    const nowMs = Date.now()

    const shortToken = signHtmlPreviewToken(SECRET, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
      nowMs,
      ttlSec: 180,
    })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Short TTL</body></html>"))
    const shortRes = await fetchIsolated(`https://preview.alook.page/_att/${shortToken.token}`, { headers: IFRAME_CROSS_SITE })
    expect(shortRes.status).toBe(200)
    const shortMatch = /^private, max-age=(\d+)$/.exec(shortRes.headers.get("cache-control") ?? "")
    expect(shortMatch).not.toBeNull()
    expect(Number(shortMatch![1])).toBeGreaterThan(0)
    expect(Number(shortMatch![1])).toBeLessThanOrEqual(180)

    const longToken = signHtmlPreviewToken(SECRET, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
      nowMs,
      ttlSec: 3600,
    })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Long TTL clamped</body></html>"))
    const longRes = await fetchIsolated(`https://preview.alook.page/_att/${longToken.token}`, { headers: IFRAME_CROSS_SITE })
    expect(longRes.status).toBe(200)
    expect(longRes.headers.get("cache-control")).toBe("private, max-age=900")

    // Sub-second remaining TTL floors to 0 and must fall back to private, no-store
    const subSecondNowMs = Math.floor(nowMs / 1000) * 1000 + 500
    vi.spyOn(Date, "now").mockReturnValue(subSecondNowMs)
    const almostExpired = signHtmlPreviewToken(SECRET, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
      nowMs: subSecondNowMs,
      ttlSec: 1,
    })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Almost expired</body></html>"))
    const almostExpiredRes = await fetchIsolated(
      `https://preview.alook.page/_att/${almostExpired.token}`,
      { headers: IFRAME_CROSS_SITE },
    )
    expect(almostExpiredRes.status).toBe(200)
    expect(almostExpiredRes.headers.get("cache-control")).toBe("private, no-store")
    vi.restoreAllMocks()
  })

  it("mints and serves proxied loopback /_att/* HTML previews on the web port while prod ignores X-Forwarded-Host", async () => {
    const selfHostedEnv = makeEnv({ ALOOK_HTML_PREVIEW_ORIGIN: "", ALOOK_SELF_HOSTED: "1" })
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    const tokenRes = await app.request(
      "http://localhost:15214/api/community/channels/c1/attachments/att_1/preview-token",
      {
        method: "POST",
        headers: {
          ...CONTRACT_HEADER,
          "X-Forwarded-Host": "localhost:15210",
          "X-Forwarded-Proto": "http",
        },
      },
      selfHostedEnv,
    )
    expect(tokenRes.status).toBe(200)
    const minted = (await tokenRes.json()) as { previewUrl: string; origin: string }
    expect(minted.origin).toBe("http://preview.alook.page.localhost:15210")
    expect(minted.previewUrl.startsWith("http://preview.alook.page.localhost:15210/_att/")).toBe(true)

    const previewPath = new URL(minted.previewUrl).pathname
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Self-hosted OK</body></html>"))
    const proxiedRes = await fetchIsolated(
      `http://localhost:15214${previewPath}`,
      {
        headers: {
          "X-Forwarded-Host": "preview.alook.page.localhost:15210",
          "X-Forwarded-Proto": "http",
          ...IFRAME_CROSS_SITE,
        },
      },
      selfHostedEnv,
    )
    expect(proxiedRes.status).toBe(200)
    expect(proxiedRes.headers.get("content-security-policy")).toContain("frame-ancestors http://localhost:15210 http://127.0.0.1:15210")
    expect(await proxiedRes.text()).toContain("Self-hosted OK")

    // Prod alook.ai ignores spoofed X-Forwarded-Host on both minting and /_att/* routing
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    const prodTokenRes = await app.request(
      PREVIEW_TOKEN_URL,
      {
        method: "POST",
        headers: {
          ...CONTRACT_HEADER,
          "X-Forwarded-Host": "localhost:15210",
          "X-Forwarded-Proto": "http",
        },
      },
      makeEnv(),
    )
    expect(prodTokenRes.status).toBe(200)
    const prodMinted = (await prodTokenRes.json()) as { origin: string }
    expect(prodMinted.origin).toBe("https://preview.alook.page")

    const prodSpoofed = await fetchIsolated(
      `https://alook.ai${previewPath}`,
      {
        headers: {
          "X-Forwarded-Host": "preview.alook.page.localhost:15210",
          ...IFRAME_CROSS_SITE,
        },
      },
      makeEnv(),
    )
    expect(prodSpoofed.status).toBe(404)
  })

  it("rate-limits POST preview-token with 429 + Retry-After before querying DB or minting token", async () => {
    const rateLimitedEnv = makeEnv({
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 17 })),
      } as unknown as Fetcher,
    })
    const res = await app.request(
      PREVIEW_TOKEN_URL,
      { method: "POST", headers: CONTRACT_HEADER },
      rateLimitedEnv,
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("17")
    expect(res.headers.get("Cache-Control")).toContain("private, no-store")
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
  })

  it("maps retryable D1 failures on preview shim and isolated preview host to 503 with Retry-After and keeps non-retryable errors as 500", async () => {
    mocks.getReadableAttachmentById.mockRejectedValueOnce(makeD1Error("internal_error"))
    const shimRes = await app.request(PREVIEW_SHIM_URL, { headers: IFRAME_SAME_ORIGIN }, makeEnv())
    expect(shimRes.status).toBe(503)
    expect(shimRes.headers.get("Retry-After")).toBe("1")

    const { token } = signHtmlPreviewToken(SECRET, {
      attachmentId: "att_1",
      channelId: "c1",
      userId: "u1",
    })
    const isolatedUrl = `https://preview.alook.page/_att/${encodeURIComponent(token)}`

    mocks.getReadableAttachmentById.mockRejectedValueOnce(makeD1Error("internal_error"))
    const isolated503 = await fetchIsolated(isolatedUrl, { headers: IFRAME_CROSS_SITE }, makeEnv())
    expect(isolated503.status).toBe(503)
    expect(isolated503.headers.get("Retry-After")).toBe("1")

    mocks.getReadableAttachmentById.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
    const isolatedOverload503 = await fetchIsolated(isolatedUrl, { headers: IFRAME_CROSS_SITE }, makeEnv())
    expect(isolatedOverload503.status).toBe(503)
    expect(isolatedOverload503.headers.get("Retry-After")).toBe("2")

    mocks.getReadableAttachmentById.mockRejectedValueOnce(new Error("unexpected preview boom"))
    const isolated500 = await fetchIsolated(isolatedUrl, { headers: IFRAME_CROSS_SITE }, makeEnv())
    expect(isolated500.status).toBe(500)
    expect(isolated500.headers.get("Retry-After")).toBeNull()
  })

  it(
    "serves GET/HEAD /_sandbox with private version-gated Cache-Control, CSP parity, Fetch Metadata, and 0 DB/R2",
    async () => {
    const versionedUrl = `https://preview.alook.page/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`
    const blockedDoc = await fetchIsolated(versionedUrl, {
      headers: { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" },
    })
    expect(blockedDoc.status).toBe(403)

    const blockedHttp = await fetchIsolated(versionedUrl, {
      headers: { "X-Forwarded-Proto": "http", ...IFRAME_CROSS_SITE },
    })
    expect(blockedHttp.status).toBe(403)

    const methodNotAllowed = await fetchIsolated(versionedUrl, {
      method: "POST",
      headers: IFRAME_CROSS_SITE,
    })
    expect(methodNotAllowed.status).toBe(405)

    // Exact ?v= match receives private immutable caching (never public on a Sec-Fetch-*-gated route)
    const res = await fetchIsolated(versionedUrl, {
      headers: { Cookie: "__Secure-better-auth.session_token=secret", ...IFRAME_CROSS_SITE },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(res.headers.get("Set-Cookie")).toBeNull()
    const csp = res.headers.get("Content-Security-Policy") ?? ""
    expect(csp).toContain("sandbox allow-scripts;")
    expect(csp).toContain("default-src 'none';")
    expect(csp).toContain("connect-src 'none';")
    expect(csp).toContain("frame-ancestors https://alook.ai")
    const body = await res.text()
    expect(body).toContain("alook-html-shell-ready")
    expect(body).toContain("body{padding:4px}")

    const headRes = await fetchIsolated(versionedUrl, {
      method: "HEAD",
      headers: IFRAME_CROSS_SITE,
    })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(await headRes.text()).toBe("")

    // Missing or mismatched ?v= MUST NOT receive immutable or public caching
    const unversionedRes = await fetchIsolated("https://preview.alook.page/_sandbox", {
      headers: IFRAME_CROSS_SITE,
    })
    expect(unversionedRes.status).toBe(200)
    expect(unversionedRes.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate")

    const staleVersionRes = await fetchIsolated("https://preview.alook.page/_sandbox?v=stale-version", {
      headers: IFRAME_CROSS_SITE,
    })
    expect(staleVersionRes.status).toBe(200)
    expect(staleVersionRes.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate")

    for (const badUrl of [
      "https://preview.alook.page/_sandbox?v=",
      `https://preview.alook.page/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}x`,
      `https://preview.alook.page/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION.toUpperCase()}`,
    ]) {
      const badRes = await fetchIsolated(badUrl, { headers: IFRAME_CROSS_SITE })
      expect(badRes.status).toBe(200)
      expect(badRes.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate")
    }

    for (const headBadUrl of [
      "https://preview.alook.page/_sandbox",
      "https://preview.alook.page/_sandbox?v=stale-version",
    ]) {
      const headBadRes = await fetchIsolated(headBadUrl, { method: "HEAD", headers: IFRAME_CROSS_SITE })
      expect(headBadRes.status).toBe(200)
      expect(headBadRes.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate")
      expect(await headBadRes.text()).toBe("")
    }

    const stagingRes = await fetchIsolated(
      `https://staging-preview.alook.page/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`,
      { headers: IFRAME_CROSS_SITE },
    )
    expect(stagingRes.status).toBe(200)
    expect(stagingRes.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(stagingRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors https://staging.alook.ai")

    const loopbackRes = await fetchIsolated("http://preview.alook.page.localhost:3000/_sandbox", {
      headers: IFRAME_CROSS_SITE,
    })
    expect(loopbackRes.status).toBe(200)
    expect(loopbackRes.headers.get("Cache-Control")).toBe("private, max-age=300, must-revalidate")
    expect(loopbackRes.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors http://localhost:3000 http://127.0.0.1:3000",
    )

    const unknownHostUrl = new URL("https://unknown.example/_sandbox")
    const unknownHostRes = await handleHtmlPreviewHost(
      new Request(unknownHostUrl, { headers: IFRAME_CROSS_SITE }),
      unknownHostUrl,
      makeEnv(),
    )
    expect(unknownHostRes.status).toBe(404)

    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })
})

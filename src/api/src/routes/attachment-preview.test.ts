import { beforeEach, describe, expect, it, vi } from "vitest"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../services/attachment-media"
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

import { app } from "../app"

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { get: mocks.r2Get } as unknown as R2Bucket,
    BETTER_AUTH_SECRET: "preview-test-secret",
  } as ApiEnv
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

describe("GET /c/preview/channels/:id/attachments/:attachmentId", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveHumanSession.mockResolvedValue({
      kind: "ok",
      user: { id: "u1", email: "u1@example.test", isBot: false },
    })
  })

  it("serves sandboxed opaque-origin HTML previews for authorized humans with exact CSP, Vary, Cache-Control, and no community contract header", async () => {
    mocks.getReadableAttachmentById.mockResolvedValue(htmlRow())
    mocks.r2Get.mockResolvedValue(r2Body("<!doctype html><html><body><p>Hello native</p></body></html>"))

    const res = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      {
        headers: {
          Cookie: "__Secure-better-auth.session_token=live",
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-User": "?1",
        },
      },
      makeEnv(),
    )

    expect(res.status).toBe(200)
    expect(mocks.getReadableAttachmentById).toHaveBeenCalledWith(expect.anything(), "att_1", "u1")
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("content-disposition")).toContain("inline")
    expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'self'")
    expect(res.headers.get("content-security-policy")).not.toContain("allow-same-origin")
    expect(res.headers.get("cache-control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Authorization, X-Alook-Bot-Id")
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("x-alook-community-contract")).toBeNull()
    expect(await res.text()).toContain("alook-html-ready")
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

  it("rejects non-iframe Fetch-Metadata requests with 403 on both /c/preview/* and /api/community/...?preview=html while keeping legacy absent-header WebKit compatible (RedTeam P0-1 / P1-6)", async () => {
    for (const headers of [
      { "Sec-Fetch-Dest": "document" },
      { "Sec-Fetch-Dest": "empty" },
      { "Sec-Fetch-Dest": "navigate" },
      { "Sec-Fetch-User": "?1" },
      { "Sec-Fetch-Mode": "cors" },
    ] as Record<string, string>[]) {
      const previewRes = await app.request(
        "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
        { headers },
        makeEnv(),
      )
      expect(previewRes.status).toBe(403)
      expect(previewRes.headers.get("cache-control")).toBe("private, no-store")
      expect(previewRes.headers.get("vary")).toContain("Sec-Fetch-Dest")
      expect(previewRes.headers.get("vary")).toContain("Sec-Fetch-Mode")
    }
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()

    // Same guard enforced on /api/community/channels/:id/attachments/:attachmentId?preview=html
    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    const apiBlocked = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
      { headers: { Cookie: "__Secure-better-auth.session_token=live", "Sec-Fetch-Dest": "document" } },
      makeEnv(),
    )
    expect(apiBlocked.status).toBe(403)
    expect(apiBlocked.headers.get("cache-control")).toBe("private, no-store")
    expect(apiBlocked.headers.get("vary")).toContain("Sec-Fetch-Dest")
    expect(apiBlocked.headers.get("vary")).toContain("Sec-Fetch-Mode")
    expect(mocks.r2Get).not.toHaveBeenCalled()

    // Chromium iframe navigations carrying Sec-Fetch-Dest: iframe + Sec-Fetch-User: ?1 succeed on both doors
    for (const url of [
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
    ]) {
      mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
      mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Iframe User OK</body></html>"))
      const iframeUserRes = await app.request(
        url,
        {
          headers: {
            Cookie: "__Secure-better-auth.session_token=live",
            "Sec-Fetch-Dest": "iframe",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-User": "?1",
          },
        },
        makeEnv(),
      )
      expect(iframeUserRes.status).toBe(200)
      expect(iframeUserRes.headers.get("vary")).toContain("Sec-Fetch-Dest")
      expect(iframeUserRes.headers.get("vary")).toContain("Sec-Fetch-Mode")
    }

    // Legacy pre-16.4 WebKit omitting all Sec-Fetch-* headers stays compatible on both doors
    for (const url of [
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
    ]) {
      mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
      mocks.r2Get.mockResolvedValueOnce(r2Body("<!doctype html><html><body>Legacy OK</body></html>"))
      const legacyRes = await app.request(
        url,
        { headers: { Cookie: "__Secure-better-auth.session_token=live" } },
        makeEnv(),
      )
      expect(legacyRes.status).toBe(200)
      expect(legacyRes.headers.get("vary")).toContain("Sec-Fetch-Dest")
      expect(legacyRes.headers.get("vary")).toContain("Sec-Fetch-Mode")
    }
  })

  it("never falls back to raw download when ?preview=html is absent/tampered and rejects malformed percent-encoding with 404", async () => {
    for (const url of [
      "https://alook.ai/c/preview/channels/c1/attachments/att_1",
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=raw",
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=1",
      "https://alook.ai/c/preview/channels/c1/attachments/%E0%A4%A?preview=html",
    ]) {
      const res = await app.request(url, { headers: { "Sec-Fetch-Dest": "iframe" } }, makeEnv())
      expect(res.status).toBe(404)
      expect(res.headers.get("cache-control")).toBe("private, no-store")
      expect(res.headers.get("x-alook-community-contract")).toBeNull()
      await expect(res.json()).resolves.toEqual({ error: "attachment not found" })
    }
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("rejects bot callers with 404 without touching DB or R2", async () => {
    mocks.resolveBotActor.mockResolvedValueOnce({
      kind: "ok",
      actor: { botUserId: "bot1", ownerUserId: "u1", machineId: "m1", isActive: true },
    })

    const res = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html&v=1",
      { headers: { Authorization: "Bearer crk_bot", "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )

    expect(res.status).toBe(404)
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(mocks.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(mocks.r2Get).not.toHaveBeenCalled()
  })

  it("returns 404/415/422/502 with private, no-store for unreadable, non-HTML, oversized, invalid, or missing-R2 attachments", async () => {
    mocks.getReadableAttachmentById.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: { "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )
    expect(missing.status).toBe(404)
    expect(missing.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ filename: "a.png", contentType: "image/png" }))
    const nonHtml = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: { "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )
    expect(nonHtml.status).toBe(415)
    expect(nonHtml.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow({ size: 2 * 1024 * 1024 + 1 }))
    const oversized = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: { "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )
    expect(oversized.status).toBe(422)
    expect(oversized.headers.get("cache-control")).toBe("private, no-store")

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(r2Body("<style>body{height:100vh}</style>"))
    const viewportUnits = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: { "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )
    expect(viewportUnits.status).toBe(422)

    mocks.getReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mocks.r2Get.mockResolvedValueOnce(null)
    const missingR2 = await app.request(
      "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
      { headers: { "Sec-Fetch-Dest": "iframe" } },
      makeEnv(),
    )
    expect(missingR2.status).toBe(502)
  })
})

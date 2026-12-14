import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockR2Get = vi.fn()
const mockGetReadableAttachmentById = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityAttachment: { getReadableAttachmentById: (...args: unknown[]) => mockGetReadableAttachmentById(...args) },
}))
vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>(
    "@/lib/middleware/community-actor",
  )
  return {
    ...actual,
    communityActorPolicy: () => ({
      resolve: async (req: NextRequest) => {
        const authz = req?.headers?.get?.("Authorization") ?? ""
        const actor = authz.startsWith("Bearer crk_")
          ? { kind: "bot", userId: "bot_1", ownerUserId: "o_1", machineId: "m_1" }
          : { kind: "human", userId: "u1", email: "u@t.com", isBot: false }
        return {
          context: {
            env: {
              COMMUNITY_MEDIA: {
                get: (...args: unknown[]) => mockR2Get(...args),
              },
            },
            actor,
          },
        }
      },
    }),
  }
})

import { GET } from "./route"
import { ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "@/lib/community/storage"
import { htmlAttachmentPreviewUrl } from "@/lib/community/media/html-preview-policy"

function makeReq(query = "?preview=html&v=1.2.3", headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost/c/preview/channels/c1/attachments/att_1${query}`, {
    method: "GET",
    headers,
  })
}

const makeCtx = (attachmentId: string | undefined = "att_1", id = "c1") =>
  ({ params: Promise.resolve({ id, ...(attachmentId ? { attachmentId } : {}) }) }) as never

const htmlRow = (over: Record<string, unknown> = {}) => ({
  id: "att_1",
  messageId: "m_1",
  targetId: "c1",
  uploaderId: "someone",
  r2Key: "channel/c1/uuid/page.html",
  filename: "page.html",
  contentType: "text/html",
  size: 48,
  width: null,
  height: null,
  ...over,
})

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

describe("GET /c/preview/channels/[id]/attachments/[attachmentId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("maps community attachment URLs onto /c/preview/* while preserving version encoding", () => {
    expect(htmlAttachmentPreviewUrl("/api/community/channels/c1/attachments/att_1", "0.1.88"))
      .toBe("/c/preview/channels/c1/attachments/att_1?preview=html&v=0.1.88")
    expect(htmlAttachmentPreviewUrl("/api/community/channels/c1/attachments/att_1", "1.2.4+build &next=2"))
      .toBe("/c/preview/channels/c1/attachments/att_1?preview=html&v=1.2.4%2Bbuild%20%26next%3D2")
    expect(htmlAttachmentPreviewUrl("https://cdn.example/demo.html", "1.0"))
      .toBe("https://cdn.example/demo.html?preview=html&v=1.0")
  })

  it("serves sandboxed opaque-origin HTML previews for authorized humans under /c/*", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(htmlRow())
    mockR2Get.mockResolvedValue(r2Body('<!doctype html><html><body><p>Hello native</p></body></html>'))

    const response = await GET(makeReq(), makeCtx())
    expect(response.status).toBe(200)
    expect(mockGetReadableAttachmentById).toHaveBeenCalledWith(expect.anything(), "att_1", "u1")
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("content-disposition")).toContain("inline")
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'self'")
    expect(response.headers.get("content-security-policy")).not.toContain("allow-same-origin")
    expect(response.headers.get("cache-control")).toBe(ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(response.headers.get("vary")).toBe("Authorization")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await response.text()).toContain("alook-html-ready")
  })

  it("never falls back to raw attachment download when ?preview=html is absent or tampered", async () => {
    for (const query of ["", "?preview=raw", "?preview=1"]) {
      const response = await GET(makeReq(query), makeCtx())
      expect(response.status).toBe(404)
      expect(response.headers.get("cache-control")).toBe("private, no-store")
    }
    expect(mockGetReadableAttachmentById).not.toHaveBeenCalled()
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("rejects bot callers with 404 without touching DB or R2", async () => {
    const response = await GET(makeReq("?preview=html&v=1", { Authorization: "Bearer crk_bot" }), makeCtx())
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(mockGetReadableAttachmentById).not.toHaveBeenCalled()
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("returns enumeration-safe 404 when attachment is unreadable and rejects non-HTML/oversized/invalid files", async () => {
    mockGetReadableAttachmentById.mockResolvedValueOnce(null)
    expect((await GET(makeReq(), makeCtx())).status).toBe(404)
    expect(mockR2Get).not.toHaveBeenCalled()

    mockGetReadableAttachmentById.mockResolvedValueOnce(htmlRow({ filename: "a.png", contentType: "image/png" }))
    expect((await GET(makeReq(), makeCtx())).status).toBe(415)

    mockGetReadableAttachmentById.mockResolvedValueOnce(htmlRow({ size: 2 * 1024 * 1024 + 1 }))
    expect((await GET(makeReq(), makeCtx())).status).toBe(422)
    expect(mockR2Get).not.toHaveBeenCalled()

    mockGetReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mockR2Get.mockResolvedValueOnce(r2Body("<style>body{height:100vh}</style>"))
    expect((await GET(makeReq(), makeCtx())).status).toBe(422)

    mockGetReadableAttachmentById.mockResolvedValueOnce(htmlRow())
    mockR2Get.mockResolvedValueOnce(null)
    expect((await GET(makeReq(), makeCtx())).status).toBe(502)
  })
})

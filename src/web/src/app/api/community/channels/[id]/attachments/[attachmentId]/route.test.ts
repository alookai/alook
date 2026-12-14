import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const mockR2Get = vi.fn()
const mockR2Head = vi.fn()
vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))

const mockGetReadableAttachmentById = vi.fn()

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityAttachment: { getReadableAttachmentById: (...a: unknown[]) => mockGetReadableAttachmentById(...a) },
  communityMessage: {  },
  communityChannel: {  },
}))
vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>(
    "@/lib/middleware/community-actor",
  )
  return {
    ...actual,
    communityActorPolicy: () => ({ resolve: async (req: any) => {

      const authz = req?.headers?.get?.("Authorization") ?? ""
      const actor =
        ctx?.actor ??
        (authz.startsWith("Bearer crk_")
          ? { kind: "bot", userId: "bot_1", ownerUserId: "o_1", machineId: "m_1" }
          : { kind: "human", userId: "u1", email: "u@t.com", isBot: false })
      return ({ context: {
        env: {
          COMMUNITY_MEDIA: {
            get: (...a: unknown[]) => mockR2Get(...a),
            head: (...a: unknown[]) => mockR2Head(...a),
          },
        },
        actor,

      } })
    } }),
  }
})

import { GET } from "./route"
import { ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "@/lib/community/storage"

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1", {
    method: "GET",
    headers,
  })
}
const ctx = (attachmentId: string | undefined = "att_1", id = "c1") =>
  ({ params: { id, attachmentId } }) as any

const persistedRow = (over: Record<string, unknown> = {}) => ({
  id: "att_1",
  messageId: "m_1",
  targetId: "c_row", // the row's OWN target — deliberately != path id "c1"
  uploaderId: "someone",
  r2Key: "channel/c_row/uuid/a.png",
  filename: "a.png",
  contentType: "image/png",
  size: 10,
  width: null,
  height: null,
  ...over,
})

const r2Object = (over: Record<string, unknown> = {}, bytes = new Uint8Array(10)) => ({
  body: new Response(bytes).body,
  size: 10,
  httpMetadata: {},
  arrayBuffer: async () => bytes.slice().buffer,
  ...over,
})

function allowPersistedHuman(row = persistedRow()): void {
  mockGetReadableAttachmentById.mockResolvedValue(row)
}

describe("GET /api/community/channels/[id]/attachments/[attachmentId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("404 when attachmentId is missing", async () => {
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx(undefined))
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("404 when the id doesn't exist (bot)", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(null)
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await res.json()).toEqual({ error: "attachment not found" })
  })
  it("authorizes from the ROW's channel, not the path id — member of path-c1 but not row-channel → 404", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(null)

    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx("att_1", "c1"))
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("404 (not 403) when a pending row belongs to another actor — enumeration-safe", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(null)
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await res.json()).toEqual({ error: "attachment not found" })
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("bot: pending row owned by the requesting bot round-trips (200 + X-Alook-Filename)", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({ messageId: null, uploaderId: "bot_1" }))
    mockR2Get.mockResolvedValue(r2Object())
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Type")).toBe("image/png")
    expect(res.headers.get("Content-Length")).toBe("10")
    expect(res.headers.get("X-Alook-Filename")).toBe(encodeURIComponent("a.png"))
    expect(res.headers.get("Cache-Control")).toBeNull()
  })

  it("bot: ignores Range and preserves the full-download protocol", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, index) => index)
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({
      messageId: null,
      uploaderId: "bot_1",
      filename: "clip.mp4",
      contentType: "video/mp4",
    }))
    mockR2Get.mockResolvedValue(r2Object({}, bytes))

    const res = await GET(req({ Authorization: "Bearer crk_abc", Range: "bytes=2-4" }), ctx())

    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(res.headers.get("X-Alook-Filename")).toBe(encodeURIComponent("clip.mp4"))
    expect(res.headers.get("Content-Range")).toBeNull()
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("bot: percent-encodes non-ASCII filenames per RFC 5987", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({ messageId: null, uploaderId: "bot_1", filename: "€€.png" }))
    mockR2Get.mockResolvedValue(r2Object())
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    const encoded = res.headers.get("X-Alook-Filename")
    expect(encoded).toBeTruthy()
    expect(decodeURIComponent(encoded!)).toBe("€€.png")
  })

  it("human: persisted image on a channel the user is a member of → 200 inline + immutable cache, no X-Alook-Filename", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockResolvedValue(r2Object())
    const res = await GET(req(), ctx()) // no crk_ → human arm
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Type")).toBe("image/png")
    expect(res.headers.get("Content-Disposition")).toBe("inline")
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(res.headers.get("X-Alook-Filename")).toBeNull()
  })

  it("human: non-image → attachment; Content-Disposition carries the filename", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({ contentType: "application/pdf", filename: "doc.pdf" }))
    mockR2Get.mockResolvedValue(r2Object({ httpMetadata: { contentType: "application/pdf" } }))
    const res = await GET(req(), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Disposition")).toBe("attachment; filename=\"doc.pdf\"; filename*=UTF-8''doc.pdf")
  })

  it.each(["small-€€.bin", "📎😀.bin", 'a"b\\c.bin', "a\r\nb.bin", "plain.bin"])("human: legal filename header and exact bytes for %j", async filename => {
    const bytes = new Uint8Array([0, 1, 254, 255])
    allowPersistedHuman(persistedRow({ filename, contentType: "application/octet-stream", size: bytes.length }))
    mockR2Get.mockResolvedValue(r2Object({ size: bytes.length }, bytes))
    const res = await GET(req(), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(decodeURIComponent(res.headers.get("Content-Disposition")!.split("filename*=UTF-8''")[1])).toBe(filename)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("human: full media GET is inline, byte-exact, and range-capable", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, index) => index)
    allowPersistedHuman(persistedRow({
      filename: "clip.mp4",
      contentType: "video/mp4",
      size: bytes.byteLength,
    }))
    mockR2Get.mockResolvedValue(r2Object({}, bytes))

    const res = await GET(req(), ctx())

    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Type")).toBe("video/mp4")
    expect(res.headers.get("Content-Disposition")).toBe("inline")
    expect(res.headers.get("Accept-Ranges")).toBe("bytes")
    expect(res.headers.get("Content-Length")).toBe("10")
    expect(res.headers.get("Content-Range")).toBeNull()
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("human: generic-MIME media fallback emits a browser-playable Content-Type", async () => {
    allowPersistedHuman(persistedRow({
      filename: "voice.m4a",
      contentType: "application/octet-stream",
    }))
    mockR2Get.mockResolvedValue(r2Object())

    const res = await GET(req(), ctx())

    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Type")).toBe("audio/mp4")
    expect(res.headers.get("Content-Disposition")).toBe("inline")
    expect(res.headers.get("Accept-Ranges")).toBe("bytes")
  })

  it.each([
    ["bytes=2-5", 2, 4, "bytes 2-5/10"],
    ["bytes=6-", 6, 4, "bytes 6-9/10"],
    ["bytes=-3", 7, 3, "bytes 7-9/10"],
    ["bytes=8-99", 8, 2, "bytes 8-9/10"],
  ])("human: %s returns an exact 206 R2 slice", async (range, offset, length, contentRange) => {
    const bytes = Uint8Array.from({ length: 10 }, (_, index) => index)
    allowPersistedHuman(persistedRow({ filename: "clip.webm", contentType: "video/webm", size: 10 }))
    mockR2Get.mockImplementation(async (_key: string, options?: R2GetOptions) => {
      const requested = options?.range as { offset: number; length: number }
      return r2Object({}, bytes.slice(requested.offset, requested.offset + requested.length))
    })

    const res = await GET(req({ Range: range }), ctx())

    expect(res.status).toBe(206)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset, length } })
    expect(res.headers.get("Content-Range")).toBe(contentRange)
    expect(res.headers.get("Content-Length")).toBe(String(length))
    expect(res.headers.get("Accept-Ranges")).toBe("bytes")
    expect(res.headers.get("Content-Disposition")).toBe("inline")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(offset, offset + length))
  })

  it.each([
    "bytes=",
    "bytes=-0",
    "bytes=5-4",
    "bytes=10-",
    "bytes=0-1,3-4",
    "items=0-1",
    "bytes=one-two",
  ])("human: malformed or unsatisfiable media range %s returns 416 without an object read", async (range) => {
    allowPersistedHuman(persistedRow({ filename: "clip.mp4", contentType: "video/mp4", size: 10 }))

    const res = await GET(req({ Range: range }), ctx())

    expect(res.status).toBe(416)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(res.headers.get("Content-Range")).toBe("bytes */10")
    expect(res.headers.get("Accept-Ranges")).toBe("bytes")
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("human: falls back to R2 HEAD for a legacy media row without size", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, index) => index)
    allowPersistedHuman(persistedRow({ filename: "clip.mov", contentType: "video/quicktime", size: null }))
    mockR2Head.mockResolvedValue({ size: 10 })
    mockR2Get.mockResolvedValue(r2Object({}, bytes.slice(4, 7)))

    const res = await GET(req({ Range: "bytes=4-6" }), ctx())

    expect(mockR2Head).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset: 4, length: 3 } })
    expect(res.status).toBe(206)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Range")).toBe("bytes 4-6/10")
  })

  it("human: ranged media returns 502 when the authorized R2 object is missing", async () => {
    allowPersistedHuman(persistedRow({ filename: "clip.mp4", contentType: "video/mp4", size: 10 }))
    mockR2Get.mockResolvedValue(null)

    const res = await GET(req({ Range: "bytes=0-2" }), ctx())

    expect(res.status).toBe(502)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset: 0, length: 3 } })
  })

  it("human: Range on non-media keeps the existing full attachment response", async () => {
    allowPersistedHuman(persistedRow({ filename: "doc.pdf", contentType: "application/pdf" }))
    mockR2Get.mockResolvedValue(r2Object({ httpMetadata: { contentType: "application/pdf" } }))

    const res = await GET(req({ Range: "bytes=2-4" }), ctx())

    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(res.headers.get("Content-Disposition")).toBe("attachment; filename=\"doc.pdf\"; filename*=UTF-8''doc.pdf")
    expect(res.headers.get("Accept-Ranges")).toBeNull()
    expect(res.headers.get("Content-Range")).toBeNull()
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
  })

  it("uses the shared actor-scoped file query on downloads", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockResolvedValue(r2Object())
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(200)
    expect(res.headers.get("Vary")).toBe("Authorization")
    expect(mockGetReadableAttachmentById).toHaveBeenCalledWith({}, "att_1", "bot_1")
  })

  it("502 when the row exists but R2 has no object (infra drift, not enumeration)", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({ messageId: null, uploaderId: "bot_1" }))
    mockR2Get.mockResolvedValue(null)
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(502)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("getReadableAttachmentById throws → 500 JSON envelope (no binary body leak)", async () => {
    mockGetReadableAttachmentById.mockRejectedValueOnce(new Error("d1_transient"))
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await res.json()).toEqual({ error: "internal error", code: "internal" })
  })

  it("bot: obj.arrayBuffer() throws mid-read → 500 JSON envelope, NOT a truncated 200", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow({ messageId: null, uploaderId: "bot_1" }))
    mockR2Get.mockResolvedValue(
      r2Object({
        arrayBuffer: async () => {
          throw new Error("stream_error")
        },
      }),
    )
    const res = await GET(req({ Authorization: "Bearer crk_abc" }), ctx())
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await res.json()).toEqual({ error: "internal error", code: "internal" })
  })
})

describe("HTML attachment preview mode", () => {
  const previewReq = (headers: Record<string, string> = {}, version = "1.2.3") => new NextRequest(`http://localhost/api/community/channels/c1/attachments/att_1?preview=html&v=${encodeURIComponent(version)}`, { headers })
  const htmlRow = (over: Record<string, unknown> = {}) => persistedRow({ filename: "page.html", contentType: "text/html", size: 40, ...over })
  beforeEach(() => { vi.clearAllMocks() })

  it.each(["1.2.3", "1.2.4+build &next=2"])("checks readability before type validation or reading the object at version %s", async (version) => {
    mockGetReadableAttachmentById.mockResolvedValue(null)
    const response = await GET(previewReq({}, version), ctx())
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(await response.json()).toEqual({ error: "attachment not found" })
    expect(mockR2Get).not.toHaveBeenCalled()
  })
  it.each(["1.2.3", "1.2.4+build &next=2"])("returns privately cacheable HTML with opaque-origin CSP and an early bootstrap at version %s", async (version) => {
    allowPersistedHuman(htmlRow())
    mockR2Get.mockResolvedValue(r2Object({}, new TextEncoder().encode('<!doctype html><html><body><button onclick="this.textContent=2">1</button></body></html>')))
    const response = await GET(previewReq({ Range: "bytes=0-5" }, version), ctx())
    expect(response.status).toBe(200)
    expect(mockGetReadableAttachmentById).toHaveBeenCalledWith(expect.anything(), "att_1", "u1")
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("content-disposition")).toContain("inline")
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
    expect(response.headers.get("content-security-policy")).not.toContain("allow-same-origin")
    expect(response.headers.get("cache-control")).toBe(ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(response.headers.get("vary")).toBe("Authorization")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-length")).toBeNull()
    expect(await response.text()).toContain("alook-html-ready")
    expect(mockR2Get).toHaveBeenCalledExactlyOnceWith("channel/c_row/uuid/a.png")
  })
  it("preserves ordinary HTML download and the bot download contract", async () => {
    for (const request of [req(), previewReq({ Authorization: "Bearer crk_abc" })]) {
      allowPersistedHuman(htmlRow())
      mockR2Get.mockResolvedValue(r2Object({}, new TextEncoder().encode("<p>original</p>")))
      const response = await GET(request, ctx())
      expect(await response.text()).toBe("<p>original</p>")
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'")
      expect(response.headers.get("content-security-policy")).not.toContain("allow-scripts")
      if (request.headers.has("authorization")) {
        expect(response.headers.get("x-alook-filename")).toBe("page.html")
        expect(response.headers.get("cache-control")).toBeNull()
      } else {
        expect(response.headers.get("content-disposition")).toContain("attachment")
        expect(response.headers.get("cache-control")).toBe(ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
      }
    }
  })
  it("rejects incompatible type and declared oversize without an object read", async () => {
    for (const [row, status] of [[htmlRow({ contentType: "image/png" }), 415], [htmlRow({ size: 2 * 1024 * 1024 + 1 }), 422]] as const) {
      allowPersistedHuman(row)
      const response = await GET(previewReq(), ctx())
      expect(response.status).toBe(status)
      expect(response.headers.get("cache-control")).toBe("private, no-store")
    }
    expect(mockR2Get).not.toHaveBeenCalled()
  })
  it.each(["", "<style>body{height:100vh}</style>"])("fails invalid HTML in this one response", async (html) => {
    allowPersistedHuman(htmlRow())
    mockR2Get.mockResolvedValue(r2Object({}, new TextEncoder().encode(html)))
    const response = await GET(previewReq(), ctx())
    expect(response.status).toBe(422)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })
  it("rejects actual overflow even when the stored size is small", async () => {
    allowPersistedHuman(htmlRow({ size: 1 }))
    const cancel = vi.fn()
    mockR2Get.mockResolvedValue(r2Object({ body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) }, cancel }) }))
    const response = await GET(previewReq(), ctx())
    expect(response.status).toBe(422)
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })
  it("separates missing storage from a failed object stream", async () => {
    allowPersistedHuman(htmlRow())
    mockR2Get.mockResolvedValue(null)
    const missing = await GET(previewReq(), ctx())
    expect(missing.status).toBe(502)
    expect(missing.headers.get("cache-control")).toBe("private, no-store")
    mockR2Get.mockResolvedValue(r2Object({ body: new ReadableStream({ start(c) { c.error(new Error("read failure")) } }) }))
    const failed = await GET(previewReq(), ctx())
    expect(failed.status).toBe(500)
    expect(failed.headers.get("cache-control")).toBe("private, no-store")
  })

  it("retries attachment R2 get on transient internal error (10001)", async () => {
    allowPersistedHuman(persistedRow())
    mockR2Get
      .mockRejectedValueOnce(new Error("get: We encountered an internal error. Please try again. (10001)"))
      .mockResolvedValueOnce(r2Object())

    const response = await GET(req(), ctx())
    expect(response.status).toBe(200)
    expect(mockR2Get).toHaveBeenCalledTimes(2)
  })

  it("human (<= 8 MiB): retries transient R2 Network connection lost mid-read and returns 200", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    allowPersistedHuman(persistedRow({ size: bytes.length }))
    mockR2Get
      .mockResolvedValueOnce(
        r2Object({
          size: bytes.length,
          arrayBuffer: async () => { throw new Error("Network connection lost.") },
        }),
      )
      .mockResolvedValueOnce(r2Object({ size: bytes.length }, bytes))

    const response = await GET(req(), ctx())
    expect(response.status).toBe(200)
    expect(mockR2Get).toHaveBeenCalledTimes(2)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it("human (<= 8 MiB): non-retryable mid-read failure returns 500 JSON instead of leaking a broken stream", async () => {
    allowPersistedHuman(persistedRow({ size: 1024 }))
    mockR2Get.mockResolvedValue(
      r2Object({
        size: 1024,
        arrayBuffer: async () => { throw new Error("stream corrupted") },
      }),
    )

    const response = await GET(req(), ctx())
    expect(response.status).toBe(500)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await response.json()).toEqual({ error: "internal error", code: "internal" })
  })

  it("human (> 8 MiB): streams obj.body without buffering and cancels locked R2 stream on request abort", async () => {
    const largeSize = 9 * 1024 * 1024
    const cancel = vi.fn()
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    allowPersistedHuman(persistedRow({ filename: "movie.mp4", contentType: "video/mp4", size: largeSize }))
    mockR2Get.mockResolvedValue(
      r2Object({
        size: largeSize,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]))
          },
          cancel,
        }),
        arrayBuffer,
      }),
    )

    const ac = new AbortController()
    const abortableReq = new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1", {
      method: "GET",
      signal: ac.signal,
    })
    const response = await GET(abortableReq, ctx())
    expect(response.status).toBe(200)
    expect(arrayBuffer).not.toHaveBeenCalled()

    // Simulate OpenNext/workerd locking response.body via getReader() before the client disconnects.
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value).toEqual(new Uint8Array([1, 2, 3]))

    ac.abort()
    const afterAbort = await reader.read()
    expect(afterAbort.done).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("human (> 8 MiB media): caps open-ended, Safari full-file closed, and oversized suffix ranges to 4 MiB and preserves bytes=0-0", async () => {
    const videoSize = 18_461_614
    const fourMiB = 4 * 1024 * 1024
    allowPersistedHuman(persistedRow({ filename: "demo.mp4", contentType: "video/mp4", size: videoSize }))

    const chunk0 = new Uint8Array([10, 20, 30, 40])
    mockR2Get
      .mockResolvedValueOnce(
        r2Object({
          size: videoSize,
          arrayBuffer: async () => { throw new Error("Network connection lost.") },
        }),
      )
      .mockResolvedValueOnce(r2Object({ size: videoSize }, chunk0))

    // Chrome/Firefox open-ended Range: bytes=0-
    const res0 = await GET(req({ Range: "bytes=0-" }), ctx())
    expect(res0.status).toBe(206)
    expect(mockR2Get).toHaveBeenNthCalledWith(1, "channel/c_row/uuid/a.png", { range: { offset: 0, length: fourMiB } })
    expect(mockR2Get).toHaveBeenNthCalledWith(2, "channel/c_row/uuid/a.png", { range: { offset: 0, length: fourMiB } })
    expect(res0.headers.get("Content-Range")).toBe(`bytes 0-${fourMiB - 1}/${videoSize}`)
    expect(res0.headers.get("Content-Length")).toBe(String(fourMiB))
    expect(new Uint8Array(await res0.arrayBuffer())).toEqual(chunk0)

    // Safari/iOS WebKit explicit closed full-file Range: bytes=0-<size-1>
    mockR2Get.mockClear()
    const safariChunk = new Uint8Array([55, 66])
    mockR2Get.mockResolvedValueOnce(r2Object({ size: videoSize }, safariChunk))
    const resSafari = await GET(req({ Range: `bytes=0-${videoSize - 1}` }), ctx())
    expect(resSafari.status).toBe(206)
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset: 0, length: fourMiB } })
    expect(resSafari.headers.get("Content-Range")).toBe(`bytes 0-${fourMiB - 1}/${videoSize}`)
    expect(resSafari.headers.get("Content-Length")).toBe(String(fourMiB))
    expect(new Uint8Array(await resSafari.arrayBuffer())).toEqual(safariChunk)

    // Oversized suffix range capped to 4 MiB
    mockR2Get.mockClear()
    mockR2Get.mockResolvedValueOnce(r2Object({ size: videoSize }, new Uint8Array([77])))
    const resSuffix = await GET(req({ Range: "bytes=-10000000" }), ctx())
    expect(resSuffix.status).toBe(206)
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", {
      range: { offset: videoSize - fourMiB, length: fourMiB },
    })
    expect(resSuffix.headers.get("Content-Range")).toBe(`bytes ${videoSize - fourMiB}-${videoSize - 1}/${videoSize}`)
    expect(resSuffix.headers.get("Content-Length")).toBe(String(fourMiB))

    // Single-byte closed range bytes=0-0 is exact length 1 (never treated as open-ended)
    mockR2Get.mockClear()
    mockR2Get.mockResolvedValueOnce(r2Object({ size: videoSize }, new Uint8Array([1])))
    const resZero = await GET(req({ Range: "bytes=0-0" }), ctx())
    expect(resZero.status).toBe(206)
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset: 0, length: 1 } })
    expect(resZero.headers.get("Content-Range")).toBe(`bytes 0-0/${videoSize}`)
    expect(resZero.headers.get("Content-Length")).toBe("1")

    // Final open-ended tail slice (< 4 MiB remaining)
    mockR2Get.mockClear()
    const tailOffset = 16 * 1024 * 1024
    const tailLen = videoSize - tailOffset
    mockR2Get.mockResolvedValueOnce(r2Object({ size: videoSize }, new Uint8Array([99, 100])))
    const resTail = await GET(req({ Range: `bytes=${tailOffset}-` }), ctx())
    expect(resTail.status).toBe(206)
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png", { range: { offset: tailOffset, length: tailLen } })
    expect(resTail.headers.get("Content-Range")).toBe(`bytes ${tailOffset}-${videoSize - 1}/${videoSize}`)
    expect(resTail.headers.get("Content-Length")).toBe(String(tailLen))
  })

  it("short-circuits with 499 before R2 read, during R2 get, on HTML preview, or mid-read when req.signal aborts", async () => {
    allowPersistedHuman(persistedRow({ size: 2048 }))
    const preAborted = new AbortController()
    preAborted.abort()
    const res1 = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1", {
        method: "GET",
        signal: preAborted.signal,
      }),
      ctx(),
    )
    expect(res1.status).toBe(499)
    expect(res1.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).not.toHaveBeenCalled()

    // Pre-aborted HTML preview also skips R2
    allowPersistedHuman(htmlRow())
    const resPreview = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1?preview=html", {
        method: "GET",
        signal: preAborted.signal,
      }),
      ctx(),
    )
    expect(resPreview.status).toBe(499)
    expect(mockR2Get).not.toHaveBeenCalled()

    // Abort during R2 get cancels obj.body and skips arrayBuffer()
    allowPersistedHuman(persistedRow({ size: 2048 }))
    const duringGet = new AbortController()
    const bodyCancel = vi.fn(async () => {})
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(0))
    mockR2Get.mockImplementationOnce(async () => {
      duringGet.abort()
      return r2Object({ size: 2048, body: new ReadableStream({ cancel: bodyCancel }), arrayBuffer: arrayBufferSpy })
    })
    const resDuring = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1", {
        method: "GET",
        signal: duringGet.signal,
      }),
      ctx(),
    )
    expect(resDuring.status).toBe(499)
    expect(bodyCancel).toHaveBeenCalledOnce()
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // Abort mid-arrayBuffer skips retries and returns 499
    mockR2Get.mockClear()
    const midAborted = new AbortController()
    mockR2Get.mockResolvedValueOnce(
      r2Object({
        size: 2048,
        arrayBuffer: async () => {
          midAborted.abort()
          throw new Error("Network connection lost.")
        },
      }),
    )
    const res2 = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/att_1", {
        method: "GET",
        signal: midAborted.signal,
      }),
      ctx(),
    )
    expect(res2.status).toBe(499)
    expect(res2.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).toHaveBeenCalledTimes(1)
  })
})

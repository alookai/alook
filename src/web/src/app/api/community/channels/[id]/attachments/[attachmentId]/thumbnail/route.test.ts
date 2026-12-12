import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockAuthorizeAttachment = vi.fn()
const mockR2Get = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@/lib/community/server/attachment-authorization.server", () => ({
  authorizeAttachment: (...args: unknown[]) => mockAuthorizeAttachment(...args),
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({ resolve: async (req: NextRequest) => ({ context: { actor: { kind: "human", userId: "u1", email: "u@example.test", isBot: false }, env: { DB: {}, COMMUNITY_MEDIA: { get: (...args: unknown[]) => mockR2Get(...args) } } } }) }),
}))

import { GET } from "./route"

const request = new NextRequest("http://localhost/api/community/channels/c1/attachments/a1/thumbnail")
const ctx = { params: { id: "c1", attachmentId: "a1" } } as any

describe("GET attachment thumbnail", () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    { authz: { ok: false }, label: "unauthorized" },
    { authz: { ok: true, row: { thumbnailR2Key: null } }, label: "legacy row" },
  ])("returns enumeration-safe 404 for $label", async ({ authz }) => {
    mockAuthorizeAttachment.mockResolvedValue(authz)
    const response = await GET(request, ctx)
    expect(response.status).toBe(404)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("returns 502 when a declared thumbnail object is missing", async () => {
    mockAuthorizeAttachment.mockResolvedValue({ ok: true, row: { thumbnailR2Key: "key.thumb" } })
    mockR2Get.mockResolvedValue(null)
    expect((await GET(request, ctx)).status).toBe(502)
  })

  it("serves private immutable JPEG bytes with nosniff", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff])
    mockAuthorizeAttachment.mockResolvedValue({ ok: true, row: { thumbnailR2Key: "key.thumb" } })
    mockR2Get.mockResolvedValue({ body: new Response(bytes).body, arrayBuffer: async () => bytes.slice().buffer })
    const response = await GET(request, ctx)
    expect(response.status).toBe(200)
    expect(response.headers.get("Vary")).toBe("Authorization")
    expect(mockR2Get).toHaveBeenCalledWith("key.thumb")
    expect(response.headers.get("Content-Type")).toBe("image/jpeg")
    expect(response.headers.get("Content-Disposition")).toBe("inline")
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable")
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it("retries thumbnail R2 get on transient internal error (10001)", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff])
    mockAuthorizeAttachment.mockResolvedValue({ ok: true, row: { thumbnailR2Key: "key.thumb" } })
    mockR2Get
      .mockRejectedValueOnce(new Error("get: We encountered an internal error. Please try again. (10001)"))
      .mockResolvedValueOnce({ body: new Response(bytes).body, arrayBuffer: async () => bytes.slice().buffer })

    const response = await GET(request, ctx)
    expect(response.status).toBe(200)
    expect(mockR2Get).toHaveBeenCalledTimes(2)
  })

  it("retries thumbnail R2 read when mid-read fails with Network connection lost", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff])
    mockAuthorizeAttachment.mockResolvedValue({ ok: true, row: { thumbnailR2Key: "key.thumb" } })
    mockR2Get
      .mockResolvedValueOnce({
        body: new ReadableStream(),
        arrayBuffer: async () => { throw new Error("Network connection lost.") },
      })
      .mockResolvedValueOnce({ body: new Response(bytes).body, arrayBuffer: async () => bytes.slice().buffer })

    const response = await GET(request, ctx)
    expect(response.status).toBe(200)
    expect(mockR2Get).toHaveBeenCalledTimes(2)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it("short-circuits thumbnail R2 read with 499 when req.signal aborts without retrying", async () => {
    mockAuthorizeAttachment.mockResolvedValue({ ok: true, row: { thumbnailR2Key: "key.thumb" } })

    const preAborted = new AbortController()
    preAborted.abort()
    const res1 = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/a1/thumbnail", {
        signal: preAborted.signal,
      }),
      ctx,
    )
    expect(res1.status).toBe(499)
    expect(res1.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).not.toHaveBeenCalled()

    const duringGet = new AbortController()
    const bodyCancel = vi.fn(async () => {})
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(0))
    mockR2Get.mockImplementationOnce(async () => {
      duringGet.abort()
      return { body: new ReadableStream({ cancel: bodyCancel }), arrayBuffer: arrayBufferSpy }
    })
    const resDuring = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/a1/thumbnail", {
        signal: duringGet.signal,
      }),
      ctx,
    )
    expect(resDuring.status).toBe(499)
    expect(bodyCancel).toHaveBeenCalledOnce()
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    mockR2Get.mockClear()
    const midAborted = new AbortController()
    mockR2Get.mockResolvedValueOnce({
      body: new ReadableStream(),
      arrayBuffer: async () => {
        midAborted.abort()
        throw new Error("Network connection lost.")
      },
    })
    const res2 = await GET(
      new NextRequest("http://localhost/api/community/channels/c1/attachments/a1/thumbnail", {
        signal: midAborted.signal,
      }),
      ctx,
    )
    expect(res2.status).toBe(499)
    expect(res2.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mockR2Get).toHaveBeenCalledTimes(1)
  })
})

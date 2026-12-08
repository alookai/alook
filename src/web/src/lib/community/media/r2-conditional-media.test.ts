import { describe, expect, it, vi } from "vitest"
import { getConditionalMediaResponse } from "./r2-conditional-media"

const CACHE_CONTROL = "private, max-age=31536000, immutable"

describe("getConditionalMediaResponse", () => {
  it("passes onlyIf Headers on If-None-Match and falls back to unconditional get on Invalid ETag", async () => {
    const get = vi.fn()
      .mockRejectedValueOnce(new Error("Invalid ETag"))
      .mockResolvedValueOnce({
        body: new ReadableStream(),
        httpMetadata: { contentType: "image/webp" },
        httpEtag: '"etag-1"',
      })

    const res = await getConditionalMediaResponse(
      { get } as unknown as Pick<R2Bucket, "get">,
      "user-avatar/u1",
      new Request("https://example.test/avatar", { headers: { "if-none-match": "malformed" } }),
      { cacheControl: CACHE_CONTROL },
    )

    expect(res?.status).toBe(200)
    expect(get).toHaveBeenCalledTimes(2)
    expect(get.mock.calls[0]?.[0]).toBe("user-avatar/u1")
    expect((get.mock.calls[0]?.[1] as { onlyIf: Headers }).onlyIf).toBeInstanceOf(Headers)
    expect((get.mock.calls[0]?.[1] as { onlyIf: Headers }).onlyIf.get("if-none-match")).toBe("malformed")
    expect(get.mock.calls[1]).toEqual(["user-avatar/u1"])
  })

  it("rethrows non-ETag R2 failures without a second get", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("R2 unavailable"))

    await expect(
      getConditionalMediaResponse(
        { get } as unknown as Pick<R2Bucket, "get">,
        "user-avatar/u1",
        new Request("https://example.test/avatar", { headers: { "if-none-match": '"etag-1"' } }),
        { cacheControl: CACHE_CONTROL },
      ),
    ).rejects.toThrow("R2 unavailable")
    expect(get).toHaveBeenCalledTimes(1)
  })

  it("never returns 304 when If-None-Match is absent even if a mock omits body", async () => {
    const get = vi.fn().mockResolvedValueOnce({
      httpMetadata: { contentType: "image/webp" },
      httpEtag: '"etag-1"',
    })

    const res = await getConditionalMediaResponse(
      { get } as unknown as Pick<R2Bucket, "get">,
      "user-avatar/u1",
      new Request("https://example.test/avatar"),
      { cacheControl: CACHE_CONTROL },
    )

    expect(res).toBeNull()
    expect(get).toHaveBeenCalledExactlyOnceWith("user-avatar/u1")
  })

  it("retries unconditional and conditional get on R2 internal error (10001)", async () => {
    const get = vi.fn()
      .mockRejectedValueOnce(new Error("get: We encountered an internal error. Please try again. (10001)"))
      .mockResolvedValueOnce({
        body: new ReadableStream(),
        httpMetadata: { contentType: "image/webp" },
        httpEtag: '"etag-2"',
      })

    const res = await getConditionalMediaResponse(
      { get } as unknown as Pick<R2Bucket, "get">,
      "user-avatar/u1",
      new Request("https://example.test/avatar", { headers: { "if-none-match": '"etag-1"' } }),
      { cacheControl: CACHE_CONTROL },
    )

    expect(res?.status).toBe(200)
    expect(get).toHaveBeenCalledTimes(2)
  })
})

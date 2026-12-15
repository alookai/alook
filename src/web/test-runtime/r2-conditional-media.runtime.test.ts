/// <reference types="@cloudflare/vitest-plugin/types" />

import type { WebDbRuntimeEnv } from "./runtime-env"
import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { getConditionalMediaResponse } from "@alook/api/services"

const runtimeEnv = env as unknown as WebDbRuntimeEnv
const mediaKeys: string[] = []
const CACHE_CONTROL = "private, max-age=31536000, immutable"

afterEach(async () => {
  for (const key of mediaKeys.splice(0)) {
    await runtimeEnv.COMMUNITY_MEDIA.delete(key)
  }
})

describe("R2 conditional media reads in workerd", () => {
  it("handles quoted ETag, weak ETag, stale ETag, malformed If-None-Match, and missing keys", async () => {
    const key = `test-conditional-media/${crypto.randomUUID()}`
    mediaKeys.push(key)
    const payload = new TextEncoder().encode("webp-avatar-bytes")
    const stored = await runtimeEnv.COMMUNITY_MEDIA.put(key, payload, {
      httpMetadata: { contentType: "image/webp" },
    })
    expect(stored).not.toBeNull()
    const httpEtag = stored!.httpEtag
    expect(httpEtag.startsWith('"') && httpEtag.endsWith('"')).toBe(true)

    const fresh = await getConditionalMediaResponse(
      runtimeEnv.COMMUNITY_MEDIA,
      key,
      new Request("https://example.test/avatar"),
      { cacheControl: CACHE_CONTROL },
    )
    expect(fresh?.status).toBe(200)
    expect(fresh?.headers.get("ETag")).toBe(httpEtag)
    expect(fresh?.headers.get("Content-Type")).toBe("image/webp")
    expect(new Uint8Array(await fresh!.arrayBuffer())).toEqual(payload)

    const exact304 = await getConditionalMediaResponse(
      runtimeEnv.COMMUNITY_MEDIA,
      key,
      new Request("https://example.test/avatar", { headers: { "if-none-match": httpEtag } }),
      { cacheControl: CACHE_CONTROL },
    )
    expect(exact304?.status).toBe(304)
    expect(exact304?.headers.get("ETag")).toBe(httpEtag)
    expect(exact304?.headers.get("Cache-Control")).toBe(CACHE_CONTROL)
    expect(exact304?.body).toBeNull()

    const weak304 = await getConditionalMediaResponse(
      runtimeEnv.COMMUNITY_MEDIA,
      key,
      new Request("https://example.test/avatar", { headers: { "if-none-match": `W/${httpEtag}` } }),
      { cacheControl: CACHE_CONTROL },
    )
    expect(weak304?.status).toBe(304)
    expect(weak304?.headers.get("ETag")).toBe(httpEtag)
    expect(weak304?.body).toBeNull()

    const stale200 = await getConditionalMediaResponse(
      runtimeEnv.COMMUNITY_MEDIA,
      key,
      new Request("https://example.test/avatar", { headers: { "if-none-match": '"stale-etag"' } }),
      { cacheControl: CACHE_CONTROL },
    )
    expect(stale200?.status).toBe(200)
    expect(stale200?.headers.get("ETag")).toBe(httpEtag)
    expect(new Uint8Array(await stale200!.arrayBuffer())).toEqual(payload)

    for (const malformed of ["unquoted-etag", '"unclosed-etag', "W/unquoted"]) {
      const fallback = await getConditionalMediaResponse(
        runtimeEnv.COMMUNITY_MEDIA,
        key,
        new Request("https://example.test/avatar", { headers: { "if-none-match": malformed } }),
        { cacheControl: CACHE_CONTROL },
      )
      expect(fallback?.status, `malformed header ${malformed}`).toBe(200)
      expect(fallback?.headers.get("ETag")).toBe(httpEtag)
      expect(new Uint8Array(await fallback!.arrayBuffer())).toEqual(payload)
    }

    const missing = await getConditionalMediaResponse(
      runtimeEnv.COMMUNITY_MEDIA,
      `test-conditional-media/missing-${crypto.randomUUID()}`,
      new Request("https://example.test/avatar", { headers: { "if-none-match": httpEtag } }),
      { cacheControl: CACHE_CONTROL },
    )
    expect(missing).toBeNull()
  })
})

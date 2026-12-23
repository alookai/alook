import { describe, expect, it, vi } from "vitest"
import { CHANNEL_ERROR_BACKOFF_MS, CHANNEL_MANIFEST_TTL_MS, channelPointerKey } from "./channels"
import { handleReleaseHostRequest, type ReleaseHostEnv } from "./index"
import { RELEASE_HOST_MAX_BYTES, resolveReleaseHostRoute } from "./routes"
import type { ReleaseHostFetchFn } from "./upstream"

interface StoredEntry {
  bytes: Uint8Array
  etag: string
  contentType?: string
}

function createFakeR2Bucket() {
  const store = new Map<string, StoredEntry>()
  let versionCounter = 0

  function makeHead(key: string, entry: StoredEntry): R2Object {
    return {
      key,
      version: entry.etag,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      checksums: {} as R2Checksums,
      uploaded: new Date(1_700_000_000_000),
      httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
      customMetadata: {},
      storageClass: "Standard",
      writeHttpMetadata(headers: Headers) {
        if (entry.contentType) {
          headers.set("content-type", entry.contentType)
        }
      },
    } as unknown as R2Object
  }

  function sliceForRange(bytes: Uint8Array, headers: Headers): { slice: Uint8Array; range?: R2Range } {
    const rawRange = headers.get("range")
    if (!rawRange) {
      return { slice: bytes }
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(rawRange.trim())
    if (!match) {
      return { slice: bytes }
    }
    const start = Number(match[1])
    const end = match[2] ? Math.min(bytes.byteLength - 1, Number(match[2])) : bytes.byteLength - 1
    if (start > end || start >= bytes.byteLength) {
      return { slice: bytes }
    }
    const length = end - start + 1
    return {
      slice: bytes.subarray(start, end + 1),
      range: { offset: start, length },
    }
  }

  async function toBytes(value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob): Promise<Uint8Array> {
    if (value === null) {
      return new Uint8Array(0)
    }
    if (typeof value === "string") {
      return new TextEncoder().encode(value)
    }
    if (value instanceof Uint8Array) {
      return new Uint8Array(value)
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value)
    }
    if (value instanceof Blob) {
      return new Uint8Array(await value.arrayBuffer())
    }
    const reader = value.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done) {
        break
      }
      const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      chunks.push(view)
      total += view.byteLength
    }
    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return combined
  }

  const bucket = {
    async head(key: string): Promise<R2Object | null> {
      const entry = store.get(key)
      return entry ? makeHead(key, entry) : null
    },
    async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
      const entry = store.get(key)
      if (!entry) {
        return null
      }
      const head = makeHead(key, entry)
      if (options?.onlyIf instanceof Headers) {
        const inm = options.onlyIf.get("if-none-match")
        if (inm && inm.replace(/^W\//, "").trim() === head.httpEtag) {
          return head
        }
      }
      let bodyBytes = entry.bytes
      let range: R2Range | undefined
      if (options?.range instanceof Headers) {
        const ranged = sliceForRange(entry.bytes, options.range)
        bodyBytes = ranged.slice
        range = ranged.range
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bodyBytes)
          controller.close()
        },
      })
      return {
        ...head,
        range,
        body,
        bodyUsed: false,
        async arrayBuffer() {
          return bodyBytes.slice().buffer
        },
        async bytes() {
          return bodyBytes.slice()
        },
        async text() {
          return new TextDecoder().decode(bodyBytes)
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(bodyBytes))
        },
        async blob() {
          return new Blob([bodyBytes])
        },
      } as unknown as R2ObjectBody
    },
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
      options?: R2PutOptions,
    ): Promise<R2Object> {
      const bytes = await toBytes(value)
      versionCounter += 1
      const entry: StoredEntry = {
        bytes,
        etag: `etag-${versionCounter}`,
        contentType: options?.httpMetadata && "contentType" in options.httpMetadata
          ? options.httpMetadata.contentType
          : undefined,
      }
      store.set(key, entry)
      return makeHead(key, entry)
    },
    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) {
        store.delete(k)
      }
    },
  } as unknown as R2Bucket

  return { bucket, store }
}

function createWaitUntilCollector() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise)
      },
    },
    async flush() {
      await Promise.all(pending)
    },
  }
}

describe("release-host routes & method enforcement", () => {
  it("rejects non-GET/HEAD methods with 405, Allow header, and no-store", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const fetchFn = vi.fn<ReleaseHostFetchFn>()

    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const res = await handleReleaseHostRequest(
        new Request("https://releases.alook.ai/daemon/manifest.json", { method }),
        env,
        ctx,
        { fetchFn },
      )
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("GET, HEAD")
      expect(res.headers.get("cache-control")).toBe("no-store")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("serves GET and HEAD /health with no-store and nosniff", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()

    const getRes = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/health"),
      env,
      ctx,
    )
    expect(getRes.status).toBe(200)
    expect(await getRes.text()).toBe("ok")
    expect(getRes.headers.get("cache-control")).toBe("no-store")
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff")

    const headRes = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/health", { method: "HEAD" }),
      env,
      ctx,
    )
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe("")
  })

  it("rejects hostile paths, query strings, mismatched versions, and non-allowlisted assets with zero upstream calls", async () => {
    const hostileUrls = [
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/..%2fsecret",
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/a%5cb",
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/%2e%2e/manifest.json",
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/../manifest.json",
      "https://releases.alook.ai/daemon//manifest.json",
      "https://releases.alook.ai/daemon/manifest.json?cachebust=1",
      "https://releases.alook.ai/daemon/releases/v0.1.114/alook-daemon-0.1.114.tar.gz",
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/alook-daemon-0.1.115.tar.gz",
      "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/evil.sh",
      "https://releases.alook.ai/node/v20.18.0/SHASUMS256.txt",
      "https://releases.alook.ai/node/v22.15.0/node-v22.15.1-darwin-arm64.tar.gz",
      "https://releases.alook.ai/node/v22.15.0/node-v22.15.0-linux-x64.tar.xz",
      "https://releases.alook.ai/node/v22.15.0/node-v22.15.0-x64.msi",
      "https://releases.alook.ai/unknown",
    ]

    for (const url of hostileUrls) {
      const route = resolveReleaseHostRoute(url)
      expect(route.kind, url).toBe("rejected")
    }

    expect(resolveReleaseHostRoute("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/%2e%2e/manifest.json")).toEqual({
      kind: "rejected",
      status: 400,
      message: "Invalid request path",
    })

    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const fetchFn = vi.fn<ReleaseHostFetchFn>()
    const encodedSlash = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/a%2fb"),
      env,
      ctx,
      { fetchFn },
    )
    expect(encodedSlash.status).toBe(400)
    const dotTraversal = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/%2e%2e/manifest.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect([400, 404]).toContain(dotTraversal.status)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe("release-host SSRF, redirects, caps & immutable caching", () => {
  it("follows allowlisted GitHub redirect to release-assets.githubusercontent.com and caches in R2", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const tarballBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4])

    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input, init) => {
      expect(init?.redirect).toBe("manual")
      const url = String(input)
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://release-assets.githubusercontent.com/github-production-release-asset/12345?sig=ok",
          },
        })
      }
      if (url.startsWith("https://release-assets.githubusercontent.com/")) {
        return new Response(tarballBytes, {
          status: 200,
          headers: { "Content-Length": String(tarballBytes.byteLength) },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const url = "https://releases.alook.ai/daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz"
    const res1 = await handleReleaseHostRequest(new Request(url), env, ctx, { fetchFn })
    expect(res1.status).toBe(200)
    expect(res1.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(res1.headers.get("content-type")).toBe("application/gzip")
    expect(new Uint8Array(await res1.arrayBuffer())).toEqual(tarballBytes)
    await flush()

    expect(store.has("daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz")).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Warm hit must serve strictly from R2 with zero upstream requests.
    const res2 = await handleReleaseHostRequest(new Request(url), env, ctx, { fetchFn })
    expect(res2.status).toBe(200)
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(tarballBytes)
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Range and If-None-Match work directly from cached R2 object.
    const etag = res2.headers.get("etag")!
    const notModified = await handleReleaseHostRequest(
      new Request(url, { headers: { "If-None-Match": etag } }),
      env,
      ctx,
      { fetchFn },
    )
    expect(notModified.status).toBe(304)

    const partial = await handleReleaseHostRequest(
      new Request(url, { headers: { Range: "bytes=0-3" } }),
      env,
      ctx,
      { fetchFn },
    )
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 0-3/8")
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(tarballBytes.subarray(0, 4))
  })

  it("blocks SSRF redirects (non-allowlisted host, http, IP literal, credentials, >2 hops) and never writes to R2", async () => {
    const blockedLocations = [
      "https://evil.example.com/payload.tar.gz",
      "http://release-assets.githubusercontent.com/insecure.tar.gz",
      "https://169.254.169.254/latest/meta-data/",
      "https://user:pass@release-assets.githubusercontent.com/auth.tar.gz",
      "https://release-assets.githubusercontent.com:8443/custom-port.tar.gz",
    ]

    for (const location of blockedLocations) {
      const { bucket, store } = createFakeR2Bucket()
      const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
      const { ctx, flush } = createWaitUntilCollector()
      const fetchFn = vi.fn<ReleaseHostFetchFn>(async () =>
        new Response(null, { status: 302, headers: { Location: location } }),
      )

      const res = await handleReleaseHostRequest(
        new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz"),
        env,
        ctx,
        { fetchFn },
      )
      await flush()
      expect(res.status, location).toBe(502)
      expect(res.headers.get("cache-control")).toBe("no-store")
      expect(store.size).toBe(0)
      expect(fetchFn).toHaveBeenCalledTimes(1)
    }

    // Node redirect to another host must also be blocked.
    const { bucket, store } = createFakeR2Bucket()
    const { ctx, flush } = createWaitUntilCollector()
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response(null, { status: 302, headers: { Location: "https://release-assets.githubusercontent.com/node.tar.gz" } }),
    )
    const nodeRes = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/node-v22.15.0-darwin-arm64.tar.gz"),
      { RELEASES_BUCKET: bucket },
      ctx,
      { fetchFn },
    )
    await flush()
    expect(nodeRes.status).toBe(502)
    expect(store.size).toBe(0)
  })

  it("never caches non-200, 206, oversized, or truncated upstream responses", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()

    // Upstream 404 -> 404 no-store, not cached.
    const res404 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      env,
      ctx,
      { fetchFn: async () => new Response("missing", { status: 404 }) },
    )
    expect(res404.status).toBe(404)
    expect(res404.headers.get("cache-control")).toBe("no-store")
    expect(store.size).toBe(0)

    // Upstream 206 -> 502 no-store, not cached.
    const res206 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      env,
      ctx,
      { fetchFn: async () => new Response("partial", { status: 206 }) },
    )
    expect(res206.status).toBe(502)
    expect(store.size).toBe(0)

    // Oversized Content-Length -> 502 no-store, not cached.
    const resHuge = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz"),
      env,
      ctx,
      {
        fetchFn: async () =>
          new Response(new Uint8Array(16), {
            status: 200,
            headers: { "Content-Length": String(RELEASE_HOST_MAX_BYTES.daemonTarball + 1) },
          }),
      },
    )
    expect(resHuge.status).toBe(502)
    expect(store.size).toBe(0)

    // Truncated stream on large asset -> R2 put aborts and does not persist partial object.
    const resTruncated = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz"),
      env,
      ctx,
      {
        fetchFn: async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "Content-Length": "100" },
          }),
      },
    )
    expect(resTruncated.status).toBe(200)
    await resTruncated.arrayBuffer()
    await flush()
    expect(store.has("daemon/releases/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz")).toBe(false)
  })
})

describe("release-host atomic channel manifest + signature refresh & stale-R2 fallback", () => {
  it("refreshes manifest and .minisig atomically from the same release tag, preserves verbatim bytes, handles 304, and falls back to R2 on GitHub errors", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    let nowMs = 1_700_000_000_000

    const manifestV1Raw = '{\n  "schemaVersion": 1,\n  "version": "0.1.114"\n}\n'
    const sigV1Raw = "untrusted comment: sig\nRWTEST1\ntrusted comment: timestamp:1\tfile:manifest.json\tversion:0.1.114\nGLOBAL1\n"
    const manifestV2Raw = '{\n  "schemaVersion": 1,\n  "version": "0.1.115"\n}\n'
    const sigV2Raw = "untrusted comment: sig\nRWTEST2\ntrusted comment: timestamp:2\tfile:manifest.json\tversion:0.1.115\nGLOBAL2\n"

    let apiMode: "v1" | "304" | "v2_missing_sig" | "v2_ok" | "rate_limit" = "v1"
    const seenIfNoneMatch: Array<string | null> = []

    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input, init) => {
      const url = String(input)
      if (url.startsWith("https://api.github.com/repos/alookai/alook/releases")) {
        const headers = new Headers(init?.headers)
        seenIfNoneMatch.push(headers.get("if-none-match"))
        if (apiMode === "304") {
          return new Response(null, { status: 304, headers: { ETag: 'W/"gh-v1"' } })
        }
        if (apiMode === "rate_limit") {
          return new Response("rate limit exceeded", { status: 403 })
        }
        const releases = apiMode === "v1"
          ? [
              {
                tag_name: "v0.1.114",
                draft: false,
                prerelease: false,
                assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
              },
              {
                tag_name: "daemon-v0.1.115-beta.1",
                draft: false,
                prerelease: true,
                assets: [{ name: "manifest-prerelease.json" }, { name: "manifest-prerelease.json.minisig" }],
              },
              {
                tag_name: "daemon-v0.1.114",
                draft: false,
                prerelease: false,
                assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
              },
            ]
          : [
              {
                tag_name: "daemon-v0.1.115",
                draft: false,
                prerelease: false,
                assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
              },
              {
                tag_name: "daemon-v0.1.114",
                draft: false,
                prerelease: false,
                assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
              },
            ]
        return new Response(JSON.stringify(releases), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: apiMode === "v1" ? 'W/"gh-v1"' : 'W/"gh-v2"',
          },
        })
      }

      if (url.endsWith("/daemon-v0.1.114/manifest.json")) {
        return new Response(manifestV1Raw, { status: 200 })
      }
      if (url.endsWith("/daemon-v0.1.114/manifest.json.minisig")) {
        return new Response(sigV1Raw, { status: 200 })
      }
      if (url.endsWith("/daemon-v0.1.115/manifest.json")) {
        return new Response(manifestV2Raw, { status: 200 })
      }
      if (url.endsWith("/daemon-v0.1.115/manifest.json.minisig")) {
        if (apiMode === "v2_missing_sig") {
          return new Response("upstream error", { status: 500 })
        }
        return new Response(sigV2Raw, { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    // 1. Cold fetch populates both manifest and .minisig verbatim from daemon-v0.1.114.
    const m1 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn, now: () => nowMs },
    )
    expect(m1.status).toBe(200)
    expect(await m1.text()).toBe(manifestV1Raw)
    expect(m1.headers.get("x-release-host-fallback")).toBeNull()

    // 2. Signature fetch within TTL serves paired v1 signature directly from R2 with zero extra GitHub calls.
    const callsAfterM1 = fetchFn.mock.calls.length
    const s1 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json.minisig"),
      env,
      ctx,
      { fetchFn, now: () => nowMs + 1_000 },
    )
    expect(s1.status).toBe(200)
    expect(await s1.text()).toBe(sigV1Raw)
    expect(fetchFn.mock.calls.length).toBe(callsAfterM1)

    // 3. After TTL expires, sends If-None-Match and refreshes TTL on 304.
    nowMs += CHANNEL_MANIFEST_TTL_MS + 1_000
    apiMode = "304"
    const m1Revalidated = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn, now: () => nowMs },
    )
    expect(m1Revalidated.status).toBe(200)
    expect(await m1Revalidated.text()).toBe(manifestV1Raw)
    expect(seenIfNoneMatch[seenIfNoneMatch.length - 1]).toBe('W/"gh-v1"')

    // 4. Split-brain protection: if v2 .minisig fails, pointer stays atomically on v1 (never mixes v2 JSON + v1 sig).
    nowMs += CHANNEL_MANIFEST_TTL_MS + 1_000
    apiMode = "v2_missing_sig"
    const mFallback = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn, now: () => nowMs },
    )
    expect(mFallback.status).toBe(200)
    expect(await mFallback.text()).toBe(manifestV1Raw)
    expect(mFallback.headers.get("x-release-host-fallback")).toBe("stale-r2")
    expect(store.has("daemon/releases/daemon-v0.1.115/manifest.json")).toBe(false)

    // 5. GitHub 403 rate-limit after error backoff falls back cleanly to stale R2.
    nowMs += CHANNEL_ERROR_BACKOFF_MS + 1_000
    apiMode = "rate_limit"
    const sFallback = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json.minisig"),
      env,
      ctx,
      { fetchFn, now: () => nowMs },
    )
    expect(sFallback.status).toBe(200)
    expect(await sFallback.text()).toBe(sigV1Raw)
    expect(sFallback.headers.get("x-release-host-fallback")).toBe("stale-r2")

    // 6. Once v2 pair succeeds, pointer advances atomically and serves both v2 JSON and v2 .minisig.
    nowMs += CHANNEL_ERROR_BACKOFF_MS + 1_000
    apiMode = "v2_ok"
    const m2 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn, now: () => nowMs },
    )
    expect(m2.status).toBe(200)
    expect(await m2.text()).toBe(manifestV2Raw)
    expect(m2.headers.get("x-release-host-fallback")).toBeNull()

    const s2 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json.minisig"),
      env,
      ctx,
      { fetchFn, now: () => nowMs + 500 },
    )
    expect(s2.status).toBe(200)
    expect(await s2.text()).toBe(sigV2Raw)
    expect(store.has(channelPointerKey("stable"))).toBe(true)
  })

  it("isolates prerelease channel manifest-prerelease.json from stable releases", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const preManifest = '{"schemaVersion":1,"channel":"prerelease","version":"0.1.115-rc.1"}\n'
    const preSig = "untrusted comment: pre\nRWPRE\ntrusted comment: timestamp:3\tfile:manifest-prerelease.json\tversion:0.1.115-rc.1\nGLOBALPRE\n"

    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      if (url.startsWith("https://api.github.com/")) {
        return new Response(JSON.stringify([
          {
            tag_name: "daemon-v0.1.114",
            draft: false,
            prerelease: false,
            assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
          },
          {
            tag_name: "daemon-v0.1.115-rc.1",
            draft: false,
            prerelease: true,
            assets: [{ name: "manifest-prerelease.json" }, { name: "manifest-prerelease.json.minisig" }],
          },
        ]), { status: 200 })
      }
      if (url.endsWith("/daemon-v0.1.115-rc.1/manifest-prerelease.json")) {
        return new Response(preManifest, { status: 200 })
      }
      if (url.endsWith("/daemon-v0.1.115-rc.1/manifest-prerelease.json.minisig")) {
        return new Response(preSig, { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const m = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest-prerelease.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(m.status).toBe(200)
    expect(await m.text()).toBe(preManifest)

    const s = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest-prerelease.json.minisig"),
      env,
      ctx,
      { fetchFn },
    )
    expect(s.status).toBe(200)
    expect(await s.text()).toBe(preSig)
  })
})

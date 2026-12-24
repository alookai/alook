import { beforeEach, describe, expect, it, vi } from "vitest"
import { channelPointerKey } from "./channels"
import {
  clearReleaseHostGitHubOidcJwksCache,
  RELEASE_HOST_GITHUB_OIDC_AUDIENCE,
  RELEASE_HOST_GITHUB_OIDC_ISSUER,
  RELEASE_HOST_GITHUB_OIDC_JWKS_URL,
  RELEASE_HOST_GITHUB_OIDC_REF,
  RELEASE_HOST_GITHUB_OIDC_REPOSITORY,
  RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER,
  RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
} from "./github-oidc"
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

  async function toBytes(
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
  ): Promise<Uint8Array> {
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
        contentType:
          options?.httpMetadata && "contentType" in options.httpMetadata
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

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

async function createSignedOidcFixture(nowMs: number, claimOverrides: Record<string, unknown> = {}) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey
  const kid = "sync-test-key"
  const nowSec = Math.floor(nowMs / 1000)
  const header = toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))
  const payload = toBase64Url(
    JSON.stringify({
      iss: RELEASE_HOST_GITHUB_OIDC_ISSUER,
      aud: RELEASE_HOST_GITHUB_OIDC_AUDIENCE,
      repository: RELEASE_HOST_GITHUB_OIDC_REPOSITORY,
      repository_owner: RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER,
      ref: RELEASE_HOST_GITHUB_OIDC_REF,
      event_name: "push",
      job_workflow_ref: RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
      workflow_ref: RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF,
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
      ...claimOverrides,
    }),
  )
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  )
  return {
    token: `${header}.${payload}.${toBase64Url(sig)}`,
    jwksJson: JSON.stringify({
      keys: [{ kty: jwk.kty, n: jwk.n, e: jwk.e, kid, use: "sig", alg: "RS256" }],
    }),
  }
}

function makeManifestRaw(channel: "stable" | "prerelease", version: string): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      channel,
      daemon: {
        version,
        tag: `daemon-v${version}`,
      },
    },
    null,
    2,
  ) + "\n"
}

function makeMinisigRaw(file: string, version: string): string {
  return `untrusted comment: signature from minisign\nRWT8m33rlQbJ\ntrusted comment: timestamp:1\tfile:${file}\tversion:${version}\nR0xPQkFM\n`
}

describe("release-host routes & method enforcement", () => {
  beforeEach(() => {
    clearReleaseHostGitHubOidcJwksCache()
  })

  it("enforces GET/HEAD on read routes and POST-only on /daemon/sync with exact Allow headers", async () => {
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

    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      const res = await handleReleaseHostRequest(
        new Request("https://releases.alook.ai/daemon/sync", { method }),
        env,
        ctx,
        { fetchFn },
      )
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("POST")
      expect(res.headers.get("cache-control")).toBe("no-store")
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
      "https://releases.alook.ai/daemon/sync?channel=stable",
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

    expect(resolveReleaseHostRoute("https://releases.alook.ai/daemon/sync")).toEqual({ kind: "sync" })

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

    const res2 = await handleReleaseHostRequest(new Request(url), env, ctx, { fetchFn })
    expect(res2.status).toBe(200)
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(tarballBytes)
    expect(fetchFn).toHaveBeenCalledTimes(2)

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

  it("blocks SSRF redirects and never writes to R2", async () => {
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
  })

  it("never caches non-200, 206, oversized, or truncated upstream responses", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()

    const res404 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      env,
      ctx,
      { fetchFn: async () => new Response("missing", { status: 404 }) },
    )
    expect(res404.status).toBe(404)
    expect(store.size).toBe(0)

    const res206 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      env,
      ctx,
      { fetchFn: async () => new Response("partial", { status: 206 }) },
    )
    expect(res206.status).toBe(502)
    expect(store.size).toBe(0)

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

describe("release-host OIDC POST /daemon/sync & R2-only channel reads", () => {
  const FIXED_NOW_MS = Date.parse("2026-12-24T05:30:00Z")

  beforeEach(() => {
    clearReleaseHostGitHubOidcJwksCache()
  })

  it("returns 503 on GET /daemon/manifest.json when R2 pointer is absent with zero upstream fetches", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const fetchFn = vi.fn<ReleaseHostFetchFn>()

    const res = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(res.status).toBe(503)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("remains backward-compatible with legacy R2 pointers written with checkedAtMs/githubEtag", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const legacyManifest = makeManifestRaw("stable", "0.1.114")
    const legacySig = makeMinisigRaw("manifest.json", "0.1.114")

    await bucket.put("daemon/releases/daemon-v0.1.114/manifest.json", legacyManifest)
    await bucket.put("daemon/releases/daemon-v0.1.114/manifest.json.minisig", legacySig)
    await bucket.put(
      channelPointerKey("stable"),
      JSON.stringify({
        schemaVersion: 1,
        channel: "stable",
        tag: "daemon-v0.1.114",
        manifestKey: "daemon/releases/daemon-v0.1.114/manifest.json",
        sigKey: "daemon/releases/daemon-v0.1.114/manifest.json.minisig",
        githubEtag: 'W/"legacy"',
        checkedAtMs: 1_700_000_000_000,
      }),
    )

    const fetchFn = vi.fn<ReleaseHostFetchFn>()
    const res = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(legacyManifest)
    expect(res.headers.get("x-release-host-fallback")).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("syncs signed manifest + .minisig atomically via OIDC, preserves verbatim bytes, enforces monotonic guard, and serves pure R2", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const oidc = await createSignedOidcFixture(FIXED_NOW_MS)

    const manifestV116 = makeManifestRaw("stable", "0.1.116")
    const sigV116 = makeMinisigRaw("manifest.json", "0.1.116")
    const manifestV117 = makeManifestRaw("stable", "0.1.117")
    const sigV117 = makeMinisigRaw("manifest.json", "0.1.117")
    const manifestPre = makeManifestRaw("prerelease", "0.1.117-rc.1")
    const sigPre = makeMinisigRaw("manifest-prerelease.json", "0.1.117-rc.1")

    let failV117Sig = false

    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      if (url === RELEASE_HOST_GITHUB_OIDC_JWKS_URL) {
        return new Response(oidc.jwksJson, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.116/manifest.json") {
        return new Response(manifestV116, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.116/manifest.json.minisig") {
        return new Response(sigV116, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.117/manifest.json") {
        return new Response(manifestV117, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.117/manifest.json.minisig") {
        return failV117Sig
          ? new Response("missing", { status: 404 })
          : new Response(sigV117, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.117-rc.1/manifest-prerelease.json") {
        return new Response(manifestPre, { status: 200 })
      }
      if (
        url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.117-rc.1/manifest-prerelease.json.minisig"
      ) {
        return new Response(sigPre, { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const postSync = (payload: unknown) =>
      handleReleaseHostRequest(
        new Request("https://releases.alook.ai/daemon/sync", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${oidc.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        env,
        ctx,
        { fetchFn, now: () => FIXED_NOW_MS },
      )

    // 1. Sync stable daemon-v0.1.116.
    const sync1 = await postSync({ channel: "stable", tag: "daemon-v0.1.116" })
    expect(sync1.status).toBe(200)
    expect(sync1.headers.get("cache-control")).toBe("no-store")
    expect(await sync1.json()).toEqual({
      ok: true,
      channel: "stable",
      tag: "daemon-v0.1.116",
      manifestKey: "daemon/releases/daemon-v0.1.116/manifest.json",
      sigKey: "daemon/releases/daemon-v0.1.116/manifest.json.minisig",
      syncedAtMs: FIXED_NOW_MS,
    })

    // 2. GET manifest & .minisig serve strictly from R2 with zero extra fetches.
    const callsAfterSync1 = fetchFn.mock.calls.length
    const m1 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(m1.status).toBe(200)
    expect(await m1.text()).toBe(manifestV116)
    expect(m1.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=300")
    expect(m1.headers.get("x-release-host-fallback")).toBeNull()

    const s1 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json.minisig"),
      env,
      ctx,
      { fetchFn },
    )
    expect(s1.status).toBe(200)
    expect(await s1.text()).toBe(sigV116)
    expect(fetchFn.mock.calls.length).toBe(callsAfterSync1)

    // 3. Same-tag re-sync is idempotent (200).
    const resync = await postSync({ channel: "stable", tag: "daemon-v0.1.116" })
    expect(resync.status).toBe(200)

    // 4. Downgrade to daemon-v0.1.115 is rejected with 409 Conflict.
    const downgrade = await postSync({ channel: "stable", tag: "daemon-v0.1.115" })
    expect(downgrade.status).toBe(409)

    // 5. Split-brain protection: missing .minisig returns 404 and leaves stable pointer atomically on v0.1.116.
    failV117Sig = true
    const partialFail = await postSync({ channel: "stable", tag: "daemon-v0.1.117" })
    expect(partialFail.status).toBe(404)
    expect(store.has("daemon/releases/daemon-v0.1.117/manifest.json")).toBe(false)

    // 6. Once v0.1.117 pair is available, sync advances pointer atomically.
    failV117Sig = false
    const sync2 = await postSync({ channel: "stable", tag: "daemon-v0.1.117" })
    expect(sync2.status).toBe(200)
    const m2 = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(await m2.text()).toBe(manifestV117)

    // 7. Prerelease channel stays isolated from stable.
    const syncPre = await postSync({ channel: "prerelease", tag: "daemon-v0.1.117-rc.1" })
    expect(syncPre.status).toBe(200)
    const mPre = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest-prerelease.json"),
      env,
      ctx,
      { fetchFn },
    )
    expect(await mPre.text()).toBe(manifestPre)
  })

  it("enforces OIDC auth, Content-Type, stream-bounded <= 4 KiB body, and payload validation on POST /daemon/sync", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const oidc = await createSignedOidcFixture(FIXED_NOW_MS)
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      if (String(input) === RELEASE_HOST_GITHUB_OIDC_JWKS_URL) {
        return new Response(oidc.jwksJson, { status: 200 })
      }
      throw new Error(`unexpected fetch: ${String(input)}`)
    })

    // Missing auth -> 401
    const noAuth = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "stable", tag: "daemon-v0.1.116" }),
      }),
      env,
      ctx,
      { fetchFn, now: () => FIXED_NOW_MS },
    )
    expect(noAuth.status).toBe(401)
    expect(noAuth.headers.get("www-authenticate")).toBe("Bearer")

    // Wrong Content-Type -> 415
    const wrongCt = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "text/plain" },
        body: JSON.stringify({ channel: "stable", tag: "daemon-v0.1.116" }),
      }),
      env,
      ctx,
      { fetchFn, now: () => FIXED_NOW_MS },
    )
    expect(wrongCt.status).toBe(415)

    // Stream-bounded > 4 KiB body WITHOUT Content-Length header -> 413
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(RELEASE_HOST_MAX_BYTES.syncBody + 100).fill(0x61))
        controller.close()
      },
    })
    const oversized = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
        body: hugeStream,
        duplex: "half",
      } as RequestInit),
      env,
      ctx,
      { fetchFn, now: () => FIXED_NOW_MS },
    )
    expect(oversized.status).toBe(413)

    // Invalid channel/tag combinations & unknown fields -> 400
    for (const badBody of [
      { channel: "stable", tag: "daemon-v0.1.116-rc.1" },
      { channel: "prerelease", tag: "daemon-v0.1.116" },
      { channel: "stable", tag: "v0.1.116" },
      { channel: "nightly", tag: "daemon-v0.1.116" },
      { channel: "stable", tag: "daemon-v0.1.116", extra: true },
    ]) {
      const badRes = await handleReleaseHostRequest(
        new Request("https://releases.alook.ai/daemon/sync", {
          method: "POST",
          headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
          body: JSON.stringify(badBody),
        }),
        env,
        ctx,
        { fetchFn, now: () => FIXED_NOW_MS },
      )
      expect(badRes.status, JSON.stringify(badBody)).toBe(400)
    }
  })
})

function createFakeEdgeCache() {
  const entries = new Map<string, { body: Uint8Array; headers: Array<[string, string]>; status: number }>()
  let matchCalls = 0
  let putCalls = 0
  let deleteCalls = 0

  const cache = {
    async match(request: RequestInfo | URL): Promise<Response | undefined> {
      matchCalls += 1
      const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url
      const entry = entries.get(key)
      if (!entry) return undefined
      return new Response(entry.body.slice(), { status: entry.status, headers: entry.headers })
    },
    async put(request: RequestInfo | URL, response: Response): Promise<void> {
      putCalls += 1
      const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url
      const body = new Uint8Array(await response.arrayBuffer())
      entries.set(key, { body, headers: [...response.headers.entries()], status: response.status })
    },
    async delete(request: RequestInfo | URL): Promise<boolean> {
      deleteCalls += 1
      const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url
      return entries.delete(key)
    },
  } as unknown as Cache

  return {
    cache,
    entries,
    counts: () => ({ matchCalls, putCalls, deleteCalls }),
  }
}

describe("release-host caches.default edge caching", () => {
  beforeEach(() => clearReleaseHostGitHubOidcJwksCache())

  const makeManifest = (version: string, bom = "") =>
    `${bom}${JSON.stringify({ schemaVersion: 1, channel: "stable", daemon: { version, tag: `daemon-v${version}` } })}\n`
  const makeSig = (version: string, ts: number) =>
    `untrusted comment: v${ts}\nRWT8m33rlQbJ\ntrusted comment: timestamp:${ts}\tfile:manifest.json\tversion:${version}\nR0xPQkFM\n`

  it("serves atomic channel pair (manifest + .minisig) from caches.default with 0 R2 calls, handles BOM, TTL expiry, Range, missing R2 object, and atomic OIDC sync swap", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const headSpy = vi.spyOn(bucket, "head")
    const getSpy = vi.spyOn(bucket, "get")
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const edge = createFakeEdgeCache()
    let nowMs = 1_700_000_000_000
    const oidc = await createSignedOidcFixture(nowMs)

    // Include UTF-8 BOM on manifestV1 to verify signed bytes never drop leading BOM (P2-2).
    const manifestV1 = makeManifest("0.1.114", "\uFEFF")
    const sigV1 = makeSig("0.1.114", 1)
    const manifestV2 = makeManifest("0.1.115")
    const sigV2 = makeSig("0.1.115", 2)
    const assets: Record<string, string> = {
      [RELEASE_HOST_GITHUB_OIDC_JWKS_URL]: oidc.jwksJson,
      "/daemon-v0.1.114/manifest.json": manifestV1,
      "/daemon-v0.1.114/manifest.json.minisig": sigV1,
      "/daemon-v0.1.115/manifest.json": manifestV2,
      "/daemon-v0.1.115/manifest.json.minisig": sigV2,
    }
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      for (const [suffix, body] of Object.entries(assets)) {
        if (url === suffix || url.endsWith(suffix)) return new Response(body, { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const req = (path: string, init?: RequestInit, at = nowMs) =>
      handleReleaseHostRequest(new Request(`https://releases.alook.ai${path}`, init), env, ctx, { fetchFn, now: () => at, cache: edge.cache })
    const syncTag = (tag: string) =>
      req("/daemon/sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "stable", tag }),
      })

    // 1. OIDC sync v1 populates R2 and awaits atomic channel-pair cache put BEFORE returning 200 (P2-1)
    expect((await syncTag("daemon-v0.1.114")).status).toBe(200)
    expect([...edge.entries.keys()]).toEqual(["https://release-host.internal/channel-pair/stable"])

    // 2. Warm GET (manifest & .minisig), HEAD, and 304 hit edge cache with 0 R2 calls, preserved BOM, and accurate remaining max-age
    headSpy.mockClear(); getSpy.mockClear()
    const warmM = await req("/daemon/manifest.json", undefined, nowMs + 10_000)
    expect(warmM.status).toBe(200)
    expect(warmM.headers.get("cache-control")).toBe("public, max-age=50, stale-while-revalidate=300")
    expect(warmM.headers.get("referrer-policy")).toBe("no-referrer")
    const warmMBytes = new Uint8Array(await warmM.arrayBuffer())
    expect(warmMBytes).toEqual(new TextEncoder().encode(manifestV1))
    const etag = warmM.headers.get("etag")!

    const warmS = await req("/daemon/manifest.json.minisig", undefined, nowMs + 10_000)
    expect(warmS.status).toBe(200)
    expect(await warmS.text()).toBe(sigV1)

    const warmHead = await req("/daemon/manifest.json", { method: "HEAD" }, nowMs + 10_000)
    expect(warmHead.status).toBe(200)
    expect(warmHead.headers.get("content-length")).toBe(String(warmMBytes.byteLength))
    expect(warmHead.headers.get("etag")).toBe(etag)
    expect(await warmHead.text()).toBe("")

    expect((await req("/daemon/manifest.json", { headers: { "If-None-Match": etag } }, nowMs + 10_000)).status).toBe(304)
    expect(headSpy).not.toHaveBeenCalled()
    expect(getSpy).not.toHaveBeenCalled()

    // Range bypasses caches.default and serves 206 directly from R2; If-None-Match takes RFC 9110 precedence over Range
    const warmRange = await req("/daemon/manifest.json", { headers: { Range: "bytes=0-7" } }, nowMs + 10_000)
    expect(warmRange.status).toBe(206)
    expect(warmRange.headers.get("content-range")).toBe(`bytes 0-7/${warmMBytes.byteLength}`)
    expect(new Uint8Array(await warmRange.arrayBuffer())).toEqual(warmMBytes.slice(0, 8))
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect((await req("/daemon/manifest.json", { headers: { Range: "bytes=0-7", "If-None-Match": etag } }, nowMs + 10_000)).status).toBe(304)

    // 3. TTL expiry reloads manifest + .minisig pair from R2 via arrayBuffer (preserving BOM) and re-warms edge cache
    nowMs += 61_000; getSpy.mockClear()
    const reloaded = await req("/daemon/manifest.json")
    expect(reloaded.status).toBe(200)
    expect(reloaded.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=300")
    expect(new Uint8Array(await reloaded.arrayBuffer())).toEqual(warmMBytes)
    expect(getSpy).toHaveBeenCalledTimes(3)
    await flush()

    getSpy.mockClear()
    const reloadedSig = await req("/daemon/manifest.json.minisig", undefined, nowMs + 5_000)
    expect(reloadedSig.status).toBe(200)
    expect(await reloadedSig.text()).toBe(sigV1)
    expect(getSpy).not.toHaveBeenCalled()

    // 4. Missing R2 .minisig under valid pointer returns 503 cleanly
    edge.entries.clear()
    store.delete("daemon/releases/daemon-v0.1.114/manifest.json.minisig")
    expect((await req("/daemon/manifest.json")).status).toBe(503)

    // 5. OIDC sync v2 atomically replaces the single channel-pair cache entry before returning 200 (zero split-brain, 0 R2)
    expect((await syncTag("daemon-v0.1.115")).status).toBe(200)
    getSpy.mockClear()
    const [v2M, v2S] = await Promise.all([
      req("/daemon/manifest.json", undefined, nowMs + 100),
      req("/daemon/manifest.json.minisig", undefined, nowMs + 100),
    ])
    expect(v2M.status).toBe(200); expect(await v2M.text()).toBe(manifestV2)
    expect(v2S.status).toBe(200); expect(await v2S.text()).toBe(sigV2)
    expect(getSpy).not.toHaveBeenCalled()
  })

  it("caches small immutable assets under canonical r2Key, serves cold small Range 206, and skips >2 MiB assets from caches.default", async () => {
    const { bucket } = createFakeR2Bucket()
    const getSpy = vi.spyOn(bucket, "get")
    const headSpy = vi.spyOn(bucket, "head")
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const edge = createFakeEdgeCache()
    const shasumsA = "abc123  node-v22.15.0-darwin-arm64.tar.gz\n"
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response(shasumsA, { status: 200, headers: { "Content-Length": String(shasumsA.length) } }),
    )
    const req = (path: string, init?: RequestInit) =>
      handleReleaseHostRequest(new Request(`https://releases.alook.ai${path}`, init), env, ctx, { fetchFn, cache: edge.cache })

    // Cold small immutable with Range header returns 206 without writing 206 to edge cache
    const coldRange = await req("/node/v22.15.1/SHASUMS256.txt", { headers: { Range: "bytes=0-5" } })
    expect(coldRange.status).toBe(206)
    expect(coldRange.headers.get("content-range")).toBe(`bytes 0-5/${shasumsA.length}`)
    expect(await coldRange.text()).toBe("abc123")
    await flush()
    expect(edge.entries.has("https://release-host.internal/immutable/node/v22.15.1/SHASUMS256.txt")).toBe(false)

    // Cold small immutable GET caches under canonical r2Key; warm GET/HEAD/304 hit with 0 R2 calls
    const cold = await req("/node/v22.15.0/SHASUMS256.txt")
    expect(cold.status).toBe(200)
    const etag = cold.headers.get("etag")!
    expect(etag).toBeTruthy(); expect(await cold.text()).toBe(shasumsA)
    await flush()
    expect(edge.entries.has("https://release-host.internal/immutable/node/v22.15.0/SHASUMS256.txt")).toBe(true)

    getSpy.mockClear(); headSpy.mockClear()
    const warm = await req("/node/v22.15.0/SHASUMS256.txt")
    expect(warm.status).toBe(200)
    expect(warm.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(await warm.text()).toBe(shasumsA)
    const warmHead = await req("/node/v22.15.0/SHASUMS256.txt", { method: "HEAD" })
    expect(warmHead.status).toBe(200); expect(warmHead.headers.get("content-length")).toBe(String(shasumsA.length))
    expect((await req("/node/v22.15.0/SHASUMS256.txt", { headers: { "If-None-Match": etag } })).status).toBe(304)
    expect(getSpy).not.toHaveBeenCalled(); expect(headSpy).not.toHaveBeenCalled()

    // Large immutable (>2 MiB): NEVER cloned/put into caches.default; Range streams from R2
    const largeBytes = new Uint8Array(RELEASE_HOST_MAX_BYTES.bufferedCacheThreshold + 64)
    largeBytes.set([0xde, 0xad, 0xbe, 0xef])
    const largeKey = "daemon/releases/daemon-v0.1.116/alook-daemon-0.1.116.tar.gz"
    await bucket.put(largeKey, largeBytes, { httpMetadata: { contentType: "application/gzip" } })
    const warmLarge = await req(`/${largeKey}`)
    expect(warmLarge.status).toBe(200); await warmLarge.arrayBuffer(); await flush()
    expect(edge.entries.has(`https://release-host.internal/immutable/${largeKey}`)).toBe(false)

    getSpy.mockClear()
    const rangedLarge = await req(`/${largeKey}`, { headers: { Range: "bytes=0-3" } })
    expect(rangedLarge.status).toBe(206)
    expect(rangedLarge.headers.get("content-range")).toBe(`bytes 0-3/${largeBytes.byteLength}`)
    expect(new Uint8Array(await rangedLarge.arrayBuffer())).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it("never caches 4xx/5xx responses in caches.default and degrades gracefully on cache errors or corrupt entries", async () => {
    const { bucket } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const edge = createFakeEdgeCache()
    const putSpy = vi.spyOn(edge.cache, "put")
    const failFetch = vi.fn<ReleaseHostFetchFn>(async () => new Response("upstream down", { status: 503 }))
    const req = (path: string, init?: RequestInit, cache: Cache = edge.cache, fetchFn = failFetch) =>
      handleReleaseHostRequest(new Request(`https://releases.alook.ai${path}`, init), env, ctx, { fetchFn, cache })

    expect((await req("/unknown-path")).status).toBe(404)
    expect((await req("/daemon/manifest.json", { method: "POST" })).status).toBe(405)
    expect((await req("/daemon/manifest.json")).status).toBe(503)
    expect((await req("/node/v22.15.0/SHASUMS256.txt")).status).toBe(502)
    await flush()
    expect(putSpy).not.toHaveBeenCalled(); expect(edge.entries.size).toBe(0)

    // Corrupted JSON and non-200 cache entries are ignored cleanly
    for (const bad of [{ body: "not-json", status: 200 }, { body: "{}", status: 500 }]) {
      edge.entries.set("https://release-host.internal/channel-pair/stable", {
        body: new TextEncoder().encode(bad.body),
        headers: [["content-type", "application/json"]],
        status: bad.status,
      })
      expect((await req("/daemon/manifest.json")).status).toBe(503)
    }

    // Throwing cache.match / cache.put must never fail requests
    const shasums = "def456  node-v22.15.0-linux-x64.tar.gz\n"
    const okFetch = vi.fn<ReleaseHostFetchFn>(async () =>
      new Response(shasums, { status: 200, headers: { "Content-Length": String(shasums.length) } }),
    )
    const brokenCache = {
      match: vi.fn(async () => { throw new Error("cache match boom") }),
      put: vi.fn(async () => { throw new Error("cache put boom") }),
      delete: vi.fn(async () => false),
    } as unknown as Cache
    const res = await req("/node/v22.15.0/SHASUMS256.txt", undefined, brokenCache, okFetch)
    expect(res.status).toBe(200); expect(await res.text()).toBe(shasums)
    await flush()
  })
})

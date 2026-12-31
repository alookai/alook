import { beforeEach, describe, expect, it, vi } from "vitest"
import { channelPointerKey, computeSha256Hex } from "./channels"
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
import {
  handleReleaseHostRequest,
  resolveValidatedCacheOrigin,
  type ReleaseHostEnv,
} from "./index"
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

function makeManifestRaw(
  channel: "stable" | "prerelease",
  version: string,
  extra?: { sha256?: string; sizeBytes?: number },
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      channel,
      daemon: {
        version,
        tag: `daemon-v${version}`,
        ...(extra?.sha256 ? { sha256: extra.sha256 } : {}),
        ...(extra?.sizeBytes !== undefined ? { sizeBytes: extra.sizeBytes } : {}),
      },
    },
    null,
    2,
  ) + "\n"
}

function makeMinisigRaw(file: string, version: string): string {
  return `untrusted comment: signature from minisign\nRWT8m33rlQbJ\ntrusted comment: timestamp:1\tfile:${file}\tversion:${version}\nR0xPQkFM\n`
}

async function makeDaemonReleaseFixture(
  channel: "stable" | "prerelease",
  version: string,
  tarball: Uint8Array,
) {
  const tag = `daemon-v${version}`
  const manifestFile = channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json"
  const tarballName = `alook-daemon-${version}.tar.gz`
  return {
    tag,
    tarballName,
    tarball,
    manifest: makeManifestRaw(channel, version, {
      sha256: await computeSha256Hex(tarball),
      sizeBytes: tarball.byteLength,
    }),
    manifestSig: makeMinisigRaw(manifestFile, version),
    tarballSig: makeMinisigRaw(tarballName, version),
  }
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
  it("follows allowlisted GitHub redirect to release-assets.githubusercontent.com and caches verified daemon tarball in R2", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const tarballBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4])
    const manifestRaw = makeManifestRaw("stable", "0.1.114", {
      sha256: await computeSha256Hex(tarballBytes),
      sizeBytes: tarballBytes.byteLength,
    })
    await bucket.put("daemon/releases/daemon-v0.1.114/manifest.json", manifestRaw, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    })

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

    const rel116 = await makeDaemonReleaseFixture("stable", "0.1.116", new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 1, 6]))
    const rel117 = await makeDaemonReleaseFixture("stable", "0.1.117", new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 1, 7]))
    const relPre = await makeDaemonReleaseFixture("prerelease", "0.1.117-rc.1", new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 1, 7, 1]))
    const manifestV116 = rel116.manifest
    const sigV116 = rel116.manifestSig
    const manifestV117 = rel117.manifest
    const manifestPre = relPre.manifest

    let failV117Sig = false

    const assetsBySuffix: Record<string, string | Uint8Array> = {
      [RELEASE_HOST_GITHUB_OIDC_JWKS_URL]: oidc.jwksJson,
      "/daemon-v0.1.116/manifest.json": rel116.manifest,
      "/daemon-v0.1.116/manifest.json.minisig": rel116.manifestSig,
      [`/daemon-v0.1.116/${rel116.tarballName}`]: rel116.tarball,
      [`/daemon-v0.1.116/${rel116.tarballName}.minisig`]: rel116.tarballSig,
      "/daemon-v0.1.117/manifest.json": rel117.manifest,
      [`/daemon-v0.1.117/${rel117.tarballName}`]: rel117.tarball,
      [`/daemon-v0.1.117/${rel117.tarballName}.minisig`]: rel117.tarballSig,
      "/daemon-v0.1.117-rc.1/manifest-prerelease.json": relPre.manifest,
      "/daemon-v0.1.117-rc.1/manifest-prerelease.json.minisig": relPre.manifestSig,
      [`/daemon-v0.1.117-rc.1/${relPre.tarballName}`]: relPre.tarball,
      [`/daemon-v0.1.117-rc.1/${relPre.tarballName}.minisig`]: relPre.tarballSig,
    }
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      if (url.endsWith("/daemon-v0.1.117/manifest.json.minisig")) {
        return failV117Sig ? new Response("missing", { status: 404 }) : new Response(rel117.manifestSig, { status: 200 })
      }
      for (const [suffix, body] of Object.entries(assetsBySuffix)) {
        if (url === suffix || url.endsWith(suffix)) {
          const len = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength
          return new Response(body, { status: 200, headers: { "Content-Length": String(len) } })
        }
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

  const makeManifest = async (version: string, tar: Uint8Array, bom = "") => {
    const sha256 = await computeSha256Hex(tar)
    return `${bom}${makeManifestRaw("stable", version, { sha256, sizeBytes: tar.byteLength })}`
  }
  const makeSig = (version: string, ts: number, file = "manifest.json") =>
    `untrusted comment: v${ts}\nRWT8m33rlQbJ\ntrusted comment: timestamp:${ts}\tfile:${file}\tversion:${version}\nR0xPQkFM\n`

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
    const tarV1 = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 1, 4])
    const tarV2 = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 1, 5])
    const manifestV1 = await makeManifest("0.1.114", tarV1, "\uFEFF")
    const sigV1 = makeSig("0.1.114", 1)
    const tarSigV1 = makeSig("0.1.114", 1, "alook-daemon-0.1.114.tar.gz")
    const manifestV2 = await makeManifest("0.1.115", tarV2)
    const sigV2 = makeSig("0.1.115", 2)
    const tarSigV2 = makeSig("0.1.115", 2, "alook-daemon-0.1.115.tar.gz")
    const assets: Record<string, string | Uint8Array> = {
      [RELEASE_HOST_GITHUB_OIDC_JWKS_URL]: oidc.jwksJson,
      "/daemon-v0.1.114/manifest.json": manifestV1,
      "/daemon-v0.1.114/manifest.json.minisig": sigV1,
      "/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz": tarV1,
      "/daemon-v0.1.114/alook-daemon-0.1.114.tar.gz.minisig": tarSigV1,
      "/daemon-v0.1.115/manifest.json": manifestV2,
      "/daemon-v0.1.115/manifest.json.minisig": sigV2,
      "/daemon-v0.1.115/alook-daemon-0.1.115.tar.gz": tarV2,
      "/daemon-v0.1.115/alook-daemon-0.1.115.tar.gz.minisig": tarSigV2,
    }
    const fetchFn = vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      for (const [suffix, body] of Object.entries(assets)) {
        if (url === suffix || url.endsWith(suffix)) {
          const len = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength
          return new Response(body, { status: 200, headers: { "Content-Length": String(len) } })
        }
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
    expect([...edge.entries.keys()]).toEqual([
      "https://releases.alook.ai/__release_host_edge/channel-pair/stable",
    ])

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
    expect(edge.entries.has(
      "https://releases.alook.ai/__release_host_edge/immutable/node/v22.15.1/SHASUMS256.txt",
    )).toBe(false)

    // Cold small immutable GET caches under canonical r2Key; warm GET/HEAD/304 hit with 0 R2 calls
    const cold = await req("/node/v22.15.0/SHASUMS256.txt")
    expect(cold.status).toBe(200)
    const etag = cold.headers.get("etag")!
    expect(etag).toBeTruthy(); expect(await cold.text()).toBe(shasumsA)
    await flush()
    expect(edge.entries.has(
      "https://releases.alook.ai/__release_host_edge/immutable/node/v22.15.0/SHASUMS256.txt",
    )).toBe(true)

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
    expect(edge.entries.has(
      `https://releases.alook.ai/__release_host_edge/immutable/${largeKey}`,
    )).toBe(false)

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
      edge.entries.set("https://releases.alook.ai/__release_host_edge/channel-pair/stable", {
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

  it("isolates caches.default keys by validated request origin and fails closed on invalid or non-HTTPS origins", async () => {
    expect(resolveValidatedCacheOrigin("https://RELEASES.ALOOK.AI.:443/daemon/manifest.json")).toBe(
      "https://releases.alook.ai",
    )
    expect(resolveValidatedCacheOrigin("https://releases.alook.ai:8443/daemon/manifest.json")).toBe(
      "https://releases.alook.ai:8443",
    )
    expect(resolveValidatedCacheOrigin("http://localhost:8799/daemon/manifest.json")).toBe(
      "http://localhost:8799",
    )
    expect(resolveValidatedCacheOrigin("http://app.localhost:8799/daemon/manifest.json")).toBe(
      "http://app.localhost:8799",
    )
    expect(resolveValidatedCacheOrigin("http://127.0.0.1:8799/daemon/manifest.json")).toBe(
      "http://127.0.0.1:8799",
    )
    expect(resolveValidatedCacheOrigin("http://[::1]:8799/daemon/manifest.json")).toBe(
      "http://[::1]:8799",
    )
    for (const badUrl of [
      "not-a-url",
      "https://user:pass@releases.alook.ai/daemon/manifest.json",
      "https://.../daemon/manifest.json",
      "http://releases.alook.ai/daemon/manifest.json",
      "ftp://releases.alook.ai/daemon/manifest.json",
    ]) {
      expect(resolveValidatedCacheOrigin(badUrl)).toBeNull()
    }

    const sharedEdge = createFakeEdgeCache()
    const matchSpy = vi.spyOn(sharedEdge.cache, "match")
    const putSpy = vi.spyOn(sharedEdge.cache, "put")
    const { ctx, flush } = createWaitUntilCollector()
    const nowMs = 1_700_000_000_000
    const oidc = await createSignedOidcFixture(nowMs)

    const tarProd = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3])
    const tarStaging = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 9, 8, 7])
    const prodManifest = await makeManifest("0.1.120", tarProd)
    const prodSig = makeSig("0.1.120", 10)
    const prodTarSig = makeSig("0.1.120", 10, "alook-daemon-0.1.120.tar.gz")
    const stagingManifest = await makeManifest("0.1.121", tarStaging)
    const stagingSig = makeSig("0.1.121", 11)
    const stagingTarSig = makeSig("0.1.121", 11, "alook-daemon-0.1.121.tar.gz")
    const makeFetch = (entries: Record<string, string | Uint8Array>): ReleaseHostFetchFn =>
      vi.fn<ReleaseHostFetchFn>(async (input) => {
        const url = String(input)
        for (const [suffix, body] of Object.entries(entries)) {
          if (url === suffix || url.endsWith(suffix)) {
            const len = typeof body === "string"
              ? new TextEncoder().encode(body).byteLength
              : body.byteLength
            return new Response(body, { status: 200, headers: { "Content-Length": String(len) } })
          }
        }
        throw new Error(`unexpected fetch: ${url}`)
      })

    const prodEnv: ReleaseHostEnv = { RELEASES_BUCKET: createFakeR2Bucket().bucket }
    const stagingEnv: ReleaseHostEnv = { RELEASES_BUCKET: createFakeR2Bucket().bucket }
    const prodFetch = makeFetch({
      [RELEASE_HOST_GITHUB_OIDC_JWKS_URL]: oidc.jwksJson,
      "/daemon-v0.1.120/manifest.json": prodManifest,
      "/daemon-v0.1.120/manifest.json.minisig": prodSig,
      "/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz": tarProd,
      "/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz.minisig": prodTarSig,
      "/dist/v22.15.0/SHASUMS256.txt": "prod-sha\n",
    })
    const stagingFetch = makeFetch({
      [RELEASE_HOST_GITHUB_OIDC_JWKS_URL]: oidc.jwksJson,
      "/daemon-v0.1.121/manifest.json": stagingManifest,
      "/daemon-v0.1.121/manifest.json.minisig": stagingSig,
      "/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz": tarStaging,
      "/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz.minisig": stagingTarSig,
      "/dist/v22.15.0/SHASUMS256.txt": "staging-sha\n",
    })

    // Sync staging first, then prod on a shared zone caches.default instance
    expect((await handleReleaseHostRequest(
      new Request("https://staging-releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "stable", tag: "daemon-v0.1.121" }),
      }),
      stagingEnv,
      ctx,
      { fetchFn: stagingFetch, now: () => nowMs, cache: sharedEdge.cache },
    )).status).toBe(200)

    expect((await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "stable", tag: "daemon-v0.1.120" }),
      }),
      prodEnv,
      ctx,
      { fetchFn: prodFetch, now: () => nowMs, cache: sharedEdge.cache },
    )).status).toBe(200)

    // Prod & staging serve strictly their own channel pair and immutable assets without cross-env collision
    const prodManifestRes = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/daemon/manifest.json"),
      prodEnv,
      ctx,
      { fetchFn: prodFetch, now: () => nowMs + 1000, cache: sharedEdge.cache },
    )
    const stagingManifestRes = await handleReleaseHostRequest(
      new Request("https://staging-releases.alook.ai/daemon/manifest.json"),
      stagingEnv,
      ctx,
      { fetchFn: stagingFetch, now: () => nowMs + 1000, cache: sharedEdge.cache },
    )
    expect(await prodManifestRes.text()).toBe(prodManifest)
    expect(await stagingManifestRes.text()).toBe(stagingManifest)

    const prodImm = await handleReleaseHostRequest(
      new Request("https://releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      prodEnv,
      ctx,
      { fetchFn: prodFetch, now: () => nowMs, cache: sharedEdge.cache },
    )
    const stagingImm = await handleReleaseHostRequest(
      new Request("https://staging-releases.alook.ai/node/v22.15.0/SHASUMS256.txt"),
      stagingEnv,
      ctx,
      { fetchFn: stagingFetch, now: () => nowMs, cache: sharedEdge.cache },
    )
    await flush()
    expect(await prodImm.text()).toBe("prod-sha\n")
    expect(await stagingImm.text()).toBe("staging-sha\n")
    expect([...sharedEdge.entries.keys()].sort()).toEqual([
      "https://releases.alook.ai/__release_host_edge/channel-pair/stable",
      "https://releases.alook.ai/__release_host_edge/immutable/node/v22.15.0/SHASUMS256.txt",
      "https://staging-releases.alook.ai/__release_host_edge/channel-pair/stable",
      "https://staging-releases.alook.ai/__release_host_edge/immutable/node/v22.15.0/SHASUMS256.txt",
    ])

    // Non-HTTPS non-loopback origin fails closed (bypasses caches.default while serving directly)
    matchSpy.mockClear()
    putSpy.mockClear()
    const insecureRes = await handleReleaseHostRequest(
      new Request("http://releases.alook.ai/daemon/manifest.json"),
      prodEnv,
      ctx,
      { fetchFn: prodFetch, now: () => nowMs, cache: sharedEdge.cache },
    )
    expect(insecureRes.status).toBe(200)
    expect(await insecureRes.text()).toBe(prodManifest)
    expect(matchSpy).not.toHaveBeenCalled()
    expect(putSpy).not.toHaveBeenCalled()
  })
})

describe("release-host daemon tarball pinning & anti-poisoning", () => {
  const FIXED_NOW_MS = Date.parse("2026-12-26T00:00:00Z")

  beforeEach(() => clearReleaseHostGitHubOidcJwksCache())

  function makeSyncFetch(
    jwksJson: string,
    tarballName: string,
    handlers: {
      manifest: () => Response
      manifestSig: () => Response
      tarball: () => Response
      tarballSig: () => Response
    },
  ): ReleaseHostFetchFn {
    return vi.fn<ReleaseHostFetchFn>(async (input) => {
      const url = String(input)
      if (url === RELEASE_HOST_GITHUB_OIDC_JWKS_URL) return new Response(jwksJson, { status: 200 })
      if (url.endsWith("/manifest.json")) return handlers.manifest()
      if (url.endsWith("/manifest.json.minisig")) return handlers.manifestSig()
      if (url.endsWith(`/${tarballName}`)) return handlers.tarball()
      if (url.endsWith(`/${tarballName}.minisig`)) return handlers.tarballSig()
      throw new Error(`unexpected fetch: ${url}`)
    })
  }

  it("refuses to pin unsynced or mismatched daemon tarballs/sigs and populates verified bytes during POST /daemon/sync", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx, flush } = createWaitUntilCollector()
    const edge = createFakeEdgeCache()
    const oidc = await createSignedOidcFixture(FIXED_NOW_MS)

    const validTarball = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 11, 22, 33, 44, 55, 66])
    const poisonedTarball = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 99, 99, 99, 99, 99, 99])
    const rel = await makeDaemonReleaseFixture("stable", "0.1.125", validTarball)
    let servePoisoned = true
    const fetchFn = makeSyncFetch(oidc.jwksJson, rel.tarballName, {
      manifest: () => new Response(rel.manifest, { status: 200 }),
      manifestSig: () => new Response(rel.manifestSig, { status: 200 }),
      tarball: () => {
        const body = servePoisoned ? poisonedTarball : validTarball
        return new Response(body, { status: 200, headers: { "Content-Length": String(body.byteLength) } })
      },
      tarballSig: () => new Response(rel.tarballSig, {
        status: 200,
        headers: { "Content-Length": String(rel.tarballSig.length) },
      }),
    })
    const req = (path: string, init?: RequestInit) => handleReleaseHostRequest(
      new Request(`https://releases.alook.ai${path}`, init),
      env,
      ctx,
      { fetchFn, now: () => FIXED_NOW_MS, cache: edge.cache },
    )
    const postSync = () => req("/daemon/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "stable", tag: rel.tag }),
    })
    const tarKey = `daemon/releases/${rel.tag}/${rel.tarballName}`

    // 1. Unauthenticated GET before POST /daemon/sync MUST NOT pin into R2 or return immutable.
    const unsyncedTar = await req(`/${tarKey}`)
    expect(unsyncedTar.status).toBe(200)
    expect(unsyncedTar.headers.get("cache-control")).toBe("no-store")
    await unsyncedTar.arrayBuffer()
    await flush()
    expect(store.has(tarKey)).toBe(false)
    expect(edge.entries.size).toBe(0)

    const unsyncedSig = await req(`/${tarKey}.minisig`)
    expect(unsyncedSig.status).toBe(200)
    expect(unsyncedSig.headers.get("cache-control")).toBe("no-store")
    await flush()
    expect(store.has(`${tarKey}.minisig`)).toBe(false)
    expect(edge.entries.size).toBe(0)

    // 2. POST /daemon/sync rejects mismatched upstream tarball with 502 and writes 0 keys to R2.
    expect((await postSync()).status).toBe(502)
    expect(store.size).toBe(0)

    // 3. Valid POST /daemon/sync verifies & populates manifest, sig, tarball, and tarball.minisig in R2.
    servePoisoned = false
    expect((await postSync()).status).toBe(200)
    expect(store.get(tarKey)?.bytes).toEqual(validTarball)
    expect(new TextDecoder().decode(store.get(`${tarKey}.minisig`)?.bytes)).toBe(rel.tarballSig)

    // 4. Missing R2 tarball under synced manifest rejects poisoned upstream 502 no-store without pinning.
    store.delete(tarKey)
    servePoisoned = true
    const mismatchGet = await req(`/${tarKey}`)
    expect(mismatchGet.status).toBe(502)
    expect(mismatchGet.headers.get("cache-control")).toBe("no-store")
    expect(store.has(tarKey)).toBe(false)

    // 5. Cold Range request on synced tarball verifies full bytes, pins to R2, and returns 206.
    servePoisoned = false
    const coldRanged = await req(`/${tarKey}`, { headers: { Range: "bytes=0-3" } })
    expect(coldRanged.status).toBe(206)
    expect(coldRanged.headers.get("content-range")).toBe(`bytes 0-3/${validTarball.byteLength}`)
    expect(store.get(tarKey)?.bytes).toEqual(validTarball)

    // 6. Re-sync overwrites corrupted R2 tarball and purges stale immutable edge cache.
    await bucket.put(tarKey, poisonedTarball)
    const staleEdgeKey = `https://releases.alook.ai/__release_host_edge/immutable/${tarKey}.minisig`
    await edge.cache.put(staleEdgeKey, new Response("stale-sig", { status: 200 }))
    expect((await postSync()).status).toBe(200)
    expect(store.get(tarKey)?.bytes).toEqual(validTarball)
    expect(edge.entries.has(staleEdgeKey)).toBe(false)
  })

  it("handles daemon sync and uncached GET/HEAD error paths without writing unverified bytes to R2", async () => {
    const { bucket, store } = createFakeR2Bucket()
    const env: ReleaseHostEnv = { RELEASES_BUCKET: bucket }
    const { ctx } = createWaitUntilCollector()
    const oidc = await createSignedOidcFixture(FIXED_NOW_MS)

    const validTarball = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 7, 8, 9, 10])
    const rel = await makeDaemonReleaseFixture("stable", "0.1.126", validTarball)
    const tarKey = `daemon/releases/${rel.tag}/${rel.tarballName}`
    const call = (path: string, fetchFn: ReleaseHostFetchFn, init?: RequestInit) => handleReleaseHostRequest(
      new Request(`https://releases.alook.ai${path}`, init),
      env,
      ctx,
      { fetchFn, now: () => FIXED_NOW_MS },
    )
    const syncInit: RequestInit = {
      method: "POST",
      headers: { Authorization: `Bearer ${oidc.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "stable", tag: rel.tag }),
    }
    const okResp = (body: BodyInit | null, cl?: number) => new Response(body, {
      status: 200,
      headers: cl !== undefined ? { "Content-Length": String(cl) } : undefined,
    })
    const okTarResp = () => okResp(validTarball, validTarball.byteLength)
    const shortTar = validTarball.subarray(0, 4)
    const wrongChanManifest = JSON.stringify({ schemaVersion: 1, channel: "prerelease", daemon: {} })

    // Sync failure modes: missing tarball (404), wrong Content-Length / length / sig / invalid manifest (502).
    const syncCases: Array<{
      name: string
      expected: number
      manifest?: () => Response
      tarball?: () => Response
      tarballSig?: () => Response
    }> = [
      { name: "missing tarball 404", expected: 404, tarball: () => new Response("missing", { status: 404 }) },
      { name: "mismatched tarball Content-Length", expected: 502, tarball: () => okResp(shortTar, 4) },
      { name: "mismatched tarball body length without Content-Length", expected: 502, tarball: () => okResp(shortTar) },
      { name: "wrong-file tarball minisig", expected: 502, tarballSig: () => okResp(makeMinisigRaw("other.tar.gz", "0.1.126")) },
      { name: "non-utf8 tarball minisig", expected: 502, tarballSig: () => okResp(new Uint8Array([0xff, 0xfe, 0x00])) },
      { name: "non-object manifest", expected: 502, manifest: () => okResp("[]") },
      { name: "corrupt json manifest", expected: 502, manifest: () => okResp("{bad") },
      { name: "wrong-channel manifest", expected: 502, manifest: () => okResp(wrongChanManifest) },
      { name: "manifest missing sha256/sizeBytes", expected: 502, manifest: () => okResp(makeManifestRaw("stable", "0.1.126")) },
    ]
    for (const tc of syncCases) {
      const fetchFn = makeSyncFetch(oidc.jwksJson, rel.tarballName, {
        manifest: tc.manifest ?? (() => okResp(rel.manifest)),
        manifestSig: () => okResp(rel.manifestSig),
        tarball: tc.tarball ?? okTarResp,
        tarballSig: tc.tarballSig ?? (() => okResp(rel.tarballSig)),
      })
      const res = await call("/daemon/sync", fetchFn, syncInit)
      expect(res.status, tc.name).toBe(tc.expected)
      expect(store.size, tc.name).toBe(0)
    }

    // Uncached daemon release HEAD / missing Content-Length / invalid or truncated sig / uncached manifest.
    const unsyncedHead = await call(`/${tarKey}`, async () => okResp(null, 8), { method: "HEAD" })
    expect(unsyncedHead.status).toBe(200)
    expect(unsyncedHead.headers.get("cache-control")).toBe("no-store")
    expect((await call(`/${tarKey}`, async () => okResp(validTarball))).status).toBe(502)

    const badSigGet = await call(`/${tarKey}.minisig`, async () => okResp("not-a-minisig"))
    expect(badSigGet.status).toBe(502)
    expect(badSigGet.headers.get("cache-control")).toBe("no-store")
    expect((await call(`/${tarKey}.minisig`, async () => okResp("abc", 100))).status).toBe(502)

    const uncachedManifest = await call(`/daemon/releases/${rel.tag}/manifest.json`, async () => okResp(rel.manifest))
    expect(uncachedManifest.status).toBe(200)
    expect(uncachedManifest.headers.get("cache-control")).toBe("no-store")
    expect(store.size).toBe(0)

    // Synced manifest with mismatched HEAD / GET Content-Length or truncated body -> 502 no-store, no R2 write.
    await bucket.put(`daemon/releases/${rel.tag}/manifest.json`, rel.manifest)
    expect((await call(`/${tarKey}`, async () => okResp(null, 4), { method: "HEAD" })).status).toBe(502)
    expect((await call(`/${tarKey}`, async () => okResp(shortTar, 4))).status).toBe(502)
    expect((await call(`/${tarKey}`, async () => okResp(shortTar))).status).toBe(502)
    expect(store.has(tarKey)).toBe(false)

    // Corrupt R2 manifest JSON falls back safely to unsynced (no-store, no R2 pin).
    await bucket.put(`daemon/releases/${rel.tag}/manifest.json`, "{corrupt-json")
    const corruptManifestRes = await call(`/${tarKey}`, async () => okTarResp())
    expect(corruptManifestRes.status).toBe(200)
    expect(corruptManifestRes.headers.get("cache-control")).toBe("no-store")
    expect(store.has(tarKey)).toBe(false)
  })
})

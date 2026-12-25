/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it, vi } from "vitest"
import { computeSha256Hex } from "../src/channels"

const runtimeEnv = env as unknown as { RELEASES_BUCKET: R2Bucket }
const worker = (exports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

async function createRuntimeOidcFixture() {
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
  const kid = "workerd-runtime-key"
  const nowSec = Math.floor(Date.now() / 1000)
  const header = toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))
  const payload = toBase64Url(
    JSON.stringify({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://releases.alook.ai",
      repository: "alookai/alook",
      repository_owner: "alookai",
      ref: "refs/heads/main",
      event_name: "push",
      job_workflow_ref: "alookai/alook/.github/workflows/publish-daemon.yml@refs/heads/main",
      workflow_ref: "alookai/alook/.github/workflows/publish-daemon.yml@refs/heads/main",
      iat: nowSec - 10,
      nbf: nowSec - 10,
      exp: nowSec + 300,
    }),
  )
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  )
  return {
    token: `${header}.${payload}.${toBase64Url(signature)}`,
    jwksJson: JSON.stringify({
      keys: [{ kty: jwk.kty, n: jwk.n, e: jwk.e, kid, use: "sig", alg: "RS256" }],
    }),
  }
}

describe("release-host workerd runtime with real R2", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces method Allow headers, health 200, and hostile path rejection in workerd", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    const health = await worker.fetch(new Request("https://releases.alook.ai/health"))
    expect(health.status).toBe(200)
    expect(await health.text()).toBe("ok")
    expect(health.headers.get("cache-control")).toBe("no-store")
    expect(health.headers.get("x-content-type-options")).toBe("nosniff")

    const methodNotAllowed = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/manifest.json", { method: "POST" }),
    )
    expect(methodNotAllowed.status).toBe(405)
    expect(methodNotAllowed.headers.get("allow")).toBe("GET, HEAD")
    expect(methodNotAllowed.headers.get("cache-control")).toBe("no-store")

    const syncGetNotAllowed = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/sync", { method: "GET" }),
    )
    expect(syncGetNotAllowed.status).toBe(405)
    expect(syncGetNotAllowed.headers.get("allow")).toBe("POST")

    const badPath = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/a%2fsecret"),
    )
    expect(badPath.status).toBe(400)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("streams allowlisted Node assets through FixedLengthStream and verifies synced daemon tarballs into real R2", async () => {
    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 10, 20, 30, 40, 50, 60])
    const nodePayload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4, 5, 6, 7, 8])
    const manifestBody = JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      daemon: { version: "0.1.120", tag: "daemon-v0.1.120", sha256: await computeSha256Hex(payload), sizeBytes: payload.byteLength },
    }) + "\n"
    await runtimeEnv.RELEASES_BUCKET.put("daemon/releases/daemon-v0.1.120/manifest.json", manifestBody, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    })

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      expect(request.redirect).toBe("manual")
      const url = request.url
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz") {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://release-assets.githubusercontent.com/asset/daemon-0.1.120.tar.gz",
          },
        })
      }
      if (url === "https://release-assets.githubusercontent.com/asset/daemon-0.1.120.tar.gz") {
        return new Response(payload, {
          status: 200,
          headers: {
            "content-length": String(payload.byteLength),
          },
        })
      }
      if (url === "https://nodejs.org/dist/v22.15.0/node-v22.15.0-darwin-arm64.tar.gz") {
        return new Response(nodePayload, {
          status: 200,
          headers: { "content-length": String(nodePayload.byteLength) },
        })
      }
      throw new Error(`unexpected outbound fetch: ${url}`)
    })

    const nodeUrl = "https://releases.alook.ai/node/v22.15.0/node-v22.15.0-darwin-arm64.tar.gz"
    const nodeCold = await worker.fetch(new Request(nodeUrl))
    expect(nodeCold.status).toBe(200)
    expect(nodeCold.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(new Uint8Array(await nodeCold.arrayBuffer())).toEqual(nodePayload)
    let nodeHead: R2Object | null = null
    for (let attempt = 0; attempt < 20; attempt += 1) {
      nodeHead = await runtimeEnv.RELEASES_BUCKET.head("node/v22.15.0/node-v22.15.0-darwin-arm64.tar.gz")
      if (nodeHead) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(nodeHead?.size).toBe(nodePayload.byteLength)

    const assetUrl = "https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz"
    const cold = await worker.fetch(new Request(assetUrl))
    expect(cold.status).toBe(200)
    expect(cold.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(new Uint8Array(await cold.arrayBuffer())).toEqual(payload)

    const cachedHead = await runtimeEnv.RELEASES_BUCKET.head(
      "daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz",
    )
    expect(cachedHead?.size).toBe(payload.byteLength)
    expect(fetchSpy).toHaveBeenCalledTimes(3)

    const warm = await worker.fetch(new Request(assetUrl))
    expect(warm.status).toBe(200)
    expect(new Uint8Array(await warm.arrayBuffer())).toEqual(payload)
    expect(fetchSpy).toHaveBeenCalledTimes(3)

    const etag = warm.headers.get("etag")!
    expect(etag.length).toBeGreaterThan(0)

    const head = await worker.fetch(new Request(assetUrl, { method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe(String(payload.byteLength))

    const notModified = await worker.fetch(
      new Request(assetUrl, { headers: { "If-None-Match": etag } }),
    )
    expect(notModified.status).toBe(304)

    const partial = await worker.fetch(
      new Request(assetUrl, { headers: { Range: "bytes=2-5" } }),
    )
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/10")
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(payload.subarray(2, 6))
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it("syncs manifest, .minisig, and verified daemon tarball into real R2 via POST /daemon/sync", async () => {
    const tarballBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 1])
    const sha256 = await computeSha256Hex(tarballBytes)
    const manifestBody = JSON.stringify({
      schemaVersion: 1,
      channel: "stable",
      daemon: { version: "0.1.121", tag: "daemon-v0.1.121", sha256, sizeBytes: tarballBytes.byteLength },
    }) + "\n"
    const sigBody =
      "untrusted comment: test\nRWT8m33rlQbJ\ntrusted comment: timestamp:10\tfile:manifest.json\tversion:0.1.121\nR0xPQkFM\n"
    const tarballSigBody =
      "untrusted comment: test\nRWT8m33rlQbJ\ntrusted comment: timestamp:10\tfile:alook-daemon-0.1.121.tar.gz\tversion:0.1.121\nR0xPQkFM\n"
    const oidc = await createRuntimeOidcFixture()

    // Prove workerd itself rejects redirect: "error" so the Request(input, init) check below guards regressions.
    expect(
      () => new Request("https://token.actions.githubusercontent.com/.well-known/jwks", { redirect: "error" }),
    ).toThrow(TypeError)

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      // Exercise real workerd RequestInit validation (e.g. rejects unsupported redirect: "error").
      const request = new Request(input, init)
      expect(request.redirect).toBe("manual")
      const url = request.url
      if (url === "https://token.actions.githubusercontent.com/.well-known/jwks") {
        return new Response(oidc.jwksJson, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/manifest.json") {
        return new Response(manifestBody, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/manifest.json.minisig") {
        return new Response(sigBody, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz") {
        return new Response(tarballBytes, { status: 200, headers: { "content-length": String(tarballBytes.byteLength) } })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz.minisig") {
        return new Response(tarballSigBody, { status: 200 })
      }
      throw new Error(`unexpected outbound fetch: ${url}`)
    })

    // Cold R2 before sync returns 503 with zero outbound calls.
    const coldMissing = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json"))
    expect(coldMissing.status).toBe(503)
    expect(fetchSpy).not.toHaveBeenCalled()

    // OIDC-authenticated sync writes manifest, sig, tarball, tarball.minisig, and channel pointer to real R2.
    const syncRes = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/sync", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${oidc.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ channel: "stable", tag: "daemon-v0.1.121" }),
      }),
    )
    expect(syncRes.status).toBe(200)
    expect(await syncRes.json()).toMatchObject({
      ok: true,
      channel: "stable",
      tag: "daemon-v0.1.121",
    })
    const callsAfterSync = fetchSpy.mock.calls.length

    // GET manifest, .minisig, tarball, and tarball.minisig serve strictly from real R2 with zero outbound fetches.
    const mRes = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json"))
    expect(mRes.status).toBe(200)
    expect(await mRes.text()).toBe(manifestBody)
    expect(mRes.headers.get("x-release-host-fallback")).toBeNull()

    const sRes = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json.minisig"))
    expect(sRes.status).toBe(200)
    expect(await sRes.text()).toBe(sigBody)

    const tRes = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz"),
    )
    expect(tRes.status).toBe(200)
    expect(new Uint8Array(await tRes.arrayBuffer())).toEqual(tarballBytes)
    const tsRes = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.121/alook-daemon-0.1.121.tar.gz.minisig"),
    )
    expect(tsRes.status).toBe(200)
    expect(await tsRes.text()).toBe(tarballSigBody)
    expect(fetchSpy).toHaveBeenCalledTimes(callsAfterSync)
  })
})

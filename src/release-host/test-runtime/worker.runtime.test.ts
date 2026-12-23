/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it, vi } from "vitest"

const runtimeEnv = env as unknown as { RELEASES_BUCKET: R2Bucket }
const worker = (exports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default

describe("release-host workerd runtime with real R2", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces GET/HEAD-only 405, health 200, and hostile path rejection in workerd", async () => {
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

    const badPath = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/a%2fsecret"),
    )
    expect(badPath.status).toBe(400)
    const dotPath = await worker.fetch(
      new Request("https://releases.alook.ai/daemon/releases/daemon-v0.1.114/%2e%2e/secret"),
    )
    expect([400, 404]).toContain(dotPath.status)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("streams allowlisted immutable assets through FixedLengthStream into real R2 and serves warm GET, HEAD, 304, and Range 206", async () => {
    const payload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 10, 20, 30, 40, 50, 60])
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(init?.redirect).toBe("manual")
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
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
      throw new Error(`unexpected outbound fetch: ${url}`)
    })

    const assetUrl = "https://releases.alook.ai/daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz"
    const cold = await worker.fetch(new Request(assetUrl))
    expect(cold.status).toBe(200)
    expect(cold.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(new Uint8Array(await cold.arrayBuffer())).toEqual(payload)

    // Poll briefly for waitUntil R2 put completion inside workerd.
    let cachedHead: R2Object | null = null
    for (let attempt = 0; attempt < 20; attempt += 1) {
      cachedHead = await runtimeEnv.RELEASES_BUCKET.head(
        "daemon/releases/daemon-v0.1.120/alook-daemon-0.1.120.tar.gz",
      )
      if (cachedHead) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(cachedHead?.size).toBe(payload.byteLength)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // Warm GET serves from R2 with zero additional outbound requests.
    const warm = await worker.fetch(new Request(assetUrl))
    expect(warm.status).toBe(200)
    expect(new Uint8Array(await warm.arrayBuffer())).toEqual(payload)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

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
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it("refreshes paired channel manifest + .minisig in real R2 and serves stale R2 when GitHub returns 503", async () => {
    const manifestBody = '{"schemaVersion":1,"channel":"stable","version":"0.1.121"}\n'
    const sigBody = "untrusted comment: test\nRWKEY\ntrusted comment: timestamp:10\tfile:manifest.json\tversion:0.1.121\nGLOB\n"
    let failGithub = false

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === "https://api.github.com/repos/alookai/alook/releases?per_page=20") {
        if (failGithub) {
          return new Response("unavailable", { status: 503 })
        }
        return new Response(
          JSON.stringify([
            {
              tag_name: "daemon-v0.1.121",
              draft: false,
              prerelease: false,
              assets: [{ name: "manifest.json" }, { name: "manifest.json.minisig" }],
            },
          ]),
          {
            status: 200,
            headers: { etag: 'W/"rt-1"', "content-type": "application/json" },
          },
        )
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/manifest.json") {
        return new Response(manifestBody, { status: 200 })
      }
      if (url === "https://github.com/alookai/alook/releases/download/daemon-v0.1.121/manifest.json.minisig") {
        return new Response(sigBody, { status: 200 })
      }
      throw new Error(`unexpected outbound fetch: ${url}`)
    })

    const mRes = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json"))
    expect(mRes.status).toBe(200)
    expect(await mRes.text()).toBe(manifestBody)

    const sRes = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json.minisig"))
    expect(sRes.status).toBe(200)
    expect(await sRes.text()).toBe(sigBody)

    // Expire pointer checkedAtMs to force revalidation against a failing GitHub API.
    const pointerObj = await runtimeEnv.RELEASES_BUCKET.get("daemon/channels/stable/pointer.json")
    expect(pointerObj).not.toBeNull()
    const pointer = JSON.parse(await pointerObj!.text()) as Record<string, unknown>
    await runtimeEnv.RELEASES_BUCKET.put(
      "daemon/channels/stable/pointer.json",
      JSON.stringify({ ...pointer, checkedAtMs: 0 }),
    )

    failGithub = true
    const staleRes = await worker.fetch(new Request("https://releases.alook.ai/daemon/manifest.json"))
    expect(staleRes.status).toBe(200)
    expect(staleRes.headers.get("x-release-host-fallback")).toBe("stale-r2")
    expect(await staleRes.text()).toBe(manifestBody)
  })
})

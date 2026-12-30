import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  resolveCanonicalEdgeCacheOrigin,
  resolveCanonicalEdgeCacheOriginDetailed,
} from "./edge-cache-origin"

function collectNonTestTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectNonTestTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full)
    }
  }
  return out
}

describe("resolveCanonicalEdgeCacheOrigin", () => {
  it("resolves and normalizes env-pinned HTTPS and loopback origins", () => {
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "https://alook.ai" })).toBe(
      "https://alook.ai",
    )
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "https://staging.alook.ai/" })).toBe(
      "https://staging.alook.ai",
    )
    expect(
      resolveCanonicalEdgeCacheOrigin({
        ALOOK_PUBLIC_URL: "https://CHAT.EXAMPLE.COM.:443/path",
        BETTER_AUTH_URL: "https://alook.ai",
      }),
    ).toBe("https://chat.example.com")
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "http://localhost:3000" })).toBe(
      "http://localhost:3000",
    )
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "http://app.localhost:3000" })).toBe(
      "http://app.localhost:3000",
    )
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "http://127.0.0.1:8791" })).toBe(
      "http://127.0.0.1:8791",
    )
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "http://[::1]:3000" })).toBe(
      "http://[::1]:3000",
    )
    expect(resolveCanonicalEdgeCacheOrigin({ BETTER_AUTH_URL: "https://alook.ai:8443" })).toBe(
      "https://alook.ai:8443",
    )
  })

  it("fails closed when env origin is missing, malformed, credentialed, or non-loopback HTTP", () => {
    for (const env of [
      {},
      { BETTER_AUTH_URL: "   " },
      { BETTER_AUTH_URL: "not-a-url" },
      { BETTER_AUTH_URL: "https://user:pass@alook.ai" },
      { BETTER_AUTH_URL: "https://.../" },
      { BETTER_AUTH_URL: "http://alook.ai" },
      { BETTER_AUTH_URL: "ftp://alook.ai" },
    ]) {
      expect(resolveCanonicalEdgeCacheOriginDetailed(env)).toEqual({
        ok: false,
        reason: "unconfigured",
      })
      expect(resolveCanonicalEdgeCacheOrigin(env)).toBeNull()
    }
  })

  it("enforces request host match when requested and never copies spoofed Host or HTTP scheme", () => {
    const prodEnv = { BETTER_AUTH_URL: "https://alook.ai" }
    const stagingEnv = { BETTER_AUTH_URL: "https://staging.alook.ai" }

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(prodEnv, {
        requestUrl: "http://ALOOK.AI./api/public/theme-packs",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: true, origin: "https://alook.ai" })

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(stagingEnv, {
        requestUrl: "https://staging.alook.ai/api/public/theme-packs",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: true, origin: "https://staging.alook.ai" })

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(prodEnv, {
        requestUrl: "https://evil.example/api/public/theme-packs",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: false, reason: "host_mismatch" })

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(prodEnv, {
        requestUrl: "https://staging.alook.ai/api/public/theme-packs",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: false, reason: "host_mismatch" })

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(prodEnv, {
        requestUrl: "not-a-url",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: false, reason: "invalid_request_url" })

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(prodEnv, {
        requestUrl: "https://.../",
        requireRequestHostMatch: true,
      }),
    ).toEqual({ ok: false, reason: "invalid_request_url" })
  })

  it("allows cross-host prod public share while failing closed on staging-host + prod-env mismatch", () => {
    expect(
      resolveCanonicalEdgeCacheOrigin(
        { BETTER_AUTH_URL: "https://alook.ai" },
        { requestUrl: "https://alook.page/p/token" },
      ),
    ).toBe("https://alook.ai")

    expect(
      resolveCanonicalEdgeCacheOriginDetailed(
        { BETTER_AUTH_URL: "https://alook.ai" },
        { requestUrl: "https://staging.alook.ai/p/token" },
      ),
    ).toEqual({ ok: false, reason: "host_mismatch" })

    expect(
      resolveCanonicalEdgeCacheOrigin(
        { BETTER_AUTH_URL: "https://staging.alook.ai" },
        { requestUrl: "https://staging.alook.ai/p/token" },
      ),
    ).toBe("https://staging.alook.ai")
  })

  it("forbids hardcoded alook.ai or alook.internal origins in caches.default modules", () => {
    const apiSrcDir = resolve(import.meta.dirname, "..")
    const docStoragePath = resolve(import.meta.dirname, "../../../shared/src/community/doc-storage.ts")
    const candidates = [...collectNonTestTsFiles(apiSrcDir), docStoragePath]
    const offenders: string[] = []

    for (const filePath of candidates) {
      const source = readFileSync(filePath, "utf8")
      const touchesEdgeCache =
        /\bcaches\b/.test(source) && /(?:\.default\b|default\?:)/.test(source)
      if (!touchesEdgeCache) continue
      if (
        /https:\/\/alook\.ai\b/i.test(source)
        || /https:\/\/alook\.internal\b/i.test(source)
      ) {
        offenders.push(filePath)
      }
    }

    expect(offenders).toEqual([])
  })
})

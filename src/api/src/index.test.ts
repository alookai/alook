import {
  BUSINESS_SCHEMA_VERSION,
  WS_UPGRADE_AUTH_HEADER,
  verifyWsUpgradeAuth,
} from "@alook/shared"
import { createHmac } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "./types"

const mocks = vi.hoisted(() => ({
  appFetch: vi.fn(),
}))

vi.mock("./app", () => ({
  app: {
    fetch: (...args: unknown[]) => mocks.appFetch(...args),
  },
}))

import worker from "./index"

function makeEnv(): ApiEnv {
  return {} as unknown as ApiEnv
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext
}

describe("API worker PUBLIC_SHARE_HOSTS trailing-dot normalization", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.appFetch.mockResolvedValue(Response.json({ ok: true, routed: "app" }, { status: 200 }))
  })

  it.each([
    ["POST", "https://alook.page/api/auth/email-otp/send-verification-otp"],
    ["POST", "https://alook.page./api/auth/email-otp/send-verification-otp"],
    ["POST", "https://alook.page../api/auth/email-otp/send-verification-otp"],
    ["GET", "https://alook.page./api/health"],
    ["GET", "https://alook.page../api/health"],
    ["POST", "https://sub.alook.page./api/auth/email-otp/send-verification-otp"],
    ["POST", "https://alook.page.localhost./api/auth/email-otp/send-verification-otp"],
  ])("blocks %s %s as public share host with 404 and never routes to Better Auth or app", async (method, targetUrl) => {
    const res = await worker.fetch!(
      new Request(targetUrl, {
        method,
        ...(method === "POST"
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ email: "user@example.test", type: "sign-in" }),
            }
          : {}),
      }),
      makeEnv(),
      makeCtx(),
    )

    expect(res.status).toBe(404)
    expect(res.headers.get("cache-control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({ error: "Not found" })
    expect(mocks.appFetch).not.toHaveBeenCalled()
  })

  it("handles trailing-dot public share static routes while still routing first-party alook.ai to app", async () => {
    const robots = await worker.fetch!(
      new Request("https://alook.page./robots.txt", { method: "GET" }),
      makeEnv(),
      makeCtx(),
    )
    expect(robots.status).toBe(200)
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n")
    expect(mocks.appFetch).not.toHaveBeenCalled()

    const root = await worker.fetch!(
      new Request("https://alook.page./", { method: "GET" }),
      makeEnv(),
      makeCtx(),
    )
    expect(root.status).toBe(302)
    expect(root.headers.get("location")).toBe("https://alook.ai/")
    expect(mocks.appFetch).not.toHaveBeenCalled()

    const health = await worker.fetch!(
      new Request("https://alook.ai/api/health", { method: "GET" }),
      makeEnv(),
      makeCtx(),
    )
    expect(health.status).toBe(200)
    expect(mocks.appFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["GET", "https://preview.alook.page/"],
    ["GET", "https://preview.alook.page/api/health"],
    ["POST", "https://preview.alook.page/api/auth/email-otp/send-verification-otp"],
    ["GET", "https://preview.alook.page/c/me"],
    ["GET", "https://preview.alook.page/p/token"],
    ["GET", "https://preview.alook.page./api/health"],
    ["POST", "https://preview.alook.page./api/auth/email-otp/send-verification-otp"],
    ["GET", "https://preview.alook.page./_att/abc.def"],
    ["GET", "https://staging-preview.alook.page./api/health"],
    ["GET", "https://preview.alook.page.localhost./api/health"],
  ])("isolates preview host %s %s from app and blocks trailing-dot or non-preview paths", async (method, targetUrl) => {
    const res = await worker.fetch!(
      new Request(targetUrl, { method }),
      makeEnv(),
      makeCtx(),
    )
    expect(res.status).toBe(method === "POST" && !new URL(targetUrl).hostname.endsWith(".") ? 405 : 404)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(mocks.appFetch).not.toHaveBeenCalled()
  })

  it("serves Disallow-all robots.txt on preview.alook.page without hitting app", async () => {
    const res = await worker.fetch!(
      new Request("https://preview.alook.page/robots.txt"),
      makeEnv(),
      makeCtx(),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("User-agent: *\nDisallow: /\n")
    expect(mocks.appFetch).not.toHaveBeenCalled()
  })

  it("strips spoofed X-Alook-Client-Ip-Key on ingress and stamps trusted ipKey on WS upgrades", async () => {
    let seenAppHeader: string | null = "unset"
    mocks.appFetch.mockImplementationOnce(async (req: Request) => {
      seenAppHeader = req.headers.get("X-Alook-Client-Ip-Key")
      return Response.json({ ok: true })
    })
    await worker.fetch!(
      new Request("https://alook.ai/api/health", {
        headers: { "X-Alook-Client-Ip-Key": "spoofed-ip" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(seenAppHeader).toBeNull()

    let forwardedIpKey: string | null = null
    const wsDoFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (input instanceof Request) {
        forwardedIpKey = input.headers.get("X-Alook-Client-Ip-Key")
        return new Response(null, { status: 200 })
      }
      return Response.json({ allowed: true, retryAfterSec: 0 })
    })
    const wsEnv = {
      NODE_ENV: "production",
      WS_DO_WORKER: { fetch: wsDoFetch },
    } as unknown as ApiEnv

    const wsRes = await worker.fetch!(
      new Request("https://alook.ai/api/ws?userId=victim-1", {
        headers: {
          Upgrade: "websocket",
          "CF-Connecting-IP": "198.51.100.77",
          "X-Alook-Client-Ip-Key": "spoofed-ip",
        },
      }),
      wsEnv,
      makeCtx(),
    )
    expect(wsRes.status).toBe(200)
    expect(forwardedIpKey).toBeTruthy()
    expect(forwardedIpKey).not.toBe("spoofed-ip")
    expect(forwardedIpKey!.length).toBeLessThanOrEqual(32)
  })

  it("strips spoofed WS upgrade header and stamps HMAC auth only on same-origin cookie /api/ws/user", async () => {
    const authSecret = "better-auth-test-secret"
    const internalToken = "internal-ws-upgrade-secret"
    const contract = String(BUSINESS_SCHEMA_VERSION)
    const makeSignedCookie = (rawToken: string) => {
      const sig = createHmac("sha256", authSecret).update(rawToken).digest("base64")
      return `__Secure-better-auth.session_token=${encodeURIComponent(`${rawToken}.${sig}`)}`
    }

    let seenAppHeader: string | null = "unset"
    mocks.appFetch.mockImplementationOnce(async (req: Request) => {
      seenAppHeader = req.headers.get(WS_UPGRADE_AUTH_HEADER)
      return Response.json({ ok: true })
    })
    await worker.fetch!(
      new Request("https://alook.ai/api/health", {
        headers: { [WS_UPGRADE_AUTH_HEADER]: "forged-tok.forged-sig" },
      }),
      makeEnv(),
      makeCtx(),
    )
    expect(seenAppHeader).toBeNull()

    let forwardedAuth: string | null = null
    const wsDoFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (input instanceof Request) {
        forwardedAuth = input.headers.get(WS_UPGRADE_AUTH_HEADER)
        return new Response(null, { status: 200 })
      }
      return Response.json({ allowed: true, retryAfterSec: 0 })
    })
    const wsEnv = {
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: authSecret,
      ALOOK_INTERNAL_TOKEN: internalToken,
      WS_DO_WORKER: { fetch: wsDoFetch },
    } as unknown as ApiEnv

    // 1. Valid same-origin cookie + current communityContract -> stamps verifiable single upgrade auth header
    const okRes = await worker.fetch!(
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}&clientKind=web`, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://alook.ai",
          "Sec-Fetch-Site": "same-origin",
          Cookie: makeSignedCookie("sess_tok_live"),
          [WS_UPGRADE_AUTH_HEADER]: "spoofed.spoofed",
        },
      }),
      wsEnv,
      makeCtx(),
    )
    expect(okRes.status).toBe(200)
    expect(forwardedAuth).toBeTruthy()
    expect(await verifyWsUpgradeAuth(forwardedAuth, "user_1", contract, internalToken)).toBe("sess_tok_live")

    // 2. Negative security cases: CSWSH, Sec-Fetch-Site, missing Origin, Bearer, bad contract, bad cookie, other path
    const negatives = [
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}`, {
        headers: { Upgrade: "websocket", Origin: "https://evil.example", Cookie: makeSignedCookie("sess_tok_live") },
      }),
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}`, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://alook.ai",
          "Sec-Fetch-Site": "cross-site",
          Cookie: makeSignedCookie("sess_tok_live"),
        },
      }),
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}`, {
        headers: { Upgrade: "websocket", Cookie: makeSignedCookie("sess_tok_live") },
      }),
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}`, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://alook.ai",
          Authorization: "Bearer aac_123",
          Cookie: makeSignedCookie("sess_tok_live"),
        },
      }),
      new Request("https://alook.ai/api/ws/user?userId=user_1", {
        headers: { Upgrade: "websocket", Origin: "https://alook.ai", Cookie: makeSignedCookie("sess_tok_live") },
      }),
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${BUSINESS_SCHEMA_VERSION - 1}`, {
        headers: { Upgrade: "websocket", Origin: "https://alook.ai", Cookie: makeSignedCookie("sess_tok_live") },
      }),
      new Request(`https://alook.ai/api/ws/user?userId=user_1&communityContract=${contract}`, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://alook.ai",
          Cookie: "__Secure-better-auth.session_token=tampered.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          [WS_UPGRADE_AUTH_HEADER]: "spoofed.spoofed",
        },
      }),
      new Request(`https://alook.ai/api/ws/community-daemon?userId=user_1&communityContract=${contract}`, {
        headers: { Upgrade: "websocket", Origin: "https://alook.ai", Cookie: makeSignedCookie("sess_tok_live") },
      }),
    ]
    for (const req of negatives) {
      forwardedAuth = "stale"
      const res = await worker.fetch!(req as Request<unknown, IncomingRequestCfProperties>, wsEnv, makeCtx())
      expect(res.status).toBe(200)
      expect(forwardedAuth).toBeNull()
    }
  })

  it("resolves Secrets Store bindings per request, bypasses only GET /api/health, and fails closed without cross-secret fallback", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      let authVersion = "store-auth-v1"
      const mediaGet = vi.fn(async () => "store-media-v1")
      const authGet = vi.fn(async () => authVersion)
      const encGet = vi.fn(async () => "store-enc-v1")

      const storeEnv = {
        MEDIA_SIGNING_SECRET: "legacy-media",
        BETTER_AUTH_SECRET: "legacy-auth",
        ENCRYPTION_KEY: "legacy-enc",
        MEDIA_SIGNING_SECRET_STORE: { get: mediaGet },
        BETTER_AUTH_SECRET_STORE: { get: authGet },
        ENCRYPTION_KEY_STORE: { get: encGet },
      } as unknown as ApiEnv

      // 1. Pure GET /api/health and retired legacy daemon probes bypass Secrets Store resolution completely
      const failingStoresEnv = {
        MEDIA_SIGNING_SECRET_STORE: { get: vi.fn(async () => { throw new Error("store down") }) },
        BETTER_AUTH_SECRET_STORE: { get: vi.fn(async () => { throw new Error("store down") }) },
        ENCRYPTION_KEY_STORE: { get: vi.fn(async () => { throw new Error("store down") }) },
      } as unknown as ApiEnv
      const healthRes = await worker.fetch!(
        new Request("https://alook.ai/api/health", { method: "GET" }),
        failingStoresEnv,
        makeCtx(),
      )
      expect(healthRes.status).toBe(200)
      expect(mocks.appFetch).toHaveBeenCalledTimes(1)

      for (const legacyUrl of ["https://alook.ai/api/daemon/register", "https://alook.ai/api/ws/daemon"]) {
        const legacyRes = await worker.fetch!(new Request(legacyUrl, { method: "POST" }), failingStoresEnv, makeCtx())
        expect(legacyRes.status).toBe(404)
        expect(legacyRes.headers.get("cache-control")).toBe("no-store")
      }
      expect(failingStoresEnv.MEDIA_SIGNING_SECRET_STORE!.get).not.toHaveBeenCalled()
      expect(failingStoresEnv.BETTER_AUTH_SECRET_STORE!.get).not.toHaveBeenCalled()
      expect(failingStoresEnv.ENCRYPTION_KEY_STORE!.get).not.toHaveBeenCalled()

      // 2. Normal routes resolve all 3 bindings per request (observing live rotation)
      mocks.appFetch.mockClear()
      await worker.fetch!(new Request("https://alook.ai/api/health/auth"), storeEnv, makeCtx())
      expect(mocks.appFetch).toHaveBeenCalledTimes(1)
      const firstEnv = mocks.appFetch.mock.calls[0]?.[1] as ApiEnv
      expect(firstEnv.MEDIA_SIGNING_SECRET).toBe("store-media-v1")
      expect(firstEnv.BETTER_AUTH_SECRET).toBe("store-auth-v1")
      expect(firstEnv.ENCRYPTION_KEY).toBe("store-enc-v1")

      authVersion = "store-auth-v2"
      await worker.fetch!(new Request("https://alook.ai/api/health/auth"), storeEnv, makeCtx())
      const secondEnv = mocks.appFetch.mock.calls[1]?.[1] as ApiEnv
      expect(secondEnv.BETTER_AUTH_SECRET).toBe("store-auth-v2")
      expect(authGet).toHaveBeenCalledTimes(2)

      // 3. ENCRYPTION_KEY_STORE failure fails closed BEFORE app.fetch so bot-webhook-crypto never falls back
      mocks.appFetch.mockClear()
      const writeDataPoint = vi.fn()
      const encFailEnv = {
        ...storeEnv,
        ANALYTICS: { writeDataPoint },
        ENCRYPTION_KEY_STORE: {
          get: vi.fn(async () => {
            throw new Error("2058cd966d2745b99f5473c12b4b587b secret-value-leaked")
          }),
        },
      } as unknown as ApiEnv
      const failRes = await worker.fetch!(
        new Request("https://alook.ai/api/community/bots/webhooks", { method: "POST" }),
        encFailEnv,
        makeCtx(),
      )
      expect(failRes.status).toBe(503)
      expect(failRes.headers.get("cache-control")).toBe("no-store")
      const failBody = await failRes.text()
      expect(JSON.parse(failBody)).toEqual({ error: "service temporarily unavailable" })
      expect(failBody).not.toContain("2058cd966d2745b99f5473c12b4b587b")
      expect(failBody).not.toContain("secret-value-leaked")
      expect(mocks.appFetch).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalled()
      const logged = String(errorSpy.mock.calls[0]?.[0] ?? "")
      expect(logged).toContain("ENCRYPTION_KEY_STORE")
      expect(logged).not.toContain("2058cd966d2745b99f5473c12b4b587b")
      expect(logged).not.toContain("secret-value-leaked")

      expect(writeDataPoint).toHaveBeenCalledTimes(1)
      const dp = writeDataPoint.mock.calls[0]![0] as { blobs: string[]; doubles: number[] }
      expect(dp.blobs[0]).toBe("operation")
      expect(dp.blobs[1]).toBe("worker.secret_resolve")
      expect(dp.blobs[3]).toBe("api")
      expect(dp.blobs[4]).toBe("server")
      expect(dp.blobs[5]).toMatch(/^\d+\.\d+\.\d+/)
      expect(dp.blobs[6]).toBe("api")
      expect(dp.blobs[7]).toBe("encryption_key_store")
      expect(dp.blobs[8]).toBe("error")
      expect(dp.blobs[9]).toBe("read_failed")
      expect(dp.doubles[0]).toBeGreaterThanOrEqual(0)

      // 4. Empty secret value & missing binding emit distinct lowercase WAE error codes
      writeDataPoint.mockClear()
      const emptyAuthEnv = {
        ...storeEnv,
        ANALYTICS: { writeDataPoint },
        BETTER_AUTH_SECRET_STORE: { get: vi.fn(async () => "   ") },
      } as unknown as ApiEnv
      const emptyRes = await worker.fetch!(
        new Request("https://alook.ai/api/health/auth", { method: "GET" }),
        emptyAuthEnv,
        makeCtx(),
      )
      expect(emptyRes.status).toBe(503)
      const emptyDp = writeDataPoint.mock.calls[0]![0] as { blobs: string[] }
      expect(emptyDp.blobs[7]).toBe("better_auth_secret_store")
      expect(emptyDp.blobs[9]).toBe("empty_value")

      writeDataPoint.mockClear()
      const missingMediaEnv = {
        ...storeEnv,
        ENVIRONMENT: "production",
        ANALYTICS: { writeDataPoint },
        MEDIA_SIGNING_SECRET_STORE: undefined,
      } as unknown as ApiEnv
      const missingRes = await worker.fetch!(
        new Request("https://alook.ai/api/health/auth", { method: "GET" }),
        missingMediaEnv,
        makeCtx(),
      )
      expect(missingRes.status).toBe(503)
      const missingDp = writeDataPoint.mock.calls[0]![0] as { blobs: string[] }
      expect(missingDp.blobs[7]).toBe("media_signing_secret_store")
      expect(missingDp.blobs[9]).toBe("binding_missing")
    } finally {
      errorSpy.mockRestore()
    }
  })
})

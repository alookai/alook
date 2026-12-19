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
})

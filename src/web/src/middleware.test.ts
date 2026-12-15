import { describe, it, expect } from "vitest"
import { NextRequest } from "next/server"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { config, middleware } from "./middleware"

function makeReq(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, { headers })
}

describe("middleware", () => {
  it.each(["/c", "/c/me", "/c/me/machines", "/c/channels/server/channel", "/c/invite/token", "/sign-in", "/sign-in?logout=1"])(
    "passes %s through without redirecting or setting cookies",
    (path) => {
      const res = middleware(makeReq(`https://app.com${path}`, { Cookie: "session=fixture" }))
      expect(res.headers.get("x-middleware-next")).toBe("1")
      expect(res.headers.get("location")).toBeNull()
      expect(res.headers.get("set-cookie")).toBeNull()
    },
  )

  describe("HTTPS enforcement", () => {
    it("301-redirects http to https for non-local hosts", () => {
      const req = makeReq("http://example.com/c/me", { "x-forwarded-proto": "http" })
      const res = middleware(req)
      expect(res.status).toBe(301)
      expect(res.headers.get("location")).toBe("https://example.com/c/me")
    })

    it.each([
      "http://localhost/c/me",
      "http://app.localhost/c/me",
      "http://127.0.0.1/c/me",
    ])("does NOT force https for local host %s", (url) => {
      const res = middleware(makeReq(url, { "x-forwarded-proto": "http" }))
      expect(res.status).not.toBe(301)
      expect(res.headers.get("x-middleware-next")).toBe("1")
    })
  })

  describe("/c/demo rewrite", () => {
    it("rewrites /c/demo to /demo preserving query params", () => {
      const res = middleware(makeReq("https://alook.ai/c/demo?theme=ai-builders&tn=dark", { "x-forwarded-proto": "https" }))
      expect(res.headers.get("x-middleware-rewrite")).toBe("https://alook.ai/demo?theme=ai-builders&tn=dark")
      expect(res.headers.get("location")).toBeNull()
    })

    it("301-upgrades http://alook.ai/c/demo to https before rewriting", () => {
      const res = middleware(makeReq("http://alook.ai/c/demo", { "x-forwarded-proto": "http" }))
      expect(res.status).toBe(301)
      expect(res.headers.get("location")).toBe("https://alook.ai/c/demo")
    })
  })

  describe("matcher", () => {
    it("matches public documents and skips static assets", () => {
      expect(unstable_doesMiddlewareMatch({ config, url: "/c/demo" })).toBe(true)
      expect(unstable_doesMiddlewareMatch({ config, url: "/sitemap.xml" })).toBe(true)
      expect(unstable_doesMiddlewareMatch({ config, url: "/robots.txt" })).toBe(true)
      expect(unstable_doesMiddlewareMatch({ config, url: "/_next/static/chunk.js" })).toBe(false)
      expect(unstable_doesMiddlewareMatch({ config, url: "/favicon.ico" })).toBe(false)
    })
  })
})

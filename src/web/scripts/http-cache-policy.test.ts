import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { getImageProps } from "next/image"

import config from "../next.config"
import { matchesWorkerFirst, parseRunWorkerFirstRules } from "./verify-blog-dry-run"

const root = path.resolve(import.meta.dirname, "..")

function matchingHeaders(filename: string, pathname: string, headerName: string): string[] {
  let matches = false
  let values: string[] = []
  const lowerHeader = headerName.toLowerCase()
  const prefix = `${lowerHeader}:`
  const detachPrefix = `! ${lowerHeader}`
  for (const line of readFileSync(path.join(root, filename), "utf8").split("\n")) {
    if (line.startsWith("/")) {
      const pattern = line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/:[a-zA-Z0-9_]+/g, "[^/]+")
      matches = new RegExp(`^${pattern}$`).test(pathname)
    } else if (matches) {
      const trimmed = line.trim()
      const lowerTrimmed = trimmed.toLowerCase()
      if (lowerTrimmed === detachPrefix) {
        values = []
      } else if (lowerTrimmed.startsWith(prefix)) {
        values.push(trimmed.slice(prefix.length).trim())
      }
    }
  }
  return values
}

function matchingPolicies(filename: string, pathname: string): string[] {
  return matchingHeaders(filename, pathname, "Cache-Control")
}

describe("HTTP cache configuration", () => {
  it.each([
    ["public/_headers", "/_next/static/chunks/content-hash.js"],
    ["public/_headers", "/_next/static/i18n/zh-CN.0123456789ab.js"],
    ["public/_headers", "/_next/static/css/content-hash.css"],
    ["public/_headers", "/_next/static/media/content-hash.webp"],
    ["public/_headers", "/fonts/zhi-mang-xing/6.0.1/400.css"],
    ["public/_headers", "/fonts/zhi-mang-xing/6.0.1/files/zhi-mang-xing-chinese-simplified-400-normal-4.woff2"],
    ["blog/public/_headers", "/_next/static/chunks/content-hash.js"],
    ["blog/public/_headers", "/blog-static/_next/static/chunks/content-hash.js"],
  ])("has a single immutable policy for %s %s", (filename, pathname) => {
    expect(matchingPolicies(filename, pathname)).toEqual(["public, max-age=31536000, immutable"])
  })

  it.each([
    ["public/_headers", "/landing/people/lin.webp"],
    ["public/_headers", "/alook.svg"],
    ["public/_headers", "/official-server-badge-flat.svg"],
    ["public/_headers", "/partner-server-badge-flat.svg"],
    ["public/_headers", "/contact/gus-photo.jpeg"],
    ["public/_headers", "/download/character-blue.svg"],
    ["public/_headers", "/download/testflight.png"],
    ["public/_headers", "/fonts/jgs5/jgs5.ttf"],
    ["public/_headers", "/manifest.json"],
    ["public/_headers", "/favicon.ico"],
    ["public/_headers", "/social/readme-card-5bd18df22853.png"],
    ["blog/public/_headers", "/blog/article/hero.webp"],
    ["blog/public/_headers", "/blog/_generated/abcd1234-480.webp"],
    ["blog/public/_headers", "/usecases/ask-teammates-seo-bot/hero-20261117-comic.webp"],
    ["blog/public/_headers", "/fonts/dm-sans-600.ttf"],
    ["blog/public/_headers", "/alook.svg"],
    ["blog/public/_headers", "/apple-touch-icon.png"],
    ["blog/public/_headers", "/icon-192.png"],
    ["blog/public/_headers", "/favicon.ico"],
    ["blog/public/_headers", "/manifest.json"],
  ])("keeps non-versioned public resources on a short policy: %s %s", (filename, pathname) => {
    expect(matchingPolicies(filename, pathname)).toEqual(["public, max-age=300, must-revalidate"])
  })

  it.each([
    "/_next/static/chunks/content-hash.js",
    "/blog-static/_next/static/chunks/content-hash.js",
    "/blog/_generated/abcd1234-480.webp",
    "/blog/article/hero.webp",
    "/blog/claude-code-memory/test-record.md",
    "/usecases/ask-teammates-seo-bot/hero-20261117-comic.webp",
    "/fonts/dm-sans-600.ttf",
    "/alook.svg",
    "/apple-touch-icon.png",
    "/icon-192.png",
    "/favicon.ico",
    "/manifest.json",
  ])("bypasses Blog run_worker_first so Workers Static Assets applies _headers for %s", (pathname) => {
    const rules = parseRunWorkerFirstRules(readFileSync(path.join(root, "blog/wrangler.toml"), "utf8"))
    expect(rules).not.toBeNull()
    expect(matchesWorkerFirst(rules!, pathname)).toBe(false)
    expect(matchingPolicies("blog/public/_headers", pathname)).toHaveLength(1)
  })

  it("keeps public SEO routes and static assets bypassing Main run_worker_first while routing /c*, /sign-in*, and /_locales/*", () => {
    const rules = parseRunWorkerFirstRules(readFileSync(path.join(root, "wrangler.toml"), "utf8"))
    expect(rules).not.toBeNull()
    for (const staticOrPublicRoute of [
      "/",
      "/index.txt",
      "/pricing",
      "/pricing.txt",
      "/solutions",
      "/multiplayer-ai",
      "/agents/claude-code",
      "/tools/agents-md-generator",
      "/zh-cn",
      "/zh-tw/solutions",
      "/ja/multiplayer-ai",
      "/ko/pricing",
      "/_next/static/chunks/content-hash.js",
      "/_next/static/i18n/zh-CN.0123456789ab.js",
      "/landing/people/lin.webp",
      "/fonts/zhi-mang-xing/6.0.1/400.css",
      "/alook.svg",
      "/manifest.json",
      "/sw.js",
      "/version.json",
      "/robots.txt",
      "/index.md",
      "/pricing.md",
      "/agents/claude-code.md",
      "/compare/alook-vs-slack.md",
      "/contact/gus-photo.jpeg",
      "/download/character-blue.svg",
      "/download/testflight.png",
      "/c/me.txt",
      "/c/me/bots.txt",
      "/c/me/machines.txt",
      "/c/__next._tree.txt",
    ]) {
      expect(matchesWorkerFirst(rules!, staticOrPublicRoute), staticOrPublicRoute).toBe(false)
    }
    for (const workerRoute of [
      "/c",
      "/c/me",
      "/c/me/bots",
      "/c/me/machines",
      "/sign-in",
      "/sign-in/mobile",
      "/sign-in.txt",
      "/_locales/zh-CN/c",
      "/_locales/zh-CN/sign-in",
    ]) {
      expect(matchesWorkerFirst(rules!, workerRoute), workerRoute).toBe(true)
    }
  })

  it("stays under Cloudflare Workers Static Assets 100-rule _headers cap and covers localized public routes without Vary", () => {
    const rawHeaders = readFileSync(path.join(root, "public/_headers"), "utf8")
    const ruleCount = rawHeaders.split("\n").filter((line) => line.startsWith("/")).length
    expect(ruleCount).toBeLessThanOrEqual(95)

    for (const localizedPath of [
      "/zh-cn",
      "/zh-tw",
      "/ja",
      "/ko",
      "/zh-cn/pricing",
      "/zh-tw/solutions",
      "/ja/multiplayer-ai",
      "/ko/contact",
    ]) {
      expect(matchingPolicies("public/_headers", localizedPath), localizedPath).toEqual([
        "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400",
      ])
      expect(matchingHeaders("public/_headers", localizedPath, "Vary"), localizedPath).toEqual([])
    }

    for (const campaign of [
      "solutions",
      "multiplayer-ai",
      "chatgpt-group-chat",
      "claude-group-chat",
      "discord-alternative",
      "ai-team-chat",
      "slack-alternative",
    ]) {
      for (const prefix of ["zh-cn", "zh-tw", "ja", "ko"]) {
        expect(matchingHeaders("public/_headers", `/${prefix}/${campaign}`, "Link")).toEqual([
          `<https://alook.ai/${campaign}.md>; rel="alternate"; type="text/markdown"`,
        ])
      }
    }
  })

  it.each([
    "/",
    "/pricing",
    "/download",
    "/security",
    "/changelog",
    "/contact",
    "/privacy",
    "/terms",
    "/dpa",
    "/multiplayer-ai",
    "/chatgpt-group-chat",
    "/claude-group-chat",
    "/discord-alternative",
    "/ai-team-chat",
    "/slack-alternative",
    "/solutions",
    "/agents",
    "/agents/claude-code",
    "/compare",
    "/compare/alook-vs-slack",
    "/tools",
    "/tools/agent-rules-converter",
    "/tools/agents-md-generator",
    "/tools/codex-config-generator",
    "/tools/opencode-config-generator",
  ])("declares public SWR document cache policy for %s", (pathname) => {
    expect(matchingPolicies("public/_headers", pathname)).toEqual([
      "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400",
    ])
  })

  it.each([
    "/index.md",
    "/pricing.md",
    "/multiplayer-ai.md",
    "/claude-group-chat.md",
    "/chatgpt-group-chat.md",
    "/discord-alternative.md",
    "/ai-team-chat.md",
    "/slack-alternative.md",
    "/solutions.md",
    "/agents/claude-code.md",
    "/compare/alook-vs-slack.md",
  ])("keeps markdown alternates on a single 3600s cache policy for %s", (pathname) => {
    expect(matchingPolicies("public/_headers", pathname)).toEqual(["public, max-age=3600"])
    expect(matchingHeaders("public/_headers", pathname, "X-Content-Type-Options")).toEqual(["nosniff"])
  })

  it.each([
    "/multiplayer-ai",
    "/claude-group-chat",
    "/chatgpt-group-chat",
    "/discord-alternative",
    "/ai-team-chat",
    "/slack-alternative",
    "/solutions",
  ])("declares canonical and alternate markdown Link headers for %s", (pathname) => {
    expect(matchingHeaders("public/_headers", pathname, "Link")).toEqual([
      `<https://alook.ai${pathname}.md>; rel="alternate"; type="text/markdown"`,
    ])
    expect(matchingHeaders("public/_headers", `${pathname}.md`, "Link")).toEqual([
      `<https://alook.ai${pathname}>; rel="canonical"`,
    ])
    expect(matchingHeaders("public/_headers", `${pathname}.md`, "Content-Type")).toEqual([
      "text/markdown; charset=utf-8",
    ])
    expect(matchingHeaders("public/_headers", `${pathname}.md`, "X-Robots-Tag")).toEqual([
      "noindex",
    ])
  })

  it("applies baseline security headers on /* while keeping /tools/* embeddable and /c/invite-shell no-referrer without duplicates", () => {
    for (const pathname of ["/", "/pricing", "/demo", "/analytics-events", "/analytics-events.html", "/c", "/c/me"]) {
      expect(matchingHeaders("public/_headers", pathname, "Strict-Transport-Security")).toEqual(["max-age=31536000"])
      expect(matchingHeaders("public/_headers", pathname, "X-Content-Type-Options")).toEqual(["nosniff"])
      expect(matchingHeaders("public/_headers", pathname, "X-Frame-Options")).toEqual(["SAMEORIGIN"])
      expect(matchingHeaders("public/_headers", pathname, "Content-Security-Policy")).toEqual(["frame-ancestors 'self'"])
      expect(matchingHeaders("public/_headers", pathname, "Referrer-Policy")).toEqual(["strict-origin-when-cross-origin"])
      expect(matchingHeaders("public/_headers", pathname, "Cross-Origin-Opener-Policy")).toEqual(["same-origin-allow-popups"])
      expect(matchingHeaders("public/_headers", pathname, "Permissions-Policy")).toEqual(["camera=(), geolocation=(), payment=(), usb=()"])
    }

    for (const toolPath of ["/tools/agents-md-generator", "/tools/claude-code-guardrails-builder", "/tools/claude-context-window-calculator", "/tools/mcp-config-converter", "/tools/skill-md-generator"]) {
      expect(matchingHeaders("public/_headers", toolPath, "X-Frame-Options")).toEqual([])
      expect(matchingHeaders("public/_headers", toolPath, "Content-Security-Policy")).toEqual(["frame-ancestors *"])
      expect(matchingHeaders("public/_headers", toolPath, "Strict-Transport-Security")).toEqual(["max-age=31536000"])
      expect(matchingHeaders("public/_headers", toolPath, "X-Content-Type-Options")).toEqual(["nosniff"])
    }

    expect(matchingHeaders("public/_headers", "/c/invite-shell", "Referrer-Policy")).toEqual(["no-referrer"])
    expect(matchingHeaders("public/_headers", "/c/invite-shell", "X-Frame-Options")).toEqual(["SAMEORIGIN"])
    expect(matchingHeaders("public/_headers", "/sw.js", "X-Content-Type-Options")).toEqual(["nosniff"])
    expect(matchingPolicies("public/_headers", "/version.json")).toEqual(["no-store, max-age=0"])
    expect(matchingHeaders("public/_headers", "/version.json", "Content-Type")).toEqual(["application/json; charset=utf-8"])
    expect(matchingHeaders("public/_headers", "/version.json", "X-Robots-Tag")).toEqual(["noindex, nofollow"])
    expect(matchingHeaders("public/_headers", "/version.json", "X-Content-Type-Options")).toEqual(["nosniff"])
    expect(matchingHeaders("public/_headers", "/community-shell/v1.html", "X-Content-Type-Options")).toEqual(["nosniff"])
  })

  it.each(["/c", "/c/me", "/c/me/bots", "/c/me/machines", "/c/invite-shell"])("declares a single private no-store document policy and noindex robots tag for %s", (pathname) => {
    expect(matchingPolicies("public/_headers", pathname)).toEqual([
      "private, no-cache, no-store, max-age=0, must-revalidate",
    ])
    expect(matchingHeaders("public/_headers", pathname, "X-Robots-Tag")).toEqual([
      "noindex, nofollow",
    ])
  })

  it.each(["/analytics-events", "/analytics-events.html"])("declares X-Robots-Tag noindex, nofollow for %s", (pathname) => {
    expect(matchingHeaders("public/_headers", pathname, "X-Robots-Tag")).toEqual([
      "noindex, nofollow",
    ])
  })

  it.each(["/c/channels/server/channel", "/c/invite/token", "/api/community/users/me/profile"])("does not declare a static public document policy for %s", (pathname) => {
    expect(matchingPolicies("public/_headers", pathname)).toEqual([])
  })

  it("declares CORS on /fonts/*, JSON Content-Type on .well-known Apple/Android manifests, and static _redirects rules without masking /c/demo", () => {
    const headers = readFileSync(path.join(root, "public/_headers"), "utf8")
    expect(headers).toContain("/fonts/*\n  Access-Control-Allow-Origin: *")
    expect(headers).toContain("/.well-known/apple-app-site-association\n  Content-Type: application/json")
    expect(headers).toContain("/.well-known/assetlinks.json\n  Content-Type: application/json")
    expect(matchingPolicies("public/_headers", "/.well-known/security.txt")).toEqual(["public, max-age=3600"])
    expect(matchingHeaders("public/_headers", "/.well-known/security.txt", "Content-Type")).toEqual([
      "text/plain; charset=utf-8",
    ])
    const securityTxt = readFileSync(path.join(root, "public/.well-known/security.txt"), "utf8")
    expect(securityTxt).toContain("Contact: mailto:security@alook.ai")
    const expiresMatch = securityTxt.match(/^Expires:\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/m)
    expect(expiresMatch).not.toBeNull()
    const expiresMs = Date.parse(expiresMatch![1]!)
    const nowMs = Date.now()
    expect(expiresMs).toBeGreaterThan(nowMs)
    expect(expiresMs).toBeLessThanOrEqual(nowMs + 365 * 24 * 60 * 60 * 1000)
    expect(securityTxt).toContain("Canonical: https://alook.ai/.well-known/security.txt")
    expect(securityTxt).toContain("Policy: https://alook.ai/security")

    const redirects = readFileSync(path.join(root, "public/_redirects"), "utf8")
    expect(redirects).toContain("/templates /usecases 301")
    expect(redirects).toContain("/templates/* /usecases 301")
    expect(redirects).toContain("/pricing-concept /pricing 301")
    expect(redirects).toContain("/onboarding-preview /c/me/machines?onboarding-preview=1 302")
    expect(redirects).not.toContain("/c/demo")
  })

  it("renders Main raster images directly without the unconfigured optimization endpoint", () => {
    const { props } = getImageProps({
      src: "/landing/people/lin.webp",
      alt: "",
      width: 58,
      height: 58,
      unoptimized: config.images?.unoptimized,
    })
    expect(config.images?.unoptimized).toBe(true)
    expect(props.src).toBe("/landing/people/lin.webp")
    expect(props.srcSet).toBeUndefined()
  })

  it("guards unknown single-segment paths in next dev via afterFiles rewrite without affecting static export", async () => {
    expect(config.output).toBe("export")
    expect(config.rewrites).toBeUndefined()

    const prevEnv = process.env.NODE_ENV
    Object.assign(process.env, { NODE_ENV: "development" })
    vi.resetModules()
    try {
      const devMod = await import("../next.config")
      const devConfig = devMod.default
      expect(devConfig.output).toBeUndefined()
      expect(typeof devConfig.rewrites).toBe("function")
      const rewrites = await devConfig.rewrites!()
      expect(rewrites).toEqual({
        afterFiles: [
          {
            source: "/:segment((?!zh-cn$|zh-tw$|ja$|ko$)[^/]+)",
            destination: "/__alook_not_found/0/404",
          },
        ],
      })
    } finally {
      Object.assign(process.env, { NODE_ENV: prevEnv })
      vi.resetModules()
    }
  })
})

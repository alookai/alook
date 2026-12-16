import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { getImageProps } from "next/image"

import config from "../next.config"
import { matchesWorkerFirst, parseRunWorkerFirstRules } from "./verify-blog-dry-run"

const root = path.resolve(import.meta.dirname, "..")

function matchingHeaders(filename: string, pathname: string, headerName: string): string[] {
  let matches = false
  const values: string[] = []
  const prefix = `${headerName.toLowerCase()}:`
  for (const line of readFileSync(path.join(root, filename), "utf8").split("\n")) {
    if (line.startsWith("/")) {
      const pattern = line.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", ".*")
      matches = new RegExp(`^${pattern}$`).test(pathname)
    } else if (matches && line.trim().toLowerCase().startsWith(prefix)) {
      values.push(line.trim().slice(prefix.length).trim())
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
    ["public/_headers", "/_next/static/css/content-hash.css"],
    ["public/_headers", "/_next/static/media/content-hash.webp"],
    ["public/_headers", "/fonts/ma-shan-zheng/5.3.2/400.css"],
    ["public/_headers", "/fonts/ma-shan-zheng/5.3.2/files/ma-shan-zheng-116-400-normal.woff2"],
    ["blog/public/_headers", "/_next/static/chunks/content-hash.js"],
    ["blog/public/_headers", "/blog-static/_next/static/chunks/content-hash.js"],
  ])("has a single immutable policy for %s %s", (filename, pathname) => {
    expect(matchingPolicies(filename, pathname)).toEqual(["public, max-age=31536000, immutable"])
  })

  it.each([
    ["public/_headers", "/landing/people/lin.webp"],
    ["public/_headers", "/alook.svg"],
    ["public/_headers", "/contact/gus-photo.jpeg"],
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
})

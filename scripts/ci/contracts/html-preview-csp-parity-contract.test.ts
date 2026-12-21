import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { startLocalSlidesCoverServer, startStaticPageServer } from "../../../src/daemon/src/cli/page-local-preview.ts"
import { handleStaticPageHostRequest } from "../../../src/page-host/src/static-host.mjs"
import { buildHtmlPreviewCsp, HTML_PREVIEW_CSP } from "../../../src/shared/src/lib/html-preview-csp.ts"

const REQUIRED_NONE = ["worker-src", "child-src", "form-action", "object-src"] as const
const REQUIRED_SELF_OR_NONE = ["base-uri", "frame-src"] as const
const SELF_OR_NONE = new Set(["'self'", "'none'"])

function parseCsp(surface: string, header: string | null): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const raw of (header ?? "").split(";")) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const name = tokens[0]!.toLowerCase()
    expect(directives.has(name), `${surface}: duplicate CSP directive "${name}" (CSP3 obeys first occurrence)`).toBe(false)
    directives.set(name, tokens.slice(1))
  }
  return directives
}

function assertUntrustedHtmlPreviewCsp(surface: string, header: string | null) {
  expect(header, `${surface}: missing Content-Security-Policy header`).toBeTruthy()
  const directives = parseCsp(surface, header)
  for (const name of REQUIRED_NONE) {
    expect(directives.get(name), `${surface}: expected ${name} 'none'`).toEqual(["'none'"])
  }
  for (const name of REQUIRED_SELF_OR_NONE) {
    const value = directives.get(name)
    expect(value?.length === 1 && SELF_OR_NONE.has(value[0]!), `${surface}: expected ${name} 'self' or 'none', got ${JSON.stringify(value)}`).toBe(true)
  }
}

describe("untrusted HTML preview CSP parity contract", () => {
  it("rejects duplicate CSP directives that would bypass via CSP3 first-occurrence precedence", () => {
    expect(() => assertUntrustedHtmlPreviewCsp("poisoned CSP", `worker-src https://evil.example; ${HTML_PREVIEW_CSP}`))
      .toThrow(/duplicate CSP directive "worker-src"/)
  })

  it("enforces required directives across shared HTML preview CSPs", () => {
    assertUntrustedHtmlPreviewCsp("html-preview-csp.ts HTML_PREVIEW_CSP", HTML_PREVIEW_CSP)
    assertUntrustedHtmlPreviewCsp("html-preview-csp.ts buildHtmlPreviewCsp", buildHtmlPreviewCsp(["https://alook.ai"]))
  })

  it("enforces required directives on page-host static HTML responses", async () => {
    const artifactId = "art_cspparity123"
    const ver = "0123456789ab"
    const objects = new Map([
      [`pages/${artifactId}/manifest.json`, { body: JSON.stringify({ artifactId, ver, type: "page", title: "CSP", fileCount: 1 }), contentType: "application/json" }],
      [`pages/${artifactId}/${ver}/index.html`, { body: "<!doctype html><h1>CSP</h1>", contentType: "text/html; charset=utf-8" }],
    ])
    const serviceKey = "contract-test-page-host-service-key-32bytes"
    const env = {
      PAGES_BUCKET: {
        async get(key: string) {
          const item = objects.get(key)
          return item ? { httpMetadata: { contentType: item.contentType }, body: item.body, async json() { return JSON.parse(item.body) } } : null
        },
      },
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
      ALOOK_WEB_ORIGIN: "https://alook.ai",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_EMBED_ORIGINS: '["https://alook.ai","https://alook.page"]',
    }
    const opened = await handleStaticPageHostRequest(new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "u1", name: "User", role: "editor" }),
    }), env)
    expect(opened.status).toBe(200)
    const { directUrl } = (await opened.json()) as { directUrl: string }
    const htmlRes = await handleStaticPageHostRequest(new Request(directUrl, {
      headers: { referer: "https://alook.ai/", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    }), env)
    expect(htmlRes.status).toBe(200)
    assertUntrustedHtmlPreviewCsp("static-host.mjs HTML response", htmlRes.headers.get("content-security-policy"))
  })

  it("enforces required directives on daemon local preview servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-csp-parity-"))
    try {
      await writeFile(join(dir, "index.html"), "<!doctype html><h1>Local</h1>")
      const checkServer = async (surface: string, started: Promise<{ server: { close: (cb: () => void) => void }; port: number }>) => {
        const { server, port } = await started
        try {
          const res = await fetch(`http://127.0.0.1:${port}/`)
          expect(res.status).toBe(200)
          assertUntrustedHtmlPreviewCsp(surface, res.headers.get("content-security-policy"))
        } finally {
          await new Promise<void>((r) => server.close(() => r()))
        }
      }
      await checkServer("page-local-preview.ts PREVIEW_STATIC_CSP", startStaticPageServer(dir))
      await checkServer("page-local-preview.ts SLIDES_COVER_CSP", startLocalSlidesCoverServer("<!doctype html><h1>Slide</h1>"))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

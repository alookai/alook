import { Buffer } from "node:buffer"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateRawSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { startLocalSlidesCoverServer, startStaticPageServer } from "../../../src/daemon/src/cli/page-local-preview.ts"
import { handleStaticPageHostRequest } from "../../../src/page-host/src/static-host.mjs"
import { buildHtmlPreviewCsp, HTML_PREVIEW_CSP } from "../../../src/shared/src/lib/html-preview-csp.ts"

const REQUIRED_NONE_DIRECTIVES = ["worker-src", "child-src", "form-action", "object-src"] as const
const ALLOWED_BASE_URI_VALUES = new Set(["'self'", "'none'"])

function parseCsp(header: string | null): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const raw of (header ?? "").split(";")) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    directives.set(tokens[0]!.toLowerCase(), tokens.slice(1))
  }
  return directives
}

function assertUntrustedHtmlPreviewCsp(surface: string, header: string | null) {
  expect(header, `${surface}: missing Content-Security-Policy header`).toBeTruthy()
  const directives = parseCsp(header)
  for (const name of REQUIRED_NONE_DIRECTIVES) {
    expect(directives.get(name), `${surface}: expected ${name} 'none'`).toEqual(["'none'"])
  }
  const baseUri = directives.get("base-uri")
  expect(
    baseUri && baseUri.length === 1 && ALLOWED_BASE_URI_VALUES.has(baseUri[0]!),
    `${surface}: expected base-uri 'self' or 'none', got ${JSON.stringify(baseUri)}`,
  ).toBe(true)
}

function makeSingleHtmlZip(html: string): Buffer {
  const nameBuf = Buffer.from("index.html", "utf8")
  const raw = Buffer.from(html, "utf8")
  const packed = deflateRawSync(raw)
  let crc = 0xffffffff
  for (let i = 0; i < raw.length; i += 1) {
    crc ^= raw[i]!
    for (let k = 0; k < 8; k += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1)
  }
  crc = (crc ^ 0xffffffff) >>> 0

  const local = Buffer.alloc(30 + nameBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(1 << 11, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(packed.length, 18)
  local.writeUInt32LE(raw.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(local, 30)

  const central = Buffer.alloc(46 + nameBuf.length)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(1 << 11, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(packed.length, 20)
  central.writeUInt32LE(raw.length, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  nameBuf.copy(central, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(local.length + packed.length, 16)

  return Buffer.concat([local, packed, central, eocd])
}

describe("untrusted HTML preview CSP parity contract", () => {
  it("enforces worker-src/child-src/form-action/object-src/base-uri across shared HTML preview CSPs", () => {
    assertUntrustedHtmlPreviewCsp("html-preview-csp.ts HTML_PREVIEW_CSP", HTML_PREVIEW_CSP)
    assertUntrustedHtmlPreviewCsp(
      "html-preview-csp.ts buildHtmlPreviewCsp",
      buildHtmlPreviewCsp(["https://alook.ai"]),
    )
  })

  it("enforces worker-src/child-src/form-action/object-src/base-uri on page-host static HTML responses", async () => {
    const store = new Map<string, { bytes: Uint8Array; httpMetadata: Record<string, string> }>()
    const bucket = {
      async put(key: string, value: Uint8Array | string | ReadableStream, opts: { httpMetadata?: Record<string, string> } = {}) {
        const bytes = value instanceof Uint8Array
          ? new Uint8Array(value)
          : Buffer.from(typeof value === "string" ? value : await new Response(value).arrayBuffer())
        store.set(key, { bytes, httpMetadata: opts.httpMetadata ?? {} })
      },
      async get(key: string) {
        const entry = store.get(key)
        if (!entry) return null
        return {
          httpMetadata: entry.httpMetadata,
          body: new Uint8Array(entry.bytes),
          async arrayBuffer() {
            return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength)
          },
          async json() {
            return JSON.parse(Buffer.from(entry.bytes).toString("utf8"))
          },
        }
      },
      async delete() {},
      async list() { return { objects: [], truncated: false } },
    }
    const serviceKey = "contract-test-page-host-service-key-32bytes"
    const env = {
      PAGES_BUCKET: bucket,
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
      ALOOK_WEB_ORIGIN: "https://alook.ai",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_EMBED_ORIGINS: '["https://alook.ai","https://alook.page"]',
    }
    const artifactId = "art_cspparity123"
    const imp = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/import/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/zip" },
        body: new Uint8Array(makeSingleHtmlZip("<!doctype html><h1>CSP</h1>")),
      }),
      env,
    )
    expect(imp.status).toBe(200)
    const opened = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${artifactId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
        body: JSON.stringify({ subject: "u1", name: "User", role: "editor" }),
      }),
      env,
    )
    expect(opened.status).toBe(200)
    const { directUrl } = (await opened.json()) as { directUrl: string }
    const htmlRes = await handleStaticPageHostRequest(
      new Request(directUrl, {
        headers: { referer: "https://alook.ai/", "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      }),
      env,
    )
    expect(htmlRes.status).toBe(200)
    assertUntrustedHtmlPreviewCsp("static-host.mjs HTML response", htmlRes.headers.get("content-security-policy"))
  })

  it("enforces worker-src/child-src/form-action/object-src/base-uri on daemon local page and slides preview servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "alook-csp-parity-"))
    try {
      await writeFile(join(dir, "index.html"), "<!doctype html><h1>Local</h1>")
      const staticSrv = await startStaticPageServer(dir)
      try {
        const res = await fetch(`http://127.0.0.1:${staticSrv.port}/`)
        expect(res.status).toBe(200)
        assertUntrustedHtmlPreviewCsp("page-local-preview.ts PREVIEW_STATIC_CSP", res.headers.get("content-security-policy"))
      } finally {
        await new Promise<void>((r) => staticSrv.server.close(() => r()))
      }

      const slidesSrv = await startLocalSlidesCoverServer("<!doctype html><h1>Slide</h1>")
      try {
        const res = await fetch(`http://127.0.0.1:${slidesSrv.port}/`)
        expect(res.status).toBe(200)
        assertUntrustedHtmlPreviewCsp("page-local-preview.ts SLIDES_COVER_CSP", res.headers.get("content-security-policy"))
      } finally {
        await new Promise<void>((r) => slidesSrv.server.close(() => r()))
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

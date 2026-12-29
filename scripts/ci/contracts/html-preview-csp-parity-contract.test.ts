import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { startLocalSlidesCoverServer, startStaticPageServer } from "../../../src/daemon/src/cli/page-local-preview.ts"
import { handleStaticPageHostRequest } from "../../../src/page-host/src/static-host.mjs"
import {
  computeHtmlPreviewSandboxVersion,
  serveHtmlPreviewSandboxShell,
} from "../../../src/shared/src/lib/html-attachment-preview.ts"
import { buildHtmlPreviewCsp, HTML_PREVIEW_CSP } from "../../../src/shared/src/lib/html-preview-csp.ts"
import { HTML_PREVIEW_SANDBOX_VERSION } from "../../../src/shared/src/lib/html-preview-rules.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const REQUIRED_NONE = ["worker-src", "child-src", "form-action", "object-src"] as const
const REQUIRED_SELF_OR_NONE = ["base-uri", "frame-src"] as const
const SELF_OR_NONE = new Set(["'self'", "'none'"])
const ALLOWED_SHADOW_CSS_VAR_RE = /^--alook-[a-z0-9-]+$/i
const CSS_VAR_CALL_RE = /\bvar\(\s*(--[^\s,)]+)/gi
const CSP_DIRECTIVE_TOKEN_RE = new RegExp(
  `\\b(?:${[
    "default-src",
    "script-src(?:-elem|-attr)?",
    "style-src(?:-elem|-attr)?",
    "frame-ancestors",
    "worker-src",
    "child-src",
    "form-action",
    "object-src",
    "base-uri",
    "frame-src",
    "connect-src",
    "img-src",
    "font-src",
    "media-src",
    "sandbox",
  ].join("|")})\\b`,
  "i",
)

function parseCsp(surface: string, header: string | null): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const raw of (header ?? "").split(";")) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const name = tokens[0]!.toLowerCase()
    expect(
      directives.has(name),
      `${surface}: duplicate CSP directive "${name}" (CSP3 obeys first occurrence)`,
    ).toBe(false)
    directives.set(name, tokens.slice(1))
  }
  return directives
}

function assertNoDuplicateCspDirectives(surface: string, header: string) {
  const policies = header.split(",").map((policy) => policy.trim()).filter(Boolean)
  for (const [index, policy] of policies.entries()) {
    parseCsp(`${surface} (policy #${index + 1})`, policy)
  }
}

function findForbiddenShadowDomCssVars(source: string): string[] {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "")
  const forbidden: string[] = []
  for (const match of withoutComments.matchAll(CSS_VAR_CALL_RE)) {
    const name = match[1]!
    if (!ALLOWED_SHADOW_CSS_VAR_RE.test(name)) {
      forbidden.push(name)
    }
  }
  return forbidden
}

function discoverInjectedShadowPreviewFiles(): string[] {
  const files = new Set<string>()
  const sharedLibDir = resolve(REPO_ROOT, "src/shared/src/lib")
  for (const name of readdirSync(sharedLibDir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
    const rel = `src/shared/src/lib/${name}`
    const source = readFileSync(resolve(REPO_ROOT, rel), "utf8")
    if (/^html-preview.*-script\.ts$/.test(name) || source.includes("attachShadow")) {
      files.add(rel)
    }
  }
  const tauriSrcDir = resolve(REPO_ROOT, "src/desktop/src-tauri/src")
  for (const name of readdirSync(tauriSrcDir)) {
    if (!/^local_preview.*\.rs$/.test(name) || name.endsWith("_tests.rs")) continue
    const rel = `src/desktop/src-tauri/src/${name}`
    const source = readFileSync(resolve(REPO_ROOT, rel), "utf8")
    if (name === "local_preview_proxy.rs" || source.includes("attachShadow") || source.includes("ANNOTATE_CSS")) {
      files.add(rel)
    }
  }
  return [...files].sort()
}

function extractRustStringLiterals(source: string): string[] {
  const literals: string[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2)
      i = nl < 0 ? source.length : nl + 1
      continue
    }
    if (ch === "/" && next === "*") {
      let depth = 1
      i += 2
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      continue
    }
    if ((ch === "r" || (ch === "b" && next === "r")) && (source[i + 1] === "#" || source[i + 1] === '"'
      || (ch === "b" && (source[i + 2] === "#" || source[i + 2] === '"')))) {
      let j = ch === "b" ? i + 2 : i + 1
      let hashes = 0
      while (source[j] === "#") {
        hashes += 1
        j += 1
      }
      if (source[j] === '"') {
        const start = j + 1
        const closing = `"${"#".repeat(hashes)}`
        const end = source.indexOf(closing, start)
        if (end >= 0) {
          literals.push(source.slice(start, end))
          i = end + closing.length
          continue
        }
      }
    }
    if (ch === '"') {
      let j = i + 1
      let buf = ""
      while (j < source.length && source[j] !== '"') {
        if (source[j] === "\\" && j + 1 < source.length) {
          buf += source[j + 1] === "\n" ? "" : source[j + 1]!
          j += 2
        } else {
          buf += source[j]!
          j += 1
        }
      }
      literals.push(buf)
      i = j + 1
      continue
    }
    i += 1
  }
  return literals
}

function extractBraceBlock(source: string, anchor: string): string {
  const idx = source.indexOf(anchor)
  expect(idx, `missing anchor "${anchor}"`).toBeGreaterThanOrEqual(0)
  const open = source.indexOf("{", idx)
  expect(open, `missing opening brace for "${anchor}"`).toBeGreaterThanOrEqual(0)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1
    else if (source[i] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  throw new Error(`unterminated brace block for "${anchor}"`)
}

function assertUntrustedHtmlPreviewCsp(surface: string, header: string | null) {
  expect(header, `${surface}: missing Content-Security-Policy header`).toBeTruthy()
  const directives = parseCsp(surface, header)
  for (const name of REQUIRED_NONE) {
    expect(directives.get(name), `${surface}: expected ${name} 'none'`).toEqual(["'none'"])
  }
  for (const name of REQUIRED_SELF_OR_NONE) {
    const value = directives.get(name)
    expect(
      value?.length === 1 && SELF_OR_NONE.has(value[0]!),
      `${surface}: expected ${name} 'self' or 'none', got ${JSON.stringify(value)}`,
    ).toBe(true)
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

  it("forbids non---alook-* CSS custom properties in Shadow DOM preview scripts to prevent IACVT", () => {
    expect(findForbiddenShadowDomCssVars("border:2px solid var(--primary,#2563eb)")).toEqual(["--primary"])
    expect(
      findForbiddenShadowDomCssVars("color:var(--alook-accent, var(/* c */ --background))"),
    ).toEqual(["--background"])
    expect(findForbiddenShadowDomCssVars("border:2px solid var(--alook-annotate-accent,#2563eb)")).toEqual([])

    const files = discoverInjectedShadowPreviewFiles()
    expect(files).toEqual(
      expect.arrayContaining([
        "src/shared/src/lib/html-preview-annotate-script.ts",
        "src/desktop/src-tauri/src/local_preview_proxy.rs",
      ]),
    )

    let alookVarMatches = 0
    for (const rel of files) {
      const source = readFileSync(resolve(REPO_ROOT, rel), "utf8")
      const forbidden = findForbiddenShadowDomCssVars(source)
      expect(
        forbidden,
        `${rel}: Shadow DOM injected CSS must only reference var(--alook-*) to prevent host bare-HSL IACVT`,
      ).toEqual([])
      for (const match of source.matchAll(CSS_VAR_CALL_RE)) {
        if (ALLOWED_SHADOW_CSS_VAR_RE.test(match[1]!)) alookVarMatches += 1
      }
    }
    expect(alookVarMatches).toBeGreaterThan(0)
  })

  it("enforces fail-closed /_sandbox immutable Cache-Control only on exact ?v=HTML_PREVIEW_SANDBOX_VERSION", () => {
    expect(HTML_PREVIEW_SANDBOX_VERSION).toBe(computeHtmlPreviewSandboxVersion())
    const iframeHeaders = new Headers({
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
    })

    for (const method of ["GET", "HEAD"] as const) {
      const exactRes = serveHtmlPreviewSandboxShell(
        { method, headers: iframeHeaders },
        { frameAncestors: ["https://alook.ai"], requestedVersion: HTML_PREVIEW_SANDBOX_VERSION },
      )
      expect(exactRes.status).toBe(200)
      const exactCc = exactRes.headers.get("cache-control") ?? ""
      expect(exactCc, `${method} exact ?v=`).toMatch(/\bprivate\b/i)
      expect(exactCc, `${method} exact ?v=`).toMatch(/\bimmutable\b/i)
      expect(exactCc, `${method} exact ?v=`).not.toMatch(/\bpublic\b/i)
      assertUntrustedHtmlPreviewCsp(
        `/_sandbox ${method} exact ?v=`,
        exactRes.headers.get("content-security-policy"),
      )

      const rejectedVersions: ReadonlyArray<string | null | undefined> = [
        undefined,
        null,
        "",
        "stale-version",
        `${HTML_PREVIEW_SANDBOX_VERSION}x`,
        `${HTML_PREVIEW_SANDBOX_VERSION} `,
        ` ${HTML_PREVIEW_SANDBOX_VERSION}`,
        HTML_PREVIEW_SANDBOX_VERSION.toUpperCase(),
      ]
      for (const badVersion of rejectedVersions) {
        const res = serveHtmlPreviewSandboxShell(
          { method, headers: iframeHeaders },
          { frameAncestors: ["https://alook.ai"], requestedVersion: badVersion },
        )
        expect(res.status).toBe(200)
        const cc = res.headers.get("cache-control") ?? ""
        expect(cc, `${method} rejected ?v=${JSON.stringify(badVersion)}`).not.toMatch(/\bimmutable\b/i)
        expect(cc, `${method} rejected ?v=${JSON.stringify(badVersion)}`).not.toMatch(/\bpublic\b/i)
        expect(cc, `${method} rejected ?v=${JSON.stringify(badVersion)}`).toMatch(/\bprivate\b/i)
        expect(cc, `${method} rejected ?v=${JSON.stringify(badVersion)}`).toMatch(
          /\b(?:must-revalidate|no-store|no-cache)\b/i,
        )
      }
    }

    const tokenService = readFileSync(resolve(REPO_ROOT, "src/api/src/services/html-preview-token.ts"), "utf8")
    const sandboxBranch = extractBraceBlock(tokenService, 'if (url.pathname === "/_sandbox")')
    expect(sandboxBranch).toContain("serveHtmlPreviewSandboxShell(")
    expect(sandboxBranch).toContain('requestedVersion: url.searchParams.get("v")')
    expect(sandboxBranch).not.toMatch(/\bimmutable\b/i)
    expect(sandboxBranch).not.toMatch(/cache-control/i)

    const apiReexport = readFileSync(
      resolve(REPO_ROOT, "src/api/src/services/html-attachment-preview.ts"),
      "utf8",
    )
    expect(apiReexport).toContain("serveHtmlPreviewSandboxShell")
    expect(apiReexport).toContain('"@alook/shared/html-attachment-preview"')

    const webHeaders = readFileSync(resolve(REPO_ROOT, "src/web/public/_headers"), "utf8").replace(/\r\n/g, "\n")
    let currentRoute: string | null = null
    for (const line of webHeaders.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (!line.startsWith(" ") && !line.startsWith("\t")) {
        currentRoute = trimmed
        continue
      }
      if (currentRoute && (currentRoute === "/*" || currentRoute.startsWith("/_sandbox"))) {
        expect(
          trimmed,
          `src/web/public/_headers route "${currentRoute}" must not set immutable on /_sandbox`,
        ).not.toMatch(/\bimmutable\b/i)
      }
    }
  })

  it("enforces zero duplicate CSP3 directives and shared script parity in Rust loopback proxy", () => {
    const tauriSrcDir = resolve(REPO_ROOT, "src/desktop/src-tauri/src")
    const localPreviewFiles = readdirSync(tauriSrcDir)
      .filter((name) => /^local_preview.*\.rs$/.test(name))
      .sort()
    expect(localPreviewFiles).toEqual(
      expect.arrayContaining([
        "local_preview_http.rs",
        "local_preview_proxy.rs",
        "local_preview_proxy_tests.rs",
      ]),
    )

    const prodFiles = localPreviewFiles.filter((name) => !name.endsWith("_tests.rs"))
    let cspRouteSites = 0
    let frameAncestorsAppendSites = 0
    for (const name of prodFiles) {
      const source = readFileSync(resolve(tauriSrcDir, name), "utf8")
      for (const literal of extractRustStringLiterals(source)) {
        if (literal.includes(";") && CSP_DIRECTIVE_TOKEN_RE.test(literal)) {
          assertNoDuplicateCspDirectives(`${name} literal`, literal)
        }
      }
      const noComments = source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "")
      const cspMatches = [...noComments.matchAll(/content[-_]security[-_]policy/gi)]
      if (name === "local_preview_http.rs") {
        expect(cspMatches.length).toBe(2)
        if (/\"content-security-policy\"\s*=>[\s\S]*?rewrite_csp_header/.test(noComments)) {
          cspRouteSites += 1
        }
        if (/headers\.append\(\s*header::CONTENT_SECURITY_POLICY\s*,\s*fa\s*\)/.test(noComments)) {
          frameAncestorsAppendSites += 1
        }
      } else {
        expect(
          cspMatches,
          `${name}: unexpected CSP header manipulation outside local_preview_http.rs`,
        ).toEqual([])
      }
    }
    expect(cspRouteSites).toBe(1)
    expect(frameAncestorsAppendSites).toBe(1)

    const httpSource = readFileSync(resolve(tauriSrcDir, "local_preview_http.rs"), "utf8")
    const rewriteFn = extractBraceBlock(httpSource, "fn rewrite_csp_header(")
    expect(rewriteFn).toContain("HashSet::new()")
    expect(rewriteFn).toContain("to_ascii_lowercase()")
    expect(rewriteFn).toContain('low == "frame-ancestors"')
    expect(rewriteFn).toContain("!seen.insert(")
    expect(rewriteFn).toContain('"script-src" | "script-src-elem"')
    expect(rewriteFn).toContain('"style-src" | "style-src-elem" | "style-src-attr"')
    expect(rewriteFn).toContain('(false, false) => Some("style-src")')
    expect(rewriteFn).toContain('(false, true) => Some("style-src-elem")')
    expect(rewriteFn).toContain('(true, false) => Some("style-src-attr")')
    expect(rewriteFn).toContain("(true, true) => None")

    const ensureFn = extractBraceBlock(httpSource, "fn ensure_csp(")
    expect(ensureFn).toContain("\"'none'\"")
    expect(ensureFn).toContain("\"'strict-dynamic'\"")
    expect(ensureFn).toContain("is_csp_nh(")

    const proxySource = readFileSync(resolve(tauriSrcDir, "local_preview_proxy.rs"), "utf8")
    const annotateSource = readFileSync(
      resolve(REPO_ROOT, "src/shared/src/lib/html-preview-annotate-script.ts"),
      "utf8",
    )
    expect(proxySource).toContain('include_str!("../../../shared/src/lib/html-preview-annotate-script.ts")')
    for (const marker of ["// @alook-annotate-script-start", "// @alook-annotate-script-end"]) {
      expect(proxySource).toContain(marker)
      expect(annotateSource).toContain(marker)
    }

    const proxyTestsSource = readFileSync(resolve(tauriSrcDir, "local_preview_proxy_tests.rs"), "utf8")
    expect(proxyTestsSource).toContain(`rewrite_csp_header("default-src 'none'; default-src 'self'")`)
    expect(proxyTestsSource).toContain(`matches("default-src").count() == 1`)
    expect(proxyTestsSource).toContain(`rewrite_csp_header("frame-ancestors 'none'")`)
    expect(HTML_PREVIEW_SANDBOX_VERSION).toBe(computeHtmlPreviewSandboxVersion())
  })
})

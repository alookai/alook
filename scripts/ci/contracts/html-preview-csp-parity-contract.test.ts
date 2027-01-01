import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import vm from "node:vm"
import { describe, expect, it } from "vitest"
import {
  startLocalLivePreview,
  startLocalSlidesCoverServer,
} from "../../../src/daemon/src/cli/page-local-preview.ts"
import { handleStaticPageHostRequest } from "../../../src/page-host/src/static-host.mjs"
import {
  computeHtmlPreviewSandboxVersion,
  serveHtmlPreviewSandboxShell,
} from "../../../src/shared/src/lib/html-attachment-preview.ts"
import { HTML_PREVIEW_ANNOTATE_SCRIPT } from "../../../src/shared/src/lib/html-preview-annotate-script.ts"
import { buildHtmlPreviewCsp, HTML_PREVIEW_CSP } from "../../../src/shared/src/lib/html-preview-csp.ts"
import { HTML_PREVIEW_SANDBOX_VERSION } from "../../../src/shared/src/lib/html-preview-rules.ts"
import { collectMatchingFiles, escapeRegExp } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const REQUIRED_NONE = ["worker-src", "child-src", "form-action", "object-src"] as const
const REQUIRED_SELF_OR_NONE = ["base-uri", "frame-src"] as const
const SELF_OR_NONE = new Set(["'self'", "'none'"])
const ALLOWED_SHADOW_CSS_VAR_RE = /^--alook-[a-z0-9-]+$/
const CSS_VAR_CALL_RE = /\bvar\(\s*([^,)]+)/gi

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

function findForbiddenCssVars(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const forbidden = new Set<string>()
  for (const match of withoutComments.matchAll(CSS_VAR_CALL_RE)) {
    const token = match[1]!.trim()
    if (!ALLOWED_SHADOW_CSS_VAR_RE.test(token)) forbidden.add(token)
  }
  return [...forbidden]
}

function executeAnnotateShadowCss(scriptBody: string): { css: string; picked: number; pinsRendered: number } {
  type FakeNode = {
    tagName: string
    className: string
    textContent: string
    innerHTML: string
    inlineCss: string[]
    children: FakeNode[]
  }
  const shadowRoots: FakeNode[] = []
  const listeners = new Map<string, Array<(ev: unknown) => void>>()
  const rafQueue: Array<() => void> = []
  const sent: string[] = []
  const noop = () => {}
  const empty = () => ""
  const makeNode = (tag: string): FakeNode & Record<string, unknown> => {
    const inlineCss: string[] = []
    const styleTarget: Record<string | symbol, unknown> = {
      setProperty(_name: string, val: unknown) {
        if (typeof val === "string") inlineCss.push(val)
      },
      getPropertyValue: empty,
      getPropertyPriority: empty,
      removeProperty: noop,
    }
    const style = new Proxy(styleTarget, {
      set(target, prop, val) {
        if (typeof val === "string") inlineCss.push(val)
        target[prop] = val
        return true
      },
    })
    const node: FakeNode & Record<string, unknown> = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      inlineCss,
      children: [],
      style,
      setAttribute(name: string, val: unknown) {
        if (name.toLowerCase() === "style" && typeof val === "string") inlineCss.push(val)
      },
      removeAttribute: noop,
      append(...items: FakeNode[]) {
        node.children.push(...items)
      },
      appendChild(item: FakeNode) {
        node.children.push(item)
        return item
      },
      remove: noop,
      attachShadow() {
        const root = makeNode("#shadow-root")
        shadowRoots.push(root)
        return root
      },
    }
    return node
  }
  const rootEl = Object.assign(makeNode("html"), { clientWidth: 800, clientHeight: 600 })
  const bodyEl = makeNode("body")
  const mockTarget = Object.assign(makeNode("button"), {
    id: "target-btn",
    isConnected: true,
    parentElement: bodyEl,
    classList: [],
    textContent: "Save",
    closest: () => null,
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 }),
  })
  const flushRafs = () => {
    while (rafQueue.length > 0) rafQueue.shift()!()
  }
  const emit = (type: string, ev: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(ev)
  }
  const ctx: Record<string, unknown> = {
    document: {
      documentElement: rootEl,
      body: bodyEl,
      createElement: makeNode,
      elementFromPoint: () => mockTarget,
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn])
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn))
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb)
      return rafQueue.length
    },
    cancelAnimationFrame: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
  }
  ctx.window = ctx
  const css: string[] = []
  let pinsRendered = 0
  const collectAll = () => {
    const visited = new Set<FakeNode>()
    const collect = (node: FakeNode) => {
      if (visited.has(node)) return
      visited.add(node)
      if (node.className === "hl") pinsRendered += 1
      if (node.tagName === "STYLE" && typeof node.textContent === "string" && node.textContent) {
        css.push(node.textContent)
      }
      if (typeof node.innerHTML === "string" && node.innerHTML) css.push(node.innerHTML)
      css.push(...node.inlineCss)
      for (const child of node.children) collect(child)
    }
    collect(rootEl)
    for (const root of shadowRoots) collect(root)
  }
  const driver = {
    send(type: string) {
      sent.push(type)
    },
    drive(setMode: (on: boolean) => void, setPins: (ids: number[], activeId: number | null) => void) {
      setMode(true)
      emit("pointermove", { clientX: 40, clientY: 40 })
      flushRafs()
      emit("click", { button: 0, clientX: 40, clientY: 40, preventDefault: noop, stopImmediatePropagation: noop })
      setPins([1], 1)
      flushRafs()
      collectAll()
      setMode(false)
      flushRafs()
      collectAll()
    },
  }
  ctx.__driver = driver
  vm.runInNewContext(
    `(() => {\nconst send = __driver.send;\n${scriptBody}\n__driver.drive(setAnnotateMode, setAnnotatePins);\n})()`,
    ctx,
  )
  return { css: css.join("\n"), picked: sent.filter((t) => t === "alook-html-annotate-pick").length, pinsRendered }
}

function headersRouteMatchesSandbox(rawRoute: string): boolean {
  const pathPattern = rawRoute.replace(/^https?:\/\/[^/]+/i, "")
  const regexSource = pathPattern
    .split("/")
    .map((seg) => seg
      .split(/(\*|:[A-Za-z_][A-Za-z0-9_]*)/)
      .map((part) => (part === "*" ? ".*" : part.startsWith(":") ? "[^/]+" : escapeRegExp(part)))
      .join(""))
    .join("/")
  return new RegExp(`^${regexSource}$`).test("/_sandbox")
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
      const checkServer = async (
        surface: string,
        started: Promise<{ server: { close: (cb: () => void) => void }; port: number; close?: () => Promise<void> }>,
      ) => {
        const { server, port, close } = await started
        try {
          const res = await fetch(`http://127.0.0.1:${port}/`)
          expect(res.status).toBe(200)
          assertUntrustedHtmlPreviewCsp(surface, res.headers.get("content-security-policy"))
        } finally {
          if (close) await close()
          else await new Promise<void>((r) => server.close(() => r()))
        }
      }
      await checkServer("page-local-preview.ts startLocalLivePreview", startLocalLivePreview(dir, 1))
      await checkServer("page-local-preview.ts SLIDES_COVER_CSP", startLocalSlidesCoverServer("<!doctype html><h1>Slide</h1>"))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("executes Shadow DOM overlay script to forbid non---alook-* CSS vars and tracks attachShadow files", () => {
    expect(findForbiddenCssVars("border:2px solid var(--primary,#2563eb)")).toEqual(["--primary"])
    expect(findForbiddenCssVars("border:2px solid var(\\2d\\2d primary,#2563eb)")).toEqual(["\\2d\\2d primary"])
    expect(findForbiddenCssVars("color:var(--alook-accent, var(/* c */ --background))")).toEqual(["--background"])
    expect(findForbiddenCssVars("border:2px solid var(--alook-annotate-accent,#2563eb)")).toEqual([])

    const run = executeAnnotateShadowCss(HTML_PREVIEW_ANNOTATE_SCRIPT)
    expect(run.picked).toBe(1)
    expect(run.pinsRendered).toBeGreaterThan(0)
    expect(run.css.length).toBeGreaterThan(0)
    expect(
      findForbiddenCssVars(run.css),
      "Shadow DOM injected CSS must only reference var(--alook-*) to prevent host bare-HSL IACVT",
    ).toEqual([])
    expect([...run.css.matchAll(CSS_VAR_CALL_RE)].length).toBeGreaterThan(0)

    const hoverInjected = HTML_PREVIEW_ANNOTATE_SCRIPT.replace(
      'hoverBox.style.display = "block";',
      'hoverBox.style.borderColor = "var(--primary)"; hoverBox.style.display = "block";',
    )
    expect(hoverInjected).not.toBe(HTML_PREVIEW_ANNOTATE_SCRIPT)
    expect(findForbiddenCssVars(executeAnnotateShadowCss(hoverInjected).css)).toEqual(["--primary"])

    const cursorInjected = HTML_PREVIEW_ANNOTATE_SCRIPT.replace(
      "cursor:crosshair!important",
      "outline-color:var(--ring)!important;cursor:crosshair!important",
    )
    expect(cursorInjected).not.toBe(HTML_PREVIEW_ANNOTATE_SCRIPT)
    expect(findForbiddenCssVars(executeAnnotateShadowCss(cursorInjected).css)).toEqual(["--ring"])

    const attachShadowFiles = [
      ...collectMatchingFiles(
        REPO_ROOT,
        resolve(REPO_ROOT, "src/shared/src/lib"),
        (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"),
      ),
      ...collectMatchingFiles(
        REPO_ROOT,
        resolve(REPO_ROOT, "src/desktop/src-tauri/src"),
        (rel) => rel.endsWith(".rs") && !rel.endsWith("_tests.rs"),
      ),
    ]
      .filter((rel) => readFileSync(resolve(REPO_ROOT, rel), "utf8").includes("attachShadow"))
      .sort()
    expect(attachShadowFiles).toEqual(["src/shared/src/lib/html-preview-annotate-script.ts"])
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

      const upperVersion = HTML_PREVIEW_SANDBOX_VERSION.toUpperCase()
      const rejected: ReadonlyArray<string | null | undefined> = [
        undefined, null, "", "stale-version", `${HTML_PREVIEW_SANDBOX_VERSION}x`,
        `${HTML_PREVIEW_SANDBOX_VERSION} `, ` ${HTML_PREVIEW_SANDBOX_VERSION}`,
        ...(upperVersion !== HTML_PREVIEW_SANDBOX_VERSION ? [upperVersion] : []),
      ]
      for (const badVersion of rejected) {
        const res = serveHtmlPreviewSandboxShell(
          { method, headers: iframeHeaders },
          { frameAncestors: ["https://alook.ai"], requestedVersion: badVersion },
        )
        expect(res.status).toBe(200)
        const cc = res.headers.get("cache-control") ?? ""
        const label = `${method} rejected ?v=${JSON.stringify(badVersion)}`
        expect(cc, label).not.toMatch(/\b(?:immutable|public)\b/i)
        expect(cc, label).toMatch(/\bprivate\b/i)
        expect(cc, label).toMatch(/\b(?:must-revalidate|no-store|no-cache)\b/i)
      }
    }

    const tokenService = readFileSync(resolve(REPO_ROOT, "src/api/src/services/html-preview-token.ts"), "utf8")
    const sandboxRouteRe = new RegExp(
      [
        'if\\s*\\(\\s*url\\.pathname\\s*===\\s*"/_sandbox"\\s*\\)\\s*\\{',
        "serveHtmlPreviewSandboxShell\\(",
        'requestedVersion:\\s*url\\.searchParams\\.get\\("v"\\)',
      ].join("[\\s\\S]*?"),
    )
    expect(tokenService).toMatch(sandboxRouteRe)
    const apiReexport = readFileSync(
      resolve(REPO_ROOT, "src/api/src/services/html-attachment-preview.ts"),
      "utf8",
    )
    expect(apiReexport).toContain("serveHtmlPreviewSandboxShell")
    expect(apiReexport).toContain('"@alook/shared/html-attachment-preview"')

    const matchedRoutes = [
      "/*", "/_*", "/_:slug", "/:slug", "/_sandbox", "/_sandbox*", "https://preview.alook.page/_sandbox",
    ]
    for (const pat of matchedRoutes) {
      expect(headersRouteMatchesSandbox(pat), pat).toBe(true)
    }
    for (const pat of ["/_next/static/*", "/fonts/*", "/*.md", "/:slug.md", "/c"]) {
      expect(headersRouteMatchesSandbox(pat), pat).toBe(false)
    }
    const webHeaders = readFileSync(resolve(REPO_ROOT, "src/web/public/_headers"), "utf8").replace(/\r\n/g, "\n")
    let currentRoute: string | null = null
    for (const line of webHeaders.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (!line.startsWith(" ") && !line.startsWith("\t")) {
        currentRoute = trimmed
        continue
      }
      if (currentRoute && headersRouteMatchesSandbox(currentRoute)) {
        const label = `_headers "${currentRoute}"`
        expect(trimmed, label).not.toMatch(/^(?:cloudflare-)?cdn-cache-control\s*:/i)
        if (/^cache-control\s*:/i.test(trimmed)) {
          expect(trimmed, label).not.toMatch(/\b(?:immutable|public|s-maxage)\b/i)
          expect(trimmed, label).toMatch(/\b(?:private|no-store)\b/i)
          expect(trimmed, label).toMatch(/\b(?:must-revalidate|no-store|no-cache)\b/i)
        }
      }
    }
  })

  it("keeps Rust loopback proxy single-sourced on shared annotate script markers", () => {
    const proxySource = readFileSync(
      resolve(REPO_ROOT, "src/desktop/src-tauri/src/local_preview_proxy.rs"),
      "utf8",
    )
    const annotateSource = readFileSync(
      resolve(REPO_ROOT, "src/shared/src/lib/html-preview-annotate-script.ts"),
      "utf8",
    )
    expect(proxySource).toContain('include_str!("../../../shared/src/lib/html-preview-annotate-script.ts")')
    for (const marker of ["// @alook-annotate-script-start", "// @alook-annotate-script-end"]) {
      expect(proxySource).toContain(marker)
      expect(annotateSource).toContain(marker)
    }
  })
})

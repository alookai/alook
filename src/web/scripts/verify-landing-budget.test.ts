import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  LOCALIZED_PUBLIC_LOCALES,
  WAVE1_LOCALIZED_PATHS,
  toBcp47LangTag,
  toLocaleUrlSegment,
} from "../src/lib/i18n/public-routes"
import {
  LANDING_BUILD_BUDGET,
  PRICING_PARAGLIDE_CANARY,
  assertLandingBuildBudget,
  measureLandingBuildOutput,
  verifyLandingBudget,
  verifyLocalizedLandingHtmlBudgets,
} from "./verify-landing-budget"

const tempDirs: string[] = []

function createMockNextDir(args: {
  html: string
  chunks?: Record<string, string>
}): string {
  const dir = mkdtempSync(join(tmpdir(), "landing-budget-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "server/app"), { recursive: true })
  mkdirSync(join(dir, "static/chunks"), { recursive: true })
  writeFileSync(join(dir, "server/app/index.html"), args.html, "utf8")
  for (const [name, body] of Object.entries(args.chunks ?? {})) {
    writeFileSync(join(dir, "static/chunks", name), body, "utf8")
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const CLEAN_LCP_PICTURE = `<picture><source media="(prefers-color-scheme: dark)" srcSet="/landing/typewriter-workspace-dark.webp"/><img src="/landing/typewriter-workspace.webp" fetchPriority="high" alt=""/></picture>`

describe("verify-landing-budget", () => {
  it("passes for a clean prerendered landing page within budget", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
      </head><body><main>${CLEAN_LCP_PICTURE}</main><script src="/_next/static/chunks/main.js"></script></body></html>`,
      chunks: {
        "app.css": "body{margin:0}",
        "main.js": "console.log('ok')",
      },
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(metrics.jsChunkCount).toBe(1)
    expect(metrics.cssFileCount).toBe(1)
    expect(metrics.hasSsrDemoIframe).toBe(false)
    expect(metrics.hasSsrLcpPicture).toBe(true)
    expect(metrics.forbiddenHtmlHits).toEqual([])
    expect(() => assertLandingBuildBudget(metrics)).not.toThrow()
  })

  it("rejects below-fold usecase comic, unconditional light Hero preload, footer /alook.svg, and third-party GTM preloads hoisted into <head>", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="preload" href="/landing/typewriter-workspace.webp" as="image" fetchPriority="high"/>
        <link rel="preload" as="image" href="/usecases/team-bots-daily-updates/hero-20261117-comic.webp"/>
        <link rel="preload" as="image" href="/alook.svg"/>
        <link rel="preload" as="script" href="https://www.googletagmanager.com/gtm.js?id=GTM-56VHCCQZ"/>
      </head><body>${CLEAN_LCP_PICTURE}</body></html>`,
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() => assertLandingBuildBudget(metrics)).toThrow(
      /Forbidden below-fold <head> preload[\s\S]*\/landing\/typewriter-workspace\.webp[\s\S]*\/alook\.svg[\s\S]*googletagmanager\.com/,
    )
  })

  it("rejects missing Hero LCP <picture>, eager SSR /demo iframe, and public /fonts/zhi-mang-xing/ leak", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head><link rel="stylesheet" href="/fonts/zhi-mang-xing/6.0.1/400.css"/></head><body><iframe src="/demo"></iframe></body></html>`,
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() => assertLandingBuildBudget(metrics)).toThrow(
      /SSR HTML eagerly mounts <iframe src="\/demo">[\s\S]*missing the single-image Hero LCP <picture>[\s\S]*\/fonts\/zhi-mang-xing\//,
    )
  })

  it("rejects oversized initial JS or CSS bundles", () => {
    const nextDir = createMockNextDir({
      html: `<!doctype html><html><head>
        <link rel="stylesheet" href="/_next/static/chunks/big.css"/>
      </head><body>${CLEAN_LCP_PICTURE}<script src="/_next/static/chunks/big.js"></script></body></html>`,
      chunks: {
        "big.css": "a".repeat(200),
        "big.js": "b".repeat(400),
      },
    })

    const metrics = measureLandingBuildOutput(nextDir)
    expect(() =>
      assertLandingBuildBudget(metrics, {
        ...LANDING_BUILD_BUDGET,
        maxJsRawBytes: 100,
        maxCssRawBytes: 100,
      }),
    ).toThrow(/Initial JS raw size[\s\S]*Initial CSS raw size/)
  })

  it("enforces /download, /pricing, /sign-in client-reference manifest, optional /security, and /tools budgets and blocks vendor leaks", () => {
    const webRoot = mkdtempSync(join(tmpdir(), "public-routes-budget-"))
    tempDirs.push(webRoot)
    const nextDir = join(webRoot, ".next")
    mkdirSync(join(nextDir, "server/app/(auth)/sign-in"), { recursive: true })
    mkdirSync(join(nextDir, "server/app/agents"), { recursive: true })
    mkdirSync(join(nextDir, "static/chunks"), { recursive: true })
    const homeHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body>${CLEAN_LCP_PICTURE}<script src="/_next/static/chunks/main.js"></script></body></html>`
    const agentsHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body><main>Agents</main><script src="/_next/static/chunks/agents.js"></script></body></html>`
    const downloadHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body><main>Download</main><script src="/_next/static/chunks/download.js"></script></body></html>`
    const toolsHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body><main>Tools</main><script src="/_next/static/chunks/tools.js"></script></body></html>`
    const pricingHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body><main>${PRICING_PARAGLIDE_CANARY}</main><script src="/_next/static/chunks/main.js"></script></body></html>`
    writeFileSync(join(nextDir, "server/app/index.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents.html"), agentsHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents/claude-code.html"), agentsHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/download.html"), downloadHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/pricing.html"), pricingHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/security.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/tools.html"), toolsHtml, "utf8")
    writeFileSync(
      join(nextDir, "server/app/(auth)/sign-in/page_client-reference-manifest.js"),
      `globalThis.__RSC_MANIFEST={"/sign-in":["static/chunks/sign-in.js","static/chunks/app.css"]}`,
      "utf8",
    )
    writeFileSync(join(nextDir, "static/chunks/app.css"), "body{margin:0}", "utf8")
    writeFileSync(join(nextDir, "static/chunks/main.js"), "console.log('ok')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/agents.js"), "console.log('agents')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/download.js"), "console.log('download')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('sign-in')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/tools.js"), "console.log('tools')", "utf8")

    const metrics = verifyLandingBudget(webRoot)
    expect(metrics.publicRoutes.map((route) => route.route)).toEqual(["/agents", "/agents/claude-code", "/download", "/pricing", "/sign-in", "/security", "/tools"])

    for (const marker of ["tiptap", "ProseMirror", "katex", "mermaid", "monaco"]) {
      writeFileSync(join(nextDir, "static/chunks/agents.js"), `console.log(${JSON.stringify(marker)})`, "utf8")
      expect(() => verifyLandingBudget(webRoot)).toThrow(
        new RegExp(`\\[/agents\\] Forbidden vendor marker "${marker}"[\\s\\S]*\\[/agents/claude-code\\] Forbidden vendor marker "${marker}"`),
      )
    }
    writeFileSync(join(nextDir, "static/chunks/agents.js"), "console.log('agents')", "utf8")

    for (const marker of ["tiptap", "ProseMirror", "katex", "mermaid", "Community read protocol confirmation mismatch"]) {
      writeFileSync(join(nextDir, "static/chunks/download.js"), `console.log(${JSON.stringify(marker)})`, "utf8")
      expect(() => verifyLandingBudget(webRoot)).toThrow(
        new RegExp(`\\[/download\\] Forbidden vendor marker "${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
      )
    }
    writeFileSync(join(nextDir, "static/chunks/download.js"), "console.log('download')", "utf8")

    writeFileSync(
      join(nextDir, "server/app/download.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="/fonts/zhi-mang-xing/6.0.1/400.css"/><link rel="stylesheet" href="/_next/static/chunks/app.css"/></head><body><script src="/_next/static/chunks/download.js"></script></body></html>`,
      "utf8",
    )
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/download\] Forbidden SSR HTML marker "\/fonts\/zhi-mang-xing\/"/)
    writeFileSync(join(nextDir, "server/app/download.html"), downloadHtml, "utf8")

    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('drizzle-orm')", "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/sign-in\] Forbidden vendor marker "drizzle-orm"/)

    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('$ZodError')", "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/sign-in\] Forbidden vendor marker "\$ZodError"/)

    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('sign-in')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/main.js"), "console.log('auxiliary-window')", "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/pricing\] Forbidden vendor marker "auxiliary-window"/)

    writeFileSync(join(nextDir, "static/chunks/main.js"), "console.log('ok')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/tools.js"), "console.log('tiptap')", "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/tools\] Forbidden vendor marker "tiptap"/)
    writeFileSync(join(nextDir, "static/chunks/tools.js"), "console.log('tools')", "utf8")

    writeFileSync(join(nextDir, "static/chunks/app.css"), ".alook-tn-grid{--tn-sticker-mask:none}.tiptap{color:red}.katex{font-size:1em}html[data-tn-page-mode]{color:red}", "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(
      /\[\/\] Forbidden CSS marker "--tn-sticker-mask"[\s\S]*\[\/\] Forbidden CSS marker "\.tiptap"[\s\S]*\[\/download\] Forbidden CSS marker "\.katex"[\s\S]*\[\/pricing\] Forbidden CSS marker "data-tn-page-mode"[\s\S]*\[\/sign-in\] Forbidden CSS marker "--tn-sticker-mask"[\s\S]*\[\/tools\] Forbidden CSS marker "--tn-sticker-mask"/,
    )
  })

  it("parses prefix-deduplicated Next 16.5 client-reference manifests and fails closed on 0 JS chunks", () => {
    const webRoot = mkdtempSync(join(tmpdir(), "public-routes-dedup-manifest-"))
    tempDirs.push(webRoot)
    const nextDir = join(webRoot, ".next")
    mkdirSync(join(nextDir, "server/app/(auth)/sign-in"), { recursive: true })
    mkdirSync(join(nextDir, "server/app/agents"), { recursive: true })
    mkdirSync(join(nextDir, "static/chunks"), { recursive: true })
    const homeHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body>${CLEAN_LCP_PICTURE}<script src="/_next/static/chunks/main.js"></script></body></html>`
    writeFileSync(join(nextDir, "server/app/index.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents/claude-code.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/download.html"), homeHtml, "utf8")
    const pricingHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_next/static/chunks/app.css"/>
    </head><body><main>${PRICING_PARAGLIDE_CANARY}</main><script src="/_next/static/chunks/main.js"></script></body></html>`
    writeFileSync(join(nextDir, "server/app/pricing.html"), pricingHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/tools.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "static/chunks/app.css"), "body{margin:0}", "utf8")
    writeFileSync(join(nextDir, "static/chunks/main.js"), "console.log('ok')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('sign-in')", "utf8")

    const manifestPath = join(nextDir, "server/app/(auth)/sign-in/page_client-reference-manifest.js")
    writeFileSync(
      manifestPath,
      `(() => {
        const p0 = "/_next/static/chunks/", p2 = "static/chunks/";
        const s = [p0+"sign-in.js", p2+"app.css"];
        globalThis.__RSC_MANIFEST = { "/(auth)/sign-in/page": { clientModules: { a: { chunks: s } }, entryCSSFiles: { page: [s[1]] } } };
      })();`,
      "utf8",
    )

    const metrics = verifyLandingBudget(webRoot)
    const signIn = metrics.publicRoutes.find((route) => route.route === "/sign-in")
    expect(signIn).toBeDefined()
    expect(signIn!.jsChunkCount).toBe(1)
    expect(signIn!.cssFileCount).toBe(1)

    writeFileSync(manifestPath, `(() => { globalThis.__RSC_MANIFEST = { "/(auth)/sign-in/page": {} }; })();`, "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/client-reference manifest yielded 0 JS chunks/)
  })

  it("proves /pricing Paraglide canary renders on /pricing and fails if it leaks into / or /sign-in JS chunks", () => {
    const webRoot = mkdtempSync(join(tmpdir(), "paraglide-canary-budget-"))
    tempDirs.push(webRoot)
    const nextDir = join(webRoot, ".next")
    mkdirSync(join(nextDir, "server/app/(auth)/sign-in"), { recursive: true })
    mkdirSync(join(nextDir, "server/app/agents"), { recursive: true })
    mkdirSync(join(nextDir, "static/chunks"), { recursive: true })
    const homeHtml = `<!doctype html><html><head><link rel="stylesheet" href="/_next/static/chunks/app.css"/></head><body>${CLEAN_LCP_PICTURE}<script src="/_next/static/chunks/home.js"></script></body></html>`
    const pricingHtml = `<!doctype html><html><head><link rel="stylesheet" href="/_next/static/chunks/app.css"/></head><body><main>${PRICING_PARAGLIDE_CANARY}</main><script src="/_next/static/chunks/pricing.js"></script></body></html>`
    const plainHtml = `<!doctype html><html><head><link rel="stylesheet" href="/_next/static/chunks/app.css"/></head><body><main>Page</main><script src="/_next/static/chunks/other.js"></script></body></html>`
    writeFileSync(join(nextDir, "server/app/index.html"), homeHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents.html"), plainHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/agents/claude-code.html"), plainHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/download.html"), plainHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/pricing.html"), pricingHtml, "utf8")
    writeFileSync(join(nextDir, "server/app/tools.html"), plainHtml, "utf8")
    writeFileSync(
      join(nextDir, "server/app/(auth)/sign-in/page_client-reference-manifest.js"),
      `globalThis.__RSC_MANIFEST={"/sign-in":["static/chunks/sign-in.js","static/chunks/app.css"]}`,
      "utf8",
    )
    writeFileSync(join(nextDir, "static/chunks/app.css"), "body{margin:0}", "utf8")
    writeFileSync(join(nextDir, "static/chunks/home.js"), "console.log('home')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/pricing.js"), "console.log('pricing')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/other.js"), "console.log('other')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('sign-in')", "utf8")

    expect(() => verifyLandingBudget(webRoot)).not.toThrow()

    const canaryJs = `console.log(${JSON.stringify(PRICING_PARAGLIDE_CANARY)})`
    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), canaryJs, "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/sign-in\] Forbidden vendor marker "Zero per-seat fees\. Zero token markup\."/)

    writeFileSync(join(nextDir, "static/chunks/sign-in.js"), "console.log('sign-in')", "utf8")
    writeFileSync(join(nextDir, "static/chunks/home.js"), canaryJs, "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/\] Forbidden vendor marker "Zero per-seat fees\. Zero token markup\."/)

    writeFileSync(join(nextDir, "static/chunks/home.js"), "console.log('home')", "utf8")
    writeFileSync(join(nextDir, "server/app/pricing.html"), plainHtml, "utf8")
    expect(() => verifyLandingBudget(webRoot)).toThrow(/\[\/pricing\] Paraglide tree-shaking canary/)
  })

  it("fails closed unless all 4 localized Wave 1 homes, subpages, and app/auth shells satisfy HTML and SEO budgets", () => {
    const webRoot = mkdtempSync(join(tmpdir(), "localized-landing-budget-"))
    tempDirs.push(webRoot)
    const outDir = join(webRoot, "out")
    const wave1Subpages = WAVE1_LOCALIZED_PATHS.filter((p) => p !== "/")
    const seedLocale = (
      locale: (typeof LOCALIZED_PUBLIC_LOCALES)[number],
      extraHead = "",
    ) => {
      const seg = toLocaleUrlSegment(locale)
      const lang = toBcp47LangTag(locale)
      mkdirSync(join(outDir, seg), { recursive: true })
      mkdirSync(join(outDir, "_locales", locale, "c"), { recursive: true })
      mkdirSync(join(outDir, "_locales", locale, "sign-in"), { recursive: true })
      writeFileSync(
        join(outDir, `${seg}.html`),
        `<!doctype html><html lang="${lang}" data-alook-ssr-locale="${locale}"><head>${extraHead}</head><body><main>${CLEAN_LCP_PICTURE}</main></body></html>`,
        "utf8",
      )
      for (const sub of wave1Subpages) {
        writeFileSync(
          join(outDir, seg, `${sub.slice(1)}.html`),
          `<!doctype html><html lang="${lang}" data-alook-ssr-locale="${locale}"><body>${sub}</body></html>`,
          "utf8",
        )
      }
      for (const shell of ["c.html", "c/invite-shell.html", "sign-in.html", "sign-in/mobile.html"]) {
        writeFileSync(
          join(outDir, "_locales", locale, shell),
          `<!doctype html><html lang="${lang}" data-alook-ssr-locale="${locale}"><head>${extraHead}</head><body>${shell}</body></html>`,
          "utf8",
        )
      }
    }

    for (const locale of LOCALIZED_PUBLIC_LOCALES) seedLocale(locale)

    const measured = verifyLocalizedLandingHtmlBudgets(webRoot)
    expect(measured.map((entry) => entry.locale)).toEqual([...LOCALIZED_PUBLIC_LOCALES])

    expect(() =>
      verifyLocalizedLandingHtmlBudgets(webRoot, {
        ...LANDING_BUILD_BUDGET,
        maxHtmlRawBytes: 10,
        maxHtmlGzipBytes: 10,
      }),
    ).toThrow(/\[\/zh-cn\] SSR HTML raw size[\s\S]*SSR HTML gzip size/)

    // Fail closed when a localized home is missing (prevents silent empty-array pass).
    rmSync(join(outDir, "ko.html"))
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot)).toThrow(/\[\/ko\] Missing localized landing HTML/)
    seedLocale("ko")

    // Fail closed on Pass 1 EN leak in subpage or forbidden English-shell file.
    writeFileSync(join(outDir, "zh-cn/pricing.html"), '<html data-alook-ssr-locale="en"></html>', "utf8")
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot)).toThrow(/\[\/zh-cn\/pricing\] SSR HTML leaked Pass 1/)
    seedLocale("zh-CN")

    writeFileSync(join(outDir, "ja/compare.html"), "<html>bad</html>", "utf8")
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot)).toThrow(/\[\/ja\/compare\] Forbidden English-shell/)
    rmSync(join(outDir, "ja/compare.html"))

    writeFileSync(
      join(outDir, "zh-cn.html"),
      `<!doctype html><html lang="zh-CN" data-alook-ssr-locale="zh-CN"><head><link href="/fonts/zhi-mang-xing/6.0.1/400.css"/></head><body><iframe src="/demo"></iframe></body></html>`,
      "utf8",
    )
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot)).toThrow(
      /\[\/zh-cn\] SSR HTML must declare <html lang="zh-Hans">[\s\S]*SSR HTML eagerly mounts <iframe src="\/demo">[\s\S]*missing the single-image Hero LCP <picture>[\s\S]*\/fonts\/zhi-mang-xing\//,
    )
  })

  it("enforces synchronous dict script ordering, asset presence, and gzip cap on localized public and shell HTML", () => {
    const webRoot = mkdtempSync(join(tmpdir(), "localized-dict-budget-"))
    tempDirs.push(webRoot)
    const outDir = join(webRoot, "out")
    const i18nDir = join(outDir, "_next/static/i18n")
    mkdirSync(join(outDir, "zh-cn"), { recursive: true })
    mkdirSync(join(outDir, "_locales/zh-CN/c"), { recursive: true })
    mkdirSync(join(outDir, "_locales/zh-CN/sign-in"), { recursive: true })
    mkdirSync(i18nDir, { recursive: true })
    const dictUrl = "/_next/static/i18n/zh-CN.0123456789ab.js"
    writeFileSync(join(i18nDir, "zh-CN.0123456789ab.js"), "globalThis.__ALOOK_LOCALE_DICT__=[];", "utf8")
    const validScripts = `<script src="${dictUrl}"></script><script src="/_next/static/chunks/app.js"></script>`
    const makeZhHtml = (headScripts: string) =>
      `<!doctype html><html lang="zh-Hans" data-alook-ssr-locale="zh-CN"><head>${headScripts}</head>`
      + `<body><main>${CLEAN_LCP_PICTURE}</main></body></html>`
    writeFileSync(join(outDir, "zh-cn.html"), makeZhHtml(validScripts), "utf8")
    for (const sub of WAVE1_LOCALIZED_PATHS.filter((p) => p !== "/")) {
      writeFileSync(
        join(outDir, "zh-cn", `${sub.slice(1)}.html`),
        `<!doctype html><html lang="zh-Hans" data-alook-ssr-locale="zh-CN"><body>${sub}</body></html>`,
        "utf8",
      )
    }
    for (const shell of ["c.html", "c/invite-shell.html", "sign-in.html", "sign-in/mobile.html"]) {
      writeFileSync(join(outDir, "_locales/zh-CN", shell), makeZhHtml(validScripts), "utf8")
    }

    const measured = verifyLocalizedLandingHtmlBudgets(webRoot, LANDING_BUILD_BUDGET, ["zh-CN"])
    expect(measured[0]?.dictGzipBytes).toBeGreaterThan(0)

    expect(() =>
      verifyLocalizedLandingHtmlBudgets(
        webRoot,
        { ...LANDING_BUILD_BUDGET, maxLocaleDictGzipBytes: 5 },
        ["zh-CN"],
      ),
    ).toThrow(/Locale dictionary gzip size/)

    writeFileSync(
      join(outDir, "zh-cn.html"),
      makeZhHtml(`<script async src="${dictUrl}"></script><script src="/_next/static/chunks/app.js"></script>`),
      "utf8",
    )
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot, LANDING_BUILD_BUDGET, ["zh-CN"])).toThrow(
      /must not be async or defer/,
    )

    writeFileSync(
      join(outDir, "zh-cn.html"),
      makeZhHtml(`<script src="/_next/static/chunks/app.js"></script><script src="${dictUrl}"></script>`),
      "utf8",
    )
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot, LANDING_BUILD_BUDGET, ["zh-CN"])).toThrow(
      /must precede Next\.js hydration chunks/,
    )

    writeFileSync(
      join(outDir, "zh-cn.html"),
      `<!doctype html><html lang="zh-Hans" data-alook-ssr-locale="zh-CN"><head></head><body><main>${CLEAN_LCP_PICTURE}</main></body></html>`,
      "utf8",
    )
    expect(() => verifyLocalizedLandingHtmlBudgets(webRoot, LANDING_BUILD_BUDGET, ["zh-CN"])).toThrow(
      /missing synchronous \/_next\/static\/i18n\/zh-CN/,
    )
  })
})

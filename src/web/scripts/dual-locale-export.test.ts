import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  buildWave1HreflangAlternates,
  localizePublicUrl,
  toBcp47LangTag,
  type PublicLocale,
} from "../src/lib/i18n/public-routes"
import {
  assertLocalizedPublicHtmlSeo,
  assertSyncLocaleDictScriptOrder,
  extractNextStaticRefs,
  injectSyncLocaleDictScript,
  isLocalizableExportArtifact,
  stageLocaleDictScripts,
  stageLocalizedExportArtifacts,
} from "./dual-locale-export"
import {
  createStorybookPseudoLocalePlugin,
  generatePseudoLocaleCatalog,
  pseudolocalizeText,
} from "./pseudo-locale.mjs"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFixtureFile(root: string, rel: string, content: string): void {
  const full = join(root, rel)
  mkdirSync(join(full, ".."), { recursive: true })
  writeFileSync(full, content, "utf8")
}

function makeSeoHtml(
  locale: PublicLocale,
  basePath: string,
  extraHead = '<script src="/_next/static/chunks/app-abc.js"></script><link href="/_next/static/css/main-123.css"/>',
): string {
  const canonical = localizePublicUrl(basePath, locale)
  const hreflangs = Object.entries(buildWave1HreflangAlternates(basePath))
    .map(([lang, href]) => `<link rel="alternate" hrefLang="${lang}" href="${href}"/>`)
    .join("")
  return (
    `<!doctype html><html lang="${toBcp47LangTag(locale)}" data-alook-ssr-locale="${locale}">`
    + `<head><link rel="canonical" href="${canonical}"/>${hreflangs}${extraHead}</head></html>`
  )
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("dual-locale static export staging", () => {
  it("overwrites localized Wave 1 HTML/RSC in baseOutDir and stages allowlisted app/auth shells into _locales/<locale>", () => {
    const baseOut = makeTempDir("alook-base-out-")
    const zhOut = makeTempDir("alook-zh-out-")
    const sharedHtmlEn =
      '<!doctype html><html lang="en" data-alook-ssr-locale="en">'
      + '<script src="/_next/static/chunks/app-abc.js"></script>'
      + '<link href="/_next/static/css/main-123.css"/></html>'
    const sharedShellZh =
      '<!doctype html><html lang="zh-Hans" data-alook-ssr-locale="zh-CN">'
      + '<script src="/_next/static/chunks/app-abc.js"></script>'
      + '<link href="/_next/static/css/main-123.css"/></html>'

    writeFixtureFile(baseOut, "_next/static/chunks/app-abc.js", "console.log(1)")
    writeFixtureFile(baseOut, "_next/static/css/main-123.css", "body{}")
    writeFixtureFile(baseOut, "index.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "zh-cn.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "zh-cn.txt", '0:{"data-alook-ssr-locale":"en"}')
    writeFixtureFile(baseOut, "zh-cn/pricing.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "zh-cn/pricing.txt", '0:{"data-alook-ssr-locale":"en"}')
    writeFixtureFile(baseOut, "zh-cn/pricing/__next.pricing.__PAGE__.txt", "1:en-segment")
    writeFixtureFile(baseOut, "c.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "c/invite-shell.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "sign-in.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "sign-in.txt", "0:en-signin")
    writeFixtureFile(baseOut, "sign-in/mobile.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "sign-in/mobile.txt", "0:en-mobile")

    writeFixtureFile(zhOut, "_next/static/chunks/app-abc.js", "console.log(1)")
    writeFixtureFile(zhOut, "_next/static/css/main-123.css", "body{}")
    writeFixtureFile(zhOut, "index.html", sharedShellZh)
    writeFixtureFile(zhOut, "pricing.html", sharedShellZh)
    writeFixtureFile(zhOut, "compare.html", sharedShellZh)
    writeFixtureFile(zhOut, "zh-cn.html", makeSeoHtml("zh-CN", "/"))
    writeFixtureFile(zhOut, "zh-cn.txt", '0:{"data-alook-ssr-locale":"zh-CN"}')
    writeFixtureFile(zhOut, "zh-cn/pricing.html", makeSeoHtml("zh-CN", "/pricing"))
    writeFixtureFile(zhOut, "zh-cn/pricing.txt", '0:{"data-alook-ssr-locale":"zh-CN"}')
    writeFixtureFile(zhOut, "zh-cn/pricing/__next.pricing.__PAGE__.txt", "1:zh-segment")
    writeFixtureFile(zhOut, "ja/pricing.html", makeSeoHtml("ja", "/pricing"))
    writeFixtureFile(zhOut, "c.html", sharedShellZh)
    writeFixtureFile(zhOut, "c/invite-shell.html", sharedShellZh)
    writeFixtureFile(zhOut, "sign-in.html", sharedShellZh)
    writeFixtureFile(zhOut, "sign-in.txt", "0:zh-signin")
    writeFixtureFile(zhOut, "sign-in/mobile.html", sharedShellZh)
    writeFixtureFile(zhOut, "sign-in/mobile.txt", "0:zh-mobile")
    writeFixtureFile(zhOut, "c.txt", "0:zh-c-rsc")
    writeFixtureFile(zhOut, "c/me.html", sharedShellZh)
    writeFixtureFile(zhOut, "404.html", "<html>404</html>")
    writeFixtureFile(zhOut, "robots.txt", "User-agent: *")
    writeFixtureFile(zhOut, "alook.svg", "<svg/>")

    const result = stageLocalizedExportArtifacts({
      baseOutDir: baseOut,
      localeOutDir: zhOut,
      locale: "zh-CN",
    })
    expect(result).toEqual({
      locale: "zh-CN",
      copiedHtmlCount: 6,
      copiedRscCount: 5,
      stagedPublicHtmlCount: 2,
      stagedPublicRscCount: 3,
      verifiedStaticRefCount: 12,
    })

    // Wave 1 public routes overwritten directly in baseOutDir
    expect(readFileSync(join(baseOut, "zh-cn.html"), "utf8")).toContain('lang="zh-Hans"')
    expect(readFileSync(join(baseOut, "zh-cn.txt"), "utf8")).toContain('"zh-CN"')
    expect(readFileSync(join(baseOut, "zh-cn/pricing.html"), "utf8")).toContain('href="https://alook.ai/zh-cn/pricing"')
    expect(readFileSync(join(baseOut, "zh-cn/pricing/__next.pricing.__PAGE__.txt"), "utf8")).toBe("1:zh-segment")
    // Unrelated locale folder from Pass 2 is NOT copied by zh-CN pass
    expect(existsSync(join(baseOut, "ja/pricing.html"))).toBe(false)

    // Allowlisted app/auth shells staged in _locales/zh-CN
    expect(readFileSync(join(baseOut, "_locales/zh-CN/c.html"), "utf8")).toContain('lang="zh-Hans"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/c/invite-shell.html"), "utf8")).toContain('lang="zh-Hans"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/sign-in.html"), "utf8")).toContain('lang="zh-Hans"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/sign-in.txt"), "utf8")).toBe("0:zh-signin")
    expect(readFileSync(join(baseOut, "_locales/zh-CN/sign-in/mobile.html"), "utf8")).toContain('lang="zh-Hans"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/sign-in/mobile.txt"), "utf8")).toBe("0:zh-mobile")

    // Public marketing routes and non-allowlisted files are NOT duplicated into _locales/zh-CN
    expect(existsSync(join(baseOut, "_locales/zh-CN/index.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/pricing.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/compare.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/c.txt"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/c/me.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/404.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/robots.txt"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/alook.svg"))).toBe(false)
  })

  it("fails closed on divergent chunks, Pass-1 EN RSC leaks, SEO tag drift, and forbidden English-shell subdirs", () => {
    const baseOut = makeTempDir("alook-base-div-")
    const zhOut = makeTempDir("alook-zh-div-")

    writeFixtureFile(baseOut, "_next/static/chunks/app-pass1.js", "1")
    writeFixtureFile(baseOut, "sign-in.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    writeFixtureFile(zhOut, "sign-in.html", '<script src="/_next/static/chunks/app-pass2.js"></script>')

    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/divergent \/_next\/static\/ chunks/)

    // Missing Pass 1 asset file even if refs match.
    writeFixtureFile(zhOut, "sign-in.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    rmSync(join(baseOut, "_next/static/chunks/app-pass1.js"))
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/missing Pass 1 asset/)

    // Extra shell HTML file absent from Pass 1.
    writeFixtureFile(baseOut, "_next/static/chunks/app-pass1.js", "1")
    writeFixtureFile(zhOut, "sign-in/orphan.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/without a matching base export HTML file/)
    rmSync(join(zhOut, "sign-in/orphan.html"))

    // Pass 1 "en" leak in localized RSC payload fails closed.
    writeFixtureFile(zhOut, "zh-cn.txt", '0:{"data-alook-ssr-locale":"en"}')
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/leaked Pass 1 "en"/)
    rmSync(join(zhOut, "zh-cn.txt"))

    // Forbidden English-shell directory under baseOutDir/zh-cn fails closed.
    writeFixtureFile(baseOut, "zh-cn/compare.html", "<html>bad</html>")
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/forbidden English-shell\/private route "zh-cn\/compare"/)
    rmSync(join(baseOut, "zh-cn/compare.html"))

    // SEO validation catches non-Wave-1 route, wrong lang, wrong ssr-locale, missing canonical, missing hreflang.
    expect(() =>
      assertLocalizedPublicHtmlSeo("<html/>", "zh-cn/compare.html", "zh-CN"),
    ).toThrow(/Wave 1 localized allowlist/)
    expect(() =>
      assertLocalizedPublicHtmlSeo('<html lang="zh-CN"></html>', "zh-cn.html", "zh-CN"),
    ).toThrow(/lang="zh-Hans"/)
    expect(() =>
      assertLocalizedPublicHtmlSeo(
        '<html lang="zh-Hans" data-alook-ssr-locale="en"></html>',
        "zh-cn.html",
        "zh-CN",
      ),
    ).toThrow(/data-alook-ssr-locale="zh-CN"/)
    expect(() =>
      assertLocalizedPublicHtmlSeo(
        '<html lang="zh-Hans" data-alook-ssr-locale="zh-CN"></html>',
        "zh-cn.html",
        "zh-CN",
      ),
    ).toThrow(/canonical/)
    expect(() =>
      assertLocalizedPublicHtmlSeo(
        '<html lang="zh-Hans" data-alook-ssr-locale="zh-CN"><link rel="canonical" href="https://alook.ai/zh-cn"/></html>',
        "zh-cn.html",
        "zh-CN",
      ),
    ).toThrow(/missing hreflang/)

    expect(extractNextStaticRefs('<script src="/_next/static/chunks/a.js"/><link href="/_next/static/css/b.css"/>'))
      .toEqual(["/_next/static/chunks/a.js", "/_next/static/css/b.css"])
    expect(isLocalizableExportArtifact("zh-cn/pricing.html", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("zh-cn/pricing.txt", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("c.html", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("c/invite-shell.html", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("sign-in.html", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("sign-in/mobile.txt", "zh-cn")).toBe(true)
    expect(isLocalizableExportArtifact("pricing.html", "zh-cn")).toBe(false)
    expect(isLocalizableExportArtifact("c.txt", "zh-cn")).toBe(false)
    expect(isLocalizableExportArtifact("c/me.html", "zh-cn")).toBe(false)
    expect(isLocalizableExportArtifact(".well-known/security.txt", "zh-cn")).toBe(false)
    expect(isLocalizableExportArtifact("llms.txt", "zh-cn")).toBe(false)
  })

  it("stages hashed locale dict scripts and enforces sync ordering before hydration chunks", () => {
    const webRoot = makeTempDir("alook-dict-web-")
    const baseOut = makeTempDir("alook-dict-base-")
    const zhOut = makeTempDir("alook-dict-zh-")
    const dictFile = "zh-CN.a1b2c3d4e5f6.js"
    const dictUrl = `/_next/static/i18n/${dictFile}`

    writeFixtureFile(
      webRoot,
      ".cache/paraglide/dicts/manifest.json",
      JSON.stringify({
        baseLocale: "en",
        locales: ["en", "zh-CN"],
        rev: "12345678",
        files: { "zh-CN": dictFile },
        urls: { "zh-CN": dictUrl },
      }),
    )
    writeFixtureFile(webRoot, `.cache/paraglide/dicts/${dictFile}`, "globalThis.__ALOOK_LOCALE_DICT__=[];")
    const stagedUrls = stageLocaleDictScripts({ webRoot, baseOutDir: baseOut })
    expect(stagedUrls).toEqual({ "zh-CN": dictUrl })
    expect(existsSync(join(baseOut, `_next/static/i18n/${dictFile}`))).toBe(true)

    writeFixtureFile(baseOut, "_next/static/chunks/app-abc.js", "console.log(1)")
    writeFixtureFile(
      baseOut,
      "zh-cn.html",
      '<!doctype html><html lang="en"><head><script src="/_next/static/chunks/app-abc.js"></script></head></html>',
    )
    writeFixtureFile(
      zhOut,
      "zh-cn.html",
      makeSeoHtml("zh-CN", "/", '<script src="/_next/static/chunks/app-abc.js" async=""></script>'),
    )
    const ok = stageLocalizedExportArtifacts({
      baseOutDir: baseOut,
      localeOutDir: zhOut,
      locale: "zh-CN",
      localeDictUrl: dictUrl,
    })
    expect(ok.copiedHtmlCount).toBe(1)
    expect(ok.stagedPublicHtmlCount).toBe(1)
    const stagedIndexHtml = readFileSync(join(baseOut, "zh-cn.html"), "utf8")
    expect(stagedIndexHtml).toContain(`<script src="${dictUrl}"></script><script src="/_next/static/chunks/app-abc.js"`)
    expect(injectSyncLocaleDictScript("<head></head>", dictUrl)).toBe(`<head><script src="${dictUrl}"></script></head>`)
    expect(injectSyncLocaleDictScript("<body></body>", dictUrl)).toBe(`<script src="${dictUrl}"></script><body></body>`)
    expect(injectSyncLocaleDictScript(stagedIndexHtml, dictUrl)).toBe(stagedIndexHtml)

    expect(() =>
      assertSyncLocaleDictScriptOrder(
        `<script async src="${dictUrl}"></script><script src="/_next/static/chunks/app-abc.js"></script>`,
        dictUrl,
        "test",
      ),
    ).toThrow(/synchronous/)
    expect(() =>
      assertSyncLocaleDictScriptOrder(
        `<script src="/_next/static/chunks/app-abc.js"></script><script src="${dictUrl}"></script>`,
        dictUrl,
        "test",
      ),
    ).toThrow(/before Next\.js hydration chunks/)
    expect(() =>
      assertSyncLocaleDictScriptOrder(
        '<script src="/_next/static/chunks/app-abc.js"></script>',
        dictUrl,
        "test",
      ),
    ).toThrow(/missing synchronous locale dictionary script/)

    rmSync(join(baseOut, `_next/static/i18n/${dictFile}`))
    expect(() =>
      stageLocalizedExportArtifacts({
        baseOutDir: baseOut,
        localeOutDir: zhOut,
        locale: "zh-CN",
        localeDictUrl: dictUrl,
      }),
    ).toThrow(/missing staged dictionary asset/)

    writeFixtureFile(
      webRoot,
      ".cache/paraglide/dicts/manifest.json",
      JSON.stringify({ files: { "zh-CN": "../escape.js" } }),
    )
    expect(() => stageLocaleDictScripts({ webRoot, baseOutDir: baseOut })).toThrow(/Invalid locale dictionary/)
  })
})

describe("+35% en-XA pseudo-locale generator and Storybook plugin", () => {
  it("expands copy deterministically by at least 35% while preserving {param} placeholders verbatim", () => {
    const sample = "Invite {count} members to {serverName}"
    const pseudo = pseudolocalizeText(sample)
    expect(pseudo).toBe(pseudolocalizeText(sample))
    expect(pseudo.startsWith("[")).toBe(true)
    expect(pseudo.endsWith("]")).toBe(true)
    expect(pseudo).toContain("{count}")
    expect(pseudo).toContain("{serverName}")
    expect(pseudo.length).toBeGreaterThanOrEqual(Math.ceil(sample.length * 1.35))
    expect(pseudolocalizeText("")).toBe("")

    const catalog = generatePseudoLocaleCatalog({
      $schema: "https://inlang.com/schema/inlang-message-format",
      common_save: "Save",
      common_greeting: "Hello {name}",
    })
    expect(catalog.$schema).toBe("https://inlang.com/schema/inlang-message-format")
    expect(catalog.common_greeting).toContain("{name}")

    const webDir = makeTempDir("alook-pseudo-web-")
    writeFixtureFile(
      webDir,
      "messages/en.json",
      JSON.stringify({
        $schema: "https://inlang.com/schema/inlang-message-format",
        common_save: "Save",
        common_greeting: "Hello {name}",
      }),
    )
    const plugin = createStorybookPseudoLocalePlugin(webDir)
    expect(plugin.resolveId("react")).toBeNull()
    const leafId = plugin.resolveId("#paraglide/messages/common_greeting")!
    const leafCode = plugin.load(leafId)!
    expect(leafCode).toContain("export const common_greeting =")
    expect(leafCode).toContain("{name}")

    const barrelId = plugin.resolveId("#paraglide/messages")!
    const barrelCode = plugin.load(barrelId)!
    expect(barrelCode).toContain("export const common_save =")
    expect(barrelCode).toContain("export const common_greeting =")
    expect(plugin.load("other")).toBeNull()
  })
})

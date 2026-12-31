import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("dual-locale static export staging", () => {
  it("stages localized HTML and RSC .txt payloads while verifying identical Pass 1 _next/static chunks", () => {
    const baseOut = makeTempDir("alook-base-out-")
    const zhOut = makeTempDir("alook-zh-out-")
    const sharedHtmlEn = '<!doctype html><html lang="en"><script src="/_next/static/chunks/app-abc.js"></script><link href="/_next/static/css/main-123.css"/></html>'
    const sharedHtmlZh = '<!doctype html><html lang="zh-CN"><script src="/_next/static/chunks/app-abc.js"></script><link href="/_next/static/css/main-123.css"/></html>'

    writeFixtureFile(baseOut, "_next/static/chunks/app-abc.js", "console.log(1)")
    writeFixtureFile(baseOut, "_next/static/css/main-123.css", "body{}")
    writeFixtureFile(baseOut, "index.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "pricing.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "pricing.txt", "0:en-rsc")
    writeFixtureFile(baseOut, "c.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "c/invite-shell.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "c.txt", "0:en-c-rsc")
    writeFixtureFile(baseOut, "c/me.html", sharedHtmlEn)
    writeFixtureFile(baseOut, "robots.txt", "User-agent: *")

    writeFixtureFile(zhOut, "_next/static/chunks/app-abc.js", "console.log(1)")
    writeFixtureFile(zhOut, "_next/static/css/main-123.css", "body{}")
    writeFixtureFile(zhOut, "index.html", sharedHtmlZh)
    writeFixtureFile(zhOut, "pricing.html", sharedHtmlZh)
    writeFixtureFile(zhOut, "pricing.txt", "0:zh-rsc")
    writeFixtureFile(zhOut, "pricing/__next.pricing.__PAGE__.txt", "1:zh-segment")
    writeFixtureFile(zhOut, "c.html", sharedHtmlZh)
    writeFixtureFile(zhOut, "c/invite-shell.html", sharedHtmlZh)
    writeFixtureFile(zhOut, "c.txt", "0:zh-c-rsc")
    writeFixtureFile(zhOut, "c/me.html", sharedHtmlZh)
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
      copiedHtmlCount: 4,
      copiedRscCount: 2,
      verifiedStaticRefCount: 8,
    })
    expect(readFileSync(join(baseOut, "_locales/zh-CN/pricing.html"), "utf8")).toContain('lang="zh-CN"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/pricing.txt"), "utf8")).toBe("0:zh-rsc")
    expect(readFileSync(join(baseOut, "_locales/zh-CN/pricing/__next.pricing.__PAGE__.txt"), "utf8")).toBe(
      "1:zh-segment",
    )
    expect(readFileSync(join(baseOut, "_locales/zh-CN/c.html"), "utf8")).toContain('lang="zh-CN"')
    expect(readFileSync(join(baseOut, "_locales/zh-CN/c/invite-shell.html"), "utf8")).toContain('lang="zh-CN"')
    expect(existsSync(join(baseOut, "_locales/zh-CN/c.txt"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/c/me.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/404.html"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/robots.txt"))).toBe(false)
    expect(existsSync(join(baseOut, "_locales/zh-CN/alook.svg"))).toBe(false)
  })

  it("fails closed when Pass 2 localized HTML references divergent or missing Pass 1 _next/static chunks", () => {
    const baseOut = makeTempDir("alook-base-div-")
    const zhOut = makeTempDir("alook-zh-div-")

    writeFixtureFile(baseOut, "_next/static/chunks/app-pass1.js", "1")
    writeFixtureFile(baseOut, "pricing.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    writeFixtureFile(zhOut, "pricing.html", '<script src="/_next/static/chunks/app-pass2.js"></script>')

    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/divergent \/_next\/static\/ chunks/)

    // Missing Pass 1 asset file even if refs match.
    writeFixtureFile(zhOut, "pricing.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    rmSync(join(baseOut, "_next/static/chunks/app-pass1.js"))
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/missing Pass 1 asset/)

    // Extra HTML file absent from Pass 1.
    writeFixtureFile(zhOut, "orphan.html", '<script src="/_next/static/chunks/app-pass1.js"></script>')
    expect(() =>
      stageLocalizedExportArtifacts({ baseOutDir: baseOut, localeOutDir: zhOut, locale: "zh-CN" }),
    ).toThrow(/without a matching base export HTML file/)

    expect(extractNextStaticRefs('<script src="/_next/static/chunks/a.js"/><link href="/_next/static/css/b.css"/>'))
      .toEqual(["/_next/static/chunks/a.js", "/_next/static/css/b.css"])
    expect(isLocalizableExportArtifact("pricing.html")).toBe(true)
    expect(isLocalizableExportArtifact("pricing.txt")).toBe(true)
    expect(isLocalizableExportArtifact("c.html")).toBe(true)
    expect(isLocalizableExportArtifact("c/invite-shell.html")).toBe(true)
    expect(isLocalizableExportArtifact("c.txt")).toBe(false)
    expect(isLocalizableExportArtifact("c/me.html")).toBe(false)
    expect(isLocalizableExportArtifact(".well-known/security.txt")).toBe(false)
    expect(isLocalizableExportArtifact("llms.txt")).toBe(false)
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
      "index.html",
      '<!doctype html><html lang="en"><head><script src="/_next/static/chunks/app-abc.js"></script></head></html>',
    )
    writeFixtureFile(
      zhOut,
      "index.html",
      '<!doctype html><html lang="zh-CN"><head>'
      + '<script src="/_next/static/chunks/app-abc.js" async=""></script></head></html>',
    )
    const ok = stageLocalizedExportArtifacts({
      baseOutDir: baseOut,
      localeOutDir: zhOut,
      locale: "zh-CN",
      localeDictUrl: dictUrl,
    })
    expect(ok.copiedHtmlCount).toBe(1)
    const stagedIndexHtml = readFileSync(join(baseOut, "_locales/zh-CN/index.html"), "utf8")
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

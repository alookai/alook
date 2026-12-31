import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { runInNewContext, Script } from "node:vm"
import { afterEach, describe, expect, it } from "vitest"
import {
  computeParaglideStamp,
  ensureParaglide,
  isParaglideFresh,
  readLocaleDictManifest,
} from "./ensure-paraglide.mjs"

const WEB_ROOT = resolve(import.meta.dirname, "..")
const ENSURE_SCRIPT = resolve(import.meta.dirname, "ensure-paraglide.mjs")
const tempDirs: string[] = []

function createFixtureWebRoot(messages: Record<string, string> = { common_ok: "OK" }): string {
  const dir = mkdtempSync(join(tmpdir(), "alook-paraglide-test-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "messages"), { recursive: true })
  mkdirSync(join(dir, "project.inlang"), { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "paraglide-fixture", private: true }), "utf8")
  const settingsRaw = readFileSync(join(WEB_ROOT, "project.inlang/settings.json"), "utf8")
  writeFileSync(join(dir, "project.inlang/settings.json"), settingsRaw, "utf8")
  const parsedSettings = JSON.parse(settingsRaw) as { locales?: string[] }
  const locales = Array.isArray(parsedSettings.locales) && parsedSettings.locales.length > 0
    ? parsedSettings.locales
    : ["en"]
  const catalogJson = JSON.stringify(
    { $schema: "https://inlang.com/schema/inlang-message-format", ...messages },
    null,
    2,
  )
  for (const locale of locales) {
    writeFileSync(join(dir, `messages/${locale}.json`), catalogJson, "utf8")
  }
  symlinkSync(
    join(WEB_ROOT, "node_modules"),
    join(dir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("ensure-paraglide", () => {
  it("compiles offline hermetically, skips cleanly on warm cache, and recompiles when en.json changes", () => {
    const fixture = createFixtureWebRoot({ common_save: "Save" })
    const cold = ensureParaglide(fixture)
    expect(cold.compiled).toBe(true)
    expect(isParaglideFresh(fixture, cold.stamp)).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages.js"))).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages.d.ts"))).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages/common_save.js"))).toBe(true)

    const warmStart = performance.now()
    const warm = ensureParaglide(fixture)
    const warmMs = performance.now() - warmStart
    expect(warm.compiled).toBe(false)
    expect(warm.stamp).toBe(cold.stamp)
    expect(warmMs).toBeLessThan(100)

    writeFileSync(
      join(fixture, "messages/en.json"),
      JSON.stringify({ $schema: "https://inlang.com/schema/inlang-message-format", common_save: "Save now" }, null, 2),
      "utf8",
    )
    const nextStamp = computeParaglideStamp(fixture)
    expect(nextStamp).not.toBe(cold.stamp)
    const recompiled = ensureParaglide(fixture)
    expect(recompiled.compiled).toBe(true)
    expect(recompiled.stamp).toBe(nextStamp)
    expect(readFileSync(join(fixture, ".cache/paraglide/messages/common_save.js"), "utf8")).toContain("Save now")
  })

  it("handles simultaneous cross-process cold builds safely via lockfile + atomic directory swap", async () => {
    const fixture = createFixtureWebRoot({
      common_save: "Save",
      pricing_eyebrow: "Pricing",
    })
    const runner = `import { ensureParaglide } from ${JSON.stringify(ENSURE_SCRIPT)};
const res = ensureParaglide(${JSON.stringify(fixture)});
console.log(JSON.stringify(res));`

    const runChild = () =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveChild, rejectChild) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
          cwd: fixture,
          env: {
            ...process.env,
            HTTP_PROXY: "http://127.0.0.1:1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            http_proxy: "http://127.0.0.1:1",
            https_proxy: "http://127.0.0.1:1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk) => { stdout += String(chunk) })
        child.stderr.on("data", (chunk) => { stderr += String(chunk) })
        child.once("error", rejectChild)
        child.once("close", (status) => resolveChild({ status, stdout, stderr }))
      })

    const results = await Promise.all([runChild(), runChild(), runChild(), runChild()])
    for (const res of results) {
      expect(res.status, `child stderr: ${res.stderr}`).toBe(0)
    }
    const parsed = results.map((res) => JSON.parse(res.stdout.trim()) as { compiled: boolean; stamp: string })
    expect(parsed.filter((entry) => entry.compiled)).toHaveLength(1)
    expect(new Set(parsed.map((entry) => entry.stamp)).size).toBe(1)

    const cacheEntries = readdirSync(join(fixture, ".cache")).sort()
    expect(cacheEntries).toEqual(["paraglide"])
    expect(isParaglideFresh(fixture)).toBe(true)
  })

  it("recovers stale locks from dead PIDs and cleans up temp dirs and lockfiles on compiler failure", () => {
    const fixture = createFixtureWebRoot({ common_save: "Save" })
    mkdirSync(join(fixture, ".cache"), { recursive: true })
    writeFileSync(
      join(fixture, ".cache/paraglide.lock"),
      JSON.stringify({ pid: 999_999, token: "dead-owner", startedAt: Date.now() - 120_000 }),
      "utf8",
    )

    expect(() =>
      ensureParaglide(fixture, {
        staleLockMs: 1_000,
        runCompiler: () => {
          throw new Error("simulated compiler crash")
        },
      }),
    ).toThrow("simulated compiler crash")
    expect(readdirSync(join(fixture, ".cache"))).toEqual([])

    const recovered = ensureParaglide(fixture, { staleLockMs: 1_000 })
    expect(recovered.compiled).toBe(true)
    expect(readdirSync(join(fixture, ".cache"))).toEqual(["paraglide"])
  })

  it("compiles en-only leaves + hashed dicts across 5 locales with CSP interpolation and fallback", async () => {
    const fixture = createFixtureWebRoot({
      common_save: "Save",
      common_brand: "Alook",
      common_greet: "Hello {name}",
      common_quota: "{limit}/{limit} slots ({count})",
      common_tag: "#{tag}",
    })
    writeFileSync(
      join(fixture, "project.inlang/settings.json"),
      JSON.stringify(
        {
          $schema: "https://inlang.com/schema/project-settings",
          baseLocale: "en",
          locales: ["en", "zh-CN", "zh-TW", "ja", "ko"],
          modules: ["./node_modules/@inlang/plugin-message-format/dist/index.js"],
          "plugin.inlang.messageFormat": { pathPattern: "./messages/{locale}.json" },
        },
        null,
        2,
      ),
      "utf8",
    )
    const localeMessages: Record<string, Record<string, string>> = {
      "zh-CN": {
        common_save: "Save ZH",
        common_brand: "Alook",
        // cjk-fixture
        common_greet: "你好 {name}",
        // cjk-fixture
        common_quota: "{limit}/{limit} 配额 ({count})",
        common_tag: "#{tag}",
      },
      "zh-TW": {
        common_save: "Save ZHTW",
        common_brand: "Alook",
        // cjk-fixture
        common_greet: "哈囉 {name}",
        // cjk-fixture
        common_quota: "{limit}/{limit} 配額 ({count})",
        common_tag: "#{tag}",
      },
      ja: {
        common_save: "Save JA",
        common_brand: "Alook",
        // cjk-fixture
        common_greet: "こんにちは {name}",
        // cjk-fixture
        common_quota: "{limit}/{limit} 枠 ({count})",
        common_tag: "#{tag}",
      },
      ko: {
        common_save: "Save KO",
        common_brand: "Alook",
        common_greet: "Annyeong {name}",
        common_quota: "{limit}/{limit} slots KO ({count})",
        common_tag: "#{tag}",
      },
    }
    for (const [loc, msgs] of Object.entries(localeMessages)) {
      writeFileSync(
        join(fixture, `messages/${loc}.json`),
        JSON.stringify(
          { $schema: "https://inlang.com/schema/inlang-message-format", ...msgs },
          null,
          2,
        ),
        "utf8",
      )
    }

    const initial = ensureParaglide(fixture)
    expect(initial.compiled).toBe(true)
    const manifest = readLocaleDictManifest(fixture)
    expect(manifest.rev).toMatch(/^[a-f0-9]{8}$/)
    expect(Object.keys(manifest.files).sort()).toEqual(["ja", "ko", "zh-CN", "zh-TW"])
    for (const loc of ["zh-CN", "zh-TW", "ja", "ko"]) {
      expect(manifest.urls[loc]).toMatch(new RegExp(`^/_next/static/i18n/${loc}\\.[a-f0-9]{12}\\.js$`))
      expect(existsSync(join(fixture, ".cache/paraglide/dicts", manifest.files[loc]!))).toBe(true)
    }

    const runtimeJs = readFileSync(join(fixture, ".cache/paraglide/runtime.js"), "utf8")
    expect(runtimeJs).toContain('"custom-alookLocale"')
    expect(runtimeJs).toContain("__ALOOK_LOCALE__")
    expect(runtimeJs).toContain("export function _m(")
    expect(runtimeJs).toContain("export function _t(")
    expect(runtimeJs).not.toContain("eval(")
    expect(runtimeJs).not.toContain("new Function")
    expect(runtimeJs).not.toContain("import.meta")
    expect(runtimeJs).not.toContain("Save ZH")
    for (const file of readdirSync(join(fixture, ".cache/paraglide/messages"))) {
      if (!file.endsWith(".js")) continue
      const content = readFileSync(join(fixture, ".cache/paraglide/messages", file), "utf8")
      expect(content).not.toContain("import.meta")
    }

    const compactedSimple = readFileSync(join(fixture, ".cache/paraglide/messages/common_save.js"), "utf8")
    expect(compactedSimple).toContain("import { _m } from '../runtime.js'")
    expect(compactedSimple).toContain('"Save"')
    expect(compactedSimple).not.toContain("Save ZH")
    expect(compactedSimple).not.toContain("Save JA")
    expect(compactedSimple).not.toContain("experimentalStaticLocale")

    const identicalConst = readFileSync(join(fixture, ".cache/paraglide/messages/common_brand.js"), "utf8")
    expect(identicalConst).not.toContain("import ")
    expect(identicalConst).toContain('() => "Alook"')

    const compactedParam = readFileSync(join(fixture, ".cache/paraglide/messages/common_greet.js"), "utf8")
    expect(compactedParam).toContain("import { _t } from '../runtime.js'")
    expect(compactedParam).toContain('"Hello {name}"')
    expect(compactedParam).not.toContain("你好") // cjk-fixture

    const identicalParam = readFileSync(join(fixture, ".cache/paraglide/messages/common_tag.js"), "utf8")
    expect(identicalParam).not.toContain("import ")
    expect(identicalParam).toContain('export const common_tag = (i) => `#${i?.tag ?? ""}`')

    const saveMod = await import(join(fixture, ".cache/paraglide/messages/common_save.js"))
    const greetMod = await import(join(fixture, ".cache/paraglide/messages/common_greet.js"))
    const quotaMod = await import(join(fixture, ".cache/paraglide/messages/common_quota.js"))
    const tagMod = await import(join(fixture, ".cache/paraglide/messages/common_tag.js"))
    const runtimeMod = await import(join(fixture, ".cache/paraglide/runtime.js"))
    expect(saveMod.common_save({}, { locale: "en" })).toBe("Save")
    expect(saveMod.common_save({}, { locale: "zh-CN" })).toBe("Save ZH")
    expect(saveMod.common_save({}, { locale: "zh-TW" })).toBe("Save ZHTW")
    expect(saveMod.common_save({}, { locale: "ja" })).toBe("Save JA")
    expect(saveMod.common_save({}, { locale: "ko" })).toBe("Save KO")
    expect(greetMod.common_greet({ name: "Ada" }, { locale: "en" })).toBe("Hello Ada")
    // cjk-fixture
    expect(greetMod.common_greet({ name: "Ada" }, { locale: "zh-CN" })).toBe("你好 Ada")
    // CSP-safe callback interpolation: handles 0, repeated placeholders, and $& / $$ safely.
    expect(quotaMod.common_quota({ limit: 0, count: 0 }, { locale: "en" })).toBe("0/0 slots (0)")
    // cjk-fixture
    expect(quotaMod.common_quota({ limit: 5, count: 0 }, { locale: "zh-CN" })).toBe("5/5 配额 (0)")
    expect(greetMod.common_greet({ name: "$& $$ $1" }, { locale: "en" })).toBe("Hello $& $$ $1")
    expect(greetMod.common_greet(undefined, { locale: "en" })).toBe("Hello {name}")
    expect(greetMod.common_greet({}, { locale: "en" })).toBe("Hello ")
    expect(tagMod.common_tag({ tag: "release" }, { locale: "en" })).toBe("#release")
    expect(tagMod.common_tag({ tag: "release" }, { locale: "ja" })).toBe("#release")

    // Browser sandbox (NO process global, NO import.meta stripping): verifies CJS-safe parse + dict script + fallback.
    const zhScript = readFileSync(join(fixture, ".cache/paraglide/dicts", manifest.files["zh-CN"]!), "utf8")
    const runtimeBody = runtimeJs
      .replaceAll("export const ", "const ")
      .replaceAll("export let ", "let ")
      .replaceAll("export function ", "function ")
      + "\nglobalThis.__rt = { _m, _t, getLocale };"
    expect(() => new Script(runtimeBody)).not.toThrow()
    const sandbox: Record<string, unknown> = { window: {}, document: { cookie: "" } }
    sandbox.globalThis = sandbox
    runInNewContext(runtimeBody, sandbox)
    const rt = sandbox.__rt as {
      _m: (id: number, en: string, o?: { locale?: string | null }) => string
      _t: (id: number, en: string, i?: Record<string, unknown>, o?: { locale?: string | null }) => string
    }
    const saveIdMatch = compactedSimple.match(/_m\((\d+),/)
    const saveId = Number(saveIdMatch![1])
    // 1. Dict not loaded yet -> exact en fallback.
    sandbox.__ALOOK_LOCALE__ = "zh-CN"
    expect(rt._m(saveId, "Save")).toBe("Save")
    // 2. Load hashed zh-CN dict script -> renders translated copy.
    runInNewContext(zhScript, sandbox)
    expect(rt._m(saveId, "Save")).toBe("Save ZH")
    // 3. Stale DICT_REV mismatch -> fails closed to exact en fallback.
    sandbox.__ALOOK_LOCALE_DICT_REV__ = "deadbeef"
    expect(rt._m(saveId, "Save")).toBe("Save")
    // 4. Multi-locale dict map with mismatched rev -> fails closed to exact en fallback.
    delete sandbox.__ALOOK_LOCALE_DICT_LOCALE__
    sandbox.__ALOOK_LOCALE_DICTS__ = { "zh-CN": { rev: "deadbeef", d: ["WRONG"] } }
    expect(rt._m(saveId, "Save")).toBe("Save")

    // Node CJS evaluation (Playwright / require): resolves dicts via __dirname and process.cwd() fallbacks.
    const emptyDir = mkdtempSync(join(tmpdir(), "alook-paraglide-empty-"))
    tempDirs.push(emptyDir)
    const makeNodeProcess = (cwdPath: string) => ({
      env: {},
      cwd: () => cwdPath,
      getBuiltinModule: (id: string) => process.getBuiltinModule(id),
    })

    const dirnameSandbox: Record<string, unknown> = {
      __dirname: join(fixture, ".cache/paraglide"),
      process: makeNodeProcess(emptyDir),
    }
    dirnameSandbox.globalThis = dirnameSandbox
    runInNewContext(runtimeBody, dirnameSandbox)
    expect((dirnameSandbox.__rt as typeof rt)._m(saveId, "Save", { locale: "zh-CN" })).toBe("Save ZH")

    const webCwdSandbox: Record<string, unknown> = {
      process: makeNodeProcess(fixture),
    }
    webCwdSandbox.globalThis = webCwdSandbox
    runInNewContext(runtimeBody, webCwdSandbox)
    expect((webCwdSandbox.__rt as typeof rt)._m(saveId, "Save", { locale: "zh-CN" })).toBe("Save ZH")

    const repoRootFixture = mkdtempSync(join(tmpdir(), "alook-paraglide-repo-"))
    tempDirs.push(repoRootFixture)
    mkdirSync(join(repoRootFixture, "src/web/.cache/paraglide/dicts"), { recursive: true })
    writeFileSync(
      join(repoRootFixture, "src/web/.cache/paraglide/dicts/zh-CN.json"),
      readFileSync(join(fixture, ".cache/paraglide/dicts/zh-CN.json"), "utf8"),
      "utf8",
    )
    const repoCwdSandbox: Record<string, unknown> = {
      process: makeNodeProcess(repoRootFixture),
    }
    repoCwdSandbox.globalThis = repoCwdSandbox
    runInNewContext(runtimeBody, repoCwdSandbox)
    expect((repoCwdSandbox.__rt as typeof rt)._m(saveId, "Save", { locale: "zh-CN" })).toBe("Save ZH")

    // Fast-path parity: Node/SSR ignores __ALOOK_LOCALE__ in favor of ALOOK_BUILD_LOCALE,
    // { locale: null } falls back to getLocale(), and browser fast-path reads __ALOOK_LOCALE__.
    const g = globalThis as { __ALOOK_LOCALE__?: unknown; window?: unknown }
    const prevGlobalLocale = g.__ALOOK_LOCALE__
    const prevWindow = g.window
    const prevBuildLocale = process.env.ALOOK_BUILD_LOCALE
    try {
      delete g.window
      g.__ALOOK_LOCALE__ = "zh-CN"
      process.env.ALOOK_BUILD_LOCALE = "en"
      expect(saveMod.common_save()).toBe("Save")
      process.env.ALOOK_BUILD_LOCALE = "zh-CN"
      expect(saveMod.common_save()).toBe("Save ZH")
      expect(saveMod.common_save({}, { locale: null })).toBe("Save ZH")

      g.window = {}
      g.__ALOOK_LOCALE__ = "en"
      expect(saveMod.common_save()).toBe("Save")
      expect(greetMod.common_greet({ name: "Ada" })).toBe("Hello Ada")
      g.__ALOOK_LOCALE__ = "zh-CN"
      expect(saveMod.common_save()).toBe("Save ZH")
      // cjk-fixture
      expect(greetMod.common_greet({ name: "Ada" })).toBe("你好 Ada")
      expect(saveMod.common_save({}, { locale: null })).toBe("Save ZH")
      // setLocale override takes precedence over __ALOOK_LOCALE__
      runtimeMod.setLocale("en")
      expect(saveMod.common_save()).toBe("Save")
      // overwriteGetLocale disables the __ALOOK_LOCALE__ fast-path
      runtimeMod.overwriteGetLocale(() => "ja")
      expect(saveMod.common_save()).toBe("Save JA")
    } finally {
      g.__ALOOK_LOCALE__ = prevGlobalLocale
      if (prevWindow === undefined) delete g.window
      else g.window = prevWindow
      if (prevBuildLocale === undefined) delete process.env.ALOOK_BUILD_LOCALE
      else process.env.ALOOK_BUILD_LOCALE = prevBuildLocale
    }

    writeFileSync(
      join(fixture, "messages/zh-CN.json"),
      JSON.stringify(
        {
          $schema: "https://inlang.com/schema/inlang-message-format",
          ...localeMessages["zh-CN"],
          common_save: "Save ZH v2",
        },
        null,
        2,
      ),
      "utf8",
    )
    const nextStamp = computeParaglideStamp(fixture)
    expect(nextStamp).not.toBe(initial.stamp)
    const recompiled = ensureParaglide(fixture)
    expect(recompiled.compiled).toBe(true)
    const nextManifest = readLocaleDictManifest(fixture)
    expect(nextManifest.files["zh-CN"]).not.toBe(manifest.files["zh-CN"])
    expect(
      readFileSync(join(fixture, ".cache/paraglide/dicts", nextManifest.files["zh-CN"]!), "utf8"),
    ).toContain("Save ZH v2")
  })

  it("throws a clear error when required Paraglide settings or locale catalogs are missing", () => {
    const missingDir = mkdtempSync(join(tmpdir(), "alook-paraglide-missing-"))
    tempDirs.push(missingDir)
    expect(() => ensureParaglide(missingDir)).toThrow("Missing Paraglide input file:")
  })
})

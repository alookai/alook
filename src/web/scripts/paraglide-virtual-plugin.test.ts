import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createVitest } from "vitest/node"
import { createParaglideVirtualPlugin } from "./paraglide-virtual-plugin.mjs"
import { createStorybookPseudoLocalePlugin } from "./pseudo-locale.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SCHEMA_URL = "https://inlang.com/schema/inlang-message-format"
const tempDirs: string[] = []

function makeFixture(
  locales: string[],
  catalogs: Record<string, Record<string, string>>,
  baseLocale = "en",
): string {
  const dir = mkdtempSync(join(tmpdir(), "alook-pg-virtual-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "project.inlang"), { recursive: true })
  mkdirSync(join(dir, "messages"), { recursive: true })
  writeFileSync(
    join(dir, "project.inlang/settings.json"),
    JSON.stringify({ baseLocale, locales }, null, 2),
    "utf8",
  )
  for (const loc of locales) {
    writeFileSync(
      join(dir, `messages/${loc}.json`),
      JSON.stringify({ $schema: SCHEMA_URL, ...(catalogs[loc] ?? {}) }, null, 2),
      "utf8",
    )
  }
  return dir
}

function createVitestSandbox(): string {
  const sandbox = mkdtempSync(join(tmpdir(), "alook-pg-vitest-"))
  tempDirs.push(sandbox)
  symlinkSync(
    join(REPO_ROOT, "node_modules"),
    join(sandbox, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  )
  return sandbox
}

async function runSandboxVitest(
  sandbox: string,
  testFile: string,
  plugins: unknown[],
  cacheDir: string,
  coverageProvider?: "istanbul" | "v8",
): Promise<{ ok: boolean; errors: string[]; coverageKeys: string[] }> {
  const covDir = join(sandbox, `cov-${coverageProvider ?? "none"}-${Date.now()}`)
  const ctx = await createVitest(
    {
      root: sandbox,
      watch: false,
      reporters: [],
      include: [testFile],
      pool: "threads",
      fsModuleCache: true,
      fsModuleCachePath: cacheDir,
      ...(coverageProvider
        ? {
            coverage: {
              enabled: true,
              provider: coverageProvider,
              include: ["**/*.ts"],
              exclude: ["**/*.test.ts", "node_modules/**"],
              reporter: ["json"],
              reportsDirectory: covDir,
            },
          }
        : {}),
    },
    { plugins: plugins as never[] },
  )
  const errors: string[] = []
  let ok = false
  try {
    await ctx.start()
    const mods = ctx.state.getTestModules()
    ok = mods.length > 0 && mods.every((mod) => mod.ok())
    for (const mod of mods) {
      for (const err of mod.errors()) errors.push(err.message)
      for (const test of mod.children.allTests()) {
        if (test.result().state === "failed") {
          for (const err of test.result().errors ?? []) errors.push(err.message)
        }
      }
    }
    for (const err of ctx.state.getUnhandledErrors()) errors.push(String(err))
  } finally {
    await ctx.close()
  }
  const covPath = join(covDir, "coverage-final.json")
  const coverageKeys = coverageProvider && existsSync(covPath)
    ? Object.keys(JSON.parse(readFileSync(covPath, "utf8")) as Record<string, unknown>)
    : []
  return { ok, errors, coverageKeys }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("createParaglideVirtualPlugin", () => {
  it("resolves unified barrel IDs, fails closed on unknown keys, and invalidates on watchChange", () => {
    const fixture = makeFixture(["en", "zh-CN"], {
      en: {
        common_brand: "Alook",
        common_greet: "Hello {name}",
        common_save: "Save",
        common_tag: "#{tag}",
      },
      "zh-CN": {
        common_brand: "Alook",
        // cjk-fixture
        common_greet: "你好 {name}",
        // cjk-fixture
        common_save: "保存",
        common_tag: "#{tag}",
      },
    })

    const plugin = createParaglideVirtualPlugin(fixture)
    expect(plugin.enforce).toBe("pre")
    expect(plugin.resolveId("react")).toBeNull()
    expect(plugin.resolveId("#paraglide/messages/")).toBeNull()
    expect(plugin.resolveId("#paraglide/messages/$schema")).toBeNull()
    expect(plugin.resolveId("#paraglide/messages/not-valid")).toBeNull()
    expect(plugin.resolveId("#paraglide/messages/does_not_exist")).toBeNull()

    const runtimeId = plugin.resolveId("#paraglide/runtime")!
    const barrelId = plugin.resolveId("#paraglide/messages")!
    const manifestId = plugin.resolveId("#paraglide/dict-manifest")!
    const saveId = plugin.resolveId("#paraglide/messages/common_save")!
    const brandId = plugin.resolveId("#paraglide/messages/common_brand")!
    const tagId = plugin.resolveId("#paraglide/messages/common_tag")!

    expect(runtimeId.startsWith("\0")).toBe(true)
    expect(barrelId.startsWith("\0")).toBe(true)
    expect(manifestId.startsWith("\0")).toBe(true)
    expect(saveId).toBe(barrelId)
    expect(brandId).toBe(barrelId)
    expect(tagId).toBe(barrelId)

    const barrelCode = plugin.load(barrelId)!
    expect(barrelCode).toContain('import { _m, _t } from "#paraglide/runtime";')
    expect(barrelCode).not.toContain('from "\0')
    expect(barrelCode).toContain('export const common_brand = () => "Alook";')
    expect(barrelCode).toContain("export const common_save =")
    expect(barrelCode).toContain("export const common_greet =")
    expect(barrelCode).toContain("export const common_tag = (i) => _t(-1,")

    const manifestCode = plugin.load(manifestId)!
    expect(manifestCode).toContain("export const DICT_REV =")
    expect(manifestCode).toContain("/_next/static/i18n/zh-CN.")

    expect(plugin.load("other")).toBeNull()

    const invalidated: unknown[] = []
    plugin.configureServer({
      moduleGraph: {
        getModuleById: (id) => ({ id }),
        invalidateModule: (mod) => invalidated.push(mod),
      },
    })
    plugin.watchChange(join(fixture, "src/unrelated.ts"))
    expect(invalidated).toHaveLength(0)

    writeFileSync(
      join(fixture, "messages/en.json"),
      JSON.stringify(
        {
          $schema: SCHEMA_URL,
          common_brand: "Alook",
          common_greet: "Hello {name}",
          common_new: "Fresh",
          common_save: "Save",
          common_tag: "#{tag}",
        },
        null,
        2,
      ),
      "utf8",
    )
    plugin.watchChange(join(fixture, "messages/en.json"))
    expect(invalidated).toHaveLength(3)
    expect(plugin.resolveId("#paraglide/messages/common_new")).toBe(barrelId)
  })

  it("executes barrel/leaf resolution, CSP interpolation, and locale precedence in Vitest", async () => {
    const fixture = makeFixture(["en", "zh-CN"], {
      en: {
        common_brand: "Alook",
        common_greet: "Hello {name}",
        common_quota: "{limit}/{limit} slots ({count})",
        common_save: "Save",
        common_tag: "#{tag}",
      },
      "zh-CN": {
        common_brand: "Alook",
        // cjk-fixture
        common_greet: "你好 {name}",
        // cjk-fixture
        common_quota: "{limit}/{limit} 配额 ({count})",
        // cjk-fixture
        common_save: "保存",
        common_tag: "#{tag}",
      },
    })
    const sandbox = createVitestSandbox()
    writeFileSync(
      join(sandbox, "helper.ts"),
      [
        'import * as m from "#paraglide/messages"',
        'import { common_save } from "#paraglide/messages/common_save"',
        'import { common_greet } from "#paraglide/messages/common_greet"',
        'import { common_quota } from "#paraglide/messages/common_quota"',
        'import { common_tag } from "#paraglide/messages/common_tag"',
        'import { DICT_REV, LOCALE_DICT_URLS } from "#paraglide/dict-manifest"',
        "export function snapshot() {",
        "  return {",
        "    barrel: m.common_save(),",
        "    leaf: common_save(),",
        "    brand: m.common_brand(),",
        "    greet: common_greet({ name: \"Ada\" }),",
        "    tokens: common_greet({ name: \"$& $$ $1\" }),",
        "    missingInput: common_greet(undefined),",
        "    emptyParam: common_greet({}),",
        "    quota: common_quota({ limit: 0, count: 0 }),",
        "    tag: common_tag({ tag: \"v1\" }),",
        "    dictRev: DICT_REV,",
        "    zhUrl: LOCALE_DICT_URLS[\"zh-CN\"],",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    )
    writeFileSync(
      join(sandbox, "runtime-parity.test.ts"),
      [
        'import { describe, expect, it } from "vitest"',
        'import * as rt from "#paraglide/runtime"',
        'import * as m from "#paraglide/messages"',
        'import { snapshot } from "./helper"',
        'describe("virtual runtime parity", () => {',
        '  it("honors interpolation, locale precedence, and global dict overrides", () => {',
        "    const en = snapshot()",
        '    expect(en.barrel).toBe("Save")',
        '    expect(en.leaf).toBe("Save")',
        '    expect(en.brand).toBe("Alook")',
        '    expect(en.greet).toBe("Hello Ada")',
        '    expect(en.tokens).toBe("Hello $& $$ $1")',
        '    expect(en.missingInput).toBe("Hello {name}")',
        '    expect(en.emptyParam).toBe("Hello ")',
        '    expect(en.quota).toBe("0/0 slots (0)")',
        '    expect(en.tag).toBe("#v1")',
        "    expect(en.dictRev).toMatch(/^[a-f0-9]{8}$/)",
        '    expect(en.zhUrl).toMatch(/^\\/_next\\/static\\/i18n\\/zh-CN\\.[a-f0-9]{12}\\.js$/)',
        '    expect(Object.keys(m).sort()).toEqual([',
        '      "common_brand", "common_greet", "common_quota", "common_save", "common_tag",',
        "    ])",
        '    expect(m.common_save({}, { locale: "zh-CN" })).toBe("\\u4fdd\\u5b58")',
        '    expect(m.common_quota({ limit: 5, count: 0 }, { locale: "zh-CN" })).toBe("5/5 \\u914d\\u989d (0)")',
        '    expect(() => rt.assertIsLocale("fr")).toThrow("Invalid locale: fr")',
        '    expect(rt.toLocale("ZH-cn")).toBe("zh-CN")',
        "    const g = globalThis as Record<string, unknown>",
        "    const prevWindow = g.window",
        "    const prevDoc = g.document",
        "    const prevBuildLocale = process.env.ALOOK_BUILD_LOCALE",
        "    try {",
        "      delete g.window",
        '      process.env.ALOOK_BUILD_LOCALE = "zh-CN"',
        '      expect(m.common_save()).toBe("\\u4fdd\\u5b58")',
        '      process.env.ALOOK_BUILD_LOCALE = "en"',
        '      expect(m.common_save()).toBe("Save")',
        "      g.window = {}",
        '      g.document = { cookie: "alook_locale=zh-CN" }',
        '      expect(m.common_save()).toBe("\\u4fdd\\u5b58")',
        '      g.__ALOOK_LOCALE__ = "en"',
        '      expect(m.common_save()).toBe("Save")',
        '      g.__ALOOK_LOCALE__ = "zh-CN"',
        '      expect(m.common_save()).toBe("\\u4fdd\\u5b58")',
        '      g.__ALOOK_LOCALE_DICT_LOCALE__ = "zh-CN"',
        "      g.__ALOOK_LOCALE_DICT_REV__ = en.dictRev",
        '      g.__ALOOK_LOCALE_DICT__ = ["OverrideGreet", "OverrideQuota", "OverrideSave"]',
        '      expect(m.common_save()).toBe("OverrideSave")',
        '      g.__ALOOK_LOCALE_DICT_REV__ = "deadbeef"',
        '      expect(m.common_save()).toBe("Save")',
        "      delete g.__ALOOK_LOCALE_DICT_LOCALE__",
        '      g.__ALOOK_LOCALE_DICTS__ = { "zh-CN": { rev: en.dictRev, d: ["G2", "Q2", "MapSave"] } }',
        '      expect(m.common_save()).toBe("MapSave")',
        '      g.__ALOOK_LOCALE_DICTS__ = { "zh-CN": { rev: "badrev00", d: ["Wrong"] } }',
        '      expect(m.common_save()).toBe("Save")',
        "      delete g.__ALOOK_LOCALE_DICTS__",
        '      rt.setLocale("en")',
        '      expect(m.common_save()).toBe("Save")',
        '      rt.defineCustomClientStrategy("custom-alookLocale", { getLocale: () => "zh-CN" })',
        '      expect(rt.getLocale()).toBe("en")',
        '      rt.overwriteGetLocale(() => "zh-CN")',
        '      expect(m.common_save()).toBe("\\u4fdd\\u5b58")',
        "    } finally {",
        "      delete g.__ALOOK_LOCALE__",
        "      delete g.__ALOOK_LOCALE_DICT__",
        "      delete g.__ALOOK_LOCALE_DICT_LOCALE__",
        "      delete g.__ALOOK_LOCALE_DICT_REV__",
        "      delete g.__ALOOK_LOCALE_DICTS__",
        "      if (prevWindow === undefined) delete g.window; else g.window = prevWindow",
        "      if (prevDoc === undefined) delete g.document; else g.document = prevDoc",
        "      if (prevBuildLocale === undefined) {",
        "        delete process.env.ALOOK_BUILD_LOCALE",
        "      } else {",
        "        process.env.ALOOK_BUILD_LOCALE = prevBuildLocale",
        "      }",
        "    }",
        "  })",
        "})",
        "",
      ].join("\n"),
      "utf8",
    )

    const cacheDir = join(sandbox, "fs-cache")
    const istanbulRes = await runSandboxVitest(
      sandbox,
      "runtime-parity.test.ts",
      [createParaglideVirtualPlugin(fixture)],
      cacheDir,
      "istanbul",
    )
    expect(istanbulRes.errors).toEqual([])
    expect(istanbulRes.ok).toBe(true)
    expect(istanbulRes.coverageKeys.some((k) => k.includes("alook-paraglide"))).toBe(false)
    expect(istanbulRes.coverageKeys.some((k) => k.endsWith("helper.ts"))).toBe(true)

    const v8Res = await runSandboxVitest(
      sandbox,
      "runtime-parity.test.ts",
      [createParaglideVirtualPlugin(fixture)],
      cacheDir,
      "v8",
    )
    expect(v8Res.errors).toEqual([])
    expect(v8Res.ok).toBe(true)
    expect(v8Res.coverageKeys.some((k) => k.includes("alook-paraglide"))).toBe(false)
    expect(v8Res.coverageKeys.some((k) => k.endsWith("helper.ts"))).toBe(true)
  })

  it("auto-invalidates Vitest fsModuleCache on JSON edits and preserves en-XA pseudo-locale precedence", async () => {
    const fixture = makeFixture(["en", "zh-CN"], {
      en: { common_save: "Save v1" },
      "zh-CN": { common_save: "Save ZH v1" },
    })
    const sandbox = createVitestSandbox()
    writeFileSync(
      join(sandbox, "inv.test.ts"),
      [
        'import { describe, expect, it } from "vitest"',
        'import * as m from "#paraglide/messages"',
        'import { setLocale } from "#paraglide/runtime"',
        'describe("invalidation", () => {',
        '  it("serves updated catalog strings", () => {',
        "    expect(m.common_save()).toBe(process.env.TEST_EXPECT_EN)",
        '    setLocale("zh-CN")',
        "    expect(m.common_save()).toBe(process.env.TEST_EXPECT_ZH)",
        '    setLocale("en")',
        "  })",
        "})",
        "",
      ].join("\n"),
      "utf8",
    )
    writeFileSync(
      join(sandbox, "pseudo.test.ts"),
      [
        'import { describe, expect, it } from "vitest"',
        'import * as m from "#paraglide/messages"',
        'import { common_save } from "#paraglide/messages/common_save"',
        'import { locales } from "#paraglide/runtime"',
        'describe("pseudo precedence", () => {',
        '  it("lets en-XA override messages while virtual plugin supplies runtime", () => {',
        '    expect(locales).toEqual(["en", "zh-CN"])',
        '    expect(m.common_save().startsWith("[")).toBe(true)',
        '    expect(common_save().startsWith("[")).toBe(true)',
        "  })",
        "})",
        "",
      ].join("\n"),
      "utf8",
    )

    const cacheDir = join(sandbox, "fs-cache-inv")
    vi.stubEnv("TEST_EXPECT_EN", "Save v1")
    vi.stubEnv("TEST_EXPECT_ZH", "Save ZH v1")
    try {
      const run1 = await runSandboxVitest(
        sandbox,
        "inv.test.ts",
        [createParaglideVirtualPlugin(fixture)],
        cacheDir,
      )
      expect(run1.errors).toEqual([])
      expect(run1.ok).toBe(true)

      writeFileSync(
        join(fixture, "messages/en.json"),
        JSON.stringify({ $schema: SCHEMA_URL, common_save: "Save v2" }),
        "utf8",
      )
      writeFileSync(
        join(fixture, "messages/zh-CN.json"),
        JSON.stringify({ $schema: SCHEMA_URL, common_save: "Save ZH v2" }),
        "utf8",
      )
      vi.stubEnv("TEST_EXPECT_EN", "Save v2")
      vi.stubEnv("TEST_EXPECT_ZH", "Save ZH v2")

      const run2 = await runSandboxVitest(
        sandbox,
        "inv.test.ts",
        [createParaglideVirtualPlugin(fixture)],
        cacheDir,
      )
      expect(run2.errors).toEqual([])
      expect(run2.ok).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }

    const pseudoRes = await runSandboxVitest(
      sandbox,
      "pseudo.test.ts",
      [
        createStorybookPseudoLocalePlugin(fixture),
        createParaglideVirtualPlugin(fixture),
      ],
      join(sandbox, "fs-cache-pseudo"),
    )
    expect(pseudoRes.errors).toEqual([])
    expect(pseudoRes.ok).toBe(true)
  })

  it("handles single-locale catalogs and fails closed when settings or locale files are missing", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "alook-pg-missing-"))
    tempDirs.push(emptyDir)
    const missingSettings = createParaglideVirtualPlugin(emptyDir)
    expect(() => missingSettings.load("\0alook-paraglide:runtime")).toThrow(
      /Missing Paraglide input file/,
    )

    mkdirSync(join(emptyDir, "project.inlang"), { recursive: true })
    writeFileSync(
      join(emptyDir, "project.inlang/settings.json"),
      JSON.stringify({ baseLocale: "en", locales: ["en", "zh-CN"] }),
      "utf8",
    )
    expect(() => missingSettings.load("\0alook-paraglide:runtime")).toThrow(
      /Missing Paraglide input file/,
    )

    const singleFixture = makeFixture(["en"], {
      en: { common_ok: "OK" },
    })
    const singlePlugin = createParaglideVirtualPlugin(singleFixture)
    const runtimeCode = singlePlugin.load("\0alook-paraglide:runtime")!
    expect(runtimeCode).toContain('export const experimentalStaticLocale = "en";')
    const manifestCode = singlePlugin.load("\0alook-paraglide:dict-manifest")!
    expect(manifestCode).toContain('export const DICT_REV = "";')
  })

  it("resolves 500 leaves onto the unified barrel in O(1) and invalidates on watchChange", () => {
    const enMsgs: Record<string, string> = {}
    const zhMsgs: Record<string, string> = {}
    for (let i = 0; i < 500; i += 1) {
      const key = `leaf_key_${String(i).padStart(3, "0")}`
      enMsgs[key] = `Label ${i}`
      zhMsgs[key] = `ZH ${i}`
    }
    const fixture = makeFixture(["en", "zh-CN"], { en: enMsgs, "zh-CN": zhMsgs })
    const plugin = createParaglideVirtualPlugin(fixture)

    const invalidatedIds: string[] = []
    plugin.configureServer({
      moduleGraph: {
        getModuleById: (id) => ({ id }),
        invalidateModule: (mod) => {
          invalidatedIds.push((mod as { id: string }).id)
        },
      },
    })

    const barrelId = plugin.resolveId("#paraglide/messages")!
    expect(plugin.resolveId("#paraglide/messages/leaf_key_000")).toBe(barrelId)
    expect(plugin.load(barrelId)).toContain('"Label 0"')

    // Mutate en.json without watchChange: subsequent leaf resolves & barrel load stay O(1)
    // on the cached snapshot without re-reading or re-parsing JSON from disk.
    const updatedEn = { ...enMsgs, leaf_key_001: "Label 1 updated" }
    writeFileSync(
      join(fixture, "messages/en.json"),
      JSON.stringify({ $schema: SCHEMA_URL, ...updatedEn }),
      "utf8",
    )

    const t0 = performance.now()
    for (let i = 1; i < 500; i += 1) {
      const key = `leaf_key_${String(i).padStart(3, "0")}`
      expect(plugin.resolveId(`#paraglide/messages/${key}`)).toBe(barrelId)
    }
    expect(plugin.load(barrelId)).toContain('"Label 1"')
    expect(performance.now() - t0).toBeLessThan(50)

    // watchChange invalidates both the cached snapshot and unified virtual barrel.
    plugin.watchChange(join(fixture, "messages/en.json"))
    expect(invalidatedIds).toContain(barrelId)
    expect(plugin.load(barrelId)).toContain('"Label 1 updated"')

    // Also verify 500 real repo leaf resolves map onto 1 barrel ID in < 15 ms.
    const webRoot = resolve(import.meta.dirname, "..")
    const realEn = JSON.parse(
      readFileSync(join(webRoot, "messages/en.json"), "utf8"),
    ) as Record<string, unknown>
    const realKeys = Object.keys(realEn).filter((k) => k !== "$schema").slice(0, 500)
    const realPlugin = createParaglideVirtualPlugin(webRoot)
    const realBarrelId = realPlugin.resolveId("#paraglide/messages")!
    realPlugin.load(realBarrelId)
    const realStart = performance.now()
    for (const key of realKeys) {
      expect(realPlugin.resolveId(`#paraglide/messages/${key}`)).toBe(realBarrelId)
    }
    expect(performance.now() - realStart).toBeLessThan(50)
    realPlugin.watchChange(join(webRoot, "messages/en.json"))
  })
})

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const RUNTIME_SPECIFIER = "#paraglide/runtime"
const BARREL_SPECIFIER = "#paraglide/messages"
const LEAF_SPECIFIER_PREFIX = "#paraglide/messages/"
const DICT_MANIFEST_SPECIFIER = "#paraglide/dict-manifest"

const RUNTIME_VIRTUAL_ID = "\0alook-paraglide:runtime"
const BARREL_VIRTUAL_ID = "\0alook-paraglide:messages"
const LEAF_VIRTUAL_PREFIX = "\0alook-paraglide:msg:"
const DICT_MANIFEST_VIRTUAL_ID = "\0alook-paraglide:dict-manifest"

const HAS_PLACEHOLDER_RE = /\{[a-zA-Z][a-zA-Z0-9_]*\}/
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** @param {unknown} value */
function serializeSafeJs(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

/**
 * Reads Paraglide locale settings and active catalogs directly from disk,
 * returning a memoized snapshot invalidated whenever raw JSON contents change.
 *
 * @param {string} webRoot
 */
function createCatalogLoader(webRoot) {
  const resolvedRoot = resolve(webRoot)
  const settingsPath = join(resolvedRoot, "project.inlang/settings.json")
  const messagesDir = join(resolvedRoot, "messages")

  /**
   * @typedef {{
   *   rawKey: string
   *   baseLocale: string
   *   locales: string[]
   *   baseCatalog: Record<string, string>
   *   allKeys: string[]
   *   keySet: Set<string>
   *   keyToId: Map<string, number>
   *   paramKeys: Set<string>
   *   dictRev: string
   *   dicts: Record<string, (string | 0)[]>
   *   files: Record<string, string>
   *   urls: Record<string, string>
   * }} CatalogSnapshot
   */

  /** @type {CatalogSnapshot | null} */
  let cached = null

  /** @param {boolean} [reuseWithoutStat] @returns {CatalogSnapshot} */
  function load(reuseWithoutStat = false) {
    if (reuseWithoutStat && cached) return cached
    if (!existsSync(settingsPath)) {
      throw new Error(`Missing Paraglide input file: ${settingsPath}`)
    }
    const settingsRaw = readFileSync(settingsPath, "utf8")
    const settings = JSON.parse(settingsRaw)
    const baseLocale = typeof settings?.baseLocale === "string"
      ? settings.baseLocale
      : "en"
    const configured = Array.isArray(settings?.locales)
      ? settings.locales.filter((loc) => typeof loc === "string" && loc.length > 0)
      : [baseLocale]
    const locales = [...new Set(configured.length > 0 ? configured : [baseLocale])]

    /** @type {string[]} */
    const rawParts = [settingsRaw]
    /** @type {Record<string, string>} */
    const rawByLocale = {}
    for (const loc of locales) {
      const locPath = join(messagesDir, `${loc}.json`)
      if (!existsSync(locPath)) {
        throw new Error(`Missing Paraglide input file: ${locPath}`)
      }
      const raw = readFileSync(locPath, "utf8")
      rawByLocale[loc] = raw
      rawParts.push(loc, raw)
    }
    const rawKey = rawParts.join("\0")
    if (cached && cached.rawKey === rawKey) return cached

    /** @type {Record<string, Record<string, string>>} */
    const catalogs = {}
    for (const loc of locales) {
      const parsed = JSON.parse(rawByLocale[loc])
      /** @type {Record<string, string>} */
      const entries = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (key === "$schema" || typeof value !== "string") continue
        entries[key] = value
      }
      catalogs[loc] = entries
    }

    const baseCatalog = catalogs[baseLocale] ?? {}
    const nonBaseLocales = locales.filter((loc) => loc !== baseLocale)
    const allKeys = Object.keys(baseCatalog).sort()
    const keySet = new Set(allKeys)

    /** @type {string[]} */
    const localizableKeys = []
    /** @type {Map<string, number>} */
    const keyToId = new Map()
    /** @type {Set<string>} */
    const paramKeys = new Set()

    for (const key of allKeys) {
      const baseVal = baseCatalog[key]
      let differs = false
      let hasParam = HAS_PLACEHOLDER_RE.test(baseVal)
      for (const loc of nonBaseLocales) {
        const locVal = catalogs[loc]?.[key]
        if (typeof locVal === "string") {
          if (locVal !== baseVal) differs = true
          if (!hasParam && HAS_PLACEHOLDER_RE.test(locVal)) hasParam = true
        }
      }
      if (hasParam) paramKeys.add(key)
      if (differs) {
        keyToId.set(key, localizableKeys.length)
        localizableKeys.push(key)
      }
    }

    const dictRev = nonBaseLocales.length > 0
      ? createHash("sha256").update(localizableKeys.join("\0")).digest("hex").slice(0, 8)
      : ""

    /** @type {Record<string, (string | 0)[]>} */
    const dicts = {}
    /** @type {Record<string, string>} */
    const files = {}
    /** @type {Record<string, string>} */
    const urls = {}

    for (const loc of nonBaseLocales) {
      const catalog = catalogs[loc] ?? {}
      const entries = localizableKeys.map((key) => {
        const val = catalog[key]
        return typeof val === "string" && val !== baseCatalog[key] ? val : 0
      })
      dicts[loc] = entries
      const jsPayload =
        `(function(g){var d=${serializeSafeJs(entries)},r=${JSON.stringify(dictRev)},`
        + `l=${JSON.stringify(loc)};`
        + "g.__ALOOK_LOCALE_DICT__=d;g.__ALOOK_LOCALE_DICT_LOCALE__=l;"
        + "g.__ALOOK_LOCALE_DICT_REV__=r;"
        + "(g.__ALOOK_LOCALE_DICTS__=g.__ALOOK_LOCALE_DICTS__||{})[l]={rev:r,d:d};"
        + "})(globalThis);\n"
      const hash12 = createHash("sha256").update(jsPayload).digest("hex").slice(0, 12)
      const fileName = `${loc}.${hash12}.js`
      files[loc] = fileName
      urls[loc] = `/_next/static/i18n/${fileName}`
    }

    cached = {
      rawKey,
      baseLocale,
      locales,
      baseCatalog,
      allKeys,
      keySet,
      keyToId,
      paramKeys,
      dictRev,
      dicts,
      files,
      urls,
    }
    return cached
  }

  function invalidate() {
    cached = null
  }

  return { load, invalidate, settingsPath, messagesDir }
}

/**
 * Generates the virtual `#paraglide/runtime` module with full parity to the
 * compiled minimal runtime while embedding active locale dicts in-memory so
 * Node, jsdom, and Chromium Vitest/Storybook suites work without disk fan-out.
 *
 * @param {ReturnType<ReturnType<typeof createCatalogLoader>["load"]>} snap
 */
function buildVirtualRuntimeCode(snap) {
  const isSingleLocale = snap.locales.length <= 1
  return [
    `export const baseLocale = ${JSON.stringify(snap.baseLocale)};`,
    `export const locales = ${JSON.stringify(snap.locales)};`,
    'export const strategy = ["custom-alookLocale", "baseLocale"];',
    'export const isServer = typeof window === "undefined";',
    "export const isDevelopment = false;",
    `export const experimentalStaticLocale = ${isSingleLocale ? JSON.stringify(snap.baseLocale) : "undefined"};`,
    `const _DICT_REV = ${JSON.stringify(snap.dictRev)};`,
    `const _DICTS = ${serializeSafeJs(snap.dicts)};`,
    "const _P = /\\{([a-zA-Z][a-zA-Z0-9_]*)\\}/g;",
    "const _hasOwn = Object.prototype.hasOwnProperty;",
    "let _customClientStrategies;",
    "let _overrideLocale;",
    "let _getLocaleOverwritten = false;",
    "export function isLocale(locale) {",
    '  return typeof locale === "string" && locales.includes(locale);',
    "}",
    "export function toLocale(value) {",
    '  if (typeof value !== "string") return undefined;',
    "  const lower = value.toLowerCase();",
    "  return locales.find((loc) => loc.toLowerCase() === lower);",
    "}",
    "export function assertIsLocale(input) {",
    "  const loc = toLocale(input);",
    "  if (loc) return loc;",
    "  throw new Error(`Invalid locale: ${input}`);",
    "}",
    "export function defineCustomClientStrategy(name, handler) {",
    "  (_customClientStrategies ??= new Map()).set(name, handler);",
    "}",
    "export let getLocale = () => {",
    "  if (_overrideLocale !== undefined) return _overrideLocale;",
    '  const custom = _customClientStrategies?.get("custom-alookLocale")?.getLocale();',
    "  if (isLocale(custom)) return custom;",
    '  if (typeof window !== "undefined") {',
    "    const booted = globalThis.__ALOOK_LOCALE__;",
    "    if (isLocale(booted)) return booted;",
    "    try {",
    "      const m = document.cookie.match(/(?:^|;\\s*)alook_locale=([^;]*)/);",
    "      const raw = m ? decodeURIComponent(m[1]) : undefined;",
    "      if (isLocale(raw)) return raw;",
    "    } catch {}",
    '  } else if (typeof process !== "undefined" && process.env) {',
    "    const buildLocale = process.env.ALOOK_BUILD_LOCALE;",
    "    if (isLocale(buildLocale)) return buildLocale;",
    "  }",
    "  return baseLocale;",
    "};",
    "function _resolveLocale(o) {",
    "  if (o?.locale != null) return o.locale;",
    "  if (",
    '    typeof window !== "undefined"',
    "    && _overrideLocale === undefined",
    "    && !_customClientStrategies",
    "    && !_getLocaleOverwritten",
    "  ) {",
    "    const g = globalThis.__ALOOK_LOCALE__;",
    "    if (isLocale(g)) return g;",
    "  }",
    "  return getLocale();",
    "}",
    "function _getDict(loc) {",
    "  const g = globalThis;",
    "  if (g.__ALOOK_LOCALE_DICT_LOCALE__ === loc) {",
    "    if (g.__ALOOK_LOCALE_DICT_REV__ !== _DICT_REV) return null;",
    "    if (Array.isArray(g.__ALOOK_LOCALE_DICT__)) return g.__ALOOK_LOCALE_DICT__;",
    "  }",
    "  const map = g.__ALOOK_LOCALE_DICTS__;",
    "  if (map && _hasOwn.call(map, loc)) {",
    "    const entry = map[loc];",
    "    return entry && entry.rev === _DICT_REV && Array.isArray(entry.d)",
    "      ? entry.d : null;",
    "  }",
    "  return _hasOwn.call(_DICTS, loc) ? _DICTS[loc] : null;",
    "}",
    "export function _m(id, en, o) {",
    "  const loc = _resolveLocale(o);",
    "  if (loc === baseLocale || id < 0) return en;",
    "  const d = _getDict(loc);",
    "  const v = d ? d[id] : undefined;",
    '  return typeof v === "string" ? v : en;',
    "}",
    "export function _t(id, en, i, o) {",
    "  const tpl = _m(id, en, o);",
    "  if (!i) return tpl;",
    "  return tpl.replace(_P, (_, k) => {",
    "    const v = _hasOwn.call(i, k) ? i[k] : undefined;",
    '    return v == null ? "" : String(v);',
    "  });",
    "}",
    "export let setLocale = (newLocale) => {",
    "  _overrideLocale = assertIsLocale(newLocale);",
    "};",
    "export function overwriteGetLocale(fn) {",
    "  _getLocaleOverwritten = true;",
    "  getLocale = fn;",
    "}",
    "export function overwriteSetLocale(fn) {",
    "  setLocale = fn;",
    "}",
    "",
  ].join("\n")
}

/**
 * @param {string} key
 * @param {string} enVal
 * @param {number | undefined} id
 * @param {boolean} isParam
 */
function buildMessageExportLine(key, enVal, id, isParam) {
  const enLit = JSON.stringify(enVal)
  if (id === undefined) {
    return isParam
      ? `export const ${key} = (i) => _t(-1, ${enLit}, i);`
      : `export const ${key} = () => ${enLit};`
  }
  return isParam
    ? `export const ${key} = (i, o) => _t(${id}, ${enLit}, i, o);`
    : `export const ${key} = (_, o) => _m(${id}, ${enLit}, o);`
}

/**
 * @param {ReturnType<ReturnType<typeof createCatalogLoader>["load"]>} snap
 */
function buildVirtualBarrelCode(snap) {
  const lines = [`import { _m, _t } from ${JSON.stringify(RUNTIME_SPECIFIER)};`]
  for (const key of snap.allKeys) {
    lines.push(
      buildMessageExportLine(
        key,
        snap.baseCatalog[key],
        snap.keyToId.get(key),
        snap.paramKeys.has(key),
      ),
    )
  }
  lines.push("")
  return lines.join("\n")
}

/**
 * @param {ReturnType<ReturnType<typeof createCatalogLoader>["load"]>} snap
 * @param {string} key
 */
function buildVirtualLeafCode(snap, key) {
  const enVal = snap.baseCatalog[key]
  const id = snap.keyToId.get(key)
  const isParam = snap.paramKeys.has(key)
  const lines = []
  if (isParam) {
    lines.push(`import { _t } from ${JSON.stringify(RUNTIME_SPECIFIER)};`)
  } else if (id !== undefined) {
    lines.push(`import { _m } from ${JSON.stringify(RUNTIME_SPECIFIER)};`)
  }
  lines.push(buildMessageExportLine(key, enVal, id, isParam), "")
  return lines.join("\n")
}

/**
 * @param {ReturnType<ReturnType<typeof createCatalogLoader>["load"]>} snap
 */
function buildVirtualDictManifestCode(snap) {
  return [
    `export const DICT_REV = ${JSON.stringify(snap.dictRev)};`,
    `export const LOCALE_DICT_FILES = ${JSON.stringify(snap.files)};`,
    `export const LOCALE_DICT_URLS = ${JSON.stringify(snap.urls)};`,
    "",
  ].join("\n")
}

/**
 * @typedef {{
 *   moduleGraph?: {
 *     getModuleById: (id: string) => unknown
 *     invalidateModule: (mod: unknown) => void
 *   }
 * }} VirtualPluginDevServer
 */

/**
 * Lightweight Vite plugin for Vitest and Storybook that resolves `#paraglide/*`
 * directly from `messages/<locale>.json` in memory, avoiding the 5,088-file
 * disk fan-out of `.cache/paraglide/messages/` while keeping production builds
 * on native Paraglide `message-modules` tree-shaking.
 *
 * @param {string} webRoot
 */
export function createParaglideVirtualPlugin(webRoot) {
  const loader = createCatalogLoader(webRoot)
  /** @type {VirtualPluginDevServer | null} */
  let devServer = null

  /** @param {string} filePath */
  function isCatalogInput(filePath) {
    const resolved = resolve(filePath)
    return resolved === loader.settingsPath
      || (resolved.startsWith(`${loader.messagesDir}/`) && resolved.endsWith(".json"))
      || (resolved.startsWith(`${loader.messagesDir}\\`) && resolved.endsWith(".json"))
  }

  function invalidateGraph() {
    loader.invalidate()
    if (!devServer?.moduleGraph) return
    for (const id of [RUNTIME_VIRTUAL_ID, BARREL_VIRTUAL_ID, DICT_MANIFEST_VIRTUAL_ID]) {
      const mod = devServer.moduleGraph.getModuleById(id)
      if (mod) devServer.moduleGraph.invalidateModule(mod)
    }
  }

  return {
    name: "alook-paraglide-virtual-messages",
    enforce: /** @type {"pre"} */ ("pre"),
    /** @param {VirtualPluginDevServer} server */
    configureServer(server) {
      devServer = server
    },
    /** @param {string} changedId */
    watchChange(changedId) {
      if (isCatalogInput(changedId)) invalidateGraph()
    },
    /** @param {string} id */
    resolveId(id) {
      if (id === RUNTIME_SPECIFIER) return RUNTIME_VIRTUAL_ID
      if (id === BARREL_SPECIFIER) return BARREL_VIRTUAL_ID
      if (id === DICT_MANIFEST_SPECIFIER) return DICT_MANIFEST_VIRTUAL_ID
      if (!id.startsWith(LEAF_SPECIFIER_PREFIX)) return null
      const key = id.slice(LEAF_SPECIFIER_PREFIX.length)
      if (!key || key === "$schema" || !VALID_IDENT_RE.test(key)) return null
      let snap = loader.load(true)
      if (!snap.keySet.has(key)) {
        snap = loader.load(false)
        if (!snap.keySet.has(key)) return null
      }
      return `${LEAF_VIRTUAL_PREFIX}${key}`
    },
    /** @param {string} id */
    load(id) {
      if (id === RUNTIME_VIRTUAL_ID) return buildVirtualRuntimeCode(loader.load(false))
      if (id === BARREL_VIRTUAL_ID) return buildVirtualBarrelCode(loader.load(false))
      if (id === DICT_MANIFEST_VIRTUAL_ID) return buildVirtualDictManifestCode(loader.load(false))
      if (id.startsWith(LEAF_VIRTUAL_PREFIX)) {
        const key = id.slice(LEAF_VIRTUAL_PREFIX.length)
        const snap = loader.load(false)
        if (!snap.keySet.has(key)) return null
        return buildVirtualLeafCode(snap, key)
      }
      return null
    },
  }
}

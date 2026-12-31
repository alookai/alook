import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const COMPILER_ARGS = [
  "compile", "--project", "./project.inlang",
  "--strategy", "custom-alookLocale", "baseLocale",
  "--disable-async-local-storage",
  "--output-structure", "message-modules", "--emit-ts-declarations",
  "--is-development", "false",
  "--no-emit-git-ignore", "--no-emit-prettier-ignore", "--no-emit-readme",
]
const MINIMAL_RUNTIME_VERSION = "alook-minimal-runtime-v9"
const PLACEHOLDER_RE = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g
const HAS_PLACEHOLDER_RE = /\{[a-zA-Z][a-zA-Z0-9_]*\}/

/** @param {unknown} value */
function serializeSafeJs(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

/** @param {string} template */
function compileIdenticalTemplateExpr(template) {
  let out = "`"
  let lastIndex = 0
  PLACEHOLDER_RE.lastIndex = 0
  let match
  while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
    out += escapeTemplateLiteralChunk(template.slice(lastIndex, match.index))
    out += `\${i?.${match[1]} ?? ""}`
    lastIndex = match.index + match[0].length
  }
  out += escapeTemplateLiteralChunk(template.slice(lastIndex))
  out += "`"
  return `(i) => ${out}`
}

/** @param {string} text */
function escapeTemplateLiteralChunk(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

/** @param {string} filePath */
function readRequiredUtf8(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing Paraglide input file: ${filePath}`)
  }
  return readFileSync(filePath, "utf8")
}

/** @param {unknown} settings */
function parseConfiguredLocales(settings) {
  const obj = /** @type {{ baseLocale?: unknown; locales?: unknown } | null} */ (settings)
  const baseLocale = typeof obj?.baseLocale === "string" ? obj.baseLocale : "en"
  const configured = Array.isArray(obj?.locales)
    ? obj.locales.filter((locale) => typeof locale === "string" && locale.length > 0)
    : [baseLocale]
  return { baseLocale, locales: [...new Set(configured.length > 0 ? configured : [baseLocale])] }
}

/**
 * Reads Paraglide locale settings and catalogs from disk and computes dense-array
 * per-locale dictionaries, content hashes, and URLs. Reuses `previous` when raw
 * input contents are unchanged.
 *
 * @param {string} [webRoot]
 * @param {ReturnType<typeof loadParaglideCatalogSnapshot> | null} [previous]
 */
export function loadParaglideCatalogSnapshot(webRoot = DEFAULT_WEB_ROOT, previous = null) {
  const resolvedRoot = resolve(webRoot)
  const settingsRaw = readRequiredUtf8(join(resolvedRoot, "project.inlang/settings.json"))
  const { baseLocale, locales } = parseConfiguredLocales(JSON.parse(settingsRaw))

  /** @type {string[]} */
  const rawParts = [settingsRaw]
  /** @type {Record<string, string>} */
  const rawByLocale = {}
  for (const loc of locales) {
    const raw = readRequiredUtf8(join(resolvedRoot, `messages/${loc}.json`))
    rawByLocale[loc] = raw
    rawParts.push(loc, raw)
  }
  const rawKey = rawParts.join("\0")
  if (previous && previous.rawKey === rawKey) return previous

  /** @type {Record<string, Record<string, string>>} */
  const catalogs = {}
  for (const loc of locales) {
    /** @type {Record<string, string>} */
    const entries = {}
    for (const [key, value] of Object.entries(JSON.parse(rawByLocale[loc]))) {
      if (key !== "$schema" && typeof value === "string") entries[key] = value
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
  const jsPayloads = {}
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
      `(function(g){var d=${serializeSafeJs(entries)},r=${JSON.stringify(dictRev)},l=${JSON.stringify(loc)};`
      + `g.__ALOOK_LOCALE_DICT__=d;g.__ALOOK_LOCALE_DICT_LOCALE__=l;g.__ALOOK_LOCALE_DICT_REV__=r;`
      + `(g.__ALOOK_LOCALE_DICTS__=g.__ALOOK_LOCALE_DICTS__||{})[l]={rev:r,d:d};})(globalThis);\n`
    const hash12 = createHash("sha256").update(jsPayload).digest("hex").slice(0, 12)
    const fileName = `${loc}.${hash12}.js`
    jsPayloads[loc] = jsPayload
    files[loc] = fileName
    urls[loc] = `/_next/static/i18n/${fileName}`
  }

  return {
    rawKey, baseLocale, locales, baseCatalog, allKeys, keySet, keyToId, paramKeys,
    dictRev, dicts, jsPayloads, files, urls,
  }
}

const NODE_DICT_LOADER_LINES = [
  "function _loadNodeDict(loc) {",
  "  if (typeof process === \"undefined\" || typeof process.getBuiltinModule !== \"function\") return null;",
  "  if (_nodeDicts?.has(loc)) return _nodeDicts.get(loc) ?? null;",
  "  if (typeof window !== \"undefined\") return null;",
  "  _nodeDicts ??= new Map();",
  "  try {",
  "    const fs = process.getBuiltinModule(\"node:fs\");",
  "    const path = process.getBuiltinModule(\"node:path\");",
  "    if (!fs || !path) { _nodeDicts.set(loc, null); return null; }",
  "    const candidates = [];",
  "    if (typeof __dirname === \"string\") {",
  "      candidates.push(path.join(__dirname, \"dicts\", `${loc}.json`));",
  "    } else {",
  "      const urlMod = process.getBuiltinModule(\"node:url\");",
  "      const stack = String(new Error().stack ?? \"\");",
  "      const re = /(?:\\(|at\\s+)([^()\\r\\n]+?runtime\\.js)(?:\\?[^:\\r\\n]*)?:\\d+:\\d+/;",
  "      const match = stack.match(re);",
  "      if (match) {",
  "        const raw = match[1];",
  "        const file = raw.startsWith(\"file:\") && urlMod ? urlMod.fileURLToPath(raw) : raw;",
  "        candidates.push(path.join(path.dirname(file), \"dicts\", `${loc}.json`));",
  "      }",
  "    }",
  "    if (typeof process.cwd === \"function\") {",
  "      const cwd = process.cwd();",
  "      candidates.push(path.join(cwd, \".cache/paraglide/dicts\", `${loc}.json`));",
  "      candidates.push(path.join(cwd, \"src/web/.cache/paraglide/dicts\", `${loc}.json`));",
  "    }",
  "    for (const filePath of candidates) {",
  "      if (!fs.existsSync(filePath)) continue;",
  "      const parsed = JSON.parse(fs.readFileSync(filePath, \"utf8\"));",
  "      if (parsed && parsed.rev === _DICT_REV && Array.isArray(parsed.d)) {",
  "        _nodeDicts.set(loc, parsed.d);",
  "        return parsed.d;",
  "      }",
  "    }",
  "  } catch {}",
  "  _nodeDicts.set(loc, null);",
  "  return null;",
  "}",
]

/**
 * Builds a minimal, side-effect-free, zero-URL-prefix Paraglide runtime (<1.2 KiB)
 * replacing Paraglide's 87 KiB monolith. Shared client JS inlines only `en`;
 * non-base locale templates live in content-hashed per-locale dict scripts
 * guarded by an 8-char `DICT_REV` hash and fail closed to exact `en` fallback.
 * When `inlineDicts` is provided (Vitest/Storybook), dicts are embedded in-memory.
 *
 * @param {{
 *   baseLocale: string
 *   locales: string[]
 *   dictRev: string
 *   inlineDicts?: Record<string, (string | 0)[]> | null
 * }} config
 */
export function buildMinimalParaglideRuntime({ baseLocale, locales, dictRev, inlineDicts = null }) {
  const uniqueLocales = [...new Set(locales)]
  const isSingleLocale = uniqueLocales.length <= 1
  const isVirtual = inlineDicts !== null
  const commonHeader = [
    "/* eslint-disable */",
    `export const baseLocale = ${JSON.stringify(baseLocale)};`,
    `export const locales = /** @type {const} */ (${JSON.stringify(uniqueLocales)});`,
    `export const strategy = ["custom-alookLocale", "baseLocale"];`,
    "export const isServer = typeof window === \"undefined\";",
    "export const isDevelopment = false;",
    `export const experimentalStaticLocale = ${isSingleLocale ? JSON.stringify(baseLocale) : "undefined"};`,
  ]
  if (isSingleLocale && !isVirtual) {
    return [
      ...commonHeader,
      "export function isLocale(locale) { return locale === baseLocale; }",
      "export function toLocale(value) {",
      "  return typeof value === \"string\" && value.toLowerCase() === baseLocale.toLowerCase()",
      "    ? baseLocale : undefined;",
      "}",
      "export function assertIsLocale(input) {",
      "  const loc = toLocale(input);",
      "  if (loc) return loc;",
      "  throw new Error(`Invalid locale: ${input}`);",
      "}",
      "export function defineCustomClientStrategy() {}",
      "export let getLocale = () => baseLocale;",
      "export let setLocale = (newLocale) => { assertIsLocale(newLocale); };",
      "export function overwriteGetLocale(fn) { getLocale = fn; }",
      "export function overwriteSetLocale(fn) { setLocale = fn; }",
      "",
    ].join("\n")
  }
  return [
    ...commonHeader,
    `const _DICT_REV = ${JSON.stringify(dictRev)};`,
    "const _P = /\\{([a-zA-Z][a-zA-Z0-9_]*)\\}/g;",
    "const _hasOwn = Object.prototype.hasOwnProperty;",
    ...(isVirtual
      ? [`const _DICTS = ${serializeSafeJs(inlineDicts)};`]
      : ["/** @type {Map<string, (string | 0)[] | null> | undefined} */", "let _nodeDicts;"]),
    "/** @type {Map<string, { getLocale: () => string | undefined; setLocale?: (l: string) => void }> | undefined} */",
    "let _customClientStrategies;",
    "/** @type {string | undefined} */",
    "let _overrideLocale;",
    "let _getLocaleOverwritten = false;",
    "export function isLocale(locale) {",
    "  return typeof locale === \"string\" && locales.includes(/** @type {any} */ (locale));",
    "}",
    "export function toLocale(value) {",
    "  if (typeof value !== \"string\") return undefined;",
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
    "  const custom = _customClientStrategies?.get(\"custom-alookLocale\")?.getLocale();",
    "  if (isLocale(custom)) return custom;",
    "  if (typeof window !== \"undefined\") {",
    "    const booted = /** @type {any} */ (globalThis).__ALOOK_LOCALE__;",
    "    if (isLocale(booted)) return booted;",
    "    try {",
    "      const m = document.cookie.match(/(?:^|;\\s*)alook_locale=([^;]*)/);",
    "      const raw = m ? decodeURIComponent(m[1]) : undefined;",
    "      if (isLocale(raw)) return raw;",
    "    } catch {}",
    "  } else if (typeof process !== \"undefined\" && process.env) {",
    "    const buildLocale = process.env.ALOOK_BUILD_LOCALE;",
    "    if (isLocale(buildLocale)) return buildLocale;",
    "  }",
    "  return baseLocale;",
    "};",
    "function _resolveLocale(o) {",
    "  if (o?.locale != null) return o.locale;",
    "  if (",
    "    typeof window !== \"undefined\"",
    "    && _overrideLocale === undefined",
    "    && !_customClientStrategies",
    "    && !_getLocaleOverwritten",
    "  ) {",
    "    const g = /** @type {any} */ (globalThis).__ALOOK_LOCALE__;",
    "    if (isLocale(g)) return g;",
    "  }",
    "  return getLocale();",
    "}",
    ...(isVirtual ? [] : NODE_DICT_LOADER_LINES),
    "function _getDict(loc) {",
    "  const g = /** @type {any} */ (globalThis);",
    "  if (g.__ALOOK_LOCALE_DICT_LOCALE__ === loc) {",
    "    if (g.__ALOOK_LOCALE_DICT_REV__ !== _DICT_REV) return null;",
    "    if (Array.isArray(g.__ALOOK_LOCALE_DICT__)) return g.__ALOOK_LOCALE_DICT__;",
    "  }",
    "  const map = g.__ALOOK_LOCALE_DICTS__;",
    "  if (map && _hasOwn.call(map, loc)) {",
    "    const entry = map[loc];",
    "    return entry && entry.rev === _DICT_REV && Array.isArray(entry.d) ? entry.d : null;",
    "  }",
    isVirtual
      ? "  return _hasOwn.call(_DICTS, loc) ? _DICTS[loc] : null;"
      : "  return _loadNodeDict(loc);",
    "}",
    "export function _m(id, en, o) {",
    "  const loc = _resolveLocale(o);",
    isVirtual
      ? "  if (loc === baseLocale || id < 0) return en;"
      : "  if (loc === baseLocale) return en;",
    "  const d = _getDict(loc);",
    "  const v = d ? d[id] : undefined;",
    "  return typeof v === \"string\" ? v : en;",
    "}",
    "export function _t(id, en, i, o) {",
    "  const tpl = _m(id, en, o);",
    "  if (!i) return tpl;",
    "  return tpl.replace(_P, (_, k) => {",
    "    const v = _hasOwn.call(i, k) ? i[k] : undefined;",
    "    return v == null ? \"\" : String(v);",
    "  });",
    "}",
    "export let setLocale = (newLocale) => {",
    "  _overrideLocale = assertIsLocale(newLocale);",
    "};",
    "export function overwriteGetLocale(fn) { _getLocaleOverwritten = true; getLocale = fn; }",
    "export function overwriteSetLocale(fn) { setLocale = fn; }",
    "",
  ].join("\n")
}

/**
 * Compacts Paraglide's generated leaf modules into `en`-only stubs backed by
 * content-hashed dense-array per-locale dictionary scripts under `dicts/`.
 *
 * @param {string} outDir
 * @param {ReturnType<typeof loadParaglideCatalogSnapshot>} snap
 */
function emitLocaleDictionariesAndCompactMessages(outDir, snap) {
  const dictsDir = join(outDir, "dicts")
  mkdirSync(dictsDir, { recursive: true })
  writeDictManifestFiles(dictsDir, {
    baseLocale: snap.baseLocale,
    locales: snap.locales,
    rev: snap.dictRev,
    files: snap.files,
    urls: snap.urls,
  })
  if (Object.keys(snap.dicts).length === 0) return

  for (const [loc, entries] of Object.entries(snap.dicts)) {
    writeFileSync(join(dictsDir, `${loc}.json`), JSON.stringify({ rev: snap.dictRev, d: entries }), "utf8")
    writeFileSync(join(dictsDir, snap.files[loc]), snap.jsPayloads[loc], "utf8")
  }

  const messagesDir = join(outDir, "messages")
  if (!existsSync(messagesDir)) return
  for (const key of snap.allKeys) {
    const filePath = join(messagesDir, `${key}.js`)
    if (!existsSync(filePath)) continue
    const baseVal = snap.baseCatalog[key]
    const id = snap.keyToId.get(key)
    const isParam = snap.paramKeys.has(key)
    let next
    if (id === undefined) {
      next = isParam
        ? `/* eslint-disable */\nexport const ${key} = ${compileIdenticalTemplateExpr(baseVal)};\n`
        : `/* eslint-disable */\nexport const ${key} = () => ${JSON.stringify(baseVal)};\n`
    } else {
      const helper = isParam ? "_t" : "_m"
      const body = isParam
        ? `(i, o) => _t(${id}, ${JSON.stringify(baseVal)}, i, o)`
        : `(_, o) => _m(${id}, ${JSON.stringify(baseVal)}, o)`
      next = `/* eslint-disable */\nimport { ${helper} } from '../runtime.js';\nexport const ${key} = ${body};\n`
    }
    writeFileSync(filePath, next, "utf8")
  }
}

/**
 * @param {{ rev: string; files: Record<string, string>; urls: Record<string, string> }} manifest
 * @param {{ includeTypeAnnotations?: boolean }} [options]
 */
export function buildDictManifestJs(manifest, { includeTypeAnnotations = false } = {}) {
  const filesExpr = includeTypeAnnotations
    ? `/** @type {const} */ (${JSON.stringify(manifest.files)})`
    : JSON.stringify(manifest.files)
  const urlsExpr = includeTypeAnnotations
    ? `/** @type {const} */ (${JSON.stringify(manifest.urls)})`
    : JSON.stringify(manifest.urls)
  return [
    ...(includeTypeAnnotations ? ["/* eslint-disable */"] : []),
    `export const DICT_REV = ${JSON.stringify(manifest.rev)};`,
    `export const LOCALE_DICT_FILES = ${filesExpr};`,
    `export const LOCALE_DICT_URLS = ${urlsExpr};`,
    "",
  ].join("\n")
}

/**
 * @param {string} dictsDir
 * @param {{
 *   baseLocale: string
 *   locales: string[]
 *   rev: string
 *   files: Record<string, string>
 *   urls: Record<string, string>
 * }} manifest
 */
function writeDictManifestFiles(dictsDir, manifest) {
  writeFileSync(join(dictsDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  writeFileSync(join(dictsDir, "manifest.js"), buildDictManifestJs(manifest, { includeTypeAnnotations: true }), "utf8")
  writeFileSync(
    join(dictsDir, "manifest.d.ts"),
    [
      "export declare const DICT_REV: string;",
      "export declare const LOCALE_DICT_FILES: Readonly<Record<string, string>>;",
      "export declare const LOCALE_DICT_URLS: Readonly<Record<string, string>>;",
      "",
    ].join("\n"),
    "utf8",
  )
}
const REQUIRED_OUTPUTS = [
  ".stamp",
  "messages.js",
  "messages.d.ts",
  "runtime.js",
  "runtime.d.ts",
  "dicts/manifest.json",
  "dicts/manifest.js",
  "dicts/manifest.d.ts",
]
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function resolvePackageDir(webRoot, pkgName) {
  const directDir = join(webRoot, "node_modules", ...pkgName.split("/"))
  if (existsSync(join(directDir, "package.json"))) return directDir
  const req = createRequire(join(webRoot, "package.json"))
  let dir = dirname(req.resolve(pkgName))
  while (true) {
    const candidate = join(dir, "package.json")
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"))
      if (parsed?.name === pkgName) return dir
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`Could not resolve installed package directory for ${pkgName} from ${webRoot}`)
}

function readInstalledVersion(webRoot, pkgName) {
  try {
    const pkg = JSON.parse(readFileSync(join(resolvePackageDir(webRoot, pkgName), "package.json"), "utf8"))
    return typeof pkg.version === "string" ? pkg.version : "unknown"
  } catch {
    return "unknown"
  }
}

export function readConfiguredLocales(webRoot = DEFAULT_WEB_ROOT) {
  return parseConfiguredLocales(JSON.parse(readRequiredUtf8(join(webRoot, "project.inlang/settings.json"))))
}

export function computeParaglideStamp(webRoot = DEFAULT_WEB_ROOT) {
  const hash = createHash("sha256")
  const { locales } = readConfiguredLocales(webRoot)
  const inputFiles = [
    "project.inlang/settings.json",
    ...[...new Set(locales)].sort().map((locale) => `messages/${locale}.json`),
  ]
  for (const rel of inputFiles) {
    const filePath = join(webRoot, rel)
    if (!existsSync(filePath)) {
      throw new Error(`Missing Paraglide input file: ${filePath}`)
    }
    hash.update(rel)
    hash.update("\0")
    hash.update(readFileSync(filePath))
    hash.update("\0")
  }
  hash.update(readInstalledVersion(webRoot, "@inlang/paraglide-js"))
  hash.update("\0")
  hash.update(readInstalledVersion(webRoot, "@inlang/plugin-message-format"))
  hash.update("\0")
  hash.update(COMPILER_ARGS.join("\0"))
  hash.update("\0")
  hash.update(MINIMAL_RUNTIME_VERSION)
  return hash.digest("hex")
}

export function isParaglideFresh(webRoot = DEFAULT_WEB_ROOT, expectedStamp = computeParaglideStamp(webRoot)) {
  const outDir = join(webRoot, ".cache/paraglide")
  for (const rel of REQUIRED_OUTPUTS) {
    if (!existsSync(join(outDir, rel))) return false
  }
  try {
    return readFileSync(join(outDir, ".stamp"), "utf8").trim() === expectedStamp
  } catch {
    return false
  }
}

function tryRemoveStaleLock(lockPath, staleLockMs) {
  try {
    const raw = readFileSync(lockPath, "utf8")
    const parsed = JSON.parse(raw)
    if (typeof parsed?.pid === "number" && !isProcessAlive(parsed.pid)) {
      unlinkSync(lockPath)
      return true
    }
  } catch {
    // Fall back to mtime age check when lock payload is empty/corrupt or unreadable.
  }
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs
    if (ageMs >= staleLockMs) {
      unlinkSync(lockPath)
      return true
    }
  } catch {
    return false
  }
  return false
}

function acquireLock(lockPath, { lockTimeoutMs, staleLockMs, pollMs }) {
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`
  const payload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() })
  const deadline = Date.now() + lockTimeoutMs
  while (true) {
    try {
      const fd = openSync(lockPath, "wx")
      try {
        writeFileSync(fd, payload, "utf8")
      } finally {
        closeSync(fd)
      }
      return token
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      if (tryRemoveStaleLock(lockPath, staleLockMs)) continue
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Paraglide compile lock (${lockPath}) after ${lockTimeoutMs}ms`)
      }
      sleepSync(pollMs)
    }
  }
}

function releaseLock(lockPath, token) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"))
    if (parsed?.token === token) unlinkSync(lockPath)
  } catch {
    // Lock already gone or replaced after expiry.
  }
}

function resolveParaglideCli(webRoot) {
  const pkgDir = resolvePackageDir(webRoot, "@inlang/paraglide-js")
  const pkgPath = join(pkgDir, "package.json")
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  const relBin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["paraglide-js"]
  if (!relBin) throw new Error(`Could not resolve paraglide-js binary from ${pkgPath}`)
  return resolve(pkgDir, relBin)
}

function atomicSwapDirectory(tmpDir, targetDir) {
  const backupDir = `${targetDir}.old-${process.pid}-${randomBytes(4).toString("hex")}`
  const hadExisting = existsSync(targetDir)
  if (hadExisting) renameSync(targetDir, backupDir)
  try {
    renameSync(tmpDir, targetDir)
  } catch (error) {
    if (hadExisting && existsSync(backupDir) && !existsSync(targetDir)) {
      try {
        renameSync(backupDir, targetDir)
      } catch {
        // Best-effort rollback before rethrowing.
      }
    }
    throw error
  }
  if (hadExisting) {
    rmSync(backupDir, { recursive: true, force: true })
  }
}

/**
 * @typedef {{
 *   force?: boolean
 *   lockTimeoutMs?: number
 *   staleLockMs?: number
 *   pollMs?: number
 *   runCompiler?: (ctx: { webRoot: string; outDir: string; args: string[] }) => void
 * }} EnsureParaglideOptions
 */

/** @param {string} [webRoot] @param {EnsureParaglideOptions} [options] */
export function ensureParaglide(
  webRoot = DEFAULT_WEB_ROOT,
  { force = false, lockTimeoutMs = 60_000, staleLockMs = 60_000, pollMs = 25, runCompiler = undefined } = {},
) {
  const resolvedRoot = resolve(webRoot)
  const stamp = computeParaglideStamp(resolvedRoot)
  if (!force && isParaglideFresh(resolvedRoot, stamp)) {
    return { compiled: false, stamp }
  }

  const cacheRoot = join(resolvedRoot, ".cache")
  mkdirSync(cacheRoot, { recursive: true })
  const lockPath = join(cacheRoot, "paraglide.lock")
  const targetDir = join(cacheRoot, "paraglide")
  const token = acquireLock(lockPath, { lockTimeoutMs, staleLockMs, pollMs })
  const tmpDir = join(cacheRoot, `.paraglide-tmp-${process.pid}-${randomBytes(4).toString("hex")}`)

  try {
    if (!force && isParaglideFresh(resolvedRoot, stamp)) {
      return { compiled: false, stamp }
    }
    mkdirSync(tmpDir, { recursive: true })
    if (runCompiler) {
      runCompiler({ webRoot: resolvedRoot, outDir: tmpDir, args: [...COMPILER_ARGS, "--outdir", tmpDir] })
    } else {
      const cliBin = resolveParaglideCli(resolvedRoot)
      const result = spawnSync(process.execPath, [cliBin, ...COMPILER_ARGS, "--outdir", tmpDir], {
        cwd: resolvedRoot,
        stdio: "pipe",
        encoding: "utf8",
      })
      if (result.error) throw result.error
      if (result.status !== 0) {
        const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
        throw new Error(`Paraglide compile failed (exit ${result.status ?? "null"})${output ? `:\n${output}` : ""}`)
      }
    }
    const runtimePath = join(tmpDir, "runtime.js")
    if (existsSync(runtimePath)) {
      const snap = loadParaglideCatalogSnapshot(resolvedRoot)
      emitLocaleDictionariesAndCompactMessages(tmpDir, snap)
      writeFileSync(
        runtimePath,
        buildMinimalParaglideRuntime({ baseLocale: snap.baseLocale, locales: snap.locales, dictRev: snap.dictRev }),
        "utf8",
      )
    }
    writeFileSync(join(tmpDir, ".stamp"), `${stamp}\n`, "utf8")
    atomicSwapDirectory(tmpDir, targetDir)
    return { compiled: true, stamp }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    releaseLock(lockPath, token)
  }
}

/**
 * Reads the compiled locale dictionary manifest from `.cache/paraglide/dicts/manifest.json`.
 *
 * @param {string} [webRoot]
 * @returns {{
 *   baseLocale: string
 *   locales: string[]
 *   rev: string
 *   files: Record<string, string>
 *   urls: Record<string, string>
 * }}
 */
export function readLocaleDictManifest(webRoot = DEFAULT_WEB_ROOT) {
  const manifestPath = join(resolve(webRoot), ".cache/paraglide/dicts/manifest.json")
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing Paraglide locale dict manifest: ${manifestPath}`)
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"))
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const force = process.argv.includes("--force")
  const result = ensureParaglide(DEFAULT_WEB_ROOT, { force })
  if (process.argv.includes("--verbose")) {
    console.log(`[paraglide] ${result.compiled ? "compiled" : "fresh"} (${result.stamp.slice(0, 12)})`)
  }
}

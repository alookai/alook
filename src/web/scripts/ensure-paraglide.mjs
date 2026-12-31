import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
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
const MINIMAL_RUNTIME_VERSION = "alook-minimal-runtime-v7"

/**
 * Builds a minimal, side-effect-free, zero-URL-prefix Paraglide runtime (<1 KiB)
 * replacing Paraglide's 87 KiB monolith so client bundles stay strictly within
 * / and /c budgets while supporting multi-locale custom-alookLocale resolution
 * across browser and static export SSR.
 *
 * @param {{ baseLocale: string; locales: string[] }} config
 */
function buildMinimalParaglideRuntime({ baseLocale, locales }) {
  const uniqueLocales = [...new Set(locales)]
  const isSingleLocale = uniqueLocales.length <= 1
  const commonHeader = [
    "/* eslint-disable */",
    `export const baseLocale = ${JSON.stringify(baseLocale)};`,
    `export const locales = /** @type {const} */ (${JSON.stringify(uniqueLocales)});`,
    `export const strategy = ["custom-alookLocale", "baseLocale"];`,
    "export const isServer = typeof window === \"undefined\";",
    "export const isDevelopment = false;",
    `export const experimentalStaticLocale = ${isSingleLocale ? JSON.stringify(baseLocale) : "undefined"};`,
  ]
  if (isSingleLocale) {
    return [
      ...commonHeader,
      "export function isLocale(locale) { return locale === baseLocale; }",
      "export function toLocale(value) {",
      "  return typeof value === \"string\" && value.toLowerCase() === baseLocale.toLowerCase() ? baseLocale : undefined;",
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
  const altLocale = uniqueLocales.find((loc) => loc !== baseLocale)
  const msgHelper = uniqueLocales.length === 2 && altLocale
    ? [
      "export function _m(a, b, o) {",
      `  if (o?.locale != null) return o.locale === ${JSON.stringify(altLocale)} ? b : a;`,
      "  if (",
      "    typeof window !== \"undefined\"",
      "    && _overrideLocale === undefined",
      "    && !_customClientStrategies",
      "    && !_getLocaleOverwritten",
      "  ) {",
      "    const g = /** @type {any} */ (globalThis).__ALOOK_LOCALE__;",
      `    if (g === ${JSON.stringify(altLocale)}) return b;`,
      "    if (g === baseLocale) return a;",
      "  }",
      `  return getLocale() === ${JSON.stringify(altLocale)} ? b : a;`,
      "}",
    ].join("\n")
    : "export function _m(m, o) { return m[o?.locale ?? getLocale()] ?? m[baseLocale]; }"
  return [
    ...commonHeader,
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
    msgHelper,
    "export let setLocale = (newLocale) => {",
    "  _overrideLocale = assertIsLocale(newLocale);",
    "};",
    "export function overwriteGetLocale(fn) { _getLocaleOverwritten = true; getLocale = fn; }",
    "export function overwriteSetLocale(fn) { setLocale = fn; }",
    "",
  ].join("\n")
}

const SIMPLE_DUAL_LOCALE_RE = new RegExp(
  "export const ([A-Za-z0-9_$]+) = [\\s\\S]*?\\(\\(inputs = \\{\\}, options = \\{\\}\\) => \\{\\n"
  + "\\tvoid inputs;\\n"
  + "\\tconst locale = experimentalStaticLocale \\?\\? options\\.locale \\?\\? getLocale\\(\\)\\n"
  + "\\tif \\(locale === (\"(?:[^\"\\\\]|\\\\.)*\")\\) return \\/\\*\\* @type \\{LocalizedString\\} \\*\\/ \\((\"(?:[^\"\\\\]|\\\\.)*\")\\)\\n"
  + "\\treturn \\/\\*\\* @type \\{LocalizedString\\} \\*\\/ \\((\"(?:[^\"\\\\]|\\\\.)*\")\\)\\n"
  + "\\}\\);",
)

const PARAM_DUAL_LOCALE_RE = new RegExp(
  "export const ([A-Za-z0-9_$]+) = [\\s\\S]*?\\(\\(i, options = \\{\\}\\) => \\{\\n"
  + "\\tconst locale = experimentalStaticLocale \\?\\? options\\.locale \\?\\? getLocale\\(\\)\\n"
  + "\\tif \\(locale === (\"(?:[^\"\\\\]|\\\\.)*\")\\) return \\/\\*\\* @type \\{LocalizedString\\} \\*\\/ "
  + "\\((`(?:[^`\\\\]|\\\\.)*`)\\)\\n"
  + "\\treturn \\/\\*\\* @type \\{LocalizedString\\} \\*\\/ \\((`(?:[^`\\\\]|\\\\.)*`)\\)\\n"
  + "\\}\\);",
)

/**
 * Compacts Paraglide's generated multi-locale leaf modules so Turbopack emits
 * a single shared `_m` lookup instead of repeating `experimentalStaticLocale ??
 * options.locale ?? getLocale()` in every message chunk. Type declarations
 * (`.d.ts`) and runtime `(inputs, options)` semantics remain identical.
 *
 * @param {string} outDir
 * @param {{ baseLocale: string; locales: string[] }} config
 */
function compactCompiledMessages(outDir, { baseLocale, locales }) {
  const uniqueLocales = [...new Set(locales)]
  if (uniqueLocales.length <= 1) return
  const messagesDir = join(outDir, "messages")
  if (!existsSync(messagesDir)) return
  const altLocale = uniqueLocales.length === 2
    ? uniqueLocales.find((loc) => loc !== baseLocale)
    : undefined
  const expectedAltLit = altLocale ? JSON.stringify(altLocale) : null

  for (const entry of readdirSync(messagesDir)) {
    if (!entry.endsWith(".js") || entry === "_index.js") continue
    const filePath = join(messagesDir, entry)
    const src = readFileSync(filePath, "utf8")
    if (expectedAltLit) {
      const match = src.match(SIMPLE_DUAL_LOCALE_RE)
      if (match) {
        const [, exportName, branchLocaleLit, altValLit, baseValLit] = match
        if (branchLocaleLit === expectedAltLit) {
          const next = baseValLit === altValLit
            ? `/* eslint-disable */\nexport const ${exportName} = () => ${baseValLit};\n`
            : `/* eslint-disable */\nimport { _m } from '../runtime.js';\nexport const ${exportName} = (_, o) => _m(${baseValLit}, ${altValLit}, o);\n`
          writeFileSync(filePath, next, "utf8")
          continue
        }
      }
      const paramMatch = src.match(PARAM_DUAL_LOCALE_RE)
      if (paramMatch) {
        const [, exportName, branchLocaleLit, altTplLit, baseTplLit] = paramMatch
        if (branchLocaleLit === expectedAltLit) {
          const lines = baseTplLit === altTplLit
            ? [
                "/* eslint-disable */",
                `export const ${exportName} = (i) => ${baseTplLit}`,
                "",
              ]
            : [
                "/* eslint-disable */",
                "import { _m } from '../runtime.js'",
                `export const ${exportName} = (i, o) => _m(${baseTplLit}, ${altTplLit}, o)`,
                "",
              ]
          writeFileSync(filePath, lines.join("\n"), "utf8")
          continue
        }
      }
    }
    if (src.includes("experimentalStaticLocale")) {
      const compacted = src
        .replace(
          "import { getLocale, experimentalStaticLocale } from '../runtime.js';",
          "import { getLocale } from '../runtime.js';",
        )
        .replaceAll("experimentalStaticLocale ?? ", "")
      writeFileSync(filePath, compacted, "utf8")
    }
  }
}
const REQUIRED_OUTPUTS = [".stamp", "messages.js", "messages.d.ts", "runtime.js", "runtime.d.ts"]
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
  const settingsPath = join(webRoot, "project.inlang/settings.json")
  if (!existsSync(settingsPath)) {
    throw new Error(`Missing Paraglide input file: ${settingsPath}`)
  }
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
  const baseLocale = typeof settings?.baseLocale === "string" ? settings.baseLocale : "en"
  const locales = Array.isArray(settings?.locales)
    ? settings.locales.filter((locale) => typeof locale === "string" && locale.length > 0)
    : [baseLocale]
  return { baseLocale, locales }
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
      const configured = readConfiguredLocales(resolvedRoot)
      writeFileSync(runtimePath, buildMinimalParaglideRuntime(configured), "utf8")
      compactCompiledMessages(tmpDir, configured)
    }
    writeFileSync(join(tmpDir, ".stamp"), `${stamp}\n`, "utf8")
    atomicSwapDirectory(tmpDir, targetDir)
    return { compiled: true, stamp }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    releaseLock(lockPath, token)
  }
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const force = process.argv.includes("--force")
  const result = ensureParaglide(DEFAULT_WEB_ROOT, { force })
  if (process.argv.includes("--verbose")) {
    console.log(`[paraglide] ${result.compiled ? "compiled" : "fresh"} (${result.stamp.slice(0, 12)})`)
  }
}

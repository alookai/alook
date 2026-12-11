import { existsSync, readdirSync, statSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { experimental_readRawConfig } from "wrangler"
import { inspectWorkerEntryScheduled } from "./worker-entry-scheduled-ast"

export { inspectWorkerEntryScheduled } from "./worker-entry-scheduled-ast"

export interface WorkerCronEntryReport {
  configPath: string
  entryPath: string | null
  hasScheduled: boolean
  topLevelCrons: readonly string[] | null
  envCrons: Record<string, readonly string[] | null>
}

export interface WorkerCronContractReport {
  workers: WorkerCronEntryReport[]
  violations: string[]
}

interface RawWranglerTriggers {
  crons?: unknown
}

interface RawWranglerEnvConfig {
  main?: unknown
  triggers?: RawWranglerTriggers
}

interface RawWranglerConfig {
  main?: unknown
  triggers?: RawWranglerTriggers
  env?: Record<string, RawWranglerEnvConfig | undefined>
}

const WRANGLER_CONFIG_NAMES = new Set(["wrangler.toml", "wrangler.jsonc", "wrangler.json"])

const SKIPPED_DIRS = new Set([
  "node_modules", "dist", "bundled", ".cache", ".next", ".open-next", ".turbo",
  ".wrangler", ".render-deps", "storybook-static", "coverage", ".git", "gen",
  "target", "__fixtures__", "test-fixtures",
])

const RESOLVABLE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".cjs", ".jsx"] as const

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isFile(filePath: string): boolean {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false
}

export function discoverWranglerConfigs(root: string, scanSubdir = "src"): string[] {
  const startDir = resolve(root, scanSubdir)
  if (!existsSync(startDir)) return []
  const found: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        walk(fullPath)
        continue
      }
      if (!entry.isFile() && (!entry.isSymbolicLink() || !isFile(fullPath))) continue
      if (WRANGLER_CONFIG_NAMES.has(entry.name)) {
        found.push(relative(root, fullPath).replaceAll("\\", "/"))
      }
    }
  }
  walk(startDir)
  found.sort(compareCodePoint)
  return found
}

function resolveEntryFile(configDir: string, specifier: string): string | null {
  const raw = resolve(configDir, specifier)
  if (isFile(raw)) return raw
  for (const ext of RESOLVABLE_EXTS) {
    if (isFile(`${raw}${ext}`)) return `${raw}${ext}`
  }
  for (const ext of RESOLVABLE_EXTS) {
    const indexCandidate = resolve(raw, `index${ext}`)
    if (isFile(indexCandidate)) return indexCandidate
  }
  return null
}

function parseCronsList(
  rawTriggers: RawWranglerTriggers | undefined,
): { ok: true; crons: string[] } | { ok: false; reason: string } {
  if (!rawTriggers || rawTriggers.crons === undefined) {
    return { ok: false, reason: "missing explicit triggers.crons (declare triggers.crons = [] when no cron is used)" }
  }
  if (!Array.isArray(rawTriggers.crons)) {
    return { ok: false, reason: `triggers.crons must be an array of cron strings, got ${typeof rawTriggers.crons}` }
  }
  const crons: string[] = []
  for (const item of rawTriggers.crons) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, reason: `triggers.crons contains an invalid non-string or blank entry: ${JSON.stringify(item)}` }
    }
    crons.push(item)
  }
  return { ok: true, crons }
}

export function validateWorkerCronContracts(
  root: string,
  options?: { scanSubdir?: string },
): WorkerCronContractReport {
  const configRelPaths = discoverWranglerConfigs(root, options?.scanSubdir ?? "src")
  const workers: WorkerCronEntryReport[] = []
  const violations: string[] = []

  for (const relConfig of configRelPaths) {
    const fullConfig = resolve(root, relConfig)
    let rawConfig: RawWranglerConfig
    try {
      rawConfig = experimental_readRawConfig({ config: fullConfig }).rawConfig as RawWranglerConfig
    } catch (error) {
      violations.push(
        `${relConfig}: failed to parse Wrangler config (${error instanceof Error ? error.message : String(error)}).`,
      )
      workers.push({ configPath: relConfig, entryPath: null, hasScheduled: false, topLevelCrons: null, envCrons: {} })
      continue
    }

    if (typeof rawConfig.main !== "string" || rawConfig.main.trim().length === 0) {
      violations.push(`${relConfig}: missing non-empty "main" worker entry path.`)
      workers.push({ configPath: relConfig, entryPath: null, hasScheduled: false, topLevelCrons: null, envCrons: {} })
      continue
    }

    const configDir = dirname(fullConfig)
    const entryFull = resolveEntryFile(configDir, rawConfig.main)
    if (!entryFull) {
      violations.push(`${relConfig}: main entry "${rawConfig.main}" does not resolve to an existing file.`)
      workers.push({ configPath: relConfig, entryPath: null, hasScheduled: false, topLevelCrons: null, envCrons: {} })
      continue
    }

    const entryRel = relative(root, entryFull).replaceAll("\\", "/")
    const inspected = inspectWorkerEntryScheduled(entryFull)
    if (!inspected.foundDefaultExport) {
      violations.push(`${relConfig}: worker entry "${entryRel}" has no default export.`)
    }

    const topParsed = parseCronsList(rawConfig.triggers)
    if (!topParsed.ok) {
      violations.push(`${relConfig}: ${topParsed.reason}.`)
    } else if (inspected.hasScheduled && topParsed.crons.length === 0) {
      violations.push(
        `${relConfig}: worker entry "${entryRel}" exports scheduled(), so top-level triggers.crons must be non-empty.`,
      )
    } else if (!inspected.hasScheduled && topParsed.crons.length > 0) {
      violations.push(
        `${relConfig}: worker entry "${entryRel}" does not export scheduled(), so top-level triggers.crons must be [] (found ${JSON.stringify(topParsed.crons)}).`,
      )
    }

    const envCrons: Record<string, readonly string[] | null> = {}
    if (rawConfig.env && typeof rawConfig.env === "object") {
      for (const envName of Object.keys(rawConfig.env).sort(compareCodePoint)) {
        const envConfig = rawConfig.env[envName]
        if (!envConfig || typeof envConfig !== "object") continue

        let envHasScheduled = inspected.hasScheduled
        let envEntryRel = entryRel
        let envMainOverridden = false
        if (envConfig.main !== undefined) {
          envMainOverridden = true
          if (typeof envConfig.main !== "string" || envConfig.main.trim().length === 0) {
            violations.push(`${relConfig} [env.${envName}]: invalid non-empty "main" worker entry path.`)
            envCrons[envName] = null
            continue
          }
          const resolvedEnvEntry = resolveEntryFile(configDir, envConfig.main)
          if (!resolvedEnvEntry) {
            violations.push(`${relConfig} [env.${envName}]: main entry "${envConfig.main}" does not exist.`)
            envCrons[envName] = null
            continue
          }
          envEntryRel = relative(root, resolvedEnvEntry).replaceAll("\\", "/")
          const envInspected = inspectWorkerEntryScheduled(resolvedEnvEntry)
          if (!envInspected.foundDefaultExport) {
            violations.push(`${relConfig} [env.${envName}]: worker entry "${envEntryRel}" has no default export.`)
          }
          envHasScheduled = envInspected.hasScheduled
        }

        if (envConfig.triggers !== undefined) {
          const envParsed = parseCronsList(envConfig.triggers)
          if (!envParsed.ok) {
            violations.push(`${relConfig} [env.${envName}]: ${envParsed.reason}.`)
            envCrons[envName] = null
          } else {
            envCrons[envName] = envParsed.crons
            if (!envHasScheduled && envParsed.crons.length > 0) {
              violations.push(
                `${relConfig} [env.${envName}]: worker entry "${envEntryRel}" does not export scheduled(), so env.${envName}.triggers.crons must be [] (found ${JSON.stringify(envParsed.crons)}).`,
              )
            }
          }
        } else {
          const inherited = topParsed.ok ? topParsed.crons : null
          envCrons[envName] = inherited
          if (!envHasScheduled && inherited && inherited.length > 0) {
            violations.push(
              `${relConfig} [env.${envName}]: worker entry "${envEntryRel}" does not export scheduled() but inherits non-empty triggers.crons (${JSON.stringify(inherited)}).`,
            )
          } else if (envMainOverridden && envHasScheduled && inherited && inherited.length === 0) {
            violations.push(
              `${relConfig} [env.${envName}]: worker entry "${envEntryRel}" exports scheduled() but inherits empty triggers.crons = []; declare env.${envName}.triggers.crons explicitly.`,
            )
          }
        }
      }
    }

    workers.push({
      configPath: relConfig,
      entryPath: entryRel,
      hasScheduled: inspected.hasScheduled,
      topLevelCrons: topParsed.ok ? topParsed.crons : null,
      envCrons,
    })
  }

  return { workers, violations }
}

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, extname, relative, resolve } from "node:path"
import ts from "typescript"
import { experimental_readRawConfig } from "wrangler"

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

export type WorkerScheduledInspection =
  | { ok: true; hasScheduled: boolean }
  | { ok: false; reason: string }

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

function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".tsx") return ts.ScriptKind.TSX
  if (ext === ".jsx") return ts.ScriptKind.JSX
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS
  return ts.ScriptKind.TS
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

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function staticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpression(name.expression)
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
  }
  return null
}

function isExplicitUndefined(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  return (ts.isIdentifier(inner) && inner.text === "undefined") || ts.isVoidExpression(inner)
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)
}

export function inspectWorkerEntryScheduled(entryPath: string): WorkerScheduledInspection {
  const source = readFileSync(entryPath, "utf8")
  const sf = ts.createSourceFile(entryPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(entryPath))

  const constValues = new Map<string, ts.Expression>()
  const classes = new Map<string, ts.ClassDeclaration>()
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) constValues.set(decl.name.text, decl.initializer)
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      classes.set(stmt.name.text, stmt)
    }
  }

  const inspectClass = (cls: ts.ClassLikeDeclaration, seen: Set<string>): WorkerScheduledInspection => {
    let hasScheduled = false
    for (const clause of cls.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
      const baseExpr = clause.types[0]?.expression
      if (baseExpr && ts.isIdentifier(baseExpr)) {
        const localBase = classes.get(baseExpr.text)
        if (localBase && !seen.has(`class:${baseExpr.text}`)) {
          seen.add(`class:${baseExpr.text}`)
          const baseRes = inspectClass(localBase, seen)
          if (!baseRes.ok) return baseRes
          hasScheduled = baseRes.hasScheduled
        }
      }
    }
    for (const member of cls.members) {
      if (
        hasModifier(member, ts.SyntaxKind.StaticKeyword)
        || hasModifier(member, ts.SyntaxKind.DeclareKeyword)
        || hasModifier(member, ts.SyntaxKind.AbstractKeyword)
      ) {
        continue
      }
      if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) {
        if (staticPropertyName(member.name) === "scheduled") hasScheduled = true
      } else if (ts.isPropertyDeclaration(member) && staticPropertyName(member.name) === "scheduled") {
        hasScheduled = Boolean(member.initializer && !isExplicitUndefined(member.initializer))
      }
    }
    return { ok: true, hasScheduled }
  }

  const inspectObject = (obj: ts.ObjectLiteralExpression, seen: Set<string>): WorkerScheduledInspection => {
    let state: "present" | "absent" | "opaque" = "absent"
    for (const prop of obj.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const spreadRes = inspectExpr(prop.expression, new Set(seen))
        if (!spreadRes.ok) {
          state = "opaque"
        } else if (spreadRes.hasScheduled) {
          state = "present"
        }
        continue
      }
      if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop)) {
        if (staticPropertyName(prop.name) === "scheduled") state = "present"
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "scheduled") {
        const localInit = constValues.get("scheduled")
        state = localInit && isExplicitUndefined(localInit) ? "absent" : "present"
      } else if (ts.isPropertyAssignment(prop) && staticPropertyName(prop.name) === "scheduled") {
        state = isExplicitUndefined(prop.initializer) ? "absent" : "present"
      }
    }
    if (state === "opaque") {
      return {
        ok: false,
        reason: "default export spreads an opaque expression without an explicit scheduled member",
      }
    }
    return { ok: true, hasScheduled: state === "present" }
  }

  const inspectExpr = (expr: ts.Expression, seen: Set<string>): WorkerScheduledInspection => {
    const inner = unwrapExpression(expr)
    if (ts.isObjectLiteralExpression(inner)) return inspectObject(inner, seen)
    if (ts.isClassExpression(inner)) return inspectClass(inner, seen)
    if (ts.isIdentifier(inner)) {
      if (seen.has(`id:${inner.text}`)) {
        return { ok: false, reason: `cyclic default export reference "${inner.text}"` }
      }
      seen.add(`id:${inner.text}`)
      const localInit = constValues.get(inner.text)
      if (localInit) return inspectExpr(localInit, seen)
      const localClass = classes.get(inner.text)
      if (localClass) return inspectClass(localClass, seen)
      return {
        ok: false,
        reason: `default export identifier "${inner.text}" is not a same-file const or class`,
      }
    }
    return {
      ok: false,
      reason: "default export must be a plain object literal, same-file const, or class declaration (dynamic factories are rejected fail-closed)",
    }
  }

  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      return inspectExpr(stmt.expression, new Set())
    }
    if (
      ts.isClassDeclaration(stmt)
      && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
      && hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
    ) {
      return inspectClass(stmt, new Set())
    }
    if (
      ts.isExportDeclaration(stmt)
      && !stmt.isTypeOnly
      && stmt.exportClause
      && ts.isNamedExports(stmt.exportClause)
    ) {
      const defSpec = stmt.exportClause.elements.find((e) => !e.isTypeOnly && e.name.text === "default")
      if (defSpec) {
        if (stmt.moduleSpecifier) {
          return {
            ok: false,
            reason: "cross-file default re-export is rejected fail-closed; export a local object or class",
          }
        }
        const targetName = defSpec.propertyName?.text ?? defSpec.name.text
        return inspectExpr(ts.factory.createIdentifier(targetName), new Set())
      }
    }
  }

  return { ok: false, reason: "worker entry has no default export" }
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
    const hasScheduled = inspected.ok ? inspected.hasScheduled : false
    if (!inspected.ok) {
      violations.push(`${relConfig}: worker entry "${entryRel}": ${inspected.reason}.`)
    }

    const topParsed = parseCronsList(rawConfig.triggers)
    if (!topParsed.ok) {
      violations.push(`${relConfig}: ${topParsed.reason}.`)
    } else if (inspected.ok) {
      if (hasScheduled && topParsed.crons.length === 0) {
        violations.push(
          `${relConfig}: worker entry "${entryRel}" exports scheduled(), so top-level triggers.crons must be non-empty.`,
        )
      } else if (!hasScheduled && topParsed.crons.length > 0) {
        violations.push(
          `${relConfig}: worker entry "${entryRel}" does not export scheduled(), so top-level triggers.crons must be [] (found ${JSON.stringify(topParsed.crons)}).`,
        )
      }
    }

    const envCrons: Record<string, readonly string[] | null> = {}
    if (rawConfig.env && typeof rawConfig.env === "object") {
      for (const envName of Object.keys(rawConfig.env).sort(compareCodePoint)) {
        const envConfig = rawConfig.env[envName]
        if (!envConfig || typeof envConfig !== "object") continue

        let envOk = inspected.ok
        let envHasScheduled = hasScheduled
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
          envOk = envInspected.ok
          envHasScheduled = envInspected.ok ? envInspected.hasScheduled : false
          if (!envInspected.ok) {
            violations.push(`${relConfig} [env.${envName}]: worker entry "${envEntryRel}": ${envInspected.reason}.`)
          }
        }

        if (envConfig.triggers !== undefined) {
          const envParsed = parseCronsList(envConfig.triggers)
          if (!envParsed.ok) {
            violations.push(`${relConfig} [env.${envName}]: ${envParsed.reason}.`)
            envCrons[envName] = null
          } else {
            envCrons[envName] = envParsed.crons
            if (envOk && !envHasScheduled && envParsed.crons.length > 0) {
              violations.push(
                `${relConfig} [env.${envName}]: worker entry "${envEntryRel}" does not export scheduled(), so env.${envName}.triggers.crons must be [] (found ${JSON.stringify(envParsed.crons)}).`,
              )
            }
          }
        } else {
          const inherited = topParsed.ok ? topParsed.crons : null
          envCrons[envName] = inherited
          if (envOk && !envHasScheduled && inherited && inherited.length > 0) {
            violations.push(
              `${relConfig} [env.${envName}]: worker entry "${envEntryRel}" does not export scheduled() but inherits non-empty triggers.crons (${JSON.stringify(inherited)}).`,
            )
          } else if (envOk && envMainOverridden && envHasScheduled && inherited && inherited.length === 0) {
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
      hasScheduled,
      topLevelCrons: topParsed.ok ? topParsed.crons : null,
      envCrons,
    })
  }

  return { workers, violations }
}

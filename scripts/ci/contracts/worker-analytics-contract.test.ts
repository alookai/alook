import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { experimental_readRawConfig } from "wrangler"
import { lineOf, propName, scriptKindFor, TEST_FILE_RE, toPosix, unwrap, walkRepoFiles } from "./ast-scan-helpers"
import { discoverWranglerConfigs } from "./worker-cron-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|mjs|js)$/
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".mjs", ".js"] as const

interface EventsContract { kinds: string[]; outcomes: string[]; appVersionBlobIndex: number }
type AppVersionState = "valid" | "invalid" | "absent"

const parseTs = (file: string, src = readFileSync(file, "utf8")) =>
  ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, scriptKindFor(file))
const ident = (e: ts.Expression) => (ts.isIdentifier(unwrap(e)) ? (unwrap(e) as ts.Identifier).text : null)
const walkAst = (root: ts.Node, fn: (n: ts.Node) => void): void => {
  fn(root)
  ts.forEachChild(root, (c) => walkAst(c, fn))
}
const topDecls = (stmts: ts.NodeArray<ts.Statement>) =>
  stmts.flatMap((s) => (ts.isVariableStatement(s) ? s.declarationList.declarations.map((d) => ({ stmt: s, decl: d })) : []))
const namedImports = (stmt: ts.ImportDeclaration) =>
  stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)
    ? stmt.importClause.namedBindings.elements.filter((el) => !el.isTypeOnly)
    : []

function parseAnalyticsEventsContract(root: string): EventsContract {
  const sf = parseTs(resolve(root, "src/shared/src/analytics/events.ts"))
  const arrays = new Map<string, string[]>()
  for (const { decl } of topDecls(sf.statements)) {
    const init = decl.initializer ? unwrap(decl.initializer) : undefined
    if (ts.isIdentifier(decl.name) && init && ts.isArrayLiteralExpression(init)) {
      arrays.set(decl.name.text, init.elements.flatMap((el) => (ts.isStringLiteralLike(unwrap(el)) ? [(unwrap(el) as ts.StringLiteralLike).text] : [])))
    }
  }
  let appVersionBlobIndex = -1
  const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "toAnalyticsEngineDataPoint")
  if (fn?.body) {
    walkAst(fn.body, (n) => {
      if (ts.isPropertyAssignment(n) && propName(n.name) === "blobs" && ts.isArrayLiteralExpression(unwrap(n.initializer))) {
        appVersionBlobIndex = (unwrap(n.initializer) as ts.ArrayLiteralExpression).elements
          .findIndex((el) => ts.isPropertyAccessExpression(unwrap(el)) && (unwrap(el) as ts.PropertyAccessExpression).name.text === "appVersion")
      }
    })
  }
  return { kinds: arrays.get("ANALYTICS_EVENT_KINDS") ?? [], outcomes: arrays.get("ANALYTICS_EVENT_OUTCOMES") ?? [], appVersionBlobIndex }
}

function alookAnalyticsBindings(raw: Record<string, unknown>): Set<string> {
  const envLists = raw.env && typeof raw.env === "object"
    ? Object.values(raw.env as Record<string, Record<string, unknown> | undefined>).map((e) => e?.analytics_engine_datasets)
    : []
  const bindings = new Set<string>()
  for (const list of [raw.analytics_engine_datasets, ...envLists]) {
    if (!Array.isArray(list)) continue
    for (const item of list as Array<{ binding?: unknown; dataset?: unknown }>) {
      if (typeof item?.binding === "string" && typeof item?.dataset === "string"
        && (item.dataset === "alook_analytics" || item.dataset.startsWith("alook_analytics_"))) bindings.add(item.binding)
    }
  }
  return bindings
}

function validateWorkerAnalyticsAppVersion(root: string, appVersionBlobIndex: number) {
  const workers: string[] = []
  const violations: string[] = []
  for (const relConfig of discoverWranglerConfigs(root, "src")) {
    const fullConfig = resolve(root, relConfig)
    const bindings = alookAnalyticsBindings(experimental_readRawConfig({ config: fullConfig }).rawConfig as Record<string, unknown>)
    if (bindings.size === 0) continue
    workers.push(relConfig)
    const workerDir = dirname(fullConfig)
    const pkgPath = resolve(workerDir, "package.json")
    const relPkg = toPosix(relative(root, pkgPath))
    const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown } : null
    if (!pkg || typeof pkg.version !== "string" || !pkg.version.trim()) {
      violations.push(`${relConfig}: missing non-empty version in ${relPkg}`)
      continue
    }
    const exportedDefaults = new Map<string, Set<string>>()
    const files = walkRepoFiles(root, [toPosix(relative(root, resolve(workerDir, "src")))], (r) => SOURCE_EXT_RE.test(r) && !TEST_FILE_RE.test(r))
    const fileInfo = files.map(({ file: rel, source }) => {
      const abs = resolve(root, rel)
      const sf = parseTs(abs, source)
      const pkgDefaults = new Set<string>()
      const pkgVersions = new Set<string>()
      const recorderIds = new Set<string>()
      const imports = sf.statements.filter((s): s is ts.ImportDeclaration => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier))
      for (const stmt of imports) {
        const spec = (stmt.moduleSpecifier as ts.StringLiteral).text
        if (spec.startsWith(".") && resolve(dirname(abs), spec) === pkgPath) {
          if (stmt.importClause?.name) pkgDefaults.add(stmt.importClause.name.text)
          if (stmt.importClause?.namedBindings && ts.isNamespaceImport(stmt.importClause.namedBindings)) pkgDefaults.add(stmt.importClause.namedBindings.name.text)
          namedImports(stmt).forEach((el) => { if ((el.propertyName?.text ?? el.name.text) === "version") pkgVersions.add(el.name.text) })
        } else if (spec === "@alook/shared/analytics" || spec === "@alook/shared") {
          namedImports(stmt).forEach((el) => { if ((el.propertyName?.text ?? el.name.text) === "recordWorkerAnalyticsEvent") recorderIds.add(el.name.text) })
        }
      }
      const isPkgVersion = (e: ts.Expression) => {
        const inner = unwrap(e)
        if (ts.isIdentifier(inner)) return pkgVersions.has(inner.text)
        return ts.isPropertyAccessExpression(inner) && inner.name.text === "version" && pkgDefaults.has(ident(inner.expression) ?? "")
      }
      const evalObj = (obj: ts.ObjectLiteralExpression, resolveSpread: (e: ts.Expression) => AppVersionState): AppVersionState => {
        let state: AppVersionState = "absent"
        for (const p of obj.properties) {
          if (ts.isSpreadAssignment(p)) {
            const spread = resolveSpread(p.expression)
            if (spread !== "absent") state = spread
          } else if (ts.isPropertyAssignment(p) && propName(p.name) === "appVersion") {
            state = isPkgVersion(p.initializer) ? "valid" : "invalid"
          } else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "appVersion") {
            state = pkgVersions.has("appVersion") ? "valid" : "invalid"
          } else if ((ts.isGetAccessorDeclaration(p) || ts.isMethodDeclaration(p)) && propName(p.name) === "appVersion") {
            state = "invalid"
          }
        }
        return state
      }
      const validDefaults = new Set<string>()
      const exported = new Set<string>()
      const resolveTop = (e: ts.Expression): AppVersionState => {
        const inner = unwrap(e)
        if (ts.isObjectLiteralExpression(inner)) return evalObj(inner, resolveTop)
        return ts.isIdentifier(inner) && validDefaults.has(inner.text) ? "valid" : "invalid"
      }
      for (const { stmt, decl } of topDecls(sf.statements)) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
        const init = unwrap(decl.initializer)
        if (isPkgVersion(init)) pkgVersions.add(decl.name.text)
        else if (ts.isObjectLiteralExpression(init) && evalObj(init, resolveTop) === "valid") {
          validDefaults.add(decl.name.text)
          if (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exported.add(decl.name.text)
        }
      }
      if (exported.size > 0) exportedDefaults.set(abs, exported)
      return { rel, abs, sf, imports, isPkgVersion, evalObj, validDefaults, recorderIds }
    })

    let verifiedSites = 0
    const before = violations.length
    for (const info of fileInfo) {
      for (const stmt of info.imports) {
        const spec = (stmt.moduleSpecifier as ts.StringLiteral).text
        if (!spec.startsWith(".")) continue
        const base = resolve(dirname(info.abs), spec.replace(/\.[cm]?js$/, ""))
        const target = RESOLVE_EXTS.map((ext) => `${base}${ext}`).find((p) => existsSync(p))
        const targetExports = target ? exportedDefaults.get(target) : undefined
        if (targetExports) namedImports(stmt).forEach((el) => { if (targetExports.has(el.propertyName?.text ?? el.name.text)) info.validDefaults.add(el.name.text) })
      }
      const datasetBindings = new Map<string, string>()
      const resolveBinding = (e: ts.Expression) => {
        const inner = unwrap(e)
        return ts.isPropertyAccessExpression(inner) ? inner.name.text : ts.isIdentifier(inner) ? (datasetBindings.get(inner.text) ?? null) : null
      }
      const resolveExpr = (expr: ts.Expression, ctx: ts.Node): AppVersionState => {
        const inner = unwrap(expr)
        if (ts.isObjectLiteralExpression(inner)) return info.evalObj(inner, (e) => resolveExpr(e, ctx))
        if (ts.isConditionalExpression(inner)) {
          const a = resolveExpr(inner.whenTrue, ctx)
          const b = resolveExpr(inner.whenFalse, ctx)
          if (a === "valid" && b === "valid") return "valid"
          return a === "absent" && b === "absent" ? "absent" : "invalid"
        }
        if (ts.isIdentifier(inner)) {
          if (info.validDefaults.has(inner.text)) return "valid"
          for (let cur: ts.Node | undefined = ctx.parent; cur; cur = cur.parent) {
            const param = ts.isFunctionLike(cur) ? cur.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === inner.text) : undefined
            if (param) return param.initializer ? resolveExpr(param.initializer, param) : "invalid"
          }
        }
        return "invalid"
      }
      walkAst(info.sf, (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const bound = resolveBinding(node.initializer)
          if (bound) datasetBindings.set(node.name.text, bound)
        }
        if (!ts.isCallExpression(node)) return
        const callee = unwrap(node.expression)
        if (ts.isIdentifier(callee) && info.recorderIds.has(callee.text)) {
          const [, eventArg, defaultsArg] = node.arguments
          const eventState = eventArg && ts.isObjectLiteralExpression(unwrap(eventArg)) ? resolveExpr(eventArg, node) : "absent"
          const defaultsState = defaultsArg ? resolveExpr(defaultsArg, node) : "absent"
          if (eventState === "valid" || (eventState === "absent" && defaultsState === "valid")) verifiedSites += 1
          else violations.push(`${info.rel}:${lineOf(info.sf, node)}: recordWorkerAnalyticsEvent must forward appVersion from ${relPkg}`)
        } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "writeDataPoint") {
          const bound = resolveBinding(callee.expression)
          if (!bound || !bindings.has(bound)) return
          const arg = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
          const blobsProp = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p) => ts.isPropertyAssignment(p) && propName(p.name) === "blobs") : undefined
          const arr = blobsProp && ts.isPropertyAssignment(blobsProp) ? unwrap(blobsProp.initializer) : undefined
          const slot = arr && ts.isArrayLiteralExpression(arr) ? arr.elements[appVersionBlobIndex] : undefined
          if (slot && info.isPkgVersion(slot)) verifiedSites += 1
          else violations.push(`${info.rel}:${lineOf(info.sf, node)}: writeDataPoint on ${bound} must set blobs[${appVersionBlobIndex}] from ${relPkg}`)
        }
      })
    }
    if (verifiedSites === 0 && violations.length === before) {
      violations.push(`${relConfig}: binds alook_analytics (${[...bindings].join(", ")}) without any appVersion-forwarding analytics recorder`)
    }
  }
  return { workers, violations }
}

function evalSql(expr: ts.Expression, locals: ReadonlyMap<string, string>): string {
  const inner = unwrap(expr)
  if (ts.isStringLiteralLike(inner)) return inner.text
  if (ts.isIdentifier(inner)) return locals.get(inner.text) ?? ""
  if (ts.isTemplateExpression(inner)) return inner.head.text + inner.templateSpans.map((s) => `${evalSql(s.expression, locals)}${s.literal.text}`).join("")
  return ts.isConditionalExpression(inner) ? `${evalSql(inner.whenTrue, locals)} ${evalSql(inner.whenFalse, locals)}` : ""
}

function validateWaeReportCoverage(root: string, events: EventsContract): string[] {
  const sf = parseTs(resolve(root, "scripts/analytics/wae-report.mjs"))
  const fns = new Map(sf.statements.filter((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && Boolean(s.name)).map((s) => [s.name!.text, s]))
  const [buildFn, runFn, formatFn] = ["buildWaeReportQueries", "runWaeReport", "formatWaeReportMarkdown"].map((n) => fns.get(n))
  if (!buildFn?.body || !runFn?.body || !formatFn?.body) return ["scripts/analytics/wae-report.mjs: missing report functions"]
  const locals = new Map<string, string>()
  const queries = new Map<string, string>()
  for (const { decl } of topDecls(buildFn.body.statements)) {
    if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
    const init = unwrap(decl.initializer)
    if (decl.name.text === "queries" && ts.isObjectLiteralExpression(init)) {
      init.properties.forEach((p) => { if (ts.isPropertyAssignment(p) && propName(p.name)) queries.set(propName(p.name)!, evalSql(p.initializer, locals)) })
    } else locals.set(decl.name.text, evalSql(init, locals))
  }
  const qVar = topDecls(runFn.body.statements).find(({ decl }) =>
    ts.isIdentifier(decl.name) && decl.initializer && ts.isCallExpression(unwrap(decl.initializer)) && ident((unwrap(decl.initializer) as ts.CallExpression).expression) === "buildWaeReportQueries")
  const collectProps = (body: ts.Block, rootId: string) => {
    const props = new Set<string>()
    walkAst(body, (n) => { if (ts.isPropertyAccessExpression(n) && ident(n.expression) === rootId) props.add(n.name.text) })
    return props
  }
  const executed = collectProps(runFn.body, qVar && ts.isIdentifier(qVar.decl.name) ? qVar.decl.name.text : "q")
  const fmtParam = formatFn.parameters[0]?.name
  const rendered = collectProps(formatFn.body, fmtParam && ts.isIdentifier(fmtParam) ? fmtParam.text : "r")
  const violations: string[] = []
  for (const kind of events.kinds) {
    const matches = [...queries.entries()].filter(([, sql]) => sql.includes(`blob1 = '${kind}'`))
    const covering = kind === "activity" ? matches : matches.filter(([, sql]) => !/blob2\s*=\s*'/.test(sql))
    if (!covering.some(([k]) => executed.has(k) && rendered.has(k))) {
      violations.push(`scripts/analytics/wae-report.mjs: missing wired ${kind === "activity" ? "" : "unconditional "}query covering ANALYTICS_EVENT_KINDS "${kind}"`)
    }
  }
  const opsSql = queries.get("operations") ?? ""
  for (const outcome of events.outcomes.filter((o) => o !== "ok")) {
    if (!opsSql.includes(`'${outcome}'`)) violations.push(`scripts/analytics/wae-report.mjs: operations query missing ANALYTICS_EVENT_OUTCOMES "${outcome}"`)
  }
  const versionCol = `blob${events.appVersionBlobIndex + 1}`
  if (!opsSql.includes(`${versionCol} AS app_version`)) violations.push(`scripts/analytics/wae-report.mjs: operations query must project ${versionCol} AS app_version`)
  return violations
}

const writeFile = (root: string, rel: string, content: string) => {
  mkdirSync(dirname(resolve(root, rel)), { recursive: true })
  writeFileSync(resolve(root, rel), content, "utf8")
}

describe("worker analytics appVersion & WAE report coverage contract", () => {
  it("enforces package.json appVersion on all alook_analytics Workers and full events.ts coverage in wae-report.mjs", () => {
    const events = parseAnalyticsEventsContract(REPO_ROOT)
    expect(events.kinds.length).toBeGreaterThanOrEqual(5)
    expect(events.outcomes.length).toBeGreaterThanOrEqual(4)
    expect(events.appVersionBlobIndex).toBeGreaterThanOrEqual(0)
    const report = validateWorkerAnalyticsAppVersion(REPO_ROOT, events.appVersionBlobIndex)
    expect(report.workers).toEqual(expect.arrayContaining([
      "src/api/wrangler.toml",
      "src/email-worker/wrangler.toml",
      "src/page-host/wrangler.jsonc",
      "src/queue-worker/wrangler.toml",
      "src/web/wrangler.toml",
      "src/ws-do/wrangler.toml",
    ]))
    expect(report.violations).toEqual([])
    expect(validateWaeReportCoverage(REPO_ROOT, events)).toEqual([])
  })

  it("rejects omitted appVersion forwarding and missing or narrowed WAE report coverage", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "worker-analytics-contract-"))
    try {
      writeFile(dir, "src/bad-worker/package.json", JSON.stringify({ name: "bad-worker", version: "1.0.0" }))
      writeFile(dir, "src/bad-worker/wrangler.toml", `name = "bad"\nmain = "src/index.ts"\n[[analytics_engine_datasets]]\nbinding = "ANALYTICS"\ndataset = "alook_analytics"\n`)
      writeFile(dir, "src/bad-worker/src/index.ts", [
        `import { recordWorkerAnalyticsEvent } from "@alook/shared/analytics"`,
        `import pkg from "../package.json"`,
        `const VALID = { clientType: "api" as const, appVersion: pkg.version }`,
        `export const okSpread = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x" }, { ...VALID, source: "ws" })`,
        `export const okLastWins = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x" }, { appVersion: "", ...VALID })`,
        `export const badMissing = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x" })`,
        `export const badSpreadBlank = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x" }, { ...VALID, appVersion: "" })`,
        `export const badSpreadUndef = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x" }, { ...VALID, appVersion: undefined })`,
        `export const badEventOverride = (env: any) => recordWorkerAnalyticsEvent(env.ANALYTICS, { kind: "operation", name: "x", appVersion: "" }, VALID)`,
      ].join("\n"))
      writeFile(dir, "src/bad-raw/package.json", JSON.stringify({ name: "bad-raw", version: "1.0.0" }))
      writeFile(dir, "src/bad-raw/wrangler.jsonc", `{ "name": "raw", "main": "src/index.mjs", "analytics_engine_datasets": [{ "binding": "ANALYTICS", "dataset": "alook_analytics" }] }\n`)
      writeFile(dir, "src/bad-raw/src/index.mjs", `export function send(env) { const ds = env?.ANALYTICS; ds.writeDataPoint({ blobs: ["operation", "x", "", "api", "server", ""] }) }\n`)
      expect(validateWorkerAnalyticsAppVersion(dir, 5).violations).toEqual([
        "src/bad-raw/src/index.mjs:1: writeDataPoint on ANALYTICS must set blobs[5] from src/bad-raw/package.json",
        "src/bad-worker/src/index.ts:6: recordWorkerAnalyticsEvent must forward appVersion from src/bad-worker/package.json",
        "src/bad-worker/src/index.ts:7: recordWorkerAnalyticsEvent must forward appVersion from src/bad-worker/package.json",
        "src/bad-worker/src/index.ts:8: recordWorkerAnalyticsEvent must forward appVersion from src/bad-worker/package.json",
        "src/bad-worker/src/index.ts:9: recordWorkerAnalyticsEvent must forward appVersion from src/bad-worker/package.json",
      ])
      writeFile(dir, "scripts/analytics/wae-report.mjs", [
        `export function buildWaeReportQueries() {`,
        `  const queries = { dauByClientVersion: "SELECT blob6 AS app_version FROM t WHERE blob1 = 'activity' AND blob2 = 'dau.ping'", interactions: "SELECT 1 FROM t WHERE blob1 = 'interaction'", operations: "SELECT blob6 AS app_version FROM t WHERE blob1 = 'operation' AND blob9 = 'error'", upgradeRecovery: "SELECT 1 FROM t WHERE blob1 = 'lifecycle' AND blob2 = 'upgrade.recovery'", featureAdoption: "SELECT 1 FROM t WHERE blob1 = 'feature' AND blob2 = 'feature.use'" }`,
        `  return queries`,
        `}`,
        `export async function runWaeReport(o, runner) { const q = buildWaeReportQueries(); return { dauByClientVersion: runner(q.dauByClientVersion), interactions: runner(q.interactions), operations: runner(q.operations), featureAdoption: runner(q.featureAdoption) } }`,
        `export function formatWaeReportMarkdown(r) { return [r.dauByClientVersion, r.interactions, r.operations, r.featureAdoption].join("") }`,
      ].join("\n"))
      expect(validateWaeReportCoverage(dir, { kinds: ["activity", "interaction", "operation", "lifecycle", "feature"], outcomes: ["ok", "error", "timeout", "cancelled"], appVersionBlobIndex: 5 })).toEqual([
        'scripts/analytics/wae-report.mjs: missing wired unconditional query covering ANALYTICS_EVENT_KINDS "lifecycle"',
        'scripts/analytics/wae-report.mjs: missing wired unconditional query covering ANALYTICS_EVENT_KINDS "feature"',
        'scripts/analytics/wae-report.mjs: operations query missing ANALYTICS_EVENT_OUTCOMES "timeout"',
        'scripts/analytics/wae-report.mjs: operations query missing ANALYTICS_EVENT_OUTCOMES "cancelled"',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  collectImportAliases, compareCodePoint, lineOf, scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles,
} from "./ast-scan-helpers"

export const WEB_SDK_EXEMPT_FILES = new Set(["src/web/src/lib/alook-sdk.ts", "src/web/src/lib/api/client.ts"])
export const MIGRATED_COMMUNITY_DOMAIN_RE = /\/api\/community\/(?:users\/me|bots|machines|schedule)(?:[/?#]|$)/
const COMMUNITY_API_RE = /\/api\/community(?:\/|$)/
const DIRECT = new Set(["fetch", "apiFetch", "apiFetchCommunity", "apiFetchProfiles"])
export type WebLegacyFetchAllowlist = { schemaVersion: number; policy: string; allowedCountsByFile: Record<string, number> }

const isWebProdFile = (rel: string) =>
  rel.startsWith("src/web/src/") && !rel.startsWith("src/web/src/test/") && !rel.startsWith("src/web/src/app/api/")
  && !TEST_FILE_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel) && /\.[cm]?[jt]sx?$/.test(rel)

function extractUrlArg(call: ts.CallExpression, aliases: ReadonlyMap<string, string>, helpers?: ReadonlyMap<string, number>) {
  const expr = unwrap(call.expression)
  if (ts.isIdentifier(expr)) {
    const name = aliases.get(expr.text) ?? expr.text
    if (DIRECT.has(name) && call.arguments[0]) return { callee: name, arg: call.arguments[0] }
    if (name === "fetchBotDirectory" && call.arguments[1]) return { callee: name, arg: call.arguments[1] }
    const idx = helpers?.get(expr.text)
    return idx !== undefined && call.arguments[idx] ? { callee: expr.text, arg: call.arguments[idx]! } : null
  }
  if (!ts.isPropertyAccessExpression(expr)) return null
  const recv = unwrap(expr.expression)
  if (expr.name.text === "fetch" && call.arguments[0]) return { callee: `${recv.getText()}.fetch`, arg: call.arguments[0] }
  if (expr.name.text !== "request") return null
  if (ts.isIdentifier(recv) && recv.text === "origin" && call.arguments[1]) return { callee: "origin.request", arg: call.arguments[1] }
  return call.arguments[0] ? { callee: `${recv.getText()}.request`, arg: call.arguments[0] } : null
}

export function scanFileCommunityFetches(file: string, source: string) {
  if (WEB_SDK_EXEMPT_FILES.has(file) || !source.includes("/api/community")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const aliases = collectImportAliases(sf)
  const consts = new Map<string, ts.Expression>()
  const fnRets = new Map<string, ts.Expression[]>()
  const helpers = new Map<string, number>()
  const scanFn = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody) => {
    const rets: ts.Expression[] = ts.isBlock(body) ? [] : [body]
    const pIdx = new Map(params.flatMap((p, i) => (ts.isIdentifier(p.name) ? [[p.name.text, i] as const] : [])))
    const walk = (n: ts.Node) => {
      if (ts.isBlock(body) && ts.isFunctionLike(n)) return
      if (ts.isBlock(body) && ts.isReturnStatement(n) && n.expression) rets.push(n.expression)
      const u = !helpers.has(name) && ts.isCallExpression(n) ? extractUrlArg(n, aliases)?.arg : undefined
      const id = u ? unwrap(u) : null
      if (id && ts.isIdentifier(id) && pIdx.has(id.text)) helpers.set(name, pIdx.get(id.text)!)
      ts.forEachChild(n, walk)
    }
    ts.forEachChild(body, walk)
    fnRets.set(name, rets)
  }
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrap(n.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) scanFn(n.name.text, init.parameters, init.body)
      else consts.set(n.name.text, init)
    } else if (ts.isFunctionDeclaration(n) && n.name && n.body) scanFn(n.name.text, n.parameters, n.body)
    ts.forEachChild(n, collect)
  }
  ts.forEachChild(sf, collect)
  const str = (expr: ts.Expression, seen = new Set<string>()): string[] => {
    const n = unwrap(expr)
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return [n.text]
    if (ts.isTemplateExpression(n)) {
      return [n.head.text + n.templateSpans.map((s) => (str(s.expression, seen)[0] ?? "${...}") + s.literal.text).join("")]
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const ls = str(n.left, seen)
      const rs = str(n.right, seen)
      return (ls.length ? ls : ["${...}"]).flatMap((a) => (rs.length ? rs : ["${...}"]).map((b) => a + b))
    }
    if (ts.isConditionalExpression(n)) return [...str(n.whenTrue, seen), ...str(n.whenFalse, seen)]
    if (ts.isIdentifier(n) && !seen.has(`i:${n.text}`) && consts.has(n.text)) {
      return str(consts.get(n.text)!, new Set([...seen, `i:${n.text}`]))
    }
    const c = ts.isCallExpression(n) ? unwrap(n.expression) : null
    return c && ts.isIdentifier(c) && !seen.has(`f:${c.text}`) && fnRets.has(c.text)
      ? fnRets.get(c.text)!.flatMap((r) => str(r, new Set([...seen, `f:${c.text}`]))) : []
  }
  const sites: Array<{ file: string; line: number; callee: string; urlSample: string; migrated: boolean }> = []
  const visit = (n: ts.Node) => {
    const m = ts.isCallExpression(n) ? extractUrlArg(n, aliases, helpers) : null
    const cands = m ? str(m.arg) : []
    const hit = cands.find((c) => COMMUNITY_API_RE.test(c))
    if (m && hit) {
      const migrated = cands.some((c) => MIGRATED_COMMUNITY_DOMAIN_RE.test(c))
      sites.push({ file, line: lineOf(sf, n), callee: m.callee, urlSample: hit, migrated })
    }
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(sf, visit)
  return sites
}

export function validateWebSdkTransportContract(
  rootDir: string, allowlist: WebLegacyFetchAllowlist, filesOverride?: Readonly<Record<string, string>>,
) {
  const files = filesOverride
    ? Object.entries(filesOverride).filter(([f]) => isWebProdFile(f))
      .sort(([a], [b]) => compareCodePoint(a, b)).map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, ["src/web/src"], isWebProdFile)
  const counts: Record<string, number> = {}
  const violations: string[] = []
  const keys = Object.keys(allowlist.allowedCountsByFile)
  if (JSON.stringify(keys) !== JSON.stringify([...keys].sort(compareCodePoint))) violations.push("Allowlist keys must be sorted.")
  for (const { file, source } of files) {
    const sites = scanFileCommunityFetches(file, source)
    if (!sites.length) continue
    counts[file] = sites.length
    for (const s of sites) if (s.migrated) violations.push(`Migrated domain raw fetch forbidden at ${s.file}:${s.line}`)
    const cap = allowlist.allowedCountsByFile[file]
    if (cap === undefined) violations.push(`New hand-written community fetch in "${file}" (${sites.length})`)
    else if (sites.length > cap) violations.push(`Legacy fetch count grew in "${file}": ${sites.length} > ${cap}`)
  }
  for (const [file, cap] of Object.entries(allowlist.allowedCountsByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    const n = counts[file] ?? 0
    if (!Number.isInteger(cap) || cap <= 0) violations.push(`Invalid allowlist count for "${file}"`)
    else if (n === 0) violations.push(`Stale allowlist entry "${file}": 0 sites remain`)
    else if (n < cap) violations.push(`Allowlist count for "${file}" can be tightened: ${n} < ${cap}`)
  }
  return { scannedFileCount: files.length, countsByFile: counts, violations }
}
export const loadWebLegacyFetchAllowlist = (rootDir: string): WebLegacyFetchAllowlist =>
  JSON.parse(readFileSync(resolve(rootDir, "scripts/ci/fixtures/web-legacy-fetch-allowlist.json"), "utf8")) as WebLegacyFetchAllowlist

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  collectImportAliases, compareCodePoint, lineOf, scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles,
} from "./ast-scan-helpers"

export const WEB_SDK_EXEMPT_FILES = new Set(["src/web/src/lib/alook-sdk.ts", "src/web/src/lib/api/client.ts"])
export const MIGRATED_COMMUNITY_DOMAIN_RE =
  /\/api\/community\/(?:users\/me|bots|machines|schedule|runtimes\/latest-versions|diagnostics)(?:[/?#]|$)/

const COMMUNITY_API_RE = /\/api\/community(?:\/|$)/
const DIRECT = new Set(["fetch", "apiFetch", "apiFetchCommunity", "apiFetchProfiles"])
const MEMBER = new Set([
  "fetch", "apiFetch", "apiFetchCommunity", "apiFetchProfiles",
  "fetchRaw", "fetchResponse", "get", "post", "put", "patch", "delete",
])

export type WebLegacyFetchAllowlist = {
  schemaVersion: number
  policy: string
  allowedCountsByFile: Record<string, number>
}

const isWebProdFile = (rel: string) =>
  rel.startsWith("src/web/src/") && !rel.startsWith("src/web/src/test/") && !rel.startsWith("src/web/src/app/api/")
  && !TEST_FILE_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel) && /\.[cm]?[jt]sx?$/.test(rel)

function memberAccess(expr: ts.Expression) {
  if (ts.isPropertyAccessExpression(expr)) return { recv: unwrap(expr.expression), name: expr.name.text }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    return { recv: unwrap(expr.expression), name: expr.argumentExpression.text }
  }
  return null
}

function directFetchTarget(expr: ts.Expression, aliases: ReadonlyMap<string, string>): string | null {
  const n = unwrap(expr)
  if (ts.isIdentifier(n)) {
    const name = aliases.get(n.text) ?? n.text
    return DIRECT.has(name) ? name : null
  }
  const m = memberAccess(n)
  return m && (MEMBER.has(m.name) || m.name === "request") ? m.name : null
}

function extractUrlArgs(
  call: ts.CallExpression, aliases: ReadonlyMap<string, string>, helpers?: ReadonlyMap<string, number>,
) {
  const expr = unwrap(call.expression)
  if (ts.isIdentifier(expr)) {
    const name = aliases.get(expr.text) ?? expr.text
    if ((DIRECT.has(name) || MEMBER.has(name)) && call.arguments[0]) return { callee: name, args: [call.arguments[0]] }
    if (name === "request") {
      const args = [call.arguments[0], call.arguments[1]].filter((a): a is ts.Expression => Boolean(a))
      return args.length ? { callee: name, args } : null
    }
    const idx = helpers?.get(expr.text)
    return idx !== undefined && call.arguments[idx] ? { callee: expr.text, args: [call.arguments[idx]!] } : null
  }
  const m = memberAccess(expr)
  if (!m) return null
  if (MEMBER.has(m.name) && call.arguments[0]) {
    return { callee: `${m.recv.getText()}.${m.name}`, args: [call.arguments[0]] }
  }
  if (m.name !== "request") return null
  const args = [call.arguments[0], call.arguments[1]].filter((a): a is ts.Expression => Boolean(a))
  return args.length ? { callee: `${m.recv.getText()}.request`, args } : null
}

function returnExprs(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body]
  const out: ts.Expression[] = []
  const walk = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
    ts.forEachChild(n, walk)
  }
  ts.forEachChild(body, walk)
  return out
}

export function scanFileCommunityFetches(file: string, source: string) {
  if (WEB_SDK_EXEMPT_FILES.has(file) || !source.includes("/api/community")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const aliases = new Map(collectImportAliases(sf))
  const consts = new Map<string, ts.Expression>()
  const fnRets = new Map<string, ts.Expression[]>()
  const helpers = new Map<string, number>()
  const cbHelpers = new Map<string, { argIndex: number; prop: string }>()

  const scanFn = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody) => {
    fnRets.set(name, returnExprs(body))
    const pIdx = new Map(params.flatMap((p, i) => (ts.isIdentifier(p.name) ? [[p.name.text, i] as const] : [])))
    const cbRes = new Map<string, number>()
    const walk = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrap(n.initializer)
        const callee = ts.isCallExpression(init) ? unwrap(init.expression) : null
        if (callee && ts.isIdentifier(callee) && pIdx.has(callee.text)) cbRes.set(n.name.text, pIdx.get(callee.text)!)
      }
      if (ts.isCallExpression(n)) {
        for (const rawArg of extractUrlArgs(n, aliases)?.args ?? []) {
          const u = unwrap(rawArg)
          if (!helpers.has(name) && ts.isIdentifier(u) && pIdx.has(u.text)) helpers.set(name, pIdx.get(u.text)!)
          const ma = !cbHelpers.has(name) ? memberAccess(u) : null
          if (ma && ts.isIdentifier(ma.recv) && cbRes.has(ma.recv.text)) {
            cbHelpers.set(name, { argIndex: cbRes.get(ma.recv.text)!, prop: ma.name })
          }
        }
      }
      ts.forEachChild(n, walk)
    }
    if (ts.isBlock(body)) ts.forEachChild(body, walk)
    else walk(body)
  }

  const collectBinding = (pat: ts.ObjectBindingPattern) => {
    for (const el of pat.elements) {
      if (!ts.isIdentifier(el.name)) continue
      const defTarget = el.initializer ? directFetchTarget(el.initializer, aliases) : null
      if (defTarget) {
        aliases.set(el.name.text, defTarget)
        continue
      }
      const prop = el.propertyName
        ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName) ? el.propertyName.text : null)
        : el.name.text
      if (prop && (DIRECT.has(prop) || MEMBER.has(prop) || prop === "request")) aliases.set(el.name.text, prop)
    }
  }

  const collect = (n: ts.Node) => {
    if (ts.isParameter(n)) {
      if (ts.isObjectBindingPattern(n.name)) collectBinding(n.name)
      else if (ts.isIdentifier(n.name) && n.initializer) {
        const target = directFetchTarget(n.initializer, aliases)
        if (target) aliases.set(n.name.text, target)
      }
    } else if (ts.isVariableDeclaration(n)) {
      if (ts.isObjectBindingPattern(n.name)) collectBinding(n.name)
      else if (ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrap(n.initializer)
        const target = directFetchTarget(init, aliases)
        if (target) aliases.set(n.name.text, target)
        else if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          scanFn(n.name.text, init.parameters, init.body)
        } else consts.set(n.name.text, init)
      }
    } else if (ts.isFunctionDeclaration(n) && n.name && n.body) scanFn(n.name.text, n.parameters, n.body)
    ts.forEachChild(n, collect)
  }
  ts.forEachChild(sf, collect)

  const str = (expr: ts.Expression, seen = new Set<string>()): string[] => {
    const n = unwrap(expr)
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return [n.text]
    if (ts.isTemplateExpression(n)) {
      const parts = n.templateSpans.map((s) => (str(s.expression, seen)[0] ?? "${...}") + s.literal.text)
      return [n.head.text + parts.join("")]
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.arguments?.[0]) {
      if (n.expression.text === "Request" || n.expression.text === "URL") return str(n.arguments[0], seen)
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
      ? fnRets.get(c.text)!.flatMap((r) => str(r, new Set([...seen, `f:${c.text}`])))
      : []
  }

  const sites: Array<{ file: string; line: number; callee: string; urlSample: string; migrated: boolean }> = []
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const m = extractUrlArgs(n, aliases, helpers)
      const u = unwrap(n.expression)
      const callee = ts.isIdentifier(u) ? u.text : null
      const cb = callee ? cbHelpers.get(callee) : undefined
      const exprs = m ? [...m.args] : []
      if (cb && n.arguments[cb.argIndex]) {
        const fn = unwrap(n.arguments[cb.argIndex]!)
        if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
          for (const ret of returnExprs(fn.body)) {
            const obj = unwrap(ret)
            if (!ts.isObjectLiteralExpression(obj)) continue
            for (const p of obj.properties) {
              if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === cb.prop) {
                exprs.push(p.initializer)
              }
            }
          }
        }
      }
      const cands = exprs.flatMap((e) => str(e))
      const hit = cands.find((c) => COMMUNITY_API_RE.test(c))
      if (hit) {
        const migrated = cands.some((c) => MIGRATED_COMMUNITY_DOMAIN_RE.test(c))
        sites.push({ file, line: lineOf(sf, n), callee: m?.callee ?? callee ?? "call", urlSample: hit, migrated })
      }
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
    ? Object.entries(filesOverride)
      .filter(([f]) => isWebProdFile(f))
      .sort(([a], [b]) => compareCodePoint(a, b))
      .map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, ["src/web/src"], isWebProdFile)
  const counts: Record<string, number> = {}
  const violations: string[] = []
  const keys = Object.keys(allowlist.allowedCountsByFile)
  const sortedKeys = [...keys].sort(compareCodePoint)
  if (JSON.stringify(keys) !== JSON.stringify(sortedKeys)) violations.push("Allowlist keys must be sorted.")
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
  JSON.parse(readFileSync(resolve(rootDir, "scripts/ci/fixtures/web-legacy-fetch-allowlist.json"), "utf8"))

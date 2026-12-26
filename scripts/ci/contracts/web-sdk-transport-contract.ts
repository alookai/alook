import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  canonicalCallee,
  collectImportAliases,
  compareCodePoint,
  lineOf,
  scriptKindFor,
  TEST_FILE_RE,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export const WEB_SDK_TRANSPORT_ROOT = "src/web/src"

export const WEB_SDK_EXEMPT_FILES = new Set([
  "src/web/src/lib/alook-sdk.ts",
  "src/web/src/lib/api/client.ts",
])

export const MIGRATED_COMMUNITY_DOMAIN_RE = /\/api\/community\/(?:users\/me|bots|machines|schedule)(?:[/?#]|$)/
const COMMUNITY_API_PATH_RE = /\/api\/community(?:\/|$)/

const DIRECT_FETCH_CALLEES = new Set([
  "fetch",
  "apiFetch",
  "apiFetchCommunity",
  "apiFetchProfiles",
])

const SECOND_ARG_FETCH_CALLEES = new Set([
  "fetchBotDirectory",
])

const MEMBER_FETCH_METHODS = new Set([
  "fetch",
  "request",
])

export interface WebLegacyFetchAllowlist {
  schemaVersion: number
  policy: string
  allowedCountsByFile: Record<string, number>
}

export interface WebCommunityFetchSite {
  file: string
  line: number
  callee: string
  urlSample: string
  migratedDomain: boolean
}

export interface WebSdkTransportReport {
  scannedFileCount: number
  sitesByFile: Record<string, WebCommunityFetchSite[]>
  countsByFile: Record<string, number>
  violations: string[]
}

function isProductionWebClientFile(relPath: string): boolean {
  if (!relPath.startsWith(`${WEB_SDK_TRANSPORT_ROOT}/`)) return false
  if (relPath.startsWith("src/web/src/test/")) return false
  if (relPath.startsWith("src/web/src/app/api/")) return false
  if (TEST_FILE_RE.test(relPath)) return false
  if (/\.d\.[cm]?ts$/.test(relPath)) return false
  return /\.[cm]?[jt]sx?$/.test(relPath)
}

function collectLocalBindings(sf: ts.SourceFile): {
  consts: Map<string, ts.Expression>
  fnReturns: Map<string, ts.Expression[]>
  paramFetchHelpers: Map<string, number>
} {
  const consts = new Map<string, ts.Expression>()
  const fnReturns = new Map<string, ts.Expression[]>()
  const paramFetchHelpers = new Map<string, number>()

  const collectReturns = (body: ts.ConciseBody): ts.Expression[] => {
    if (!ts.isBlock(body)) return [body]
    const out: ts.Expression[] = []
    const walk = (node: ts.Node) => {
      if (ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) {
        out.push(node.expression)
      }
      ts.forEachChild(node, walk)
    }
    ts.forEachChild(body, walk)
    return out
  }

  const aliases = collectImportAliases(sf)

  const findForwardedUrlParam = (
    params: ts.NodeArray<ts.ParameterDeclaration>,
    body: ts.ConciseBody,
  ): number | null => {
    const paramIndices = new Map<string, number>()
    params.forEach((param, index) => {
      if (ts.isIdentifier(param.name)) paramIndices.set(param.name.text, index)
    })
    if (paramIndices.size === 0) return null
    let found: number | null = null
    const walk = (node: ts.Node) => {
      if (found !== null) return
      if (ts.isCallExpression(node)) {
        const match = extractUrlArg(node, aliases)
        if (match) {
          const arg = unwrap(match.arg)
          if (ts.isIdentifier(arg) && paramIndices.has(arg.text)) {
            found = paramIndices.get(arg.text)!
            return
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    ts.forEachChild(body, walk)
    return found
  }

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        fnReturns.set(node.name.text, collectReturns(init.body))
        const forwarded = findForwardedUrlParam(init.parameters, init.body)
        if (forwarded !== null) paramFetchHelpers.set(node.name.text, forwarded)
      } else {
        consts.set(node.name.text, init)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      fnReturns.set(node.name.text, collectReturns(node.body))
      const forwarded = findForwardedUrlParam(node.parameters, node.body)
      if (forwarded !== null) paramFetchHelpers.set(node.name.text, forwarded)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return { consts, fnReturns, paramFetchHelpers }
}

function resolveStringCandidates(
  expr: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression>,
  fnReturns: ReadonlyMap<string, ts.Expression[]>,
  seen = new Set<string>(),
): string[] {
  const node = unwrap(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text]
  }
  if (ts.isTemplateExpression(node)) {
    const parts: string[] = [node.head.text]
    for (const span of node.templateSpans) {
      const sub = resolveStringCandidates(span.expression, consts, fnReturns, seen)
      parts.push(sub[0] ?? "${...}")
      parts.push(span.literal.text)
    }
    return [parts.join("")]
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lefts = resolveStringCandidates(node.left, consts, fnReturns, seen)
    const rights = resolveStringCandidates(node.right, consts, fnReturns, seen)
    const l = lefts.length > 0 ? lefts : ["${...}"]
    const r = rights.length > 0 ? rights : ["${...}"]
    const out: string[] = []
    for (const a of l) {
      for (const b of r) out.push(a + b)
    }
    return out
  }
  if (ts.isConditionalExpression(node)) {
    return [
      ...resolveStringCandidates(node.whenTrue, consts, fnReturns, seen),
      ...resolveStringCandidates(node.whenFalse, consts, fnReturns, seen),
    ]
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(`id:${node.text}`)) return []
    const init = consts.get(node.text)
    if (!init) return []
    const nextSeen = new Set(seen)
    nextSeen.add(`id:${node.text}`)
    return resolveStringCandidates(init, consts, fnReturns, nextSeen)
  }
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression)
    if (ts.isIdentifier(callee) && !seen.has(`fn:${callee.text}`)) {
      const returns = fnReturns.get(callee.text)
      if (returns?.length) {
        const nextSeen = new Set(seen)
        nextSeen.add(`fn:${callee.text}`)
        return returns.flatMap((ret) => resolveStringCandidates(ret, consts, fnReturns, nextSeen))
      }
    }
  }
  return []
}

function extractUrlArg(
  call: ts.CallExpression,
  aliases: ReadonlyMap<string, string>,
  paramFetchHelpers?: ReadonlyMap<string, number>,
): { callee: string; arg: ts.Expression } | null {
  const expr = unwrap(call.expression)
  if (ts.isIdentifier(expr)) {
    const canonical = aliases.get(expr.text) ?? expr.text
    if (DIRECT_FETCH_CALLEES.has(canonical) && call.arguments[0]) {
      return { callee: canonical, arg: call.arguments[0] }
    }
    if (SECOND_ARG_FETCH_CALLEES.has(canonical) && call.arguments[1]) {
      return { callee: canonical, arg: call.arguments[1] }
    }
    const helperIdx = paramFetchHelpers?.get(expr.text)
    if (helperIdx !== undefined && call.arguments[helperIdx]) {
      return { callee: expr.text, arg: call.arguments[helperIdx]! }
    }
    return null
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text
    if (!MEMBER_FETCH_METHODS.has(method)) return null
    const receiver = unwrap(expr.expression)
    if (method === "fetch") {
      if (call.arguments[0]) {
        return { callee: `${receiver.getText()}.${method}`, arg: call.arguments[0] }
      }
      return null
    }
    // `origin.request(token, path, ...)` has URL at arg 1; `context.request(path, ...)` at arg 0.
    if (method === "request") {
      if (ts.isIdentifier(receiver) && receiver.text === "origin" && call.arguments[1]) {
        return { callee: "origin.request", arg: call.arguments[1] }
      }
      if (call.arguments[0]) {
        return { callee: `${canonicalCallee(receiver, aliases) ?? "member"}.request`, arg: call.arguments[0] }
      }
    }
  }
  return null
}

export function scanFileCommunityFetches(file: string, source: string): WebCommunityFetchSite[] {
  if (WEB_SDK_EXEMPT_FILES.has(file)) return []
  if (!source.includes("/api/community")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const aliases = collectImportAliases(sf)
  const { consts, fnReturns, paramFetchHelpers } = collectLocalBindings(sf)
  const sites: WebCommunityFetchSite[] = []

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const match = extractUrlArg(node, aliases, paramFetchHelpers)
      if (match) {
        const candidates = resolveStringCandidates(match.arg, consts, fnReturns)
        const communityMatch = candidates.find((candidate) => COMMUNITY_API_PATH_RE.test(candidate))
        if (communityMatch) {
          const migratedDomain = candidates.some((candidate) => MIGRATED_COMMUNITY_DOMAIN_RE.test(candidate))
          sites.push({
            file,
            line: lineOf(sf, node),
            callee: match.callee,
            urlSample: communityMatch,
            migratedDomain,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return sites
}

export function validateWebSdkTransportContract(
  rootDir: string,
  allowlist: WebLegacyFetchAllowlist,
  filesOverride?: Readonly<Record<string, string>>,
): WebSdkTransportReport {
  const files = filesOverride
    ? Object.entries(filesOverride)
        .filter(([file]) => isProductionWebClientFile(file))
        .sort(([a], [b]) => compareCodePoint(a, b))
        .map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, [WEB_SDK_TRANSPORT_ROOT], (relPath) => isProductionWebClientFile(relPath))

  const sitesByFile: Record<string, WebCommunityFetchSite[]> = {}
  const countsByFile: Record<string, number> = {}
  const violations: string[] = []

  const allowlistKeys = Object.keys(allowlist.allowedCountsByFile)
  const sortedAllowlistKeys = [...allowlistKeys].sort(compareCodePoint)
  if (JSON.stringify(allowlistKeys) !== JSON.stringify(sortedAllowlistKeys)) {
    violations.push("web-legacy-fetch-allowlist.json keys must remain sorted lexicographically.")
  }

  for (const { file, source } of files) {
    const sites = scanFileCommunityFetches(file, source)
    if (sites.length === 0) continue
    sitesByFile[file] = sites
    countsByFile[file] = sites.length

    for (const site of sites) {
      if (site.migratedDomain) {
        violations.push(
          `Migrated domain raw fetch forbidden at ${site.file}:${site.line} (${site.callee} "${site.urlSample}") — use webSdk.{me,bots,machines,schedule} instead.`,
        )
      }
    }

    const allowed = allowlist.allowedCountsByFile[file]
    if (allowed === undefined) {
      violations.push(
        `New hand-written community fetch in "${file}" (${sites.length} site(s), first at line ${sites[0]!.line}: ${sites[0]!.callee}) — route through @alook/sdk instead of adding to web-legacy-fetch-allowlist.json.`,
      )
    } else if (sites.length > allowed) {
      violations.push(
        `Legacy community fetch count grew in "${file}": actual=${sites.length}, allowed=${allowed}. Route new calls through @alook/sdk.`,
      )
    }
  }

  for (const [file, allowed] of Object.entries(allowlist.allowedCountsByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (!Number.isInteger(allowed) || allowed <= 0) {
      violations.push(
        `Invalid allowlist count for "${file}": expected positive integer, received ${String(allowed)}.`,
      )
      continue
    }
    const actual = countsByFile[file] ?? 0
    if (actual === 0) {
      violations.push(
        `Stale allowlist entry "${file}": 0 legacy community fetch sites remain; remove it from web-legacy-fetch-allowlist.json.`,
      )
    } else if (actual < allowed) {
      violations.push(
        `Allowlist count for "${file}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in web-legacy-fetch-allowlist.json.`,
      )
    }
  }

  return {
    scannedFileCount: files.length,
    sitesByFile,
    countsByFile,
    violations,
  }
}

export function loadWebLegacyFetchAllowlist(rootDir: string): WebLegacyFetchAllowlist {
  return JSON.parse(
    readFileSync(resolve(rootDir, "scripts/ci/fixtures/web-legacy-fetch-allowlist.json"), "utf8"),
  ) as WebLegacyFetchAllowlist
}

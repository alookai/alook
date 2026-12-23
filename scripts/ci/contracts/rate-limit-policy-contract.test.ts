import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  clampRateLimitWindowMs,
  RATE_LIMITS,
  resolveRateLimitMaxWindowMs,
  SHARDED_RATE_LIMIT_WINDOW_MAX_MS,
  type RateLimitName,
  type RateLimitPolicy,
} from "../../../src/shared/src/lib/rate-limits"
import {
  isShardedFixedWindow,
  isShardedOnlyPolicy,
} from "../../../src/ws-do/src/rate-limit-sharding"
import {
  canonicalCallee,
  collectImportAliases,
  compareCodePoint,
  lineOf,
  toPosix,
  unwrap,
} from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SCAN_DIRS = ["src/api/src", "src/shared/src", "src/ws-do/src"] as const
const RATE_LIMIT_CALLEES = new Set(["checkRateLimit", "checkRateLimitImpl"])
const HASHED_IP_CALLEES = new Set(["resolveRateLimitIpKey", "resolveAuthRateLimitIpKey"])
const RAW_IP_CALLEES = new Set(["resolveClientIp", "resolveTrustedClientIp"])
const RAW_IP_HEADERS = new Set(["cf-connecting-ip", "x-forwarded-for"])
const MAX_POLICY_WINDOW_MS = 3_600_000

type KeyAudit = { usesRawIp: boolean; usesHashedIp: boolean }
type RateLimitViolation = { file: string; line: number; policy: string | null; reason: string }
type ImportAliases = ReadonlyMap<string, string>
const EMPTY_AUDIT: KeyAudit = { usesRawIp: false, usesHashedIp: false }

function mergeAudits(items: Iterable<KeyAudit>): KeyAudit {
  let usesRawIp = false
  let usesHashedIp = false
  for (const item of items) {
    usesRawIp ||= item.usesRawIp
    usesHashedIp ||= item.usesHashedIp
  }
  return { usesRawIp, usesHashedIp }
}

function collectTsFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) collectTsFiles(full, out)
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full)
    }
  }
  return out
}

function collectFunctionReturns(sourceFile: ts.SourceFile): Map<string, ts.Expression[]> {
  const returns = new Map<string, ts.Expression[]>()
  const collectBody = (name: string, body: ts.ConciseBody) => {
    const list = returns.get(name) ?? []
    if (!ts.isBlock(body)) {
      list.push(body)
    } else {
      const walk = (node: ts.Node) => {
        if (ts.isFunctionLike(node)) return
        if (ts.isReturnStatement(node) && node.expression) list.push(node.expression)
        ts.forEachChild(node, walk)
      }
      ts.forEachChild(body, walk)
    }
    returns.set(name, list)
  }
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) collectBody(stmt.name.text, stmt.body)
    else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isArrowFunction(decl.initializer)) {
          collectBody(decl.name.text, decl.initializer.body)
        }
      }
    }
  }
  return returns
}

function collectEnclosingVars(callNode: ts.CallExpression): Map<string, ts.Expression> {
  const vars = new Map<string, ts.Expression>()
  for (let cursor: ts.Node | undefined = callNode.parent; cursor; cursor = cursor.parent) {
    if (!ts.isBlock(cursor) && !ts.isSourceFile(cursor)) continue
    for (const stmt of cursor.statements) {
      if (stmt.pos >= callNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && !vars.has(decl.name.text)) {
          vars.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return vars
}

function isRawIpHeaderRead(node: ts.CallExpression, aliases: ImportAliases): boolean {
  const name = canonicalCallee(node.expression, aliases)
  const firstArg = node.arguments[0]
  return (name === "get" || name === "header")
    && Boolean(firstArg && ts.isStringLiteralLike(firstArg) && RAW_IP_HEADERS.has(firstArg.text.toLowerCase()))
}

function inspectKeyExpression(
  expr: ts.Expression,
  vars: Map<string, ts.Expression>,
  fnReturns: Map<string, ts.Expression[]>,
  aliases: ImportAliases,
  depth = 0,
): KeyAudit {
  if (depth > 5) return EMPTY_AUDIT
  const next = (sub: ts.Expression) => inspectKeyExpression(sub, vars, fnReturns, aliases, depth + 1)
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isAwaitExpression(expr)) {
    return next(expr.expression)
  }
  if (ts.isIdentifier(expr)) {
    const init = vars.get(expr.text)
    return init ? next(init) : EMPTY_AUDIT
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === "ipHash" ? { usesRawIp: false, usesHashedIp: true } : next(expr.expression)
  }
  if (ts.isTemplateExpression(expr)) return mergeAudits(expr.templateSpans.map((span) => next(span.expression)))
  if (ts.isConditionalExpression(expr)) return mergeAudits([next(expr.whenTrue), next(expr.whenFalse)])
  if (ts.isBinaryExpression(expr)) return mergeAudits([next(expr.left), next(expr.right)])
  if (ts.isCallExpression(expr)) {
    const name = canonicalCallee(expr.expression, aliases)
    if (name && HASHED_IP_CALLEES.has(name)) return { usesRawIp: false, usesHashedIp: true }
    if ((name && RAW_IP_CALLEES.has(name)) || isRawIpHeaderRead(expr, aliases)) {
      return { usesRawIp: true, usesHashedIp: false }
    }
    if (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "slice") {
      return next(expr.expression.expression)
    }
    if (name && fnReturns.has(name)) return mergeAudits(fnReturns.get(name)!.map(next))
    return mergeAudits(expr.arguments.map(next))
  }
  return EMPTY_AUDIT
}

function scanRateLimitCallSites(
  root: string,
  virtualFiles?: Record<string, string>,
): { usedPolicies: Set<string>; violations: RateLimitViolation[] } {
  const files = virtualFiles
    ? Object.entries(virtualFiles).map(([rel, text]) => ({ rel, text }))
    : SCAN_DIRS.flatMap((dir) => collectTsFiles(resolve(root, dir))).map((abs) => ({
        rel: relative(root, abs).replaceAll("\\", "/"),
        text: readFileSync(abs, "utf8"),
      }))

  const usedPolicies = new Set<string>()
  const violations: RateLimitViolation[] = []

  for (const { rel, text } of files) {
    const sourceFile = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const aliases = collectImportAliases(sourceFile)
    const fnReturns = collectFunctionReturns(sourceFile)
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && RATE_LIMIT_CALLEES.has(canonicalCallee(node.expression, aliases) ?? "")) {
        const line = lineOf(sourceFile, node)
        const [policyArg, keyArg] = [node.arguments[1], node.arguments[2]]
        if (!policyArg || !ts.isStringLiteralLike(policyArg)) {
          violations.push({ file: rel, line, policy: null, reason: "policy name must be a static RATE_LIMITS literal" })
        } else if (!Object.hasOwn(RATE_LIMITS, policyArg.text)) {
          violations.push({ file: rel, line, policy: policyArg.text, reason: `unknown policy "${policyArg.text}" not in RATE_LIMITS` })
        } else {
          const policyName = policyArg.text as RateLimitName
          const policy: RateLimitPolicy = RATE_LIMITS[policyName]
          usedPolicies.add(policyName)
          if (!keyArg) {
            violations.push({ file: rel, line, policy: policyName, reason: "missing rate-limit key argument" })
          } else {
            const audit = inspectKeyExpression(keyArg, collectEnclosingVars(node), fnReturns, aliases)
            if (audit.usesRawIp) {
              violations.push({ file: rel, line, policy: policyName, reason: "raw/unhashed IP passed to checkRateLimit" })
            }
            if (policy.keyKind === "user" && (audit.usesRawIp || audit.usesHashedIp)) {
              violations.push({ file: rel, line, policy: policyName, reason: `IP key mixed into user-domain policy "${policyName}"` })
            }
            if (policy.keyKind === "ip" && !audit.usesHashedIp) {
              violations.push({ file: rel, line, policy: policyName, reason: `IP-scoped policy "${policyName}" must use canonical hashed IP key` })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  return { usedPolicies, violations }
}

const HIGH_COST_ROUTE_PATH_RE =
  /(?:^|\/)(?:upload|avatar|icon|[^/:]*ticket|[^/:]*token|cover|assets|pair|discover-models|invites)(?:\/|$)/i
const HIGH_COST_MUTATING_METHODS = new Set(["post", "put", "patch"])
const PAGES_WRITE_ROUTES = new Set(["POST /", "PUT /:id", "PUT /:id/doc", "PUT /:id/cover", "POST /:id/assets"])
const BODY_OR_STORAGE_CALLEES = new Set([
  "readPageCoverBody",
  "parsePageJsonBody",
  "parseJsonWithSchema",
  "readBoundedRawBody",
  "readBoundedJsonRequest",
  "readBoundedTextRequest",
  "arrayBuffer",
  "formData",
  "writePageAssetToR2",
  "writeDocToR2",
  "handleUserAvatarUpload",
  "uploadAndPublishBotAvatar",
  "handleServerIconUpload",
  "uploadAndPersistAttachment",
  "put",
  "head",
])

/**
 * Frozen shrinking baseline of verified high-cost mutating routes on `origin/main`
 * that currently lack `checkRateLimit(...)` BEFORE body buffering / storage writes.
 *
 * ZERO new entries are allowed. Delete each entry as Track 2 adds `checkRateLimit`
 * before body/storage work, and tighten `LEGACY_UNPROTECTED_MUTATING_ROUTES_CEILING`.
 */
const LEGACY_UNPROTECTED_MUTATING_ROUTES_CEILING = 14
const LEGACY_UNPROTECTED_MUTATING_ROUTES = new Set<string>([
  "src/api/src/routes/attachments.ts:POST /:id/attachments/:attachmentId/preview-token",
  "src/api/src/routes/automation/operations.ts:POST /machines/:id/discover-models",
  "src/api/src/routes/automation/operations.ts:POST /servers/:id/invites",
  "src/api/src/routes/bots/avatar.ts:POST /:id/avatar",
  "src/api/src/routes/machines/core.ts:POST /pair",
  "src/api/src/routes/machines/core.ts:POST /:id/discover-models",
  "src/api/src/routes/pages.ts:POST /",
  "src/api/src/routes/pages.ts:PUT /:id",
  "src/api/src/routes/pages.ts:PUT /:id/doc",
  "src/api/src/routes/pages.ts:POST /:id/assets",
  "src/api/src/routes/pages.ts:PUT /:id/cover",
  "src/api/src/routes/servers/invites-and-icon.ts:POST /:id/icon",
  "src/api/src/routes/servers/invites-and-icon.ts:POST /:id/invites",
  "src/api/src/routes/users/profile-and-peers.ts:POST /me/avatar",
])

type MutatingRouteRateLimitIssue = {
  routeId: string
  file: string
  line: number
  kind: "missing-rate-limit" | "rate-limit-after-body-or-storage"
  detail: string
}

function isHighCostMutatingRoute(relPath: string, method: string, routePath: string): boolean {
  if (!HIGH_COST_MUTATING_METHODS.has(method)) return false
  if (HIGH_COST_ROUTE_PATH_RE.test(routePath)) return true
  if (relPath === "src/api/src/routes/channels/attachments-upload.ts") return true
  if (relPath === "src/api/src/routes/pages.ts") {
    return PAGES_WRITE_ROUTES.has(`${method.toUpperCase()} ${routePath}`)
  }
  return false
}

function collectLocalFunctions(sf: ts.SourceFile): Map<string, ts.Node> {
  const fns = new Map<string, ts.Node>()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      fns.set(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isFunctionLike(decl.initializer)) {
          fns.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return fns
}

function collectServiceImportBindings(
  sf: ts.SourceFile,
  fileRel: string,
  root: string,
  virtualFiles?: Record<string, string>,
): Map<string, { serviceRel: string; exportedName: string }> {
  const importedFromService = new Map<string, { serviceRel: string; exportedName: string }>()
  const fileDir = dirname(resolve(root, fileRel))
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (!spec.startsWith(".")) continue
    const candidateAbs = resolve(fileDir, spec.endsWith(".ts") ? spec : `${spec}.ts`)
    const candidateRel = toPosix(relative(root, candidateAbs))
    if (!candidateRel.startsWith("src/api/src/services/")) continue
    const exists = virtualFiles ? Object.hasOwn(virtualFiles, candidateRel) : existsSync(candidateAbs)
    if (!exists) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      if (!el.isTypeOnly) {
        importedFromService.set(el.name.text, {
          serviceRel: candidateRel,
          exportedName: (el.propertyName ?? el.name).text,
        })
      }
    }
  }
  return importedFromService
}

function isBodyOrStorageWriteCall(node: ts.CallExpression, sf: ts.SourceFile): boolean {
  const expr = unwrap(node.expression)
  if (ts.isIdentifier(expr)) return BODY_OR_STORAGE_CALLEES.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text
    const receiver = expr.expression.getText(sf).replace(/\s+/g, "")
    if (method === "text" || method === "json") {
      return (
        receiver === "req"
        || receiver === "request"
        || receiver === "c.req"
        || receiver === "c.req.raw"
        || receiver.endsWith(".req")
        || receiver.endsWith(".req.raw")
      )
    }
    if (method === "put" || method === "head") {
      return /(?:COMMUNITY_MEDIA|bucket|R2|PAGES_BUCKET)/i.test(receiver)
    }
    return BODY_OR_STORAGE_CALLEES.has(method)
  }
  return false
}

type FunctionRateLimitAudit = "ok" | "missing" | "after-body-or-storage"

interface ParsedModuleInfo {
  sf: ts.SourceFile
  aliases: ImportAliases
  localFns: Map<string, ts.Node>
}

function findEarliestRateLimitPos(rootNode: ts.Node, sf: ts.SourceFile, aliases: ImportAliases): number | null {
  let earliest: number | null = null
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n) && RATE_LIMIT_CALLEES.has(canonicalCallee(n.expression, aliases) ?? "")) {
      const pos = n.getStart(sf)
      if (earliest === null || pos < earliest) earliest = pos
    }
    ts.forEachChild(n, walk)
  }
  walk(rootNode)
  return earliest
}

function findEarliestBodyOrStoragePos(rootNode: ts.Node, sf: ts.SourceFile): number | null {
  let earliest: number | null = null
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n) && isBodyOrStorageWriteCall(n, sf)) {
      const pos = n.getStart(sf)
      if (earliest === null || pos < earliest) earliest = pos
    }
    ts.forEachChild(n, walk)
  }
  walk(rootNode)
  return earliest
}

function auditFunctionBodyRateLimit(
  fnNode: ts.Node,
  mod: ParsedModuleInfo,
  visited = new Set<string>(),
): FunctionRateLimitAudit {
  const earliestBodyPos = findEarliestBodyOrStoragePos(fnNode, mod.sf)
  const directRatePos = findEarliestRateLimitPos(fnNode, mod.sf, mod.aliases)
  if (directRatePos !== null) {
    return earliestBodyPos !== null && earliestBodyPos < directRatePos ? "after-body-or-storage" : "ok"
  }

  let delegatedResult: FunctionRateLimitAudit = "missing"
  const inspectCalls = (n: ts.Node) => {
    if (delegatedResult === "ok") return
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const calleeName = n.expression.text
      const localTarget = mod.localFns.get(calleeName)
      if (localTarget && !visited.has(calleeName)) {
        visited.add(calleeName)
        const subAudit = auditFunctionBodyRateLimit(localTarget, mod, visited)
        if (subAudit === "ok") {
          const callPos = n.getStart(mod.sf)
          delegatedResult = earliestBodyPos !== null && earliestBodyPos < callPos ? "after-body-or-storage" : "ok"
        } else if (subAudit === "after-body-or-storage") {
          delegatedResult = "after-body-or-storage"
        }
      }
    }
    ts.forEachChild(n, inspectCalls)
  }
  inspectCalls(fnNode)
  return delegatedResult
}

function scanHighCostMutatingRoutes(
  root: string,
  virtualFiles?: Record<string, string>,
): MutatingRouteRateLimitIssue[] {
  const routeFiles = virtualFiles
    ? Object.entries(virtualFiles)
        .filter(([rel]) => rel.startsWith("src/api/src/routes/"))
        .map(([rel, text]) => ({ rel, text }))
    : collectTsFiles(resolve(root, "src/api/src/routes")).map((abs) => ({
        rel: toPosix(relative(root, abs)),
        text: readFileSync(abs, "utf8"),
      }))

  const serviceModuleCache = new Map<string, ParsedModuleInfo>()
  const getServiceModule = (serviceRel: string): ParsedModuleInfo => {
    const cached = serviceModuleCache.get(serviceRel)
    if (cached) return cached
    const text = virtualFiles ? (virtualFiles[serviceRel] ?? "") : readFileSync(resolve(root, serviceRel), "utf8")
    const sf = ts.createSourceFile(serviceRel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const info: ParsedModuleInfo = { sf, aliases: collectImportAliases(sf), localFns: collectLocalFunctions(sf) }
    serviceModuleCache.set(serviceRel, info)
    return info
  }

  const issues: MutatingRouteRateLimitIssue[] = []

  for (const { rel, text } of routeFiles) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const mod: ParsedModuleInfo = { sf, aliases: collectImportAliases(sf), localFns: collectLocalFunctions(sf) }
    const serviceImports = collectServiceImportBindings(sf, rel, root, virtualFiles)

    const inspectRoute = (node: ts.Node) => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.arguments.length >= 2
        && ts.isStringLiteralLike(node.arguments[0]!)
      ) {
        const method = node.expression.name.text
        const routePath = node.arguments[0]!.text
        if (isHighCostMutatingRoute(rel, method, routePath)) {
          const handler = node.arguments[node.arguments.length - 1]!
          const line = lineOf(sf, node.arguments[0]!)
          const routeId = `${rel}:${method.toUpperCase()} ${routePath}`

          const localAudit = auditFunctionBodyRateLimit(handler, mod)
          let finalAudit: FunctionRateLimitAudit = localAudit

          if (localAudit === "missing") {
            const earliestBodyInHandler = findEarliestBodyOrStoragePos(handler, sf)
            const checkServiceDelegation = (n: ts.Node) => {
              if (finalAudit === "ok") return
              if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
                const binding = serviceImports.get(n.expression.text)
                if (binding) {
                  const serviceMod = getServiceModule(binding.serviceRel)
                  const targetFn = serviceMod.localFns.get(binding.exportedName)
                  if (targetFn) {
                    const serviceAudit = auditFunctionBodyRateLimit(targetFn, serviceMod)
                    if (serviceAudit === "ok") {
                      const callPos = n.getStart(sf)
                      finalAudit =
                        earliestBodyInHandler !== null && earliestBodyInHandler < callPos
                          ? "after-body-or-storage"
                          : "ok"
                    } else if (serviceAudit === "after-body-or-storage") {
                      finalAudit = "after-body-or-storage"
                    }
                  }
                }
              }
              ts.forEachChild(n, checkServiceDelegation)
            }
            checkServiceDelegation(handler)
          }

          if (finalAudit === "after-body-or-storage") {
            issues.push({
              routeId,
              file: rel,
              line,
              kind: "rate-limit-after-body-or-storage",
              detail: `${routeId} calls checkRateLimit AFTER body buffering or storage access; rate-limit before reading/writing payloads.`,
            })
          } else if (finalAudit === "missing") {
            issues.push({
              routeId,
              file: rel,
              line,
              kind: "missing-rate-limit",
              detail: `${routeId} is a high-cost mutating route without checkRateLimit(...) before body buffering/storage writes.`,
            })
          }
        }
      }
      ts.forEachChild(node, inspectRoute)
    }

    inspectRoute(sf)
  }

  return issues.sort((a, b) =>
    compareCodePoint(a.file, b.file) || a.line - b.line || compareCodePoint(a.routeId, b.routeId),
  )
}

describe("rate-limit policy, sharding, and raw-IP contract", () => {
  it("enforces bounded windows, sharded storage for all unauth & IP policies, and clamping across RATE_LIMITS", () => {
    const names = Object.keys(RATE_LIMITS) as RateLimitName[]
    expect(names.length).toBeGreaterThanOrEqual(20)

    for (const name of names) {
      const policy: RateLimitPolicy = RATE_LIMITS[name]
      const maxWindowMs = resolveRateLimitMaxWindowMs(name)

      expect(Number.isInteger(policy.windowMs) && policy.windowMs >= 1_000, `${name} windowMs`).toBe(true)
      expect(Number.isInteger(policy.max) && policy.max >= 1, `${name} max`).toBe(true)
      expect(maxWindowMs >= policy.windowMs && maxWindowMs <= MAX_POLICY_WINDOW_MS, `${name} maxWindowMs`).toBe(true)

      if (policy.auth === "unauthenticated" || policy.keyKind === "ip") {
        expect(policy.storage, `${name} unauth/IP policy must use sharded storage`).toBe("sharded")
      }
      if (policy.storage === "sharded") {
        expect(isShardedOnlyPolicy(name), `${name} isShardedOnlyPolicy`).toBe(true)
        expect(isShardedFixedWindow(policy.windowMs, name), `${name} default window sharded`).toBe(true)
        expect(isShardedFixedWindow(maxWindowMs, name), `${name} maxWindowMs sharded`).toBe(true)
        expect(isShardedFixedWindow(maxWindowMs + 1, name), `${name} overflow rejected from shard`).toBe(false)
      } else {
        expect(policy.auth, `${name} durable policy must be authenticated`).toBe("authenticated")
        expect(policy.windowMs > SHARDED_RATE_LIMIT_WINDOW_MAX_MS, `${name} durable windowMs > 60s`).toBe(true)
        expect(isShardedFixedWindow(policy.windowMs, name), `${name} durable policy not sharded`).toBe(false)
        expect(isShardedFixedWindow(10_000, name), `${name} durable policy never sharded even <= 60s`).toBe(false)
      }

      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
        expect(clampRateLimitWindowMs(name, bad), `${name} clamp(${bad})`).toBe(policy.windowMs)
      }
      expect(clampRateLimitWindowMs(name, 500), `${name} clamp min`).toBe(1_000)
      expect(clampRateLimitWindowMs(name, maxWindowMs * 10), `${name} clamp max`).toBe(maxWindowMs)
    }
  })

  it("verifies every production checkRateLimit site uses valid policies, hashed IPs, and clean domain separation", () => {
    const { usedPolicies, violations } = scanRateLimitCallSites(REPO_ROOT)
    expect(violations).toEqual([])
    const unusedPolicies = Object.keys(RATE_LIMITS).filter((name) => !usedPolicies.has(name))
    expect(unusedPolicies, "Every RATE_LIMITS entry must be referenced by at least one production caller").toEqual([])
  })

  it("catches raw IP keys, user-domain IP mixing, aliased/namespace imports, and unknown policy names", () => {
    const { violations } = scanRateLimitCallSites(REPO_ROOT, {
      "src/api/src/routes/synthetic-bad.ts": `
        import { checkRateLimit as rlCheck } from "../services/rate-limit"
        import * as rateLimitNs from "../services/rate-limit"
        import { resolveClientIp as rawClientIp, resolveRateLimitIpKey as hashedIp } from "../services/request-security"
        async function bad(c: any) {
          await rlCheck(c.env, "newsletter:subscribe", rawClientIp(c.req.raw))
          await rateLimitNs.checkRateLimit(c.env, "community:pageOpen", \`invite:\${rawClientIp(c.req.raw)}\`)
          const key = await hashedIp(c.req.raw, true)
          await rlCheck(c.env, "community:pageOpen", key)
          await rlCheck(c.env, "auth:nativeAttempt", c.req.raw.headers.get("cf-connecting-ip") ?? "x")
          await rateLimitNs.checkRateLimit(c.env, "nonexistent:policy", "k")
        }
      `,
    })

    expect(violations.map((v) => `${v.policy}:${v.reason}`)).toEqual([
      "newsletter:subscribe:raw/unhashed IP passed to checkRateLimit",
      "newsletter:subscribe:IP-scoped policy \"newsletter:subscribe\" must use canonical hashed IP key",
      "community:pageOpen:raw/unhashed IP passed to checkRateLimit",
      "community:pageOpen:IP key mixed into user-domain policy \"community:pageOpen\"",
      "community:pageOpen:IP key mixed into user-domain policy \"community:pageOpen\"",
      "auth:nativeAttempt:raw/unhashed IP passed to checkRateLimit",
      "auth:nativeAttempt:IP-scoped policy \"auth:nativeAttempt\" must use canonical hashed IP key",
      "nonexistent:policy:unknown policy \"nonexistent:policy\" not in RATE_LIMITS",
    ])
  })

  it("ratchets high-cost mutating upload/avatar/icon/ticket/token/cover/assets/pair/discover-models/invites/pages routes with zero new unprotected routes allowed", () => {
    expect(LEGACY_UNPROTECTED_MUTATING_ROUTES.size).toBeLessThanOrEqual(LEGACY_UNPROTECTED_MUTATING_ROUTES_CEILING)

    const liveIssues = scanHighCostMutatingRoutes(REPO_ROOT)
    const liveIds = new Set(liveIssues.map((issue) => issue.routeId))

    const unexpected = liveIssues
      .filter((issue) => !LEGACY_UNPROTECTED_MUTATING_ROUTES.has(issue.routeId))
      .map((issue) => `${issue.routeId} (${issue.kind})`)
      .sort(compareCodePoint)
    const stale = [...LEGACY_UNPROTECTED_MUTATING_ROUTES]
      .filter((routeId) => !liveIds.has(routeId))
      .sort(compareCodePoint)

    expect(
      unexpected,
      "New high-cost mutating route lacks checkRateLimit(...) before body buffering/storage writes.",
    ).toEqual([])
    expect(
      stale,
      "Fixed route(s) are still listed in LEGACY_UNPROTECTED_MUTATING_ROUTES; delete fixed entries and tighten LEGACY_UNPROTECTED_MUTATING_ROUTES_CEILING.",
    ).toEqual([])
  })

  it("catches synthetic high-cost mutating routes missing checkRateLimit, unprotected sibling service calls, and post-body delegated helpers", () => {
    const issues = scanHighCostMutatingRoutes(REPO_ROOT, {
      "src/api/src/services/synthetic-mixed-service.ts": `
        import { checkRateLimit } from "./rate-limit"
        export async function protectedHelper(env: any, userId: string, req: Request) {
          const rate = await checkRateLimit(env, "community:upload", userId)
          if (!rate.allowed) return null
          return await readBoundedRawBody(req, 1024)
        }
        export async function unprotectedSibling(req: Request) {
          return await readBoundedRawBody(req, 1024)
        }
        export async function lateRateLimitService(env: any, userId: string, req: Request) {
          const body = await parseJsonWithSchema(req, null)
          const rate = await checkRateLimit(env, "community:upload", userId)
          return [body, rate]
        }
      `,
      "src/api/src/routes/synthetic-mutating.ts": `
        import { checkRateLimit } from "../services/rate-limit"
        import {
          protectedHelper,
          unprotectedSibling,
          lateRateLimitService,
        } from "../services/synthetic-mixed-service"
        async function localLateHelper(c: any) {
          const body = await readPageCoverBody(c.req.raw)
          const rate = await checkRateLimit(c.env, "community:upload", "u1")
          return [body, rate]
        }
        export const routes = app
          .post("/:id/avatar", async (c: any) => {
            return handleUserAvatarUpload(c.req.raw)
          })
          .post("/:id/assets", async (c: any) => {
            const body = await readPageCoverBody(c.req.raw)
            const rate = await checkRateLimit(c.env, "community:upload", "u1")
            return [body, rate]
          })
          .post("/:id/icon", async (c: any) => {
            return unprotectedSibling(c.req.raw)
          })
          .post("/:id/invites", async (c: any) => {
            return lateRateLimitService(c.env, "u1", c.req.raw)
          })
          .post("/:id/pair", async (c: any) => {
            return localLateHelper(c)
          })
          .post("/:id/ticket", async (c: any) => {
            return protectedHelper(c.env, "u1", c.req.raw)
          })
          .post("/:id/cover", async (c: any) => {
            const rate = await checkRateLimit(c.env, "community:upload", "u1")
            if (!rate.allowed) return c.json({}, 429)
            const body = await readPageCoverBody(c.req.raw)
            return c.json({ ok: Boolean(body) })
          })
      `,
    })

    expect(issues.map((issue) => `${issue.routeId}:${issue.kind}`)).toEqual([
      "src/api/src/routes/synthetic-mutating.ts:POST /:id/avatar:missing-rate-limit",
      "src/api/src/routes/synthetic-mutating.ts:POST /:id/assets:rate-limit-after-body-or-storage",
      "src/api/src/routes/synthetic-mutating.ts:POST /:id/icon:missing-rate-limit",
      "src/api/src/routes/synthetic-mutating.ts:POST /:id/invites:rate-limit-after-body-or-storage",
      "src/api/src/routes/synthetic-mutating.ts:POST /:id/pair:rate-limit-after-body-or-storage",
    ])
  })
})

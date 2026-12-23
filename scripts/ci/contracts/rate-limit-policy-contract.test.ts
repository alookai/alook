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
import { compareCodePoint, toPosix } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SCAN_DIRS = ["src/api/src", "src/shared/src", "src/ws-do/src"] as const
const RATE_LIMIT_CALLEES = new Set(["checkRateLimit", "checkRateLimitImpl"])
const HASHED_IP_CALLEES = new Set(["resolveRateLimitIpKey", "resolveAuthRateLimitIpKey"])
const RAW_IP_CALLEES = new Set(["resolveClientIp", "resolveTrustedClientIp"])
const RAW_IP_HEADERS = new Set(["cf-connecting-ip", "x-forwarded-for"])
const MAX_POLICY_WINDOW_MS = 3_600_000

type KeyAudit = { usesRawIp: boolean; usesHashedIp: boolean }
type RateLimitViolation = { file: string; line: number; policy: string | null; reason: string }
type ImportAliases = Map<string, string>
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

function collectImportAliases(sourceFile: ts.SourceFile): ImportAliases {
  const aliases: ImportAliases = new Map()
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly && el.propertyName) aliases.set(el.name.text, el.propertyName.text)
      }
    }
  }
  return aliases
}

function canonicalCalleeName(expr: ts.Expression, aliases: ImportAliases): string | null {
  if (ts.isIdentifier(expr)) return aliases.get(expr.text) ?? expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return null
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
  const name = canonicalCalleeName(node.expression, aliases)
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
    const name = canonicalCalleeName(expr.expression, aliases)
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
      if (ts.isCallExpression(node) && RATE_LIMIT_CALLEES.has(canonicalCalleeName(node.expression, aliases) ?? "")) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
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
const LEGACY_UNPROTECTED_MUTATING_ROUTES_CEILING = 13
const LEGACY_UNPROTECTED_MUTATING_ROUTES = new Set<string>([
  "src/api/src/routes/attachments.ts:POST /:id/attachments/:attachmentId/preview-token",
  "src/api/src/routes/automation/operations.ts:POST /machines/:id/discover-models",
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

function collectServiceImportFiles(
  sf: ts.SourceFile,
  fileRel: string,
  root: string,
  virtualFiles?: Record<string, string>,
): Map<string, string> {
  const importedFromService = new Map<string, string>()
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
      if (!el.isTypeOnly) importedFromService.set(el.name.text, candidateRel)
    }
  }
  return importedFromService
}

function isBodyOrStorageWriteCall(node: ts.CallExpression, sf: ts.SourceFile): boolean {
  const expr = node.expression
  if (ts.isIdentifier(expr)) return BODY_OR_STORAGE_CALLEES.has(expr.text)
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text
    const receiver = expr.expression.getText(sf).replace(/\s+/g, "")
    if (method === "text" || method === "json") {
      return receiver === "c.req" || receiver === "c.req.raw" || receiver.endsWith(".req") || receiver.endsWith(".req.raw")
    }
    if (method === "put" || method === "head") {
      return /(?:COMMUNITY_MEDIA|bucket|R2|PAGES_BUCKET)/i.test(receiver)
    }
    return BODY_OR_STORAGE_CALLEES.has(method)
  }
  return false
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

  const serviceHasRateLimitCache = new Map<string, boolean>()
  const serviceHasRateLimit = (serviceRel: string): boolean => {
    const cached = serviceHasRateLimitCache.get(serviceRel)
    if (cached !== undefined) return cached
    const text = virtualFiles ? (virtualFiles[serviceRel] ?? "") : readFileSync(resolve(root, serviceRel), "utf8")
    const hasCheck = /\bcheckRateLimit(?:Impl)?\s*\(/.test(text)
    serviceHasRateLimitCache.set(serviceRel, hasCheck)
    return hasCheck
  }

  const issues: MutatingRouteRateLimitIssue[] = []

  for (const { rel, text } of routeFiles) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const aliases = collectImportAliases(sf)
    const localFns = collectLocalFunctions(sf)
    const serviceImports = collectServiceImportFiles(sf, rel, root, virtualFiles)

    const findRateLimitPos = (rootNode: ts.Node): number | null => {
      let earliest: number | null = null
      const walk = (n: ts.Node) => {
        if (ts.isCallExpression(n) && RATE_LIMIT_CALLEES.has(canonicalCalleeName(n.expression, aliases) ?? "")) {
          const pos = n.getStart(sf)
          if (earliest === null || pos < earliest) earliest = pos
        }
        ts.forEachChild(n, walk)
      }
      walk(rootNode)
      return earliest
    }

    const findBodyOrStoragePos = (rootNode: ts.Node): number | null => {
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
          const line = sf.getLineAndCharacterOfPosition(node.arguments[0]!.getStart(sf)).line + 1
          const routeId = `${rel}:${method.toUpperCase()} ${routePath}`

          const directRatePos = findRateLimitPos(handler)
          if (directRatePos !== null) {
            const earliestBodyPos = findBodyOrStoragePos(handler)
            if (earliestBodyPos !== null && earliestBodyPos < directRatePos) {
              issues.push({
                routeId,
                file: rel,
                line,
                kind: "rate-limit-after-body-or-storage",
                detail: `${routeId} calls checkRateLimit AFTER body buffering or storage access; rate-limit before reading/writing payloads.`,
              })
            }
          } else {
            let delegatedProtected = false
            const checkDelegation = (n: ts.Node) => {
              if (delegatedProtected) return
              if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
                const fnName = n.expression.text
                const localFn = localFns.get(fnName)
                if (localFn && findRateLimitPos(localFn) !== null) {
                  delegatedProtected = true
                  return
                }
                const serviceRel = serviceImports.get(fnName)
                if (serviceRel && serviceHasRateLimit(serviceRel)) {
                  delegatedProtected = true
                  return
                }
              }
              ts.forEachChild(n, checkDelegation)
            }
            checkDelegation(handler)

            if (!delegatedProtected) {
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

  it("catches synthetic high-cost mutating routes missing checkRateLimit or calling it after body buffering/storage writes", () => {
    const issues = scanHighCostMutatingRoutes(REPO_ROOT, {
      "src/api/src/routes/synthetic-mutating.ts": `
        import { checkRateLimit } from "../services/rate-limit"
        export const routes = app
          .post("/:id/avatar", async (c: any) => {
            return handleUserAvatarUpload(c.req.raw)
          })
          .post("/:id/assets", async (c: any) => {
            const body = await readPageCoverBody(c.req.raw)
            const rate = await checkRateLimit(c.env, "community:upload", "u1")
            return [body, rate]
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
    ])
  })
})

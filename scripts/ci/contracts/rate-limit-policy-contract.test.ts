import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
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
})

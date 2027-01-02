import { readFileSync, readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"
import { toPosix } from "./ast-scan-helpers"

export type ActorEgressViolationKind =
  | "low-level-masking-helper"
  | "disallowed-owner-self-scope"
  | "raw-bot-identity-egress"
  | "unscoped-handle-lookup"
  | "disallowed-delegated-human-route"
  | "hidden-bot-error-oracle"

export interface ActorEgressViolation {
  kind: ActorEgressViolationKind
  file: string
  line: number
  symbol: string
  detail: string
}

const GATEWAY_FILES = new Set([
  "src/api/src/services/actor-egress.ts",
  "src/ws-do/src/ws-durable/ws-actor-egress.ts",
])

const OWNER_SELF_DEFINITION_FILES = new Set([
  "src/shared/src/community/actor-egress.ts",
  "src/shared/src/db/queries/community/user-profile.ts",
  "src/api/src/services/actor-egress.ts",
])

const LOW_LEVEL_MASKING_SYMBOLS = new Set([
  "pickMaskedBotStatus",
  "isHiddenServerBotRow",
  "resolveHiddenBotIds",
  "resolveHiddenBotIdsInServer",
  "resolveHiddenBotIdsForViewer",
  "resolveHiddenBotIdsByUserIds",
  "isBotHiddenForViewer",
  "hiddenBotIdsFromServerProfileRows",
  "projectActorFields",
  "projectCommunityUserFields",
  "resolveHiddenBotChannelKeys",
])

/**
 * Exact, justified policy-only allowlist (`file:symbol`) where low-level hidden
 * bot classification is required for permission math (NOT DTO serialization).
 */
const POLICY_ONLY_HELPER_ALLOWLIST = new Set([
  "src/api/src/routes/channels/access-and-pins.ts:isHiddenServerBotRow",
])

/**
 * Strict exact-file allowlist for `"owner_self"` scopes: ONLY the single
 * verified owner-only bot alert caller may opt in (zero prefix wildcards).
 */
const OWNER_SELF_ALLOWLIST_FILES = new Set([
  "src/ws-do/src/ws-durable/bot-error-alert.ts",
])

/**
 * Global `@handle#NNNN` lookup helpers that can resolve arbitrary users across
 * tenants; callers MUST be verified scoped gateways returning uniform errors.
 */
const UNSCOPED_HANDLE_LOOKUP_SYMBOLS = new Set([
  "getUsersByHandlesInternal",
  "getUserByNameAndDiscriminator",
  "getUserByNameCaseInsensitive",
])

const SCOPED_HANDLE_LOOKUP_ALLOWLIST_FILES = new Set([
  "src/api/src/routes/friends/mutations.ts",
  "src/api/src/routes/messages/mark-blocked-by.ts",
  // resolvePageWriterHandle enforces relationship scope (accepted friend, shared server, or shared DM/Group DM)
  // without consulting isBotHidden so disguised bots stay indistinguishable from humans and strangers collapse to 404.
  "src/api/src/services/actor-egress.ts",
  "src/api/src/services/resolve-ref.ts",
])

/**
 * Strict exact `file:METHOD /path` allowlist for `allowDelegatedHuman: true`.
 * Adding a new delegated route requires security audit, explicit allowlist
 * registration here, and delegated-actor branch tests.
 */
const ALLOW_DELEGATED_HUMAN_ROUTE_ALLOWLIST = new Set([
  "src/api/src/routes/servers/core.ts:GET /channels",
  "src/api/src/routes/servers/core.ts:POST /:id/leave",
  "src/api/src/routes/channels/members.ts:DELETE /:id/members/:userId",
])

const HONO_ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "on"])

const BOT_ERROR_WORD_RE = /\bbots?\b/i

const BOT_HIDDEN_GUARD_CALLEES = new Set([
  "isBotHidden",
  "isBotHiddenById",
])

/**
 * Minimal exact `file:error` allowlist for verified caller-self or same-owner
 * household bot errors in non-owner-only routes.
 */
const CROSS_USER_BOT_ERROR_ALLOWLIST = new Set([
  "src/api/src/routes/runtimes.ts:forbidden: bots cannot access human runtime metadata",
  "src/api/src/routes/friends/mutations.ts:bots must remove a friend by username",
  "src/api/src/routes/friends/mutations.ts:cannot remove household bot friendship",
])

/**
 * Cross-user endpoints residing inside owner-management directories that MUST
 * still be scanned for both `owner_self` and raw bot-identity egress.
 */
const CROSS_USER_SURFACE_EXCLUSIONS = new Set([
  "src/api/src/routes/bots/avatar.ts",
  "src/api/src/routes/bots/tasks.ts",
  "src/api/src/routes/bots/telemetry-and-notifications.ts",
])

/**
 * Owner-only management / auth / internal machine surfaces exempt from the
 * third-party actor egress serialization guard.
 */
const OWNER_ONLY_SURFACE_PREFIXES = [
  "src/api/src/routes/bots/",
  "src/api/src/routes/machines/",
  "src/api/src/routes/daemon/",
  "src/api/src/routes/automation/",
  "src/api/src/middleware/",
  "src/api/src/services/billing/",
  "src/api/src/services/webhooks/",
] as const

const OWNER_ONLY_SURFACE_FILES = new Set([
  "src/api/src/routes/auth.ts",
  "src/api/src/routes/billing.ts",
  "src/api/src/routes/schedule.ts",
  "src/api/src/services/better-auth.ts",
  "src/api/src/services/machines-read.ts",
  "src/api/src/services/machine-disconnect.ts",
  "src/api/src/services/misc-domain.ts",
  "src/api/src/services/schedule.ts",
  "src/ws-do/src/routes/audit-broadcast.ts",
  "src/ws-do/src/routes/owner-schedule.ts",
  "src/ws-do/src/ws-durable/bot-error-alert.ts",
  "src/ws-do/src/ws-durable/machine-im.ts",
  "src/ws-do/src/ws-durable/machine-models.ts",
  "src/ws-do/src/ws-durable/machine-pii.ts",
  "src/ws-do/src/ws-durable/machine-telemetry.ts",
  "src/ws-do/src/ws-durable/owned-bot-runtime.ts",
])

const OWNER_ONLY_SERVICE_FILE_PATTERNS = [
  /^src\/api\/src\/services\/(?:bot-|daemon-|automation-)/,
  /^src\/ws-do\/src\/routes\/community-machine-/,
]

const SENSITIVE_EGRESS_KEYS = new Set([
  "isBot",
  "botOwnerId",
  "ownerUserId",
  "botRuntime",
  "cliType",
])

/**
 * Exact `file:property` allowlist for non-actor / non-bot-branch egress fields.
 * Keep at zero or minimal exact entries — zero wildcards.
 */
const RAW_EGRESS_PROPERTY_ALLOWLIST = new Set([
  "src/api/src/services/fanout.ts:ownerUserId", // human-only branch of `fanOutProfileUpdate` (bot branch delegates to `broadcastSplitBotProfileUpdate`)
])

const EGRESS_SINK_CALLEE_PATTERNS = [
  /^json$/, // c.json(...) / Response.json(...)
  /^writeCommunityContractJson$/,
  /^broadcastTo/,
  /^broadcastDeliveries/,
  /^fanOutTo/,
  /^fanOutProfileUpdate$/,
  /^fanOutStatusUpdate$/,
  /^fanOutIdentityUpdate$/,
  /^notifyUserDO$/,
  /^sendPresenceSnapshotFrame$/,
  /^sendWsFrame$/,
]

function isProductionTsFile(relPath: string): boolean {
  return (
    relPath.endsWith(".ts")
    && !relPath.endsWith(".test.ts")
    && !relPath.endsWith(".d.ts")
    && !relPath.includes("/__mocks__/")
    && !relPath.includes("/test/")
    && !relPath.includes("/test-runtime/")
    && !relPath.endsWith("/test-harness.ts")
  )
}

function listProductionTsFiles(root: string, dir: string): string[] {
  const fullDir = resolve(root, dir)
  return readdirSync(fullDir, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = resolve(fullDir, entry.name)
      if (entry.isDirectory()) return listProductionTsFiles(root, relative(root, fullPath))
      const rel = toPosix(relative(root, fullPath))
      return isProductionTsFile(rel) ? [rel] : []
    })
    .sort()
}

function isOwnerSelfAllowed(file: string): boolean {
  return OWNER_SELF_DEFINITION_FILES.has(file) || OWNER_SELF_ALLOWLIST_FILES.has(file)
}

function isOwnerOnlySurface(file: string): boolean {
  if (CROSS_USER_SURFACE_EXCLUSIONS.has(file)) return false
  if (GATEWAY_FILES.has(file)) return true
  if (OWNER_ONLY_SURFACE_FILES.has(file)) return true
  if (OWNER_ONLY_SURFACE_PREFIXES.some((prefix) => file.startsWith(prefix))) return true
  return OWNER_ONLY_SERVICE_FILE_PATTERNS.some((pattern) => pattern.test(file))
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

function unwrapAssertion(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function stringLiteralValue(expr: ts.Expression): string | null {
  const unwrapped = unwrapAssertion(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return null
}

function calleeName(expr: ts.LeftHandSideExpression): string | null {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return null
}

function isJsonResponseCall(node: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "json"
    && ts.isIdentifier(node.expression.expression)
    && (node.expression.expression.text === "c" || node.expression.expression.text === "Response")
  )
}

function isEgressSinkCall(node: ts.CallExpression): boolean {
  const name = calleeName(node.expression)
  if (!name) return false
  if (name === "json") return isJsonResponseCall(node)
  return EGRESS_SINK_CALLEE_PATTERNS.some((pattern) => pattern.test(name))
}

function resolveEnclosingHonoRouteKey(relPath: string, actorCall: ts.CallExpression): string {
  const routeCall = actorCall.parent
  const methodName = routeCall && ts.isCallExpression(routeCall) ? calleeName(routeCall.expression) : null
  if (!routeCall || !ts.isCallExpression(routeCall) || !methodName || !HONO_ROUTE_METHODS.has(methodName)) {
    return `${relPath}:<unscoped>`
  }
  const arg0 = routeCall.arguments[0] ? stringLiteralValue(routeCall.arguments[0]) : null
  if (methodName === "on") {
    const arg1 = routeCall.arguments[1] ? stringLiteralValue(routeCall.arguments[1]) : null
    return arg0 && arg1 ? `${relPath}:${arg0.toUpperCase()} ${arg1}` : `${relPath}:<unscoped>`
  }
  return arg0 ? `${relPath}:${methodName.toUpperCase()} ${arg0}` : `${relPath}:<unscoped>`
}

function isBotFlagReadNode(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "isBot" || node.name.text === "userIsBot"
  }
  if (ts.isElementAccessExpression(node) && node.argumentExpression) {
    const key = stringLiteralValue(node.argumentExpression)
    return key === "isBot" || key === "userIsBot"
  }
  if (ts.isBindingElement(node)) {
    const bound = node.propertyName
      ? propertyNameText(node.propertyName)
      : (ts.isIdentifier(node.name) ? node.name.text : null)
    return bound === "isBot" || bound === "userIsBot"
  }
  if (ts.isIdentifier(node) && node.text === "targetIsBot") {
    const p = node.parent
    return !(p && ((ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node)))
  }
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "target_is_bot"
}

function subtreeMatches(root: ts.Node, pred: (n: ts.Node) => boolean): boolean {
  let found = false
  const walk = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n)) return
    if (pred(n)) {
      found = true
      return
    }
    ts.forEachChild(n, walk)
  }
  walk(root)
  return found
}

function isPositiveCallerSelfCondition(expr: ts.Expression): boolean {
  const cur = unwrapAssertion(expr)
  if (!ts.isBinaryExpression(cur)) return false
  const op = cur.operatorToken.kind
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
    return (
      !subtreeMatches(cur, isBotFlagReadNode)
      && (isPositiveCallerSelfCondition(cur.left) || isPositiveCallerSelfCondition(cur.right))
    )
  }
  const want =
    op === ts.SyntaxKind.EqualsEqualsEqualsToken ? "bot"
      : op === ts.SyntaxKind.ExclamationEqualsEqualsToken ? "human"
      : null
  if (!want) return false
  const isActorKind = (lhs: ts.Expression, rhs: ts.Expression) =>
    ts.isPropertyAccessExpression(lhs)
    && ts.isIdentifier(lhs.expression)
    && lhs.expression.text === "actor"
    && lhs.name.text === "kind"
    && stringLiteralValue(rhs) === want
  return (
    isActorKind(unwrapAssertion(cur.left), unwrapAssertion(cur.right))
    || isActorKind(unwrapAssertion(cur.right), unwrapAssertion(cur.left))
  )
}

function isPureCallerSelfBotBranch(node: ts.Node, fnNode: ts.Node): boolean {
  if (subtreeMatches(node, isBotFlagReadNode)) return false
  let sawCallerSelf = false
  for (let cur: ts.Node | undefined = node; cur && cur !== fnNode; cur = cur.parent) {
    const p = cur.parent
    if (!p) break
    if (ts.isIfStatement(p)) {
      if (subtreeMatches(p.expression, isBotFlagReadNode)) return false
      if (cur === p.thenStatement && isPositiveCallerSelfCondition(p.expression)) sawCallerSelf = true
    } else if (
      ((ts.isCaseClause(p) || ts.isSwitchStatement(p)) && subtreeMatches(p.expression, isBotFlagReadNode))
      || (ts.isConditionalExpression(p) && subtreeMatches(p.condition, isBotFlagReadNode))
      || (ts.isBinaryExpression(p) && cur === p.right && subtreeMatches(p.left, isBotFlagReadNode))
    ) {
      return false
    }
  }
  return sawCallerSelf
}

function isDirectHiddenBotCall(expr: ts.Expression): boolean {
  let cur = unwrapAssertion(expr)
  if (ts.isAwaitExpression(cur)) cur = unwrapAssertion(cur.expression)
  const name = ts.isCallExpression(cur) ? calleeName(cur.expression) : null
  return Boolean(name && BOT_HIDDEN_GUARD_CALLEES.has(name))
}

function collectErrorStrings(
  expr: ts.Expression,
  fnLocalVars: Map<string, ts.Expression[]>,
  visited = new Set<string>(),
): string[] {
  const u = unwrapAssertion(expr)
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return [u.text]
  if (ts.isTemplateExpression(u)) {
    return [
      u.head.text,
      ...u.templateSpans.flatMap((s) => [...collectErrorStrings(s.expression, fnLocalVars, visited), s.literal.text]),
    ]
  }
  if (ts.isConditionalExpression(u)) {
    return [...collectErrorStrings(u.whenTrue, fnLocalVars, visited), ...collectErrorStrings(u.whenFalse, fnLocalVars, visited)]
  }
  if (ts.isBinaryExpression(u)) {
    return [...collectErrorStrings(u.left, fnLocalVars, visited), ...collectErrorStrings(u.right, fnLocalVars, visited)]
  }
  if (ts.isIdentifier(u) && !visited.has(u.text)) {
    const inits = fnLocalVars.get(u.text)
    if (!inits) return []
    const next = new Set(visited)
    next.add(u.text)
    return inits.flatMap((init) => collectErrorStrings(init, fnLocalVars, next))
  }
  return []
}

function isErrorSinkGuardedByHiddenCheck(
  callNode: ts.Node,
  errorExprs: readonly ts.Expression[],
  fnNode: ts.Node,
  fnLocalVars: Map<string, ts.Expression[]>,
): boolean {
  const hiddenVars = new Set<string>()
  const branchGuards: Array<{ cond: ts.Expression; need: "hidden" | "visible" }> = []
  for (let cur: ts.Node | undefined = callNode; cur && cur !== fnNode; cur = cur.parent) {
    const p = cur.parent
    if (!p) break
    if (ts.isBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      const idx = p.statements.indexOf(cur as ts.Statement)
      for (let i = 0; i < idx; i++) {
        const stmt = p.statements[i]!
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer && isDirectHiddenBotCall(decl.initializer)) {
            hiddenVars.add(decl.name.text)
          }
        }
      }
    } else if (ts.isIfStatement(p) && (cur === p.thenStatement || cur === p.elseStatement)) {
      branchGuards.push({ cond: p.expression, need: cur === p.thenStatement ? "visible" : "hidden" })
    } else if (ts.isConditionalExpression(p) && (cur === p.whenTrue || cur === p.whenFalse)) {
      branchGuards.push({ cond: p.condition, need: cur === p.whenTrue ? "visible" : "hidden" })
    }
  }
  const guardPolarity = (expr: ts.Expression): "hidden" | "visible" | null => {
    const u = unwrapAssertion(expr)
    if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
      const inner = guardPolarity(u.operand)
      return inner === "hidden" ? "visible" : inner === "visible" ? "hidden" : null
    }
    if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const l = guardPolarity(u.left)
      const r = guardPolarity(u.right)
      return l === "hidden" || r === "hidden" ? null : (l === "visible" || r === "visible" ? "visible" : null)
    }
    return isDirectHiddenBotCall(u) || (ts.isIdentifier(u) && hiddenVars.has(u.text)) ? "hidden" : null
  }
  if (branchGuards.some((g) => guardPolarity(g.cond) === g.need)) return true
  const hasBot = (e: ts.Expression) => collectErrorStrings(e, fnLocalVars).some((s) => BOT_ERROR_WORD_RE.test(s))
  return errorExprs.every((expr) => {
    if (!hasBot(expr)) return true
    const u = unwrapAssertion(expr)
    const pol = ts.isConditionalExpression(u) ? guardPolarity(u.condition) : null
    return Boolean(pol) && ts.isConditionalExpression(u) && !hasBot(pol === "hidden" ? u.whenTrue : u.whenFalse)
  })
}

function extractSinkErrorExprs(
  payloadExpr: ts.Expression,
  targetKey: "error" | "message",
  fnLocalVars: Map<string, ts.Expression[]>,
): ts.Expression[] {
  const out: ts.Expression[] = []
  const visited = new Set<string>()
  const inspect = (expr: ts.Expression) => {
    const u = unwrapAssertion(expr)
    if (ts.isObjectLiteralExpression(u)) {
      for (const prop of u.properties) {
        if (ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === targetKey) out.push(prop.initializer)
        else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetKey) out.push(prop.name)
        else if (ts.isSpreadAssignment(prop)) inspect(prop.expression)
      }
    } else if (ts.isConditionalExpression(u)) {
      inspect(u.whenTrue)
      inspect(u.whenFalse)
    } else if (ts.isIdentifier(u) && !visited.has(u.text)) {
      visited.add(u.text)
      for (const init of fnLocalVars.get(u.text) ?? []) inspect(init)
    }
  }
  inspect(payloadExpr)
  return out
}

function matchErrorSink(node: ts.Node): { call: ts.Node; payloadExpr: ts.Expression; key: "error" | "message" } | null {
  if (ts.isCallExpression(node) && isJsonResponseCall(node) && node.arguments[0]) {
    return { call: node, payloadExpr: node.arguments[0], key: "error" }
  }
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || !node.arguments) return null
  if (node.expression.text === "Response" && node.arguments[0]) {
    const a0 = unwrapAssertion(node.arguments[0])
    const isJsonStringify =
      ts.isCallExpression(a0)
      && ts.isPropertyAccessExpression(a0.expression)
      && ts.isIdentifier(a0.expression.expression)
      && a0.expression.expression.text === "JSON"
      && a0.expression.name.text === "stringify"
      && a0.arguments[0]
    if (isJsonStringify) return { call: node, payloadExpr: a0.arguments[0]!, key: "error" }
  }
  if (node.expression.text === "HTTPException" && node.arguments[1]) {
    return { call: node, payloadExpr: node.arguments[1], key: "message" }
  }
  return null
}

function scanDelegatedHumanCall(
  relPath: string,
  sourceFile: ts.SourceFile,
  node: ts.CallExpression,
  violations: ActorEgressViolation[],
): void {
  const push = (target: ts.Node, symbol: string, detail: string) =>
    violations.push({ kind: "disallowed-delegated-human-route", file: relPath, line: lineNumber(sourceFile, target), symbol, detail })
  const arg0 = unwrapAssertion(node.arguments[0]!)
  if (node.arguments.length > 1 || !ts.isObjectLiteralExpression(arg0)) {
    push(arg0, `${relPath}:<non-literal-options>`, "requireCommunityActor() requires an inline object literal")
    return
  }
  for (const prop of arg0.properties) {
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
      push(prop, `${relPath}:<non-literal-options>`, "requireCommunityActor() options forbid spreads, getters, and methods")
      continue
    }
    const key = ts.isShorthandPropertyAssignment(prop) ? prop.name.text : propertyNameText(prop.name)
    if (!key) {
      push(prop, `${relPath}:<computed-key>`, "requireCommunityActor() options forbid computed property keys")
      continue
    }
    if (key !== "allowDelegatedHuman") continue
    if (ts.isPropertyAssignment(prop) && unwrapAssertion(prop.initializer).kind === ts.SyntaxKind.FalseKeyword) continue
    const routeKey = resolveEnclosingHonoRouteKey(relPath, node)
    if (!ALLOW_DELEGATED_HUMAN_ROUTE_ALLOWLIST.has(routeKey)) {
      push(prop, routeKey, `Unallowlisted "allowDelegatedHuman" opt-in at "${routeKey}"`)
    }
  }
}

function scanFnBotErrorOracles(
  relPath: string,
  sourceFile: ts.SourceFile,
  fnNode: ts.FunctionLikeDeclaration,
  violations: ActorEgressViolation[],
): void {
  if (!fnNode.body) return
  let readsBotFlag = false
  const sinks: Array<{ call: ts.Node; payloadExpr: ts.Expression; key: "error" | "message" }> = []
  const fnLocalVars = new Map<string, ts.Expression[]>()
  const bind = (name: string, init: ts.Expression) => {
    const list = fnLocalVars.get(name)
    if (list) list.push(init)
    else fnLocalVars.set(name, [init])
  }
  const scanBody = (n: ts.Node) => {
    if (n !== fnNode.body && ts.isFunctionLike(n)) return
    if (isBotFlagReadNode(n)) readsBotFlag = true
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) bind(n.name.text, n.initializer)
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
      bind(n.left.text, n.right)
    }
    const sink = matchErrorSink(n)
    if (sink) sinks.push(sink)
    ts.forEachChild(n, scanBody)
  }
  scanBody(fnNode.body)
  if (!readsBotFlag || sinks.length === 0) return
  for (const sink of sinks) {
    if (isPureCallerSelfBotBranch(sink.call, fnNode)) continue
    const errorExprs = extractSinkErrorExprs(sink.payloadExpr, sink.key, fnLocalVars)
    const matched = errorExprs
      .flatMap((expr) => collectErrorStrings(expr, fnLocalVars))
      .filter((t) => BOT_ERROR_WORD_RE.test(t) && !CROSS_USER_BOT_ERROR_ALLOWLIST.has(`${relPath}:${t}`))
    if (matched.length > 0 && !isErrorSinkGuardedByHiddenCheck(sink.call, errorExprs, fnNode, fnLocalVars)) {
      violations.push({
        kind: "hidden-bot-error-oracle",
        file: relPath,
        line: lineNumber(sourceFile, sink.call),
        symbol: matched[0]!,
        detail: `Cross-user route reads bot state and returns "${matched[0]}" without gating it on isBotHidden()`,
      })
    }
  }
}

function lineNumber(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function scanSourceText(
  relPath: string,
  sourceText: string,
  options: {
    checkLowLevelHelpers: boolean
    checkOwnerSelf: boolean
    checkRawEgress: boolean
    checkDelegatedHumanRoutes: boolean
    checkBotErrorOracles: boolean
  },
): ActorEgressViolation[] {
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const violations: ActorEgressViolation[] = []

  const localVarInitializers = new Map<string, ts.Expression[]>()
  const collectLocalVars = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const existing = localVarInitializers.get(node.name.text)
      if (existing) existing.push(node.initializer)
      else localVarInitializers.set(node.name.text, [node.initializer])
    }
    ts.forEachChild(node, collectLocalVars)
  }
  collectLocalVars(sourceFile)

  const scannedVars = new Set<string>()
  const scanEgressExpr = (node: ts.Node) => {
    if (ts.isIdentifier(node)) {
      const inits = localVarInitializers.get(node.text)
      if (inits && !scannedVars.has(node.text)) {
        scannedVars.add(node.text)
        for (const init of inits) scanEgressExpr(init)
      }
      return
    }
    if (ts.isAwaitExpression(node)) {
      return
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      // Descend into array/transform callbacks like `rows.map((r) => ({ isBot: r.isBot }))`
      // and schema `.parse({ ... })` wrappers, NOT arbitrary DB/helper input argument bags.
      if (name === "map" || name === "flatMap" || name === "parse") {
        for (const arg of node.arguments) scanEgressExpr(arg)
      }
      return
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (ts.isBlock(node.body)) {
        const visitReturns = (n: ts.Node) => {
          if (ts.isReturnStatement(n) && n.expression) {
            scanEgressExpr(n.expression)
            return
          }
          if (ts.isFunctionLike(n)) return
          ts.forEachChild(n, visitReturns)
        }
        visitReturns(node.body)
      } else {
        scanEgressExpr(node.body)
      }
      return
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          const key = prop.name.text
          if (
            SENSITIVE_EGRESS_KEYS.has(key)
            && !RAW_EGRESS_PROPERTY_ALLOWLIST.has(`${relPath}:${key}`)
          ) {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: key,
              detail: `Raw "${key}" serialized in egress sink outside actor-egress gateway`,
            })
          }
          continue
        }
        if (ts.isPropertyAssignment(prop)) {
          const key = propertyNameText(prop.name)
          if (key === "kind" && stringLiteralValue(prop.initializer) === "bot") {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: 'kind: "bot"',
              detail: 'Raw `kind: "bot"` serialized in egress sink outside actor-egress gateway',
            })
          } else if (
            key
            && SENSITIVE_EGRESS_KEYS.has(key)
            && !RAW_EGRESS_PROPERTY_ALLOWLIST.has(`${relPath}:${key}`)
          ) {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: key,
              detail: `Raw "${key}" serialized in egress sink outside actor-egress gateway`,
            })
          }
          scanEgressExpr(prop.initializer)
          continue
        }
        if (ts.isSpreadAssignment(prop)) {
          scanEgressExpr(prop.expression)
        }
      }
      return
    }
    ts.forEachChild(node, scanEgressExpr)
  }

  const reportedHandleLookups = new Set<string>()
  const recordHandleLookupViolation = (node: ts.Node, symbol: string, detail: string) => {
    const line = lineNumber(sourceFile, node)
    const key = `${line}:${symbol}`
    if (reportedHandleLookups.has(key)) return
    reportedHandleLookups.add(key)
    violations.push({
      kind: "unscoped-handle-lookup",
      file: relPath,
      line,
      symbol,
      detail,
    })
  }

  const visit = (node: ts.Node) => {
    const checkHandleLookup = options.checkLowLevelHelpers && !SCOPED_HANDLE_LOOKUP_ALLOWLIST_FILES.has(relPath)
    const checkLowLevel = options.checkLowLevelHelpers && !GATEWAY_FILES.has(relPath)

    if (
      (checkHandleLookup || checkLowLevel)
      && ts.isImportDeclaration(node)
      && node.importClause?.namedBindings
      && ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        const importedName = element.propertyName?.text ?? element.name.text
        if (checkHandleLookup && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(importedName)) {
          recordHandleLookupViolation(
            element,
            importedName,
            `Global handle lookup "${importedName}" imported outside scoped handle gateways`,
          )
        }
        if (
          checkLowLevel
          && LOW_LEVEL_MASKING_SYMBOLS.has(importedName)
          && !POLICY_ONLY_HELPER_ALLOWLIST.has(`${relPath}:${importedName}`)
        ) {
          violations.push({
            kind: "low-level-masking-helper",
            file: relPath,
            line: lineNumber(sourceFile, element),
            symbol: importedName,
            detail: `Low-level masking helper "${importedName}" imported outside actor-egress gateway`,
          })
        }
      }
    }

    if (checkHandleLookup) {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression)
        if (name && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(name)) {
          recordHandleLookupViolation(
            node,
            name,
            `Global handle lookup "${name}()" called outside scoped handle gateways`,
          )
        }
      } else if (ts.isPropertyAccessExpression(node) && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(node.name.text)) {
        recordHandleLookupViolation(
          node,
          node.name.text,
          `Global handle lookup "${node.name.text}" referenced outside scoped handle gateways`,
        )
      } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
        const key = stringLiteralValue(node.argumentExpression)
        if (key && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(key)) {
          recordHandleLookupViolation(
            node,
            key,
            `Global handle lookup "${key}" referenced outside scoped handle gateways`,
          )
        }
      } else if (ts.isBindingElement(node)) {
        const bound = node.propertyName
          ? propertyNameText(node.propertyName)
          : (ts.isIdentifier(node.name) ? node.name.text : null)
        if (bound && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(bound)) {
          recordHandleLookupViolation(
            node,
            bound,
            `Global handle lookup "${bound}" destructured outside scoped handle gateways`,
          )
        }
      } else if (ts.isExportSpecifier(node)) {
        const exported = (node.propertyName ?? node.name).text
        if (UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(exported)) {
          recordHandleLookupViolation(
            node,
            exported,
            `Global handle lookup "${exported}" re-exported outside scoped handle gateways`,
          )
        }
      }
    }

    if (checkLowLevel && ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      if (
        name
        && LOW_LEVEL_MASKING_SYMBOLS.has(name)
        && !POLICY_ONLY_HELPER_ALLOWLIST.has(`${relPath}:${name}`)
      ) {
        violations.push({
          kind: "low-level-masking-helper",
          file: relPath,
          line: lineNumber(sourceFile, node),
          symbol: name,
          detail: `Low-level masking helper "${name}()" called outside actor-egress gateway`,
        })
      }
    }

    if (
      options.checkOwnerSelf
      && !isOwnerSelfAllowed(relPath)
      && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && node.text === "owner_self"
    ) {
      violations.push({
        kind: "disallowed-owner-self-scope",
        file: relPath,
        line: lineNumber(sourceFile, node),
        symbol: '"owner_self"',
        detail: 'Disallowed "owner_self" scope literal outside exact owner-only allowlist',
      })
    }

    if (
      options.checkDelegatedHumanRoutes
      && ts.isCallExpression(node)
      && calleeName(node.expression) === "requireCommunityActor"
      && node.arguments.length > 0
    ) {
      scanDelegatedHumanCall(relPath, sourceFile, node, violations)
    }

    if (
      options.checkBotErrorOracles
      && !isOwnerOnlySurface(relPath)
      && (ts.isArrowFunction(node)
        || ts.isFunctionExpression(node)
        || ts.isFunctionDeclaration(node)
        || ts.isMethodDeclaration(node))
    ) {
      scanFnBotErrorOracles(relPath, sourceFile, node, violations)
    }

    if (options.checkRawEgress && !isOwnerOnlySurface(relPath)) {
      if (ts.isCallExpression(node) && isEgressSinkCall(node)) {
        for (const arg of node.arguments) {
          scanEgressExpr(arg)
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

export function scanActorEgressContracts(
  root: string,
  sourceOverride?: { file: string; source: string },
): ActorEgressViolation[] {
  const scanFile = (file: string, source: string) => {
    const isApiOrWs = file.startsWith("src/api/src/") || file.startsWith("src/ws-do/src/")
    return scanSourceText(file, source, {
      checkLowLevelHelpers: isApiOrWs,
      checkOwnerSelf: true,
      checkRawEgress:
        file.startsWith("src/api/src/routes/")
        || file.startsWith("src/api/src/services/")
        || file.startsWith("src/ws-do/src/"),
      checkDelegatedHumanRoutes: isApiOrWs,
      checkBotErrorOracles: file.startsWith("src/api/src/routes/"),
    })
  }
  if (sourceOverride) return scanFile(toPosix(sourceOverride.file), sourceOverride.source)

  const files = [
    ...listProductionTsFiles(root, "src/api/src"),
    ...listProductionTsFiles(root, "src/ws-do/src"),
    ...listProductionTsFiles(root, "src/shared/src"),
  ]
  return files.flatMap((file) => scanFile(file, readFileSync(resolve(root, file), "utf8")))
}

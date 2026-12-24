import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"
import {
  CLONE_DENY,
  isBotCapability,
  type BotCapability,
  type ScopeTargetKind,
} from "../../../src/daemon/src/credentials/bot-policy"
import { matchProxyRoute, PROXY_ROUTE_TABLE, type ProxyRouteSpec } from "../../../src/daemon/src/credentials/route-policy"

const API_APP_PATH = "src/api/src/app.ts"
const API_ROUTES_PREFIX = "src/api/src/routes/"
const TEST_OR_DECL_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/
const HONO_HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all"])

// Multi-route alternation specs in `route-policy.ts` that intentionally match >1 API route (all others must be exact 1:1).
const EXPECTED_POLICY_ROUTE_COUNTS: Readonly<Record<string, number>> = {
  "GET friends.list": 2,
}

// High-signal sensitive routes (relative to `src/api/src/routes/`) forbidden from `allowWorkThreadMachine`.
const SENSITIVE_DENYLIST_PATHS = [
  "attachment-preview.ts", "auth.ts", "automation.ts", "automation/", "billing.ts", "bots/avatar.ts", "bots/session.ts",
  "bots/telemetry-and-notifications.ts", "bots/webhooks.ts", "channels/access-and-pins.ts", "channels/create.ts",
  "daemon.ts", "daemon/", "friends/mutations.ts", "internal.ts", "invites.ts", "machines/control.ts",
  "messages/external-send.ts", "messages/forward.ts", "messages/marks-and-reactions.ts", "native-oauth-web.ts",
  "notifications-devices.ts", "servers/invites-and-icon.ts", "stripe-webhook.ts", "users/account-deletion.ts",
  "users/dms.ts", "users/notifications.ts", "webhooks.ts", "work.ts", "work/", "ws-token.ts",
] as const

// Non-GET routes explicitly approved for `work_thread_machine`; every other allowlisted route must be `GET`.
export const APPROVED_WORK_THREAD_POST_ROUTES: Readonly<Record<string, string>> = {
  "DELETE /api/community/messages/:id/properties": "Remove message emoji/tag as owner (marks forbidden 403) with work-thread system event",
  "DELETE /api/community/pages/:id": "Delete owner Page/Doc with work-thread system event",
  "PATCH /api/community/channels/:id": "Rename side thread by ref (same scope as bots) with work-thread system event",
  "POST /api/community/bots/creation-requests": "Owner-approval bot creation card in bound work thread",
  "POST /api/community/channels/:id/attachments": "Attachment upload strictly scoped to actor.workThreadId",
  "POST /api/community/channels/:id/messages": "Send message as owner (self-thread send forbidden 403) with work-thread system event",
  "POST /api/community/machines/:id/discover-models": "Read-only model discovery on owner machine (local_first)",
  "POST /api/community/pages": "Create owner Page/Doc with work-thread system event",
  "POST /api/community/platform/feedback": "Rate-limited platform feedback attributed to owner/work thread",
  "POST /api/community/servers/setup-requests": "Owner-approval server setup card in bound work thread",
  "POST /api/community/users/me/inbox/ack": "Explicit owner read-cursor ack + mention sync with work-thread system event",
  "POST /api/community/users/me/inbox/pull": "Read owner unread (read-only unless explicit --ack cursors supplied)",
  "PUT /api/community/messages/:id/properties": "Set message emoji/tag as owner (marks forbidden 403) with work-thread system event",
  "PUT /api/community/pages/:id": "Update owner static HTML Page archive with work-thread system event",
  "PUT /api/community/pages/:id/cover": "Update owner Page cover with work-thread system event",
  "PUT /api/community/pages/:id/doc": "Update owner Doc markdown with work-thread system event",
  "PUT /api/community/pages/:id/state": "Update owner interactive Page shared JSON state (CAS-locked, 0 bot wakes)",
}

export interface ExtractedWorkThreadApiRoute {
  file: string
  method: string
  localPath: string
  fullPath: string
  kind: "route" | "use"
  detail?: string
}

const parseTs = (repoPath: string, text: string): ts.SourceFile =>
  ts.createSourceFile(repoPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

function unwrap(node: ts.Expression): ts.Expression {
  let cur = node
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression
  return cur
}

function staticStr(node: ts.Node | undefined): string | null {
  if (!node || !ts.isExpression(node)) return null
  const u = unwrap(node)
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : null
}

function walkAst(root: ts.Node, visit: (n: ts.Node) => boolean | void): void {
  const step = (n: ts.Node) => {
    if (visit(n) !== true) ts.forEachChild(n, step)
  }
  step(root)
}

function findAst<T extends ts.Node>(root: ts.Node, pred: (n: ts.Node) => n is T, skip?: (n: ts.Node) => boolean): T | null {
  let hit: T | null = null
  walkAst(root, (n) => {
    if (hit || skip?.(n)) return true
    if (pred(n)) { hit = n; return true }
  })
  return hit
}

const hasAst = (root: ts.Node, pred: (n: ts.Node) => boolean, skip?: (n: ts.Node) => boolean): boolean =>
  findAst(root, (n): n is ts.Node => pred(n), skip) !== null

const containsCall = (root: ts.Node, name: string): boolean =>
  hasAst(root, (n) => ts.isCallExpression(n) && ((ts.isIdentifier(n.expression) && n.expression.text === name)
    || (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === name)))

const isBranchingStatement = (s: ts.Statement): boolean =>
  ts.isIfStatement(s) || ts.isSwitchStatement(s) || ts.isTryStatement(s) || ts.isIterationStatement(s, false)
  || ts.isWithStatement(s) || ts.isLabeledStatement(s)

const hasReturnStatusExpr = (expr: ts.Expression, status: number): boolean => {
  const u = unwrap(expr)
  return !ts.isConditionalExpression(u) && hasAst(u, (i) => ts.isNumericLiteral(i) && Number(i.text) === status)
}

function isUnconditionalReturnStatus(stmt: ts.Statement, status: number): boolean {
  if (ts.isReturnStatement(stmt)) return Boolean(stmt.expression && hasReturnStatusExpr(stmt.expression, status))
  if (!ts.isBlock(stmt) || stmt.statements.length === 0) return false
  for (let i = 0; i < stmt.statements.length - 1; i++) {
    const cur = stmt.statements[i]!
    if (isBranchingStatement(cur) || ts.isReturnStatement(cur)) return false
  }
  const last = stmt.statements[stmt.statements.length - 1]!
  return ts.isReturnStatement(last) && Boolean(last.expression && hasReturnStatusExpr(last.expression, status))
}

function matchesUnweakenedGuard(expr: ts.Expression, leafPred: (e: ts.Expression) => boolean): boolean {
  const u = unwrap(expr)
  if (leafPred(u)) return true
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return matchesUnweakenedGuard(u.left, leafPred) || matchesUnweakenedGuard(u.right, leafPred)
  }
  return false
}

function joinPaths(base: string, child: string): string {
  const b = base.replace(/\/+$/, "")
  const c = child === "/" ? "" : child.replace(/^\/+/, "").replace(/\/+$/, "")
  return !b && !c ? "/" : c ? `${b}/${c}` : b || "/"
}

function rootReceiverId(call: ts.CallExpression): string | null {
  let expr: ts.Expression = call.expression
  while (ts.isPropertyAccessExpression(expr) || ts.isCallExpression(expr)) expr = unwrap(expr.expression)
  return ts.isIdentifier(expr) ? expr.text : null
}

function resolveRelativeTs(importer: string, spec: string, rootDir: string, virtualFiles?: Readonly<Record<string, string>>): string | null {
  if (!spec.startsWith(".")) return null
  const base = relative(rootDir, resolve(dirname(resolve(rootDir, importer)), spec)).split(sep).join("/")
  for (const cand of [`${base}.ts`, base, `${base}/index.ts`]) {
    if ((virtualFiles && Object.hasOwn(virtualFiles, cand)) || statSync(resolve(rootDir, cand), { throwIfNoEntry: false })?.isFile()) return cand
  }
  return null
}

function readSource(repoPath: string, rootDir: string, virtualFiles?: Readonly<Record<string, string>>): string | null {
  if (virtualFiles && Object.hasOwn(virtualFiles, repoPath)) return virtualFiles[repoPath]!
  const full = resolve(rootDir, repoPath)
  return statSync(full, { throwIfNoEntry: false })?.isFile() ? readFileSync(full, "utf8") : null
}

function collectModuleDecls(sf: ts.SourceFile) {
  const localConsts = new Map<string, ts.Expression>()
  const localFns = new Map<string, { params: ts.NodeArray<ts.ParameterDeclaration>; body: ts.ConciseBody }>()
  const exportedNames = new Set<string>()
  const namedImports = new Map<string, { specifier: string; imported: string }>()
  const namespaceImports = new Map<string, string>()

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause?.namedBindings) {
      const b = stmt.importClause.namedBindings
      if (ts.isNamedImports(b)) {
        for (const el of b.elements) if (!el.isTypeOnly) namedImports.set(el.name.text, { specifier: stmt.moduleSpecifier.text, imported: (el.propertyName ?? el.name).text })
      } else if (ts.isNamespaceImport(b)) namespaceImports.set(b.name.text, stmt.moduleSpecifier.text)
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      localFns.set(stmt.name.text, { params: stmt.parameters, body: stmt.body })
    } else if (ts.isVariableStatement(stmt)) {
      const isExp = ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue
        if (d.initializer) {
          if (isConst) localConsts.set(d.name.text, d.initializer)
          if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) localFns.set(d.name.text, { params: d.initializer.parameters, body: d.initializer.body })
        }
        if (isExp) exportedNames.add(d.name.text)
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) if (!el.isTypeOnly) exportedNames.add(el.name.text)
    }
  }
  return { localConsts, localFns, exportedNames, namedImports, namespaceImports }
}

function isStrictAllowWorkThreadGuard(cond: ts.Expression, optsName: string): boolean {
  const isOptProp = (n: ts.Expression) => {
    const x = unwrap(n)
    return ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === optsName && x.name.text === "allowWorkThreadMachine"
  }
  const e = unwrap(cond)
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return isOptProp(e.operand)
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
    const [l, r] = [unwrap(e.left), unwrap(e.right)]
    return (isOptProp(l) && r.kind === ts.SyntaxKind.TrueKeyword) || (l.kind === ts.SyntaxKind.TrueKeyword && isOptProp(r))
  }
  return false
}

export function validateAuthMiddlewareAst(sourceText: string, repoPath = "src/api/src/middleware/auth.ts"): string[] {
  const violations: string[] = []
  const sf = parseTs(repoPath, sourceText)
  const { localConsts, localFns } = collectModuleDecls(sf)
  const reqActor = localFns.get("requireCommunityActor")
  if (!reqActor) return [`${repoPath}: missing requireCommunityActor function`]

  const optsParam = reqActor.params[0]
  const optsName = optsParam && ts.isIdentifier(optsParam.name) ? optsParam.name.text : "options"
  if (optsParam?.initializer) {
    const defaultOpt = inspectActorOptions(optsParam.initializer, localConsts)
    if (defaultOpt.enabled) violations.push(`${repoPath}: requireCommunityActor default options must not enable allowWorkThreadMachine (${defaultOpt.reason ?? "allowWorkThreadMachine: true"})`)
  }

  let branch: ts.IfStatement | null = null
  walkAst(reqActor.body, (n) => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "method") violations.push(`${repoPath}: requireCommunityActor must not inspect HTTP .method (found "${n.getText(sf)}")`)
    else if (ts.isElementAccessExpression(n) && staticStr(n.argumentExpression) === "method") violations.push(`${repoPath}: requireCommunityActor must not inspect HTTP ["method"] (found "${n.getText(sf)}")`)
    else if (ts.isBindingElement(n)) {
      const bound = n.propertyName ?? n.name
      const prop = ts.isIdentifier(bound) || ts.isStringLiteral(bound) ? bound.text : ts.isComputedPropertyName(bound) ? staticStr(bound.expression) : null
      if (prop === "method") violations.push(`${repoPath}: requireCommunityActor must not destructure HTTP "method" (found "${n.getText(sf)}")`)
    }
    if (ts.isIfStatement(n) && containsCall(n.expression, "isMachineKeyBearer")) branch = n
  })

  if (!branch) {
    violations.push(`${repoPath}: requireCommunityActor is missing the isMachineKeyBearer guard branch`)
  } else {
    const guarded: ts.IfStatement = branch
    const first = ts.isBlock(guarded.thenStatement) ? guarded.thenStatement.statements[0] : guarded.thenStatement
    if (!first || !ts.isIfStatement(first)) {
      violations.push(`${repoPath}: isMachineKeyBearer branch must start with an explicit fail-closed if (!${optsName}.allowWorkThreadMachine) guard`)
    } else {
      if (!isStrictAllowWorkThreadGuard(first.expression, optsName)) violations.push(`${repoPath}: fail-closed guard condition must be strictly !${optsName}.allowWorkThreadMachine or ${optsName}.allowWorkThreadMachine !== true (found "${first.expression.getText(sf)}")`)
      if (first.elseStatement) violations.push(`${repoPath}: !${optsName}.allowWorkThreadMachine guard must not have an else bypass`)
      if (!isUnconditionalReturnStatus(first.thenStatement, 403)) violations.push(`${repoPath}: !${optsName}.allowWorkThreadMachine guard must unconditionally return HTTP 403`)
      if (containsCall(first.thenStatement, "next") || containsCall(first.thenStatement, "resolveWorkThreadMachineActor")) violations.push(`${repoPath}: !${optsName}.allowWorkThreadMachine guard must not invoke next() or resolveWorkThreadMachineActor()`)
    }
    if (hasAst(guarded, (n) => staticStr(n) === "GET" || staticStr(n) === "HEAD")) violations.push(`${repoPath}: isMachineKeyBearer branch must not reference HTTP method literal "GET" or "HEAD"`)
    if (hasAst(reqActor.body, (n) => staticStr(n) === "work_thread_machine", (n) => n === guarded.thenStatement)) violations.push(`${repoPath}: "work_thread_machine" must only be constructed inside the guarded isMachineKeyBearer branch`)
  }

  const isAgentFn = localFns.get("isAgentActor")
  if (!isAgentFn) violations.push(`${repoPath}: missing isAgentActor helper`)
  else if (!hasAst(isAgentFn.body, (n) => staticStr(n) === "bot") || !hasAst(isAgentFn.body, (n) => staticStr(n) === "work_thread_machine")) violations.push(`${repoPath}: isAgentActor must classify both "bot" and "work_thread_machine" as agent actors`)
  return violations
}

export function validateBotWebhookMutationsAst(sourceText: string, repoPath = "src/api/src/services/bot-webhook-mutations.ts"): string[] {
  const fn = collectModuleDecls(parseTs(repoPath, sourceText)).localFns.get("resolveBotTriggerTarget")
  if (!fn || !ts.isBlock(fn.body)) return [`${repoPath}: missing resolveBotTriggerTarget function`]

  let sawReject = false
  let sawQueryBefore = false
  for (const stmt of fn.body.statements) {
    if (!sawReject && hasAst(stmt, (n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "queries")) sawQueryBefore = true
    if (!ts.isIfStatement(stmt)) continue
    const checksWt = matchesUnweakenedGuard(stmt.expression, (e) => {
      if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false
      const [l, r] = [unwrap(e.left), unwrap(e.right)]
      return (staticStr(r) === "work_thread_machine" && ts.isPropertyAccessExpression(l) && l.name.text === "kind")
        || (staticStr(l) === "work_thread_machine" && ts.isPropertyAccessExpression(r) && r.name.text === "kind")
    })
    if (checksWt && isUnconditionalReturnStatus(stmt.thenStatement, 403)) { sawReject = true; break }
  }
  if (!sawReject) return [`${repoPath}: resolveBotTriggerTarget must explicitly reject actor.kind === "work_thread_machine" with status 403`]
  return sawQueryBefore ? [`${repoPath}: resolveBotTriggerTarget must reject work_thread_machine before running any DB queries`] : []
}

export function validateUsersNotificationsAst(sourceText: string, repoPath = "src/api/src/routes/users/notifications.ts"): string[] {
  const sf = parseTs(repoPath, sourceText)
  const getCall = findAst(sf, (n): n is ts.CallExpression =>
    ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "get" && staticStr(n.arguments[0]) === "/me/notifications")
  const handler = getCall?.arguments[getCall.arguments.length - 1]
  const body = handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) ? handler.body : null
  if (!body || !ts.isBlock(body)) return [`${repoPath}: missing GET /me/notifications handler`]

  let hasGuard = false
  let sawSettingsBefore = false
  for (const stmt of body.statements) {
    if (containsCall(stmt, "getSettings") && !hasGuard) sawSettingsBefore = true
    if (!ts.isIfStatement(stmt)) continue
    const checksAgent = matchesUnweakenedGuard(
      stmt.expression,
      (e) => ts.isCallExpression(e) && ((ts.isIdentifier(e.expression) && e.expression.text === "isAgentActor")
        || (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "isAgentActor")),
    )
    if (checksAgent && isUnconditionalReturnStatus(stmt.thenStatement, 403)) hasGuard = true
  }
  if (!hasGuard) return [`${repoPath}: GET /me/notifications must gate unscoped settings listing with isAgentActor(...) returning 403`]
  return sawSettingsBefore ? [`${repoPath}: GET /me/notifications must check isAgentActor(...) before calling getSettings()`] : []
}

function resolveApiMountPrefixes(rootDir: string, virtualFiles?: Readonly<Record<string, string>>): Map<string, Set<string>> {
  const prefixes = new Map<string, Set<string>>([[`${API_APP_PATH}#app`, new Set([""])]])
  const visited = new Set<string>()
  const walkRouter = (repoPath: string, symbol: string, currentPrefix: string) => {
    const visitKey = `${repoPath}#${symbol}@${currentPrefix}`
    if (visited.has(visitKey)) return
    visited.add(visitKey)
    const text = readSource(repoPath, rootDir, virtualFiles)
    if (!text) return
    const sf = parseTs(repoPath, text)
    const { localConsts, namedImports } = collectModuleDecls(sf)
    const inspectRoutes = (root: ts.Node) =>
      walkAst(root, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "route" || node.arguments.length < 2) return
        const sub = staticStr(node.arguments[0])
        const arg = unwrap(node.arguments[1]!)
        if (sub === null || !ts.isIdentifier(arg)) return
        const next = joinPaths(currentPrefix, sub)
        if (localConsts.has(arg.text)) {
          prefixes.set(`${repoPath}#${arg.text}`, (prefixes.get(`${repoPath}#${arg.text}`) ?? new Set()).add(next))
          return void walkRouter(repoPath, arg.text, next)
        }
        const imp = namedImports.get(arg.text)
        const target = imp ? resolveRelativeTs(repoPath, imp.specifier, rootDir, virtualFiles) : null
        if (!imp || !target) return
        prefixes.set(`${target}#${imp.imported}`, (prefixes.get(`${target}#${imp.imported}`) ?? new Set()).add(next))
        walkRouter(target, imp.imported, next)
      })
    const init = localConsts.get(symbol)
    if (init) inspectRoutes(init)
    for (const stmt of sf.statements) if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && rootReceiverId(stmt.expression) === symbol) inspectRoutes(stmt.expression)
  }
  walkRouter(API_APP_PATH, "app", "")
  return prefixes
}

function inspectActorOptions(expr: ts.Expression, localConsts: ReadonlyMap<string, ts.Expression>, seen = new Set<string>()): { enabled: boolean; reason?: string } {
  const u = unwrap(expr)
  if (ts.isIdentifier(u)) {
    if (seen.has(u.text)) return { enabled: true, reason: `cyclic options identifier ${u.text}` }
    const resolved = localConsts.get(u.text)
    if (!resolved) return { enabled: true, reason: `opaque options identifier ${u.text}` }
    seen.add(u.text)
    return inspectActorOptions(resolved, localConsts, seen)
  }
  if (!ts.isObjectLiteralExpression(u)) return { enabled: true, reason: "non-object options passed to requireCommunityActor" }
  let enabled = false
  let reason: string | undefined
  for (const prop of u.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const sp = inspectActorOptions(prop.expression, localConsts, new Set(seen))
      if (sp.enabled) { enabled = true; reason = sp.reason ?? "spread options enabling allowWorkThreadMachine" }
    } else if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop) || ts.isMethodDeclaration(prop)) {
      return { enabled: true, reason: "accessor/method property in requireCommunityActor options" }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "allowWorkThreadMachine") {
      return { enabled: true, reason: "shorthand allowWorkThreadMachine option" }
    } else if (ts.isPropertyAssignment(prop)) {
      if (ts.isComputedPropertyName(prop.name)) return { enabled: true, reason: "computed property name in requireCommunityActor options" }
      if ((ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "allowWorkThreadMachine") {
        const val = unwrap(prop.initializer)
        enabled = val.kind !== ts.SyntaxKind.FalseKeyword
        reason = enabled && val.kind !== ts.SyntaxKind.TrueKeyword ? "dynamic allowWorkThreadMachine option" : undefined
      }
    }
  }
  return { enabled, reason }
}

function parseHonoRegistration(node: ts.CallExpression): { methods: string[]; localPath: string; kind: "route" | "use"; handlerArgs: ts.Expression[] } | null {
  if (!ts.isPropertyAccessExpression(node.expression)) return null
  const callee = node.expression.name.text
  if (HONO_HTTP_METHODS.has(callee) && node.arguments.length >= 2) {
    const p = staticStr(node.arguments[0])
    return p?.startsWith("/") ? { methods: [callee.toUpperCase()], localPath: p, kind: "route", handlerArgs: node.arguments.slice(1) } : null
  }
  if (callee === "on" && node.arguments.length >= 3) {
    const [mArg, p] = [unwrap(node.arguments[0]!), staticStr(node.arguments[1])]
    if (!p?.startsWith("/")) return null
    const single = staticStr(mArg)
    let methods: string[] = []
    if (single) methods = [single.toUpperCase()]
    else if (ts.isArrayLiteralExpression(mArg)) {
      for (const el of mArg.elements) {
        if (ts.isSpreadElement(el)) return null
        const m = staticStr(el)
        if (!m) return null
        methods.push(m.toUpperCase())
      }
    }
    return methods.length > 0 ? { methods, localPath: p, kind: "route", handlerArgs: node.arguments.slice(2) } : null
  }
  if (callee === "use" && node.arguments.length >= 1) {
    const firstStr = staticStr(node.arguments[0])
    return { methods: ["USE"], localPath: firstStr ?? "*", kind: "use", handlerArgs: firstStr !== null ? node.arguments.slice(1) : [...node.arguments] }
  }
  return null
}

function extractWorkThreadRoutesFromFile(repoPath: string, sourceText: string, mountPrefixes: ReadonlyMap<string, Set<string>>): ExtractedWorkThreadApiRoute[] {
  const sf = parseTs(repoPath, sourceText)
  const { localConsts, exportedNames, namedImports, namespaceImports } = collectModuleDecls(sf)
  const isAuth = (s: string) => { const n = s.replace(/\.[cm]?[jt]s$/, ""); return n.endsWith("/middleware/auth") || n === "./auth" || n === "../auth" }
  const actorAliases = new Set([...namedImports].filter(([, v]) => isAuth(v.specifier) && v.imported === "requireCommunityActor").map(([k]) => k))
  const authNamespaces = new Set([...namespaceImports].filter(([, v]) => isAuth(v)).map(([k]) => k))
  if (actorAliases.size === 0 && authNamespaces.size === 0) return []

  const enablingCalls = new Map<ts.CallExpression, string | undefined>()
  walkAst(sf, (n) => {
    if (!ts.isCallExpression(n) || n.arguments.length === 0) return
    const isActor = (ts.isIdentifier(n.expression) && actorAliases.has(n.expression.text))
      || (ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)
        && authNamespaces.has(n.expression.expression.text) && n.expression.name.text === "requireCommunityActor")
    if (!isActor) return
    const res = inspectActorOptions(n.arguments[0]!, localConsts)
    if (res.enabled) enablingCalls.set(n, res.reason)
  })
  if (enablingCalls.size === 0) return []

  const enablingConsts = new Map<string, ts.CallExpression>()
  for (const [name, init] of localConsts) {
    const nested = findAst(init, (n): n is ts.CallExpression => ts.isCallExpression(n) && enablingCalls.has(n))
    if (nested) enablingConsts.set(name, nested)
  }

  const attached = new Set<ts.CallExpression>()
  const routes: ExtractedWorkThreadApiRoute[] = []
  walkAst(sf, (n) => {
    if (!ts.isCallExpression(n)) return
    const reg = parseHonoRegistration(n)
    if (!reg) return
    const matched = reg.handlerArgs
      .map((arg) =>
        findAst(arg, (c): c is ts.CallExpression => ts.isCallExpression(c) && enablingCalls.has(c))
        ?? enablingConsts.get(findAst(arg, (c): c is ts.Identifier => ts.isIdentifier(c) && enablingConsts.has(c.text))?.text ?? "")
        ?? null,
      )
      .find((c): c is ts.CallExpression => c !== null)
    if (!matched) return
    attached.add(matched)
    const isKnownRouter = (name: string) => exportedNames.has(name) || mountPrefixes.has(`${repoPath}#${name}`)
    let routerName: string | null = null
    for (let cur: ts.Node | undefined = n.parent; cur; cur = cur.parent) {
      if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && isKnownRouter(cur.name.text)) { routerName = cur.name.text; break }
    }
    const receiver = routerName ? null : rootReceiverId(n)
    if (!routerName && receiver && isKnownRouter(receiver)) routerName = receiver
    const prefixes = routerName ? mountPrefixes.get(`${repoPath}#${routerName}`) : undefined
    for (const prefix of prefixes?.size ? prefixes : ["<UNMOUNTED>"]) {
      const fullPath = prefix === "<UNMOUNTED>" ? `<UNMOUNTED>${reg.localPath}` : joinPaths(prefix, reg.localPath)
      for (const method of reg.methods) routes.push({ file: repoPath, method, localPath: reg.localPath, fullPath, kind: reg.kind, detail: enablingCalls.get(matched) })
    }
  })

  for (const [call, reason] of enablingCalls) {
    if (!attached.has(call)) routes.push({ file: repoPath, method: "STRAY", localPath: "<UNATTACHED>", fullPath: "<UNMOUNTED><UNATTACHED>", kind: "route", detail: reason ?? "requireCommunityActor({ allowWorkThreadMachine }) outside a mounted route registration" })
  }
  return routes
}

export function scanAllWorkThreadApiRoutes(rootDir: string, virtualFiles?: Readonly<Record<string, string>>): ExtractedWorkThreadApiRoute[] {
  const mountPrefixes = resolveApiMountPrefixes(rootDir, virtualFiles)
  const dir = resolve(rootDir, API_ROUTES_PREFIX)
  const files = new Set<string>([
    API_APP_PATH,
    ...(existsSync(dir)
      ? readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith(".ts") && !TEST_OR_DECL_RE.test(e.name))
          .map((e) => relative(rootDir, resolve(e.parentPath, e.name)).split(sep).join("/"))
      : []),
  ])
  for (const f of Object.keys(virtualFiles ?? {})) if ((f === API_APP_PATH || f.startsWith(API_ROUTES_PREFIX)) && f.endsWith(".ts") && !TEST_OR_DECL_RE.test(f)) files.add(f)
  return [...files].sort()
    .flatMap((file) => { const text = readSource(file, rootDir, virtualFiles); return text ? extractWorkThreadRoutesFromFile(file, text, mountPrefixes) : [] })
    .sort((a, b) => `${a.method} ${a.fullPath}`.localeCompare(`${b.method} ${b.fullPath}`))
}

const isSensitiveDenylisted = (repoPath: string): boolean =>
  repoPath.startsWith(API_ROUTES_PREFIX)
  && SENSITIVE_DENYLIST_PATHS.some((p) => { const rel = repoPath.slice(API_ROUTES_PREFIX.length); return p.endsWith("/") ? rel.startsWith(p) : rel === p })

const VALID_SCOPE_TARGET_KINDS: ReadonlySet<ScopeTargetKind> = new Set([
  "none",
  "local_clones_body",
  "send_body_and_path",
  "upload_target_or_unscoped",
  "body_channel_ref",
  "query_ref",
  "body_source_msg_ref",
  "schedule_item_guard",
  "ack_cursors_body",
])
const CLONE_DENY_SET: ReadonlySet<BotCapability> = new Set(CLONE_DENY)

const resolveSpecCapability = (spec: ProxyRouteSpec, method: string): BotCapability | undefined =>
  typeof spec.requiredCapability === "function"
    ? spec.requiredCapability(method)
    : spec.requiredCapability

const resolveSpecScopeTargetKind = (spec: ProxyRouteSpec, method: string): ScopeTargetKind =>
  typeof spec.scopeTargetKind === "function"
    ? spec.scopeTargetKind(method)
    : (spec.scopeTargetKind ?? "none")

const isScopedRouteAllowedByPolicy = (spec: ProxyRouteSpec, method: string): boolean => {
  if (spec.locality.kind === "denied" || spec.locality.kind === "local_only") return false
  const cap = resolveSpecCapability(spec, method)
  return Boolean(cap && isBotCapability(cap) && !CLONE_DENY_SET.has(cap))
}

export function crossCheckApiAndRoutePolicy(
  apiRoutes: readonly ExtractedWorkThreadApiRoute[],
  policyTable: readonly ProxyRouteSpec[],
): { violations: string[]; pairs: Array<{ apiKey: string; proxySpecId: string; file: string }> } {
  const violations: string[] = []
  const pairs: Array<{ apiKey: string; proxySpecId: string; file: string }> = []

  for (const spec of policyTable) {
    const raw = spec as unknown as Record<string, unknown>
    if ("cloneReadAllowed" in raw) {
      violations.push(`route-policy "${spec.id}": legacy cloneReadAllowed must not be declared`)
    }
    if ("workThreadAllowed" in raw) {
      violations.push(`route-policy "${spec.id}": legacy workThreadAllowed must not be declared`)
    }
    if (spec.locality.kind === "denied") {
      if (spec.requiredCapability !== undefined) {
        violations.push(`route-policy "${spec.id}": denied spec must not declare requiredCapability`)
      }
      continue
    }
    if (spec.methods === "*") {
      violations.push(`route-policy "${spec.id}": non-denied spec must not use wildcard methods "*"`)
      continue
    }
    for (const method of spec.methods) {
      const cap = resolveSpecCapability(spec, method)
      if (!cap || !isBotCapability(cap)) {
        violations.push(`route-policy "${spec.id}": ${method} must declare a valid BotCapability`)
      }
      const scopeKind = resolveSpecScopeTargetKind(spec, method)
      if (!VALID_SCOPE_TARGET_KINDS.has(scopeKind)) {
        violations.push(`route-policy "${spec.id}": ${method} has invalid scopeTargetKind "${String(scopeKind)}"`)
      }
    }
  }

  const seenApiKeys = new Set<string>()
  const matchedRoutesByPolicy = new Map<string, string[]>()
  for (const route of apiRoutes) {
    const apiKey = `${route.method} ${route.fullPath}`
    if (route.kind === "use") { violations.push(`${route.file}: router-level .use("${route.localPath}", ...) must never enable allowWorkThreadMachine`); continue }
    if (route.detail) violations.push(`${route.file}: ${apiKey} has unsafe allowWorkThreadMachine option (${route.detail})`)
    if (isSensitiveDenylisted(route.file)) violations.push(`${route.file}: sensitive denylisted route file must never enable allowWorkThreadMachine (${apiKey})`)
    if (route.fullPath.startsWith("<UNMOUNTED>")) { violations.push(`${route.file}: ${apiKey} is not mounted from src/api/src/app.ts`); continue }
    if (seenApiKeys.has(apiKey)) violations.push(`${route.file}: duplicate allowWorkThreadMachine route registration "${apiKey}"`)
    seenApiKeys.add(apiKey)
    if (route.method !== "GET" && !Object.hasOwn(APPROVED_WORK_THREAD_POST_ROUTES, apiKey)) violations.push(`${route.file}: non-GET route "${apiKey}" is not in APPROVED_WORK_THREAD_POST_ROUTES`)
    const samplePaths = [
      route.fullPath.replace(/:[^/]+/g, "sample-id"),
      ...(route.fullPath.includes("/:") ? [route.fullPath.replace(/:[^/]+/g, "resolve")] : []),
    ]
    const findPolicyMatch = (candidate: string) =>
      policyTable === PROXY_ROUTE_TABLE
        ? (() => { const m = matchProxyRoute(route.method, candidate, candidate); return m && !m.methodMismatchStatus && !m.queryMismatchStatus ? m.spec : null })()
        : (policyTable.find((s) => s.pattern.test(candidate) && (s.methods === "*" || s.methods.includes(route.method))) ?? null)
    const matched = samplePaths.map(findPolicyMatch).find((s) => s !== null && isScopedRouteAllowedByPolicy(s, route.method))
      ?? findPolicyMatch(samplePaths[0]!)
    if (!matched || !isScopedRouteAllowedByPolicy(matched, route.method)) {
      violations.push(`API allowlist -> route-policy mismatch: "${apiKey}" (${route.file}) is not permitted for scoped actors in src/daemon/src/credentials/route-policy.ts`)
      continue
    }
    const policyKey = `${route.method} ${matched.id}`
    const list = matchedRoutesByPolicy.get(policyKey) ?? []
    list.push(`${apiKey} (${route.file})`)
    matchedRoutesByPolicy.set(policyKey, list)
    pairs.push({ apiKey, proxySpecId: matched.id, file: route.file })
  }

  for (const [key, matchedList] of matchedRoutesByPolicy) {
    const [method, specId] = key.split(" ")
    const expected = EXPECTED_POLICY_ROUTE_COUNTS[key] ?? 1
    if (matchedList.length !== expected) {
      violations.push(`route-policy cardinality mismatch for ${method} "${specId}": expected ${expected} API route(s), found ${matchedList.length} (${matchedList.join(", ")})`)
    }
  }
  return { violations, pairs }
}

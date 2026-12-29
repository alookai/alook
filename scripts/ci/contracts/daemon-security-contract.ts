import ts from "typescript"
import {
  assignTargetHasMemberWrite, bindingNameMentions, canonicalCallee, climbAwaitOrParen,
  collectAssignedExprs, collectImportAliases, collectModuleBindings, containerStmts,
  declScopeOf, enclosingFunctionOrFile, findCallNodes, findFunctionByName,
  findLexicalFunction, hasObjectMutationInScope, isAssignmentOp, isIdent, isMemberExpr,
  isModuleLoad, isObjectMutatorCall, isReassignedInScope, isReassignExpr,
  isShadowedBetween, isShadowedByEnclosingHeader, lineOf, memberAccess,
  type ModuleBindings, objectExprWiresProperty, propName, scriptKindFor,
  stmtAlwaysExits, unwrap, varDeclScope, walkAst, walkWithLoop,
} from "./ast-scan-helpers"

export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647

export type DaemonSecurityRule =
  | "tunnel-req-fail-closed-auth"
  | "daemon-bot-sync-no-literal-true-fallback"
  | "email-header-no-naive-semicolon-split"
  | "remote-transfer-bounded-nofollow-read"
  | "triggers-nofollow-regular-file-io"
  | "user-runner-strict-env-scrub"
  | "settimeout-32bit-overflow-guard"

export interface DaemonSecurityViolation {
  file: string
  line: number
  rule: DaemonSecurityRule
  detail: string
}

const pushV = (
  out: DaemonSecurityViolation[], file: string, sf: ts.SourceFile,
  node: ts.Node | null, rule: DaemonSecurityRule, detail: string,
) => out.push({ file, line: node ? lineOf(sf, node) : 1, rule, detail })

const EMPTY_ALIASES: ReadonlyMap<string, string> = new Map()
const calleeName = (expr: ts.Expression): string | null => canonicalCallee(expr, EMPTY_ALIASES)
const parseSource = (relPath: string, source: string) =>
  ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))

interface BindingLookupOpts {
  specs?: ReadonlySet<string>
  bindings?: ModuleBindings
  allowPromises?: boolean
  requireImmutable?: boolean
}
interface LocalBindingResult {
  expr?: ts.Expression
  imported?: string
  prop?: { key: string; from: ts.Expression }
  atNode?: ts.Node
  scope?: ts.Node
}

function isModuleNamespaceExpr(
  expr: ts.Expression,
  fromNode: ts.Node,
  bindings: ModuleBindings,
  specs: ReadonlySet<string>,
  allowPromises: boolean,
  depth = 0,
): boolean {
  if (depth > 3) return false
  const u = unwrap(expr)
  if (isModuleLoad(u, specs)) return true
  if (ts.isIdentifier(u)) {
    const local = findLocalBinding(fromNode, u.text, { specs, bindings, allowPromises, requireImmutable: false })
    if (allowPromises && local?.imported === "promises") return true
    if (
      local?.expr
      && isModuleNamespaceExpr(local.expr, local.atNode ?? fromNode, bindings, specs, allowPromises, depth + 1)
    ) return true
    if (
      collectAssignedExprs(fromNode, u.text)
        .some((a) => isModuleNamespaceExpr(a.expr, a.atNode, bindings, specs, allowPromises, depth + 1))
    ) return true
    return local === undefined && bindings.namespaces.has(u.text)
  }
  const m = allowPromises ? memberAccess(u) : null
  if (m && m.prop === "promises") return isModuleNamespaceExpr(m.obj, fromNode, bindings, specs, false, depth + 1)
  return false
}

function findLocalBinding(
  fromNode: ts.Node,
  name: string,
  opts: BindingLookupOpts = {},
): LocalBindingResult | undefined {
  const { specs, bindings, allowPromises = false, requireImmutable = true } = opts
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (isShadowedByEnclosingHeader(cur, name)) return {}
    const stmts = containerStmts(cur)
    if (!stmts) continue
    for (let i = stmts.length - 1; i >= 0; i -= 1) {
      const stmt = stmts[i]!
      if (stmt.pos > fromNode.pos) continue
      if (stmt.pos < fromNode.pos && ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return {}
      if (!ts.isVariableStatement(stmt)) continue
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      const scope = declScopeOf(cur, stmt.declarationList.flags)
      const isMut = () => requireImmutable && !isConst && isReassignedInScope(scope, name)
      const decls = stmt.declarationList.declarations
      for (let j = decls.length - 1; j >= 0; j -= 1) {
        const decl = decls[j]!
        if (decl.pos >= fromNode.pos) continue
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return isMut() || !decl.initializer ? {} : { expr: unwrap(decl.initializer), atNode: decl, scope }
        }
        if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
          const el = decl.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === name)
          if (el && ts.isIdentifier(el.name)) {
            const orig = el.propertyName ? (propName(el.propertyName) ?? el.name.text) : el.name.text
            const isNs = specs && (bindings
              ? isModuleNamespaceExpr(decl.initializer, decl, bindings, specs, allowPromises)
              : isModuleLoad(decl.initializer, specs))
            if (isNs) return isMut() ? {} : { imported: orig, atNode: decl, scope }
            return isMut() ? {} : { prop: { key: orig, from: unwrap(decl.initializer) }, atNode: decl, scope }
          }
        }
        if (bindingNameMentions(decl.name, name)) return {}
      }
    }
  }
  return undefined
}

function resolveBoundMember(
  expr: ts.Expression,
  fromNode: ts.Node,
  bindings: ModuleBindings,
  specs: ReadonlySet<string>,
  allowed?: ReadonlySet<string>,
  allowPromisesSubprop = false,
  depth = 0,
): string | null {
  if (depth > 3) return null
  const u = unwrap(expr)
  const allow = (n: string) => (!allowed || allowed.has(n) ? n : null)
  if (ts.isIdentifier(u)) {
    const local = findLocalBinding(fromNode, u.text, {
      specs, bindings, allowPromises: allowPromisesSubprop, requireImmutable: false,
    })
    if (local?.imported) return allow(local.imported)
    if (local?.expr) {
      const hit = resolveBoundMember(
        local.expr, local.atNode ?? fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1,
      )
      if (hit) return hit
    }
    for (const a of collectAssignedExprs(fromNode, u.text)) {
      const hit = resolveBoundMember(a.expr, a.atNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
      if (hit) return hit
    }
    return local === undefined ? (bindings.direct.get(u.text) ?? null) : null
  }
  const m = memberAccess(u)
  if (m) {
    const isNs = isModuleNamespaceExpr(m.obj, fromNode, bindings, specs, allowPromisesSubprop)
    return isNs ? allow(m.prop) : null
  }
  if (
    ts.isBinaryExpression(u)
    && (
      u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || u.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )
  ) {
    return resolveBoundMember(u.right, fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
      ?? resolveBoundMember(u.left, fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
  }
  if (ts.isCallExpression(u) && u.arguments[0] && calleeName(u.expression) === "promisify") {
    return resolveBoundMember(u.arguments[0], fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
  }
  return null
}

// ---------------------------------------------------------------------------
// Existing 4 daemon security rules
// ---------------------------------------------------------------------------

export function inspectTunnelReqAuth(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const aliases = collectImportAliases(sf)
  const violations: DaemonSecurityViolation[] = []
  const decryptCallsSet = new Set(["openTunnelReq", "openAndSealTunnel", "executeComputerPayload"])
  const rule: DaemonSecurityRule = "tunnel-req-fail-closed-auth"

  const handlerFn = findFunctionByName(sf, "handleRemoteComputerTunnelReq")
  if (handlerFn) {
    const earliest = findCallNodes(handlerFn, decryptCallsSet, aliases)[0]?.getStart()
    for (const guard of ["isAllowedRemoteBot", "isAllowedPeerMachine"] as const) {
      const call = findCallNodes(handlerFn, new Set([guard]), aliases)[0]
      if (!call) pushV(violations, relPath, sf, handlerFn, rule, `Missing ${guard} guard.`)
      else if (earliest !== undefined && call.getStart() > earliest) {
        pushV(violations, relPath, sf, handlerFn, rule, `${guard} must run BEFORE tunnel decryption.`)
      }
    }
    const mentions = (t: string) => t.includes("isAllowedRemoteBot") || t.includes("isAllowedPeerMachine")
    walkAst(handlerFn, (node) => {
      if (ts.isConditionalExpression(node) && mentions(node.condition.getText(sf))
        && unwrap(node.whenFalse).kind === ts.SyntaxKind.TrueKeyword) {
        pushV(violations, relPath, sf, node, rule, "Tunnel auth guard must fail closed (never fall back to true).")
      }
      if (
        ts.isBinaryExpression(node)
        && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        && unwrap(node.right).kind === ts.SyntaxKind.TrueKeyword && mentions(node.left.getText(sf))
      ) {
        pushV(violations, relPath, sf, node, rule, "Tunnel auth guard must fail closed (never use || true / ?? true).")
      }
    })
  }

  walkAst(sf, (node) => {
    if (!ts.isStringLiteral(node) || node.text !== "machine:tunnel_req") return
    const cb = enclosingFunctionOrFile(node.parent)
    if (!ts.isFunctionLike(cb)) return
    const direct = findCallNodes(cb, decryptCallsSet, aliases)
    if (direct.length > 0) {
      const bot = findCallNodes(cb, new Set(["isAllowedRemoteBot"]), aliases)[0]
      const peer = findCallNodes(cb, new Set(["isAllowedPeerMachine"]), aliases)[0]
      const earliest = direct[0]!.getStart()
      if (!bot || !peer || bot.getStart() > earliest || peer.getStart() > earliest) {
        pushV(violations, relPath, sf, node, rule, "machine:tunnel_req must verify bot + peer before decrypt.")
      }
      return
    }
    for (const call of findCallNodes(cb, new Set(["handleRemoteComputerTunnelReq"]), aliases)) {
      const deps = call.arguments[1]
      if (!deps || !objectExprWiresProperty(deps, "isAllowedRemoteBot")
        || !objectExprWiresProperty(deps, "isAllowedPeerMachine")) {
        pushV(violations, relPath, sf, call, rule, "machine:tunnel_req must wire bot + peer auth deps.")
      }
    }
  })
  return violations
}

function isGuardedByReadyCacheHit(ret: ts.ReturnStatement, fnRoot: ts.Node, sf: ts.SourceFile): boolean {
  for (let cur: ts.Node | undefined = ret.parent; cur && cur !== fnRoot; cur = cur.parent) {
    if (ts.isIfStatement(cur) && ret.pos >= cur.thenStatement.pos && ret.end <= cur.thenStatement.end) {
      const cond = cur.expression.getText(sf)
      if (
        /(?:remoteBotAuthReady|peerMachineAuthReady)/.test(cond)
        && !/!\s*(?:remoteBotAuthReady|peerMachineAuthReady)/.test(cond)
        && /(?:allowedRemoteBotIds|allowedPeerMachineIds)\.has\s*\(/.test(cond)
      ) return true
    }
  }
  return false
}

export function inspectDaemonBotSyncFailClosed(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "daemon-bot-sync-no-literal-true-fallback"

  const checkExpr = (
    fnName: string,
    exprNode: ts.Expression,
    retNode: ts.ReturnStatement | null,
    fn: ts.FunctionLikeDeclaration,
  ) => {
    const expr = unwrap(exprNode)
    if (expr.kind === ts.SyntaxKind.TrueKeyword) {
      if (!retNode || !isGuardedByReadyCacheHit(retNode, fn, sf)) {
        pushV(violations, relPath, sf, retNode ?? expr, rule, `${fnName} must not return literal true unguarded.`)
      }
      return
    }
    walkAst(expr, (sub) => {
      if (ts.isFunctionLike(sub)) return false
      if (sub.kind === ts.SyntaxKind.TrueKeyword) {
        pushV(violations, relPath, sf, sub, rule, `${fnName} contains literal true fallback on cold-start path.`)
      }
    })
  }

  for (const fnName of ["isAllowedRemoteBot", "isAllowedPeerMachine"] as const) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn?.body) {
      pushV(violations, relPath, sf, null, rule, `Expected ${fnName} declaration in ${relPath}.`)
      continue
    }
    if (!ts.isBlock(fn.body)) {
      checkExpr(fnName, fn.body, null, fn)
      continue
    }
    walkAst(fn.body, (n) => {
      if (n !== fn && ts.isFunctionLike(n)) return false
      if (ts.isReturnStatement(n) && n.expression) checkExpr(fnName, n.expression, n, fn)
    })
  }
  return violations
}

export function inspectEmailHeaderSemicolonSplit(relPath: string, source: string): DaemonSecurityViolation[] {
  if (!source.includes(".split(")) return []
  const sf = parseSource(relPath, source)
  const violations: DaemonSecurityViolation[] = []
  walkAst(sf, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
      || node.expression.name.text !== "split" || node.arguments.length < 1) return
    const sep = unwrap(node.arguments[0]!)
    const isSemiStr = ts.isStringLiteralLike(sep) && sep.text === ";"
    const isSemiRe = ts.isRegularExpressionLiteral(sep) && sep.text.includes(";")
    const limit = node.arguments[1] ? unwrap(node.arguments[1]!) : null
    const leadingOnly = isSemiStr && limit !== null && ts.isNumericLiteral(limit) && Number(limit.text) === 1
    if ((isSemiStr || isSemiRe) && !leadingOnly) {
      pushV(
        violations, relPath, sf, node, "email-header-no-naive-semicolon-split",
        'Naive .split(";") breaks on quoted semicolons; use splitOutsideQuotes(..., ";").',
      )
    }
  })
  return violations
}

export function inspectRemoteTransferFileRead(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "remote-transfer-bounded-nofollow-read"

  walkAst(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    const name = calleeName(node.expression)
    if (name === "readFile" || name === "readFileSync") {
      pushV(violations, relPath, sf, node, rule, `Unbounded ${name}() is forbidden in remote-transfer.ts.`)
    }
  })
  const readFn = findFunctionByName(sf, "readBinaryFileForTransfer")
  if (!readFn) {
    pushV(violations, relPath, sf, null, rule, "Expected readBinaryFileForTransfer in remote-transfer.ts.")
    return violations
  }
  const hasNoFollow = nodeMentionsIdent(readFn, "O_NOFOLLOW")
  let hasOpen = false
  let hasLoopRead = false
  let hasMaxBytes = false
  walkWithLoop(readFn, (node, inLoop) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "open") hasOpen = true
      if (inLoop && node.expression.name.text === "read") hasLoopRead = true
    }
    if (inLoop && ts.isBinaryExpression(node) && node.getText(sf).includes("maxBytes")) hasMaxBytes = true
  })
  if (!hasNoFollow || !hasOpen) {
    pushV(violations, relPath, sf, readFn, rule, "readBinaryFileForTransfer must open with O_NOFOLLOW.")
  }
  if (!hasLoopRead || !hasMaxBytes) {
    pushV(violations, relPath, sf, readFn, rule, "readBinaryFileForTransfer must loop-read enforcing maxBytes.")
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule A: O_NOFOLLOW + fstat.isFile() in triggers/** & private file helpers
// ---------------------------------------------------------------------------

const FS_SPECS = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"])
const FS_NS_EXPORTS = new Set(["promises"])
const UNSAFE_TRIGGER_FS = new Set([
  "readFile", "readFileSync", "writeFile", "writeFileSync",
  "appendFile", "appendFileSync", "createReadStream", "createWriteStream",
  "copyFile", "copyFileSync",
])
const OPEN_FS = new Set(["open", "openSync"])

function nodeMentionsIdent(root: ts.Node, target: string): boolean {
  let found = false
  walkAst(root, (n) => {
    if (found) return false
    if (ts.isIdentifier(n) && n.text === target) {
      found = true
      return false
    }
  })
  return found
}

function exprMentionsFlag(expr: ts.Expression | undefined, fromNode: ts.Node, flag: string, depth = 0): boolean {
  if (!expr || depth > 3) return false
  if (nodeMentionsIdent(expr, flag)) return true
  const u = unwrap(expr)
  const local = ts.isIdentifier(u) ? findLocalBinding(fromNode, u.text) : undefined
  return local?.expr ? exprMentionsFlag(local.expr, local.atNode ?? fromNode, flag, depth + 1) : false
}

function assignedVarName(expr: ts.Node): string | null {
  const cur = climbAwaitOrParen(expr)
  if (cur.parent && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
    return cur.parent.name.text
  }
  if (
    cur.parent && ts.isBinaryExpression(cur.parent)
    && cur.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isIdentifier(unwrap(cur.parent.left))
  ) {
    return (unwrap(cur.parent.left) as ts.Identifier).text
  }
  return null
}

function earliestReassignPos(scope: ts.Node, sf: ts.SourceFile, varName: string, afterEnd: number): number {
  let pos = Number.POSITIVE_INFINITY
  walkAst(scope, (n) => {
    const start = n.getStart(sf)
    if (start > afterEnd && isReassignExpr(n, varName)) pos = Math.min(pos, start)
  })
  return pos
}

function openCallChecksFstatIsFile(
  openCall: ts.CallExpression,
  sf: ts.SourceFile,
  bindings: ModuleBindings,
  method = "openSync",
): boolean {
  const fdVar = assignedVarName(openCall)
  if (!fdVar) return false
  const fnScope = enclosingFunctionOrFile(openCall)
  const clampScope = (n: ts.Node, v: string) => {
    const s = varDeclScope(n, v)
    return s.pos < fnScope.pos || s.end > fnScope.end ? fnScope : s
  }
  const scope = clampScope(openCall, fdVar)
  const reassignedAt = earliestReassignPos(scope, sf, fdVar, openCall.end)
  const fstatVars = new Map<string, { end: number; reassignedAt: number; stScope: ts.Node }>()
  const isFileRecvs: Array<{ recv: ts.Expression; pos: number; node: ts.CallExpression }> = []
  let directOk = false
  walkAst(scope, (n) => {
    if (directOk || (n !== scope && ts.isFunctionLike(n))) return false
    if (!ts.isCallExpression(n)) return
    const start = n.getStart(sf)
    if (start <= openCall.end) return
    const fsCallee = resolveBoundMember(n.expression, n, bindings, FS_SPECS, undefined, true)
    const isFdFstat = (fsCallee === "fstat" || fsCallee === "fstatSync")
      && Boolean(n.arguments[0] && isIdent(n.arguments[0], fdVar))
    const isHandleStat = method === "open" && isMemberExpr(n.expression, fdVar, "stat")
    if (start < reassignedAt && (isFdFstat || isHandleStat) && !isShadowedBetween(n, scope, fdVar)) {
      const p = climbAwaitOrParen(n)
      if (
        p.parent && ts.isPropertyAccessExpression(p.parent) && p.parent.name.text === "isFile"
        && p.parent.parent && ts.isCallExpression(p.parent.parent) && p.parent.parent.expression === p.parent
      ) {
        directOk = true
        return false
      }
      const stVar = assignedVarName(n)
      if (stVar && !fstatVars.has(stVar)) {
        const stScope = clampScope(n, stVar)
        fstatVars.set(stVar, { end: n.end, reassignedAt: earliestReassignPos(stScope, sf, stVar, n.end), stScope })
      }
    } else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "isFile") {
      isFileRecvs.push({ recv: n.expression.expression, pos: start, node: n })
    }
  })
  return directOk || isFileRecvs.some(
    (r) => [...fstatVars].some(([v, s]) =>
      r.pos > s.end && r.pos < s.reassignedAt && r.pos <= s.stScope.end
      && isIdent(r.recv, v) && !isShadowedBetween(r.node, s.stScope, v),
    ),
  )
}

export function inspectTriggersRegularFileIo(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const bindings = collectModuleBindings(sf, FS_SPECS, undefined, FS_NS_EXPORTS)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "triggers-nofollow-regular-file-io"

  walkAst(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    const method = resolveBoundMember(node.expression, node, bindings, FS_SPECS, undefined, true)
    if (method && UNSAFE_TRIGGER_FS.has(method)) {
      pushV(violations, relPath, sf, node, rule, `Raw fs.${method}() is forbidden in triggers/.`)
    } else if (method && OPEN_FS.has(method)) {
      if (
        !exprMentionsFlag(node.arguments[1], node, "O_NOFOLLOW")
        || !openCallChecksFstatIsFile(node, sf, bindings, method)
      ) {
        pushV(violations, relPath, sf, node, rule, `fs.${method}() must pass O_NOFOLLOW + fstatSync(fd).isFile().`)
      }
    }
  })
  return violations
}

export function inspectPrivateFileHelpers(
  relPath: string,
  source: string,
  expectedFns: readonly (
    | "readPrivateRegularFile" | "readBoundedRegularFileUtf8"
    | "writePrivateTextExclusive" | "writePrivateContentViaTemp"
  )[],
): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const bindings = collectModuleBindings(sf, FS_SPECS, undefined, FS_NS_EXPORTS)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "triggers-nofollow-regular-file-io"

  for (const fnName of expectedFns) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn) {
      pushV(violations, relPath, sf, null, rule, `Expected ${fnName} in ${relPath}.`)
      continue
    }
    const calls: Array<{ name: string; node: ts.CallExpression; inLoop: boolean }> = []
    walkWithLoop(fn, (n, inLoop) => {
      const name = ts.isCallExpression(n) ? calleeName(n.expression) : null
      if (ts.isCallExpression(n) && name) calls.push({ name, node: n, inLoop })
    })
    if (
      fnName === "readBoundedRegularFileUtf8" && calls.some((c) => c.name === "readPrivateRegularFile")
      && !calls.some((c) => resolveBoundMember(c.node.expression, c.node, bindings, FS_SPECS, undefined, true))
    ) continue

    const openCalls = calls.filter((c) => OPEN_FS.has(c.name))
    const isWriteExcl = fnName === "writePrivateTextExclusive" || fnName === "writePrivateContentViaTemp"
    const extraFlag = isWriteExcl ? "O_EXCL" : "O_NONBLOCK"
    const allOpensSafe = openCalls.length > 0 && openCalls.every((c) =>
      exprMentionsFlag(c.node.arguments[1], c.node, "O_NOFOLLOW")
      && exprMentionsFlag(c.node.arguments[1], c.node, extraFlag)
      && openCallChecksFstatIsFile(c.node, sf, bindings, c.name),
    )
    if (isWriteExcl) {
      if (!allOpensSafe) {
        pushV(violations, relPath, sf, fn, rule, `${fnName} must open with O_EXCL | O_NOFOLLOW + fstatSync().isFile().`)
      }
      continue
    }
    const hasLoopRead = calls.some((c) => c.inLoop && (c.name === "read" || c.name === "readSync"))
    const hasReadFile = calls.some((c) => c.name === "readFile" || c.name === "readFileSync")
    if (!allOpensSafe || !hasLoopRead || hasReadFile) {
      pushV(violations, relPath, sf, fn, rule, `${fnName} must use O_NOFOLLOW|O_NONBLOCK + fstat + bounded loop.`)
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule B: Strict env scrubbing for user scripts / tool runners / probes
// ---------------------------------------------------------------------------

const CHILD_SPECS = new Set(["child_process", "node:child_process"])
const WORKER_SPECS = new Set(["worker_threads", "node:worker_threads"])
const CHILD_METHODS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
const WORKER_NAMES = new Set(["Worker"])

function extractObjectProp(
  optsArg: ts.Expression | undefined,
  callNode: ts.Node,
  targetProp: string,
): { expr: ts.Expression; atNode: ts.Node } | undefined {
  const raw = optsArg ? unwrap(optsArg) : undefined
  let atNode: ts.Node = callNode
  let candidate: ts.Expression | undefined = raw
  if (raw && ts.isIdentifier(raw)) {
    const local = findLocalBinding(callNode, raw.text)
    if (!local?.expr || (local.scope && hasObjectMutationInScope(local.scope, raw.text))) return undefined
    candidate = local.expr
    atNode = local.atNode ?? callNode
  }
  const obj = candidate && ts.isObjectLiteralExpression(candidate) ? candidate : undefined
  let propExpr: ts.Expression | undefined
  for (const prop of obj?.properties ?? []) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name)
      propExpr = name === targetProp ? prop.initializer : name === undefined ? undefined : propExpr
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetProp) {
      propExpr = prop.name
    } else if (ts.isSpreadAssignment(prop)) {
      propExpr = undefined
    }
  }
  return propExpr ? { expr: propExpr, atNode } : undefined
}

function isValidRedactPatternsExpr(expr: ts.Expression | undefined, fromNode: ts.Node, depth = 0): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  const isNegZero = ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.MinusToken
    && ts.isNumericLiteral(unwrap(u.operand)) && Number((unwrap(u.operand) as ts.NumericLiteral).text) === 0
  if (
    isIdent(u, "undefined") || isIdent(u, "NaN") || isNegZero
    || u.kind === ts.SyntaxKind.NullKeyword || u.kind === ts.SyntaxKind.FalseKeyword
    || ts.isVoidExpression(u) || (ts.isNumericLiteral(u) && Number(u.text) === 0)
    || (ts.isStringLiteralLike(u) && u.text === "")
  ) return false
  if (ts.isArrayLiteralExpression(u)) {
    return u.elements.some((el) =>
      ts.isSpreadElement(el)
        ? isValidRedactPatternsExpr(el.expression, fromNode, depth + 1)
        : !ts.isOmittedExpression(el),
    )
  }
  if (ts.isConditionalExpression(u)) {
    return isValidRedactPatternsExpr(u.whenTrue, fromNode, depth + 1)
      && isValidRedactPatternsExpr(u.whenFalse, fromNode, depth + 1)
  }
  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind
    if (op === ts.SyntaxKind.CommaToken || isAssignmentOp(op)) {
      return isValidRedactPatternsExpr(u.right, fromNode, depth + 1)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return false
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      return isValidRedactPatternsExpr(u.left, fromNode, depth + 1)
        && isValidRedactPatternsExpr(u.right, fromNode, depth + 1)
    }
  }
  if (ts.isIdentifier(u)) {
    const local = findLocalBinding(fromNode, u.text)
    if (local === undefined) return true
    if (!local.expr || (local.scope && hasObjectMutationInScope(local.scope, u.text))) return false
    return isValidRedactPatternsExpr(local.expr, local.atNode ?? fromNode, depth + 1)
  }
  return true
}

function localScrubberWrapperSafe(
  fn: ts.FunctionLikeDeclaration,
  sf: ts.SourceFile,
  allowed: ReadonlySet<string>,
  requireRedactPatterns: boolean,
  depth: number,
): boolean {
  if (!fn.body) return false
  if (!ts.isBlock(fn.body)) return exprUsesScrubber(fn.body, fn, sf, allowed, requireRedactPatterns, depth + 1, true)
  if (!stmtAlwaysExits(fn.body)) return false
  const returns: Array<{ expr: ts.Expression; node: ts.ReturnStatement }> = []
  let hasBareReturn = false
  let mutatesProps = false
  const visit = (n: ts.Node, inNestedFn: boolean) => {
    const nested = inNestedFn || (n !== fn && ts.isFunctionLike(n))
    if (!nested && ts.isReturnStatement(n)) {
      if (n.expression) returns.push({ expr: n.expression, node: n })
      else hasBareReturn = true
    }
    const propAssign = ts.isBinaryExpression(n)
      && isAssignmentOp(n.operatorToken.kind)
      && assignTargetHasMemberWrite(n.left)
    const forPropWrite = (ts.isForInStatement(n) || ts.isForOfStatement(n))
      && !ts.isVariableDeclarationList(n.initializer)
      && assignTargetHasMemberWrite(n.initializer)
    if (propAssign || forPropWrite || (ts.isCallExpression(n) && isObjectMutatorCall(n))) mutatesProps = true
    ts.forEachChild(n, (c) => visit(c, nested))
  }
  visit(fn.body, false)
  return !mutatesProps && !hasBareReturn && returns.length > 0
    && returns.every((r) => exprUsesScrubber(r.expr, r.node, sf, allowed, requireRedactPatterns, depth + 1, true))
}

function exprUsesScrubber(
  expr: ts.Expression | undefined,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  allowed: ReadonlySet<string>,
  requireRedactPatterns = false,
  depth = 0,
  allowDelete = false,
): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const name = calleeName(u.expression)
    if (name && allowed.has(name)) {
      if (!requireRedactPatterns) return true
      const redact = extractObjectProp(u.arguments[1], u, "redactPatterns")
      return Boolean(redact && isValidRedactPatternsExpr(redact.expr, redact.atNode))
    }
    const fn = ts.isIdentifier(unwrap(u.expression)) && name ? findLexicalFunction(fromNode, name) : null
    return fn ? localScrubberWrapperSafe(fn, sf, allowed, requireRedactPatterns, depth) : false
  }
  if (!ts.isIdentifier(u)) return false
  const local = findLocalBinding(fromNode, u.text)
  if (!local?.expr || (local.scope && hasObjectMutationInScope(local.scope, u.text, { allowDelete }))) return false
  return exprUsesScrubber(
    local.expr, local.atNode ?? fromNode, sf, allowed, requireRedactPatterns, depth + 1, allowDelete,
  )
}

export function inspectUserRunnerEnvScrub(
  relPath: string,
  source: string,
  allowedScrubbers: ReadonlySet<string>,
  options: { workerOnly?: boolean; requireRedactPatterns?: boolean } = {},
): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const childBindings = collectModuleBindings(sf, CHILD_SPECS, CHILD_METHODS)
  const workerBindings = collectModuleBindings(sf, WORKER_SPECS, WORKER_NAMES)
  const allowedSpawnKinds = new Set([...CHILD_METHODS, "spawnAgentProcess"])
  if (!options.workerOnly) {
    for (const stmt of sf.statements) {
      const clause = ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly ? stmt.importClause : null
      const named = clause?.namedBindings
      if (!named || !ts.isNamedImports(named)) continue
      for (const el of named.elements) {
        if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === "spawnAgentProcess") {
          childBindings.direct.set(el.name.text, "spawnAgentProcess")
        }
      }
    }
  }
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "user-runner-strict-env-scrub"
  const scrubberList = [...allowedScrubbers].join(" / ")

  walkAst(sf, (node) => {
    if (!options.workerOnly && ts.isCallExpression(node)) {
      const kind = resolveBoundMember(node.expression, node, childBindings, CHILD_SPECS, allowedSpawnKinds)
      if (!kind) return
      const optsArg = kind === "exec" || kind === "execSync"
        ? node.arguments[1]
        : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
      const env = extractObjectProp(optsArg, node, "env")
      if (!env || !exprUsesScrubber(env.expr, env.atNode, sf, allowedScrubbers, options.requireRedactPatterns)) {
        const suffix = options.requireRedactPatterns ? " with explicit redactPatterns" : ""
        pushV(violations, relPath, sf, node, rule, `${kind}() must scrub env via ${scrubberList}${suffix}.`)
      }
    } else if (ts.isNewExpression(node)) {
      const worker = resolveBoundMember(node.expression, node, workerBindings, WORKER_SPECS, WORKER_NAMES)
      const env = extractObjectProp(node.arguments?.[1], node, "env")
      const ok = env && exprUsesScrubber(env.expr, env.atNode, sf, allowedScrubbers, options.requireRedactPatterns)
      if (worker && !ok) {
        pushV(violations, relPath, sf, node, rule, `new Worker() must scrub env via ${scrubberList}.`)
      }
    }
  })
  return violations
}

export function inspectComputerDriverFactoryRedaction(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "user-runner-strict-env-scrub"
  let foundCall = false
  walkAst(sf, (node) => {
    if (!ts.isCallExpression(node) || calleeName(node.expression) !== "createComputerDriver") return
    foundCall = true
    const prop = extractObjectProp(node.arguments[0], node, "redactEnvPatterns")
    const val = prop ? unwrap(prop.expr) : undefined
    const ok = Boolean(
      val && ts.isArrayLiteralExpression(val)
      && val.elements.some((el) => ts.isRegularExpressionLiteral(el) && el.text.toUpperCase().includes("ALOOK_")),
    )
    if (!ok) {
      pushV(violations, relPath, sf, node, rule, "createComputerDriver() must set redactEnvPatterns after spread.")
    }
  })
  if (!foundCall) pushV(violations, relPath, sf, null, rule, `Expected createComputerDriver() in ${relPath}.`)
  return violations
}

// ---------------------------------------------------------------------------
// Rule C: setTimeout 32-bit overflow guard (MAX_TIMEOUT_MS = 2_147_483_647)
// ---------------------------------------------------------------------------

const LONG_DELAY_PROP_RE =
  /(?:interval|retention|ttl|lifetime|expiry|inactivity|schedule|delay|sleep|idle|nextDue|dueAt|backoff|cooldown)/i
const CONFIG_RECEIVER_RE = /\b(?:config|opts|options|host|record|this)\b/

const isSetTimeoutCallee = (expr: ts.Expression): boolean =>
  isIdent(expr, "setTimeout")
  || isMemberExpr(expr, "globalThis", "setTimeout")
  || isMemberExpr(expr, "global", "setTimeout")

function evalConstNumber(expr: ts.Expression, fromNode: ts.Node, depth = 0): number | null {
  if (depth > 5) return null
  const u = unwrap(expr)
  if (ts.isNumericLiteral(u)) return Number(u.text)
  if (isIdent(u, "Infinity") || isMemberExpr(u, "Number", "POSITIVE_INFINITY")) return Number.POSITIVE_INFINITY
  if (isMemberExpr(u, "Number", "MAX_SAFE_INTEGER")) return Number.MAX_SAFE_INTEGER
  if (isMemberExpr(u, "Number", "MAX_VALUE")) return Number.MAX_VALUE
  if (ts.isPrefixUnaryExpression(u)) {
    const inner = evalConstNumber(u.operand, fromNode, depth + 1)
    return inner === null ? null
      : u.operator === ts.SyntaxKind.MinusToken ? -inner
        : u.operator === ts.SyntaxKind.PlusToken ? inner : null
  }
  if (ts.isBinaryExpression(u)) {
    const l = evalConstNumber(u.left, fromNode, depth + 1)
    const r = evalConstNumber(u.right, fromNode, depth + 1)
    if (l === null || r === null) return null
    switch (u.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken: return l * r
      case ts.SyntaxKind.PlusToken: return l + r
      case ts.SyntaxKind.MinusToken: return l - r
      case ts.SyntaxKind.SlashToken: return r !== 0 ? l / r : null
      case ts.SyntaxKind.AsteriskAsteriskToken: return l ** r
      default: return null
    }
  }
  if (ts.isIdentifier(u)) {
    const local = findLocalBinding(fromNode, u.text)
    return local?.expr ? evalConstNumber(local.expr, local.atNode ?? fromNode, depth + 1) : null
  }
  return null
}

function isClampedDelay(expr: ts.Expression, fromNode: ts.Node, depth = 0): boolean {
  if (depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    if (isIdent(u.expression, "clampTimeoutMs")) return true
    if (isMemberExpr(u.expression, "Math", "min")) {
      return u.arguments.some((arg) => {
        const a = unwrap(arg)
        const c = evalConstNumber(a, fromNode, depth + 1)
        return (c !== null && c >= 0 && c <= MAX_SAFE_TIMEOUT_MS)
          || isIdent(a, "MAX_TIMEOUT_MS")
          || (ts.isCallExpression(a) && calleeName(a.expression) === "maxTimerDelayMs")
      })
    }
  }
  const local = ts.isIdentifier(u) ? findLocalBinding(fromNode, u.text) : undefined
  return local?.expr ? isClampedDelay(local.expr, local.atNode ?? fromNode, depth + 1) : false
}

function resolveDelayIdentRisk(
  id: ts.Identifier,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  depth: number,
): string | null {
  const local = findLocalBinding(fromNode, id.text)
  if (local?.expr) return findUnclampedArithRisk(local.expr, local.atNode ?? fromNode, sf, depth + 1)
  for (const a of collectAssignedExprs(fromNode, id.text)) {
    if (
      a.op === ts.SyntaxKind.PlusEqualsToken
      || a.op === ts.SyntaxKind.AsteriskEqualsToken
      || a.op === ts.SyntaxKind.AsteriskAsteriskEqualsToken
    ) return `unclamped compound assignment (${id.text})`
    const hit = findUnclampedArithRisk(a.expr, a.atNode, sf, depth + 1)
    if (hit) return hit
  }
  return null
}

function findUnclampedArithRisk(expr: ts.Expression, fromNode: ts.Node, sf: ts.SourceFile, depth = 0): string | null {
  if (depth > 4) return null
  const u = unwrap(expr)
  if (isClampedDelay(u, fromNode, depth)) return null
  if (ts.isIdentifier(u)) return resolveDelayIdentRisk(u, fromNode, sf, depth)
  let risk: string | null = null
  walkAst(u, (n) => {
    if (risk || (ts.isCallExpression(n) && isClampedDelay(n, fromNode, depth + 1))) return false
    if (ts.isExpression(n)) {
      const c = evalConstNumber(n, fromNode, depth + 1)
      if (c !== null) {
        if (c > MAX_SAFE_TIMEOUT_MS) risk = `unclamped constant > ${MAX_SAFE_TIMEOUT_MS}ms (${n.getText(sf)})`
        return false
      }
      const isObjBase = (ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent))
        && n.parent.expression === n
      if (
        ts.isIdentifier(n)
        && !isObjBase
        && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
        && !(ts.isCallExpression(n.parent) && n.parent.expression === n)
      ) {
        const sub = resolveDelayIdentRisk(n, fromNode, sf, depth)
        if (sub) {
          risk = sub
          return false
        }
      }
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind
      if (op === ts.SyntaxKind.AsteriskAsteriskToken) risk = "unclamped exponential (**) delay"
      else if (op === ts.SyntaxKind.AsteriskToken) {
        const l = evalConstNumber(n.left, fromNode, depth + 1)
        const r = evalConstNumber(n.right, fromNode, depth + 1)
        if ((l !== null && l >= 1_000 && r === null) || (r !== null && r >= 1_000 && l === null)) {
          risk = `unclamped large-unit multiplication (${n.getText(sf)})`
        }
      } else if (op === ts.SyntaxKind.MinusToken && /\b(?:Date\.now|nowMs|now)\s*\(\s*\)/.test(n.right.getText(sf))) {
        risk = `unclamped timestamp diff (${n.getText(sf)})`
      }
    } else if (ts.isCallExpression(n) && isMemberExpr(n.expression, "Math", "pow")) {
      risk = "unclamped Math.pow() delay"
    }
    return risk ? false : undefined
  })
  return risk
}

function isConfigLongDelay(expr: ts.Expression, fromNode: ts.Node, sf: ts.SourceFile, depth = 0): boolean {
  if (depth > 4) return false
  const u = unwrap(expr)
  if (isClampedDelay(u, fromNode, depth)) return false
  const m = memberAccess(u)
  if (m && LONG_DELAY_PROP_RE.test(m.prop) && CONFIG_RECEIVER_RE.test(m.obj.getText(sf))) return true
  if (ts.isIdentifier(u)) {
    const local = findLocalBinding(fromNode, u.text)
    if (local?.expr) return isConfigLongDelay(local.expr, local.atNode ?? fromNode, sf, depth + 1)
    const p = local?.prop
    if (p && LONG_DELAY_PROP_RE.test(p.key) && CONFIG_RECEIVER_RE.test(p.from.getText(sf))) return true
    return collectAssignedExprs(fromNode, u.text).some((a) => isConfigLongDelay(a.expr, a.atNode, sf, depth + 1))
  }
  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind
    if (
      op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken
      || op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken
      || op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.SlashToken
    ) return isConfigLongDelay(u.left, fromNode, sf, depth + 1) || isConfigLongDelay(u.right, fromNode, sf, depth + 1)
  }
  if (ts.isConditionalExpression(u)) {
    return isConfigLongDelay(u.whenTrue, fromNode, sf, depth + 1)
      || isConfigLongDelay(u.whenFalse, fromNode, sf, depth + 1)
  }
  return ts.isCallExpression(u) && isMemberExpr(u.expression, "Math", "max")
    && u.arguments.some((arg) => isConfigLongDelay(arg, fromNode, sf, depth + 1))
}

export function inspectSetTimeoutOverflowGuard(
  relPath: string,
  source: string,
  options: { requireClampOnNonLiteral?: boolean } = {},
): DaemonSecurityViolation[] {
  if (!source.includes("setTimeout") && !source.includes("MAX_TIMEOUT_MS")) return []
  const sf = parseSource(relPath, source)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "settimeout-32bit-overflow-guard"

  walkAst(sf, (node) => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === "MAX_TIMEOUT_MS"
      && node.initializer
    ) {
      const val = evalConstNumber(node.initializer, node)
      if (val === null || val <= 0 || val > MAX_SAFE_TIMEOUT_MS) {
        pushV(violations, relPath, sf, node, rule, `MAX_TIMEOUT_MS must be <= ${MAX_SAFE_TIMEOUT_MS}.`)
      }
    }
    if (!ts.isCallExpression(node) || !isSetTimeoutCallee(node.expression) || node.arguments.length < 2) return
    const delay = node.arguments[1]!
    const constVal = evalConstNumber(delay, node)
    if (constVal !== null && constVal > MAX_SAFE_TIMEOUT_MS) {
      pushV(violations, relPath, sf, node, rule, `setTimeout delay (${constVal}ms) exceeds ${MAX_SAFE_TIMEOUT_MS}ms.`)
    } else if (!isClampedDelay(delay, node)) {
      const arith = findUnclampedArithRisk(delay, node, sf)
      const isConfigProp = isConfigLongDelay(delay, node, sf)
      if (arith) pushV(violations, relPath, sf, node, rule, `Raw setTimeout with ${arith}; clamp via clampTimeoutMs().`)
      else if (isConfigProp) {
        pushV(violations, relPath, sf, node, rule, `Raw setTimeout(${delay.getText(sf)}); clamp it.`)
      } else if (options.requireClampOnNonLiteral && constVal === null) {
        pushV(violations, relPath, sf, node, rule, `Scheduler setTimeout(${delay.getText(sf)}) must clamp delay.`)
      }
    }
  })
  return violations
}

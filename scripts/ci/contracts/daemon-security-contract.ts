import ts from "typescript"
import {
  canonicalCallee, collectImportAliases, lineOf, propName, scriptKindFor, unwrap,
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
const isIdent = (expr: ts.Expression, name: string): boolean => {
  const u = unwrap(expr)
  return ts.isIdentifier(u) && u.text === name
}
const isMemberExpr = (expr: ts.Expression, obj: string, prop: string): boolean => {
  const u = unwrap(expr)
  return ts.isPropertyAccessExpression(u) && u.name.text === prop && isIdent(u.expression, obj)
}
const parseSource = (relPath: string, source: string) =>
  ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))

function walkAst(root: ts.Node, fn: (node: ts.Node) => boolean | void): void {
  const visit = (node: ts.Node) => {
    if (fn(node) === false) return
    ts.forEachChild(node, visit)
  }
  visit(root)
}

function walkWithLoop(root: ts.Node, fn: (node: ts.Node, inLoop: boolean) => void): void {
  const visit = (node: ts.Node, inLoop: boolean) => {
    fn(node, inLoop)
    const next = inLoop || ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)
    ts.forEachChild(node, (c) => visit(c, next))
  }
  visit(root, false)
}

function findFunctionByName(sf: ts.SourceFile, targetName: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null
  walkAst(sf, (node) => {
    if (found) return false
    if (ts.isFunctionDeclaration(node) && node.name?.text === targetName) {
      found = node
      return false
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name) && node.name.text === targetName && node.initializer
    ) {
      const init = unwrap(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) found = init
      return false
    }
  })
  return found
}

function findCallNodes(
  root: ts.Node,
  targetNames: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  walkAst(root, (node) => {
    if (ts.isCallExpression(node)) {
      const name = canonicalCallee(node.expression, aliases)
      if (name && targetNames.has(name)) calls.push(node)
    }
  })
  return calls.sort((a, b) => a.getStart() - b.getStart())
}

function objectExprWiresProperty(expr: ts.Expression, targetProp: string): boolean {
  const u = unwrap(expr)
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) =>
      ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && propName(p.name) === targetProp)
      || (ts.isShorthandPropertyAssignment(p) && p.name.text === targetProp)
      || (ts.isSpreadAssignment(p) && objectExprWiresProperty(p.expression, targetProp)),
    )
  }
  if (ts.isConditionalExpression(u)) {
    return objectExprWiresProperty(u.whenTrue, targetProp) || objectExprWiresProperty(u.whenFalse, targetProp)
  }
  if (ts.isBinaryExpression(u)) {
    return objectExprWiresProperty(u.left, targetProp) || objectExprWiresProperty(u.right, targetProp)
  }
  return false
}

function isModuleLoad(expr: ts.Expression, specs: ReadonlySet<string>): boolean {
  const u = unwrap(expr)
  if (ts.isAwaitExpression(u)) return isModuleLoad(u.expression, specs)
  if (!ts.isCallExpression(u) || u.arguments.length !== 1 || !ts.isStringLiteral(u.arguments[0]!)) return false
  if (!specs.has(u.arguments[0]!.text)) return false
  return u.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(u.expression) && u.expression.text === "require")
}

interface ModuleBindings { direct: Map<string, string>; namespaces: Set<string> }
interface BindingLookupOpts {
  specs?: ReadonlySet<string>
  bindings?: ModuleBindings
  allowPromises?: boolean
  requireImmutable?: boolean
}

function bindingTargetMentions(node: ts.Node, name: string): boolean {
  const u = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isIdentifier(u)) return u.text === name
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) =>
      (ts.isShorthandPropertyAssignment(p) && p.name.text === name)
      || (ts.isPropertyAssignment(p) && bindingTargetMentions(p.initializer, name))
      || (ts.isSpreadAssignment(p) && bindingTargetMentions(p.expression, name)),
    )
  }
  if (ts.isArrayLiteralExpression(u)) return u.elements.some((el) => bindingTargetMentions(el, name))
  return false
}

const isAssignmentOp = (kind: ts.SyntaxKind) =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

function isReassignedInScope(scope: ts.Node, name: string): boolean {
  let mutated = false
  walkAst(scope, (n) => {
    if (mutated) return false
    const isAssign = ts.isBinaryExpression(n)
      && isAssignmentOp(n.operatorToken.kind)
      && bindingTargetMentions(n.left, name)
    const isIncDec = (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      && isIdent(n.operand, name)
    const isForTarget = (ts.isForInStatement(n) || ts.isForOfStatement(n))
      && !ts.isVariableDeclarationList(n.initializer) && bindingTargetMentions(n.initializer, name)
    if (isAssign || isIncDec || isForTarget) {
      mutated = true
      return false
    }
  })
  return mutated
}

function enclosingFunctionOrFile(node: ts.Node): ts.Node {
  for (let cur: ts.Node | undefined = node; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) return cur
  }
  return node
}

function walkPriorVarStmts(
  fromNode: ts.Node,
  fn: (stmt: ts.VariableStatement, block: ts.Block | ts.SourceFile) => boolean | void,
): void {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (let i = cur.statements.length - 1; i >= 0; i -= 1) {
      const stmt = cur.statements[i]!
      if (stmt.pos < fromNode.pos && ts.isVariableStatement(stmt) && fn(stmt, cur) === true) return
    }
  }
}

function collectAssignedExprs(fromNode: ts.Node, name: string): ts.Expression[] {
  const out: ts.Expression[] = []
  walkPriorVarStmts(fromNode, (stmt, cur) => {
    const decl = stmt.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name)
    if (!decl) return
    if (decl.initializer) out.push(unwrap(decl.initializer))
    const scope = (stmt.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
      ? cur
      : enclosingFunctionOrFile(cur)
    walkAst(scope, (n) => {
      if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind) && isIdent(n.left, name)) {
        out.push(unwrap(n.right))
      }
    })
    return true
  })
  return out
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
    if (bindings.namespaces.has(u.text)) return true
    const local = findLocalBinding(fromNode, u.text, { specs, bindings, allowPromises, requireImmutable: false })
    if (allowPromises && local?.imported === "promises") return true
    return local?.expr ? isModuleNamespaceExpr(local.expr, fromNode, bindings, specs, allowPromises, depth + 1) : false
  }
  if (allowPromises && ts.isPropertyAccessExpression(u) && u.name.text === "promises") {
    return isModuleNamespaceExpr(u.expression, fromNode, bindings, specs, false, depth + 1)
  }
  return false
}

function findLocalBinding(
  fromNode: ts.Node,
  name: string,
  opts: BindingLookupOpts = {},
): { expr?: ts.Expression; imported?: string } | undefined {
  const { specs, bindings, allowPromises = false, requireImmutable = true } = opts
  let result: { expr?: ts.Expression; imported?: string } | undefined
  walkPriorVarStmts(fromNode, (stmt, cur) => {
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
    const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
    const isMut = () =>
      requireImmutable && !isConst && isReassignedInScope(isLet ? cur : enclosingFunctionOrFile(cur), name)
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name) {
        result = isMut() ? {} : decl.initializer ? { expr: unwrap(decl.initializer) } : {}
        return true
      }
      if (ts.isObjectBindingPattern(decl.name) && decl.initializer && specs) {
        const isNs = bindings
          ? isModuleNamespaceExpr(decl.initializer, stmt, bindings, specs, allowPromises)
          : isModuleLoad(decl.initializer, specs)
        if (!isNs) continue
        const el = decl.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === name)
        if (el && ts.isIdentifier(el.name)) {
          const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
          result = isMut() ? {} : { imported: orig }
          return true
        }
      }
    }
  })
  return result
}

function collectModuleBindings(
  sf: ts.SourceFile,
  specs: ReadonlySet<string>,
  filterNames?: ReadonlySet<string>,
  namespaceExports?: ReadonlySet<string>,
): ModuleBindings {
  const direct = new Map<string, string>()
  const namespaces = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!specs.has(stmt.moduleSpecifier.text) || !stmt.importClause || stmt.importClause.isTypeOnly) continue
    if (stmt.importClause.name) namespaces.add(stmt.importClause.name.text)
    const b = stmt.importClause.namedBindings
    if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text)
    if (b && ts.isNamedImports(b)) {
      for (const el of b.elements) {
        if (el.isTypeOnly) continue
        const orig = el.propertyName?.text ?? el.name.text
        if (namespaceExports?.has(orig)) namespaces.add(el.name.text)
        else if (!filterNames || filterNames.has(orig)) direct.set(el.name.text, orig)
      }
    }
  }
  return { direct, namespaces }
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
      return resolveBoundMember(local.expr, fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
    }
    return bindings.direct.get(u.text) ?? null
  }
  if (ts.isPropertyAccessExpression(u)) {
    const isNs = isModuleNamespaceExpr(u.expression, fromNode, bindings, specs, allowPromisesSubprop)
    return isNs ? allow(u.name.text) : null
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
    if ((ts.isIdentifier(n) && n.text === target) || (ts.isPropertyAccessExpression(n) && n.name.text === target)) {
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
  const init = ts.isIdentifier(u) ? findLocalBinding(fromNode, u.text)?.expr : undefined
  return init ? exprMentionsFlag(init, fromNode, flag, depth + 1) : false
}

function assignedVarName(expr: ts.Node): string | null {
  let cur = expr
  while (cur.parent && (ts.isAwaitExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent))) cur = cur.parent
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

function openCallChecksFstatIsFile(openCall: ts.CallExpression, sf: ts.SourceFile, method = "openSync"): boolean {
  const fdVar = assignedVarName(openCall)
  if (!fdVar) return false
  const scope = enclosingFunctionOrFile(openCall)
  let reassignedAt = Number.POSITIVE_INFINITY
  walkAst(scope, (n) => {
    const start = n.getStart(sf)
    if (
      start > openCall.end && ts.isBinaryExpression(n)
      && isAssignmentOp(n.operatorToken.kind) && isIdent(n.left, fdVar)
    ) reassignedAt = Math.min(reassignedAt, start)
  })
  const fstatVars = new Map<string, number>()
  const isFileRecvs: Array<{ recv: ts.Expression; pos: number }> = []
  let directOk = false
  walkAst(scope, (n) => {
    if (directOk || !ts.isCallExpression(n)) return directOk ? false : undefined
    const start = n.getStart(sf)
    if (start <= openCall.end) return
    const name = calleeName(n.expression)
    const isFdFstat = (name === "fstat" || name === "fstatSync")
      && Boolean(n.arguments[0] && nodeMentionsIdent(n.arguments[0], fdVar))
    const isHandleStat = method === "open" && isMemberExpr(n.expression, fdVar, "stat")
    if (start < reassignedAt && (isFdFstat || isHandleStat)) {
      let p: ts.Node = n
      while (p.parent && (ts.isAwaitExpression(p.parent) || ts.isParenthesizedExpression(p.parent))) p = p.parent
      if (
        p.parent && ts.isPropertyAccessExpression(p.parent) && p.parent.name.text === "isFile"
        && p.parent.parent && ts.isCallExpression(p.parent.parent) && p.parent.parent.expression === p.parent
      ) {
        directOk = true
        return false
      }
      const stVar = assignedVarName(n)
      if (stVar && !fstatVars.has(stVar)) fstatVars.set(stVar, n.end)
    } else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "isFile") {
      isFileRecvs.push({ recv: n.expression.expression, pos: start })
    }
  })
  return directOk || isFileRecvs.some(
    (r) => [...fstatVars].some(([v, end]) => r.pos > end && nodeMentionsIdent(r.recv, v)),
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
      if (!exprMentionsFlag(node.arguments[1], node, "O_NOFOLLOW") || !openCallChecksFstatIsFile(node, sf, method)) {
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
    | "readPrivateRegularFile"
    | "readBoundedRegularFileUtf8"
    | "writePrivateTextExclusive"
    | "writePrivateContentViaTemp"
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
      if (!ts.isCallExpression(n)) return
      const name = calleeName(n.expression)
      if (name) calls.push({ name, node: n, inLoop })
    })

    if (
      fnName === "readBoundedRegularFileUtf8"
      && calls.some((c) => c.name === "readPrivateRegularFile")
      && !calls.some((c) => resolveBoundMember(c.node.expression, c.node, bindings, FS_SPECS, undefined, true))
    ) continue

    const openCalls = calls.filter((c) => OPEN_FS.has(c.name))
    const isWriteExcl = fnName === "writePrivateTextExclusive" || fnName === "writePrivateContentViaTemp"
    const extraFlag = isWriteExcl ? "O_EXCL" : "O_NONBLOCK"
    const allOpensSafe = openCalls.length > 0 && openCalls.every((c) =>
      exprMentionsFlag(c.node.arguments[1], c.node, "O_NOFOLLOW")
      && exprMentionsFlag(c.node.arguments[1], c.node, extraFlag)
      && openCallChecksFstatIsFile(c.node, sf, c.name),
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
): ts.Expression | undefined {
  const raw = optsArg ? unwrap(optsArg) : undefined
  const candidate = raw && ts.isIdentifier(raw) ? findLocalBinding(callNode, raw.text)?.expr : raw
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
  return propExpr
}

function localScrubberWrapperSafe(
  fn: ts.FunctionLikeDeclaration,
  sf: ts.SourceFile,
  allowed: ReadonlySet<string>,
  requireRedactPatterns: boolean,
  depth: number,
): boolean {
  if (!fn.body) return false
  if (!ts.isBlock(fn.body)) return exprUsesScrubber(fn.body, fn, sf, allowed, requireRedactPatterns, depth + 1)
  const returns: Array<{ expr: ts.Expression; node: ts.ReturnStatement }> = []
  let mutatesProps = false
  walkAst(fn.body, (n) => {
    if (n !== fn && ts.isFunctionLike(n)) return false
    if (ts.isReturnStatement(n) && n.expression) returns.push({ expr: n.expression, node: n })
    const propAssign = ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)
      && (ts.isPropertyAccessExpression(unwrap(n.left)) || ts.isElementAccessExpression(unwrap(n.left)))
    if (propAssign || (ts.isCallExpression(n) && isMemberExpr(n.expression, "Object", "assign"))) mutatesProps = true
  })
  return !mutatesProps && returns.length > 0
    && returns.every((r) => exprUsesScrubber(r.expr, r.node, sf, allowed, requireRedactPatterns, depth + 1))
}

function exprUsesScrubber(
  expr: ts.Expression | undefined,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  allowed: ReadonlySet<string>,
  requireRedactPatterns = false,
  depth = 0,
): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const name = calleeName(u.expression)
    if (name && allowed.has(name)) {
      if (!requireRedactPatterns) return true
      const redact = extractObjectProp(u.arguments[1], u, "redactPatterns")
      const uRedact = redact ? unwrap(redact) : undefined
      return Boolean(
        uRedact && !isIdent(uRedact, "undefined")
        && !(ts.isArrayLiteralExpression(uRedact) && uRedact.elements.length === 0),
      )
    }
    const fn = ts.isIdentifier(unwrap(u.expression)) && name ? findFunctionByName(sf, name) : null
    return fn ? localScrubberWrapperSafe(fn, sf, allowed, requireRedactPatterns, depth) : false
  }
  if (!ts.isIdentifier(u)) return false
  const init = findLocalBinding(fromNode, u.text)?.expr
  return exprUsesScrubber(init, fromNode, sf, allowed, requireRedactPatterns, depth + 1)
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
      const envExpr = extractObjectProp(optsArg, node, "env")
      if (!exprUsesScrubber(envExpr, node, sf, allowedScrubbers, options.requireRedactPatterns)) {
        const suffix = options.requireRedactPatterns ? " with explicit redactPatterns" : ""
        pushV(violations, relPath, sf, node, rule, `${kind}() must scrub env via ${scrubberList}${suffix}.`)
      }
    } else if (ts.isNewExpression(node)) {
      const worker = resolveBoundMember(node.expression, node, workerBindings, WORKER_SPECS, WORKER_NAMES)
      const envExpr = extractObjectProp(node.arguments?.[1], node, "env")
      if (worker && !exprUsesScrubber(envExpr, node, sf, allowedScrubbers, options.requireRedactPatterns)) {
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
    const val = prop ? unwrap(prop) : undefined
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

const isSetTimeoutCallee = (expr: ts.Expression): boolean =>
  isIdent(expr, "setTimeout")
  || isMemberExpr(expr, "globalThis", "setTimeout")
  || isMemberExpr(expr, "global", "setTimeout")

function evalConstNumber(expr: ts.Expression, fromNode: ts.Node, depth = 0): number | null {
  if (depth > 5) return null
  const u = unwrap(expr)
  if (ts.isNumericLiteral(u)) return Number(u.text)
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
    const init = findLocalBinding(fromNode, u.text)?.expr
    return init ? evalConstNumber(init, fromNode, depth + 1) : null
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
  const init = ts.isIdentifier(u) ? findLocalBinding(fromNode, u.text)?.expr : undefined
  return init ? isClampedDelay(init, fromNode, depth + 1) : false
}

function findUnclampedArithRisk(expr: ts.Expression, fromNode: ts.Node, sf: ts.SourceFile, depth = 0): string | null {
  if (depth > 3) return null
  const u = unwrap(expr)
  if (isClampedDelay(u, fromNode, depth)) return null
  if (ts.isIdentifier(u)) {
    const init = findLocalBinding(fromNode, u.text)?.expr
    return init ? findUnclampedArithRisk(init, fromNode, sf, depth + 1) : null
  }
  let risk: string | null = null
  walkAst(u, (n) => {
    if (risk || (ts.isCallExpression(n) && isClampedDelay(n, fromNode, depth + 1))) return false
    if (ts.isExpression(n)) {
      const c = evalConstNumber(n, fromNode, depth + 1)
      if (c !== null && c > MAX_SAFE_TIMEOUT_MS) {
        risk = `unclamped constant > ${MAX_SAFE_TIMEOUT_MS}ms (${n.getText(sf)})`
        return false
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
  if (depth > 3) return false
  const u = unwrap(expr)
  if (isClampedDelay(u, fromNode, depth)) return false
  if (
    ts.isPropertyAccessExpression(u)
    && LONG_DELAY_PROP_RE.test(u.name.text)
    && /\b(?:config|opts|options|host|record|this)\b/.test(u.expression.getText(sf))
  ) return true
  const init = ts.isIdentifier(u) ? findLocalBinding(fromNode, u.text)?.expr : undefined
  return init ? isConfigLongDelay(init, fromNode, sf, depth + 1) : false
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
      const uDelay = unwrap(delay)
      const candidates = ts.isIdentifier(uDelay) ? [delay, ...collectAssignedExprs(node, uDelay.text)] : [delay]
      const arith = candidates.map((c) => findUnclampedArithRisk(c, node, sf)).find(Boolean)
      const isConfigProp = candidates.some((c) => isConfigLongDelay(c, node, sf))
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

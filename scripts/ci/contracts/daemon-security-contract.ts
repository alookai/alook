import ts from "typescript"
import {
  canonicalCallee,
  collectImportAliases,
  lineOf,
  propName,
  scriptKindFor,
  unwrap,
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
  out: DaemonSecurityViolation[],
  file: string,
  sf: ts.SourceFile,
  node: ts.Node | null,
  rule: DaemonSecurityRule,
  detail: string,
) => out.push({ file, line: node ? lineOf(sf, node) : 1, rule, detail })

const calleeName = (expr: ts.Expression): string | null => {
  const u = unwrap(expr)
  return ts.isIdentifier(u) ? u.text : ts.isPropertyAccessExpression(u) ? u.name.text : null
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
      && ts.isIdentifier(node.name)
      && node.name.text === targetName
      && node.initializer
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

function findLocalBinding(
  fromNode: ts.Node,
  name: string,
  dynSpecs?: ReadonlySet<string>,
): { expr?: ts.Expression; imported?: string } | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (let i = cur.statements.length - 1; i >= 0; i -= 1) {
      const stmt = cur.statements[i]!
      if (stmt.pos >= fromNode.pos || !ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return decl.initializer ? { expr: unwrap(decl.initializer) } : {}
        }
        if (
          ts.isObjectBindingPattern(decl.name)
          && decl.initializer
          && dynSpecs
          && isModuleLoad(decl.initializer, dynSpecs)
        ) {
          for (const el of decl.name.elements) {
            if (ts.isIdentifier(el.name) && el.name.text === name) {
              const orig = el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : el.name.text
              return { imported: orig }
            }
          }
        }
      }
    }
  }
  return undefined
}

interface ModuleBindings {
  direct: Map<string, string>
  namespaces: Set<string>
}

function collectModuleBindings(
  sf: ts.SourceFile,
  specs: ReadonlySet<string>,
  filterNames?: ReadonlySet<string>,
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
        if (!filterNames || filterNames.has(orig)) direct.set(el.name.text, orig)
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
    const local = findLocalBinding(fromNode, u.text, specs)
    if (local?.imported) return allow(local.imported)
    if (local?.expr) {
      return resolveBoundMember(local.expr, fromNode, bindings, specs, allowed, allowPromisesSubprop, depth + 1)
    }
    return bindings.direct.get(u.text) ?? null
  }
  if (ts.isPropertyAccessExpression(u)) {
    let base = unwrap(u.expression)
    if (allowPromisesSubprop && ts.isPropertyAccessExpression(base) && base.name.text === "promises") {
      base = unwrap(base.expression)
    }
    const localBase = ts.isIdentifier(base) ? findLocalBinding(fromNode, base.text, specs)?.expr : undefined
    const isNs = isModuleLoad(base, specs)
      || (ts.isIdentifier(base) && bindings.namespaces.has(base.text))
      || Boolean(localBase && isModuleLoad(localBase, specs))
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
    const botCalls = findCallNodes(handlerFn, new Set(["isAllowedRemoteBot"]), aliases)
    const peerCalls = findCallNodes(handlerFn, new Set(["isAllowedPeerMachine"]), aliases)
    const earliest = findCallNodes(handlerFn, decryptCallsSet, aliases)[0]?.getStart()
    if (!botCalls[0]) pushV(violations, relPath, sf, handlerFn, rule, "Missing isAllowedRemoteBot guard.")
    if (!peerCalls[0]) pushV(violations, relPath, sf, handlerFn, rule, "Missing isAllowedPeerMachine guard.")
    if (earliest !== undefined && botCalls[0] && botCalls[0].getStart() > earliest) {
      pushV(violations, relPath, sf, handlerFn, rule, "isAllowedRemoteBot must run BEFORE tunnel decryption.")
    }
    if (earliest !== undefined && peerCalls[0] && peerCalls[0].getStart() > earliest) {
      pushV(violations, relPath, sf, handlerFn, rule, "isAllowedPeerMachine must run BEFORE tunnel decryption.")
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
    let cb: ts.SignatureDeclaration | null = null
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if (ts.isFunctionLike(cur)) {
        cb = cur
        break
      }
    }
    if (!cb) return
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
  let hasNoFollow = false
  let hasOpen = false
  let hasLoopRead = false
  let hasMaxBytes = false
  const inspect = (node: ts.Node, inLoop: boolean) => {
    if (ts.isIdentifier(node) && node.text === "O_NOFOLLOW") hasNoFollow = true
    if (ts.isPropertyAccessExpression(node) && node.name.text === "O_NOFOLLOW") hasNoFollow = true
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "open") hasOpen = true
      if (inLoop && node.expression.name.text === "read") hasLoopRead = true
    }
    if (inLoop && ts.isBinaryExpression(node) && node.getText(sf).includes("maxBytes")) hasMaxBytes = true
    const next = inLoop || ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)
    ts.forEachChild(node, (c) => inspect(c, next))
  }
  inspect(readFn, false)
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

function openCallChecksFstatIsFile(openCall: ts.CallExpression, sf: ts.SourceFile): boolean {
  const fdVar = assignedVarName(openCall)
  if (!fdVar) return false
  let scope: ts.Node = sf
  for (let p: ts.Node | undefined = openCall.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) {
      scope = p
      break
    }
  }
  let reassignedAt = Number.POSITIVE_INFINITY
  walkAst(scope, (n) => {
    const start = n.getStart(sf)
    if (
      start > openCall.end
      && ts.isBinaryExpression(n)
      && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(unwrap(n.left))
      && (unwrap(n.left) as ts.Identifier).text === fdVar
    ) {
      reassignedAt = Math.min(reassignedAt, start)
    }
  })
  const fstatVars = new Map<string, number>()
  const isFileRecvs: Array<{ recv: ts.Expression; pos: number }> = []
  let directOk = false
  walkAst(scope, (n) => {
    if (directOk) return false
    if (!ts.isCallExpression(n)) return
    const start = n.getStart(sf)
    if (start <= openCall.end) return
    const name = calleeName(n.expression)
    if (
      start < reassignedAt
      && (name === "fstat" || name === "fstatSync")
      && n.arguments[0]
      && nodeMentionsIdent(n.arguments[0], fdVar)
    ) {
      let p: ts.Node = n
      while (p.parent && (ts.isAwaitExpression(p.parent) || ts.isParenthesizedExpression(p.parent))) p = p.parent
      if (
        p.parent
        && ts.isPropertyAccessExpression(p.parent)
        && p.parent.name.text === "isFile"
        && p.parent.parent
        && ts.isCallExpression(p.parent.parent)
        && p.parent.parent.expression === p.parent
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
  const bindings = collectModuleBindings(sf, FS_SPECS)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "triggers-nofollow-regular-file-io"

  walkAst(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    const method = resolveBoundMember(node.expression, node, bindings, FS_SPECS, undefined, true)
    if (method && UNSAFE_TRIGGER_FS.has(method)) {
      pushV(violations, relPath, sf, node, rule, `Raw fs.${method}() is forbidden in triggers/.`)
    } else if (method && OPEN_FS.has(method)) {
      if (!exprMentionsFlag(node.arguments[1], node, "O_NOFOLLOW") || !openCallChecksFstatIsFile(node, sf)) {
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
  const bindings = collectModuleBindings(sf, FS_SPECS)
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "triggers-nofollow-regular-file-io"

  for (const fnName of expectedFns) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn) {
      pushV(violations, relPath, sf, null, rule, `Expected ${fnName} in ${relPath}.`)
      continue
    }
    const calls: Array<{ name: string; node: ts.CallExpression; inLoop: boolean }> = []
    const walk = (n: ts.Node, inLoop: boolean) => {
      if (ts.isCallExpression(n)) {
        const name = calleeName(n.expression)
        if (name) calls.push({ name, node: n, inLoop })
      }
      const next = inLoop || ts.isWhileStatement(n) || ts.isForStatement(n) || ts.isDoStatement(n)
      ts.forEachChild(n, (c) => walk(c, next))
    }
    walk(fn, false)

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
      && openCallChecksFstatIsFile(c.node, sf),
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

function exprUsesScrubber(
  expr: ts.Expression | undefined,
  fromNode: ts.Node,
  allowed: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const name = calleeName(u.expression)
    return Boolean(name && allowed.has(name))
  }
  return ts.isIdentifier(u)
    ? exprUsesScrubber(findLocalBinding(fromNode, u.text)?.expr, fromNode, allowed, depth + 1)
    : false
}

function extractEnvProp(optsArg: ts.Expression | undefined, callNode: ts.Node): ts.Expression | undefined {
  const raw = optsArg ? unwrap(optsArg) : undefined
  const obj = raw && ts.isObjectLiteralExpression(raw)
    ? raw
    : raw && ts.isIdentifier(raw)
      ? (() => {
          const init = findLocalBinding(callNode, raw.text)?.expr
          return init && ts.isObjectLiteralExpression(init) ? init : undefined
        })()
      : undefined
  let envExpr: ts.Expression | undefined
  for (const prop of obj?.properties ?? []) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name)
      envExpr = name === "env" ? prop.initializer : name === undefined ? undefined : envExpr
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") {
      envExpr = prop.name
    } else if (ts.isSpreadAssignment(prop)) {
      envExpr = undefined
    }
  }
  return envExpr
}

export function inspectUserRunnerEnvScrub(
  relPath: string,
  source: string,
  allowedScrubbers: ReadonlySet<string>,
): DaemonSecurityViolation[] {
  const sf = parseSource(relPath, source)
  const childBindings = collectModuleBindings(sf, CHILD_SPECS, CHILD_METHODS)
  const workerBindings = collectModuleBindings(sf, WORKER_SPECS, WORKER_NAMES)
  const allowedSpawnKinds = new Set([...CHILD_METHODS, "spawnAgentProcess"])
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue
    const named = stmt.importClause?.namedBindings
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        const orig = el.propertyName?.text ?? el.name.text
        if (!el.isTypeOnly && orig === "spawnAgentProcess") childBindings.direct.set(el.name.text, "spawnAgentProcess")
      }
    }
  }
  const violations: DaemonSecurityViolation[] = []
  const rule: DaemonSecurityRule = "user-runner-strict-env-scrub"
  const scrubberList = [...allowedScrubbers].join(" / ")

  walkAst(sf, (node) => {
    if (ts.isCallExpression(node)) {
      const kind = resolveBoundMember(node.expression, node, childBindings, CHILD_SPECS, allowedSpawnKinds)
      if (!kind) return
      const optsArg = kind === "exec" || kind === "execSync"
        ? node.arguments[1]
        : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
      if (!exprUsesScrubber(extractEnvProp(optsArg, node), node, allowedScrubbers)) {
        pushV(violations, relPath, sf, node, rule, `${kind}() must scrub env via ${scrubberList}.`)
      }
    } else if (ts.isNewExpression(node)) {
      const worker = resolveBoundMember(node.expression, node, workerBindings, WORKER_SPECS, WORKER_NAMES)
      if (worker && !exprUsesScrubber(extractEnvProp(node.arguments?.[1], node), node, allowedScrubbers)) {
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
    const opts = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
    let hasEffectiveAlookRedact = false
    if (opts && ts.isObjectLiteralExpression(opts)) {
      for (const prop of opts.properties) {
        if (ts.isPropertyAssignment(prop) && propName(prop.name) === "redactEnvPatterns") {
          const val = unwrap(prop.initializer)
          hasEffectiveAlookRedact = ts.isArrayLiteralExpression(val)
            && val.elements.some((el) => ts.isRegularExpressionLiteral(el) && el.text.toUpperCase().includes("ALOOK_"))
        } else if (ts.isSpreadAssignment(prop)) {
          hasEffectiveAlookRedact = false
        }
      }
    }
    if (!hasEffectiveAlookRedact) {
      pushV(
        violations, relPath, sf, node, rule,
        "createComputerDriver() must set redactEnvPatterns after ...overrides.",
      )
    }
  })
  if (!foundCall) pushV(violations, relPath, sf, null, rule, `Expected createComputerDriver() in ${relPath}.`)
  return violations
}

// ---------------------------------------------------------------------------
// Rule C: setTimeout 32-bit overflow guard (MAX_TIMEOUT_MS = 2_147_483_647)
// ---------------------------------------------------------------------------

const LONG_DELAY_PROP_RE = /(?:interval|retention|ttl|lifetime|expiry|inactivity|schedule|delay|sleep|idle)/i

function isSetTimeoutCallee(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isIdentifier(u) && u.text === "setTimeout") return true
  if (ts.isPropertyAccessExpression(u) && u.name.text === "setTimeout") {
    const base = unwrap(u.expression)
    return ts.isIdentifier(base) && (base.text === "globalThis" || base.text === "global")
  }
  return false
}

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
    const op = u.operatorToken.kind
    if (op === ts.SyntaxKind.AsteriskToken) return l * r
    if (op === ts.SyntaxKind.PlusToken) return l + r
    if (op === ts.SyntaxKind.MinusToken) return l - r
    if (op === ts.SyntaxKind.SlashToken) return r !== 0 ? l / r : null
    if (op === ts.SyntaxKind.AsteriskAsteriskToken) return l ** r
    return null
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
    const callee = unwrap(u.expression)
    if (ts.isIdentifier(callee) && callee.text === "clampTimeoutMs") return true
    if (
      ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(unwrap(callee.expression))
      && (unwrap(callee.expression) as ts.Identifier).text === "Math"
      && callee.name.text === "min"
    ) {
      return u.arguments.some((arg) => {
        const a = unwrap(arg)
        const c = evalConstNumber(a, fromNode, depth + 1)
        return (c !== null && c >= 0 && c <= MAX_SAFE_TIMEOUT_MS)
          || (ts.isIdentifier(a) && a.text === "MAX_TIMEOUT_MS")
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
    } else if (
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
      && ts.isIdentifier(unwrap(n.expression.expression))
      && (unwrap(n.expression.expression) as ts.Identifier).text === "Math"
      && n.expression.name.text === "pow"
    ) {
      risk = "unclamped Math.pow() delay"
    }
    return risk ? false : undefined
  })
  return risk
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
      const uDelay = unwrap(delay)
      const isConfigProp = ts.isPropertyAccessExpression(uDelay)
        && LONG_DELAY_PROP_RE.test(uDelay.name.text)
        && /\b(?:config|opts|options|host|record|this)\b/.test(uDelay.expression.getText(sf))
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

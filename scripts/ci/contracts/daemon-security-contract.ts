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

export interface DaemonSecurityViolation {
  file: string
  line: number
  rule:
    | "tunnel-req-fail-closed-auth"
    | "daemon-bot-sync-no-literal-true-fallback"
    | "email-header-no-naive-semicolon-split"
    | "remote-transfer-bounded-nofollow-read"
    | "triggers-nofollow-regular-file-io"
    | "user-runner-strict-env-scrub"
    | "settimeout-32bit-overflow-guard"
  detail: string
}

export function findFunctionByName(sf: ts.SourceFile, targetName: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isFunctionDeclaration(node) && node.name?.text === targetName) {
      found = node
      return
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === targetName
      && node.initializer
    ) {
      const init = unwrap(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        found = init
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function findCallNodes(
  root: ts.Node,
  targetNames: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string>,
): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = canonicalCallee(node.expression, aliases)
      if (name && targetNames.has(name)) calls.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return calls.sort((a, b) => a.getStart() - b.getStart())
}

function objectExprWiresProperty(expr: ts.Expression, targetProp: string): boolean {
  const inner = unwrap(expr)
  if (ts.isObjectLiteralExpression(inner)) {
    for (const prop of inner.properties) {
      if ((ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) && propName(prop.name) === targetProp) {
        return true
      }
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetProp) return true
      if (ts.isSpreadAssignment(prop) && objectExprWiresProperty(prop.expression, targetProp)) return true
    }
    return false
  }
  if (ts.isConditionalExpression(inner)) {
    return objectExprWiresProperty(inner.whenTrue, targetProp)
      || objectExprWiresProperty(inner.whenFalse, targetProp)
  }
  if (ts.isBinaryExpression(inner)) {
    return objectExprWiresProperty(inner.left, targetProp)
      || objectExprWiresProperty(inner.right, targetProp)
  }
  return false
}

export function inspectTunnelReqAuth(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const aliases = collectImportAliases(sf)
  const violations: DaemonSecurityViolation[] = []
  const decryptOrExecCalls = new Set(["openTunnelReq", "openAndSealTunnel", "executeComputerPayload"])

  const handlerFn = findFunctionByName(sf, "handleRemoteComputerTunnelReq")
  if (handlerFn) {
    const remoteBotCalls = findCallNodes(handlerFn, new Set(["isAllowedRemoteBot"]), aliases)
    const peerMachineCalls = findCallNodes(handlerFn, new Set(["isAllowedPeerMachine"]), aliases)
    const decryptCalls = findCallNodes(handlerFn, decryptOrExecCalls, aliases)

    if (remoteBotCalls.length === 0) {
      violations.push({
        file: relPath,
        line: lineOf(sf, handlerFn),
        rule: "tunnel-req-fail-closed-auth",
        detail: "handleRemoteComputerTunnelReq must call isAllowedRemoteBot before decrypting or executing.",
      })
    }
    if (peerMachineCalls.length === 0) {
      violations.push({
        file: relPath,
        line: lineOf(sf, handlerFn),
        rule: "tunnel-req-fail-closed-auth",
        detail: "handleRemoteComputerTunnelReq must call isAllowedPeerMachine before decrypting or executing.",
      })
    }
    if (decryptCalls.length > 0) {
      const earliestDecrypt = decryptCalls[0]!.getStart()
      if (remoteBotCalls.length > 0 && remoteBotCalls[0]!.getStart() > earliestDecrypt) {
        violations.push({
          file: relPath,
          line: lineOf(sf, handlerFn),
          rule: "tunnel-req-fail-closed-auth",
          detail: "isAllowedRemoteBot must run strictly BEFORE openTunnelReq / openAndSealTunnel / execution.",
        })
      }
      if (peerMachineCalls.length > 0 && peerMachineCalls[0]!.getStart() > earliestDecrypt) {
        violations.push({
          file: relPath,
          line: lineOf(sf, handlerFn),
          rule: "tunnel-req-fail-closed-auth",
          detail: "isAllowedPeerMachine must run strictly BEFORE openTunnelReq / openAndSealTunnel / execution.",
        })
      }
    }

    const checkFallback = (node: ts.Node) => {
      if (ts.isConditionalExpression(node)) {
        const condText = node.condition.getText(sf)
        if (
          (condText.includes("isAllowedRemoteBot") || condText.includes("isAllowedPeerMachine"))
          && unwrap(node.whenFalse).kind === ts.SyntaxKind.TrueKeyword
        ) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "tunnel-req-fail-closed-auth",
            detail: "Tunnel auth guard must fail closed (never fall back to literal true).",
          })
        }
      }
      if (
        ts.isBinaryExpression(node)
        && (
          node.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        )
        && unwrap(node.right).kind === ts.SyntaxKind.TrueKeyword
      ) {
        const leftText = node.left.getText(sf)
        if (leftText.includes("isAllowedRemoteBot") || leftText.includes("isAllowedPeerMachine")) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "tunnel-req-fail-closed-auth",
            detail: "Tunnel auth guard must fail closed (never use || true or ?? true).",
          })
        }
      }
      ts.forEachChild(node, checkFallback)
    }
    checkFallback(handlerFn)
  }

  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) && node.text === "machine:tunnel_req") {
      let enclosingCb: ts.FunctionLikeDeclaration | null = null
      for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
        if (ts.isFunctionLike(cur)) {
          enclosingCb = cur
          break
        }
      }
      if (enclosingCb) {
        const delegatedCalls = findCallNodes(enclosingCb, new Set(["handleRemoteComputerTunnelReq"]), aliases)
        const directDecryptCalls = findCallNodes(enclosingCb, decryptOrExecCalls, aliases)
        if (directDecryptCalls.length > 0) {
          const botCalls = findCallNodes(enclosingCb, new Set(["isAllowedRemoteBot"]), aliases)
          const peerCalls = findCallNodes(enclosingCb, new Set(["isAllowedPeerMachine"]), aliases)
          const earliestDecrypt = directDecryptCalls[0]!.getStart()
          if (
            botCalls.length === 0
            || peerCalls.length === 0
            || botCalls[0]!.getStart() > earliestDecrypt
            || peerCalls[0]!.getStart() > earliestDecrypt
          ) {
            violations.push({
              file: relPath,
              line: lineOf(sf, node),
              rule: "tunnel-req-fail-closed-auth",
              detail: "machine:tunnel_req handler must call isAllowedRemoteBot + isAllowedPeerMachine before decrypt.",
            })
          }
        } else {
          for (const call of delegatedCalls) {
            const depsArg = call.arguments[1]
            const wiresBot = Boolean(depsArg && objectExprWiresProperty(depsArg, "isAllowedRemoteBot"))
            const wiresPeer = Boolean(depsArg && objectExprWiresProperty(depsArg, "isAllowedPeerMachine"))
            if (!wiresBot || !wiresPeer) {
              violations.push({
                file: relPath,
                line: lineOf(sf, call),
                rule: "tunnel-req-fail-closed-auth",
                detail: "machine:tunnel_req handler must wire isAllowedRemoteBot and isAllowedPeerMachine.",
              })
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function isGuardedByReadyAndAllowlistCacheHit(
  returnNode: ts.ReturnStatement,
  fnRoot: ts.Node,
  sf: ts.SourceFile,
): boolean {
  for (let cur: ts.Node | undefined = returnNode.parent; cur && cur !== fnRoot; cur = cur.parent) {
    if (ts.isIfStatement(cur)) {
      const inThenBranch = returnNode.pos >= cur.thenStatement.pos && returnNode.end <= cur.thenStatement.end
      if (inThenBranch) {
        const condText = cur.expression.getText(sf)
        const checksReady = /(?:remoteBotAuthReady|peerMachineAuthReady)/.test(condText)
          && !/!\s*(?:remoteBotAuthReady|peerMachineAuthReady)/.test(condText)
        const checksSetHit = /(?:allowedRemoteBotIds|allowedPeerMachineIds)\.has\s*\(/.test(condText)
        if (checksReady && checksSetHit) return true
      }
    }
  }
  return false
}

export function inspectDaemonBotSyncFailClosed(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []

  const checkReturnedExpression = (
    fnName: string,
    exprNode: ts.Expression,
    guardContext: ts.ReturnStatement | null,
    fn: ts.FunctionLikeDeclaration,
  ) => {
    const expr = unwrap(exprNode)
    if (expr.kind === ts.SyntaxKind.TrueKeyword) {
      if (!guardContext || !isGuardedByReadyAndAllowlistCacheHit(guardContext, fn, sf)) {
        violations.push({
          file: relPath,
          line: lineOf(sf, guardContext ?? expr),
          rule: "daemon-bot-sync-no-literal-true-fallback",
          detail: `${fnName} must never return literal true outside a verified ready+allowlist cache hit.`,
        })
      }
      return
    }
    const scanFallbackTrue = (sub: ts.Node) => {
      if (ts.isFunctionLike(sub)) return
      if (sub.kind === ts.SyntaxKind.TrueKeyword) {
        violations.push({
          file: relPath,
          line: lineOf(sf, sub),
          rule: "daemon-bot-sync-no-literal-true-fallback",
          detail: `${fnName} return expression contains literal true fallback on unready/cold-start path.`,
        })
      }
      ts.forEachChild(sub, scanFallbackTrue)
    }
    scanFallbackTrue(expr)
  }

  for (const fnName of ["isAllowedRemoteBot", "isAllowedPeerMachine"] as const) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn || !fn.body) {
      violations.push({
        file: relPath,
        line: 1,
        rule: "daemon-bot-sync-no-literal-true-fallback",
        detail: `Expected ${fnName} declaration in ${relPath}.`,
      })
      continue
    }
    if (!ts.isBlock(fn.body)) {
      checkReturnedExpression(fnName, fn.body, null, fn)
      continue
    }
    const inspectReturn = (node: ts.Node) => {
      if (node !== fn && ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) {
        checkReturnedExpression(fnName, node.expression, node, fn)
      }
      ts.forEachChild(node, inspectReturn)
    }
    inspectReturn(fn.body)
  }

  return violations
}

export function inspectEmailHeaderSemicolonSplit(relPath: string, source: string): DaemonSecurityViolation[] {
  if (!source.includes(".split(")) return []
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "split"
      && node.arguments.length >= 1
    ) {
      const sepArg = unwrap(node.arguments[0]!)
      const isSemicolonString = ts.isStringLiteralLike(sepArg) && sepArg.text === ";"
      const isSemicolonRegex = ts.isRegularExpressionLiteral(sepArg) && sepArg.text.includes(";")
      if (isSemicolonString || isSemicolonRegex) {
        const limitArg = node.arguments[1] ? unwrap(node.arguments[1]!) : null
        const isLeadingTokenOnly =
          isSemicolonString && limitArg !== null && ts.isNumericLiteral(limitArg) && Number(limitArg.text) === 1
        if (!isLeadingTokenOnly) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "email-header-no-naive-semicolon-split",
            detail: 'Naive .split(";") breaks on quoted semicolons; use splitOutsideQuotes(..., ";").',
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

export function inspectRemoteTransferFileRead(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []

  const checkReadFile = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expr = unwrap(node.expression)
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : null
      if (name === "readFile" || name === "readFileSync") {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "remote-transfer-bounded-nofollow-read",
          detail: `Unbounded ${name}() is forbidden in remote-transfer.ts; use open(..., O_NOFOLLOW) + bounded chunks.`,
        })
      }
    }
    ts.forEachChild(node, checkReadFile)
  }
  checkReadFile(sf)

  const readFn = findFunctionByName(sf, "readBinaryFileForTransfer")
  if (!readFn) {
    violations.push({
      file: relPath,
      line: 1,
      rule: "remote-transfer-bounded-nofollow-read",
      detail: "Expected readBinaryFileForTransfer in remote-transfer.ts.",
    })
    return violations
  }

  let hasNoFollow = false
  let hasOpenCall = false
  let hasLoopChunkRead = false
  let hasMaxBytesGuardInLoop = false

  const inspectReadFn = (node: ts.Node, inLoop: boolean) => {
    if ((ts.isPropertyAccessExpression(node) && node.name.text === "O_NOFOLLOW")
      || (ts.isIdentifier(node) && node.text === "O_NOFOLLOW")) {
      hasNoFollow = true
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "open") hasOpenCall = true
      if (inLoop && node.expression.name.text === "read") hasLoopChunkRead = true
    }
    if (inLoop && ts.isBinaryExpression(node) && node.getText(sf).includes("maxBytes")) {
      hasMaxBytesGuardInLoop = true
    }
    const nextInLoop =
      inLoop || ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)
    ts.forEachChild(node, (child) => inspectReadFn(child, nextInLoop))
  }
  inspectReadFn(readFn, false)

  if (!hasNoFollow || !hasOpenCall) {
    violations.push({
      file: relPath,
      line: lineOf(sf, readFn),
      rule: "remote-transfer-bounded-nofollow-read",
      detail: "readBinaryFileForTransfer must open files with O_NOFOLLOW via fs.promises.open.",
    })
  }
  if (!hasLoopChunkRead || !hasMaxBytesGuardInLoop) {
    violations.push({
      file: relPath,
      line: lineOf(sf, readFn),
      rule: "remote-transfer-bounded-nofollow-read",
      detail: "readBinaryFileForTransfer must read in bounded chunks inside a loop enforcing maxBytes.",
    })
  }
  return violations
}


export {
  inspectComputerDriverFactoryRedaction,
  inspectPrivateFileHelpers,
  inspectSetTimeoutOverflowGuard,
  inspectTriggersRegularFileIo,
  inspectUserRunnerEnvScrub,
} from "./daemon-security-runtime-rules"

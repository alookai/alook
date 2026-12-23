import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const PROXY_LOCAL_COMPUTER_PATH = "src/daemon/src/credentials/proxy-local-computer.ts"
const DAEMON_WS_HANDLERS_PATH = "src/daemon/src/daemon/daemon-ws-handlers.ts"
const DAEMON_BOT_SYNC_PATH = "src/daemon/src/daemon/daemon-bot-sync.ts"
const REMOTE_TRANSFER_PATH = "src/daemon/src/credentials/remote-transfer.ts"
const EMAIL_ROOT = "src/daemon/src/im/email"

export interface DaemonSecurityViolation {
  file: string
  line: number
  rule:
    | "tunnel-req-fail-closed-auth"
    | "daemon-bot-sync-no-literal-true-fallback"
    | "email-header-no-naive-semicolon-split"
    | "remote-transfer-bounded-nofollow-read"
  detail: string
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function findFunctionByName(sf: ts.SourceFile, targetName: string): ts.FunctionLikeDeclaration | null {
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

function findCallPositions(root: ts.Node, targetNames: ReadonlySet<string>): number[] {
  const positions: number[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expr = unwrap(node.expression)
      const name = ts.isIdentifier(expr)
        ? expr.text
        : ts.isPropertyAccessExpression(expr)
          ? expr.name.text
          : null
      if (name && targetNames.has(name)) {
        positions.push(node.getStart())
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return positions.sort((a, b) => a - b)
}

export function inspectTunnelReqAuth(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []
  const decryptOrExecCalls = new Set(["openTunnelReq", "openAndSealTunnel", "executeComputerPayload"])

  const handlerFn = findFunctionByName(sf, "handleRemoteComputerTunnelReq")
  if (handlerFn) {
    const remoteBotCalls = findCallPositions(handlerFn, new Set(["isAllowedRemoteBot"]))
    const peerMachineCalls = findCallPositions(handlerFn, new Set(["isAllowedPeerMachine"]))
    const decryptCalls = findCallPositions(handlerFn, decryptOrExecCalls)

    if (remoteBotCalls.length === 0) {
      violations.push({
        file: relPath,
        line: lineOf(sf, handlerFn),
        rule: "tunnel-req-fail-closed-auth",
        detail: "handleRemoteComputerTunnelReq must call isAllowedRemoteBot before decrypting or executing tunnel requests.",
      })
    }
    if (peerMachineCalls.length === 0) {
      violations.push({
        file: relPath,
        line: lineOf(sf, handlerFn),
        rule: "tunnel-req-fail-closed-auth",
        detail: "handleRemoteComputerTunnelReq must call isAllowedPeerMachine before decrypting or executing tunnel requests.",
      })
    }
    if (decryptCalls.length > 0) {
      const earliestDecrypt = decryptCalls[0]!
      if (remoteBotCalls.length > 0 && remoteBotCalls[0]! > earliestDecrypt) {
        violations.push({
          file: relPath,
          line: lineOf(sf, handlerFn),
          rule: "tunnel-req-fail-closed-auth",
          detail: "isAllowedRemoteBot must run strictly BEFORE openTunnelReq / openAndSealTunnel / execution.",
        })
      }
      if (peerMachineCalls.length > 0 && peerMachineCalls[0]! > earliestDecrypt) {
        violations.push({
          file: relPath,
          line: lineOf(sf, handlerFn),
          rule: "tunnel-req-fail-closed-auth",
          detail: "isAllowedPeerMachine must run strictly BEFORE openTunnelReq / openAndSealTunnel / execution.",
        })
      }
    }

    // Fail-closed check: neither auth guard may fall back to literal `true` when dep is missing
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
      ts.forEachChild(node, checkFallback)
    }
    checkFallback(handlerFn)
  }

  // Also check any `machine:tunnel_req` command dispatcher in the file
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
        const text = enclosingCb.getText(sf)
        const delegatesToHandler = text.includes("handleRemoteComputerTunnelReq")
        const callsDecryptDirectly = findCallPositions(enclosingCb, decryptOrExecCalls).length > 0
        if (callsDecryptDirectly) {
          const botCalls = findCallPositions(enclosingCb, new Set(["isAllowedRemoteBot"]))
          const peerCalls = findCallPositions(enclosingCb, new Set(["isAllowedPeerMachine"]))
          const earliestDecrypt = findCallPositions(enclosingCb, decryptOrExecCalls)[0]!
          if (botCalls.length === 0 || peerCalls.length === 0 || botCalls[0]! > earliestDecrypt || peerCalls[0]! > earliestDecrypt) {
            violations.push({
              file: relPath,
              line: lineOf(sf, node),
              rule: "tunnel-req-fail-closed-auth",
              detail: 'machine:tunnel_req handler must enforce both isAllowedRemoteBot and isAllowedPeerMachine before decryption/execution.',
            })
          }
        } else if (delegatesToHandler) {
          if (!text.includes("isAllowedRemoteBot") || !text.includes("isAllowedPeerMachine")) {
            violations.push({
              file: relPath,
              line: lineOf(sf, node),
              rule: "tunnel-req-fail-closed-auth",
              detail: 'machine:tunnel_req handler must wire both isAllowedRemoteBot and isAllowedPeerMachine into handleRemoteComputerTunnelReq.',
            })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return violations
}

function isGuardedByReadyAndAllowlistCacheHit(returnNode: ts.ReturnStatement, fnRoot: ts.Node, sf: ts.SourceFile): boolean {
  for (let cur: ts.Node | undefined = returnNode.parent; cur && cur !== fnRoot; cur = cur.parent) {
    if (ts.isIfStatement(cur)) {
      const inThenBranch =
        returnNode.pos >= cur.thenStatement.pos && returnNode.end <= cur.thenStatement.end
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

  for (const fnName of ["isAllowedRemoteBot", "isAllowedPeerMachine"] as const) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn) {
      violations.push({
        file: relPath,
        line: 1,
        rule: "daemon-bot-sync-no-literal-true-fallback",
        detail: `Expected ${fnName} declaration in ${relPath}.`,
      })
      continue
    }

    const inspectReturn = (node: ts.Node) => {
      if (node !== fn && ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) {
        const expr = unwrap(node.expression)
        if (expr.kind === ts.SyntaxKind.TrueKeyword) {
          if (!isGuardedByReadyAndAllowlistCacheHit(node, fn, sf)) {
            violations.push({
              file: relPath,
              line: lineOf(sf, node),
              rule: "daemon-bot-sync-no-literal-true-fallback",
              detail: `${fnName} must never return literal true outside a verified ready+allowlist cache hit.`,
            })
          }
        } else {
          // Check conditional/logical fallback returning literal true (e.g. `ready ? set.has(id) : true` or `set.has(id) || true`)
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
      }
      ts.forEachChild(node, inspectReturn)
    }
    inspectReturn(fn)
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
        // Extracting only the leading RFC 2045 media-type token via `ct.split(";", 1)[0]` is safe;
        // splitting semicolon-delimited header parameters/clauses must use quote-aware `splitOutsideQuotes`.
        const limitArg = node.arguments[1] ? unwrap(node.arguments[1]!) : null
        const isLeadingTokenOnly =
          isSemicolonString
          && limitArg !== null
          && ts.isNumericLiteral(limitArg)
          && Number(limitArg.text) === 1
        if (!isLeadingTokenOnly) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "email-header-no-naive-semicolon-split",
            detail: 'Naive .split(";") on RFC 5322 email header values breaks on quoted semicolons; use quote-aware splitOutsideQuotes(..., ";").',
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

  // Ban unbounded readFile / readFileSync anywhere in remote-transfer.ts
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
          detail: `Unbounded ${name}() is forbidden in remote-transfer.ts; use fs.promises.open(..., O_NOFOLLOW) with bounded chunk reads.`,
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
    if (ts.isPropertyAccessExpression(node) && node.name.text === "O_NOFOLLOW") {
      hasNoFollow = true
    }
    if (ts.isIdentifier(node) && node.text === "O_NOFOLLOW") {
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
      inLoop
      || ts.isWhileStatement(node)
      || ts.isForStatement(node)
      || ts.isDoStatement(node)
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

describe("daemon security contract (tunnel auth, fail-closed bot sync, RFC 5322 email parsing, bounded transfer reads)", () => {
  it("enforces fail-closed isAllowedRemoteBot + isAllowedPeerMachine before tunnel decryption across daemon handlers", () => {
    const proxySource = readFileSync(resolve(REPO_ROOT, PROXY_LOCAL_COMPUTER_PATH), "utf8")
    const wsSource = readFileSync(resolve(REPO_ROOT, DAEMON_WS_HANDLERS_PATH), "utf8")
    expect(inspectTunnelReqAuth(PROXY_LOCAL_COMPUTER_PATH, proxySource)).toEqual([])
    expect(inspectTunnelReqAuth(DAEMON_WS_HANDLERS_PATH, wsSource)).toEqual([])

    const allDaemonFiles = walkRepoFiles(
      REPO_ROOT,
      ["src/daemon/src"],
      (rel, name) => name.endsWith(".ts") && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts"),
    )
    const tunnelReqFiles = allDaemonFiles.filter((f) => f.source.includes("machine:tunnel_req"))
    expect(tunnelReqFiles.length).toBeGreaterThanOrEqual(1)
    const violations = tunnelReqFiles.flatMap((f) => inspectTunnelReqAuth(f.file, f.source))
    expect(violations).toEqual([])
  })

  it("verifies daemon-bot-sync isAllowedRemoteBot and isAllowedPeerMachine never return literal true on unready/cold-start fallback", () => {
    const source = readFileSync(resolve(REPO_ROOT, DAEMON_BOT_SYNC_PATH), "utf8")
    expect(inspectDaemonBotSyncFailClosed(DAEMON_BOT_SYNC_PATH, source)).toEqual([])
  })

  it("bans naive .split(';') on raw RFC 5322 email header values under src/daemon/src/im/email/**", () => {
    const emailFiles = walkRepoFiles(
      REPO_ROOT,
      [EMAIL_ROOT],
      (rel, name) => name.endsWith(".ts") && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts"),
    )
    expect(emailFiles.length).toBeGreaterThanOrEqual(4)
    const violations = emailFiles.flatMap((f) => inspectEmailHeaderSemicolonSplit(f.file, f.source))
    expect(violations).toEqual([])

    const mimeParser = emailFiles.find((f) => f.file.endsWith("/mime-parser.ts"))
    expect(mimeParser?.source).toContain("splitOutsideQuotes")
  })

  it("verifies remote-transfer.ts uses O_NOFOLLOW + bounded chunk reads instead of fs.promises.readFile", () => {
    const source = readFileSync(resolve(REPO_ROOT, REMOTE_TRANSFER_PATH), "utf8")
    expect(inspectRemoteTransferFileRead(REMOTE_TRANSFER_PATH, source)).toEqual([])
  })

  it("catches synthetic violations for every daemon security rule (positive & negative proof)", () => {
    // 1. Tunnel auth missing or ordered after decryption / failing open
    const badTunnelAfterDecrypt = `
      export async function handleRemoteComputerTunnelReq(cmd: any, deps: any) {
        const res = await openAndSealTunnel({ cmd })
        await deps.isAllowedRemoteBot(cmd.agentId)
        await deps.isAllowedPeerMachine(cmd.sourceMachineId)
        return res
      }
    `
    expect(
      inspectTunnelReqAuth("src/daemon/src/credentials/bad-tunnel.ts", badTunnelAfterDecrypt).map((v) => v.rule),
    ).toEqual(["tunnel-req-fail-closed-auth", "tunnel-req-fail-closed-auth"])

    const badTunnelFailOpen = `
      export async function handleRemoteComputerTunnelReq(cmd: any, deps: any) {
        const okBot = deps.isAllowedRemoteBot ? await deps.isAllowedRemoteBot(cmd.agentId) : true
        const okPeer = deps.isAllowedPeerMachine ? await deps.isAllowedPeerMachine(cmd.sourceMachineId) : false
        if (!okBot || !okPeer) return null
        return openAndSealTunnel({ cmd })
      }
    `
    expect(
      inspectTunnelReqAuth("src/daemon/src/credentials/bad-fail-open.ts", badTunnelFailOpen).map((v) => v.rule),
    ).toEqual(["tunnel-req-fail-closed-auth"])

    // 2. Cold-start / unready literal true fallback in daemon-bot-sync
    const badBotSync = `
      async function isAllowedRemoteBot(agentId: string): Promise<boolean> {
        if (!remoteBotAuthReady) return true
        return allowedRemoteBotIds.has(agentId)
      }
      async function isAllowedPeerMachine(machineId: string): Promise<boolean> {
        return peerMachineAuthReady ? allowedPeerMachineIds.has(machineId) : true
      }
    `
    expect(
      inspectDaemonBotSyncFailClosed("src/daemon/src/daemon/bad-sync.ts", badBotSync).map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 3, rule: "daemon-bot-sync-no-literal-true-fallback" },
      { line: 7, rule: "daemon-bot-sync-no-literal-true-fallback" },
    ])

    const okBotSync = `
      async function isAllowedRemoteBot(agentId: string): Promise<boolean> {
        if (!agentId) return false
        if (remoteBotAuthReady && allowedRemoteBotIds.has(agentId)) return true
        return remoteBotAuthReady && allowedRemoteBotIds.has(agentId)
      }
      async function isAllowedPeerMachine(machineId: string): Promise<boolean> {
        if (!machineId) return false
        if (peerMachineAuthReady && allowedPeerMachineIds.has(machineId)) return true
        return peerMachineAuthReady && allowedPeerMachineIds.has(machineId)
      }
    `
    expect(inspectDaemonBotSyncFailClosed("src/daemon/src/daemon/ok-sync.ts", okBotSync)).toEqual([])

    // 3. Naive semicolon split in email parser
    const badEmail = `
      function parseAuth(raw: string) {
        const a = raw.split(";")
        const b = raw.split(/;\\s*/)
        return [a, b]
      }
    `
    expect(
      inspectEmailHeaderSemicolonSplit("src/daemon/src/im/email/bad.ts", badEmail).map((v) => ({ line: v.line, rule: v.rule })),
    ).toEqual([
      { line: 3, rule: "email-header-no-naive-semicolon-split" },
      { line: 4, rule: "email-header-no-naive-semicolon-split" },
    ])

    const okEmail = `
      function parseAuth(ct: string, raw: string) {
        const mimeType = ct.split(";", 1)[0]
        const parts = splitOutsideQuotes(raw, ";")
        return [mimeType, parts]
      }
    `
    expect(inspectEmailHeaderSemicolonSplit("src/daemon/src/im/email/ok.ts", okEmail)).toEqual([])

    // 4. Unbounded fs.promises.readFile or missing O_NOFOLLOW in remote-transfer
    const badTransfer = `
      import * as fs from "node:fs"
      export async function readBinaryFileForTransfer(p: string, maxBytes: number) {
        const bytes = await fs.promises.readFile(p)
        if (bytes.byteLength > maxBytes) throw new Error("too big")
        return bytes
      }
    `
    expect(
      inspectRemoteTransferFileRead("src/daemon/src/credentials/bad-transfer.ts", badTransfer).map((v) => v.rule),
    ).toEqual([
      "remote-transfer-bounded-nofollow-read",
      "remote-transfer-bounded-nofollow-read",
      "remote-transfer-bounded-nofollow-read",
    ])
  })
})

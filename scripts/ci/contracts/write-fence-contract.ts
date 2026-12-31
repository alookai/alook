import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  canonicalCallee, collectImportAliases, findCallNodes, findFunctionByName, isReassignedInScope, lineOf, memberAccess,
  objectExprWiresProperty, propName, resolveLexicalDecl, scriptKindFor, stmtAlwaysExits, strLit, unwrap, walkAst,
} from "./ast-scan-helpers"

export type WriteFenceRule =
  | "mail-write-fence" | "remote-computer-write-fence" | "im-wechat-outbound-fence"
  | "daemon-ws-handler-fence" | "clone-and-wsdo-write-fence"
interface Violation { file: string; line: number; rule: WriteFenceRule; detail: string }

export const WRITE_FENCE_TARGET_FILES = {
  proxyLocalMail: "src/daemon/src/credentials/proxy-local-mail.ts",
  gmailConnector: "src/daemon/src/im/email/gmail-connector.ts",
  smtpClient: "src/daemon/src/im/email/smtp-client.ts",
  imapClient: "src/daemon/src/im/email/imap-client.ts",
  proxyLocalComputer: "src/daemon/src/credentials/proxy-local-computer.ts",
  imConnectorManager: "src/daemon/src/im/im-connector-manager.ts",
  wechatOutbound: "src/daemon/src/im/wechat-ilink-outbound.ts",
  wechatMedia: "src/daemon/src/im/wechat-ilink-media.ts",
  localCapabilityHost: "src/daemon/src/credentials/local-capability-host.ts",
  credentialProxy: "src/daemon/src/credentials/credential-proxy.ts",
  piiProxy: "src/daemon/src/pii/proxy.ts",
  daemonWsHandlers: "src/daemon/src/daemon/daemon-ws-handlers.ts",
  clonesRuntime: "src/daemon/src/clones/runtime.ts",
  clonesLifecycle: "src/daemon/src/clones/runtime-lifecycle.ts",
  wsDoTelemetry: "src/ws-do/src/ws-durable/machine-telemetry.ts",
  wsDoReady: "src/ws-do/src/ws-durable/machine-ready.ts",
  wsDoPresence: "src/ws-do/src/ws-durable/machine-presence.ts",
} as const

type FileKey = keyof typeof WRITE_FENCE_TARGET_FILES
type Names = string | readonly string[]
type Mode = "exit" | "throw" | "call"
type ScopeSpec = string | { case: string; fn: string } | { cmd: string } | null
type AdjOpts = {
  m?: Mode; u?: readonly string[]; min?: number; arg?: string; fArg?: string; skip?: readonly string[]; guard?: string
}
type Check =
  | { op: "after" | "before"; a: readonly string[]; f: readonly string[]; m: Mode } & AdjOpts
  | { op: "catch"; t: readonly string[]; f: readonly string[]; m: Mode }
  | { op: "wires"; t: readonly string[]; p: readonly string[]; minArgs?: number }
  | { op: "propExit"; prop: string; after?: string; before: string }
  | { op: "has"; c?: readonly string[]; p?: readonly string[]; min?: number; wire?: string }
  | { op: "new"; cls: string }
type Group = readonly [WriteFenceRule, FileKey, ReadonlyArray<readonly [ScopeSpec, readonly Check[]]>]
type Aliases = ReadonlyMap<string, string>

const F = WRITE_FENCE_TARGET_FILES, arr = (v: Names): readonly string[] => (typeof v === "string" ? [v] : v)
function findFirst(root: ts.Node, pred: (n: ts.Node) => boolean): ts.Node | null {
  let found: ts.Node | null = null
  walkAst(root, (n) => {
    if (found) return false
    if (pred(n)) {
      found = n
      return false
    }
  })
  return found
}
function calls(
  root: ts.Node, names: readonly string[], a: Aliases,
  skipCatch = false, arg?: string, skipFn = false,
) {
  return findCallNodes(root, new Set(names), a).filter((c) => {
    if (skipCatch || skipFn) {
      for (let p = c.parent; p && p !== root; p = p.parent) {
        if ((skipCatch && ts.isCatchClause(p)) || (skipFn && ts.isFunctionLike(p))) return false
      }
    }
    return !arg || c.arguments.some((x) => {
      const u = unwrap(x)
      return ts.isIdentifier(u) && u.text === arg
    })
  })
}
const hasProp = (root: ts.Node, prop: string) =>
  Boolean(findFirst(root, (n) => ts.isPropertyAccessExpression(n) && n.name.text === prop))
const wiresArg = (call: ts.CallExpression, prop: string) => call.arguments.some((arg) => {
  const u = unwrap(arg), m = memberAccess(u)
  return (ts.isIdentifier(u) && u.text === prop) || objectExprWiresProperty(u, prop) || Boolean(m && m.prop === prop)
})
function findScope(sf: ts.SourceFile, spec: ScopeSpec): ts.Node | null {
  const byName = (name: string) => findFunctionByName(sf, name) ?? findFirst(sf, (n) =>
    (ts.isMethodDeclaration(n) && propName(n.name) === name)
    || (ts.isPropertyAssignment(n) && propName(n.name) === name
      && (ts.isArrowFunction(unwrap(n.initializer)) || ts.isFunctionExpression(unwrap(n.initializer)))))
  if (spec === null) return sf
  if (typeof spec === "string") return byName(spec)
  if ("case" in spec) {
    const fnNode = byName(spec.fn)
    return fnNode ? findFirst(fnNode, (n) => ts.isCaseClause(n) && strLit(n.expression) === spec.case) : null
  }
  const hit = findFirst(sf, (n) => {
    if (!ts.isCallExpression(n) || memberAccess(n.expression)?.prop !== "onCommand" || !n.arguments[0]) return false
    const cb = unwrap(n.arguments[0])
    return (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))
      && Boolean(findFirst(cb.body, (x) => ts.isStringLiteral(x) && x.text === spec.cmd))
  })
  return hit && ts.isCallExpression(hit) ? unwrap(hit.arguments[0]!) : null
}
function stmtListOf(node: ts.Node): { list: readonly ts.Statement[]; stmt: ts.Statement; owner: ts.Node } | null {
  for (let cur: ts.Node | undefined = node; cur?.parent; cur = cur.parent) {
    const p = cur.parent
    if ((ts.isBlock(p) || ts.isCaseClause(p) || ts.isSourceFile(p)) && ts.isStatement(cur)) {
      return { list: p.statements, stmt: cur, owner: p }
    }
  }
  return null
}
function hasFallthroughAwait(stmt: ts.Statement, a: Aliases, skip?: readonly string[]): boolean {
  let found = false
  const visit = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n) || ts.isCatchClause(n)) return
    if (ts.isIfStatement(n)) {
      visit(n.expression)
      if (!stmtAlwaysExits(n.thenStatement)) visit(n.thenStatement)
      if (n.elseStatement && !stmtAlwaysExits(n.elseStatement)) visit(n.elseStatement)
    } else if (ts.isAwaitExpression(n)) {
      if (!skip || calls(n.expression, skip, a).length === 0) found = true
    } else ts.forEachChild(n, visit)
  }
  visit(stmt)
  return found
}
const varFromCall = (stmt: ts.Statement | undefined, names: readonly string[], a: Aliases) =>
  stmt && ts.isVariableStatement(stmt) ? stmt.declarationList.declarations.find(
    (d) => ts.isIdentifier(d.name) && d.initializer && calls(d.initializer, names, a).length > 0,
  )?.name.getText() ?? null : null
function isDirectThrowCall(stmt: ts.Statement, names: readonly string[], a: Aliases): boolean {
  if (!ts.isExpressionStatement(stmt)) return false
  let expr = unwrap(stmt.expression)
  if (ts.isAwaitExpression(expr)) expr = unwrap(expr.expression)
  if (!ts.isCallExpression(expr)) return false
  const callee = canonicalCallee(expr.expression, a)
  return Boolean(callee && names.includes(callee))
}
function isGuardedFenceBlock(stmt: ts.IfStatement, guardCallee: string, a: Aliases): boolean {
  if (stmt.elseStatement || !ts.isBlock(stmt.thenStatement)) return false
  const cond = unwrap(stmt.expression)
  if (!ts.isIdentifier(cond)) return false
  const decl = resolveLexicalDecl(cond, cond.text)
  return Boolean(
    decl?.kind === "var"
    && !decl.afterUse
    && ts.isIdentifier(decl.decl.name)
    && decl.decl.initializer
    && !isReassignedInScope(decl.scope, cond.text)
    && calls(decl.decl.initializer, [guardCallee], a).length > 0,
  )
}
function stmtIsFence(
  stmt: ts.Statement, prev: ts.Statement | undefined, names: readonly string[],
  a: Aliases, mode: Mode, guardCallee?: string, fArg?: string, dir?: "after" | "before",
): boolean {
  if (mode === "throw") return isDirectThrowCall(stmt, names, a)
  if (mode === "call") return calls(stmt, names, a, true, fArg, true).length > 0
  if (ts.isReturnStatement(stmt) && stmt.expression && calls(stmt.expression, names, a).length > 0) return true
  if (!ts.isIfStatement(stmt)) return false
  if (stmtAlwaysExits(stmt.thenStatement)) {
    const v = varFromCall(prev, names, a)
    if (calls(stmt.expression, names, a).length > 0
      || (v && findFirst(stmt.expression, (n) => ts.isIdentifier(n) && n.text === v))) return true
  }
  if (!guardCallee || !isGuardedFenceBlock(stmt, guardCallee, a)) return false
  const inner = (stmt.thenStatement as ts.Block).statements
  let matched = false
  for (let i = 0; i < inner.length; i += 1) {
    const s = inner[i]!
    if (!matched && stmtIsFence(s, inner[i - 1], names, a, "exit")) {
      if (dir !== "before") return true
      matched = true
      continue
    }
    if (hasFallthroughAwait(s, a)) return false
  }
  return matched
}
function hasAdjacentFence(
  anchor: ts.CallExpression, dir: "after" | "before",
  names: readonly string[], a: Aliases, mode: Mode, opts: AdjOpts,
): boolean {
  if (dir === "before") {
    for (let child: ts.Node = anchor, cur: ts.Node | undefined = anchor.parent; cur; child = cur, cur = cur.parent) {
      if (ts.isFunctionLike(cur)) {
        if (!(ts.isArrowFunction(cur) && cur.parent && ts.isCallExpression(cur.parent))) break
        continue
      }
      if (ts.isIfStatement(cur) && calls(cur.expression, names, a).length > 0) return true
      if (ts.isBlock(cur) && ts.isStatement(child)) {
        const idx = cur.statements.indexOf(child)
        if (idx > 0 && cur.statements.slice(0, idx).some((s) => hasFallthroughAwait(s, a, opts.skip))) break
      }
    }
  }
  const step = dir === "after" ? 1 : -1
  for (let ctx = stmtListOf(anchor); ctx; ) {
    for (let j = ctx.list.indexOf(ctx.stmt) + step; j >= 0 && j < ctx.list.length; j += step) {
      const s = ctx.list[j]!
      if (dir === "after" && opts.u) {
        const uHits = calls(s, opts.u, a, true)
        if (uHits.length > 0) {
          return mode === "call"
            && calls(s, names, a, true, opts.fArg, true).some((c) => c.getStart() < uHits[0]!.getStart())
        }
      }
      if (stmtIsFence(s, ctx.list[j - 1], names, a, mode, opts.guard, opts.fArg, dir)) return true
      if (dir === "after" && varFromCall(s, names, a)) continue
      if (hasFallthroughAwait(s, a, opts.skip)) return false
    }
    const owner = ctx.owner
    const p = ts.isBlock(owner) ? owner.parent : null
    const up = ts.isBlock(owner) && p && ts.isTryStatement(p) && p.tryBlock === owner ? p
      : ts.isBlock(owner) && p && ts.isIfStatement(p) && (p.thenStatement === owner || p.elseStatement === owner)
        && !(dir === "after" && stmtAlwaysExits(owner)) ? p : null
    ctx = up ? stmtListOf(up) : null
  }
  return false
}
function hasPrecedingPropExit(beforeCall: ts.CallExpression, prop: string, lo: number, a: Aliases): boolean {
  for (let ctx = stmtListOf(beforeCall); ctx; ) {
    for (let j = ctx.list.indexOf(ctx.stmt) - 1; j >= 0; j -= 1) {
      const s = ctx.list[j]!
      if (s.getStart() <= lo) return false
      if (ts.isIfStatement(s) && stmtAlwaysExits(s.thenStatement) && hasProp(s.expression, prop)) return true
      if (hasFallthroughAwait(s, a)) return false
    }
    const owner = ctx.owner
    const p = ts.isBlock(owner) ? owner.parent : null
    const up = ts.isBlock(owner) && p
      && ((ts.isTryStatement(p) && p.tryBlock === owner)
        || (ts.isIfStatement(p) && (p.thenStatement === owner || p.elseStatement === owner)))
      ? p : null
    ctx = up ? stmtListOf(up) : null
  }
  return false
}
function enclosingCatch(target: ts.CallExpression, names: readonly string[], a: Aliases, mode: Mode): boolean {
  let child: ts.Node = target
  for (let cur: ts.Node | undefined = target.parent; cur && !ts.isFunctionLike(cur); cur = cur.parent) {
    if (ts.isTryStatement(cur) && child === cur.tryBlock && cur.catchClause) {
      const stmts = cur.catchClause.block.statements
      for (let i = 0; i < stmts.length; i += 1) {
        const s = stmts[i]!
        if (stmtIsFence(s, stmts[i - 1], names, a, mode)) return true
        if (varFromCall(s, names, a)) continue
        if (hasFallthroughAwait(s, a)) return false
      }
      return false
    }
    child = cur
  }
  return false
}

const af = (a: Names, f: Names, x?: AdjOpts): Check => ({ op: "after", a: arr(a), f: arr(f), m: x?.m ?? "exit", ...x })
const bf = (a: Names, f: Names, x?: AdjOpts): Check => ({ op: "before", a: arr(a), f: arr(f), m: x?.m ?? "exit", ...x })
const ct = (t: Names, f: Names, m: Mode = "exit"): Check => ({ op: "catch", t: arr(t), f: arr(f), m })
const wr = (t: Names, p: Names, minArgs?: number): Check =>
  ({ op: "wires", t: arr(t), p: p ? arr(p) : [], ...(minArgs ? { minArgs } : {}) })
const has = (c?: readonly string[], p?: readonly string[], x?: { min?: number; wire?: string }): Check =>
  ({ op: "has", c, p, ...x })
const around = (t: Names, f: Names, x?: AdjOpts): Check[] => [bf(t, f), af(t, f, x), ct(t, f)]
const R1: WriteFenceRule = "mail-write-fence", R2: WriteFenceRule = "remote-computer-write-fence"
const R3: WriteFenceRule = "im-wechat-outbound-fence", R4: WriteFenceRule = "daemon-ws-handler-fence"
const R5: WriteFenceRule = "clone-and-wsdo-write-fence"
const MF = "checkMailOutboundFence", FF = "fenceFailure", SD = "sendDirect", WF = "checkWeChatOutboundAlive"
const WA = "assertWriteAlive", WI = "isWriteAlive", LB = "listMyBotsHttp"
const TRG_OP = "executeLocalTriggersOperation", DM_DEL = "addPendingOwnerDmDelete"

const GROUPS: readonly Group[] = [
  [R1, "proxyLocalMail", [
    [MF, [has([WA], ["isStopped", "enabled"])]],
    ["prepareEmailOutbound", [af("enforceEmailPii", MF)]],
    ["executeEmailSend", [
      wr(SD, WI), af(SD, MF), ct(SD, MF), af("computeEmailApprovalPayloadDigest", MF, { u: ["saveApproval"] }),
      af(["postOwnerApprovalCard", "sendOwnerApprovalCard"], MF),
    ]],
    ["executeEmailApproveSendCommand", [
      bf("tryClaimApproval", FF), af("verifyApprovalForDecision", FF, { u: ["enforceEmailPii"] }),
      af("enforceEmailPii", FF, { u: [SD] }), wr(SD, WI), af(SD, FF), ct(SD, FF),
    ]],
    ["executeEmailDraft", [wr("createDraft", WI), af("createDraft", MF), ct("createDraft", MF)]],
    ["buildMailOutboundDeps", [has(undefined, [WA, WI])]],
    ["createMailRoutes", [has(["buildMailOutboundDeps"])]],
    ["createExternalSendRoute", [has(["buildMailOutboundDeps"]), af("handleLocalMailExternalSend", WA)]],
  ]],
  [R1, "gmailConnector", [
    ["createDraft", [bf("withImapSession", WI), wr("withImapSession", WI)]],
    [SD, [bf("smtpClient", WI), wr("smtpClient", WI)]],
  ]],
  ...([["smtpClient", "connectAndAuth", ["command", "sendMessage"]],
    ["imapClient", "connect", ["sendCommand", "login", "appendDraft"]]] as const).map(([f, conn, writers]): Group =>
    [R1, f, [
      [null, [{ op: "new", cls: "EmailSocketFence" }]],
      [conn, [af(["connect", "connectHardcodedTls"], "assertAlive", { m: "throw" })]],
      ...writers.map((m) => [m, [bf("write", "assertAlive", { m: "throw" })]] as const),
    ]]),
  [R2, "proxyLocalComputer", [
    ["handleRemoteBinaryTransfer", [
      af(["requestTransferTicket", "sendTunnelRpc", "downloadAndOpenBlob", "checkTextsForPii",
        "scanAttachmentForPii", "readBinaryFileForTransfer", "sealAndUploadBlob", "atomicWriteBinaryFile"],
      ["isFenced", "fencePull"]),
      af("sealAndUploadBlob", "cleanupPushBlob", { m: "call", u: ["sendTunnelRpc"] }),
    ]],
    ["handleLocalComputerRoute", [
      af(["readBoundedRawBody", "checkTextsForPii", "requestTransferTicket", "sendTunnelRpc", "scanLocalPiiResponse"],
        "isFenced"),
      wr(["handleRemoteBinaryTransfer", "materializeRemoteScreenshotsAsync"], WA),
    ]],
  ]],
  [R3, "imConnectorManager", [
    ["sendExternalReply", [bf("sendMessage", "isAlive"), af("sendMessage", "isAlive"), wr("sendMessage", "opts", 4)]],
    ["reportEmailOutboundDelivery", [{ op: "propExit", prop: "stopped", before: "report" }]],
  ]],
  [R3, "wechatOutbound", [
    ["postSendMessageItems", around("fetchImpl", WF, { skip: ["json"] })],
    ["sendWeChatMessage", [bf("postSendMessageItems", WF), has(["pipelineBounded", WF])]],
  ]],
  [R3, "wechatMedia", [
    [WF, [has(["isStopped", WI], ["enabled"])]], ["uploadOutboundMediaToCdn", around("fetchImpl", WF, { min: 2 })],
  ]],
  [R3, "proxyLocalMail", [["createExternalSendRoute", [
    wr("localExternalSend", WI),
    af("resolveAndScanReferencedAttachments", WA, { u: ["localExternalSend"] }),
    af("localExternalSend", WA),
  ]]]],
  [R3, "localCapabilityHost", [
    ["checkLocalWriteAlive", [has(["check"], undefined, { min: 2, wire: "requireNotStopped" })]],
    ["authorizeRequest", [has(["capture"])]],
    ["handleLocalOnly", [has(["authorizeRequest", "executeRoute"])]],
    ["tryHandleLocalFirst", [wr("buildWriteGuards", "writeFenceToken"), has(["executeRoute"])]],
    ["executeRoute", [
      bf(["readLocalRawBody", "readLocalJsonBody"], WA),
      has([WA], undefined, { min: 3 }),
      af("readLocalRawBody", WA),
      af("readLocalJsonBody", WA),
      wr("handler", [WA, WI]),
    ]],
  ]],
  [R3, "piiProxy", [["createPiiRoute", [af("readJson", WA)]]]],
  [R3, "credentialProxy", [["startCredentialProxy", [
    has(["authorizeRequest", "handleLocalOnly"]),
    wr("handleLocalComputerRoute", WA),
    wr("tryHandleLocalFirst", "writeFenceToken"),
    bf("forwardProxyRequest", "assertCloudWriteAlive"),
    wr("dispatchLocalInboxPull", WA),
  ]]]],
  [R4, "daemonWsHandlers", [
    ["onDeliverImEvent", [
      has(["capture"]), af("ensureBotRuntime", "checkImFence", { m: "throw", u: ["enrollAgent"] }),
      af("enrollAgent", "checkImFence", { m: "throw", u: ["deliver"] }),
    ]],
    [{ cmd: "email:approve_send" }, [
      has(["isValidBotPiiId", "isStopping", "capture", "check"]),
      bf("handleCommand", "check", { guard: "capture" }),
    ]],
    [{ cmd: "pii:manage" }, [
      has(["capture"]), af(LB, "check", { m: "call", u: ["manage"] }),
      af(LB, "isStopping", { m: "call", u: ["manage"] }),
    ]],
    [{ cmd: "local_triggers:manage" }, [
      has(["capture"]), af(LB, "wasDeletedSince", { m: "call", u: [TRG_OP] }),
      af(LB, "check", { m: "call", u: [TRG_OP] }), af(LB, "isStopping", { m: "call", u: [TRG_OP] }),
    ]],
  ]],
  ...([["clonesRuntime", "createClone", "launchCloneSession"],
    ["clonesLifecycle", "recoverCloneInHost", "recoverClone"]] as const).map(([f, n, persist]): Group => [R5, f, [[n, [
    has(undefined, ["clearEpochs"]), af("createOwnerDmThread", DM_DEL, { m: "call", u: [persist] }),
    af("createOwnerDmThread", "resolveMainAgent", { m: "call", u: [persist] }), ct(persist, DM_DEL, "call"),
  ]]]]),
  [R5, "wsDoTelemetry", [["handleActivityFrame", [
    bf(["notifyUserOwnedBotRuntime", "reconcileWakeTypingOnActivity", "recordBotModelObservation"], "isAborted"),
    af("upgradePendingStaleClearForBot", "scheduleHeartbeatAlarm", { m: "call" }),
  ]]]],
  [R5, "wsDoReady", [["handleReadyFrame", [
    bf("transitionMachineSessionEpoch", "isSupersededBeforeD1"),
    bf("put", "abortIfOfflineSuperseded", { arg: "HANDLE_KEY" }),
    bf("put", "isReadyEpochStillLive", { arg: "HANDLE_KEY", skip: ["abortIfOfflineSuperseded"] }),
    af("put", "isForceClosed", { arg: "HANDLE_KEY" }),
    af("put", "delete", { m: "call", arg: "HANDLE_KEY", fArg: "HANDLE_KEY" }),
  ]]]],
  [R5, "wsDoPresence", [["syncIdleMachineOwnedBotRuntime", [
    { op: "propExit", prop: "pendingSyncMutationGen", after: "notifyUserOwnedBotRuntime",
      before: "clearPendingStaleClearState" },
  ]]]],
]

const scopeLabel = (s: ScopeSpec) =>
  s === null ? "file" : typeof s === "string" ? s : "case" in s ? `${s.fn} case "${s.case}"` : s.cmd
function runCheck(
  out: Violation[], file: string, sf: ts.SourceFile, a: Aliases,
  scope: ts.Node, rule: WriteFenceRule, lbl: string, c: Check,
): void {
  const fail = (node: ts.Node | null, detail: string) =>
    out.push({ file, line: node ? lineOf(sf, node) : 1, rule, detail: `${lbl}: ${detail}` })
  if (c.op === "new") {
    if (!findFirst(scope, (n) => ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression))
      && (unwrap(n.expression) as ts.Identifier).text === c.cls)) fail(null, `missing new ${c.cls}()`)
  } else if (c.op === "propExit") {
    const lo = c.after ? (calls(scope, [c.after], a)[0]?.getStart() ?? Infinity) : -1
    const beforeHits = calls(scope, [c.before], a)
    const ok = beforeHits.length > 0 && beforeHits.every((h) => hasPrecedingPropExit(h, c.prop, lo, a))
    if (!ok) fail(beforeHits[0] ?? scope, `missing if-exit on .${c.prop}`)
  } else if (c.op === "has") {
    const cOk = (c.c ?? []).every((k) => {
      const h = calls(scope, [k], a)
      return h.length >= (c.min ?? 1) && (!c.wire || h.some((x) => wiresArg(x, c.wire!)))
    })
    if (!cOk || !(c.p ?? []).every((k) => hasProp(scope, k))) fail(scope, `missing ${(c.c ?? c.p ?? []).join("/")}`)
  } else if (c.op === "wires") {
    const hits = calls(scope, c.t, a)
    if (hits.length === 0) fail(scope, `missing call ${c.t.join("/")}`)
    for (const h of hits) {
      if ((c.minArgs && h.arguments.length < c.minArgs) || !c.p.every((k) => wiresArg(h, k))) {
        fail(h, `${c.t.join("/")} must wire ${c.p.join("/") || `${c.minArgs} args`}`)
      }
    }
  } else if (c.op === "catch") {
    const hits = calls(scope, c.t, a)
    if (hits.length === 0 || !hits.every((h) => enclosingCatch(h, c.f, a, c.m))) {
      fail(hits[0] ?? scope, `missing ${c.f.join("/")} in ${c.t.join("/")} catch`)
    }
  } else {
    const hits = calls(scope, c.a, a, false, c.arg)
    if (hits.length < (c.min ?? 1)) fail(scope, `expected >=${c.min ?? 1} ${c.a.join("/")}`)
    for (const h of hits) {
      if (!hasAdjacentFence(h, c.op, c.f, a, c.m, c)) {
        fail(h, `missing ${c.f.join("/")} ${c.op} ${c.a.join("/")}${c.arg ? `(${c.arg})` : ""}`)
      }
    }
  }
}
export function scanWriteFenceViolations(root: string, overrides?: Readonly<Record<string, string>>): Violation[] {
  const out: Violation[] = []
  for (const [rule, fileKey, entries] of GROUPS) {
    const rel = F[fileKey]
    const src = overrides && Object.hasOwn(overrides, rel) ? overrides[rel]! : readFileSync(resolve(root, rel), "utf8")
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, scriptKindFor(rel))
    const aliases = collectImportAliases(sf)
    for (const [spec, checks] of entries) {
      const lbl = scopeLabel(spec), scope = findScope(sf, spec)
      if (!scope) {
        out.push({ file: rel, line: 1, rule, detail: `Missing canonical fenced scope ${lbl}` })
        continue
      }
      for (const check of checks) runCheck(out, rel, sf, aliases, scope, rule, lbl, check)
    }
  }
  return out
}

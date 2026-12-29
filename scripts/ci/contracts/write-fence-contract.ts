import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  canonicalCallee,
  collectImportAliases,
  findCallNodes,
  findFunctionByName,
  lineOf,
  memberAccess,
  objectExprWiresProperty,
  propName,
  scriptKindFor,
  strLit,
  unwrap,
  walkAst,
} from "./ast-scan-helpers"

export type WriteFenceRule =
  | "mail-write-fence"
  | "remote-computer-write-fence"
  | "im-wechat-outbound-fence"
  | "daemon-ws-handler-fence"
  | "clone-and-wsdo-write-fence"

export interface WriteFenceViolation {
  file: string
  line: number
  rule: WriteFenceRule
  detail: string
}

interface ParsedFile {
  file: string
  sf: ts.SourceFile
  aliases: ReadonlyMap<string, string>
}

export const WRITE_FENCE_TARGET_FILES = {
  proxyLocalMail: "src/daemon/src/credentials/proxy-local-mail.ts",
  gmailConnector: "src/daemon/src/im/email/gmail-connector.ts",
  smtpClient: "src/daemon/src/im/email/smtp-client.ts",
  imapClient: "src/daemon/src/im/email/imap-client.ts",
  proxyLocalComputer: "src/daemon/src/credentials/proxy-local-computer.ts",
  imConnectorManager: "src/daemon/src/im/im-connector-manager.ts",
  wechatOutbound: "src/daemon/src/im/wechat-ilink-outbound.ts",
  wechatMedia: "src/daemon/src/im/wechat-ilink-media.ts",
  proxyLocalRoutes: "src/daemon/src/credentials/proxy-local-routes.ts",
  credentialProxy: "src/daemon/src/credentials/credential-proxy.ts",
  daemonWsHandlers: "src/daemon/src/daemon/daemon-ws-handlers.ts",
  clonesRuntime: "src/daemon/src/clones/runtime.ts",
  clonesLifecycle: "src/daemon/src/clones/runtime-lifecycle.ts",
  wsDoTelemetry: "src/ws-do/src/ws-durable/machine-telemetry.ts",
  wsDoReady: "src/ws-do/src/ws-durable/machine-ready.ts",
  wsDoPresence: "src/ws-do/src/ws-durable/machine-presence.ts",
} as const

type Overrides = Readonly<Record<string, string>> | undefined

function loadParsed(root: string, relPath: string, overrides: Overrides): ParsedFile {
  const source = overrides && Object.hasOwn(overrides, relPath)
    ? overrides[relPath]!
    : readFileSync(resolve(root, relPath), "utf8")
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  return { file: relPath, sf, aliases: collectImportAliases(sf) }
}

function assertFence(
  out: WriteFenceViolation[],
  ok: boolean,
  parsed: ParsedFile,
  node: ts.Node | null,
  rule: WriteFenceRule,
  detail: string,
): void {
  if (!ok) out.push({ file: parsed.file, line: node ? lineOf(parsed.sf, node) : 1, rule, detail })
}

function findFn(sf: ts.SourceFile, name: string): ts.FunctionLikeDeclaration | null {
  const direct = findFunctionByName(sf, name)
  if (direct) return direct
  let found: ts.FunctionLikeDeclaration | null = null
  walkAst(sf, (node) => {
    if (found) return false
    if (ts.isMethodDeclaration(node) && propName(node.name) === name) {
      found = node
      return false
    }
    if (ts.isPropertyAssignment(node) && propName(node.name) === name) {
      const init = unwrap(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        found = init
        return false
      }
    }
  })
  return found
}

function requireFn(
  out: WriteFenceViolation[],
  parsed: ParsedFile,
  name: string,
  rule: WriteFenceRule,
): ts.FunctionLikeDeclaration | null {
  const fn = findFn(parsed.sf, name)
  assertFence(out, Boolean(fn), parsed, null, rule, `Expected canonical fenced function "${name}"`)
  return fn
}

function calls(
  root: ts.Node,
  names: readonly string[],
  aliases: ReadonlyMap<string, string>,
  excludeCatch = false,
): ts.CallExpression[] {
  if (!excludeCatch) return findCallNodes(root, new Set(names), aliases)
  const target = new Set(names)
  const found: ts.CallExpression[] = []
  walkAst(root, (node) => {
    if (ts.isCatchClause(node)) return false
    if (ts.isCallExpression(node)) {
      const name = canonicalCallee(node.expression, aliases)
      if (name && target.has(name)) found.push(node)
    }
  })
  return found.sort((a, b) => a.getStart() - b.getStart())
}

const hasBefore = (
  root: ts.Node, names: readonly string[], pos: number, aliases: ReadonlyMap<string, string>,
): boolean => calls(root, names, aliases).some((c) => c.getStart() < pos)

const hasAfter = (
  root: ts.Node, names: readonly string[], pos: number, aliases: ReadonlyMap<string, string>, excludeCatch = false,
): boolean => calls(root, names, aliases, excludeCatch).some((c) => c.getStart() > pos)

const hasBetween = (
  root: ts.Node,
  names: readonly string[],
  minPos: number,
  maxPos: number,
  aliases: ReadonlyMap<string, string>,
  excludeCatch = false,
): boolean => calls(root, names, aliases, excludeCatch).some((c) => c.getStart() > minPos && c.getStart() < maxPos)

const wiresArg = (call: ts.CallExpression | undefined, propOrIdent: string): boolean =>
  Boolean(call?.arguments.some((arg) => {
    const u = unwrap(arg)
    if (ts.isIdentifier(u) && u.text === propOrIdent) return true
    if (objectExprWiresProperty(u, propOrIdent)) return true
    const m = memberAccess(u)
    return Boolean(m && m.prop === propOrIdent)
  }))

function hasCatchCalling(root: ts.Node, names: readonly string[], aliases: ReadonlyMap<string, string>): boolean {
  let ok = false
  walkAst(root, (node) => {
    if (ok) return false
    if (ts.isCatchClause(node) && calls(node.block, names, aliases).length > 0) {
      ok = true
      return false
    }
  })
  return ok
}

function hasNodeMatching(root: ts.Node, pred: (node: ts.Node) => boolean): boolean {
  let ok = false
  walkAst(root, (node) => {
    if (ok) return false
    if (pred(node)) {
      ok = true
      return false
    }
  })
  return ok
}

function findCase(root: ts.Node, label: string): ts.CaseClause | null {
  let found: ts.CaseClause | null = null
  walkAst(root, (node) => {
    if (found) return false
    if (ts.isCaseClause(node) && strLit(node.expression) === label) {
      found = node
      return false
    }
  })
  return found
}

function findOnCommand(sf: ts.SourceFile, cmdType: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null
  walkAst(sf, (node) => {
    if (found || !ts.isCallExpression(node)) return
    const m = memberAccess(node.expression)
    if (!m || m.prop !== "onCommand" || !node.arguments[0]) return
    const cb = unwrap(node.arguments[0])
    if (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) return
    if (hasNodeMatching(cb.body, (n) => ts.isStringLiteral(n) && n.text === cmdType)) {
      found = cb
      return false
    }
  })
  return found
}

function checkMailWriteFence(root: string, overrides: Overrides, out: WriteFenceViolation[]): void {
  const rule: WriteFenceRule = "mail-write-fence"
  const mail = loadParsed(root, WRITE_FENCE_TARGET_FILES.proxyLocalMail, overrides)
  const a = mail.aliases

  const mailFenceHelper = requireFn(out, mail, "checkMailOutboundFence", rule)
  if (mailFenceHelper) {
    const hasProp = (prop: string) =>
      hasNodeMatching(mailFenceHelper, (n) => ts.isPropertyAccessExpression(n) && n.name.text === prop)
    assertFence(
      out,
      calls(mailFenceHelper, ["assertWriteAlive"], a).length > 0 && hasProp("isStopped") && hasProp("enabled"),
      mail, mailFenceHelper, rule,
      "checkMailOutboundFence must enforce assertWriteAlive, connector.isStopped, and triggerConfig.enabled",
    )
  }

  const prep = requireFn(out, mail, "prepareEmailOutbound", rule)
  if (prep) {
    const pii = calls(prep, ["enforceEmailPii"], a)[0]
    assertFence(
      out, Boolean(pii && hasAfter(prep, ["checkMailOutboundFence"], pii.getStart(), a)),
      mail, prep, rule, "prepareEmailOutbound must run checkMailOutboundFence after enforceEmailPii",
    )
  }

  const execSend = requireFn(out, mail, "executeEmailSend", rule)
  if (execSend) {
    const sd = calls(execSend, ["sendDirect"], a)[0]
    assertFence(out, wiresArg(sd, "isWriteAlive"), mail, sd ?? execSend, rule,
      "executeEmailSend must wire isWriteAlive into sendDirect")
    assertFence(
      out,
      Boolean(sd && hasAfter(execSend, ["checkMailOutboundFence"], sd.getStart(), a, true)
        && hasCatchCalling(execSend, ["checkMailOutboundFence"], a)),
      mail, sd ?? execSend, rule,
      "executeEmailSend must re-check checkMailOutboundFence after sendDirect (normal and catch)",
    )
    const digest = calls(execSend, ["computeEmailApprovalPayloadDigest"], a)[0]
    const save = calls(execSend, ["saveApproval"], a)[0]
    assertFence(
      out,
      Boolean(
        digest && save && hasBetween(execSend, ["checkMailOutboundFence"], digest.getStart(), save.getStart(), a),
      ),
      mail, save ?? execSend, rule, "executeEmailSend must checkMailOutboundFence before saveApproval",
    )
    const card = calls(execSend, ["postOwnerApprovalCard", "sendOwnerApprovalCard"], a).at(-1)
    assertFence(
      out, Boolean(card && hasAfter(execSend, ["checkMailOutboundFence"], card.getStart(), a, true)),
      mail, card ?? execSend, rule, "executeEmailSend must re-check checkMailOutboundFence after card delivery",
    )
  }

  const approve = requireFn(out, mail, "executeEmailApproveSendCommand", rule)
  if (approve) {
    const claim = calls(approve, ["tryClaimApproval"], a)[0]
    const verify = calls(approve, ["verifyApprovalForDecision"], a)[0]
    const pii = calls(approve, ["enforceEmailPii"], a)[0]
    const sd = calls(approve, ["sendDirect"], a)[0]
    assertFence(out, Boolean(claim && hasBefore(approve, ["fenceFailure"], claim.getStart(), a)),
      mail, claim ?? approve, rule, "executeEmailApproveSendCommand must fence before tryClaimApproval")
    assertFence(
      out, Boolean(verify && pii && hasBetween(approve, ["fenceFailure"], verify.getStart(), pii.getStart(), a)),
      mail, verify ?? approve, rule, "executeEmailApproveSendCommand must fence after verifyApprovalForDecision",
    )
    assertFence(
      out, Boolean(pii && sd && hasBetween(approve, ["fenceFailure"], pii.getStart(), sd.getStart(), a)),
      mail, pii ?? approve, rule, "executeEmailApproveSendCommand must fence after enforceEmailPii",
    )
    assertFence(out, wiresArg(sd, "isWriteAlive"), mail, sd ?? approve, rule,
      "executeEmailApproveSendCommand must wire isWriteAlive into sendDirect")
    assertFence(
      out,
      Boolean(sd && hasAfter(approve, ["fenceFailure"], sd.getStart(), a, true)
        && hasCatchCalling(approve, ["fenceFailure"], a)),
      mail, sd ?? approve, rule, "executeEmailApproveSendCommand must fence after sendDirect (normal and catch)",
    )
  }

  const route = requireFn(out, mail, "handleLocalMailRoute", rule)
  if (route) {
    const reads = calls(route, ["readBoundedJsonBody"], a)
    assertFence(out, reads.length >= 2, mail, route, rule, "handleLocalMailRoute must read /drafts and /send bodies")
    for (const r of reads) {
      assertFence(out, hasAfter(route, ["assertWriteAlive"], r.getStart(), a, true),
        mail, r, rule, "handleLocalMailRoute must assertWriteAlive after readBoundedJsonBody")
    }
    const draft = calls(route, ["createDraft"], a)[0]
    assertFence(out, wiresArg(draft, "isWriteAlive"), mail, draft ?? route, rule,
      "handleLocalMailRoute must wire isWriteAlive into createDraft")
    assertFence(out, Boolean(draft && hasAfter(route, ["checkMailOutboundFence"], draft.getStart(), a, true)),
      mail, draft ?? route, rule, "handleLocalMailRoute must checkMailOutboundFence after createDraft")
  }

  const gmail = loadParsed(root, WRITE_FENCE_TARGET_FILES.gmailConnector, overrides)
  for (const [fnName, sink] of [["createDraft", "withImapSession"], ["sendDirect", "smtpClient"]] as const) {
    const fn = requireFn(out, gmail, fnName, rule)
    if (!fn) continue
    const sinkCall = calls(fn, [sink], gmail.aliases)[0]
    assertFence(
      out,
      Boolean(
        sinkCall
        && hasBefore(fn, ["isWriteAlive"], sinkCall.getStart(), gmail.aliases)
        && wiresArg(sinkCall, "isWriteAlive"),
      ),
      gmail, fn, rule, `GmailConnector.${fnName} must check and wire isWriteAlive into ${sink}`,
    )
  }

  for (const [relPath, methods] of [
    [WRITE_FENCE_TARGET_FILES.smtpClient, ["command", "connectAndAuth", "sendMessage"]],
    [WRITE_FENCE_TARGET_FILES.imapClient, ["connect", "sendCommand", "login", "appendDraft"]],
  ] as const) {
    const parsed = loadParsed(root, relPath, overrides)
    assertFence(
      out,
      hasNodeMatching(parsed.sf, (n) => ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression))
        && (unwrap(n.expression) as ts.Identifier).text === "EmailSocketFence"),
      parsed, null, rule, `${relPath} must instantiate EmailSocketFence`,
    )
    for (const m of methods) {
      const fn = requireFn(out, parsed, m, rule)
      if (!fn) continue
      const asserts = calls(fn, ["assertAlive"], parsed.aliases)
      assertFence(out, asserts.length > 0, parsed, fn, rule, `${m} must call this.fence.assertAlive`)
      for (const w of calls(fn, ["write"], parsed.aliases)) {
        assertFence(out, asserts.some((c) => c.getStart() < w.getStart()),
          parsed, w, rule, `${m} socket.write must be preceded by assertAlive`)
      }
    }
  }
}

function checkRemoteComputerWriteFence(root: string, overrides: Overrides, out: WriteFenceViolation[]): void {
  const rule: WriteFenceRule = "remote-computer-write-fence"
  const comp = loadParsed(root, WRITE_FENCE_TARGET_FILES.proxyLocalComputer, overrides)
  const a = comp.aliases

  const transfer = requireFn(out, comp, "handleRemoteBinaryTransfer", rule)
  if (transfer) {
    let pullBlock: ts.Statement | null = null
    walkAst(transfer, (node) => {
      if (pullBlock) return false
      if (
        ts.isIfStatement(node)
        && ts.isBinaryExpression(unwrap(node.expression))
        && strLit((unwrap(node.expression) as ts.BinaryExpression).right) === "pull"
      ) {
        pullBlock = node.thenStatement
        return false
      }
    })
    for (const op of [
      "requestTransferTicket", "sendTunnelRpc", "downloadAndOpenBlob",
      "readBinaryFileForTransfer", "sealAndUploadBlob", "atomicWriteBinaryFile",
    ]) {
      const opCalls = calls(transfer, [op], a)
      assertFence(out, opCalls.length > 0, comp, transfer, rule, `handleRemoteBinaryTransfer expected ${op}`)
      for (const c of opCalls) {
        const scope: ts.Node = pullBlock && c.getStart() < (pullBlock as ts.Node).end ? pullBlock : transfer
        assertFence(
          out,
          hasAfter(scope, ["isFenced", "fencePull"], c.getStart(), a, true),
          comp, c, rule, `handleRemoteBinaryTransfer must re-check isFenced/fencePull after ${op}`,
        )
      }
    }
    const atomicWrite = calls(transfer, ["atomicWriteBinaryFile"], a)[0]
    assertFence(
      out,
      Boolean(atomicWrite && hasBefore(pullBlock ?? transfer, ["isFenced", "fencePull"], atomicWrite.getStart(), a)),
      comp, atomicWrite ?? transfer, rule, "handleRemoteBinaryTransfer must fence before atomicWriteBinaryFile",
    )
    const upload = calls(transfer, ["sealAndUploadBlob"], a)[0]
    const pushRpc = calls(transfer, ["sendTunnelRpc"], a).find((c) => upload && c.getStart() > upload.getStart())
    assertFence(
      out,
      Boolean(
        upload && pushRpc
        && hasBetween(transfer, ["cleanupPushBlob"], upload.getStart(), pushRpc.getStart(), a, true),
      ),
      comp, upload ?? transfer, rule,
      "handleRemoteBinaryTransfer must call cleanupPushBlob on fence before sendTunnelRpc",
    )
  }

  const route = requireFn(out, comp, "handleLocalComputerRoute", rule)
  if (route) {
    const postFencedOps = [
      "readBoundedRawBody", "checkTextsForPii", "requestTransferTicket", "sendTunnelRpc", "scanLocalPiiResponse",
    ]
    for (const op of postFencedOps) {
      const c = calls(route, [op], a)[0]
      assertFence(out, Boolean(c && hasAfter(route, ["isFenced"], c.getStart(), a, true)),
        comp, c ?? route, rule, `handleLocalComputerRoute must check isFenced after ${op}`)
    }
    for (const sink of ["handleRemoteBinaryTransfer", "materializeRemoteScreenshotsAsync"]) {
      const c = calls(route, [sink], a)[0]
      assertFence(out, wiresArg(c, "assertWriteAlive"), comp, c ?? route, rule,
        `handleLocalComputerRoute must wire assertWriteAlive into ${sink}`)
    }
  }
}

function checkImWechatAndProxyFence(root: string, overrides: Overrides, out: WriteFenceViolation[]): void {
  const rule: WriteFenceRule = "im-wechat-outbound-fence"
  const imMgr = loadParsed(root, WRITE_FENCE_TARGET_FILES.imConnectorManager, overrides)
  const extReply = requireFn(out, imMgr, "sendExternalReply", rule)
  if (extReply) {
    const send = calls(extReply, ["sendMessage"], imMgr.aliases)[0]
    assertFence(
      out,
      Boolean(send && hasBefore(extReply, ["isAlive"], send.getStart(), imMgr.aliases)
        && hasAfter(extReply, ["isAlive"], send.getStart(), imMgr.aliases) && send.arguments.length >= 4),
      imMgr, send ?? extReply, rule,
      "sendExternalReply must check isAlive before & after adapter.sendMessage and forward opts",
    )
  }
  const repEmail = requireFn(out, imMgr, "reportEmailOutboundDelivery", rule)
  if (repEmail) {
    assertFence(out, hasNodeMatching(repEmail, (n) => ts.isPropertyAccessExpression(n) && n.name.text === "stopped"),
      imMgr, repEmail, rule, "reportEmailOutboundDelivery must bail out when this.stopped")
  }

  const wxOut = loadParsed(root, WRITE_FENCE_TARGET_FILES.wechatOutbound, overrides)
  const postItems = requireFn(out, wxOut, "postSendMessageItems", rule)
  if (postItems) {
    const f = calls(postItems, ["fetchImpl"], wxOut.aliases)[0]
    assertFence(
      out,
      Boolean(f && hasBefore(postItems, ["checkWeChatOutboundAlive"], f.getStart(), wxOut.aliases)
        && hasAfter(postItems, ["checkWeChatOutboundAlive"], f.getStart(), wxOut.aliases, true)
        && hasCatchCalling(postItems, ["checkWeChatOutboundAlive"], wxOut.aliases)),
      wxOut, f ?? postItems, rule,
      "postSendMessageItems must call checkWeChatOutboundAlive before/after fetch and in catch",
    )
  }
  const sendWx = requireFn(out, wxOut, "sendWeChatMessage", rule)
  if (sendWx) {
    const post = calls(sendWx, ["postSendMessageItems"], wxOut.aliases)[0]
    const pipe = calls(sendWx, ["pipelineBounded"], wxOut.aliases)[0]
    assertFence(out, Boolean(post && hasBefore(sendWx, ["checkWeChatOutboundAlive"], post.getStart(), wxOut.aliases)),
      wxOut, post ?? sendWx, rule, "sendWeChatMessage must checkWeChatOutboundAlive before postSendMessageItems")
    assertFence(out, Boolean(pipe && calls(pipe, ["checkWeChatOutboundAlive"], wxOut.aliases).length > 0),
      wxOut, pipe ?? sendWx, rule, "sendWeChatMessage must checkWeChatOutboundAlive in attachment pipeline")
  }

  const wxMedia = loadParsed(root, WRITE_FENCE_TARGET_FILES.wechatMedia, overrides)
  const wxFenceHelper = requireFn(out, wxMedia, "checkWeChatOutboundAlive", rule)
  if (wxFenceHelper) {
    const hasEnabled = hasNodeMatching(
      wxFenceHelper,
      (n) => ts.isPropertyAccessExpression(n) && n.name.text === "enabled",
    )
    assertFence(
      out,
      calls(wxFenceHelper, ["isStopped"], wxMedia.aliases).length > 0
        && calls(wxFenceHelper, ["isWriteAlive"], wxMedia.aliases).length > 0
        && hasEnabled,
      wxMedia, wxFenceHelper, rule,
      "checkWeChatOutboundAlive must enforce isStopped, isWriteAlive, and trigger enabled",
    )
  }
  const upload = requireFn(out, wxMedia, "uploadOutboundMediaToCdn", rule)
  if (upload) {
    const fetches = calls(upload, ["fetchImpl"], wxMedia.aliases)
    assertFence(
      out,
      fetches.length > 0 && hasBefore(upload, ["checkWeChatOutboundAlive"], fetches[0]!.getStart(), wxMedia.aliases),
      wxMedia, upload, rule, "uploadOutboundMediaToCdn must checkWeChatOutboundAlive before first fetch",
    )
    for (const f of fetches) {
      assertFence(out, hasAfter(upload, ["checkWeChatOutboundAlive"], f.getStart(), wxMedia.aliases, true),
        wxMedia, f, rule, "uploadOutboundMediaToCdn must checkWeChatOutboundAlive after each fetch")
    }
    assertFence(out, hasCatchCalling(upload, ["checkWeChatOutboundAlive"], wxMedia.aliases),
      wxMedia, upload, rule, "uploadOutboundMediaToCdn must checkWeChatOutboundAlive in catch")
  }

  const routes = loadParsed(root, WRITE_FENCE_TARGET_FILES.proxyLocalRoutes, overrides)
  for (const helperName of ["createLocalWriteAliveCheck", "assertLocalWriteAlive"] as const) {
    const helperFn = requireFn(out, routes, helperName, rule)
    if (!helperFn) continue
    const checkCalls = calls(helperFn, ["check"], routes.aliases)
    assertFence(
      out,
      checkCalls.length >= 2 && checkCalls.some((c) => wiresArg(c, "requireNotStopped")),
      routes, helperFn, rule,
      `${helperName} must re-check broker and botWriteFence with requireNotStopped`,
    )
  }
  const localOnly = requireFn(out, routes, "handleLocalOnlyRoute", rule)
  if (localOnly) {
    const cap = calls(localOnly, ["capture"], routes.aliases)[0]
    assertFence(out, Boolean(cap && hasAfter(localOnly, ["assertWriteAlive"], cap.getStart(), routes.aliases)),
      routes, localOnly, rule, "handleLocalOnlyRoute must capture botWriteFence and assertWriteAlive")
    for (const [label, fnName, needLive] of [
      ["memoryCommit", "handleLocalMemoryCommit", false], ["piiLocal", "handleLocalPii", false],
      ["clonesManage", "handleClonesManageRoute", false], ["clonesChat", "handleClonesChatRoute", false],
      ["computerLocal", "handleLocalComputerRoute", false], ["mailLocal", "handleLocalMailRoute", true],
      ["triggersLocal", "handleLocalTriggersRoute", false],
    ] as const) {
      const clause = findCase(localOnly, label)
      const c = clause ? calls(clause, [fnName], routes.aliases)[0] : undefined
      assertFence(out, wiresArg(c, "assertWriteAlive"), routes, c ?? clause ?? localOnly, rule,
        `handleLocalOnlyRoute case "${label}" must wire assertWriteAlive into ${fnName}`)
      if (needLive) {
        assertFence(out, wiresArg(c, "isWriteAlive"), routes, c ?? localOnly, rule,
          `handleLocalOnlyRoute case "${label}" must wire isWriteAlive`)
      }
    }
  }

  const localFirst = requireFn(out, routes, "tryHandleLocalFirstRoute", rule)
  if (localFirst) {
    const extCase = findCase(localFirst, "localExternalSend")
    assertFence(out, Boolean(extCase), routes, localFirst, rule, 'tryHandleLocalFirstRoute missing "localExternalSend"')
    if (extCase) {
      const mailSend = calls(extCase, ["handleLocalMailExternalSend"], routes.aliases)[0]
      const wxSend = calls(extCase, ["localExternalSend"], routes.aliases)[0]
      const resolveAtt = calls(extCase, ["resolveAndScanReferencedAttachments"], routes.aliases)[0]
      assertFence(out, wiresArg(mailSend, "assertWriteAlive") && wiresArg(mailSend, "isWriteAlive"),
        routes, mailSend ?? extCase, rule, "localExternalSend must wire write fences into handleLocalMailExternalSend")
      assertFence(
        out,
        Boolean(
          wiresArg(wxSend, "isWriteAlive")
          && wxSend
          && hasAfter(extCase, ["assertWriteAlive"], wxSend.getStart(), routes.aliases, true),
        ),
        routes, wxSend ?? extCase, rule, "localExternalSend must wire isWriteAlive and re-check assertWriteAlive",
      )
      assertFence(
        out,
        Boolean(
          resolveAtt && wxSend
          && hasBetween(extCase, ["assertWriteAlive"], resolveAtt.getStart(), wxSend.getStart(), routes.aliases),
        ),
        routes, resolveAtt ?? extCase, rule, "localExternalSend must assertWriteAlive after attachment resolution",
      )
    }
    const discCase = findCase(localFirst, "machineDiscoverModels")
    if (discCase) {
      const rb = calls(discCase, ["readBoundedJsonBody"], routes.aliases)[0]
      const dc = calls(discCase, ["handleMachineDiscoverModels"], routes.aliases)[0]
      assertFence(
        out,
        Boolean(
          rb && dc && hasBetween(discCase, ["assertLocalWriteAlive"], rb.getStart(), dc.getStart(), routes.aliases),
        ),
        routes, discCase, rule, "machineDiscoverModels must assertLocalWriteAlive after readBoundedJsonBody",
      )
    }
  }

  const proxy = loadParsed(root, WRITE_FENCE_TARGET_FILES.credentialProxy, overrides)
  const startProxy = requireFn(out, proxy, "startCredentialProxy", rule)
  if (startProxy) {
    const fwd = calls(startProxy, ["forwardProxyRequest"], proxy.aliases)[0]
    assertFence(
      out,
      Boolean(fwd && calls(startProxy, ["capture"], proxy.aliases).length > 0
        && hasBefore(startProxy, ["assertCloudWriteAlive"], fwd.getStart(), proxy.aliases)),
      proxy, fwd ?? startProxy, rule,
      "startCredentialProxy must capture botWriteFence and assertCloudWriteAlive before forwardProxyRequest",
    )
    for (const pull of calls(startProxy, ["dispatchLocalInboxPull"], proxy.aliases)) {
      assertFence(out, wiresArg(pull, "assertWriteAlive"), proxy, pull, rule,
        "startCredentialProxy must wire assertWriteAlive into dispatchLocalInboxPull")
    }
  }
}

function checkDaemonWsHandlerFence(root: string, overrides: Overrides, out: WriteFenceViolation[]): void {
  const rule: WriteFenceRule = "daemon-ws-handler-fence"
  const ws = loadParsed(root, WRITE_FENCE_TARGET_FILES.daemonWsHandlers, overrides)
  const a = ws.aliases

  const onDeliver = requireFn(out, ws, "onDeliverImEvent", rule)
  if (onDeliver) {
    const ensure = calls(onDeliver, ["ensureBotRuntime"], a)[0]
    const enroll = calls(onDeliver, ["enrollAgent"], a)[0]
    const deliver = calls(onDeliver, ["deliver"], a)[0]
    assertFence(out, Boolean(ensure && hasBefore(onDeliver, ["capture"], ensure.getStart(), a)),
      ws, ensure ?? onDeliver, rule, "onDeliverImEvent must capture writeFence before ensureBotRuntime")
    assertFence(
      out,
      Boolean(ensure && enroll && hasBetween(onDeliver, ["checkImFence"], ensure.getStart(), enroll.getStart(), a)),
      ws, ensure ?? onDeliver, rule, "onDeliverImEvent must checkImFence after ensureBotRuntime",
    )
    assertFence(
      out,
      Boolean(enroll && deliver && hasBetween(onDeliver, ["checkImFence"], enroll.getStart(), deliver.getStart(), a)),
      ws, enroll ?? onDeliver, rule, "onDeliverImEvent must checkImFence after enrollAgent before deliver",
    )
  }

  const imCmd = findOnCommand(ws.sf, "email:approve_send")
  assertFence(out, Boolean(imCmd), ws, null, rule, 'Missing onCommand handler for "email:approve_send"')
  if (imCmd) {
    const hc = calls(imCmd, ["handleCommand"], a)[0]
    assertFence(
      out,
      Boolean(
        hc && hasBefore(imCmd, ["isValidBotPiiId"], hc.getStart(), a)
        && hasBefore(imCmd, ["isStopping"], hc.getStart(), a)
        && hasBefore(imCmd, ["capture"], hc.getStart(), a)
        && hasBefore(imCmd, ["check"], hc.getStart(), a),
      ),
      ws, hc ?? imCmd, rule, "IM/email handler must validate botId, isStopping, and writeFence before handleCommand",
    )
  }

  const piiCmd = findOnCommand(ws.sf, "pii:manage")
  assertFence(out, Boolean(piiCmd), ws, null, rule, 'Missing onCommand handler for "pii:manage"')
  if (piiCmd) {
    const list = calls(piiCmd, ["listMyBotsHttp"], a)[0]
    const manage = calls(piiCmd, ["manage"], a)[0]
    assertFence(
      out,
      Boolean(list && manage && hasBefore(piiCmd, ["capture"], list.getStart(), a)
        && hasBetween(piiCmd, ["check"], list.getStart(), manage.getStart(), a)
        && hasBetween(piiCmd, ["isStopping"], list.getStart(), manage.getStart(), a)),
      ws, manage ?? piiCmd, rule, "pii:manage must fence across listMyBotsHttp before localPiiStore.manage",
    )
  }

  const trigCmd = findOnCommand(ws.sf, "local_triggers:manage")
  assertFence(out, Boolean(trigCmd), ws, null, rule, 'Missing onCommand handler for "local_triggers:manage"')
  if (trigCmd) {
    const list = calls(trigCmd, ["listMyBotsHttp"], a)[0]
    const execOp = calls(trigCmd, ["executeLocalTriggersOperation"], a)[0]
    assertFence(
      out,
      Boolean(list && execOp && hasBefore(trigCmd, ["capture"], list.getStart(), a)
        && hasBetween(trigCmd, ["wasDeletedSince"], list.getStart(), execOp.getStart(), a)
        && hasBetween(trigCmd, ["check"], list.getStart(), execOp.getStart(), a)
        && hasBetween(trigCmd, ["isStopping"], list.getStart(), execOp.getStart(), a)),
      ws, execOp ?? trigCmd, rule,
      "local_triggers:manage must fence across listMyBotsHttp (wasDeletedSince + check + isStopping)",
    )
  }
}

function checkCloneAndWsDoFence(root: string, overrides: Overrides, out: WriteFenceViolation[]): void {
  const rule: WriteFenceRule = "clone-and-wsdo-write-fence"

  for (const [relPath, fnName, persistCall] of [
    [WRITE_FENCE_TARGET_FILES.clonesRuntime, "createClone", "launchCloneSession"],
    [WRITE_FENCE_TARGET_FILES.clonesLifecycle, "recoverCloneInHost", "recoverClone"],
  ] as const) {
    const parsed = loadParsed(root, relPath, overrides)
    const fn = requireFn(out, parsed, fnName, rule)
    if (!fn) continue
    const dm = calls(fn, ["createOwnerDmThread"], parsed.aliases)[0]
    const persist = calls(fn, [persistCall], parsed.aliases)[0]
    assertFence(
      out,
      Boolean(dm && persist
        && hasNodeMatching(fn, (n) => ts.isPropertyAccessExpression(n) && n.name.text === "clearEpochs")
        && hasBetween(fn, ["addPendingOwnerDmDelete"], dm.getStart(), persist.getStart(), parsed.aliases)
        && hasBetween(fn, ["resolveMainAgent"], dm.getStart(), persist.getStart(), parsed.aliases)
        && hasCatchCalling(fn, ["addPendingOwnerDmDelete"], parsed.aliases)),
      parsed, dm ?? fn, rule,
      `${fnName} must re-check clearEpochs/resolveMainAgent and roll back owner DM via addPendingOwnerDmDelete`,
    )
  }

  const telemetry = loadParsed(root, WRITE_FENCE_TARGET_FILES.wsDoTelemetry, overrides)
  const actFn = requireFn(out, telemetry, "handleActivityFrame", rule)
  if (actFn) {
    const a = telemetry.aliases
    const notify = calls(actFn, ["notifyUserOwnedBotRuntime"], a)[0]
    const reconcile = calls(actFn, ["reconcileWakeTypingOnActivity"], a)[0]
    const model = calls(actFn, ["recordBotModelObservation"], a)[0]
    const upgrade = calls(actFn, ["upgradePendingStaleClearForBot"], a)[0]
    assertFence(
      out,
      Boolean(notify && reconcile && model
        && hasBefore(actFn, ["isAborted"], notify.getStart(), a)
        && hasBefore(actFn, ["isAborted"], reconcile.getStart(), a)
        && hasBefore(actFn, ["isAborted"], model.getStart(), a)),
      telemetry, actFn, rule, "handleActivityFrame must gate runtime/typing/model writes with isAborted()",
    )
    assertFence(
      out, Boolean(upgrade && hasAfter(actFn, ["scheduleHeartbeatAlarm"], upgrade.getStart(), a, true)),
      telemetry, actFn, rule, "handleActivityFrame must call scheduleHeartbeatAlarm after stale-clear upgrade",
    )
  }

  const ready = loadParsed(root, WRITE_FENCE_TARGET_FILES.wsDoReady, overrides)
  const readyFn = requireFn(out, ready, "handleReadyFrame", rule)
  if (readyFn) {
    const a = ready.aliases
    const trans = calls(readyFn, ["transitionMachineSessionEpoch"], a)[0]
    assertFence(out, Boolean(trans && hasBefore(readyFn, ["isSupersededBeforeD1"], trans.getStart(), a)),
      ready, trans ?? readyFn, rule, "handleReadyFrame must check isSupersededBeforeD1 before session transition")
    const isHandleKeyCall = (c: ts.CallExpression) =>
      c.arguments.some((arg) => ts.isIdentifier(unwrap(arg)) && (unwrap(arg) as ts.Identifier).text === "HANDLE_KEY")
    const put = calls(readyFn, ["put"], a).find(isHandleKeyCall)
    const del = calls(readyFn, ["delete"], a).find(isHandleKeyCall)
    assertFence(
      out,
      Boolean(put && del && del.getStart() > put.getStart()
        && hasBefore(readyFn, ["isReadyEpochStillLive"], put.getStart(), a)
        && hasBefore(readyFn, ["abortIfOfflineSuperseded"], put.getStart(), a)
        && hasBetween(readyFn, ["isForceClosed"], put.getStart(), del.getStart(), a)),
      ready, put ?? readyFn, rule,
      "handleReadyFrame must fence HANDLE_KEY storage.put and roll back via storage.delete(HANDLE_KEY) on force-close",
    )
  }

  const presence = loadParsed(root, WRITE_FENCE_TARGET_FILES.wsDoPresence, overrides)
  const syncIdle = requireFn(out, presence, "syncIdleMachineOwnedBotRuntime", rule)
  if (syncIdle) {
    const notify = calls(syncIdle, ["notifyUserOwnedBotRuntime"], presence.aliases)[0]
    const clearStale = calls(syncIdle, ["clearPendingStaleClearState"], presence.aliases)[0]
    const genPos: number[] = []
    walkAst(syncIdle, (n) => {
      if (ts.isPropertyAccessExpression(n) && n.name.text === "pendingSyncMutationGen") genPos.push(n.getStart())
    })
    assertFence(
      out,
      Boolean(notify && clearStale && genPos.some((p) => p < notify.getStart())
        && genPos.some((p) => p > notify.getStart() && p < clearStale.getStart())),
      presence, syncIdle, rule,
      "syncIdleMachineOwnedBotRuntime must guard clearPendingStaleClearState with pendingSyncMutationGen",
    )
  }
}

export function scanWriteFenceViolations(root: string, sourceOverrides?: Overrides): WriteFenceViolation[] {
  const violations: WriteFenceViolation[] = []
  checkMailWriteFence(root, sourceOverrides, violations)
  checkRemoteComputerWriteFence(root, sourceOverrides, violations)
  checkImWechatAndProxyFence(root, sourceOverrides, violations)
  checkDaemonWsHandlerFence(root, sourceOverrides, violations)
  checkCloneAndWsDoFence(root, sourceOverrides, violations)
  return violations
}

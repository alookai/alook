import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  scanWriteFenceViolations,
  WRITE_FENCE_TARGET_FILES,
  type WriteFenceRule,
} from "./write-fence-contract"

const root = resolve(import.meta.dirname, "../../..")
const F = WRITE_FENCE_TARGET_FILES

function readTarget(relPath: string): string {
  return readFileSync(resolve(root, relPath), "utf8")
}

function mutateOnce(source: string, pattern: string | RegExp, replacement: string): string {
  const next = source.replace(pattern, replacement)
  expect(next, `Mutation did not match target snippet: ${String(pattern)}`).not.toBe(source)
  return next
}

function expectRuleViolated(
  relPath: string,
  mutatedSource: string,
  expectedRule: WriteFenceRule,
  detailFragment?: string,
): void {
  const violations = scanWriteFenceViolations(root, { [relPath]: mutatedSource })
  const msg = `Expected ${expectedRule} violation in ${relPath}`
    + `${detailFragment ? ` (${detailFragment})` : ""}, got: ${JSON.stringify(violations)}`
  expect(
    violations.some(
      (v) =>
        v.file === relPath
        && v.rule === expectedRule
        && (!detailFragment || v.detail.includes(detailFragment)),
    ),
    msg,
  ).toBe(true)
}

describe("Daemon & WS-DO canonical write-fence AST contract", () => {
  it("reports zero write-fence violations across the live repository", () => {
    expect(scanWriteFenceViolations(root)).toEqual([])
  })

  it("Rule 1 (mail-write-fence): single-point barrier deletions fail closed (RED->GREEN)", () => {
    const mailSrc = readTarget(F.proxyLocalMail)
    // 1a. Post-PII fence in prepareEmailOutbound.
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postPiiFenced = checkMailOutboundFence(ctx, connector);",
        "const postPiiFenced = null;",
      ),
      "mail-write-fence",
      "prepareEmailOutbound",
    )
    // 1b. Single-point deletion of post-sendDirect fence in executeEmailSend.
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postFenced = checkMailOutboundFence(ctx, connector);",
        "const postFenced = null;",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    // 1c. Single-point deletion & post-await bypass of sendDirect catch fence in executeEmailSend.
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const fenced = checkMailOutboundFence(ctx, connector);\n      if (fenced) return fenced;",
        "",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const fenced = checkMailOutboundFence(ctx, connector);\n      if (fenced) return fenced;",
        "await Promise.resolve();\n      const fenced = checkMailOutboundFence(ctx, connector);\n"
          + "      if (fenced) return fenced;",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    // 1c-2. P0-2: deleting postCardFenced or wrapping postFenced in conditional if(false) fails closed.
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postCardFenced = checkMailOutboundFence(ctx, connector);\n  if (postCardFenced) return postCardFenced;",
        "",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postFenced = checkMailOutboundFence(ctx, connector);\n    if (postFenced) return postFenced;",
        "if (false) { const postFenced = checkMailOutboundFence(ctx, connector); if (postFenced) return postFenced; }",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    // 1d. Single-point deletion of executeEmailDraft post-createDraft fence & buildMailOutboundDeps wiring fail closed.
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postDraftFenced = checkMailOutboundFence(ctx, prep.connector);\n"
          + "  if (postDraftFenced) return postDraftFenced;",
        "",
      ),
      "mail-write-fence",
      "executeEmailDraft",
    )
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "assertWriteAlive: ctx.assertWriteAlive, isWriteAlive: ctx.isWriteAlive,",
        "",
      ),
      "mail-write-fence",
      "buildMailOutboundDeps",
    )
    expectRuleViolated(
      F.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const res = await exec(buildMailOutboundDeps(deps, rateLimiter, ctx), parsed.data);",
        "const res = await exec(ctx as never, parsed.data);",
      ),
      "mail-write-fence",
      "createMailRoutes",
    )
    // 1e. Dropping isWriteAlive wiring on GmailConnector.sendDirect.
    const gmailSrc = readTarget(F.gmailConnector)
    expectRuleViolated(
      F.gmailConnector,
      mutateOnce(gmailSrc, "this.smtpClient({ isWriteAlive })", "this.smtpClient()"),
      "mail-write-fence",
      "sendDirect",
    )
    // 1f. Single-point deletion & dead/swallowed bypass of SMTP post-connect assertAlive in connectAndAuth.
    const smtpSrc = readTarget(F.smtpClient)
    expectRuleViolated(
      F.smtpClient,
      mutateOnce(smtpSrc, "this.socket = socket;\n    this.fence.assertAlive(socket);", "this.socket = socket;"),
      "mail-write-fence",
      "connectAndAuth",
    )
    expectRuleViolated(
      F.smtpClient,
      mutateOnce(
        smtpSrc,
        "this.socket = socket;\n    this.fence.assertAlive(socket);",
        "this.socket = socket;\n    if (false) { this.fence.assertAlive(socket); }",
      ),
      "mail-write-fence",
      "connectAndAuth",
    )
    expectRuleViolated(
      F.smtpClient,
      mutateOnce(
        smtpSrc,
        "this.socket = socket;\n    this.fence.assertAlive(socket);",
        "this.socket = socket;\n    try { this.fence.assertAlive(socket); } catch {}",
      ),
      "mail-write-fence",
      "connectAndAuth",
    )
    // 1g. Single-point deletion of IMAP intermediate assertAlive after readContinuation() in login & appendDraft.
    const imapSrc = readTarget(F.imapClient)
    expectRuleViolated(
      F.imapClient,
      mutateOnce(
        imapSrc,
        "await this.readContinuation();\n    this.fence.assertAlive(this.socket);",
        "await this.readContinuation();",
      ),
      "mail-write-fence",
      "login",
    )
    expectRuleViolated(
      F.imapClient,
      mutateOnce(
        imapSrc,
        "await this.readContinuation();\n    this.fence.assertAlive(this.socket);\n"
          + "    this.socket!.write(`${normalized}\\r\\n`);",
        "await this.readContinuation();\n    this.socket!.write(`${normalized}\\r\\n`);",
      ),
      "mail-write-fence",
      "appendDraft",
    )
  })

  it("Rule 2 (remote-computer-write-fence): single-point barrier deletions fail closed (RED->GREEN)", () => {
    const compSrc = readTarget(F.proxyLocalComputer)
    // 2a. Removing post-upload blob cleanup on fence in file_push.
    expectRuleViolated(
      F.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "      if (isFenced()) {\n        await cleanupPushBlob();\n        return null;\n      }",
        "      if (isFenced()) {\n        return null;\n      }",
      ),
      "remote-computer-write-fence",
      "cleanupPushBlob",
    )
    // 2b. Single-point deletions of intermediate fencePull after downloadAndOpenBlob & scanAttachmentForPii.
    expectRuleViolated(
      F.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "      if (await fencePull()) return null;\n      if (piiProxy) {",
        "      if (piiProxy) {",
      ),
      "remote-computer-write-fence",
      "handleRemoteBinaryTransfer",
    )
    expectRuleViolated(
      F.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "        if (await fencePull()) return null;\n      }\n      const written = await atomicWriteBinaryFile(",
        "      }\n      const written = await atomicWriteBinaryFile(",
      ),
      "remote-computer-write-fence",
      "handleRemoteBinaryTransfer",
    )
    // 2c. Single-point deletion of intermediate isFenced after requestTransferTicket in handleLocalComputerRoute.
    expectRuleViolated(
      F.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);\n"
          + "      if (isFenced()) return;",
        "const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);",
      ),
      "remote-computer-write-fence",
      "handleLocalComputerRoute",
    )
    // 2d. Dropping assertWriteAlive wiring into materializeRemoteScreenshotsAsync.
    expectRuleViolated(
      F.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "...(deps.assertWriteAlive ? { assertWriteAlive: deps.assertWriteAlive } : {}),",
        "",
      ),
      "remote-computer-write-fence",
      "materializeRemoteScreenshotsAsync",
    )
  })

  it("Rule 3 (im-wechat-outbound-fence): single-point deletions & fail-closed guards (RED->GREEN)", () => {
    const imMgrSrc = readTarget(F.imConnectorManager)
    // 3a. Bare console.log(this.stopped) or placing if (this.stopped) AFTER this.report() fails closed.
    expectRuleViolated(
      F.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "if (this.stopped) return;\n    this.report({",
        "console.log(this.stopped);\n    this.report({",
      ),
      "im-wechat-outbound-fence",
      "reportEmailOutboundDelivery",
    )
    expectRuleViolated(
      F.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "if (this.stopped) return;\n    this.report({\n"
          + "      triggerId: input.triggerId, botId: input.botId, direction: \"outbound\", "
          + "status: input.ok ? \"dispatched\" : \"failed\",\n"
          + "      eventType: \"email.reply\", summary: summarize(input.summary), "
          + "lastError: input.lastError ? truncate(input.lastError, 240) : null,\n"
          + "      occurredAtMs: Date.now(), recordAuditWake: false,\n    });",
        "this.report({\n"
          + "      triggerId: input.triggerId, botId: input.botId, direction: \"outbound\", "
          + "status: input.ok ? \"dispatched\" : \"failed\",\n"
          + "      eventType: \"email.reply\", summary: summarize(input.summary), "
          + "lastError: input.lastError ? truncate(input.lastError, 240) : null,\n"
          + "      occurredAtMs: Date.now(), recordAuditWake: false,\n    });\n    if (this.stopped) return;",
      ),
      "im-wechat-outbound-fence",
      "reportEmailOutboundDelivery",
    )
    // R3 P1-3(3): dead-branch or closure-wrapped if (this.stopped) return fails closed.
    expectRuleViolated(
      F.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "if (this.stopped) return;\n    this.report({",
        "if (false) { if (this.stopped) return; }\n    this.report({",
      ),
      "im-wechat-outbound-fence",
      "reportEmailOutboundDelivery",
    )
    expectRuleViolated(
      F.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "if (this.stopped) return;\n    this.report({",
        "const noop = () => { if (this.stopped) return; };\n    this.report({",
      ),
      "im-wechat-outbound-fence",
      "reportEmailOutboundDelivery",
    )
    // 3b. Dropping or passing undefined for opts in sendExternalReply fails closed.
    expectRuleViolated(
      F.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "await adapter.sendMessage(externalRef, text, attachments, opts)",
        "await adapter.sendMessage(externalRef, text, attachments, undefined)",
      ),
      "im-wechat-outbound-fence",
      "sendExternalReply",
    )
    // 3c. Single-point deletion of first-fetch blockedAfterUrl in uploadOutboundMediaToCdn.
    const wxMediaSrc = readTarget(F.wechatMedia)
    expectRuleViolated(
      F.wechatMedia,
      mutateOnce(
        wxMediaSrc,
        "const blockedAfterUrl = checkWeChatOutboundAlive(ctx);\n    if (blockedAfterUrl) return blockedAfterUrl;",
        "",
      ),
      "im-wechat-outbound-fence",
      "uploadOutboundMediaToCdn",
    )
    // 3d. Single-point deletion of post-fetch fence in postSendMessageItems.
    const wxOutSrc = readTarget(F.wechatOutbound)
    expectRuleViolated(
      F.wechatOutbound,
      mutateOnce(
        wxOutSrc,
        "const blockedAfter = checkWeChatOutboundAlive(ctx);\n      if (blockedAfter) return blockedAfter;",
        "",
      ),
      "im-wechat-outbound-fence",
      "postSendMessageItems",
    )
    // 3e. Fail-closed when pre-body or post-body assertWriteAlive is dropped in LocalCapabilityHost.executeRoute.
    const hostSrc = readTarget(F.localCapabilityHost)
    expectRuleViolated(
      F.localCapabilityHost,
      mutateOnce(
        hostSrc,
        "if (writeFenceEnabled && !assertWriteAlive()) {\n      req.resume?.();\n      return;\n    }",
        "",
      ),
      "im-wechat-outbound-fence",
      "executeRoute",
    )
    expectRuleViolated(
      F.localCapabilityHost,
      mutateOnce(
        hostSrc,
        "body = await readLocalJsonBody(req, bodyPolicy);\n"
          + "        if (res.destroyed || (writeFenceEnabled && !assertWriteAlive())) return;",
        "body = await readLocalJsonBody(req, bodyPolicy);\n"
          + "        if (res.destroyed) return;",
      ),
      "im-wechat-outbound-fence",
      "executeRoute",
    )
    expectRuleViolated(
      F.localCapabilityHost,
      mutateOnce(
        hostSrc,
        "const auth = this.authorizeRequest(input, matched.spec.audience === \"main_only\");",
        "const auth = null as never;",
      ),
      "im-wechat-outbound-fence",
      "handleLocalOnly",
    )
    // 3f. Dropping assertWriteAlive, handleLocalOnly, or writeFenceToken wiring in credential-proxy fails closed.
    const proxySrc = readTarget(F.credentialProxy)
    expectRuleViolated(
      F.credentialProxy,
      mutateOnce(
        proxySrc,
        "await capabilityHost.handleLocalOnly({ req, res, method, pathname, requestUrl, matched });",
        "return;",
      ),
      "im-wechat-outbound-fence",
      "handleLocalOnly",
    )
    expectRuleViolated(
      F.credentialProxy,
      mutateOnce(
        proxySrc,
        "log: ctx.log, assertWriteAlive: ctx.assertWriteAlive, onPiiError: ctx.reportPiiError,",
        "log: ctx.log, onPiiError: ctx.reportPiiError,",
      ),
      "im-wechat-outbound-fence",
      "handleLocalComputerRoute",
    )
    expectRuleViolated(
      F.credentialProxy,
      mutateOnce(proxySrc, "writeFenceToken,\n          extFiltered,", "extFiltered,"),
      "im-wechat-outbound-fence",
      "tryHandleLocalFirst",
    )
    // 3g. Dropping assertWriteAlive wiring into dispatchLocalInboxPull or post-readJson in createPiiRoute fails closed.
    expectRuleViolated(
      F.credentialProxy,
      mutateOnce(proxySrc, "assertWriteAlive: assertCloudWriteAlive,", ""),
      "im-wechat-outbound-fence",
      "dispatchLocalInboxPull",
    )
    const piiSrc = readTarget(F.piiProxy)
    expectRuleViolated(
      F.piiProxy,
      mutateOnce(
        piiSrc,
        "if (ctx.method !== \"GET\" && (ctx.res.destroyed || !ctx.assertWriteAlive())) return { handled: true };",
        "if (ctx.method !== \"GET\" && ctx.res.destroyed) return { handled: true };",
      ),
      "im-wechat-outbound-fence",
      "createPiiRoute",
    )
  })

  it("Rule 4 (daemon-ws-handler-fence): single-point deletions fail closed (RED->GREEN)", () => {
    const wsSrc = readTarget(F.daemonWsHandlers)
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "await botSync.enrollAgent(botId);\n      checkImFence();",
        "await botSync.enrollAgent(botId);",
      ),
      "daemon-ws-handler-fence",
      "onDeliverImEvent",
    )
    // P0-2: replacing capture-bound `if (fence)` guard with `if (false)` fails closed.
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "    if (fence) {\n      const cacheReady = botSync.isBotCacheReady?.() ?? false;",
        "    if (false) {\n      const cacheReady = botSync.isBotCacheReady?.() ?? false;",
      ),
      "daemon-ws-handler-fence",
      "email:approve_send",
    )
    // R3 P1-3(2): reassigning fence or inserting trailing await inside `if (fence)` fails closed.
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "const fence = !isDeleteConfig ? botSync.writeFence?.capture(command.botId) : undefined;\n    if (fence) {",
        "let fence = !isDeleteConfig ? botSync.writeFence?.capture(command.botId) : undefined;\n"
          + "    fence = undefined;\n    if (fence) {",
      ),
      "daemon-ws-handler-fence",
      "email:approve_send",
    )
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "      if (status !== \"ok\") {\n        reportImFenced(status);\n"
          + "        return WS_CONTROL_COMMAND_CONSUMED;\n      }\n    }",
        "      if (status !== \"ok\") {\n        reportImFenced(status);\n"
          + "        return WS_CONTROL_COMMAND_CONSUMED;\n      }\n      await Promise.resolve();\n    }",
      ),
      "daemon-ws-handler-fence",
      "email:approve_send",
    )
    const piiFenceSnippet =
      "const fenceStatus = fence\n"
      + "          ? botSync.writeFence.check(fence, { requireCached: false })\n"
      + '          : "ok";'
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(wsSrc, piiFenceSnippet, 'const fenceStatus = "ok";'),
      "daemon-ws-handler-fence",
      "pii:manage",
    )
    expectRuleViolated(
      F.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "const deletedMidAwait = Boolean(fence && botSync.writeFence?.wasDeletedSince?.(fence));",
        "const deletedMidAwait = false;",
      ),
      "daemon-ws-handler-fence",
      "local_triggers:manage",
    )
  })

  it("Rule 5 (clone-and-wsdo-write-fence): single-point deletions & exiting prop guard (RED->GREEN)", () => {
    const clonesSrc = readTarget(F.clonesRuntime)
    // Single-point deletion of catch addPendingOwnerDmDelete alone (pre-persist call remains intact).
    expectRuleViolated(
      F.clonesRuntime,
      mutateOnce(
        clonesSrc,
        "        && !this.store.findByOwnerDmChannelId(agentId, ownerDm.channelId)\n      ) {\n"
          + "        this.store.addPendingOwnerDmDelete(agentId, ownerDm.channelId);",
        "        && !this.store.findByOwnerDmChannelId(agentId, ownerDm.channelId)\n      ) {",
      ),
      "clone-and-wsdo-write-fence",
      "createClone",
    )

    const telemetrySrc = readTarget(F.wsDoTelemetry)
    // Single-point deletion of isAborted guard before reconcileWakeTypingOnActivity.
    expectRuleViolated(
      F.wsDoTelemetry,
      mutateOnce(
        telemetrySrc,
        "if (!isAborted()) {\n      await reconcileWakeTypingOnActivity(",
        "if (true) {\n      await reconcileWakeTypingOnActivity(",
      ),
      "clone-and-wsdo-write-fence",
      "handleActivityFrame",
    )

    const readySrc = readTarget(F.wsDoReady)
    // Single-point deletion of pre-put isReadyEpochStillLive check alone.
    expectRuleViolated(
      F.wsDoReady,
      mutateOnce(
        readySrc,
        "    if (!(await isReadyEpochStillLive(context, identity))) {\n"
          + "      if (!isForceClosed()) await recoverClosedReady(context, identity, startForceCloseGen)\n"
          + "      return true\n    }\n    if (await abortIfOfflineSuperseded()) return true",
        "    if (await abortIfOfflineSuperseded()) return true",
      ),
      "clone-and-wsdo-write-fence",
      "handleReadyFrame",
    )
    // Single-point deletion of pre-put abortIfOfflineSuperseded check alone.
    expectRuleViolated(
      F.wsDoReady,
      mutateOnce(
        readySrc,
        "    if (await abortIfOfflineSuperseded()) return true\n\n"
          + "    await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY",
        "    await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY",
      ),
      "clone-and-wsdo-write-fence",
      "handleReadyFrame",
    )

    // R3 P1-3(1): dead closure or wrong key in post-put HANDLE_KEY rollback delete fails closed.
    expectRuleViolated(
      F.wsDoReady,
      mutateOnce(
        readySrc,
        "await context.ctx.storage.delete(HANDLE_KEY)",
        "const noop = () => context.ctx.storage.delete(HANDLE_KEY)",
      ),
      "clone-and-wsdo-write-fence",
      "handleReadyFrame",
    )
    expectRuleViolated(
      F.wsDoReady,
      mutateOnce(
        readySrc,
        "await context.ctx.storage.delete(HANDLE_KEY)",
        "await context.ctx.storage.delete(OTHER_KEY)",
      ),
      "clone-and-wsdo-write-fence",
      "handleReadyFrame",
    )

    const presenceSrc = readTarget(F.wsDoPresence)
    // Non-exiting bare reference or post-guard await barrier before clearPendingStaleClearState fails closed.
    expectRuleViolated(
      F.wsDoPresence,
      mutateOnce(
        presenceSrc,
        "if (synced && sync.pendingSyncMutationGen !== startGen)",
        "void sync.pendingSyncMutationGen; if (false)",
      ),
      "clone-and-wsdo-write-fence",
      "pendingSyncMutationGen",
    )
    expectRuleViolated(
      F.wsDoPresence,
      mutateOnce(
        presenceSrc,
        "    sync.pendingOwnedBotRuntimeSync = !synced\n    if (synced) clearPendingStaleClearState(sync)",
        "    await Promise.resolve()\n    sync.pendingOwnedBotRuntimeSync = !synced\n"
          + "    if (synced) clearPendingStaleClearState(sync)",
      ),
      "clone-and-wsdo-write-fence",
      "pendingSyncMutationGen",
    )
  })
})

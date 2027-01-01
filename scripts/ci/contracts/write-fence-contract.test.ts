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

type MutationCase = readonly [pattern: string | RegExp, replacement: string, detail?: string]

function assertMutationsViolate(
  relPath: string,
  expectedRule: WriteFenceRule,
  cases: readonly MutationCase[],
): void {
  const src = readTarget(relPath)
  for (const [pattern, replacement, detail] of cases) {
    expectRuleViolated(relPath, mutateOnce(src, pattern, replacement), expectedRule, detail)
  }
}

describe("Daemon & WS-DO canonical write-fence AST contract", () => {
  it("reports zero write-fence violations across the live repository", () => {
    expect(scanWriteFenceViolations(root)).toEqual([])
  })

  it("Rule 1 (mail-write-fence): single-point barrier deletions fail closed (RED->GREEN)", () => {
    const catchFence = "const fenced = checkMailOutboundFence(ctx, connector);\n      if (fenced) return fenced;"
    const smtpConnect = "this.socket = socket;\n    this.fence.assertAlive(socket);"

    assertMutationsViolate(F.proxyLocalMail, "mail-write-fence", [
      // 1a. Post-PII fence in prepareEmailOutbound.
      [
        "const postPiiFenced = checkMailOutboundFence(ctx, connector);",
        "const postPiiFenced = null;",
        "prepareEmailOutbound",
      ],
      // 1b. Single-point deletion of post-sendDirect fence in executeEmailSend.
      [
        "const postFenced = checkMailOutboundFence(ctx, connector);",
        "const postFenced = null;",
        "executeEmailSend",
      ],
      // 1c. Single-point deletion & post-await bypass of sendDirect catch fence in executeEmailSend.
      [catchFence, "", "executeEmailSend"],
      [catchFence, `await Promise.resolve();\n      ${catchFence}`, "executeEmailSend"],
      // 1c-2. P0-2: deleting postCardFenced or wrapping postFenced in conditional if(false) fails closed.
      [
        "const postCardFenced = checkMailOutboundFence(ctx, connector);\n  if (postCardFenced) return postCardFenced;",
        "",
        "executeEmailSend",
      ],
      [
        "const postFenced = checkMailOutboundFence(ctx, connector);\n    if (postFenced) return postFenced;",
        "if (false) { const postFenced = checkMailOutboundFence(ctx, connector); if (postFenced) return postFenced; }",
        "executeEmailSend",
      ],
      // 1d. Single-point deletion of executeEmailDraft post-createDraft fence & buildMailOutboundDeps wiring.
      [
        "const postDraftFenced = checkMailOutboundFence(ctx, prep.connector);\n"
          + "  if (postDraftFenced) return postDraftFenced;",
        "",
        "executeEmailDraft",
      ],
      [
        "assertWriteAlive: ctx.assertWriteAlive, isWriteAlive: ctx.isWriteAlive,",
        "",
        "buildMailOutboundDeps",
      ],
      [
        "const res = await exec(buildMailOutboundDeps(deps, rateLimiter, ctx), parsed.data);",
        "const res = await exec(ctx as never, parsed.data);",
        "createMailRoutes",
      ],
    ])

    // 1e. Dropping isWriteAlive wiring on GmailConnector.sendDirect.
    assertMutationsViolate(F.gmailConnector, "mail-write-fence", [
      ["this.smtpClient({ isWriteAlive })", "this.smtpClient()", "sendDirect"],
    ])

    // 1f. Single-point deletion & dead/swallowed bypass of SMTP post-connect assertAlive in connectAndAuth.
    assertMutationsViolate(F.smtpClient, "mail-write-fence", [
      [smtpConnect, "this.socket = socket;", "connectAndAuth"],
      [smtpConnect, "this.socket = socket;\n    if (false) { this.fence.assertAlive(socket); }", "connectAndAuth"],
      [smtpConnect, "this.socket = socket;\n    try { this.fence.assertAlive(socket); } catch {}", "connectAndAuth"],
    ])

    // 1g. Single-point deletion of IMAP intermediate assertAlive after readContinuation() in login & appendDraft.
    assertMutationsViolate(F.imapClient, "mail-write-fence", [
      [
        "await this.readContinuation();\n    this.fence.assertAlive(this.socket);",
        "await this.readContinuation();",
        "login",
      ],
      [
        "await this.readContinuation();\n    this.fence.assertAlive(this.socket);\n"
          + "    this.socket!.write(`${normalized}\\r\\n`);",
        "await this.readContinuation();\n    this.socket!.write(`${normalized}\\r\\n`);",
        "appendDraft",
      ],
    ])
  })

  it("Rule 2 (remote-computer-write-fence): single-point barrier deletions fail closed (RED->GREEN)", () => {
    assertMutationsViolate(F.proxyLocalComputer, "remote-computer-write-fence", [
      // 2a. Removing post-upload blob cleanup on fence in file_push.
      [
        "      if (isFenced()) {\n        await cleanupPushBlob();\n        return null;\n      }",
        "      if (isFenced()) {\n        return null;\n      }",
        "cleanupPushBlob",
      ],
      // 2b. Single-point deletions of intermediate fencePull after downloadAndOpenBlob & scanAttachmentForPii.
      [
        "      if (await fencePull()) return null;\n      if (piiProxy) {",
        "      if (piiProxy) {",
        "handleRemoteBinaryTransfer",
      ],
      [
        "        if (await fencePull()) return null;\n      }\n      const written = await atomicWriteBinaryFile(",
        "      }\n      const written = await atomicWriteBinaryFile(",
        "handleRemoteBinaryTransfer",
      ],
      // 2c. Single-point deletion of intermediate isFenced after requestTransferTicket in handleLocalComputerRoute.
      [
        "const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);\n"
          + "      if (isFenced()) return;",
        "const ticketRes = await deps.remoteTunnel.requestTransferTicket(remoteMachineId, reg);",
        "handleLocalComputerRoute",
      ],
      // 2d. Dropping assertWriteAlive wiring into materializeRemoteScreenshotsAsync.
      [
        "...(deps.assertWriteAlive ? { assertWriteAlive: deps.assertWriteAlive } : {}),",
        "",
        "materializeRemoteScreenshotsAsync",
      ],
    ])
  })

  it("Rule 3 (im-wechat-outbound-fence): single-point deletions & fail-closed guards (RED->GREEN)", () => {
    const emailReportBody = "this.report({\n"
      + "      triggerId: input.triggerId, botId: input.botId, direction: \"outbound\", "
      + "status: input.ok ? \"dispatched\" : \"failed\",\n"
      + "      eventType: \"email.reply\", summary: summarize(input.summary), "
      + "lastError: input.lastError ? truncate(input.lastError, 240) : null,\n"
      + "      occurredAtMs: Date.now(), recordAuditWake: false,\n    });"

    assertMutationsViolate(F.imConnectorManager, "im-wechat-outbound-fence", [
      // 3a. Bare console.log(this.stopped) or placing if (this.stopped) AFTER this.report() fails closed.
      [
        "if (this.stopped) return;\n    this.report({",
        "console.log(this.stopped);\n    this.report({",
        "reportEmailOutboundDelivery",
      ],
      [
        `if (this.stopped) return;\n    ${emailReportBody}`,
        `${emailReportBody}\n    if (this.stopped) return;`,
        "reportEmailOutboundDelivery",
      ],
      // R3 P1-3(3): dead-branch or closure-wrapped if (this.stopped) return fails closed.
      [
        "if (this.stopped) return;\n    this.report({",
        "if (false) { if (this.stopped) return; }\n    this.report({",
        "reportEmailOutboundDelivery",
      ],
      [
        "if (this.stopped) return;\n    this.report({",
        "const noop = () => { if (this.stopped) return; };\n    this.report({",
        "reportEmailOutboundDelivery",
      ],
      // 3b. Dropping or passing undefined for opts in sendExternalReply fails closed.
      [
        "await adapter.sendMessage(externalRef, text, attachments, opts)",
        "await adapter.sendMessage(externalRef, text, attachments, undefined)",
        "sendExternalReply",
      ],
    ])

    // 3c. Single-point deletion of first-fetch blockedAfterUrl in uploadOutboundMediaToCdn.
    assertMutationsViolate(F.wechatMedia, "im-wechat-outbound-fence", [
      [
        "const blockedAfterUrl = checkWeChatOutboundAlive(ctx);\n    if (blockedAfterUrl) return blockedAfterUrl;",
        "",
        "uploadOutboundMediaToCdn",
      ],
    ])

    // 3d. Single-point deletion of post-fetch fence in postSendMessageItems.
    assertMutationsViolate(F.wechatOutbound, "im-wechat-outbound-fence", [
      [
        "const blockedAfter = checkWeChatOutboundAlive(ctx);\n      if (blockedAfter) return blockedAfter;",
        "",
        "postSendMessageItems",
      ],
    ])

    // 3e. Fail-closed when pre-body or post-body assertWriteAlive is dropped in LocalCapabilityHost.executeRoute.
    assertMutationsViolate(F.localCapabilityHost, "im-wechat-outbound-fence", [
      [
        "if (writeFenceEnabled && !assertWriteAlive()) {\n      req.resume?.();\n      return;\n    }",
        "",
        "executeRoute",
      ],
      [
        "body = await readLocalJsonBody(req, bodyPolicy);\n"
          + "        if (res.destroyed || (writeFenceEnabled && !assertWriteAlive())) return;",
        "body = await readLocalJsonBody(req, bodyPolicy);\n        if (res.destroyed) return;",
        "executeRoute",
      ],
      [
        "const auth = this.authorizeRequest(input, matched.spec.audience === \"main_only\");",
        "const auth = null as never;",
        "handleLocalOnly",
      ],
    ])

    // 3f-3g. Dropping assertWriteAlive, handleLocalOnly, or writeFenceToken wiring in credential-proxy / piiProxy.
    assertMutationsViolate(F.credentialProxy, "im-wechat-outbound-fence", [
      [
        "await capabilityHost.handleLocalOnly({ req, res, method, pathname, requestUrl, matched });",
        "return;",
        "handleLocalOnly",
      ],
      [
        "log: ctx.log, assertWriteAlive: ctx.assertWriteAlive, onPiiError: ctx.reportPiiError,",
        "log: ctx.log, onPiiError: ctx.reportPiiError,",
        "handleLocalComputerRoute",
      ],
      ["writeFenceToken,\n          extFiltered,", "extFiltered,", "tryHandleLocalFirst"],
      ["assertWriteAlive: assertCloudWriteAlive,", "", "dispatchLocalInboxPull"],
    ])
    assertMutationsViolate(F.piiProxy, "im-wechat-outbound-fence", [
      [
        "if (ctx.method !== \"GET\" && (ctx.res.destroyed || !ctx.assertWriteAlive())) return { handled: true };",
        "if (ctx.method !== \"GET\" && ctx.res.destroyed) return { handled: true };",
        "createPiiRoute",
      ],
    ])
  })

  it("Rule 4 (daemon-ws-handler-fence): single-point deletions fail closed (RED->GREEN)", () => {
    const piiFenceSnippet =
      "const fenceStatus = fence\n"
      + "          ? botSync.writeFence.check(fence, { requireCached: false })\n"
      + '          : "ok";'

    assertMutationsViolate(F.daemonWsHandlers, "daemon-ws-handler-fence", [
      [
        "await botSync.enrollAgent(botId);\n      checkImFence();",
        "await botSync.enrollAgent(botId);",
        "onDeliverImEvent",
      ],
      // P0-2: replacing capture-bound `if (fence)` guard with `if (false)` fails closed.
      [
        "    if (fence) {\n      const cacheReady = botSync.isBotCacheReady?.() ?? false;",
        "    if (false) {\n      const cacheReady = botSync.isBotCacheReady?.() ?? false;",
        "email:approve_send",
      ],
      // R3 P1-3(2): reassigning fence or inserting trailing await inside `if (fence)` fails closed.
      [
        "const fence = !isDeleteConfig ? botSync.writeFence?.capture(command.botId) : undefined;\n    if (fence) {",
        "let fence = !isDeleteConfig ? botSync.writeFence?.capture(command.botId) : undefined;\n"
          + "    fence = undefined;\n    if (fence) {",
        "email:approve_send",
      ],
      [
        "      if (status !== \"ok\") {\n        reportImFenced(status);\n"
          + "        return WS_CONTROL_COMMAND_CONSUMED;\n      }\n    }",
        "      if (status !== \"ok\") {\n        reportImFenced(status);\n"
          + "        return WS_CONTROL_COMMAND_CONSUMED;\n      }\n      await Promise.resolve();\n    }",
        "email:approve_send",
      ],
      [piiFenceSnippet, 'const fenceStatus = "ok";', "pii:manage"],
      [
        "const deletedMidAwait = Boolean(fence && botSync.writeFence?.wasDeletedSince?.(fence));",
        "const deletedMidAwait = false;",
        "local_triggers:manage",
      ],
    ])
  })

  it("Rule 5 (clone-and-wsdo-write-fence): single-point deletions & exiting prop guard (RED->GREEN)", () => {
    // Single-point deletion of catch addPendingOwnerDmDelete alone (pre-persist call remains intact).
    assertMutationsViolate(F.clonesRuntime, "clone-and-wsdo-write-fence", [
      [
        "          && !this.store.findByOwnerDmChannelId(agentId, ownerDm.channelId)\n        ) {\n"
          + "          this.store.addPendingOwnerDmDelete(agentId, ownerDm.channelId);",
        "          && !this.store.findByOwnerDmChannelId(agentId, ownerDm.channelId)\n        ) {",
        "createClone",
      ],
    ])

    // Single-point deletion of isAborted guard before reconcileWakeTypingOnActivity.
    assertMutationsViolate(F.wsDoTelemetry, "clone-and-wsdo-write-fence", [
      [
        "if (!isAborted()) {\n      await reconcileWakeTypingOnActivity(",
        "if (true) {\n      await reconcileWakeTypingOnActivity(",
        "handleActivityFrame",
      ],
    ])

    // Single-point deletions & dead/wrong-key rollback delete in handleReadyFrame.
    assertMutationsViolate(F.wsDoReady, "clone-and-wsdo-write-fence", [
      [
        "    if (!(await isReadyEpochStillLive(context, identity))) {\n"
          + "      if (!isForceClosed()) await recoverClosedReady(context, identity, startForceCloseGen)\n"
          + "      return true\n    }\n    if (await abortIfOfflineSuperseded()) return true",
        "    if (await abortIfOfflineSuperseded()) return true",
        "handleReadyFrame",
      ],
      [
        "    if (await abortIfOfflineSuperseded()) return true\n\n"
          + "    await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY",
        "    await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY",
        "handleReadyFrame",
      ],
      [
        "await context.ctx.storage.delete(HANDLE_KEY)",
        "const noop = () => context.ctx.storage.delete(HANDLE_KEY)",
        "handleReadyFrame",
      ],
      [
        "await context.ctx.storage.delete(HANDLE_KEY)",
        "await context.ctx.storage.delete(OTHER_KEY)",
        "handleReadyFrame",
      ],
    ])

    // Non-exiting bare reference or post-guard await barrier before clearPendingStaleClearState.
    assertMutationsViolate(F.wsDoPresence, "clone-and-wsdo-write-fence", [
      [
        "if (synced && sync.pendingSyncMutationGen !== startGen)",
        "void sync.pendingSyncMutationGen; if (false)",
        "pendingSyncMutationGen",
      ],
      [
        "    sync.pendingOwnedBotRuntimeSync = !synced\n    if (synced) clearPendingStaleClearState(sync)",
        "    await Promise.resolve()\n    sync.pendingOwnedBotRuntimeSync = !synced\n"
          + "    if (synced) clearPendingStaleClearState(sync)",
        "pendingSyncMutationGen",
      ],
    ])
  })
})

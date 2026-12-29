import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  scanWriteFenceViolations,
  WRITE_FENCE_TARGET_FILES,
  type WriteFenceRule,
} from "./write-fence-contract"

const root = resolve(import.meta.dirname, "../../..")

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

  it("Rule 1 (mail-write-fence): catches unfenced mail/Gmail/SMTP/IMAP write exits (RED->GREEN)", () => {
    const mailSrc = readTarget(WRITE_FENCE_TARGET_FILES.proxyLocalMail)
    // 1a. Removing post-PII fence in prepareEmailOutbound fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "const postPiiFenced = checkMailOutboundFence(ctx, connector);",
        "const postPiiFenced = null;",
      ),
      "mail-write-fence",
      "prepareEmailOutbound",
    )
    // 1b. Dropping isWriteAlive wiring on connector.sendDirect fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "ctx.isWriteAlive ? { isWriteAlive: ctx.isWriteAlive } : undefined,",
        "undefined,",
      ),
      "mail-write-fence",
      "executeEmailSend",
    )
    // 1c. Removing pre-claim fence in executeEmailApproveSendCommand fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalMail,
      mutateOnce(mailSrc, "const preClaimFenced = fenceFailure();", "const preClaimFenced = null;"),
      "mail-write-fence",
      "executeEmailApproveSendCommand",
    )

    // 1d. Removing isWriteAlive check in GmailConnector.sendDirect fails.
    const gmailSrc = readTarget(WRITE_FENCE_TARGET_FILES.gmailConnector)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.gmailConnector,
      mutateOnce(
        gmailSrc,
        "this.smtpClient({ isWriteAlive })",
        "this.smtpClient()",
      ),
      "mail-write-fence",
      "sendDirect",
    )

    // 1e. Removing EmailSocketFence assertAlive in SMTP & IMAP clients fails.
    const smtpSrc = readTarget(WRITE_FENCE_TARGET_FILES.smtpClient)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.smtpClient,
      mutateOnce(smtpSrc, /this\.fence\.assertAlive\([^)]*\);/g, ""),
      "mail-write-fence",
      "assertAlive",
    )
    const imapSrc = readTarget(WRITE_FENCE_TARGET_FILES.imapClient)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.imapClient,
      mutateOnce(imapSrc, /this\.fence\.assertAlive\([^)]*\);/g, ""),
      "mail-write-fence",
      "assertAlive",
    )
    // 1f. Gutting checkMailOutboundFence helper fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalMail,
      mutateOnce(
        mailSrc,
        "if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) {",
        "if (false) {",
      ),
      "mail-write-fence",
      "checkMailOutboundFence",
    )
  })

  it("Rule 2 (remote-computer-write-fence): catches unfenced remote computer writes (RED->GREEN)", () => {
    const compSrc = readTarget(WRITE_FENCE_TARGET_FILES.proxyLocalComputer)

    // 2a. Removing post-upload blob cleanup on fence in file_push fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalComputer,
      mutateOnce(
        compSrc,
        `      if (isFenced()) {\n        await cleanupPushBlob();\n        return null;\n      }`,
        `      if (isFenced()) {\n        return null;\n      }`,
      ),
      "remote-computer-write-fence",
      "cleanupPushBlob",
    )

    // 2b. Dropping assertWriteAlive wiring into materializeRemoteScreenshotsAsync fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalComputer,
      mutateOnce(
        compSrc,
        "...(deps.assertWriteAlive ? { assertWriteAlive: deps.assertWriteAlive } : {}),",
        "",
      ),
      "remote-computer-write-fence",
      "materializeRemoteScreenshotsAsync",
    )

    // 2c. Removing post-atomicWriteBinaryFile fence check fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalComputer,
      mutateOnce(
        compSrc,
        /const written = await atomicWriteBinaryFile\([^\n]+\);\n\s*if \(isFenced\(\)\) return null;/,
        "const written = await atomicWriteBinaryFile(stepParams.saveTo, plaintext, \"saveTo\", \"readFile\");",
      ),
      "remote-computer-write-fence",
      "atomicWriteBinaryFile",
    )
  })

  it("Rule 3 (im-wechat-outbound-fence): catches unfenced WeChat / IM / proxy writes (RED->GREEN)", () => {
    const imMgrSrc = readTarget(WRITE_FENCE_TARGET_FILES.imConnectorManager)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.imConnectorManager,
      mutateOnce(
        imMgrSrc,
        "await adapter.sendMessage(externalRef, text, attachments, opts)",
        "await adapter.sendMessage(externalRef, text, attachments)",
      ),
      "im-wechat-outbound-fence",
      "sendExternalReply",
    )

    const wxOutSrc = readTarget(WRITE_FENCE_TARGET_FILES.wechatOutbound)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wechatOutbound,
      mutateOnce(wxOutSrc, "const blockedBefore = checkWeChatOutboundAlive(ctx);", "const blockedBefore = null;"),
      "im-wechat-outbound-fence",
      "postSendMessageItems",
    )

    const wxMediaSrc = readTarget(WRITE_FENCE_TARGET_FILES.wechatMedia)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wechatMedia,
      mutateOnce(wxMediaSrc, "const blockedAfterCdn = checkWeChatOutboundAlive(ctx);", "const blockedAfterCdn = null;"),
      "im-wechat-outbound-fence",
      "uploadOutboundMediaToCdn",
    )

    const routesSrc = readTarget(WRITE_FENCE_TARGET_FILES.proxyLocalRoutes)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalRoutes,
      mutateOnce(
        routesSrc,
        "await handleLocalPii(req, res, localVerdict.reg.agentId, piiProxy, log, assertWriteAlive);",
        "await handleLocalPii(req, res, localVerdict.reg.agentId, piiProxy, log);",
      ),
      "im-wechat-outbound-fence",
      'case "piiLocal"',
    )

    const proxySrc = readTarget(WRITE_FENCE_TARGET_FILES.credentialProxy)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.credentialProxy,
      mutateOnce(proxySrc, "assertWriteAlive: assertCloudWriteAlive,", ""),
      "im-wechat-outbound-fence",
      "dispatchLocalInboxPull",
    )
    // 3b. Gutting canonical fence helpers fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.proxyLocalRoutes,
      mutateOnce(
        routesSrc,
        /botWriteFence\.check\(fence, \{ requireNotStopped: true \}\)/g,
        "botWriteFence.check(fence)",
      ),
      "im-wechat-outbound-fence",
      "assertLocalWriteAlive",
    )
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wechatMedia,
      mutateOnce(
        wxMediaSrc,
        "if (ctx.isWriteAlive && !ctx.isWriteAlive()) {",
        "if (false) {",
      ),
      "im-wechat-outbound-fence",
      "checkWeChatOutboundAlive",
    )
  })

  it("Rule 4 (daemon-ws-handler-fence): catches missing mid-await WS handler fences (RED->GREEN)", () => {
    const wsSrc = readTarget(WRITE_FENCE_TARGET_FILES.daemonWsHandlers)

    // 4a. Removing post-enroll fence in onDeliverImEvent fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "await botSync.enrollAgent(botId);\n      checkImFence();",
        "await botSync.enrollAgent(botId);",
      ),
      "daemon-ws-handler-fence",
      "onDeliverImEvent",
    )

    // 4b. Removing writeFence.check in pii:manage fails.
    const piiFenceSnippet =
      "const fenceStatus = fence\n"
      + "          ? botSync.writeFence.check(fence, { requireCached: false })\n"
      + '          : "ok";'
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.daemonWsHandlers,
      mutateOnce(wsSrc, piiFenceSnippet, 'const fenceStatus = "ok";'),
      "daemon-ws-handler-fence",
      "pii:manage",
    )

    // 4c. Removing wasDeletedSince check in local_triggers:manage fails.
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.daemonWsHandlers,
      mutateOnce(
        wsSrc,
        "const deletedMidAwait = Boolean(fence && botSync.writeFence?.wasDeletedSince?.(fence));",
        "const deletedMidAwait = false;",
      ),
      "daemon-ws-handler-fence",
      "local_triggers:manage",
    )
  })

  it("Rule 5 (clone-and-wsdo-write-fence): catches missing clone/WS-DO write fences (RED->GREEN)", () => {
    const clonesSrc = readTarget(WRITE_FENCE_TARGET_FILES.clonesRuntime)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.clonesRuntime,
      mutateOnce(
        clonesSrc,
        /this\.store\.addPendingOwnerDmDelete\(agentId, ownerDm\.channelId\);/g,
        "",
      ),
      "clone-and-wsdo-write-fence",
      "createClone",
    )

    const lifecycleSrc = readTarget(WRITE_FENCE_TARGET_FILES.clonesLifecycle)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.clonesLifecycle,
      mutateOnce(
        lifecycleSrc,
        /host\.store\.addPendingOwnerDmDelete\(agentId, freshDm\.channelId\);/g,
        "",
      ),
      "clone-and-wsdo-write-fence",
      "recoverCloneInHost",
    )

    const telemetrySrc = readTarget(WRITE_FENCE_TARGET_FILES.wsDoTelemetry)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wsDoTelemetry,
      mutateOnce(
        telemetrySrc,
        "if (!isAborted()) await scheduleHeartbeatAlarm(context)",
        "",
      ),
      "clone-and-wsdo-write-fence",
      "scheduleHeartbeatAlarm",
    )

    const readySrc = readTarget(WRITE_FENCE_TARGET_FILES.wsDoReady)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wsDoReady,
      mutateOnce(readySrc, "await context.ctx.storage.delete(HANDLE_KEY)", ""),
      "clone-and-wsdo-write-fence",
      "HANDLE_KEY",
    )

    const presenceSrc = readTarget(WRITE_FENCE_TARGET_FILES.wsDoPresence)
    expectRuleViolated(
      WRITE_FENCE_TARGET_FILES.wsDoPresence,
      mutateOnce(presenceSrc, "if (synced && sync.pendingSyncMutationGen !== startGen)", "if (false)"),
      "clone-and-wsdo-write-fence",
      "pendingSyncMutationGen",
    )
  })
})

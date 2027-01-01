import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  EMAIL_MAX_TOTAL_ATTACHMENT_BYTES,
  EMAIL_SNIPPET_MAX_LENGTH,
  MailDraftCreateRequestSchema,
  MailSendRequestSchema,
  computeEmailApprovalPayloadDigest,
  isEmailReplyRef,
  parseEmailReplyRefPlatform,
  parseMailMessagesSearchParams,
  type EmailApprovalPayload,
  type EmailApproveSendCommand,
  type EmailApproveSendResultFrame,
  type ExternalSendResponse,
  type MailDraftCreateResponse,
  type MailSendApprovalSummary,
  type MailSendResponse,
} from "@alook/shared";
import type { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { sanitizeEmailTransportError, validateEmailHeaders } from "../im/email/email-protocol.js";
import { classifyImError } from "../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { ResolvedApprovalAttachment } from "../im/email/email-store.js";
import type { GmailConnector, ResolvedOutboundTarget } from "../im/email/gmail-connector.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import {
  PII_ATTACHMENT_SCAN_TIMEOUT_MS,
  collectFilenameScanStrings,
  scanBytesForPii,
  scanTextForPii,
} from "../pii/attachment-filter.js";
import { PiiError } from "../pii/evaluator.js";
import {
  checkTextsForPii,
  handlePiiFailure,
  logPiiFailure,
  writePiiError,
  type PiiLogSink,
  type PiiProxy,
} from "../pii/proxy.js";
import { stripTrailingSlashes, type CredentialBroker, type InternalRegistration } from "./credential-broker.js";
import type { LocalRouteContext, LocalRouteHandlerDef, LocalRouteResult } from "./local-capability-host.js";
import {
  resolveAndScanReferencedAttachments,
  type LocalExternalSendAttachment,
  type UpstreamFetchFn,
} from "./proxy-attachment-transport.js";
import { DEFAULT_UPSTREAM_TIMEOUT_MS } from "./route-policy.js";

const MAIL_BODY_MAX_BYTES = 128 * 1024;
const APPROVAL_TTL_MS = 15 * 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const MAX_RATE_LIMIT_KEYS = 256;
const EMAIL_RECIPIENT_EXCLUDED_FILTERS: ReadonlySet<string> = new Set(["builtin.emails"]);

export interface EmailRateLimitOptions {
  maxRequests?: number;
  windowMs?: number;
}

export class EmailOutboundRateLimiter {
  private readonly timestamps = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(opts?: EmailRateLimitOptions) {
    this.maxRequests = opts?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX;
    this.windowMs = opts?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  }

  consume(key: string, nowMs = Date.now()): { ok: true } | { ok: false; retryAfterMs: number } {
    const recent = (this.timestamps.get(key) ?? []).filter((ts) => ts > nowMs - this.windowMs);
    if (recent.length >= this.maxRequests) {
      this.timestamps.set(key, recent);
      return { ok: false, retryAfterMs: Math.max(1_000, recent[0]! + this.windowMs - nowMs) };
    }
    if (!this.timestamps.has(key) && this.timestamps.size >= MAX_RATE_LIMIT_KEYS) {
      const oldest = this.timestamps.keys().next().value;
      if (oldest !== undefined) this.timestamps.delete(oldest);
    }
    recent.push(nowMs);
    this.timestamps.set(key, recent);
    return { ok: true };
  }
}

export interface SendOwnerApprovalCardInput {
  botId: string;
  triggerId: string;
  accountEmail: string;
  approvalId: string;
  digest: string;
  expiresAt: string;
  summary: MailSendApprovalSummary;
}
export type SendOwnerApprovalCardFn = (input: SendOwnerApprovalCardInput) => Promise<{ approvalRef?: string }>;

interface MailOutboundDeps {
  reg: InternalRegistration;
  broker: CredentialBroker;
  imConnectorManager?: ImConnectorManager;
  piiProxy?: PiiProxy;
  selfUploads?: LocalSelfUploadCache;
  rateLimiter: EmailOutboundRateLimiter;
  reportPiiError?: (error: unknown) => void;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  onConnector?: (connector: GmailConnector) => void;
  log?: PiiLogSink;
  assertWriteAlive?: () => boolean;
  isWriteAlive?: () => boolean;
}

type OutboundFailure = { ok: false; status: number; code: string; error: string; piiError?: unknown; retryAfterMs?: number };

function outboundFailureResult(res: ServerResponse, fail: OutboundFailure): LocalRouteResult {
  if (fail.piiError) {
    writePiiError(res, fail.piiError);
    return { handled: true };
  }
  return {
    status: fail.status,
    body: {
      error: fail.error,
      code: fail.code,
      ...(fail.retryAfterMs !== undefined ? { retryAfterMs: fail.retryAfterMs } : {}),
    },
  };
}

async function postOwnerApprovalCard(
  broker: CredentialBroker,
  reg: InternalRegistration,
  input: SendOwnerApprovalCardInput,
): Promise<{ ok: true; approvalRef?: string } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetch(`${stripTrailingSlashes(broker.upstreamBaseUrl)}/api/community/bots/email-approvals`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.runnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        approvalId: input.approvalId,
        triggerId: input.triggerId,
        accountEmail: input.accountEmail,
        digest: input.digest,
        summary: input.summary,
        expiresAt: input.expiresAt,
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Approval card delivery failed" };
  }
  if (!res.ok) {
    return { ok: false, error: `Approval card delivery failed (HTTP ${res.status})` };
  }
  const body = (await res.json().catch(() => null)) as { approvalRef?: string | null; cardMessageId?: string | null } | null;
  const ref = body?.approvalRef || body?.cardMessageId || undefined;
  return ref ? { ok: true, approvalRef: ref } : { ok: true };
}

type EmailPiiAlertContext = Partial<Pick<MailOutboundDeps, "reportPiiError" | "log">>;

async function enforceEmailPii(
  piiProxy: PiiProxy | undefined,
  botId: string,
  scan: {
    subject: string;
    text: string;
    to: readonly string[];
    cc: readonly string[];
    bcc: readonly string[];
    attachments: readonly ResolvedApprovalAttachment[];
  },
  alert?: EmailPiiAlertContext,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  if (!piiProxy) {
    const err = new PiiError("PII_UNAVAILABLE");
    logPiiFailure(err, { botId, route: "local.mail", log: alert?.log });
    return { ok: false, error: err };
  }
  const deadlineMs = Date.now() + PII_ATTACHMENT_SCAN_TIMEOUT_MS;
  try {
    const contentFields = [scan.subject, scan.text].filter((value) => value.trim().length > 0);
    if (contentFields.length > 0) {
      await checkTextsForPii(piiProxy, botId, contentFields);
    }
    const recipientFields = [...scan.to, ...scan.cc, ...scan.bcc].filter((value) => value.trim().length > 0);
    if (recipientFields.length > 0) {
      await checkTextsForPii(piiProxy, botId, recipientFields, { excludePluginIds: EMAIL_RECIPIENT_EXCLUDED_FILTERS });
    }
    for (const att of scan.attachments) {
      const nameStrings: string[] = [];
      collectFilenameScanStrings({
        name: undefined,
        filename: att.filename,
        filenameStar: undefined,
        contentType: att.contentType,
        transferEncoding: undefined,
        extraHeaderValues: [],
        bytes: att.data,
      }, nameStrings);
      for (const nameStr of nameStrings) {
        await scanTextForPii(piiProxy, botId, nameStr, deadlineMs);
      }
      await scanBytesForPii(piiProxy, botId, att.data, deadlineMs, att.filename, att.contentType);
    }
    return { ok: true };
  } catch (error) {
    logPiiFailure(error, { botId, route: "local.mail", log: alert?.log });
    alert?.reportPiiError?.(error);
    return { ok: false, error };
  }
}

function resolveOwnedAttachments(
  selfUploads: LocalSelfUploadCache | undefined,
  botId: string,
  attachmentIds: readonly string[] | undefined,
): { ok: true; attachments: ResolvedApprovalAttachment[] } | OutboundFailure {
  if (!attachmentIds?.length) return { ok: true, attachments: [] };
  if (!selfUploads) return { ok: false, status: 403, code: "attachment_not_owned", error: "Only attachments uploaded by this bot can be attached to email" };
  const attachments: ResolvedApprovalAttachment[] = [];
  let totalBytes = 0;
  for (const id of attachmentIds) {
    const owned = selfUploads.get(botId, id);
    if (!owned) {
      return { ok: false, status: 403, code: "attachment_not_owned", error: `Attachment ${id} is not a verified bot upload` };
    }
    const data = Buffer.from(owned.bytes);
    totalBytes += data.byteLength;
    if (totalBytes > EMAIL_MAX_TOTAL_ATTACHMENT_BYTES) {
      return { ok: false, status: 413, code: "attachment_too_large", error: "Total email attachments exceed the 18 MiB limit" };
    }
    attachments.push({
      filename: owned.filename,
      contentType: owned.contentType,
      data,
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
    });
  }
  return { ok: true, attachments };
}

function checkMailOutboundFence(ctx: MailOutboundDeps, connector: GmailConnector): OutboundFailure | null {
  if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) {
    return { ok: false, status: 403, code: "bot_inactive", error: "Bot is no longer active on this machine" };
  }
  if (connector.isStopped || !connector.triggerConfig.enabled) {
    return { ok: false, status: 409, code: "trigger_paused", error: "This email trigger is paused." };
  }
  return null;
}

async function prepareEmailOutbound(
  ctx: MailOutboundDeps,
  input: { account?: string; replyRef?: string; to?: readonly string[]; cc?: readonly string[]; bcc?: readonly string[]; subject?: string; text: string; attachmentIds?: readonly string[]; requireRecipient: boolean },
): Promise<{ ok: true; connector: GmailConnector; accountEmail: string; target: ResolvedOutboundTarget; attachments: ResolvedApprovalAttachment[] } | OutboundFailure> {
  if (!ctx.imConnectorManager) return { ok: false, status: 503, code: "email_unavailable", error: "Email connector is unavailable" };
  const connector = ctx.imConnectorManager.resolveGmailConnector(ctx.reg.agentId, { account: input.account, mailRef: input.replyRef });
  if (!connector) return { ok: false, status: 404, code: "account_not_found", error: "No connected Gmail account found" };
  ctx.onConnector?.(connector);
  if (!connector.triggerConfig.enabled) return { ok: false, status: 409, code: "trigger_paused", error: "This email trigger is paused." };
  const accountEmail = connector.getAccountEmail();
  if (!accountEmail) return { ok: false, status: 409, code: "account_not_connected", error: "Gmail account is not connected yet" };
  if (connector.replyMode === "read_only") {
    return { ok: false, status: 403, code: "email_read_only", error: "This Gmail trigger is set to read-only." };
  }
  if (connector.replyMode === "draft_only" && input.requireRecipient) {
    return { ok: false, status: 403, code: "email_draft_only", error: "This Gmail trigger is set to drafts only." };
  }

  const targetRes = connector.resolveOutboundTarget(input);
  if (!targetRes.ok) return targetRes;
  if (input.requireRecipient && !targetRes.target.to.length) {
    return { ok: false, status: 400, code: "missing_recipient", error: "At least one recipient is required" };
  }

  const owned = resolveOwnedAttachments(ctx.selfUploads, ctx.reg.agentId, input.attachmentIds);
  if (!owned.ok) return owned;

  const headerCheck = validateEmailHeaders({
    to: targetRes.target.to,
    cc: targetRes.target.cc,
    bcc: targetRes.target.bcc,
    subject: targetRes.target.subject,
    inReplyTo: targetRes.target.inReplyTo,
    references: targetRes.target.references,
    attachmentFilenames: owned.attachments.map((a) => a.filename),
  });
  if (!headerCheck.ok) {
    return { ok: false, status: 400, code: "invalid_headers", error: headerCheck.error };
  }

  const pii = await enforceEmailPii(ctx.piiProxy, ctx.reg.agentId, { ...targetRes.target, text: input.text, attachments: owned.attachments }, ctx);
  if (!pii.ok) return { ok: false, status: 422, code: "pii_blocked", error: "Blocked by local PII filter", piiError: pii.error };
  const postPiiFenced = checkMailOutboundFence(ctx, connector);
  if (postPiiFenced) return postPiiFenced;

  const rl = ctx.rateLimiter.consume(`${ctx.reg.agentId}:${connector.triggerConfig.triggerId}`);
  if (!rl.ok) return { ok: false, status: 429, code: "rate_limited", error: "Email outbound rate limit exceeded; retry later", retryAfterMs: rl.retryAfterMs };

  return { ok: true, connector, accountEmail, target: targetRes.target, attachments: owned.attachments };
}

async function executeEmailSend(
  ctx: MailOutboundDeps,
  input: { account?: string; replyRef?: string; to?: readonly string[]; cc?: readonly string[]; bcc?: readonly string[]; subject?: string; text: string; attachmentIds?: readonly string[] },
): Promise<{ ok: true; response: MailSendResponse } | OutboundFailure> {
  const prep = await prepareEmailOutbound(ctx, { ...input, requireRecipient: true });
  if (!prep.ok) return prep;

  const { connector, accountEmail, target, attachments } = prep;
  if (connector.canAutoSendTo([...target.to, ...target.cc, ...target.bcc])) {
    let sent: { messageId: string; accountEmail: string };
    try {
      sent = await connector.sendDirect(
        {
          ...target,
          text: input.text,
          attachments: attachments.map(({ filename, contentType, data }) => ({ filename, contentType, data })),
        },
        ctx.isWriteAlive ? { isWriteAlive: ctx.isWriteAlive } : undefined,
      );
    } catch (err) {
      const fenced = checkMailOutboundFence(ctx, connector);
      if (fenced) return fenced;
      throw err;
    }
    const postFenced = checkMailOutboundFence(ctx, connector);
    if (postFenced) return postFenced;
    ctx.imConnectorManager!.reportEmailOutboundDelivery({
      botId: ctx.reg.agentId,
      triggerId: connector.triggerConfig.triggerId,
      ok: true,
      summary: `Sent email to ${target.to.join(", ")}: ${target.subject || "(no subject)"}`,
    });
    return {
      ok: true,
      response: {
        state: "sent",
        messageId: sent.messageId,
        ...(target.replyRef?.threadId ? { threadId: target.replyRef.threadId } : {}),
        accountEmail: sent.accountEmail,
        triggerId: connector.triggerConfig.triggerId,
      },
    };
  }

  const approvalId = `emap_${crypto.randomBytes(9).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  const payload: EmailApprovalPayload = {
    accountId: accountEmail,
    triggerId: connector.triggerConfig.triggerId,
    replyRef: target.replyRef?.ref ?? null,
    to: target.to,
    cc: target.cc,
    bcc: target.bcc,
    subject: target.subject,
    body: input.text,
    attachments: attachments.map(({ filename, contentType, sha256 }) => ({ filename, contentType, sha256 })),
    nonce: crypto.randomBytes(16).toString("base64url"),
    expiresAt,
  };
  const digest = await computeEmailApprovalPayloadDigest(payload);
  const preSaveFenced = checkMailOutboundFence(ctx, connector);
  if (preSaveFenced) return preSaveFenced;
  connector.store.saveApproval({ approvalId, payload, digest, attachments });

  const normalizedBody = input.text.replace(/\s+/g, " ").trim();
  const snippet = normalizedBody.slice(0, EMAIL_SNIPPET_MAX_LENGTH);
  const summary: MailSendApprovalSummary = {
    to: target.to,
    cc: target.cc,
    bcc: target.bcc,
    subject: target.subject,
    attachmentCount: attachments.length,
    attachments: attachments.map(({ filename, contentType, data }) => ({
      filename,
      contentType,
      size: data.byteLength,
    })),
    snippet,
    bodyTruncated: normalizedBody.length > EMAIL_SNIPPET_MAX_LENGTH,
    bodyCharLength: input.text.length,
  };
  const cardInput: SendOwnerApprovalCardInput = {
    botId: ctx.reg.agentId,
    triggerId: connector.triggerConfig.triggerId,
    accountEmail,
    approvalId,
    digest,
    expiresAt,
    summary,
  };
  const cardDeliveryFailure: OutboundFailure = {
    ok: false,
    status: 502,
    code: "approval_card_delivery_failed",
    error: "Could not deliver the approval confirmation card to the owner's DM. Please try again.",
  };
  let approvalRef: string | undefined;
  try {
    if (ctx.sendOwnerApprovalCard) {
      const card = await ctx.sendOwnerApprovalCard(cardInput);
      approvalRef = card.approvalRef;
    } else {
      const card = await postOwnerApprovalCard(ctx.broker, ctx.reg, cardInput);
      if (!card.ok) {
        connector.store.deleteApproval(approvalId);
        return checkMailOutboundFence(ctx, connector) ?? cardDeliveryFailure;
      }
      approvalRef = card.approvalRef;
    }
  } catch {
    connector.store.deleteApproval(approvalId);
    return checkMailOutboundFence(ctx, connector) ?? cardDeliveryFailure;
  }
  const postCardFenced = checkMailOutboundFence(ctx, connector);
  if (postCardFenced) return postCardFenced;
  return {
    ok: true,
    response: {
      state: "approval_pending",
      approvalId,
      ...(approvalRef ? { approvalRef } : {}),
      expiresAt,
      digest,
      summary,
      triggerId: connector.triggerConfig.triggerId,
    },
  };
}

export async function executeEmailApproveSendCommand(
  manager: ImConnectorManager,
  piiProxy: PiiProxy | undefined,
  command: EmailApproveSendCommand,
  nowMs = Date.now(),
  opts?: { log?: PiiLogSink; checkWriteAlive?: () => "ok" | "stopped" | "removed" },
): Promise<EmailApproveSendResultFrame> {
  const base = { type: EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE, requestId: command.requestId, botId: command.botId, approvalId: command.approvalId };
  const fail = (code: Extract<EmailApproveSendResultFrame, { ok: false }>["code"], error: string): EmailApproveSendResultFrame => ({
    ...base, ok: false, code, error,
  });

  const connector = manager.findGmailConnectorByApproval(command.botId, command.approvalId);
  if (!connector) return fail("not_found", "Pending email approval not found.");
  const fenceFailure = (requireEnabled = false): EmailApproveSendResultFrame | null => {
    const status = opts?.checkWriteAlive?.() ?? "ok";
    if (status === "removed") return fail("not_found", "Bot is no longer bound to this computer.");
    if (status === "stopped" || connector.isStopped) {
      return fail("trigger_paused", "Bot or email trigger is stopped.");
    }
    if (requireEnabled) {
      if (!connector.triggerConfig.enabled) return fail("trigger_paused", "This email trigger is paused.");
      if (connector.replyMode === "read_only") return fail("send_failed", "This Gmail trigger is set to read-only.");
      if (connector.replyMode === "draft_only") return fail("send_failed", "This Gmail trigger is set to drafts only.");
    }
    return null;
  };
  const preClaimFenced = fenceFailure();
  if (preClaimFenced) return preClaimFenced;
  if (!connector.store.tryClaimApproval(command.approvalId)) {
    return fail("already_consumed", "This email approval has already been decided.");
  }
  try {
    const verified = await connector.store.verifyApprovalForDecision(command.approvalId, command.digest, nowMs);
    if (!verified.ok) {
      const msgs = {
        not_found: "Pending email approval not found.",
        already_consumed: "This email approval has already been decided.",
        expired: "This email approval card has expired.",
        digest_mismatch: "This approval no longer matches the email draft. Ask your bot to resend it.",
      } as const;
      return fail(verified.code, msgs[verified.code]);
    }
    const postVerifyFenced = fenceFailure(command.decision !== "reject");
    if (postVerifyFenced) return postVerifyFenced;
    if (command.decision === "reject") {
      connector.store.markApprovalConsumed(command.approvalId, true);
      return { ...base, ok: true, status: "rejected" };
    }

    const { payload } = verified.approval;
    const pii = await enforceEmailPii(piiProxy, command.botId, {
      subject: payload.subject, text: payload.body, to: payload.to, cc: payload.cc, bcc: payload.bcc, attachments: verified.attachments,
    }, { log: opts?.log });
    if (!pii.ok) {
      const piiCode = pii.error instanceof PiiError ? pii.error.code : "PII_UNAVAILABLE";
      const suffix = piiCode !== "PII_BLOCKED" ? ` (${piiCode})` : "";
      return fail("pii_blocked", `Blocked by local privacy filter before sending${suffix}.`);
    }
    const postPiiFenced = fenceFailure(true);
    if (postPiiFenced) return postPiiFenced;

    const targetRes = connector.resolveOutboundTarget({
      ...(payload.replyRef ? { replyRef: payload.replyRef } : {}),
      to: payload.to, cc: payload.cc, bcc: payload.bcc, subject: payload.subject,
    });
    if (!targetRes.ok) return fail("send_failed", "Blocked outbound email target.");

    connector.store.markApprovalConsumed(command.approvalId, false);
    const isWriteAlive = (): boolean => fenceFailure(true) === null;
    try {
      const sent = await connector.sendDirect(
        {
          to: payload.to, cc: payload.cc, bcc: payload.bcc, subject: payload.subject, text: payload.body,
          inReplyTo: targetRes.target.inReplyTo, references: targetRes.target.references,
          ...(targetRes.target.replyRef?.gmailMessageId ? { threadId: targetRes.target.replyRef.threadId } : {}),
          attachments: verified.attachments.map(({ filename, contentType, data }) => ({
            filename, contentType, data,
          })),
        },
        { isWriteAlive },
      );
      const postFenced = fenceFailure(true);
      if (postFenced) return postFenced;
      manager.reportEmailOutboundDelivery({
        botId: command.botId, triggerId: connector.triggerConfig.triggerId, ok: true,
        summary: `Approved email sent to ${payload.to.join(", ")}: ${payload.subject || "(no subject)"}`,
      });
      return {
        ...base, ok: true, status: "approved", messageId: sent.messageId,
        ...(targetRes.target.replyRef?.threadId ? { threadId: targetRes.target.replyRef.threadId } : {}),
      };
    } catch (err) {
      const catchFenced = fenceFailure(true);
      if (catchFenced) return catchFenced;
      const safeError = sanitizeEmailTransportError(err, undefined, connector.store?.loadCredentials?.()?.authType);
      manager.reportEmailOutboundDelivery({
        botId: command.botId, triggerId: connector.triggerConfig.triggerId, ok: false,
        summary: `Approved email send failed: ${payload.subject || "(no subject)"}`, lastError: safeError,
      });
      return fail("send_failed", safeError);
    }
  } finally {
    connector.store.releaseApprovalClaim(command.approvalId);
  }
}

async function handleLocalMailExternalSend(
  ctx: MailOutboundDeps,
  input: { externalRef: string; text: string; attachmentIds?: readonly string[] },
): Promise<{ ok: true; response: ExternalSendResponse } | OutboundFailure> {
  const platform = parseEmailReplyRefPlatform(input.externalRef);
  if (!platform) return { ok: false, status: 400, code: "invalid_reply_ref", error: "Invalid email reply ref" };
  const res = await executeEmailSend(ctx, { replyRef: input.externalRef, text: input.text, attachmentIds: input.attachmentIds });
  if (!res.ok) return res;
  return {
    ok: true,
    response: res.response.state === "sent"
      ? { state: "sent", externalRef: input.externalRef, platform, messageId: res.response.messageId, ...(input.attachmentIds?.length ? { attachmentCount: input.attachmentIds.length } : {}) }
      : { ...res.response, externalRef: input.externalRef, platform },
  };
}

async function executeEmailDraft(
  ctx: MailOutboundDeps,
  input: Parameters<typeof executeEmailSend>[1],
): Promise<{ ok: true; response: MailDraftCreateResponse } | OutboundFailure> {
  const prep = await prepareEmailOutbound(ctx, { ...input, requireRecipient: false });
  if (!prep.ok) return prep;
  let draft: { draftId: string; accountEmail: string };
  try {
    draft = await prep.connector.createDraft(
      {
        ...prep.target,
        text: input.text,
        attachments: prep.attachments.map(({ filename, contentType, data }) => ({ filename, contentType, data })),
      },
      ctx.isWriteAlive ? { isWriteAlive: ctx.isWriteAlive } : undefined,
    );
  } catch (err) {
    const fenced = checkMailOutboundFence(ctx, prep.connector);
    if (fenced) return fenced;
    if (prep.connector.store?.loadCredentials?.()?.authType !== "oauth") {
      const { outcome, errorCode } = classifyImError(err, { protocol: "imap" });
      emitOpError(ctx.onOpTelemetry, "daemon.im", "gmail", "send", errorCode, outcome);
    }
    throw err;
  }
  const postDraftFenced = checkMailOutboundFence(ctx, prep.connector);
  if (postDraftFenced) return postDraftFenced;
  return {
    ok: true,
    response: {
      state: "draft_created",
      draftId: draft.draftId,
      accountEmail: draft.accountEmail,
      triggerId: prep.connector.triggerConfig.triggerId,
    },
  };
}

const MAIL_UNAVAILABLE: LocalRouteResult = {
  status: 503,
  body: { error: "Email connector is unavailable", code: "email_unavailable" },
};

type MailDeps = Pick<
  MailOutboundDeps,
  "imConnectorManager" | "piiProxy" | "selfUploads" | "rateLimiter" | "sendOwnerApprovalCard"
>;

function buildMailOutboundDeps(
  deps: MailDeps,
  rateLimiter: EmailOutboundRateLimiter,
  ctx: LocalRouteContext,
  onConnector?: (connector: GmailConnector) => void,
): MailOutboundDeps {
  return {
    reg: ctx.reg, broker: ctx.broker, imConnectorManager: deps.imConnectorManager,
    piiProxy: deps.piiProxy, selfUploads: deps.selfUploads, rateLimiter,
    reportPiiError: ctx.reportPiiError, sendOwnerApprovalCard: deps.sendOwnerApprovalCard,
    onOpTelemetry: ctx.onOpTelemetry, onConnector, log: ctx.log,
    assertWriteAlive: ctx.assertWriteAlive, isWriteAlive: ctx.isWriteAlive,
  };
}

export function createMailRoutes(deps: MailDeps): LocalRouteHandlerDef[] {
  const rateLimiter = deps.rateLimiter;
  const route = (
    id: string,
    body: LocalRouteHandlerDef["body"],
    fn: (
      mgr: ImConnectorManager, ctx: LocalRouteContext, setConnector: (connector: GmailConnector) => void,
    ) => Promise<LocalRouteResult> | LocalRouteResult,
  ): LocalRouteHandlerDef => ({
    id,
    body,
    preCheck: () => (deps.imConnectorManager ? undefined : MAIL_UNAVAILABLE),
    handler: async (ctx) => {
      let activeConnector: GmailConnector | undefined;
      try {
        return await fn(deps.imConnectorManager!, ctx, (c) => { activeConnector = c; });
      } catch (err) {
        if (!ctx.assertWriteAlive()) return { handled: true };
        const authType = activeConnector?.store?.loadCredentials?.()?.authType;
        if (ctx.method === "GET") {
          const status = (err as { status?: unknown } | null)?.status;
          const { outcome, errorCode } = classifyImError(err, {
            protocol: authType === "oauth" ? "http" : "imap",
            ...(typeof status === "number" ? { httpStatus: status } : {}),
          });
          emitOpError(ctx.onOpTelemetry, "daemon.im", "gmail", "poll", errorCode, outcome);
        }
        return {
          status: 502,
          body: { error: sanitizeEmailTransportError(err, undefined, authType), code: "mail_operation_failed" },
        };
      }
    },
  });

  const writeRoute = <T>(
    id: string,
    schema: {
      safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { message?: string }[] } };
    },
    fallbackMsg: string,
    exec: (d: MailOutboundDeps, data: T) => Promise<{ ok: true; response: unknown } | OutboundFailure>,
  ) =>
    route(id, { kind: "json", maxBytes: MAIL_BODY_MAX_BYTES, rejectEncoded: true }, async (_mgr, ctx, setConnector) => {
      const parsed = schema.safeParse(ctx.body);
      if (!parsed.success) {
        const error = parsed.error.issues[0]?.message ?? fallbackMsg;
        return { status: 400, body: { error, code: "invalid_request" } };
      }
      const res = await exec(buildMailOutboundDeps(deps, rateLimiter, ctx, setConnector), parsed.data);
      return res.ok ? { status: 200, body: res.response } : outboundFailureResult(ctx.res, res);
    });

  const resolveConn = (
    mgr: ImConnectorManager, agentId: string, query: { account?: string; mailRef?: string },
    notFound: { code: string; error: string },
    setConnector: (connector: GmailConnector) => void,
  ): GmailConnector | { status: number; body: unknown } => {
    const conn = mgr.resolveGmailConnector(agentId, query);
    if (!conn) return { status: 404, body: notFound };
    setConnector(conn);
    if (!conn.triggerConfig.enabled) {
      return { status: 409, body: { error: "This email trigger is paused.", code: "trigger_paused" } };
    }
    return conn;
  };

  return [
    route("local.mail.accounts", { kind: "none" }, (mgr, ctx) => ({
      status: 200, body: { accounts: mgr.listEmailAccounts(ctx.reg.agentId) },
    })),
    route("local.mail.messages", { kind: "none" }, async (mgr, ctx, setConnector) => {
      const parsed = parseMailMessagesSearchParams(ctx.requestUrl.searchParams);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error, code: "invalid_request" } };
      const conn = resolveConn(mgr, ctx.reg.agentId, { account: parsed.query.account }, {
        error: "No connected Gmail account found", code: "account_not_found",
      }, setConnector);
      return "status" in conn ? conn : { status: 200, body: await conn.listMessages(parsed.query) };
    }),
    route("local.mail.message", { kind: "none" }, async (mgr, ctx, setConnector) => {
      const mailRef = ctx.params.mailRef ?? "";
      const conn = resolveConn(mgr, ctx.reg.agentId, { mailRef }, {
        error: "Email message not found", code: "not_found",
      }, setConnector);
      if ("status" in conn) return conn;
      const detail = await conn.getMessageDetail(mailRef);
      return detail
        ? { status: 200, body: detail }
        : { status: 404, body: { error: "Email message not found", code: "not_found" } };
    }),
    writeRoute("local.mail.drafts", MailDraftCreateRequestSchema, "Invalid draft request", executeEmailDraft),
    writeRoute("local.mail.send", MailSendRequestSchema, "Invalid send request", executeEmailSend),
  ];
}

export type LocalExternalSendHandler = (
  input: { agentId: string; externalRef: string; text: string; attachments?: LocalExternalSendAttachment[] },
  opts?: { isWriteAlive?: () => boolean },
) => Promise<{ ok: true; response: ExternalSendResponse } | { ok: false; status: number; error: string }>;

export function createExternalSendRoute(deps: MailDeps & {
  fetchUpstream?: UpstreamFetchFn;
  upstreamTimeoutMs?: number;
  localExternalSend?: LocalExternalSendHandler;
}): LocalRouteHandlerDef {
  const rateLimiter = deps.rateLimiter;
  return {
    id: "messages.externalSend",
    body: { kind: "stream" },
    writeFence: true,
    handler: async (ctx) => {
      const ext = ctx.extFiltered;
      if (!ext) return { status: 400, body: { error: "invalid external send request" } };
      const { assertWriteAlive, isWriteAlive } = ctx;
      if (!assertWriteAlive()) return { handled: true };
      if (isEmailReplyRef(ext.externalRef)) {
        let activeConnector: GmailConnector | undefined;
        try {
          const mailRes = await handleLocalMailExternalSend(
            buildMailOutboundDeps(deps, rateLimiter, ctx, (c) => { activeConnector = c; }),
            {
              externalRef: ext.externalRef, text: ext.text,
              ...(ext.attachments.length > 0 ? { attachmentIds: ext.attachments } : {}),
            },
          );
          if (!assertWriteAlive()) return { handled: true };
          return mailRes.ok ? { status: 200, body: mailRes.response } : outboundFailureResult(ctx.res, mailRes);
        } catch (err) {
          if (!assertWriteAlive()) return { handled: true };
          const authType = activeConnector?.store?.loadCredentials?.()?.authType;
          return {
            status: 502,
            body: { error: sanitizeEmailTransportError(err, "Local email send failed", authType) },
          };
        }
      }
      const { localExternalSend, fetchUpstream } = deps;
      if (!localExternalSend || !fetchUpstream) {
        return { status: 503, body: { error: "WeChat IM connector unavailable", code: "im_unavailable" } };
      }
      try {
        const resolved = await resolveAndScanReferencedAttachments({
          attachmentIds: ext.attachments, needBytes: true, fetchUpstream,
          broker: ctx.broker, reg: ctx.reg, purpose: "external_send",
          timeoutMs: deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
          selfUploads: deps.selfUploads, piiProxy: deps.piiProxy,
        });
        if (!resolved.ok) {
          if (resolved.kind === "pii") {
            handlePiiFailure(ctx.res, resolved.error, {
              botId: ctx.reg.agentId, route: "messages.externalSend.attachments",
              log: ctx.log, onPiiError: ctx.reportPiiError,
            });
            return { handled: true };
          }
          ctx.log?.warn("pii_referenced_attachment_fetch_failed", {
            botId: ctx.reg.agentId, route: "messages.externalSend.attachments",
            status: resolved.status, ...(resolved.code ? { code: resolved.code } : {}),
          });
          return {
            status: resolved.status,
            body: {
              error: resolved.error,
              ...(resolved.code ? { code: resolved.code } : {}),
              ...(resolved.hint ? { hint: resolved.hint } : {}),
            },
          };
        }
        if (!assertWriteAlive()) return { handled: true };
        const res = await localExternalSend(
          {
            agentId: ctx.reg.agentId, externalRef: ext.externalRef, text: ext.text,
            ...(resolved.attachments.length > 0 ? { attachments: resolved.attachments } : {}),
          },
          { isWriteAlive },
        );
        if (!assertWriteAlive()) return { handled: true };
        return res.ok ? { status: 200, body: res.response } : { status: res.status, body: { error: res.error } };
      } catch (err) {
        if (!assertWriteAlive()) return { handled: true };
        return { status: 502, body: { error: err instanceof Error ? err.message : "Local external send failed" } };
      }
    },
  };
}

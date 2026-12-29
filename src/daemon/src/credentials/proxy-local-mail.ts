import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  EMAIL_MAX_TOTAL_ATTACHMENT_BYTES,
  EMAIL_SNIPPET_MAX_LENGTH,
  LOCAL_MAIL_PATH,
  MailDraftCreateRequestSchema,
  MailSendRequestSchema,
  computeEmailApprovalPayloadDigest,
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
import { sanitizeEmailTransportError, validateEmailHeaders } from "../im/email/email-protocol.js";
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
  createBotPiiErrorReporter,
  logPiiFailure,
  writePiiError,
  type PiiLogSink,
  type PiiProxy,
} from "../pii/proxy.js";
import { stripTrailingSlashes, type CredentialBroker, type InternalRegistration } from "./credential-broker.js";
import { readBoundedJsonBody, writeJson } from "./proxy-body-helpers.js";
import type { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";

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

export interface LocalMailRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  requestUrl: URL;
  matched?: { spec: { id: string }; params?: Record<string, string> };
  reg: InternalRegistration;
  broker: CredentialBroker;
  imConnectorManager?: ImConnectorManager;
  piiProxy?: PiiProxy;
  selfUploads?: LocalSelfUploadCache;
  rateLimiter: EmailOutboundRateLimiter;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  piiAlertCooldowns?: Map<string, number>;
  piiErrorAlertCooldownMs?: number;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
  log?: PiiLogSink;
  assertWriteAlive?: () => boolean;
  isWriteAlive?: () => boolean;
}

type MailOutboundDeps = Omit<LocalMailRouteContext, "req" | "res" | "method" | "requestUrl" | "matched">;
type OutboundFailure = { ok: false; status: number; code: string; error: string; piiError?: unknown; retryAfterMs?: number };

export function writeOutboundFailure(res: ServerResponse, fail: OutboundFailure): void {
  if (res.destroyed || res.writableEnded) return;
  if (fail.piiError) {
    writePiiError(res, fail.piiError);
    return;
  }
  writeJson(res, fail.status, {
    error: fail.error,
    code: fail.code,
    ...(fail.retryAfterMs !== undefined ? { retryAfterMs: fail.retryAfterMs } : {}),
  });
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

type EmailPiiAlertContext = Partial<
  Pick<
    MailOutboundDeps,
    "broker" | "reg" | "resolveOwnerHandle" | "piiAlertCooldowns" | "piiErrorAlertCooldownMs" | "log"
  >
>;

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
    createBotPiiErrorReporter({
      broker: alert?.broker,
      reg: alert?.reg,
      resolveOwnerHandle: alert?.resolveOwnerHandle,
      cooldowns: alert?.piiAlertCooldowns,
      cooldownMs: alert?.piiErrorAlertCooldownMs,
      log: alert?.log,
    })(error);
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

async function prepareEmailOutbound(
  ctx: MailOutboundDeps,
  input: { account?: string; replyRef?: string; to?: readonly string[]; cc?: readonly string[]; bcc?: readonly string[]; subject?: string; text: string; attachmentIds?: readonly string[]; requireRecipient: boolean },
): Promise<{ ok: true; connector: GmailConnector; accountEmail: string; target: ResolvedOutboundTarget; attachments: ResolvedApprovalAttachment[] } | OutboundFailure> {
  if (!ctx.imConnectorManager) return { ok: false, status: 503, code: "email_unavailable", error: "Email connector is unavailable" };
  const connector = ctx.imConnectorManager.resolveGmailConnector(ctx.reg.agentId, { account: input.account, mailRef: input.replyRef });
  if (!connector) return { ok: false, status: 404, code: "account_not_found", error: "No connected Gmail account found" };
  if (!connector.triggerConfig.enabled) return { ok: false, status: 409, code: "trigger_paused", error: "This email trigger is paused." };
  const accountEmail = connector.getAccountEmail();
  if (!accountEmail) return { ok: false, status: 409, code: "account_not_connected", error: "Gmail account is not connected yet" };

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
  if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) {
    return { ok: false, status: 403, code: "bot_inactive", error: "Bot is no longer active on this machine" };
  }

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
    const checkPostSend = (): OutboundFailure | null => {
      if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) {
        return {
          ok: false,
          status: 403,
          code: "bot_inactive",
          error: "Bot is no longer active on this machine",
        };
      }
      if (connector.isStopped || !connector.triggerConfig.enabled) {
        return { ok: false, status: 409, code: "trigger_paused", error: "This email trigger is paused." };
      }
      return null;
    };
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
      const fenced = checkPostSend();
      if (fenced) return fenced;
      throw err;
    }
    const postFenced = checkPostSend();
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
  if (connector.isStopped || (ctx.assertWriteAlive && !ctx.assertWriteAlive())) {
    return { ok: false, status: 403, code: "bot_inactive", error: "Bot is no longer active on this machine" };
  }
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
  let approvalRef: string | undefined;
  try {
    if (ctx.sendOwnerApprovalCard) {
      const card = await ctx.sendOwnerApprovalCard(cardInput);
      approvalRef = card.approvalRef;
    } else {
      const card = await postOwnerApprovalCard(ctx.broker, ctx.reg, cardInput);
      if (!card.ok) {
        connector.store.deleteApproval(approvalId);
        return {
          ok: false,
          status: 502,
          code: "approval_card_delivery_failed",
          error: "Could not deliver the approval confirmation card to the owner's DM. Please try again.",
        };
      }
      approvalRef = card.approvalRef;
    }
  } catch {
    connector.store.deleteApproval(approvalId);
    return {
      ok: false,
      status: 502,
      code: "approval_card_delivery_failed",
      error: "Could not deliver the approval confirmation card to the owner's DM. Please try again.",
    };
  }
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
  const fenceFailure = (): EmailApproveSendResultFrame | null => {
    const status = opts?.checkWriteAlive?.() ?? "ok";
    if (status === "removed") return fail("not_found", "Bot is no longer bound to this computer.");
    if (status === "stopped" || connector.isStopped) {
      return fail("trigger_paused", "Bot or email trigger is stopped.");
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
    const postVerifyFenced = fenceFailure();
    if (postVerifyFenced) return postVerifyFenced;
    if (command.decision === "reject") {
      connector.store.markApprovalConsumed(command.approvalId, true);
      return { ...base, ok: true, status: "rejected" };
    }
    if (!connector.triggerConfig.enabled) {
      return fail("trigger_paused", "This email trigger is paused.");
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
    const postPiiFenced = fenceFailure();
    if (postPiiFenced) return postPiiFenced;
    if (!connector.triggerConfig.enabled) {
      return fail("trigger_paused", "This email trigger is paused.");
    }

    const targetRes = connector.resolveOutboundTarget({
      ...(payload.replyRef ? { replyRef: payload.replyRef } : {}),
      to: payload.to, cc: payload.cc, bcc: payload.bcc, subject: payload.subject,
    });
    if (!targetRes.ok) return fail("send_failed", "Blocked outbound email target.");

    connector.store.markApprovalConsumed(command.approvalId, false);
    const isWriteAlive = (): boolean =>
      !connector.isStopped
      && connector.triggerConfig.enabled
      && (!opts?.checkWriteAlive || opts.checkWriteAlive() === "ok");
    const checkApproveFenced = (): EmailApproveSendResultFrame | null => {
      const fenced = fenceFailure();
      if (fenced) return fenced;
      if (!connector.triggerConfig.enabled) {
        return fail("trigger_paused", "This email trigger is paused.");
      }
      return null;
    };
    try {
      const sent = await connector.sendDirect(
        {
          to: payload.to, cc: payload.cc, bcc: payload.bcc, subject: payload.subject, text: payload.body,
          inReplyTo: targetRes.target.inReplyTo, references: targetRes.target.references,
          attachments: verified.attachments.map(({ filename, contentType, data }) => ({
            filename, contentType, data,
          })),
        },
        { isWriteAlive },
      );
      const postFenced = checkApproveFenced();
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
      const catchFenced = checkApproveFenced();
      if (catchFenced) return catchFenced;
      const safeError = sanitizeEmailTransportError(err);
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

export async function handleLocalMailExternalSend(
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

export async function handleLocalMailRoute(ctx: LocalMailRouteContext): Promise<void> {
  const { req, res, method, requestUrl, reg, imConnectorManager } = ctx;
  const pathname = requestUrl.pathname;
  if (!imConnectorManager) {
    writeJson(res, 503, { error: "Email connector is unavailable", code: "email_unavailable" });
    return;
  }
  try {
    if (method === "GET" && pathname === `${LOCAL_MAIL_PATH}/accounts`) {
      writeJson(res, 200, { accounts: imConnectorManager.listEmailAccounts(reg.agentId) });
      return;
    }
    if (method === "GET" && pathname === `${LOCAL_MAIL_PATH}/messages`) {
      const parsed = parseMailMessagesSearchParams(requestUrl.searchParams);
      if (!parsed.ok) { writeJson(res, 400, { error: parsed.error, code: "invalid_request" }); return; }
      const connector = imConnectorManager.resolveGmailConnector(reg.agentId, { account: parsed.query.account });
      if (!connector) { writeJson(res, 404, { error: "No connected Gmail account found", code: "account_not_found" }); return; }
      if (!connector.triggerConfig.enabled) { writeJson(res, 409, { error: "This email trigger is paused.", code: "trigger_paused" }); return; }
      writeJson(res, 200, await connector.listMessages(parsed.query));
      return;
    }
    const rawMailRef = ctx.matched?.params?.mailRef ?? pathname.match(new RegExp(`^${LOCAL_MAIL_PATH}/messages/([^/]+)$`))?.[1];
    if (method === "GET" && rawMailRef !== undefined) {
      let mailRef = rawMailRef;
      if (!ctx.matched?.params?.mailRef) {
        try { mailRef = decodeURIComponent(rawMailRef); }
        catch { writeJson(res, 400, { error: "Invalid mailRef encoding", code: "invalid_request" }); return; }
      }
      const connector = imConnectorManager.resolveGmailConnector(reg.agentId, { mailRef });
      if (!connector) { writeJson(res, 404, { error: "Email message not found", code: "not_found" }); return; }
      if (!connector.triggerConfig.enabled) { writeJson(res, 409, { error: "This email trigger is paused.", code: "trigger_paused" }); return; }
      const detail = await connector.getMessageDetail(mailRef);
      if (!detail) { writeJson(res, 404, { error: "Email message not found", code: "not_found" }); return; }
      writeJson(res, 200, detail);
      return;
    }
    if (method === "POST" && pathname === `${LOCAL_MAIL_PATH}/drafts`) {
      const parsed = MailDraftCreateRequestSchema.safeParse(await readBoundedJsonBody(req, MAIL_BODY_MAX_BYTES));
      if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) return;
      if (!parsed.success) { writeJson(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid draft request", code: "invalid_request" }); return; }
      const prep = await prepareEmailOutbound(ctx, { ...parsed.data, requireRecipient: false });
      if (!prep.ok) { writeOutboundFailure(res, prep); return; }
      let draft: { draftId: string; accountEmail: string };
      try {
        draft = await prep.connector.createDraft(
          {
            ...prep.target,
            text: parsed.data.text,
            attachments: prep.attachments.map(({ filename, contentType, data }) => ({ filename, contentType, data })),
          },
          ctx.isWriteAlive ? { isWriteAlive: ctx.isWriteAlive } : undefined,
        );
      } catch (err) {
        if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) return;
        if (prep.connector.isStopped || !prep.connector.triggerConfig.enabled) {
          writeJson(res, 409, { error: "This email trigger is paused.", code: "trigger_paused" });
          return;
        }
        throw err;
      }
      if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) return;
      if (prep.connector.isStopped || !prep.connector.triggerConfig.enabled) {
        writeJson(res, 409, { error: "This email trigger is paused.", code: "trigger_paused" });
        return;
      }
      const response: MailDraftCreateResponse = {
        state: "draft_created", draftId: draft.draftId, accountEmail: draft.accountEmail, triggerId: prep.connector.triggerConfig.triggerId,
      };
      writeJson(res, 200, response);
      return;
    }
    if (method === "POST" && pathname === `${LOCAL_MAIL_PATH}/send`) {
      const parsed = MailSendRequestSchema.safeParse(await readBoundedJsonBody(req, MAIL_BODY_MAX_BYTES));
      if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) return;
      if (!parsed.success) { writeJson(res, 400, { error: parsed.error.issues[0]?.message ?? "Invalid send request", code: "invalid_request" }); return; }
      const result = await executeEmailSend(ctx, parsed.data);
      if (!result.ok) { writeOutboundFailure(res, result); return; }
      writeJson(res, 200, result.response);
      return;
    }
    writeJson(res, 404, { error: "unknown mail route", code: "not_found" });
  } catch (err) {
    if (ctx.assertWriteAlive && !ctx.assertWriteAlive()) return;
    writeJson(res, 502, { error: sanitizeEmailTransportError(err), code: "mail_operation_failed" });
  }
}

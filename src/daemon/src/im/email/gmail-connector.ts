import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
  DEFAULT_EMAIL_REPLY_MODE,
  EMAIL_MESSAGE_LIST_DEFAULT_LIMIT,
  EMAIL_MESSAGE_LIST_MAX_LIMIT,
  EMAIL_SNIPPET_MAX_LENGTH,
  EMAIL_WAKEUP_TEXT_MAX_LENGTH,
  buildEmailWakeupLine,
  normalizeStrictEmailAddress,
  type EmailAccountSummary,
  type EmailConnectErrorCode,
  type EmailMessageDetail,
  type EmailMessageSummary,
  type EmailOAuthConnectPayload,
  type EmailOutboundPolicy,
  type EmailReadScope,
  type EmailReplyMode,
  type EmailWakeupPayload,
  type MailMessagesQuery,
  type MailMessagesResponse,
} from "@alook/shared";
import type { Logger } from "../../logger.js";
import type { DaemonImTriggerConfig, ImStatusFrame } from "../../server/contract.js";
import { classifyImError } from "../../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../../telemetry/op-telemetry-buffer.js";
import { clampTimeoutMs } from "../../util/security.js";
import {
  GMAIL_DRAFTS_MAILBOX,
  createEmailFencedError,
  extractStrictAddrSpec,
  isAuthenticatedAllowedSender,
  isAutoOrLoopMessage,
  isEmailSenderAllowed,
  sanitizeEmailTransportError,
} from "./email-protocol.js";
import { EmailStore, type StoredEmailCredentials, type StoredEmailReplyRef } from "./email-store.js";
import { GmailPollCircuitState } from "./gmail-poll-policy.js";
import {
  GmailRestClient,
  GmailTokenExpiredError,
  type GmailProxyHttpOptions,
  type GmailTokenRefreshFn,
} from "./gmail-rest-client.js";
import {
  GmailImapClient,
  IMAP_MAX_LITERAL_BYTES,
  runImapPollSession,
  scanImapListHeaders,
  type ImapSelectInfo,
  type ImapTransportOverride,
} from "./imap-client.js";
import { parseEmailHeaderBlock, parseRawEmail, type ParsedEmailHeaders } from "./mime-parser.js";
import {
  GmailSmtpClient,
  buildRfc5322Message,
  type SmtpAttachmentInput,
  type SmtpTransportOverride,
} from "./smtp-client.js";

const EMAIL_CONNECT_VERIFY_TIMEOUT_MS = 9_000;
const LIST_SCAN_WINDOW_UIDS = 200;
const MAX_SCAN_WINDOWS = 15;
const MAX_OAUTH_LIST_PAGES = 5;
const IMAP_BODY_BATCH_MAX_COUNT = 16;
const IMAP_BODY_BATCH_MAX_BYTES = 4 * 1024 * 1024;
const EMPTY_POLL = { reanchored: false, delivered: 0, blocked: 0 };

interface GmailInboundEvent {
  trigger: DaemonImTriggerConfig; wakeupLine: string; payload: EmailWakeupPayload; externalDeliveryId: string;
}
interface GmailBlockedEvent {
  trigger: DaemonImTriggerConfig; senderAddress: string; senderLabel: string;
  subject: string; externalDeliveryId: string;
}
export interface GmailConnectorOpts {
  onInboundEmail: (event: GmailInboundEvent) => Promise<void>;
  onBlockedEmail: (event: GmailBlockedEvent) => Promise<void>;
  canDeliverInbound?: () => boolean;
  onStatus?: (frame: ImStatusFrame) => void;
  refreshGmailOAuth?: GmailTokenRefreshFn;
  gmailApiBaseUrl?: string;
  gmailProxyHttpOpts?: GmailProxyHttpOptions;
  pollIntervalMs?: number;
  maxPollBackoffMs?: number;
  pollCircuitBreakerThreshold?: number;
  random?: () => number;
  imapTestTransport?: ImapTransportOverride;
  smtpTestTransport?: SmtpTransportOverride;
  disableBackgroundLoop?: boolean;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
}
export interface ResolvedOutboundTarget {
  to: string[]; cc: string[]; bcc: string[]; subject: string;
  inReplyTo?: string; references: string[]; threadId?: string; replyRef: StoredEmailReplyRef | null;
}
export interface GmailOutboundBody {
  to: string[]; cc: string[]; bcc: string[]; subject: string; text: string;
  inReplyTo?: string; references?: string[]; threadId?: string; attachments?: SmtpAttachmentInput[];
}

function classifyConnectErrorCode(err: unknown): EmailConnectErrorCode {
  const rawCode = (err as { code?: unknown } | null)?.code;
  const errCode = typeof rawCode === "string" ? rawCode : "";
  if (errCode === "invalid_credentials") return "invalid_credentials";
  const upper = errCode.toUpperCase();
  const isTimeout = errCode === "timeout" || upper === "ETIMEDOUT" || upper === "ESOCKETTIMEDOUT"
    || (err instanceof Error && /timeout|timed out/i.test(err.message));
  return isTimeout ? "timeout" : "connection_failed";
}

export class GmailConnector {
  readonly store: EmailStore;
  private config: DaemonImTriggerConfig;
  private stopped = false;
  private stopAbort = new AbortController();
  private pollAbort = new AbortController();
  private pollEpoch = 0;
  private pendingImmediatePoll = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private lastError: string | null = null;
  private readonly pollState = new GmailPollCircuitState();
  private restClientCache: { refreshToken: string; client: GmailRestClient } | null = null;
  private readonly deliveredOAuthIds = new Set<string>();

  constructor(stateRootDir: string, config: DaemonImTriggerConfig, private readonly opts: GmailConnectorOpts) {
    this.config = { ...config };
    this.store = new EmailStore(stateRootDir, config.botId, config.triggerId);
  }

  get triggerConfig(): DaemonImTriggerConfig { return this.config; }
  get folderOrLabel(): string { return this.config.folderOrLabel?.trim() || DEFAULT_EMAIL_FOLDER_OR_LABEL; }
  get outboundPolicy(): EmailOutboundPolicy { return this.config.outboundPolicy ?? DEFAULT_EMAIL_OUTBOUND_POLICY; }
  get replyMode(): EmailReplyMode { return this.config.replyMode ?? DEFAULT_EMAIL_REPLY_MODE; }
  get readScope(): EmailReadScope { return this.config.readScope ?? DEFAULT_EMAIL_READ_SCOPE; }
  private isFolderScope(): boolean { return this.readScope === "folder"; }
  getAccountEmail(): string | null { return this.store.loadCredentials()?.accountEmail ?? this.config.accountEmail ?? null; }
  hasReplyRef(ref: string): boolean { return this.store.hasReplyRef(ref); }
  get isStopped(): boolean { return this.stopped; }

  getAccountSummary(): EmailAccountSummary {
    const creds = this.store.loadCredentials();
    const status = !this.config.enabled
      ? "paused"
      : !creds ? "setup_required"
      : this.pollState.tokenExpired ? "session_expired"
      : (this.pollState.circuitOpen || this.lastError) ? "error" : "connected";
    return {
      triggerId: this.config.triggerId, name: this.config.name, provider: "gmail",
      accountEmail: creds?.accountEmail ?? this.config.accountEmail ?? null,
      ...(creds ? { authType: creds.authType } : {}),
      status, outboundPolicy: this.outboundPolicy, replyMode: this.replyMode,
      folderOrLabel: this.folderOrLabel, readScope: this.readScope,
    };
  }

  updateConfig(next: DaemonImTriggerConfig): void {
    const wasEnabled = this.config.enabled;
    const prevFolder = this.folderOrLabel;
    const prevScope = this.readScope;
    const prevAccount = this.config.accountEmail ?? null;
    this.config = { ...next };
    if (!this.isFolderScope()) {
      this.store.pruneReplyRefs((entry) => isEmailSenderAllowed(entry.fromAddress, this.config.allowedSenders));
    }
    const folderChanged = prevFolder !== this.folderOrLabel;
    const scopeChanged = prevScope !== this.readScope;
    const accountChanged = prevAccount !== (next.accountEmail ?? null);
    const reenabled = !wasEnabled && next.enabled;
    if (folderChanged) this.restClientCache?.client.clearLabelCache();
    if (!next.enabled) {
      if (wasEnabled) this.advancePollEpoch(false);
      return;
    }
    if ((reenabled || folderChanged || scopeChanged || accountChanged) && !this.stopped) {
      if (this.pollState.resetForConfigChange()) {
        this.lastError = null;
        this.advancePollEpoch(true);
      }
      return;
    }
    if (!this.stopped && !this.timer && !this.polling) this.scheduleNextPoll();
  }

  canAutoSendTo(recipients: readonly string[]): boolean {
    if (this.outboundPolicy !== "auto_send" || recipients.length === 0) return false;
    const allowlist = [...this.config.allowedSenders];
    const ownEmail = this.getAccountEmail();
    if (ownEmail) allowlist.push(ownEmail);
    return allowlist.length > 0 && recipients.every((addr) => isEmailSenderAllowed(addr, allowlist));
  }

  start(): void {
    this.stopped = false;
    if (this.stopAbort.signal.aborted) this.stopAbort = new AbortController();
    if (this.pollAbort.signal.aborted) this.pollAbort = new AbortController();
    this.scheduleNextPoll(0);
  }

  stop(clearState = false): void {
    this.stopped = true;
    this.pendingImmediatePoll = false;
    this.pollEpoch += 1;
    this.pollAbort.abort();
    this.stopAbort.abort();
    this.clearTimer();
    this.pollState.resetForStop(clearState);
    this.restClientCache = null;
    this.deliveredOAuthIds.clear();
    if (clearState) {
      this.lastError = null;
      this.store.clearAll();
    }
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private advancePollEpoch(triggerImmediate: boolean): void {
    this.pollEpoch += 1;
    this.pollAbort.abort();
    this.pollAbort = new AbortController();
    this.clearTimer();
    if (!triggerImmediate) {
      this.pendingImmediatePoll = false;
      return;
    }
    if (this.polling) {
      this.pendingImmediatePoll = true;
      return;
    }
    this.scheduleNextPoll(0);
  }

  private scheduleNextPoll(delayMs?: number): void {
    if (
      this.stopped
      || !this.config.enabled
      || this.opts.disableBackgroundLoop
      || this.pollState.isBlocked()
      || !this.store.loadCredentials()
    ) {
      this.clearTimer();
      return;
    }
    this.clearTimer();
    const effectiveDelay = this.pollState.resolveDelayMs(this.opts.pollIntervalMs, delayMs);
    const scheduledEpoch = this.pollEpoch;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (scheduledEpoch !== this.pollEpoch) return;
      void this.pollOnce()
        .catch(() => undefined)
        .finally(() => {
          if (scheduledEpoch === this.pollEpoch) this.scheduleNextPoll();
        });
    }, clampTimeoutMs(effectiveDelay));
    this.timer.unref?.();
  }

  private isOutboundAlive(opts?: { isWriteAlive?: () => boolean }): boolean {
    return !this.stopped && this.config.enabled && (opts?.isWriteAlive ? opts.isWriteAlive() : true);
  }

  private transportOpts(opts?: { isWriteAlive?: () => boolean; timeoutMs?: number; signal?: AbortSignal }) {
    const signal = opts?.signal
      ? AbortSignal.any([this.stopAbort.signal, opts.signal])
      : this.stopAbort.signal;
    return {
      signal,
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts?.isWriteAlive ? { isWriteAlive: opts.isWriteAlive } : {}),
    };
  }

  private imapClient(opts?: {
    isWriteAlive?: () => boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): GmailImapClient {
    return new GmailImapClient({
      ...this.transportOpts(opts),
      ...(this.opts.imapTestTransport ? { testTransport: this.opts.imapTestTransport } : {}),
    });
  }

  private smtpClient(opts?: { isWriteAlive?: () => boolean; timeoutMs?: number }): GmailSmtpClient {
    return new GmailSmtpClient({
      ...this.transportOpts(opts),
      ...(this.opts.smtpTestTransport ? { testTransport: this.opts.smtpTestTransport } : {}),
    });
  }

  private createRestClient(
    refreshToken: string,
    opts?: { initialAccessToken?: string; initialExpiresAtMs?: number },
  ): GmailRestClient {
    const refreshAccessToken: GmailTokenRefreshFn = this.opts.refreshGmailOAuth ?? (async () => ({
      ok: false, code: "connection_failed", error: "Gmail OAuth token refresh is not configured.",
    }));
    return new GmailRestClient({
      botId: this.config.botId, triggerId: this.config.triggerId,
      refreshToken, refreshAccessToken, signal: this.stopAbort.signal,
      ...(opts?.initialAccessToken ? { initialAccessToken: opts.initialAccessToken } : {}),
      ...(opts?.initialExpiresAtMs ? { initialExpiresAtMs: opts.initialExpiresAtMs } : {}),
      ...(this.opts.gmailApiBaseUrl ? { apiBaseUrl: this.opts.gmailApiBaseUrl } : {}),
      ...this.opts.gmailProxyHttpOpts,
    });
  }

  private restClient(refreshToken: string): GmailRestClient {
    if (this.restClientCache?.refreshToken === refreshToken) return this.restClientCache.client;
    const client = this.createRestClient(refreshToken);
    this.restClientCache = { refreshToken, client };
    return client;
  }

  private emitStatus(status: "connected" | "session_expired" | "error", error: string | null): void {
    if (this.stopped) return;
    this.opts.onStatus?.({
      type: "im_status",
      botId: this.config.botId,
      triggerId: this.config.triggerId,
      provider: "gmail",
      status,
      botAccountLabel: this.getAccountEmail(),
      error,
    });
  }

  private handleTokenExpired(
    err: GmailTokenExpiredError,
    target: "connect" | "poll" | "send" = "poll",
  ): void {
    const safeError = this.pollState.markTokenExpired();
    this.lastError = safeError;
    this.advancePollEpoch(false);
    this.recordError(target, err, "http");
    this.emitStatus("session_expired", safeError);
  }

  private handlePollSuccess(): void {
    if (this.pollState.isBlocked()) return;
    this.lastError = null;
    if (!this.pollState.markSuccess().emitRecovered) return;
    this.emitStatus("connected", null);
    try {
      this.opts.onOpTelemetry?.({
        kind: "operation",
        name: "daemon.im",
        surface: "gmail",
        target: "poll_recovered",
        outcome: "ok",
      });
    } catch {}
  }

  private async withImapSession<T>(
    fn: (
      client: GmailImapClient, info: ImapSelectInfo,
      creds: Extract<StoredEmailCredentials, { authType: "app_password" }>,
    ) => Promise<T>,
    opts?: { isWriteAlive?: () => boolean; signal?: AbortSignal },
  ): Promise<T> {
    const creds = this.store.loadCredentials();
    if (!creds) throw new Error("Gmail account is not connected");
    if (creds.authType !== "app_password") throw new Error("Gmail account uses OAuth; IMAP session unavailable");
    const client = this.imapClient(opts);
    try {
      await client.connect();
      await client.login(creds.accountEmail, creds.appPassword);
      return await fn(client, await client.selectMailbox(this.folderOrLabel), creds);
    } finally {
      await client.logout();
    }
  }

  private upsertReplyRef(
    parsed: ParsedEmailHeaders, uid: number, uidValidity: number,
    threadId?: string, deferPersist = false, gmailMessageId?: string,
  ): StoredEmailReplyRef {
    const fallbackThread = gmailMessageId ? `gm_${gmailMessageId}` : `uid_${uidValidity}_${uid}`;
    return this.store.createReplyRef("gmail", {
      uid, uidValidity, ...(gmailMessageId ? { gmailMessageId } : {}), folder: this.folderOrLabel,
      ...(parsed.messageIdHeader ? { messageIdHeader: parsed.messageIdHeader } : {}),
      references: parsed.references, threadId: threadId ?? parsed.messageIdHeader ?? fallbackThread,
      fromAddress: parsed.from.address, ...(parsed.from.name ? { fromName: parsed.from.name } : {}),
      ...(parsed.replyTo ? { replyToAddress: parsed.replyTo.address } : {}),
      toAddresses: parsed.to.map((p) => p.address), ccAddresses: parsed.cc.map((p) => p.address),
      subject: parsed.subject,
    }, deferPersist ? { deferPersist: true } : undefined);
  }

  private advanceCursor(uidValidity: number, uid: number): void {
    if (!this.stopped) this.store.saveCursor({ uidValidity, lastUid: uid, updatedAt: new Date().toISOString() });
  }

  private recordError(target: "connect" | "poll" | "send", err: unknown, protocol: "imap" | "smtp" | "http"): void {
    if (this.stopped) return;
    const status = (err as { status?: unknown } | null)?.status;
    const { outcome, errorCode } = classifyImError(err, {
      protocol, ...(typeof status === "number" ? { httpStatus: status } : {}),
    });
    emitOpError(this.opts.onOpTelemetry, "daemon.im", "gmail", target, errorCode, outcome);
  }

  private finishConnect(email: string): { ok: true; accountEmail: string } {
    this.pollState.resetForConnect();
    this.config = { ...this.config, accountEmail: email };
    this.lastError = null;
    this.advancePollEpoch(this.config.enabled && !this.opts.disableBackgroundLoop);
    return { ok: true, accountEmail: email };
  }

  private validateConnectInput(accountEmail: string) {
    if (this.stopped) {
      return { ok: false as const, code: "connection_failed" as const, error: "Email connector is stopped." };
    }
    const email = normalizeStrictEmailAddress(accountEmail);
    if (!email) return { ok: false as const, code: "invalid_request" as const, error: "Invalid email address." };
    return { ok: true as const, email };
  }

  private async writeOAuthRaw(
    kind: "draft" | "send",
    input: GmailOutboundBody,
    creds: Extract<StoredEmailCredentials, { authType: "oauth" }>,
    isWriteAlive: () => boolean,
  ): Promise<{ id: string; messageId: string }> {
    const { raw, messageId } = buildRfc5322Message({ ...input, from: creds.accountEmail, includeBccHeader: true });
    const reqOpts = { ...(input.threadId ? { threadId: input.threadId } : {}), isWriteAlive };
    try {
      const client = this.restClient(creds.refreshToken);
      const res = kind === "draft"
        ? await client.createRawDraft(raw, reqOpts)
        : await client.sendRawMessage(raw, reqOpts);
      return { id: res.id, messageId };
    } catch (err) {
      if (err instanceof GmailTokenExpiredError) this.handleTokenExpired(err, "send");
      else this.recordError("send", err, "http");
      throw err;
    }
  }

  private requireOutbound(opts?: { isWriteAlive?: () => boolean }) {
    const isWriteAlive = () => this.isOutboundAlive(opts);
    if (!isWriteAlive()) throw createEmailFencedError();
    const creds = this.store.loadCredentials();
    if (!creds) throw new Error("Gmail account is not connected");
    return { creds, isWriteAlive };
  }

  private buildMessageSummary(
    replyRef: StoredEmailReplyRef, parsed: ParsedEmailHeaders, unread: boolean,
  ): EmailMessageSummary {
    return {
      mailRef: replyRef.ref, triggerId: this.config.triggerId, threadId: replyRef.threadId,
      from: parsed.from, to: parsed.to, subject: parsed.subject,
      snippet: "", time: parsed.dateIso, unread, hasAttachments: false,
    };
  }

  private buildMessageDetail(
    ref: StoredEmailReplyRef, parsed: ReturnType<typeof parseRawEmail>,
    threadId: string | undefined, unread: boolean,
  ): EmailMessageDetail {
    return {
      ...this.buildMessageSummary(ref, parsed, unread),
      externalRef: ref.ref, provider: "gmail", threadId: threadId ?? ref.threadId,
      ...(parsed.messageIdHeader ? { messageIdHeader: parsed.messageIdHeader } : {}),
      cc: parsed.cc, snippet: parsed.snippet, text: parsed.text,
      attachments: parsed.attachments, hasAttachments: parsed.attachments.length > 0,
    };
  }

  private classifyInboundHeaders(
    rawHeaders: string, ownEmail: string | null, size: number,
  ): { kind: "skip" } | { kind: "blocked"; value: ParsedEmailHeaders } | { kind: "fetch" } {
    try {
      const parsed = parseEmailHeaderBlock(rawHeaders);
      if (isAutoOrLoopMessage(parsed, (id) => this.store.hasSentMessageId(id))) return { kind: "skip" };
      if (!this.isFolderScope() && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, ownEmail)) {
        return { kind: "blocked", value: parsed };
      }
      return size > IMAP_MAX_LITERAL_BYTES ? { kind: "skip" } : { kind: "fetch" };
    } catch {
      return { kind: "skip" };
    }
  }

  private verifySenderAndParseRaw(
    raw: string, ownAccountEmail: string | null,
  ): { ok: true; parsed: ReturnType<typeof parseRawEmail> }
    | { ok: false; kind: "poison" | "blocked"; parsed?: ParsedEmailHeaders } {
    let parsed: ReturnType<typeof parseRawEmail>;
    try { parsed = parseRawEmail(raw); } catch { return { ok: false, kind: "poison" }; }
    if (!this.isFolderScope() && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, ownAccountEmail)) {
      return { ok: false, kind: "blocked", parsed };
    }
    return { ok: true, parsed };
  }

  async connectWithAppPassword(
    accountEmail: string, appPassword: string,
  ): Promise<{ ok: true; accountEmail: string } | { ok: false; code: EmailConnectErrorCode; error: string }> {
    const check = this.validateConnectInput(accountEmail);
    if (!check.ok) return check;
    const { email } = check;
    const fail = (err: unknown) => {
      this.lastError = sanitizeEmailTransportError(err);
      return { ok: false as const, code: classifyConnectErrorCode(err), error: this.lastError };
    };
    const imap = this.imapClient({ timeoutMs: EMAIL_CONNECT_VERIFY_TIMEOUT_MS });
    let imapOk = false;
    try {
      await imap.connect();
      await imap.login(email, appPassword);
      await imap.selectMailbox(this.folderOrLabel);
      imapOk = true;
    } catch (err) {
      this.recordError("connect", err, "imap");
      return fail(err);
    } finally {
      if (imapOk) await imap.logout();
      else imap.close();
    }
    if (this.stopped) return { ok: false, code: "connection_failed", error: "Email connector stopped." };
    try {
      await this.smtpClient({ timeoutMs: EMAIL_CONNECT_VERIFY_TIMEOUT_MS }).verifyCredentials(email, appPassword);
    } catch (err) {
      this.recordError("connect", err, "smtp");
      return fail(err);
    }
    if (this.stopped) return { ok: false, code: "connection_failed", error: "Email connector stopped." };
    this.store.saveCredentials(email, appPassword);
    this.restClientCache = null;
    return this.finishConnect(email);
  }

  async connectWithOAuth(
    accountEmail: string, oauth: EmailOAuthConnectPayload,
  ): Promise<{ ok: true; accountEmail: string } | { ok: false; code: EmailConnectErrorCode; error: string }> {
    const check = this.validateConnectInput(accountEmail);
    if (!check.ok) return check;
    const { email } = check;
    const client = this.createRestClient(oauth.refreshToken, {
      ...(oauth.accessToken ? { initialAccessToken: oauth.accessToken } : {}),
      ...(oauth.expiresAtMs ? { initialExpiresAtMs: oauth.expiresAtMs } : {}),
    });
    let profile: { emailAddress: string; historyId: string };
    try {
      profile = await client.getProfile();
    } catch (err) {
      this.recordError("connect", err, "http");
      const code = err instanceof GmailTokenExpiredError ? "token_expired" : classifyConnectErrorCode(err);
      const safeError = sanitizeEmailTransportError(err, "Gmail OAuth connection failed.", "oauth");
      if (!(this.store.loadCredentials()?.authType === "app_password" && this.lastError === null)) {
        this.lastError = safeError;
      }
      return { ok: false, code, error: safeError };
    }
    if (this.stopped) return { ok: false, code: "connection_failed", error: "Email connector stopped." };
    if (profile.emailAddress !== email) {
      return { ok: false, code: "invalid_credentials", error: "Connected Google account does not match email." };
    }
    const prevCreds = this.store.loadCredentials();
    this.store.saveOAuthCredentials(email, oauth.refreshToken, oauth.scopes ?? []);
    this.restClientCache = { refreshToken: oauth.refreshToken, client };
    this.deliveredOAuthIds.clear();
    if (!this.store.loadHistoryCursor() || prevCreds?.authType !== "oauth" || prevCreds.accountEmail !== email) {
      this.store.saveHistoryCursor(profile.historyId);
    }
    return this.finishConnect(email);
  }

  private buildWakeupEvent(
    parsed: ReturnType<typeof parseRawEmail>, replyRef: StoredEmailReplyRef, externalDeliveryId: string,
  ): GmailInboundEvent {
    const payload: EmailWakeupPayload = {
      kind: "email", platform: "gmail", trigger: this.config.name || "Gmail",
      ref: replyRef.ref, threadId: replyRef.threadId, from: parsed.from, to: parsed.to, cc: parsed.cc,
      subject: parsed.subject, snippet: parsed.snippet.slice(0, EMAIL_SNIPPET_MAX_LENGTH),
      text: parsed.text.slice(0, EMAIL_WAKEUP_TEXT_MAX_LENGTH), attachments: parsed.attachments,
      outboundPolicy: this.outboundPolicy, replyMode: this.replyMode,
      time: parsed.dateIso, untrustedExternalContent: true,
      ...(this.config.instruction.trim() ? { instruction: this.config.instruction.trim() } : {}),
    };
    return { trigger: this.config, wakeupLine: buildEmailWakeupLine(payload), payload, externalDeliveryId };
  }

  private async emitBlocked(p: ParsedEmailHeaders, deliveryId: string): Promise<"blocked"> {
    await this.opts.onBlockedEmail({
      trigger: this.config, senderAddress: p.from.address, senderLabel: p.from.name || p.from.address,
      subject: p.subject, externalDeliveryId: deliveryId,
    });
    return "blocked";
  }

  private markOAuthProcessed(msgId: string): void {
    this.deliveredOAuthIds.add(msgId);
    if (this.deliveredOAuthIds.size > 500) {
      const oldest = this.deliveredOAuthIds.values().next().value;
      if (oldest !== undefined) this.deliveredOAuthIds.delete(oldest);
    }
  }

  private async runRestRead<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof GmailTokenExpiredError) this.handleTokenExpired(err);
      throw err;
    }
  }

  private async fetchRestOrSkipOversized<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "response_too_large") return null;
      throw err;
    }
  }

  private async pollOnceOAuth(
    creds: Extract<StoredEmailCredentials, { authType: "oauth" }>,
    pollSignal: AbortSignal,
  ): Promise<{ reanchored: boolean; delivered: number; blocked: number }> {
    const client = this.restClient(creds.refreshToken);
    const labelId = await client.resolveLabelId(this.folderOrLabel, pollSignal);
    const cursor = this.store.loadHistoryCursor();
    const hist = cursor ? await client.listHistoryAdded(cursor.historyId, labelId, pollSignal) : null;
    if (!hist || hist.expired) {
      const profile = await client.getProfile(pollSignal);
      if (!this.stopped && !pollSignal.aborted) this.store.saveHistoryCursor(profile.historyId);
      this.deliveredOAuthIds.clear();
      return { reanchored: true, delivered: 0, blocked: 0 };
    }
    let delivered = 0;
    let blocked = 0;
    for (const msgId of hist.messageIds) {
      if (this.stopped || pollSignal.aborted) break;
      if (this.deliveredOAuthIds.has(msgId)) continue;
      const meta = await this.fetchRestOrSkipOversized(() => client.getMessageMetadata(msgId, pollSignal));
      if (!meta || this.stopped || pollSignal.aborted) continue;
      const deliveryId = `gmail:${msgId}`;
      const cls = this.classifyInboundHeaders(meta.rawHeaders, creds.accountEmail, meta.sizeEstimate);
      if (cls.kind === "skip") continue;
      if (cls.kind === "blocked") {
        await this.emitBlocked(cls.value, deliveryId);
        this.markOAuthProcessed(msgId);
        blocked += 1;
        continue;
      }
      const full = await this.fetchRestOrSkipOversized(() => client.getMessageRaw(msgId, pollSignal));
      if (!full || this.stopped || pollSignal.aborted) continue;
      const checked = this.verifySenderAndParseRaw(full.raw, creds.accountEmail);
      if (!checked.ok) {
        if (checked.kind === "blocked" && checked.parsed) {
          await this.emitBlocked(checked.parsed, deliveryId);
          this.markOAuthProcessed(msgId);
          blocked += 1;
        }
        continue;
      }
      const replyRef = this.upsertReplyRef(checked.parsed, 0, 0, full.threadId, false, msgId);
      await this.opts.onInboundEmail(this.buildWakeupEvent(checked.parsed, replyRef, deliveryId));
      this.markOAuthProcessed(msgId);
      delivered += 1;
    }
    if (!this.stopped && !pollSignal.aborted) {
      this.store.saveHistoryCursor(hist.historyId);
      this.deliveredOAuthIds.clear();
    }
    return { reanchored: false, delivered, blocked };
  }

  async pollOnce(): Promise<{ reanchored: boolean; delivered: number; blocked: number }> {
    const creds = this.store.loadCredentials();
    if (this.polling || this.stopped || this.pollState.isBlocked() || !this.config.enabled || !creds) {
      return EMPTY_POLL;
    }
    if (this.opts.canDeliverInbound && !this.opts.canDeliverInbound()) return EMPTY_POLL;
    this.polling = true;
    const epoch = this.pollEpoch;
    const pollSignal = this.pollAbort.signal;
    const protocol = creds.authType === "oauth" ? "http" : "imap";
    try {
      const result = creds.authType === "oauth"
        ? await this.pollOnceOAuth(creds, pollSignal)
        : await this.withImapSession(async (client, info) => {
          const ownEmail = this.getAccountEmail();
          return await runImapPollSession<ParsedEmailHeaders, GmailInboundEvent>({
            client, info, cursor: this.store.loadCursor(),
            saveCursor: (c) => this.store.saveCursor(c),
            windowUids: LIST_SCAN_WINDOW_UIDS, maxWindows: MAX_SCAN_WINDOWS,
            batchMaxCount: IMAP_BODY_BATCH_MAX_COUNT, batchMaxBytes: IMAP_BODY_BATCH_MAX_BYTES,
            isStopped: () => this.stopped || pollSignal.aborted,
            classifyHeader: (hdr) => this.classifyInboundHeaders(hdr.rawHeaders, ownEmail, hdr.size),
            prepareMessage: (fetched, threadId) => {
              const checked = this.verifySenderAndParseRaw(fetched.raw, ownEmail);
              if (!checked.ok) {
                return checked.kind === "blocked" && checked.parsed
                  ? { kind: "blocked", value: checked.parsed }
                  : { kind: "skip" };
              }
              const ref = this.upsertReplyRef(
                checked.parsed, fetched.uid, info.uidValidity, fetched.threadId ?? threadId, true,
              );
              const deliveryId = `imap:${info.uidValidity}:${fetched.uid}`;
              return { kind: "ready", value: this.buildWakeupEvent(checked.parsed, ref, deliveryId) };
            },
            flushReplyRefs: () => this.store.flushReplyRefs(),
            onBlocked: async (parsed, uid) => {
              await this.emitBlocked(parsed, `imap:${info.uidValidity}:${uid}`);
            },
            onReady: async (ev) => { await this.opts.onInboundEmail(ev); },
            advanceCursor: (uid) => this.advanceCursor(info.uidValidity, uid),
          });
        }, { signal: pollSignal });
      if (epoch === this.pollEpoch && !this.stopped) this.handlePollSuccess();
      return result;
    } catch (err) {
      if (
        this.stopped
        || epoch !== this.pollEpoch
        || (err as { code?: unknown } | null)?.code === "email_fenced"
      ) {
        return EMPTY_POLL;
      }
      if (err instanceof GmailTokenExpiredError) {
        this.handleTokenExpired(err, "poll");
        return EMPTY_POLL;
      }
      const outcome = this.pollState.markFailure(err, creds.authType, {
        ...(this.opts.pollIntervalMs !== undefined ? { baseIntervalMs: this.opts.pollIntervalMs } : {}),
        ...(this.opts.maxPollBackoffMs !== undefined ? { maxBackoffMs: this.opts.maxPollBackoffMs } : {}),
        ...(this.opts.pollCircuitBreakerThreshold !== undefined
          ? { circuitBreakerThreshold: this.opts.pollCircuitBreakerThreshold }
          : {}),
        ...(this.opts.random ? { random: this.opts.random } : {}),
      });
      if (outcome.kind === "permanent") {
        this.lastError = outcome.statusMessage;
        this.clearTimer();
        this.emitStatus("error", outcome.statusMessage);
        emitOpError(this.opts.onOpTelemetry, "daemon.im", "gmail", "poll", outcome.telemetryCode, "error");
        throw err;
      }
      this.lastError = outcome.kind === "circuit_opened"
        ? outcome.statusMessage
        : sanitizeEmailTransportError(err, "Email operation failed", creds.authType);
      this.recordError("poll", err, protocol);
      if (outcome.kind === "circuit_opened") {
        this.clearTimer();
        this.emitStatus("error", outcome.statusMessage);
      }
      throw err;
    } finally {
      this.polling = false;
      if (this.pendingImmediatePoll) {
        this.pendingImmediatePoll = false;
        this.scheduleNextPoll(0);
      }
    }
  }

  async listMessages(query: MailMessagesQuery): Promise<MailMessagesResponse> {
    if (this.stopped) return { messages: [] };
    const limit = Math.min(EMAIL_MESSAGE_LIST_MAX_LIMIT, Math.max(1, query.limit ?? EMAIL_MESSAGE_LIST_DEFAULT_LIMIT));
    const creds = this.store.loadCredentials();
    const folderScope = this.isFolderScope();
    if (creds?.authType === "oauth") {
      return this.runRestRead(async () => {
        const client = this.restClient(creds.refreshToken);
        const labelId = await client.resolveLabelId(this.folderOrLabel);
        const messages: EmailMessageSummary[] = [];
        let pageToken = query.cursor;
        try {
          for (let page = 0; page < MAX_OAUTH_LIST_PAGES && messages.length < limit; page += 1) {
            const listed = await client.listMessages({
              labelId, query: query.query, unread: query.unread,
              maxResults: Math.max(1, limit - messages.length), pageToken,
            });
            pageToken = listed.nextPageToken;
            for (const msgId of listed.messageIds) {
              if (this.stopped) return { messages: [] };
              const meta = await this.fetchRestOrSkipOversized(() => client.getMessageMetadata(msgId));
              if (!meta) continue;
              let parsed: ParsedEmailHeaders;
              try {
                parsed = parseEmailHeaderBlock(meta.rawHeaders);
              } catch {
                continue;
              }
              const allowed = isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, creds.accountEmail);
              if (!folderScope && !allowed) continue;
              const ref = this.upsertReplyRef(parsed, 0, 0, meta.threadId, true, msgId);
              messages.push(this.buildMessageSummary(ref, parsed, meta.labelIds.includes("UNREAD")));
              if (messages.length >= limit) break;
            }
            if (!pageToken) break;
          }
        } finally {
          if (!this.stopped) this.store.flushReplyRefs();
        }
        return { messages, ...(pageToken ? { nextCursor: pageToken } : {}) };
      });
    }
    const beforeUid = query.cursor?.match(/^uid:(\d+)$/) ? Number.parseInt(query.cursor.slice(4), 10) : null;
    const needle = query.query?.trim().toLowerCase() ?? "";
    return this.withImapSession(async (client, info) => {
      if (this.stopped) return { messages: [] };
      const messages: EmailMessageSummary[] = [];
      let nextCursor: string | undefined;
      try {
        const scanned = await scanImapListHeaders({
          client, maxMailboxUid: Math.max(0, info.uidNext - 1), beforeUid, unread: query.unread, limit,
          windowUids: LIST_SCAN_WINDOW_UIDS, maxWindows: MAX_SCAN_WINDOWS, isStopped: () => this.stopped,
          onHeader: (hdr) => {
            const parsed = parseEmailHeaderBlock(hdr.rawHeaders);
            const allowed = isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, this.getAccountEmail());
            if (!folderScope && !allowed) return false;
            if (needle) {
              const hay = [
                parsed.from.address, parsed.from.name ?? "", parsed.subject,
                ...parsed.to.map((p) => p.address), ...parsed.cc.map((p) => p.address),
              ].join(" ").toLowerCase();
              if (!hay.includes(needle)) return false;
            }
            const ref = this.upsertReplyRef(parsed, hdr.uid, info.uidValidity, hdr.threadId, true);
            const unread = !hdr.flags.some((f) => f.toLowerCase() === "\\seen");
            messages.push(this.buildMessageSummary(ref, parsed, unread));
            return true;
          },
        });
        if (scanned.stopped) return { messages: [] };
        nextCursor = scanned.nextCursor;
      } finally {
        if (!this.stopped) this.store.flushReplyRefs();
      }
      return { messages, ...(nextCursor ? { nextCursor } : {}) };
    });
  }

  async getMessageDetail(mailRef: string): Promise<EmailMessageDetail | null> {
    const ref = this.store.getReplyRef(mailRef);
    const allowed = this.isFolderScope() || (ref && isEmailSenderAllowed(ref.fromAddress, this.config.allowedSenders));
    if (!ref || !allowed) return null;
    const creds = this.store.loadCredentials();
    const finish = (raw: string, ownEmail: string | null, threadId: string | undefined, unread: boolean) => {
      const checked = this.verifySenderAndParseRaw(raw, ownEmail);
      return checked.ok ? this.buildMessageDetail(ref, checked.parsed, threadId, unread) : null;
    };
    if (creds?.authType === "oauth") {
      if (!ref.gmailMessageId) return null;
      const f = await this.runRestRead(() => this.restClient(creds.refreshToken).getMessageRaw(ref.gmailMessageId!));
      return f ? finish(f.raw, creds.accountEmail, f.threadId, f.labelIds.includes("UNREAD")) : null;
    }
    return this.withImapSession(async (client, info) => {
      if (info.uidValidity !== ref.uidValidity) return null;
      const fetched = await client.fetchMessage(ref.uid);
      if (!fetched) return null;
      const unread = !fetched.flags.some((f) => f.toLowerCase() === "\\seen");
      return finish(fetched.raw, this.getAccountEmail(), fetched.threadId, unread);
    });
  }

  resolveOutboundTarget(input: {
    replyRef?: string; to?: readonly string[]; cc?: readonly string[]; bcc?: readonly string[]; subject?: string;
  }): { ok: true; target: ResolvedOutboundTarget } | { ok: false; status: number; code: string; error: string } {
    const norm = (raw: string) => extractStrictAddrSpec(raw) ?? raw.trim().toLowerCase();
    const ref = input.replyRef ? this.store.getReplyRef(input.replyRef) : null;
    if (input.replyRef && !ref) {
      return { ok: false, status: 404, code: "reply_ref_not_found", error: "Email reply ref not found" };
    }
    const to = input.to ? [...input.to] : [];
    const cc = input.cc ? [...input.cc] : [];
    const bcc = input.bcc ? [...input.bcc] : [];
    if (ref) {
      if (!this.isFolderScope() && !isEmailSenderAllowed(ref.fromAddress, this.config.allowedSenders)) {
        return {
          ok: false, status: 403, code: "sender_not_allowed",
          error: "Original email sender is no longer in the allowed senders list",
        };
      }
      const fromNorm = norm(ref.fromAddress);
      const replyToNorm = ref.replyToAddress ? norm(ref.replyToAddress) : null;
      if (replyToNorm && replyToNorm !== fromNorm && !isEmailSenderAllowed(replyToNorm, this.config.allowedSenders)) {
        if (to.length === 0 || [...to, ...cc, ...bcc].map(norm).includes(replyToNorm)) {
          return {
            ok: false, status: 403, code: "reply_to_hijack_blocked",
            error: "Blocked Reply-To redirect to an unallowlisted address",
          };
        }
      }
      if (!to.length) to.push(ref.fromAddress);
    }
    const subject = input.subject !== undefined
      ? input.subject
      : ref ? (/^re:/i.test(ref.subject) ? ref.subject : `Re: ${ref.subject}`) : "";
    const references = ref ? [...ref.references, ...(ref.messageIdHeader ? [ref.messageIdHeader] : [])] : [];
    return {
      ok: true,
      target: {
        to, cc, bcc, subject, references, replyRef: ref,
        ...(ref?.messageIdHeader ? { inReplyTo: ref.messageIdHeader } : {}),
        ...(ref?.gmailMessageId ? { threadId: ref.threadId } : {}),
      },
    };
  }

  async createDraft(
    input: GmailOutboundBody, opts?: { isWriteAlive?: () => boolean },
  ): Promise<{ draftId: string; accountEmail: string }> {
    const { creds, isWriteAlive } = this.requireOutbound(opts);
    if (!isWriteAlive()) throw createEmailFencedError();
    if (creds.authType === "oauth") {
      const { id } = await this.writeOAuthRaw("draft", input, creds, isWriteAlive);
      return { draftId: id, accountEmail: creds.accountEmail };
    }
    return this.withImapSession(async (client, _info, imapCreds) => {
      if (!isWriteAlive()) throw createEmailFencedError();
      const { raw, messageId } = buildRfc5322Message({
        ...input, from: imapCreds.accountEmail, includeBccHeader: true,
      });
      const res = await client.appendDraft(raw, GMAIL_DRAFTS_MAILBOX);
      return {
        draftId: res.draftUid ? `draft_uid_${res.draftUid}` : messageId.replace(/[<>]/g, ""),
        accountEmail: imapCreds.accountEmail,
      };
    }, { isWriteAlive });
  }

  async sendDirect(
    input: GmailOutboundBody, opts?: { isWriteAlive?: () => boolean },
  ): Promise<{ messageId: string; accountEmail: string }> {
    const { creds, isWriteAlive } = this.requireOutbound(opts);
    if (!isWriteAlive()) throw createEmailFencedError();
    if (creds.authType === "oauth") {
      const { id, messageId } = await this.writeOAuthRaw("send", input, creds, isWriteAlive);
      if (!this.stopped) this.store.recordSentMessageId(messageId);
      return { messageId: id || messageId, accountEmail: creds.accountEmail };
    }
    try {
      const res = await this.smtpClient({ isWriteAlive }).sendMessage(
        creds.accountEmail, creds.appPassword,
        { ...input, from: creds.accountEmail, includeBccHeader: false },
      );
      if (!this.stopped) this.store.recordSentMessageId(res.messageId);
      return { messageId: res.messageId, accountEmail: creds.accountEmail };
    } catch (err) {
      this.recordError("send", err, "smtp");
      throw err;
    }
  }
}

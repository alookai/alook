import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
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
  type EmailOutboundPolicy,
  type EmailReadScope,
  type EmailWakeupPayload,
  type MailMessagesQuery,
  type MailMessagesResponse,
} from "@alook/shared";
import type { Logger } from "../../logger.js";
import type { DaemonImTriggerConfig } from "../../server/contract.js";
import { classifyImError } from "../../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../../telemetry/op-telemetry-buffer.js";
import { clampTimeoutMs } from "../../util/security.js";
import {
  GMAIL_DRAFTS_MAILBOX,
  createEmailFencedError,
  extractStrictAddrSpec,
  isEmailSenderAllowed,
  reconcileImapCursor,
  sanitizeEmailTransportError,
} from "./email-protocol.js";
import { EmailStore, type StoredEmailCredentials, type StoredEmailReplyRef } from "./email-store.js";
import {
  GmailImapClient,
  IMAP_MAX_LITERAL_BYTES,
  type ImapSelectInfo,
  type ImapTransportOverride,
} from "./imap-client.js";
import { parseEmailHeaderBlock, parseRawEmail, type ParsedEmailHeaders } from "./mime-parser.js";
import { GmailSmtpClient, buildRfc5322Message, type SmtpAttachmentInput, type SmtpTransportOverride } from "./smtp-client.js";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const EMAIL_CONNECT_VERIFY_TIMEOUT_MS = 9_000;
const LIST_SCAN_WINDOW_UIDS = 200;
const MAX_SCAN_WINDOWS = 15;
const IMAP_BODY_BATCH_MAX_COUNT = 16;
const IMAP_BODY_BATCH_MAX_BYTES = 4 * 1024 * 1024;

interface GmailInboundEvent {
  trigger: DaemonImTriggerConfig;
  wakeupLine: string;
  payload: EmailWakeupPayload;
  externalDeliveryId: string;
}
interface GmailBlockedEvent {
  trigger: DaemonImTriggerConfig;
  senderAddress: string;
  senderLabel: string;
  subject: string;
  externalDeliveryId: string;
}
export interface GmailConnectorOpts {
  onInboundEmail: (event: GmailInboundEvent) => Promise<void>;
  onBlockedEmail: (event: GmailBlockedEvent) => Promise<void>;
  pollIntervalMs?: number;
  imapTestTransport?: ImapTransportOverride;
  smtpTestTransport?: SmtpTransportOverride;
  disableBackgroundLoop?: boolean;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
}
export interface ResolvedOutboundTarget {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  inReplyTo?: string;
  references: string[];
  replyRef: StoredEmailReplyRef | null;
}
export interface GmailOutboundBody {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: SmtpAttachmentInput[];
}

function isAutoOrLoopMessage(parsed: ParsedEmailHeaders, store: EmailStore): boolean {
  const from = parsed.from.address.toLowerCase();
  return (
    /^(?:mailer-daemon|postmaster|noreply|no-reply)@/i.test(from)
    || Boolean(parsed.messageIdHeader && (/^<alook\./i.test(parsed.messageIdHeader) || store.hasSentMessageId(parsed.messageIdHeader)))
    || Boolean(parsed.autoSubmitted && parsed.autoSubmitted.toLowerCase() !== "no")
    || Boolean(parsed.precedence && /^(?:bulk|list|junk|auto_reply)$/i.test(parsed.precedence))
    || Boolean(parsed.xAutoreply && parsed.xAutoreply.toLowerCase() !== "no")
  );
}

const AUTHSERV_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

function isGoogleAuthservId(authservId?: string): boolean {
  return Boolean(
    authservId
    && AUTHSERV_HOST_RE.test(authservId)
    && (authservId === "google.com" || authservId.endsWith(".google.com")),
  );
}

function isAuthenticatedAllowedSender(
  parsed: ParsedEmailHeaders,
  allowedSenders: readonly string[],
  ownAccountEmail?: string | null,
): boolean {
  if (parsed.duplicateFrom) return false;
  if (!isEmailSenderAllowed(parsed.rawFrom, allowedSenders)) return false;
  const fromAddress = parsed.from.address.toLowerCase();
  const normalizedOwn = ownAccountEmail?.trim().toLowerCase() ?? "";
  if (!parsed.hasAuthResultsHeader && normalizedOwn && fromAddress === normalizedOwn) return true;
  const fromDomain = fromAddress.split("@")[1] ?? "";
  const auth = parsed.authResult;
  if (!fromDomain || !auth || !isGoogleAuthservId(auth.authservId)) return false;
  if (auth.dmarc) {
    if (auth.dmarc.result === "fail") return false;
    if (auth.dmarc.result === "pass" && auth.dmarc.headerFrom === fromDomain) return true;
  }
  if (auth.dkim.some((entry) => entry.result === "pass" && entry.domain === fromDomain)) return true;
  if (auth.spf.some((entry) => entry.result === "pass" && entry.domain === fromDomain)) return true;
  return false;
}

export class GmailConnector {
  readonly store: EmailStore;
  private config: DaemonImTriggerConfig;
  private stopped = false;
  private stopAbort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private lastError: string | null = null;

  constructor(stateRootDir: string, config: DaemonImTriggerConfig, private readonly opts: GmailConnectorOpts) {
    this.config = { ...config };
    this.store = new EmailStore(stateRootDir, config.botId, config.triggerId);
  }

  get triggerConfig(): DaemonImTriggerConfig { return this.config; }
  get folderOrLabel(): string { return this.config.folderOrLabel?.trim() || DEFAULT_EMAIL_FOLDER_OR_LABEL; }
  get outboundPolicy(): EmailOutboundPolicy { return this.config.outboundPolicy ?? DEFAULT_EMAIL_OUTBOUND_POLICY; }
  get readScope(): EmailReadScope { return this.config.readScope ?? DEFAULT_EMAIL_READ_SCOPE; }
  private isFolderScope(): boolean { return this.readScope === "folder"; }
  getAccountEmail(): string | null { return this.store.loadCredentials()?.accountEmail ?? this.config.accountEmail ?? null; }
  hasReplyRef(ref: string): boolean { return this.store.hasReplyRef(ref); }

  getAccountSummary(): EmailAccountSummary {
    const creds = this.store.loadCredentials();
    return {
      triggerId: this.config.triggerId,
      name: this.config.name,
      provider: "gmail",
      accountEmail: creds?.accountEmail ?? this.config.accountEmail ?? null,
      status: !this.config.enabled ? "paused" : !creds ? "setup_required" : this.lastError ? "error" : "connected",
      outboundPolicy: this.outboundPolicy,
      folderOrLabel: this.folderOrLabel,
      readScope: this.readScope,
    };
  }

  updateConfig(next: DaemonImTriggerConfig): void {
    const wasEnabled = this.config.enabled;
    this.config = { ...next };
    if (!this.isFolderScope()) {
      this.store.pruneReplyRefs((entry) => isEmailSenderAllowed(entry.fromAddress, this.config.allowedSenders));
    }
    if (!next.enabled && wasEnabled) this.clearTimer();
    else if (next.enabled && !this.stopped && !this.timer) this.scheduleNextPoll();
  }

  canAutoSendTo(recipients: readonly string[]): boolean {
    if (this.outboundPolicy !== "auto_send" || recipients.length === 0) return false;
    const allowlist = [...this.config.allowedSenders];
    const ownEmail = this.getAccountEmail();
    if (ownEmail) allowlist.push(ownEmail);
    return allowlist.length > 0 && recipients.every((addr) => isEmailSenderAllowed(addr, allowlist));
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  start(): void {
    this.stopped = false;
    if (this.stopAbort.signal.aborted) {
      this.stopAbort = new AbortController();
    }
    if (this.config.enabled && !this.opts.disableBackgroundLoop && this.store.loadCredentials()) this.scheduleNextPoll(0);
  }

  stop(clearState = false): void {
    this.stopped = true;
    this.stopAbort.abort();
    this.clearTimer();
    if (clearState) this.store.clearAll();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleNextPoll(delayMs = this.opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS): void {
    if (this.stopped || !this.config.enabled || this.opts.disableBackgroundLoop) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollOnce().catch(() => undefined).finally(() => this.scheduleNextPoll());
    }, clampTimeoutMs(delayMs));
    this.timer.unref?.();
  }

  private isOutboundAlive(opts?: { isWriteAlive?: () => boolean }): boolean {
    return !this.stopped && this.config.enabled && (opts?.isWriteAlive ? opts.isWriteAlive() : true);
  }

  private imapClient(opts?: { isWriteAlive?: () => boolean; timeoutMs?: number }): GmailImapClient {
    return new GmailImapClient({
      ...(this.opts.imapTestTransport ? { testTransport: this.opts.imapTestTransport } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      signal: this.stopAbort.signal,
      ...(opts?.isWriteAlive ? { isWriteAlive: opts.isWriteAlive } : {}),
    });
  }

  private smtpClient(opts?: { isWriteAlive?: () => boolean; timeoutMs?: number }): GmailSmtpClient {
    return new GmailSmtpClient({
      ...(this.opts.smtpTestTransport ? { testTransport: this.opts.smtpTestTransport } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      signal: this.stopAbort.signal,
      ...(opts?.isWriteAlive ? { isWriteAlive: opts.isWriteAlive } : {}),
    });
  }

  private async withImapSession<T>(
    fn: (client: GmailImapClient, info: ImapSelectInfo, creds: StoredEmailCredentials) => Promise<T>,
    opts?: { isWriteAlive?: () => boolean },
  ): Promise<T> {
    const creds = this.store.loadCredentials();
    if (!creds) throw new Error("Gmail account is not connected");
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
    parsed: ParsedEmailHeaders,
    uid: number,
    uidValidity: number,
    threadId?: string,
    deferPersist = false,
  ): StoredEmailReplyRef {
    return this.store.createReplyRef("gmail", {
      uid,
      uidValidity,
      folder: this.folderOrLabel,
      ...(parsed.messageIdHeader ? { messageIdHeader: parsed.messageIdHeader } : {}),
      references: parsed.references,
      threadId: threadId ?? parsed.messageIdHeader ?? `uid_${uidValidity}_${uid}`,
      fromAddress: parsed.from.address,
      ...(parsed.from.name ? { fromName: parsed.from.name } : {}),
      ...(parsed.replyTo ? { replyToAddress: parsed.replyTo.address } : {}),
      toAddresses: parsed.to.map((p) => p.address),
      ccAddresses: parsed.cc.map((p) => p.address),
      subject: parsed.subject,
    }, deferPersist ? { deferPersist: true } : undefined);
  }

  private advanceCursor(uidValidity: number, uid: number): void {
    if (this.stopped) return;
    this.store.saveCursor({ uidValidity, lastUid: uid, updatedAt: new Date().toISOString() });
  }

  private recordError(target: "connect" | "poll" | "send", err: unknown, protocol: "imap" | "smtp"): void {
    if (this.stopped) return;
    const { outcome, errorCode } = classifyImError(err, { protocol });
    emitOpError(this.opts.onOpTelemetry, "daemon.im", "gmail", target, errorCode, outcome);
  }

  async connectWithAppPassword(
    accountEmail: string,
    appPassword: string,
  ): Promise<{ ok: true; accountEmail: string } | { ok: false; code: EmailConnectErrorCode; error: string }> {
    if (this.stopped) {
      return { ok: false, code: "connection_failed", error: "Email connector is stopped." };
    }
    const email = normalizeStrictEmailAddress(accountEmail);
    if (!email) return { ok: false, code: "invalid_request", error: "Invalid email address." };

    const fail = (err: unknown): { ok: false; code: EmailConnectErrorCode; error: string } => {
      const rawCode = (err as { code?: unknown } | null)?.code;
      const errCode = typeof rawCode === "string" ? rawCode : "";
      const upper = errCode.toUpperCase();
      const isTimeout =
        errCode === "timeout"
        || upper === "ETIMEDOUT"
        || upper === "ESOCKETTIMEDOUT"
        || (err instanceof Error && /timeout|timed out/i.test(err.message));
      const code: EmailConnectErrorCode =
        errCode === "invalid_credentials"
          ? "invalid_credentials"
          : isTimeout
            ? "timeout"
            : "connection_failed";
      this.lastError = sanitizeEmailTransportError(err);
      return { ok: false, code, error: this.lastError };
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
    if (this.stopped) {
      return { ok: false, code: "connection_failed", error: "Email connector stopped during verification." };
    }

    try {
      await this.smtpClient({ timeoutMs: EMAIL_CONNECT_VERIFY_TIMEOUT_MS }).verifyCredentials(email, appPassword);
    } catch (err) {
      this.recordError("connect", err, "smtp");
      return fail(err);
    }
    if (this.stopped) {
      return { ok: false, code: "connection_failed", error: "Email connector stopped before saving credentials." };
    }

    this.store.saveCredentials(email, appPassword);
    this.config = { ...this.config, accountEmail: email };
    this.lastError = null;
    if (this.config.enabled && !this.opts.disableBackgroundLoop) this.scheduleNextPoll(0);
    return { ok: true, accountEmail: email };
  }

  async pollOnce(): Promise<{ reanchored: boolean; delivered: number; blocked: number }> {
    if (this.polling || this.stopped || !this.config.enabled || !this.store.loadCredentials()) {
      return { reanchored: false, delivered: 0, blocked: 0 };
    }
    this.polling = true;
    try {
      return await this.withImapSession(async (client, info) => {
        if (this.stopped) return { reanchored: false, delivered: 0, blocked: 0 };
        const maxMailboxUid = Math.max(0, info.uidNext - 1);
        const reconciled = reconcileImapCursor(this.store.loadCursor(), info.uidValidity, maxMailboxUid, new Date().toISOString());
        if (reconciled.reanchored) {
          if (this.stopped) return { reanchored: false, delivered: 0, blocked: 0 };
          this.store.saveCursor(reconciled.cursor);
          this.lastError = null;
          return { reanchored: true, delivered: 0, blocked: 0 };
        }
        const lastUid = reconciled.cursor.lastUid;
        if (lastUid >= maxMailboxUid) {
          this.lastError = null;
          return { reanchored: false, delivered: 0, blocked: 0 };
        }
        const newUids: number[] = [];
        let windowsScanned = 0;
        let highestScannedUid = lastUid;
        for (
          let lo = lastUid + 1;
          lo <= maxMailboxUid && newUids.length < LIST_SCAN_WINDOW_UIDS && windowsScanned < MAX_SCAN_WINDOWS;
          lo += LIST_SCAN_WINDOW_UIDS
        ) {
          if (this.stopped) return { reanchored: false, delivered: 0, blocked: 0 };
          const hi = Math.min(maxMailboxUid, lo + LIST_SCAN_WINDOW_UIDS - 1);
          windowsScanned += 1;
          highestScannedUid = hi;
          const found = await client.searchUids(`UID ${lo}:${hi}`);
          for (const u of found) {
            if (u > lastUid && u <= hi) newUids.push(u);
          }
        }
        if (this.stopped) return { reanchored: false, delivered: 0, blocked: 0 };
        const batchUids = [...new Set(newUids)].sort((a, b) => a - b).slice(0, LIST_SCAN_WINDOW_UIDS);
        if (!batchUids.length) {
          if (highestScannedUid > lastUid) this.advanceCursor(info.uidValidity, highestScannedUid);
          this.lastError = null;
          return { reanchored: false, delivered: 0, blocked: 0 };
        }

        const headers = (await client.fetchHeaders(batchUids)).sort((a, b) => a.uid - b.uid);
        if (this.stopped) return { reanchored: false, delivered: 0, blocked: 0 };
        let delivered = 0;
        let blocked = 0;
        let pendingSkippedUid: number | null = null;
        let loopFailed = false;
        const folderScope = this.isFolderScope();
        const ownAccountEmail = this.getAccountEmail();
        const blockEmail = async (parsed: ParsedEmailHeaders, deliveryId: string, uid: number): Promise<void> => {
          if (this.stopped) return;
          await this.opts.onBlockedEmail({
            trigger: this.config,
            senderAddress: parsed.from.address,
            senderLabel: parsed.from.name || parsed.from.address,
            subject: parsed.subject,
            externalDeliveryId: deliveryId,
          });
          if (this.stopped) return;
          blocked += 1;
          this.advanceCursor(info.uidValidity, uid);
          pendingSkippedUid = null;
        };

        type ClassifiedHeader =
          | { kind: "malformed" | "auto" | "oversized" }
          | { kind: "blocked" | "fetch"; parsed: ParsedEmailHeaders };
        type PreparedBody =
          | { kind: "missing" }
          | { kind: "poison" }
          | { kind: "blocked"; parsed: ParsedEmailHeaders }
          | { kind: "ready"; wakeupLine: string; payload: EmailWakeupPayload };

        const headerCache = new Array<ClassifiedHeader | undefined>(headers.length);
        const classifyHeaderAt = (idx: number): ClassifiedHeader => {
          const cached = headerCache[idx];
          if (cached) return cached;
          const hdr = headers[idx]!;
          let result: ClassifiedHeader = { kind: "malformed" };
          try {
            const parsed = parseEmailHeaderBlock(hdr.rawHeaders);
            result = isAutoOrLoopMessage(parsed, this.store)
              ? { kind: "auto" }
              : !folderScope && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, ownAccountEmail)
                ? { kind: "blocked", parsed }
                : hdr.size > IMAP_MAX_LITERAL_BYTES
                  ? { kind: "oversized" }
                  : { kind: "fetch", parsed };
          } catch { /* malformed */ }
          headerCache[idx] = result;
          return result;
        };
        const preparedBodies = new Map<number, PreparedBody>();
        const prepareBodyChunk = async (idx: number): Promise<PreparedBody> => {
          const current = headers[idx]!;
          const cached = preparedBodies.get(current.uid);
          if (cached) return cached;

          const chunkEntries = [{ uid: current.uid, threadId: current.threadId }];
          let chunkBytes = current.size;
          if (current.size > 0) {
            for (let j = idx + 1; j < headers.length && chunkEntries.length < IMAP_BODY_BATCH_MAX_COUNT; j += 1) {
              const cls = classifyHeaderAt(j);
              if (cls.kind === "blocked") break;
              if (cls.kind !== "fetch") continue;
              const candidate = headers[j]!;
              if (candidate.size <= 0 || chunkBytes + candidate.size > IMAP_BODY_BATCH_MAX_BYTES) break;
              chunkEntries.push({ uid: candidate.uid, threadId: candidate.threadId });
              chunkBytes += candidate.size;
            }
          }

          const batch = chunkEntries.length === 1
            ? { byUid: new Map([[current.uid, await client.fetchMessage(current.uid)]]), hadUnkeyed: false }
            : await client.fetchMessages(chunkEntries.map((e) => e.uid));

          for (const entry of chunkEntries) {
            if (this.stopped) return { kind: "missing" };
            let fetched = batch.byUid.get(entry.uid) ?? null;
            if (!fetched && batch.hadUnkeyed) fetched = await client.fetchMessage(entry.uid);
            if (this.stopped) return { kind: "missing" };
            if (!fetched) {
              preparedBodies.set(entry.uid, { kind: "missing" });
              continue;
            }
            try {
              const parsed = parseRawEmail(fetched.raw);
              if (!folderScope && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, ownAccountEmail)) {
                preparedBodies.set(entry.uid, { kind: "blocked", parsed });
                continue;
              }
              const replyRef = this.upsertReplyRef(
                parsed, entry.uid, info.uidValidity, fetched.threadId ?? entry.threadId, true,
              );
              const payload: EmailWakeupPayload = {
                kind: "email",
                platform: "gmail",
                trigger: this.config.name || "Gmail",
                ref: replyRef.ref,
                threadId: replyRef.threadId,
                from: parsed.from,
                to: parsed.to,
                cc: parsed.cc,
                subject: parsed.subject,
                snippet: parsed.snippet.slice(0, EMAIL_SNIPPET_MAX_LENGTH),
                text: parsed.text.slice(0, EMAIL_WAKEUP_TEXT_MAX_LENGTH),
                attachments: parsed.attachments,
                outboundPolicy: this.outboundPolicy,
                time: parsed.dateIso,
                untrustedExternalContent: true,
                ...(this.config.instruction.trim() ? { instruction: this.config.instruction.trim() } : {}),
              };
              preparedBodies.set(entry.uid, { kind: "ready", wakeupLine: buildEmailWakeupLine(payload), payload });
            } catch {
              preparedBodies.set(entry.uid, { kind: "poison" });
            }
          }
          if (this.stopped) return { kind: "missing" };
          // Flush all reply-refs for this chunk once BEFORE delivering or advancing cursor.
          this.store.flushReplyRefs();
          return preparedBodies.get(current.uid) ?? { kind: "missing" };
        };

        try {
          for (let idx = 0; idx < headers.length; idx += 1) {
            if (this.stopped) break;
            const hdr = headers[idx]!;
            const cls = classifyHeaderAt(idx);
            const deliveryId = `imap:${info.uidValidity}:${hdr.uid}`;
            if (cls.kind === "malformed" || cls.kind === "auto" || cls.kind === "oversized") {
              if (cls.kind === "malformed") {
                this.opts.logger?.warn("skipping malformed inbound email headers", {
                  triggerId: this.config.triggerId, uid: hdr.uid,
                });
              } else if (cls.kind === "oversized") {
                this.opts.logger?.warn("skipping oversized inbound email", {
                  triggerId: this.config.triggerId, uid: hdr.uid, size: hdr.size,
                });
              }
              pendingSkippedUid = hdr.uid;
              continue;
            }
            if (cls.kind === "blocked") {
              await blockEmail(cls.parsed, deliveryId, hdr.uid);
              continue;
            }
            const prepared = await prepareBodyChunk(idx);
            if (this.stopped) break;
            if (prepared.kind === "missing" || prepared.kind === "poison") {
              if (prepared.kind === "poison") {
                this.opts.logger?.warn("skipping unparseable inbound email poison pill", {
                  triggerId: this.config.triggerId, uid: hdr.uid,
                });
              }
              pendingSkippedUid = hdr.uid;
              continue;
            }
            if (prepared.kind === "blocked") {
              await blockEmail(prepared.parsed, deliveryId, hdr.uid);
              continue;
            }
            await this.opts.onInboundEmail({
              trigger: this.config,
              wakeupLine: prepared.wakeupLine,
              payload: prepared.payload,
              externalDeliveryId: deliveryId,
            });
            if (this.stopped) break;
            delivered += 1;
            this.advanceCursor(info.uidValidity, hdr.uid);
            pendingSkippedUid = null;
          }
        } catch (err) {
          loopFailed = true;
          throw err;
        } finally {
          if (pendingSkippedUid !== null && !this.stopped) {
            if (loopFailed) {
              try { this.advanceCursor(info.uidValidity, pendingSkippedUid); } catch { /* keep primary error */ }
            } else {
              this.advanceCursor(info.uidValidity, pendingSkippedUid);
            }
          }
        }
        this.lastError = null;
        return { reanchored: false, delivered, blocked };
      });
    } catch (err) {
      this.lastError = sanitizeEmailTransportError(err);
      this.recordError("poll", err, "imap");
      throw err;
    } finally {
      this.polling = false;
    }
  }

  async listMessages(query: MailMessagesQuery): Promise<MailMessagesResponse> {
    if (this.stopped) return { messages: [] };
    const limit = Math.min(EMAIL_MESSAGE_LIST_MAX_LIMIT, Math.max(1, query.limit ?? EMAIL_MESSAGE_LIST_DEFAULT_LIMIT));
    const beforeUid = query.cursor?.match(/^uid:(\d+)$/) ? Number.parseInt(query.cursor.slice(4), 10) : null;
    const needle = query.query?.trim().toLowerCase() ?? "";
    const folderScope = this.isFolderScope();

    return this.withImapSession(async (client, info) => {
      if (this.stopped) return { messages: [] };
      const maxMailboxUid = Math.max(0, info.uidNext - 1);
      let hi = beforeUid !== null ? Math.min(beforeUid - 1, maxMailboxUid) : maxMailboxUid;
      if (hi < 1) return { messages: [] };

      const messages: EmailMessageSummary[] = [];
      let scannedUids = 0;
      let windowsScanned = 0;
      let lowestScannedUid = hi;

      try {
        while (hi >= 1 && messages.length < limit && scannedUids < LIST_SCAN_WINDOW_UIDS && windowsScanned < MAX_SCAN_WINDOWS) {
          if (this.stopped) return { messages: [] };
          const lo = Math.max(1, hi - LIST_SCAN_WINDOW_UIDS + 1);
          windowsScanned += 1;
          const criteria = query.unread ? `UID ${lo}:${hi} UNSEEN` : `UID ${lo}:${hi}`;
          const chunkUids = (await client.searchUids(criteria))
            .filter((u) => u >= lo && u <= hi)
            .sort((a, b) => b - a);
          if (this.stopped) return { messages: [] };
          lowestScannedUid = lo;
          if (chunkUids.length > 0) {
            const remaining = LIST_SCAN_WINDOW_UIDS - scannedUids;
            const toFetch = chunkUids.slice(0, remaining);
            scannedUids += toFetch.length;
            const fetched = (await client.fetchHeaders(toFetch)).sort((a, b) => b.uid - a.uid);
            if (this.stopped) return { messages: [] };
            for (const hdr of fetched) {
              lowestScannedUid = hdr.uid;
              const parsed = parseEmailHeaderBlock(hdr.rawHeaders);
              if (!folderScope && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, this.getAccountEmail())) continue;
              if (needle) {
                const hay = [parsed.from.address, parsed.from.name ?? "", parsed.subject, ...parsed.to.map((p) => p.address), ...parsed.cc.map((p) => p.address)].join(" ").toLowerCase();
                if (!hay.includes(needle)) continue;
              }
              const replyRef = this.upsertReplyRef(parsed, hdr.uid, info.uidValidity, hdr.threadId, true);
              messages.push({
                mailRef: replyRef.ref,
                triggerId: this.config.triggerId,
                threadId: replyRef.threadId,
                from: parsed.from,
                to: parsed.to,
                subject: parsed.subject,
                snippet: "",
                time: parsed.dateIso,
                unread: !hdr.flags.some((f) => f.toLowerCase() === "\\seen"),
                hasAttachments: false,
              });
              if (messages.length >= limit) break;
            }
          }
          hi = lo - 1;
        }
      } finally {
        if (!this.stopped) this.store.flushReplyRefs();
      }

      return { messages, ...(lowestScannedUid > 1 ? { nextCursor: `uid:${lowestScannedUid}` } : {}) };
    });
  }

  async getMessageDetail(mailRef: string): Promise<EmailMessageDetail | null> {
    const ref = this.store.getReplyRef(mailRef);
    if (!ref || (!this.isFolderScope() && !isEmailSenderAllowed(ref.fromAddress, this.config.allowedSenders))) return null;
    return this.withImapSession(async (client, info) => {
      if (info.uidValidity !== ref.uidValidity) return null;
      const fetched = await client.fetchMessage(ref.uid);
      if (!fetched) return null;
      const parsed = parseRawEmail(fetched.raw);
      if (!this.isFolderScope() && !isAuthenticatedAllowedSender(parsed, this.config.allowedSenders, this.getAccountEmail())) return null;
      return {
        mailRef: ref.ref,
        externalRef: ref.ref,
        triggerId: this.config.triggerId,
        provider: "gmail",
        threadId: fetched.threadId ?? ref.threadId,
        ...(parsed.messageIdHeader ? { messageIdHeader: parsed.messageIdHeader } : {}),
        from: parsed.from,
        to: parsed.to,
        cc: parsed.cc,
        subject: parsed.subject,
        snippet: parsed.snippet,
        text: parsed.text,
        attachments: parsed.attachments,
        time: parsed.dateIso,
        unread: !fetched.flags.some((f) => f.toLowerCase() === "\\seen"),
        hasAttachments: parsed.attachments.length > 0,
      };
    });
  }

  resolveOutboundTarget(input: {
    replyRef?: string;
    to?: readonly string[];
    cc?: readonly string[];
    bcc?: readonly string[];
    subject?: string;
  }): { ok: true; target: ResolvedOutboundTarget } | { ok: false; status: number; code: string; error: string } {
    const normalizeRecipient = (raw: string): string => extractStrictAddrSpec(raw) ?? raw.trim().toLowerCase();
    const ref = input.replyRef ? this.store.getReplyRef(input.replyRef) : null;
    if (input.replyRef && !ref) return { ok: false, status: 404, code: "reply_ref_not_found", error: "Email reply ref not found" };
    const to = input.to ? [...input.to] : [];
    const cc = input.cc ? [...input.cc] : [];
    const bcc = input.bcc ? [...input.bcc] : [];

    if (ref) {
      if (!this.isFolderScope() && !isEmailSenderAllowed(ref.fromAddress, this.config.allowedSenders)) {
        return {
          ok: false,
          status: 403,
          code: "sender_not_allowed",
          error: "Original email sender is no longer in the allowed senders list",
        };
      }
      const normalizedFrom = normalizeRecipient(ref.fromAddress);
      const normalizedReplyTo = ref.replyToAddress ? normalizeRecipient(ref.replyToAddress) : null;
      if (normalizedReplyTo && normalizedReplyTo !== normalizedFrom) {
        const replyToAllowed = isEmailSenderAllowed(normalizedReplyTo, this.config.allowedSenders);
        const normalizedCandidates = [...to, ...cc, ...bcc].map(normalizeRecipient);
        if (!replyToAllowed && (to.length === 0 || normalizedCandidates.includes(normalizedReplyTo))) {
          return {
            ok: false,
            status: 403,
            code: "reply_to_hijack_blocked",
            error: "Blocked Reply-To redirect to an unallowlisted address",
          };
        }
      }
      if (!to.length) to.push(ref.fromAddress);
    }

    const subject = input.subject !== undefined ? input.subject : ref ? (/^re:/i.test(ref.subject) ? ref.subject : `Re: ${ref.subject}`) : "";
    const references = ref ? [...ref.references, ...(ref.messageIdHeader ? [ref.messageIdHeader] : [])] : [];
    return { ok: true, target: { to, cc, bcc, subject, ...(ref?.messageIdHeader ? { inReplyTo: ref.messageIdHeader } : {}), references, replyRef: ref } };
  }

  async createDraft(
    input: GmailOutboundBody,
    opts?: { isWriteAlive?: () => boolean },
  ): Promise<{ draftId: string; accountEmail: string }> {
    const isWriteAlive = () => this.isOutboundAlive(opts);
    if (!isWriteAlive()) throw createEmailFencedError();
    return this.withImapSession(async (client, _info, creds) => {
      if (!isWriteAlive()) throw createEmailFencedError();
      const { raw, messageId } = buildRfc5322Message({ ...input, from: creds.accountEmail, includeBccHeader: true });
      const res = await client.appendDraft(raw, GMAIL_DRAFTS_MAILBOX);
      return {
        draftId: res.draftUid ? `draft_uid_${res.draftUid}` : messageId.replace(/[<>]/g, ""),
        accountEmail: creds.accountEmail,
      };
    }, { isWriteAlive });
  }

  async sendDirect(
    input: GmailOutboundBody,
    opts?: { isWriteAlive?: () => boolean },
  ): Promise<{ messageId: string; accountEmail: string }> {
    const isWriteAlive = () => this.isOutboundAlive(opts);
    if (!isWriteAlive()) throw createEmailFencedError();
    const creds = this.store.loadCredentials();
    if (!creds) throw new Error("Gmail account is not connected");
    try {
      const res = await this.smtpClient({ isWriteAlive }).sendMessage(
        creds.accountEmail,
        creds.appPassword,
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

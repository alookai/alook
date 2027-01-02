import { lstatSync, rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  EMAIL_CONNECT_RESULT_FRAME_TYPE,
  defaultBotImAccessPolicy,
  formatPartialAttachmentErrorSummary,
  isEmailReplyRef,
  sanitizeExternalSendErrorReason,
  type EmailAccountSummary,
  type EmailApproveSendCommand,
  type EmailApproveSendResultFrame,
  type EmailConnectResultFrame,
  type EmailMessageDetail,
  type MailMessagesQuery,
  type MailMessagesResponse,
} from "@alook/shared";
import type { Logger } from "../logger.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type {
  DaemonImDeliveryReport,
  DaemonImTriggerConfig,
  ExternalSendResponse,
  ImCommand,
  ImStatusFrame,
} from "../server/contract.js";
import { GmailConnector } from "./email/gmail-connector.js";
import type { GmailTokenRefreshFn } from "./email/gmail-rest-client.js";
import type { ImapTransportOverride } from "./email/imap-client.js";
import type { SmtpTransportOverride } from "./email/smtp-client.js";
import { WeChatIlinkAdapter, type WeChatInboundEvent, type WeChatOutboundAttachment } from "./wechat-ilink-adapter.js";

const IM_TEXT_MAX_LENGTH = 4_096;
const IM_SUMMARY_MAX_LENGTH = 240;
const SAFE_BOT_STATE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

function removeContainedDir(
  rootDir: string,
  segments: readonly string[],
  logger?: Pick<Logger, "warn">,
): void {
  if (segments.length === 0) return;
  for (const seg of segments) {
    if (!SAFE_BOT_STATE_SEGMENT_RE.test(seg) || /^\.+$/.test(seg)) return;
  }
  const resolvedRoot = resolve(rootDir);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  let cur = resolvedRoot;
  for (const seg of segments) {
    cur = resolve(cur, seg);
    if (!cur.startsWith(rootPrefix)) return;
    try {
      const stat = lstatSync(cur);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    } catch {
      return;
    }
  }
  try {
    rmSync(cur, { recursive: true, force: true });
  } catch (err) {
    logger?.warn("failed to remove bot IM state directory", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type DaemonTriggerConnector = WeChatIlinkAdapter | GmailConnector;

const truncate = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, Math.max(0, max - 1))}…`);
const summarize = (v: string) => truncate(v.replace(/\s+/g, " ").trim(), IM_SUMMARY_MAX_LENGTH);

function summarizeWeChat(text: string, filenames: readonly string[]): string {
  const c = text.replace(/\s+/g, " ").trim();
  const base = c ? (filenames.length ? `${c} [${filenames.join(", ")}]` : c) : filenames.length ? `[${filenames.join(", ")}]` : "(attachment)";
  return truncate(base, IM_SUMMARY_MAX_LENGTH);
}

function buildCompactWeChatLine(event: WeChatInboundEvent): string {
  const payload: Record<string, unknown> = {
    kind: "im",
    platform: "wechat",
    trigger: event.trigger.name || "WeChat",
    ref: event.ref,
    chat: { type: "dm" },
    sender: { id: event.senderId, name: event.senderLabel },
    text: truncate(event.text, IM_TEXT_MAX_LENGTH),
    ...(event.attachments.length ? { attachments: event.attachments.map(({ path, filename, contentType, size }) => ({ path, filename, contentType, size })) } : {}),
    mentioned: true,
    time: event.timeIso,
    ...(event.trigger.instruction.trim() ? { instruction: event.trigger.instruction.trim() } : {}),
  };
  return JSON.stringify(payload);
}

export type EmailApproveSendExecutor = (command: EmailApproveSendCommand) => Promise<EmailApproveSendResultFrame>;

export interface ImConnectorManagerOpts {
  stateRootDir: string;
  onStatus: (frame: ImStatusFrame) => void;
  onEmailConnectResult?: (frame: EmailConnectResultFrame) => void;
  onEmailApproveSendResult?: (frame: EmailApproveSendResultFrame) => void;
  onDeliverImEvent: (botId: string, promptLine: string) => Promise<void>;
  canDeliverEmailInbound?: (botId: string) => boolean;
  onReportDelivery: (report: DaemonImDeliveryReport) => Promise<void>;
  fetchImpl?: typeof fetch;
  qrPollIntervalMs?: number;
  pollTimeoutMs?: number;
  inboundRetryDelayMs?: number;
  gmailImapTestTransport?: ImapTransportOverride;
  gmailSmtpTestTransport?: SmtpTransportOverride;
  refreshGmailOAuth?: GmailTokenRefreshFn;
  gmailApiBaseUrl?: string;
  disableEmailBackgroundLoop?: boolean;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
}

export class ImConnectorManager {
  private readonly connectors = new Map<string, DaemonTriggerConnector>();
  private emailApproveSendExecutor: EmailApproveSendExecutor | null = null;
  private stopped = false;

  constructor(private readonly opts: ImConnectorManagerOpts) {}

  setEmailApproveSendExecutor(executor: EmailApproveSendExecutor): void {
    this.emailApproveSendExecutor = executor;
  }

  hasTrigger(botId: string, triggerId: string): boolean {
    return this.connectors.has(this.key(botId, triggerId));
  }

  getTriggerConfig(botId: string, triggerId: string): DaemonImTriggerConfig | undefined {
    return this.connectors.get(this.key(botId, triggerId))?.triggerConfig;
  }

  listTriggerConfigs(): DaemonImTriggerConfig[] {
    return [...this.connectors.values()].map((c) => c.triggerConfig);
  }

  private key(botId: string, triggerId: string): string { return `${botId}:${triggerId}`; }

  private report(report: DaemonImDeliveryReport): void {
    void this.opts.onReportDelivery(report).catch(() => undefined);
  }

  private createConnector(config: DaemonImTriggerConfig): DaemonTriggerConnector | null {
    if (config.provider === "wechat") {
      return new WeChatIlinkAdapter(this.opts.stateRootDir, config, {
        onStatus: (frame) => this.opts.onStatus(frame),
        onInboundMessage: async (ev) => {
          await this.opts.onDeliverImEvent(ev.trigger.botId, buildCompactWeChatLine(ev));
          this.report({
            triggerId: ev.trigger.triggerId, botId: ev.trigger.botId, direction: "inbound", status: "dispatched",
            eventType: "im.message", summary: summarizeWeChat(ev.text, ev.attachments.map((a) => a.filename)),
            senderId: ev.senderId, senderLabel: ev.senderLabel, chatLabel: "DM",
            externalDeliveryId: ev.externalDeliveryId, occurredAtMs: Date.now(), recordAuditWake: true,
          });
        },
        onBlockedMessage: async (ev) => {
          this.report({
            triggerId: ev.trigger.triggerId, botId: ev.trigger.botId, direction: "inbound", status: "blocked",
            eventType: "im.message", summary: summarize(ev.text), senderId: ev.senderId, senderLabel: ev.senderLabel,
            chatLabel: "DM", externalDeliveryId: ev.externalDeliveryId, lastError: "sender_not_allowed",
            occurredAtMs: Date.now(), recordAuditWake: false,
          });
        },
        fetchImpl: this.opts.fetchImpl,
        pollIntervalMs: this.opts.qrPollIntervalMs,
        pollTimeoutMs: this.opts.pollTimeoutMs,
        inboundRetryDelayMs: this.opts.inboundRetryDelayMs,
        onOpTelemetry: this.opts.onOpTelemetry,
        logger: this.opts.logger,
      });
    }
    if (config.provider === "gmail") {
      return new GmailConnector(this.opts.stateRootDir, config, {
        onInboundEmail: async (ev) => {
          await this.opts.onDeliverImEvent(ev.trigger.botId, ev.wakeupLine);
          this.report({
            triggerId: ev.trigger.triggerId, botId: ev.trigger.botId, direction: "inbound", status: "dispatched",
            eventType: "email.message", summary: summarize(`${ev.payload.subject || "(no subject)"} — ${ev.payload.snippet}`),
            senderId: ev.payload.from.address, senderLabel: ev.payload.from.name || ev.payload.from.address,
            chatLabel: ev.trigger.folderOrLabel ?? "INBOX", externalDeliveryId: ev.externalDeliveryId,
            occurredAtMs: Date.now(), recordAuditWake: false,
          });
        },
        onBlockedEmail: async (ev) => {
          this.report({
            triggerId: ev.trigger.triggerId, botId: ev.trigger.botId, direction: "inbound", status: "blocked",
            eventType: "email.message", summary: summarize(ev.subject || "(no subject)"),
            senderId: ev.senderAddress, senderLabel: ev.senderLabel, chatLabel: ev.trigger.folderOrLabel ?? "INBOX",
            externalDeliveryId: ev.externalDeliveryId, lastError: "sender_not_allowed",
            occurredAtMs: Date.now(), recordAuditWake: false,
          });
        },
        onStatus: (frame) => this.opts.onStatus(frame),
        ...(this.opts.canDeliverEmailInbound
          ? { canDeliverInbound: () => this.opts.canDeliverEmailInbound!(config.botId) }
          : {}),
        refreshGmailOAuth: this.opts.refreshGmailOAuth,
        gmailApiBaseUrl: this.opts.gmailApiBaseUrl,
        imapTestTransport: this.opts.gmailImapTestTransport,
        smtpTestTransport: this.opts.gmailSmtpTestTransport,
        disableBackgroundLoop: this.opts.disableEmailBackgroundLoop,
        onOpTelemetry: this.opts.onOpTelemetry,
        logger: this.opts.logger,
      });
    }
    return null;
  }

  private upsertConnector(config: DaemonImTriggerConfig): DaemonTriggerConnector | null {
    const k = this.key(config.botId, config.triggerId);
    const existing = this.connectors.get(k);
    if (existing && existing.triggerConfig.provider === config.provider) {
      existing.updateConfig(config);
      return existing;
    }
    if (existing) {
      existing.stop(true);
      this.connectors.delete(k);
    }
    const created = this.createConnector(config);
    if (!created) return null;
    this.connectors.set(k, created);
    created.start();
    return created;
  }

  private gmails(botId?: string): GmailConnector[] {
    return [...this.connectors.values()].filter((c): c is GmailConnector => c instanceof GmailConnector && (!botId || c.triggerConfig.botId === botId));
  }

  private wechats(botId?: string): WeChatIlinkAdapter[] {
    return [...this.connectors.values()].filter((c): c is WeChatIlinkAdapter => c instanceof WeChatIlinkAdapter && (!botId || c.triggerConfig.botId === botId));
  }

  syncTriggers(triggers: readonly DaemonImTriggerConfig[]): void {
    if (this.stopped) return;
    const seen = new Set<string>();
    for (const cfg of triggers) {
      if (this.upsertConnector(cfg)) seen.add(this.key(cfg.botId, cfg.triggerId));
    }
    for (const [k, c] of this.connectors.entries()) {
      if (!seen.has(k)) {
        c.stop(true);
        this.connectors.delete(k);
      }
    }
  }

  async handleCommand(command: ImCommand): Promise<void> {
    if (this.stopped) return;
    if (command.type === "im:config_sync") {
      const k = this.key(command.botId, command.triggerId);
      if (command.action === "delete") {
        this.connectors.get(k)?.stop(true);
        this.connectors.delete(k);
        return;
      }
      const prev = this.connectors.get(k)?.triggerConfig;
      this.upsertConnector({
        triggerId: command.triggerId,
        botId: command.botId,
        provider: command.provider,
        name: command.name ?? prev?.name ?? (command.provider === "gmail" ? "Gmail" : "WeChat"),
        enabled: command.enabled ?? prev?.enabled ?? true,
        accessPolicy: command.accessPolicy ?? prev?.accessPolicy ?? defaultBotImAccessPolicy(command.provider),
        allowedSenders: command.allowedSenders ?? prev?.allowedSenders ?? [],
        instruction: command.instruction ?? prev?.instruction ?? "",
        ...(command.accountEmail !== undefined ? { accountEmail: command.accountEmail } : prev?.accountEmail !== undefined ? { accountEmail: prev.accountEmail } : {}),
        ...(command.folderOrLabel !== undefined ? { folderOrLabel: command.folderOrLabel } : prev?.folderOrLabel !== undefined ? { folderOrLabel: prev.folderOrLabel } : {}),
        ...(command.outboundPolicy !== undefined ? { outboundPolicy: command.outboundPolicy } : prev?.outboundPolicy !== undefined ? { outboundPolicy: prev.outboundPolicy } : {}),
        ...(command.replyMode !== undefined
          ? { replyMode: command.replyMode }
          : command.action !== "upsert" && prev?.replyMode !== undefined
            ? { replyMode: prev.replyMode }
            : {}),
        ...(command.readScope !== undefined ? { readScope: command.readScope } : prev?.readScope !== undefined ? { readScope: prev.readScope } : {}),
      });
      return;
    }

    if (command.type === "im:qr_start") {
      const k = this.key(command.botId, command.triggerId);
      let adapter = this.connectors.get(k);
      if (!(adapter instanceof WeChatIlinkAdapter)) {
        adapter?.stop(true);
        // Fail closed until authoritative syncTriggers / im:config_sync delivers real policy.
        adapter = this.createConnector({
          triggerId: command.triggerId,
          botId: command.botId,
          provider: command.provider,
          name: "WeChat",
          enabled: false,
          accessPolicy: "allowlist",
          allowedSenders: [],
          instruction: "",
        })!;
        this.connectors.set(k, adapter);
      }
      await (adapter as WeChatIlinkAdapter).startQrLogin(command.requestId);
      return;
    }

    if (command.type === "email:connect") {
      const base = {
        type: EMAIL_CONNECT_RESULT_FRAME_TYPE,
        requestId: command.requestId,
        botId: command.botId,
        triggerId: command.triggerId,
        provider: command.provider,
      };
      if (command.provider !== "gmail") {
        this.opts.onEmailConnectResult?.({
          ...base,
          ok: false,
          code: "unsupported",
          error: "Only Gmail App Password connect is supported.",
        });
        return;
      }
      const k = this.key(command.botId, command.triggerId);
      let connector = this.connectors.get(k);
      if (!(connector instanceof GmailConnector)) {
        connector?.stop(true);
        // Fail closed until authoritative syncTriggers / im:config_sync delivers real policy.
        connector = this.createConnector({
          triggerId: command.triggerId,
          botId: command.botId,
          provider: "gmail",
          name: "Gmail",
          enabled: false,
          accessPolicy: "allowlist",
          allowedSenders: [],
          instruction: "",
          accountEmail: command.accountEmail,
        })!;
        this.connectors.set(k, connector);
      }
      const authType = command.authType ?? "app_password";
      const gmail = connector as GmailConnector;
      const res = authType === "oauth" && command.oauth
        ? await gmail.connectWithOAuth(command.accountEmail, command.oauth)
        : await gmail.connectWithAppPassword(command.accountEmail, command.appPassword ?? "");
      const oauthMeta = authType === "oauth" ? { authType } : {};
      this.opts.onEmailConnectResult?.(
        res.ok
          ? { ...base, provider: "gmail", ok: true, accountEmail: res.accountEmail, status: "connected", ...oauthMeta }
          : { ...base, provider: "gmail", ok: false, code: res.code, error: res.error, ...oauthMeta },
      );
      return;
    }

    if (command.type === "email:approve_send") {
      const frame: EmailApproveSendResultFrame = this.emailApproveSendExecutor
        ? await this.emailApproveSendExecutor(command)
        : {
            type: EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE, requestId: command.requestId, botId: command.botId,
            approvalId: command.approvalId, ok: false, code: "unsupported", error: "Email approval execution is not configured on this computer.",
          };
      this.opts.onEmailApproveSendResult?.(frame);
    }
  }

  listEmailAccounts(botId: string): EmailAccountSummary[] {
    return this.gmails(botId).map((c) => c.getAccountSummary());
  }

  resolveGmailConnector(botId: string, selector?: { account?: string; mailRef?: string }): GmailConnector | null {
    const candidates = this.gmails(botId);
    if (!candidates.length) return null;
    if (selector?.mailRef) return candidates.find((c) => c.hasReplyRef(selector.mailRef!)) ?? null;
    if (selector?.account) {
      const n = selector.account.trim().toLowerCase();
      return candidates.find((c) => c.triggerConfig.triggerId.toLowerCase() === n || (c.getAccountEmail()?.toLowerCase() ?? "") === n || c.triggerConfig.name.toLowerCase() === n) ?? null;
    }
    return candidates[0] ?? null;
  }

  findGmailConnectorByApproval(botId: string, approvalId: string): GmailConnector | null {
    return this.gmails(botId).find((c) => c.store.getApproval(approvalId) !== null) ?? null;
  }

  async listEmailMessages(botId: string, query: MailMessagesQuery): Promise<MailMessagesResponse> {
    const c = this.resolveGmailConnector(botId, { account: query.account });
    if (!c) throw new Error("No connected Gmail trigger found for this bot");
    if (!c.triggerConfig.enabled) throw Object.assign(new Error("This email trigger is paused."), { code: "trigger_paused" });
    return c.listMessages(query);
  }

  async getEmailMessageDetail(botId: string, mailRef: string): Promise<EmailMessageDetail | null> {
    const c = this.resolveGmailConnector(botId, { mailRef });
    if (!c) return null;
    if (!c.triggerConfig.enabled) throw Object.assign(new Error("This email trigger is paused."), { code: "trigger_paused" });
    return c.getMessageDetail(mailRef);
  }

  reportEmailOutboundDelivery(input: { botId: string; triggerId: string; ok: boolean; summary: string; lastError?: string | null }): void {
    if (this.stopped) return;
    this.report({
      triggerId: input.triggerId, botId: input.botId, direction: "outbound", status: input.ok ? "dispatched" : "failed",
      eventType: "email.reply", summary: summarize(input.summary), lastError: input.lastError ? truncate(input.lastError, 240) : null,
      occurredAtMs: Date.now(), recordAuditWake: false,
    });
  }

  hasEmailReplyRef(botId: string, externalRef: string): boolean {
    return isEmailReplyRef(externalRef) && this.resolveGmailConnector(botId, { mailRef: externalRef }) !== null;
  }

  async sendExternalReply(
    botId: string,
    externalRef: string,
    text: string,
    attachments: readonly WeChatOutboundAttachment[] = [],
    opts?: { isWriteAlive?: () => boolean },
  ): Promise<{ ok: true; response: ExternalSendResponse } | { ok: false; status: number; error: string }> {
    const adapter = this.wechats(botId).find((a) => a.hasReplyRef(externalRef));
    if (!adapter) return { ok: false, status: 404, error: "WeChat reply ref not found for this bot" };
    const isAlive = (): boolean =>
      !this.stopped
      && !adapter.isStopped
      && this.connectors.get(this.key(botId, adapter.triggerConfig.triggerId)) === adapter
      && (opts?.isWriteAlive ? opts.isWriteAlive() : true);
    if (!isAlive()) {
      return { ok: false, status: 403, error: "Bot or WeChat connector is no longer active" };
    }
    const result = await adapter.sendMessage(externalRef, text, attachments, opts);
    if (!isAlive()) {
      return result.ok
        ? { ok: false, status: 403, error: "Bot or WeChat connector is no longer active" }
        : result;
    }
    const failedAttachments = result.ok ? (result.failedAttachments ?? []) : [];
    const deliveredAttachmentCount = result.ok
      ? (result.attachmentCount ?? attachments.length)
      : 0;
    const reportLastError = result.ok
      ? (failedAttachments.length > 0
        ? formatPartialAttachmentErrorSummary(failedAttachments.length, attachments.length)
        : null)
      : truncate(sanitizeExternalSendErrorReason(result.error, "WeChat send failed"), 240);
    this.report({
      triggerId: adapter.triggerConfig.triggerId, botId, direction: "outbound", status: result.ok ? "dispatched" : "failed",
      eventType: "im.reply", summary: summarizeWeChat(text, attachments.map((a) => a.filename)),
      lastError: reportLastError, occurredAtMs: Date.now(), recordAuditWake: false,
    });
    if (!result.ok) return result;
    return {
      ok: true,
      response: {
        state: "sent", externalRef, platform: "wechat", messageId: result.messageId,
        ...(attachments.length ? { attachmentCount: deliveredAttachmentCount } : {}),
        ...(failedAttachments.length ? { failedAttachments } : {}),
      },
    };
  }

  stopAndPurgeBot(botId: string, deleteState: boolean): void {
    for (const [k, c] of [...this.connectors.entries()]) {
      if (c.triggerConfig.botId !== botId) continue;
      c.stop(deleteState);
      this.connectors.delete(k);
    }
    if (deleteState) {
      removeContainedDir(this.opts.stateRootDir, ["email", botId], this.opts.logger);
      removeContainedDir(this.opts.stateRootDir, [botId, "im"], this.opts.logger);
    }
  }

  stopAll(): void {
    this.stopped = true;
    for (const c of this.connectors.values()) c.stop(false);
    this.connectors.clear();
  }
}

import type { DaemonImTriggerConfig } from "../server/contract.js";
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  DEFAULT_ILINK_POLL_TIMEOUT_MS,
  DEFAULT_INBOUND_RETRY_DELAY_MS,
  ILINK_QR_POLL_INTERVAL_MS,
  type WeChatAdapterCallbacks,
  type WeChatInboundEvent,
  type WeChatLogger,
  type WeChatOutboundAttachment,
  type WeChatSendResult,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import {
  WeChatMessageDedup,
  deleteWeChatLocalState,
  loadWeChatState,
  saveWeChatState,
  wechatMediaDirPath,
  wechatStateDirPath,
  wechatStateFilePath,
} from "./wechat-ilink-state.js";
import { runWeChatQrLogin } from "./wechat-ilink-auth.js";
import { runWeChatPollLoop } from "./wechat-ilink-polling.js";
import { sendWeChatMessage } from "./wechat-ilink-outbound.js";
import { isAllowedSender } from "./wechat-ilink-protocol.js";

export type {
  WeChatAdapterCallbacks,
  WeChatInboundEvent,
  WeChatOutboundAttachment,
  WeChatStoredState,
};
export { decryptIlinkMedia, encryptIlinkMedia, parseIlinkAesKey } from "./wechat-ilink-media.js";

export class WeChatIlinkAdapter {
  private config: DaemonImTriggerConfig;
  private state: WeChatStoredState;
  private pollAbort: AbortController | null = null;
  private qrAbort: AbortController | null = null;
  private stopAbort = new AbortController();
  private stopped = false;
  private sessionExpired = false;
  private pollCircuitOpen = false;
  private pollCircuitAuthScoped = false;
  private degradedStatusReported = false;
  private readonly fetchImpl: typeof fetch;
  private readonly qrPollIntervalMs: number;
  private readonly defaultPollTimeoutMs: number;
  private readonly inboundRetryDelayMs: number;
  private readonly cdnBaseUrl: string;
  private readonly logger: WeChatLogger | null;
  private readonly dedup = new WeChatMessageDedup();

  constructor(
    private readonly stateRootDir: string,
    config: DaemonImTriggerConfig,
    private readonly callbacks: WeChatAdapterCallbacks,
  ) {
    this.config = config;
    this.fetchImpl = callbacks.fetchImpl ?? fetch;
    this.qrPollIntervalMs = callbacks.pollIntervalMs ?? ILINK_QR_POLL_INTERVAL_MS;
    this.defaultPollTimeoutMs = callbacks.pollTimeoutMs ?? DEFAULT_ILINK_POLL_TIMEOUT_MS;
    this.inboundRetryDelayMs = callbacks.inboundRetryDelayMs ?? DEFAULT_INBOUND_RETRY_DELAY_MS;
    this.cdnBaseUrl = (callbacks.cdnBaseUrl ?? DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, "");
    this.logger = callbacks.logger ?? null;
    this.state = loadWeChatState(this.stateFilePath());
  }

  get key(): string {
    return `${this.config.botId}:${this.config.triggerId}`;
  }

  get triggerConfig(): DaemonImTriggerConfig {
    return this.config;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  hasReplyRef(ref: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.state.replyRefs, ref);
  }

  private stateFilePath(): string {
    return wechatStateFilePath(this.stateRootDir, this.config.botId, this.config.triggerId);
  }

  private stateDirPath(): string {
    return wechatStateDirPath(this.stateRootDir, this.config.botId);
  }

  private mediaDirPath(): string {
    return wechatMediaDirPath(this.stateRootDir, this.config.botId, this.config.triggerId);
  }

  private saveState(): void {
    saveWeChatState(this.stateFilePath(), this.stateDirPath(), this.state);
  }

  private handleSessionExpired(): void {
    if (this.stopped) return;
    this.sessionExpired = true;
    this.pollCircuitOpen = false;
    this.pollCircuitAuthScoped = false;
    this.degradedStatusReported = true;
    this.stopPollLoop();
    this.callbacks.onStatus({
      type: "im_status",
      botId: this.config.botId,
      triggerId: this.config.triggerId,
      provider: "wechat",
      status: "session_expired",
      botAccountLabel: this.state.accountId,
      error: "WeChat session expired — scan QR code to reconnect",
    });
  }

  private handlePollCircuitOpen(errorMessage: string, authScoped: boolean): void {
    if (this.stopped) return;
    this.pollCircuitOpen = true;
    this.pollCircuitAuthScoped = authScoped;
    this.degradedStatusReported = true;
    this.stopPollLoop();
    this.callbacks.onStatus({
      type: "im_status",
      botId: this.config.botId,
      triggerId: this.config.triggerId,
      provider: "wechat",
      status: "error",
      botAccountLabel: this.state.accountId,
      error: errorMessage,
    });
  }

  private handlePollRecovered(): void {
    if (this.stopped || !this.degradedStatusReported) return;
    this.degradedStatusReported = false;
    this.callbacks.onStatus({
      type: "im_status",
      botId: this.config.botId,
      triggerId: this.config.triggerId,
      provider: "wechat",
      status: "connected",
      botAccountLabel: this.state.accountId,
      error: null,
    });
  }

  start(): void {
    this.stopped = false;
    if (this.stopAbort.signal.aborted) {
      this.stopAbort = new AbortController();
    }
    if (this.config.enabled && this.state.token && !this.sessionExpired && !this.pollCircuitOpen) {
      this.callbacks.onStatus({
        type: "im_status",
        botId: this.config.botId,
        triggerId: this.config.triggerId,
        provider: "wechat",
        status: "connected",
        botAccountLabel: this.state.accountId,
        error: null,
      });
      this.ensurePollLoop();
    }
  }

  updateConfig(next: DaemonImTriggerConfig): void {
    const wasEnabled = this.config.enabled;
    this.config = next;
    let pruned = false;
    for (const [ref, entry] of Object.entries(this.state.replyRefs)) {
      if (!isAllowedSender(next, entry.peerUserId, this.state.ownerUserId)) {
        delete this.state.replyRefs[ref];
        pruned = true;
      }
    }
    if (pruned) this.saveState();
    if (!next.enabled) {
      this.stopPollLoop();
      return;
    }
    if (!wasEnabled && !this.sessionExpired && !(this.pollCircuitOpen && this.pollCircuitAuthScoped)) {
      this.pollCircuitOpen = false;
      this.pollCircuitAuthScoped = false;
    }
    if (this.state.token && !this.stopped) {
      this.ensurePollLoop();
    }
  }

  stop(deleteLocalState = false): void {
    this.stopped = true;
    this.pollCircuitOpen = false;
    this.pollCircuitAuthScoped = false;
    this.degradedStatusReported = false;
    if (deleteLocalState) this.sessionExpired = false;
    this.stopAbort.abort();
    this.stopPollLoop();
    this.stopQrLoop();
    if (deleteLocalState) {
      deleteWeChatLocalState(this.stateFilePath(), this.mediaDirPath());
    }
  }

  private stopPollLoop(): void {
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
  }

  private stopQrLoop(): void {
    if (this.qrAbort) {
      this.qrAbort.abort();
      this.qrAbort = null;
    }
  }

  async startQrLogin(requestId: string): Promise<void> {
    this.stopQrLoop();
    const abort = new AbortController();
    this.qrAbort = abort;

    await runWeChatQrLogin(
      {
        getConfig: () => this.config,
        state: this.state,
        isStopped: () => this.stopped,
        fetchImpl: this.fetchImpl,
        qrPollIntervalMs: this.qrPollIntervalMs,
        logger: this.logger,
        onStatus: (frame) => this.callbacks.onStatus(frame),
        saveState: () => this.saveState(),
        onConfirmed: () => {
          // Restart the poll loop immediately so a re-scan never remains stuck
          // on an older token/baseUrl/backoff loop.
          this.sessionExpired = false;
          this.pollCircuitOpen = false;
          this.pollCircuitAuthScoped = false;
          this.degradedStatusReported = false;
          this.stopPollLoop();
          if (this.config.enabled) {
            this.ensurePollLoop();
          }
        },
        onFinished: () => {
          if (this.qrAbort === abort) {
            this.qrAbort = null;
          }
        },
        onOpTelemetry: this.callbacks.onOpTelemetry,
      },
      requestId,
      abort.signal,
    );
  }

  private ensurePollLoop(): void {
    if (
      this.pollAbort
      || this.stopped
      || this.sessionExpired
      || this.pollCircuitOpen
      || !this.config.enabled
      || !this.state.token
    ) {
      return;
    }
    const abort = new AbortController();
    this.pollAbort = abort;
    void Promise.resolve()
      .then(() =>
        runWeChatPollLoop(
          {
            getConfig: () => this.config,
            state: this.state,
            isStopped: () => this.stopped,
            fetchImpl: this.fetchImpl,
            defaultPollTimeoutMs: this.defaultPollTimeoutMs,
            inboundRetryDelayMs: this.inboundRetryDelayMs,
            ...(this.callbacks.pollCircuitBreakerThreshold !== undefined
              ? { pollCircuitBreakerThreshold: this.callbacks.pollCircuitBreakerThreshold }
              : {}),
            ...(this.callbacks.maxPollBackoffMs !== undefined
              ? { maxPollBackoffMs: this.callbacks.maxPollBackoffMs }
              : {}),
            ...(this.callbacks.backoffBaseMs !== undefined
              ? { backoffBaseMs: this.callbacks.backoffBaseMs }
              : {}),
            ...(this.callbacks.random ? { random: this.callbacks.random } : {}),
            cdnBaseUrl: this.cdnBaseUrl,
            getMediaDir: () => this.mediaDirPath(),
            dedup: this.dedup,
            logger: this.logger,
            callbacks: {
              onInboundMessage: (event) => this.callbacks.onInboundMessage(event),
              onBlockedMessage: (event) => this.callbacks.onBlockedMessage(event),
            },
            saveState: () => this.saveState(),
            onSessionExpired: () => this.handleSessionExpired(),
            onPollCircuitOpen: (msg, authScoped) => this.handlePollCircuitOpen(msg, authScoped),
            onPollRecovered: () => this.handlePollRecovered(),
            onOpTelemetry: this.callbacks.onOpTelemetry,
          },
          abort.signal,
        ),
      )
      .catch((err) => {
        if (!abort.signal.aborted && !this.stopped) {
          this.logger?.warn("wechat getupdates loop terminated unexpectedly", {
            triggerId: this.config.triggerId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        if (this.pollAbort === abort) {
          this.pollAbort = null;
        }
      });
  }

  async sendMessage(
    ref: string,
    text: string,
    attachments: readonly WeChatOutboundAttachment[] = [],
    opts?: { isWriteAlive?: () => boolean },
  ): Promise<WeChatSendResult> {
    return sendWeChatMessage(
      {
        getConfig: () => this.config,
        state: this.state,
        fetchImpl: this.fetchImpl,
        cdnBaseUrl: this.cdnBaseUrl,
        logger: this.logger,
        onSessionExpired: () => this.handleSessionExpired(),
        ...(this.callbacks.onOpTelemetry ? { onOpTelemetry: this.callbacks.onOpTelemetry } : {}),
        isStopped: () => this.stopped,
        signal: this.stopAbort.signal,
        ...(opts?.isWriteAlive ? { isWriteAlive: opts.isWriteAlive } : {}),
      },
      ref,
      text,
      attachments,
    );
  }
}

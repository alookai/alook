import type { DaemonImTriggerConfig } from "../server/contract.js";
import { classifyImError } from "../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  ILINK_CHANNEL_VERSION,
  MAX_ILINK_POLL_TIMEOUT_MS,
  MAX_INBOUND_DELIVERY_ATTEMPTS,
  MIN_ILINK_POLL_TIMEOUT_MS,
  RATE_LIMIT_ERRCODE,
  type IlinkGetUpdatesResponse,
  type WeChatAdapterCallbacks,
  type WeChatInboundEvent,
  type WeChatLogger,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import {
  extractTextFromItems,
  hasIlinkApiError,
  ilinkPostHeaders,
  isAllowedSender,
  isSessionExpiredResponse,
  itemHasDownloadableMedia,
  md5Hex,
  newWeChatReplyRef,
  sleepWithSignal,
} from "./wechat-ilink-protocol.js";
import { downloadInboundMediaItems } from "./wechat-ilink-media.js";
import type { WeChatMessageDedup } from "./wechat-ilink-state.js";
import {
  DEFAULT_MAX_POLL_BACKOFF_MS,
  DEFAULT_POLL_CIRCUIT_THRESHOLD,
  computePollBackoffMs,
} from "./email/gmail-poll-policy.js";

const DEFAULT_WECHAT_BACKOFF_BASE_MS = 2_000;
const WECHAT_FORBIDDEN_ERROR = "WeChat access denied — scan QR code to reconnect";
const WECHAT_CIRCUIT_OPEN_ERROR =
  "WeChat polling paused after repeated errors. Reconnect or re-enable to retry.";

export interface WeChatPollContext {
  getConfig: () => DaemonImTriggerConfig;
  state: WeChatStoredState;
  isStopped: () => boolean;
  fetchImpl: typeof fetch;
  defaultPollTimeoutMs: number;
  inboundRetryDelayMs: number;
  pollCircuitBreakerThreshold?: number;
  maxPollBackoffMs?: number;
  backoffBaseMs?: number;
  random?: () => number;
  cdnBaseUrl: string;
  getMediaDir: () => string;
  dedup: WeChatMessageDedup;
  logger: WeChatLogger | null;
  callbacks: Pick<WeChatAdapterCallbacks, "onInboundMessage" | "onBlockedMessage">;
  saveState: () => void;
  onSessionExpired: () => void;
  onPollCircuitOpen?: (errorMessage: string, authScoped: boolean) => void;
  onPollRecovered?: () => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
}

function recordWeChatPollError(
  ctx: WeChatPollContext,
  err: unknown,
  opts?: { httpStatus?: number; rateLimited?: boolean; authFailed?: boolean; apiError?: boolean },
): void {
  const classified = opts?.authFailed
    ? { outcome: "error" as const, errorCode: "auth_failed" as const }
    : opts?.rateLimited
      ? { outcome: "error" as const, errorCode: "rate_limited" as const }
      : opts?.apiError
        ? { outcome: "error" as const, errorCode: "api_error" as const }
        : classifyImError(err, { httpStatus: opts?.httpStatus, protocol: "http" });
  emitOpError(ctx.onOpTelemetry, "daemon.im", "wechat", "poll", classified.errorCode, classified.outcome);
}

async function deliverInboundWithRetry(
  ctx: WeChatPollContext,
  event: WeChatInboundEvent,
  signal: AbortSignal,
): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_INBOUND_DELIVERY_ATTEMPTS; attempt += 1) {
    if (signal.aborted || ctx.isStopped()) {
      throw new Error("WeChat adapter stopped during inbound delivery");
    }
    try {
      await ctx.callbacks.onInboundMessage(event);
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= MAX_INBOUND_DELIVERY_ATTEMPTS) break;
      const delayMs = ctx.inboundRetryDelayMs * attempt;
      const config = ctx.getConfig();
      ctx.logger?.warn("wechat inbound delivery failed; retrying in memory", {
        triggerId: config.triggerId,
        botId: config.botId,
        externalDeliveryId: event.externalDeliveryId,
        attempt,
        maxAttempts: MAX_INBOUND_DELIVERY_ATTEMPTS,
        delayMs,
        err: err instanceof Error ? err.message : String(err),
      });
      await sleepWithSignal(delayMs, signal);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function runWeChatPollLoop(
  ctx: WeChatPollContext,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || ctx.isStopped()) return;
  const backoffBaseMs = ctx.backoffBaseMs ?? DEFAULT_WECHAT_BACKOFF_BASE_MS;
  const maxBackoffMs = ctx.maxPollBackoffMs ?? DEFAULT_MAX_POLL_BACKOFF_MS;
  const circuitThreshold = Math.max(
    1,
    ctx.pollCircuitBreakerThreshold ?? DEFAULT_POLL_CIRCUIT_THRESHOLD,
  );
  let consecutiveFailures = 0;
  let pollTimeoutMs = ctx.defaultPollTimeoutMs;
  const nextFailureDelayMs = () => computePollBackoffMs({
    consecutiveFailures,
    baseIntervalMs: backoffBaseMs,
    maxBackoffMs,
    ...(ctx.random ? { random: ctx.random } : {}),
  });
  const initialConfig = ctx.getConfig();
  ctx.logger?.info("wechat getupdates loop started", {
    triggerId: initialConfig.triggerId,
    botId: initialConfig.botId,
    baseUrl: ctx.state.baseUrl,
  });
  while (!signal.aborted && !ctx.isStopped() && ctx.getConfig().enabled && ctx.state.token) {
    const config = ctx.getConfig();
    const reqAbort = new AbortController();
    let timedOut = false;
    const onParentAbort = () => reqAbort.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      reqAbort.abort();
    }, pollTimeoutMs);
    timeout.unref?.();

    try {
      const body = JSON.stringify({
        get_updates_buf: ctx.state.cursor,
        base_info: { channel_version: ILINK_CHANNEL_VERSION },
      });
      let res: Response;
      let data: IlinkGetUpdatesResponse | null;
      try {
        res = await ctx.fetchImpl(`${ctx.state.baseUrl}/ilink/bot/getupdates`, {
          method: "POST",
          headers: ilinkPostHeaders(ctx.state.token, body),
          body,
          signal: reqAbort.signal,
          redirect: "manual",
        });
        data = (await res.json().catch(() => null)) as IlinkGetUpdatesResponse | null;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);
      }
      if (signal.aborted || ctx.isStopped()) return;
      if (timedOut) {
        consecutiveFailures = 0;
        continue;
      }

      if (
        typeof data?.longpolling_timeout_ms === "number" &&
        Number.isFinite(data.longpolling_timeout_ms) &&
        data.longpolling_timeout_ms > 0
      ) {
        pollTimeoutMs = Math.min(
          MAX_ILINK_POLL_TIMEOUT_MS,
          Math.max(MIN_ILINK_POLL_TIMEOUT_MS, data.longpolling_timeout_ms),
        );
      }

      if (res.status === 401 || isSessionExpiredResponse(data)) {
        ctx.logger?.warn("wechat session expired in getupdates", {
          triggerId: config.triggerId,
          status: res.status,
          ret: data?.ret ?? null,
          errcode: data?.errcode ?? null,
          errmsg: data?.errmsg ?? data?.msg ?? null,
        });
        recordWeChatPollError(ctx, null, { authFailed: true });
        ctx.onSessionExpired();
        return;
      }

      if (res.status === 403) {
        ctx.logger?.warn("wechat getupdates forbidden", {
          triggerId: config.triggerId,
          status: res.status,
        });
        recordWeChatPollError(ctx, null, { httpStatus: 403 });
        ctx.onPollCircuitOpen?.(WECHAT_FORBIDDEN_ERROR, true);
        return;
      }

      if (!res.ok || hasIlinkApiError(data)) {
        const rateLimited = data?.errcode === RATE_LIMIT_ERRCODE || data?.ret === RATE_LIMIT_ERRCODE;
        recordWeChatPollError(ctx, null, {
          httpStatus: !res.ok ? res.status : undefined,
          rateLimited,
          apiError: res.ok && !rateLimited && hasIlinkApiError(data),
        });
        consecutiveFailures += 1;
        if (consecutiveFailures >= circuitThreshold) {
          ctx.onPollCircuitOpen?.(WECHAT_CIRCUIT_OPEN_ERROR, false);
          return;
        }
        const delayMs = nextFailureDelayMs();
        ctx.logger?.warn("wechat getupdates error response", {
          triggerId: config.triggerId,
          status: res.status,
          ret: data?.ret ?? null,
          errcode: data?.errcode ?? null,
          errmsg: data?.errmsg ?? data?.msg ?? null,
          backoffMs: delayMs,
        });
        await sleepWithSignal(delayMs, signal);
        continue;
      }

      const msgs = Array.isArray(data?.msgs) ? data.msgs : [];
      let batchDelivered = true;

      for (const msg of msgs) {
        if (signal.aborted || ctx.isStopped()) return;
        const currentConfig = ctx.getConfig();
        // Skip explicit bot-echo frames (message_type === 2) and self-authored messages.
        // Do not drop messages when message_type is omitted by upstream.
        if (msg.message_type !== undefined && msg.message_type !== 1) continue;
        const senderId = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
        if (!senderId || (ctx.state.accountId && senderId === ctx.state.accountId)) continue;

        const itemList = Array.isArray(msg.item_list) ? msg.item_list : [];
        const text = extractTextFromItems(itemList);
        const hasMedia = itemList.some(
          (item) =>
            itemHasDownloadableMedia(item) ||
            Boolean(item.ref_msg?.message_item && itemHasDownloadableMedia(item.ref_msg.message_item)),
        );
        if (!text && !hasMedia) continue;

        const externalDeliveryId = msg.message_id !== undefined ? `wx_${String(msg.message_id)}` : null;
        const idDedupKey = externalDeliveryId ? `id:${externalDeliveryId}` : "";
        const contentDedupKey = text
          ? `content:${senderId}:${md5Hex(Buffer.from(text, "utf8"))}`
          : "";
        if (
          (idDedupKey && ctx.dedup.isDuplicate(idDedupKey)) ||
          (contentDedupKey && ctx.dedup.isDuplicate(contentDedupKey))
        ) {
          continue;
        }

        if (!isAllowedSender(currentConfig, senderId, ctx.state.ownerUserId)) {
          await ctx.callbacks.onBlockedMessage({
            trigger: currentConfig,
            senderId,
            senderLabel: senderId,
            text: text || "(attachment)",
            externalDeliveryId,
          });
          if (signal.aborted || ctx.isStopped()) return;
          ctx.dedup.markSeen([idDedupKey, contentDedupKey]);
          continue;
        }

        const attachments = hasMedia
          ? await downloadInboundMediaItems(
              {
                triggerId: currentConfig.triggerId,
                cdnBaseUrl: ctx.cdnBaseUrl,
                mediaDir: ctx.getMediaDir(),
                fetchImpl: ctx.fetchImpl,
                logger: ctx.logger,
                signal,
              },
              itemList,
            )
          : [];
        if (signal.aborted || ctx.isStopped()) return;
        if (!text && attachments.length === 0) continue;
        // Re-check policy after async media downloads so a concurrent lockdown never persists a revoked replyRef.
        if (!isAllowedSender(ctx.getConfig(), senderId, ctx.state.ownerUserId)) {
          ctx.dedup.markSeen([idDedupKey, contentDedupKey]);
          continue;
        }

        const ref = newWeChatReplyRef();
        const contextToken = typeof msg.context_token === "string" ? msg.context_token : "";
        ctx.state.replyRefs[ref] = {
          peerUserId: senderId,
          contextToken,
          updatedAtMs: Date.now(),
        };
        ctx.saveState();

        const timeIso = typeof msg.create_time_ms === "number" && msg.create_time_ms > 0
          ? new Date(msg.create_time_ms).toISOString()
          : new Date().toISOString();

        try {
          await deliverInboundWithRetry(
            ctx,
            {
              trigger: ctx.getConfig(),
              ref,
              senderId,
              senderLabel: senderId,
              text,
              attachments,
              timeIso,
              externalDeliveryId,
            },
            signal,
          );
          if (signal.aborted || ctx.isStopped()) return;
          ctx.dedup.markSeen([idDedupKey, contentDedupKey]);
        } catch (err) {
          if (signal.aborted || ctx.isStopped()) return;
          batchDelivered = false;
          ctx.logger?.warn("wechat inbound delivery failed; deferring cursor advance", {
            triggerId: currentConfig.triggerId,
            botId: currentConfig.botId,
            externalDeliveryId,
            err: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }

      // Persist the advanced cursor only after every message in this batch was delivered.
      if (signal.aborted || ctx.isStopped()) return;
      if (batchDelivered) {
        consecutiveFailures = 0;
        ctx.onPollRecovered?.();
        if (
          typeof data?.get_updates_buf === "string" &&
          data.get_updates_buf !== ctx.state.cursor
        ) {
          ctx.state.cursor = data.get_updates_buf;
          ctx.saveState();
        }
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= circuitThreshold) {
          ctx.onPollCircuitOpen?.(WECHAT_CIRCUIT_OPEN_ERROR, false);
          return;
        }
        await sleepWithSignal(nextFailureDelayMs(), signal);
      }
    } catch (err) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onParentAbort);
      if (signal.aborted || ctx.isStopped()) return;
      if (timedOut) {
        // Normal idle long-poll timeout — immediately resume polling with zero backoff.
        consecutiveFailures = 0;
        continue;
      }
      recordWeChatPollError(ctx, err);
      consecutiveFailures += 1;
      if (consecutiveFailures >= circuitThreshold) {
        ctx.onPollCircuitOpen?.(WECHAT_CIRCUIT_OPEN_ERROR, false);
        return;
      }
      const delayMs = nextFailureDelayMs();
      ctx.logger?.warn("wechat getupdates network error", {
        triggerId: config.triggerId,
        backoffMs: delayMs,
        err: err instanceof Error ? err.message : String(err),
      });
      await sleepWithSignal(delayMs, signal);
    }
  }
}

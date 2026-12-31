import { randomUUID } from "node:crypto";
import { pipelineBounded } from "@alook/shared/concurrency";
import type { DaemonImTriggerConfig } from "../server/contract.js";
import {
  ILINK_CHANNEL_VERSION,
  RATE_LIMIT_ERRCODE,
  SESSION_EXPIRED_ERRCODE,
  type IlinkApiErrorLike,
  type WeChatLogger,
  type WeChatOutboundAttachment,
  type WeChatReplyRefEntry,
  type WeChatSendResult,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import { classifyImError } from "../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  hasIlinkApiError,
  ilinkPostHeaders,
  isAllowedSender,
  isSessionExpiredResponse,
  splitWeChatText,
} from "./wechat-ilink-protocol.js";
import { checkWeChatOutboundAlive, uploadOutboundMediaToCdn } from "./wechat-ilink-media.js";

export interface WeChatOutboundContext {
  getConfig: () => DaemonImTriggerConfig;
  state: WeChatStoredState;
  fetchImpl: typeof fetch;
  cdnBaseUrl: string;
  logger: WeChatLogger | null;
  onSessionExpired: () => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  isStopped?: () => boolean;
  isWriteAlive?: () => boolean;
  signal?: AbortSignal;
}

async function postSendMessageItems(
  ctx: WeChatOutboundContext,
  entry: WeChatReplyRefEntry,
  items: readonly Record<string, unknown>[],
): Promise<WeChatSendResult> {
  const token = ctx.state.token;
  if (!token) {
    return { ok: false, status: 409, error: "WeChat is not linked — scan QR code first" };
  }

  let contextToken = entry.contextToken;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const blockedBefore = checkWeChatOutboundAlive(ctx);
    if (blockedBefore) return blockedBefore;
    const clientId = `alook_${randomUUID()}`;
    const msgPayload: Record<string, unknown> = {
      from_user_id: "",
      to_user_id: entry.peerUserId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: items,
    };
    if (contextToken) {
      msgPayload.context_token = contextToken;
    }
    const body = JSON.stringify({
      msg: msgPayload,
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    });

    try {
      const res = await ctx.fetchImpl(`${ctx.state.baseUrl}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: ilinkPostHeaders(token, body),
        body,
        redirect: "manual",
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const data = (await res.json().catch(() => null)) as IlinkApiErrorLike | null;
      const blockedAfter = checkWeChatOutboundAlive(ctx);
      if (blockedAfter) return blockedAfter;

      if (isSessionExpiredResponse(data)) {
        // Hermes #80125 fallback: a stale context_token can return -14 or -2 ("prepare failed" /
        // "unknown error"). Retry once without context_token before failing the send.
        if (attempt === 0 && contextToken) {
          ctx.logger?.warn("wechat sendmessage stale context_token; retrying tokenless", {
            triggerId: ctx.getConfig().triggerId,
            ret: data?.ret ?? null,
            errcode: data?.errcode ?? null,
            errmsg: data?.errmsg ?? data?.msg ?? null,
          });
          contextToken = "";
          entry.contextToken = "";
          continue;
        }
        if (data?.errcode === SESSION_EXPIRED_ERRCODE || data?.ret === SESSION_EXPIRED_ERRCODE) {
          emitOpError(ctx.onOpTelemetry, "daemon.im", "wechat", "send", "auth_failed");
          ctx.onSessionExpired();
          return { ok: false, status: 409, error: "WeChat session expired" };
        }
        emitOpError(ctx.onOpTelemetry, "daemon.im", "wechat", "send", "api_error");
        return {
          ok: false,
          status: 409,
          error: data?.errmsg || data?.msg || "WeChat session not ready — ask the user to message the bot first",
        };
      }

      if (!res.ok || hasIlinkApiError(data)) {
        const isRateLimit = data?.errcode === RATE_LIMIT_ERRCODE || data?.ret === RATE_LIMIT_ERRCODE;
        const classified = isRateLimit
          ? { outcome: "error" as const, errorCode: "rate_limited" as const }
          : !res.ok
            ? classifyImError(null, { httpStatus: res.status, protocol: "http" })
            : { outcome: "error" as const, errorCode: "api_error" as const };
        emitOpError(ctx.onOpTelemetry, "daemon.im", "wechat", "send", classified.errorCode, classified.outcome);
        ctx.logger?.warn("wechat sendmessage failed", {
          triggerId: ctx.getConfig().triggerId,
          status: res.status,
          ret: data?.ret ?? null,
          errcode: data?.errcode ?? null,
          errmsg: data?.errmsg ?? data?.msg ?? null,
        });
        return {
          ok: false,
          status: 502,
          error: data?.errmsg || data?.msg || `WeChat sendmessage failed (${res.status})`,
        };
      }
      return { ok: true, messageId: clientId };
    } catch (err) {
      const blockedErr = checkWeChatOutboundAlive(ctx);
      if (blockedErr) return blockedErr;
      const classified = classifyImError(err, { protocol: "http" });
      emitOpError(ctx.onOpTelemetry, "daemon.im", "wechat", "send", classified.errorCode, classified.outcome);
      return {
        ok: false,
        status: 502,
        error: err instanceof Error ? err.message : "WeChat iLink unreachable",
      };
    }
  }

  return { ok: false, status: 502, error: "WeChat sendmessage failed" };
}

export async function sendWeChatMessage(
  ctx: WeChatOutboundContext,
  ref: string,
  text: string,
  attachments: readonly WeChatOutboundAttachment[] = [],
): Promise<WeChatSendResult> {
  const blockedEntry = checkWeChatOutboundAlive(ctx);
  if (blockedEntry) return blockedEntry;
  if (!ctx.state.token) {
    return { ok: false, status: 409, error: "WeChat is not linked — scan QR code first" };
  }
  const entry = ctx.state.replyRefs[ref];
  if (!entry) {
    return { ok: false, status: 404, error: "WeChat reply ref not found" };
  }
  if (!isAllowedSender(ctx.getConfig(), entry.peerUserId, ctx.state.ownerUserId)) {
    return { ok: false, status: 403, error: "WeChat recipient is no longer allowed by access policy" };
  }

  let lastMessageId: string | null = null;
  for (const chunk of splitWeChatText(text)) {
    const blockedChunk = checkWeChatOutboundAlive(ctx);
    if (blockedChunk) return blockedChunk;
    const textRes = await postSendMessageItems(ctx, entry, [{ type: 1, text_item: { text: chunk } }]);
    if (!textRes.ok) return textRes;
    lastMessageId = textRes.messageId;
  }

  if (attachments.length === 0) return { ok: true, messageId: lastMessageId };
  const blockedMedia = checkWeChatOutboundAlive(ctx);
  if (blockedMedia) return blockedMedia;

  let sessionExpiredNotified = false;
  const guardedCtx: WeChatOutboundContext = {
    ...ctx,
    onSessionExpired: () => {
      if (sessionExpiredNotified) return;
      sessionExpiredNotified = true;
      ctx.onSessionExpired();
    },
  };

  const failed = await pipelineBounded(
    attachments,
    4,
    async (att) => checkWeChatOutboundAlive(guardedCtx) ?? uploadOutboundMediaToCdn(guardedCtx, entry, att),
    async (uploaded): Promise<Extract<WeChatSendResult, { ok: false }> | undefined> => {
      const blockedItem = checkWeChatOutboundAlive(guardedCtx);
      if (blockedItem) return blockedItem;
      if (!uploaded.ok) return uploaded;
      const mediaRes = await postSendMessageItems(guardedCtx, entry, [uploaded.item]);
      if (!mediaRes.ok) return mediaRes;
      lastMessageId = mediaRes.messageId;
      return undefined;
    },
    { shouldStop: (uploaded) => !uploaded.ok || checkWeChatOutboundAlive(guardedCtx) !== null },
  );
  if (failed) return failed;

  return { ok: true, messageId: lastMessageId };
}

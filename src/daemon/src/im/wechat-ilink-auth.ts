import type { DaemonImTriggerConfig, ImStatusFrame } from "../server/contract.js";
import {
  ILINK_QR_TTL_MS,
  type WeChatLogger,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import {
  ilinkGetHeaders,
  sanitizeRedirectBaseUrl,
  sanitizeWeChatBaseUrl,
  sleepWithSignal,
} from "./wechat-ilink-protocol.js";

export interface WeChatQrLoginContext {
  getConfig: () => DaemonImTriggerConfig;
  state: WeChatStoredState;
  isStopped: () => boolean;
  fetchImpl: typeof fetch;
  qrPollIntervalMs: number;
  logger: WeChatLogger | null;
  onStatus: (frame: ImStatusFrame) => void;
  saveState: () => void;
  onConfirmed: () => void;
  onFinished?: () => void;
}

export async function runWeChatQrLogin(
  ctx: WeChatQrLoginContext,
  requestId: string,
  signal: AbortSignal,
): Promise<void> {
  const config = ctx.getConfig();
  try {
    const res = await ctx.fetchImpl(
      `${ctx.state.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`,
      {
        method: "GET",
        headers: ilinkGetHeaders(),
        redirect: "manual",
        signal,
      },
    );
    const data = (await res.json().catch(() => null)) as {
      qrcode?: string;
      qrcode_img_content?: string;
      errmsg?: string;
    } | null;
    if (signal.aborted || ctx.isStopped()) {
      ctx.onFinished?.();
      return;
    }
    const qrcode = typeof data?.qrcode === "string" && data.qrcode.trim() ? data.qrcode.trim() : null;
    const qrUrl = typeof data?.qrcode_img_content === "string" && data.qrcode_img_content.trim()
      ? data.qrcode_img_content.trim()
      : null;
    if (!res.ok || !qrcode || !qrUrl) {
      ctx.logger?.warn("wechat qr start failed", {
        triggerId: config.triggerId,
        status: res.status,
        errmsg: data?.errmsg ?? null,
      });
      ctx.onStatus({
        type: "im_status",
        requestId,
        botId: config.botId,
        triggerId: config.triggerId,
        provider: "wechat",
        status: "error",
        error: data?.errmsg || `WeChat QR request failed (${res.status})`,
      });
      ctx.onFinished?.();
      return;
    }

    const expiresAt = new Date(Date.now() + ILINK_QR_TTL_MS).toISOString();
    ctx.onStatus({
      type: "im_status",
      requestId,
      botId: config.botId,
      triggerId: config.triggerId,
      provider: "wechat",
      status: "pending",
      sessionId: qrcode,
      qrUrl,
      expiresAt,
      error: null,
    });

    void pollWeChatQrStatus(ctx, qrcode, qrUrl, expiresAt, signal).catch((err) => {
      ctx.logger?.warn("wechat qr status poll exited with error", {
        triggerId: config.triggerId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  } catch (err) {
    ctx.onFinished?.();
    if (signal.aborted || ctx.isStopped()) return;
    const currentConfig = ctx.getConfig();
    ctx.logger?.warn("wechat qr start threw", {
      triggerId: currentConfig.triggerId,
      err: err instanceof Error ? err.message : String(err),
    });
    ctx.onStatus({
      type: "im_status",
      requestId,
      botId: currentConfig.botId,
      triggerId: currentConfig.triggerId,
      provider: "wechat",
      status: "error",
      error: err instanceof Error ? err.message : "Failed to reach WeChat iLink",
    });
  }
}

async function pollWeChatQrStatus(
  ctx: WeChatQrLoginContext,
  qrcode: string,
  qrUrl: string,
  expiresAt: string,
  signal: AbortSignal,
): Promise<void> {
  const deadlineMs = Date.parse(expiresAt);
  let lastStatus = "wait";
  let currentBaseUrl = ctx.state.baseUrl;
  try {
    while (!signal.aborted && !ctx.isStopped() && Date.now() < deadlineMs) {
      const config = ctx.getConfig();
      try {
        const res = await ctx.fetchImpl(
          `${currentBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
          {
            method: "GET",
            headers: ilinkGetHeaders(),
            redirect: "manual",
            signal,
          },
        );
        const data = (await res.json().catch(() => null)) as {
          status?: string;
          redirect_host?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          ilink_user_id?: string;
          baseurl?: string;
        } | null;
        if (signal.aborted || ctx.isStopped()) return;

        const status = data?.status ?? "wait";
        if (status === "scaned_but_redirect" && typeof data?.redirect_host === "string") {
          const redirected = sanitizeRedirectBaseUrl(data.redirect_host);
          if (redirected) {
            currentBaseUrl = redirected;
            ctx.logger?.info("wechat qr redirected to regional host", {
              triggerId: config.triggerId,
              baseUrl: currentBaseUrl,
            });
          }
          if (lastStatus !== "scaned") {
            lastStatus = "scaned";
            ctx.onStatus({
              type: "im_status",
              botId: config.botId,
              triggerId: config.triggerId,
              provider: "wechat",
              status: "scanned",
              sessionId: qrcode,
              qrUrl,
              expiresAt,
              error: null,
            });
          }
        } else if (status === "scaned" && lastStatus !== "scaned") {
          lastStatus = "scaned";
          ctx.onStatus({
            type: "im_status",
            botId: config.botId,
            triggerId: config.triggerId,
            provider: "wechat",
            status: "scanned",
            sessionId: qrcode,
            qrUrl,
            expiresAt,
            error: null,
          });
        } else if (status === "confirmed" && typeof data?.bot_token === "string" && data.bot_token.trim()) {
          ctx.state.token = data.bot_token.trim();
          ctx.state.accountId = typeof data.ilink_bot_id === "string" && data.ilink_bot_id.trim()
            ? data.ilink_bot_id.trim()
            : ctx.state.accountId;
          if (typeof data.ilink_user_id === "string" && data.ilink_user_id.trim()) {
            ctx.state.ownerUserId = data.ilink_user_id.trim();
          }
          const validatedBaseUrl = typeof data.baseurl === "string"
            ? sanitizeWeChatBaseUrl(data.baseurl)
            : null;
          ctx.state.baseUrl = validatedBaseUrl ?? currentBaseUrl;
          ctx.state.cursor = "";
          ctx.saveState();
          ctx.logger?.info("wechat qr login confirmed", {
            triggerId: config.triggerId,
            botId: config.botId,
            baseUrl: ctx.state.baseUrl,
            hasOwnerUserId: Boolean(ctx.state.ownerUserId),
          });
          ctx.onStatus({
            type: "im_status",
            botId: config.botId,
            triggerId: config.triggerId,
            provider: "wechat",
            status: "confirmed",
            sessionId: qrcode,
            botAccountLabel: ctx.state.accountId,
            error: null,
          });
          ctx.onConfirmed();
          return;
        } else if (status === "expired") {
          ctx.onStatus({
            type: "im_status",
            botId: config.botId,
            triggerId: config.triggerId,
            provider: "wechat",
            status: "expired",
            sessionId: qrcode,
            error: "QR code expired",
          });
          return;
        }
      } catch (err) {
        if (signal.aborted || ctx.isStopped()) return;
        ctx.logger?.warn("wechat qr status poll error", {
          triggerId: config.triggerId,
          err: err instanceof Error ? err.message : String(err),
        });
      }

      await sleepWithSignal(ctx.qrPollIntervalMs, signal);
    }

    if (!signal.aborted && !ctx.isStopped()) {
      const config = ctx.getConfig();
      ctx.onStatus({
        type: "im_status",
        botId: config.botId,
        triggerId: config.triggerId,
        provider: "wechat",
        status: "expired",
        sessionId: qrcode,
        error: "QR code expired",
      });
    }
  } finally {
    ctx.onFinished?.();
  }
}

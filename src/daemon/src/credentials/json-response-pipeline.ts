import type * as http from "node:http";
import { AgentWakeCommandSchema, MAX_LOCAL_BRIDGE_WAKE_FRAMES } from "@alook/shared";
import type { LocalWakeIngressResult } from "../daemon/local-services.js";

export const DEFAULT_JSON_PIPELINE_MAX_BYTES = 64 * 1024;

export interface JsonResponseTransformContext {
  statusCode: number;
  headers: http.OutgoingHttpHeaders;
  body: Record<string, unknown>;
  bodyModified: boolean;
}

export type JsonResponseTransform = (
  ctx: JsonResponseTransformContext,
) => void | Promise<void>;

export interface JsonResponsePipelineOptions {
  maxBufferBytes?: number;
  transforms: readonly JsonResponseTransform[];
  headerTransforms?: readonly ((headers: http.OutgoingHttpHeaders, statusCode: number) => void)[];
}

function isIdentityEncoding(headerValue: string | string[] | undefined): boolean {
  const normalized = (Array.isArray(headerValue) ? headerValue.join(",") : headerValue ?? "").trim().toLowerCase();
  return !normalized || normalized === "identity";
}

export function pipeJsonResponse(
  upstreamRes: http.IncomingMessage,
  downstreamRes: http.ServerResponse,
  options: JsonResponsePipelineOptions,
): void {
  const statusCode = upstreamRes.statusCode ?? 502;
  const isSuccess = statusCode >= 200 && statusCode < 300;
  const baseHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
  if (isSuccess && options.headerTransforms?.length) {
    for (const applyHeader of options.headerTransforms) {
      try {
        applyHeader(baseHeaders, statusCode);
      } catch {
        // Header transform is best-effort.
      }
    }
  }

  if (!isSuccess || options.transforms.length === 0 || !isIdentityEncoding(upstreamRes.headers["content-encoding"])) {
    downstreamRes.writeHead(statusCode, baseHeaders);
    upstreamRes.pipe(downstreamRes);
    return;
  }

  const maxBytes = options.maxBufferBytes ?? DEFAULT_JSON_PIPELINE_MAX_BYTES;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let streaming = false;

  const writeChunk = (chunk: Buffer) => {
    if (!downstreamRes.write(chunk)) {
      upstreamRes.pause();
      downstreamRes.once("drain", () => upstreamRes.resume());
    }
  };

  upstreamRes.on("data", (chunk: Buffer) => {
    if (streaming) {
      writeChunk(chunk);
      return;
    }
    const copy = Buffer.from(chunk);
    chunks.push(copy);
    totalBytes += copy.byteLength;
    if (totalBytes > maxBytes) {
      streaming = true;
      downstreamRes.writeHead(statusCode, baseHeaders);
      for (const buffered of chunks) writeChunk(buffered);
      chunks.length = 0;
    }
  });

  upstreamRes.on("end", () => {
    void (async () => {
      if (streaming) {
        downstreamRes.end();
        return;
      }
      const rawBody = Buffer.concat(chunks);
      let output = rawBody;
      const outHeaders: http.OutgoingHttpHeaders = { ...baseHeaders };

      try {
        const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const ctx: JsonResponseTransformContext = {
            statusCode,
            headers: outHeaders,
            body: parsed as Record<string, unknown>,
            bodyModified: false,
          };
          for (const transform of options.transforms) {
            try {
              await transform(ctx);
            } catch {
              // Keep subsequent transforms and response forwarding resilient.
            }
          }
          if (ctx.bodyModified) {
            output = Buffer.from(JSON.stringify(ctx.body));
          }
        }
      } catch {
        // Non-JSON or malformed response passes through unmodified.
      }

      if (output !== rawBody) {
        delete outHeaders["transfer-encoding"];
        delete outHeaders.etag;
        outHeaders["content-length"] = String(output.byteLength);
      }
      if (!downstreamRes.destroyed && !downstreamRes.writableEnded) {
        downstreamRes.writeHead(statusCode, outHeaders);
        downstreamRes.end(output);
      }
    })();
  });
}

export function createSyncChannelFollowTransform(args: {
  agentId: string;
  targetChannelId?: string;
  applyFollowMutation?: (input: {
    agentId: string;
    state: "following" | "unfollowed";
    channel: string;
    channelId?: string;
    resetBackoff?: boolean;
    markRefs?: string[];
  }) => void;
  onMessageSent?: (input: {
    agentId: string;
    channel?: string;
    channelId?: string;
  }) => void;
}): JsonResponseTransform {
  return (ctx) => {
    if (ctx.body.state === "sent") {
      const msg = ctx.body.message;
      const msgChannel = msg && typeof msg === "object" && !Array.isArray(msg)
        && typeof (msg as { channel?: unknown }).channel === "string"
        && (msg as { channel: string }).channel.trim().length > 0
        ? (msg as { channel: string }).channel.trim()
        : undefined;
      if (msgChannel || args.targetChannelId) {
        args.onMessageSent?.({
          agentId: args.agentId,
          ...(msgChannel ? { channel: msgChannel } : {}),
          ...(args.targetChannelId ? { channelId: args.targetChannelId } : {}),
        });
      }
      return;
    }

    if (
      ctx.body.type !== "mark"
      || !ctx.body.follow
      || typeof ctx.body.follow !== "object"
      || Array.isArray(ctx.body.follow)
    ) {
      return;
    }

    const rawFollow = ctx.body.follow as {
      state?: unknown;
      channel?: unknown;
      channelId?: unknown;
      resetBackoff?: unknown;
      markRefs?: unknown;
    };
    const state = rawFollow.state === "following" || rawFollow.state === "unfollowed" ? rawFollow.state : null;
    const channel = typeof rawFollow.channel === "string" && rawFollow.channel.trim().length > 0
      ? rawFollow.channel.trim()
      : null;
    const channelId = typeof rawFollow.channelId === "string" && rawFollow.channelId.trim().length > 0
      ? rawFollow.channelId.trim()
      : undefined;
    const resetBackoff = typeof rawFollow.resetBackoff === "boolean" ? rawFollow.resetBackoff : undefined;
    const markRefs = Array.isArray(rawFollow.markRefs)
      ? rawFollow.markRefs.filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0)
      : undefined;

    if (state && channel) {
      args.applyFollowMutation?.({
        agentId: args.agentId,
        state,
        channel,
        ...(channelId ? { channelId } : {}),
        ...(resetBackoff !== undefined ? { resetBackoff } : {}),
        ...(markRefs ? { markRefs } : {}),
      });
    }

    const cleaned: Record<string, unknown> = { ...ctx.body };
    delete cleaned.follow;
    ctx.body = cleaned;
    ctx.bodyModified = true;
  };
}

export function createAnnotatePiiTransform(
  triggeredFilters: readonly { id: string; name: string }[],
): JsonResponseTransform {
  return (ctx) => {
    if (triggeredFilters.length === 0) return;
    const isDocWrite = ctx.body.type === "docs" && typeof ctx.body.etag === "string";
    if (!isDocWrite) {
      if (ctx.body.state !== "sent") return;
      const message = ctx.body.message;
      const isCommunitySend = Boolean(
        message
        && typeof message === "object"
        && !Array.isArray(message)
        && typeof (message as { channel?: unknown }).channel === "string"
        && typeof (message as { seq?: unknown }).seq === "string",
      );
      const isExternalSend = typeof ctx.body.externalRef === "string";
      if (!isCommunitySend && !isExternalSend) return;
    }
    ctx.body = { ...ctx.body, pii: { triggeredFilters: [...triggeredFilters] } };
    ctx.bodyModified = true;
  };
}

export function createIngestLocalWakesTransform(args: {
  wakeIngress: (frame: unknown) => Promise<LocalWakeIngressResult>;
  recordLocalWakeError?: () => void;
}): JsonResponseTransform {
  return (ctx) => {
    if (!("localWakes" in ctx.body)) return;
    const rawWakes = ctx.body.localWakes;
    const rest: Record<string, unknown> = { ...ctx.body };
    delete rest.localWakes;
    ctx.body = rest;
    ctx.bodyModified = true;

    void (async () => {
      if (!Array.isArray(rawWakes)) {
        args.recordLocalWakeError?.();
        return;
      }
      const frames = rawWakes.slice(0, MAX_LOCAL_BRIDGE_WAKE_FRAMES);
      for (const frame of frames) {
        if (
          !frame
          || typeof frame !== "object"
          || Array.isArray(frame)
          || (frame as { type?: unknown }).type !== "agent:wake"
          || !AgentWakeCommandSchema.safeParse(frame).success
        ) {
          args.recordLocalWakeError?.();
          continue;
        }
        try {
          await args.wakeIngress(frame);
        } catch {
          args.recordLocalWakeError?.();
        }
      }
    })();
  };
}

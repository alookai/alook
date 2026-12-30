import type * as http from "node:http";
import * as zlib from "node:zlib";
import { AgentWakeCommandSchema, MAX_LOCAL_BRIDGE_WAKE_FRAMES } from "@alook/shared";
import type { LocalWakeIngressResult } from "../daemon/local-services.js";

const DEFAULT_JSON_PIPELINE_MAX_BYTES = 64 * 1024;
export const OWNER_VERIFY_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

function normalizeEncoding(headerValue: string | string[] | undefined): string {
  return (Array.isArray(headerValue) ? headerValue.join(",") : headerValue ?? "").trim().toLowerCase();
}

function isIdentityEncoding(headerValue: string | string[] | undefined): boolean {
  const normalized = normalizeEncoding(headerValue);
  return !normalized || normalized === "identity";
}

export function decompressBoundedBuffer(
  raw: Buffer,
  encodingHeader: string | string[] | undefined,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; error: string }> {
  const enc = normalizeEncoding(encodingHeader);
  if (!enc || enc === "identity") {
    return Promise.resolve(
      raw.byteLength > maxBytes
        ? { ok: false, error: "response exceeded buffer limit" }
        : { ok: true, body: raw },
    );
  }
  const stream = enc === "gzip" || enc === "x-gzip"
    ? zlib.createGunzip()
    : enc === "deflate"
      ? zlib.createInflate()
      : enc === "br"
        ? zlib.createBrotliDecompress()
        : null;
  if (!stream) return Promise.resolve({ ok: false, error: `unsupported content-encoding: ${enc}` });
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (res: { ok: true; body: Buffer } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    stream.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        stream.destroy();
        finish({ ok: false, error: "decompressed response exceeded buffer limit" });
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    stream.on("end", () => finish({ ok: true, body: Buffer.concat(chunks, total) }));
    stream.on("error", () => finish({ ok: false, error: "failed decompressing response" }));
    stream.end(raw);
  });
}

export function writeOwnerAuthVerifyFailed502(
  res: http.ServerResponse,
  error: string,
  code = "owner_auth_verify_failed",
): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify({ error, code }), "utf8");
  res.writeHead(502, {
    "content-type": "application/json",
    "content-length": String(payload.byteLength),
  });
  res.end(payload);
}

export type BoundedJsonStreamResult =
  | { ok: true; rawBody: Buffer; parsed: unknown; jsonValid: boolean; decompressed: boolean; skippedParse?: true }
  | { ok: false; reason: "compressed" | "overflow" | "invalid_json"; error: string };

export function readBoundedJsonStream(
  upstreamRes: http.IncomingMessage,
  maxBytes = OWNER_VERIFY_MAX_BUFFER_BYTES,
  opts?: {
    allowDecompress?: boolean;
    passthroughCompressed?: boolean;
    allowInvalidJson?: boolean;
    enforceMaxBytes?: boolean;
    skipParseIf?: (rawBody: Buffer) => boolean;
  },
): Promise<BoundedJsonStreamResult> {
  const isIdentity = isIdentityEncoding(upstreamRes.headers["content-encoding"]);
  const allowDecompress = opts?.allowDecompress === true;
  const passthroughCompressed = opts?.passthroughCompressed === true;
  const enforceMaxBytes = opts?.enforceMaxBytes !== false;
  if (!isIdentity && !allowDecompress && !passthroughCompressed) {
    upstreamRes.destroy();
    return Promise.resolve({
      ok: false,
      reason: "compressed",
      error: "compressed response cannot be owner-verified",
    });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;
    const finish = (result: BoundedJsonStreamResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    upstreamRes.on("data", (chunk: Buffer) => {
      if (settled) return;
      const copy = Buffer.from(chunk);
      totalBytes += copy.byteLength;
      if (enforceMaxBytes && totalBytes > maxBytes) {
        chunks.length = 0;
        finish({ ok: false, reason: "overflow", error: "response exceeded owner verification buffer" });
        upstreamRes.destroy();
        return;
      }
      chunks.push(copy);
    });
    upstreamRes.on("end", () => {
      ended = true;
      if (settled) return;
      void (async () => {
        let rawBody: Buffer = Buffer.concat(chunks, totalBytes);
        let decompressed = false;
        if (!isIdentity) {
          if (!allowDecompress) {
            finish({ ok: true, rawBody, parsed: undefined, jsonValid: false, decompressed: false });
            return;
          }
          const dec = await decompressBoundedBuffer(rawBody, upstreamRes.headers["content-encoding"], maxBytes);
          if (!dec.ok) {
            finish({ ok: false, reason: "overflow", error: dec.error });
            return;
          }
          rawBody = dec.body;
          decompressed = true;
        }
        if (opts?.skipParseIf?.(rawBody)) {
          finish({ ok: true, rawBody, parsed: undefined, jsonValid: false, decompressed, skippedParse: true });
          return;
        }
        try {
          finish({
            ok: true,
            rawBody,
            parsed: JSON.parse(rawBody.toString("utf8")),
            jsonValid: true,
            decompressed,
          });
        } catch {
          if (opts?.allowInvalidJson) {
            finish({ ok: true, rawBody, parsed: undefined, jsonValid: false, decompressed });
          } else {
            finish({ ok: false, reason: "invalid_json", error: "invalid JSON response failed owner verification" });
          }
        }
      })();
    });
    upstreamRes.on("error", () => {
      finish({ ok: false, reason: "invalid_json", error: "upstream read error during owner verification" });
    });
    upstreamRes.on("close", () => {
      if (!ended) {
        finish({ ok: false, reason: "invalid_json", error: "upstream closed before completing response" });
      }
    });
  });
}

interface JsonResponseTransformContext {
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
  failClosedOnOverflow?: boolean;
  allowBoundedDecompress?: boolean;
  skipParseIf?: (rawBody: Buffer) => boolean;
  transforms: readonly JsonResponseTransform[];
}

async function applyTransformsAndWrite(args: {
  statusCode: number;
  baseHeaders: http.OutgoingHttpHeaders;
  rawBody: Buffer;
  parsed: unknown;
  transforms: readonly JsonResponseTransform[];
  downstreamRes: http.ServerResponse;
  failClosed: boolean;
}): Promise<void> {
  const { statusCode, baseHeaders, rawBody, parsed, transforms, downstreamRes, failClosed } = args;
  let output = rawBody;
  const outHeaders: http.OutgoingHttpHeaders = { ...baseHeaders };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (failClosed) {
      writeOwnerAuthVerifyFailed502(downstreamRes, "non-object JSON response failed owner verification");
      return;
    }
  } else {
    const ctx: JsonResponseTransformContext = {
      statusCode,
      headers: outHeaders,
      body: parsed as Record<string, unknown>,
      bodyModified: false,
    };
    for (const transform of transforms) {
      try {
        await transform(ctx);
      } catch {
        if (failClosed) {
          writeOwnerAuthVerifyFailed502(downstreamRes, "owner verification transform failed");
          return;
        }
      }
    }
    if (ctx.bodyModified) output = Buffer.from(JSON.stringify(ctx.body));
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
}

export function pipeJsonResponse(
  upstreamRes: http.IncomingMessage,
  downstreamRes: http.ServerResponse,
  options: JsonResponsePipelineOptions,
): void {
  const statusCode = upstreamRes.statusCode ?? 502;
  const isSuccess = statusCode >= 200 && statusCode < 300;
  const baseHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
  const failClosed = options.failClosedOnOverflow === true;
  const maxBytes = options.maxBufferBytes ?? DEFAULT_JSON_PIPELINE_MAX_BYTES;

  if (!isSuccess || options.transforms.length === 0) {
    downstreamRes.writeHead(statusCode, baseHeaders);
    upstreamRes.pipe(downstreamRes);
    return;
  }
  if (failClosed) {
    void (async () => {
      const buffered = await readBoundedJsonStream(upstreamRes, maxBytes, {
        allowDecompress: options.allowBoundedDecompress === true,
        ...(options.skipParseIf ? { skipParseIf: options.skipParseIf } : {}),
      });
      if (!buffered.ok) {
        writeOwnerAuthVerifyFailed502(downstreamRes, buffered.error);
        return;
      }
      const outHeaders: http.OutgoingHttpHeaders = { ...baseHeaders };
      if (buffered.decompressed) {
        delete outHeaders["content-encoding"];
        delete outHeaders["transfer-encoding"];
        delete outHeaders.etag;
        outHeaders["content-length"] = String(buffered.rawBody.byteLength);
      }
      if (buffered.skippedParse) {
        if (!downstreamRes.destroyed && !downstreamRes.writableEnded) {
          downstreamRes.writeHead(statusCode, outHeaders);
          downstreamRes.end(buffered.rawBody);
        }
        return;
      }
      await applyTransformsAndWrite({
        statusCode,
        baseHeaders: outHeaders,
        rawBody: buffered.rawBody,
        parsed: buffered.parsed,
        transforms: options.transforms,
        downstreamRes,
        failClosed: true,
      });
    })();
    return;
  }
  if (!isIdentityEncoding(upstreamRes.headers["content-encoding"])) {
    downstreamRes.writeHead(statusCode, baseHeaders);
    upstreamRes.pipe(downstreamRes);
    return;
  }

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
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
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
      const rawBody = Buffer.concat(chunks, totalBytes);
      if (options.skipParseIf?.(rawBody)) {
        if (!downstreamRes.destroyed && !downstreamRes.writableEnded) {
          downstreamRes.writeHead(statusCode, baseHeaders);
          downstreamRes.end(rawBody);
        }
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(rawBody.toString("utf8")); } catch {}
      await applyTransformsAndWrite({
        statusCode,
        baseHeaders,
        rawBody,
        parsed,
        transforms: options.transforms,
        downstreamRes,
        failClosed: false,
      });
    })();
  });
}

export function createSyncChannelFollowTransform(args: {
  agentId: string;
  applyFollowMutation?: (input: {
    agentId: string;
    state: "following" | "unfollowed";
    channel: string;
    channelId?: string;
    resetBackoff?: boolean;
    markRefs?: string[];
    blockedByRef?: Record<string, string[]>;
  }) => void;
}): JsonResponseTransform {
  return (ctx) => {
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
      blockedByRef?: unknown;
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
    let blockedByRef: Record<string, string[]> | undefined;
    if (rawFollow.blockedByRef && typeof rawFollow.blockedByRef === "object" && !Array.isArray(rawFollow.blockedByRef)) {
      const parsed: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(rawFollow.blockedByRef as Record<string, unknown>)) {
        if (k.trim() && Array.isArray(v)) {
          parsed[k.trim()] = v.filter((h): h is string => typeof h === "string" && h.trim().length > 0);
        }
      }
      if (Object.keys(parsed).length > 0) blockedByRef = parsed;
    }

    if (state && channel) {
      args.applyFollowMutation?.({
        agentId: args.agentId,
        state,
        channel,
        ...(channelId ? { channelId } : {}),
        ...(resetBackoff !== undefined ? { resetBackoff } : {}),
        ...(markRefs ? { markRefs } : {}),
        ...(blockedByRef ? { blockedByRef } : {}),
      });
    }

    const cleaned: Record<string, unknown> = { ...ctx.body };
    delete cleaned.follow;
    ctx.body = cleaned;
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
        const parsed =
          frame && typeof frame === "object" && !Array.isArray(frame)
          && (frame as { type?: unknown }).type === "agent:wake"
            ? AgentWakeCommandSchema.safeParse(frame)
            : null;
        if (!parsed?.success) {
          args.recordLocalWakeError?.();
          continue;
        }
        try {
          await args.wakeIngress(parsed.data);
        } catch {
          args.recordLocalWakeError?.();
        }
      }
    })();
  };
}

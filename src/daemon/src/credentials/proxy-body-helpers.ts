import type * as http from "node:http";
import * as path from "path";
import { URL } from "url";
import type { Cursor, InboxPullResponse } from "../server/contract.js";
import type { CachedSelfUploadAttachment } from "../daemon/local-self-upload-cache.js";
import { tagProxyOpErrorCode } from "./proxy-op-telemetry.js";

type BoundedRawBodyResult = { ok: true; body: Buffer } | { ok: false; reason: "too_large" | "aborted" };

export class LocalHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly hint?: string) {
    super(message);
    this.name = "LocalHttpError";
  }
}

export function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  if (status >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
    const code = (body as { code?: unknown }).code;
    if (typeof code === "string") tagProxyOpErrorCode(res, code);
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function replyAndDrain(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  writeJson(res, status, body);
  req.resume?.();
}

export function handleEnvelopeError(res: http.ServerResponse, err: unknown): boolean {
  const e = err instanceof Error
    ? (err as { status?: unknown; code?: unknown; hint?: unknown; message: string })
    : null;
  if (!e || typeof e.status !== "number" || typeof e.code !== "string") return false;
  if (res.destroyed) return true;
  if (e.code === "request_aborted") {
    if (!res.writableEnded) res.destroy();
    return true;
  }
  const hint = typeof e.hint === "string" && e.hint ? { hint: e.hint } : {};
  writeJson(res, e.status, { error: e.message, code: e.code, ...hint });
  return true;
}

export function createRequestAbortSignal(res: http.ServerResponse): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", onClose);
  return { signal: controller.signal, dispose: () => res.off("close", onClose) };
}

export async function readBoundedRawBody(req: http.IncomingMessage, maxBytes: number): Promise<BoundedRawBodyResult> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (!Number.isFinite(declared) || declared > maxBytes) {
    req.resume();
    return { ok: false, reason: "too_large" };
  }
  return new Promise<BoundedRawBodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    let settled = false;
    const done = (result: BoundedRawBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () =>
      done(tooLarge ? { ok: false, reason: "too_large" } : { ok: true, body: Buffer.concat(chunks, bytes) }),
    );
    req.on("aborted", () => done({ ok: false, reason: "aborted" }));
    req.on("error", () => done({ ok: false, reason: "aborted" }));
    req.on("close", () => done(tooLarge ? { ok: false, reason: "too_large" } : { ok: false, reason: "aborted" }));
  });
}

export async function readLocalRawBody(
  req: http.IncomingMessage,
  opts: { maxBytes: number; rejectEncoded?: boolean },
): Promise<Buffer> {
  if (opts.rejectEncoded && normalizeContentEncoding(req.headers["content-encoding"]) !== "identity") {
    req.resume();
    throw new LocalHttpError(415, "unsupported_media_type", "unsupported content-encoding");
  }
  const raw = await readBoundedRawBody(req, opts.maxBytes);
  if (raw.ok) return raw.body;
  throw raw.reason === "too_large"
    ? new LocalHttpError(413, "payload_too_large", "request body too large")
    : new LocalHttpError(400, "request_aborted", "request body was aborted");
}

export async function readLocalJsonBody(
  req: http.IncomingMessage,
  opts: { maxBytes: number; allowEmpty?: boolean; rejectEncoded?: boolean },
): Promise<Record<string, unknown>> {
  let buf = await readLocalRawBody(req, opts);
  if (buf.byteLength === 0) {
    if (opts.allowEmpty) return {};
    throw new LocalHttpError(400, "invalid_json", "request body must be a JSON object");
  }
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8").decode(buf));
  } catch {
    throw new LocalHttpError(400, "invalid_json", "invalid JSON payload");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LocalHttpError(400, "invalid_json", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export async function readOrHandleBody<T>(
  res: http.ServerResponse,
  read: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await read() };
  } catch (err) {
    if (handleEnvelopeError(res, err)) return { ok: false };
    throw err;
  }
}

const MAX_UPSTREAM_ACK_CURSORS = 200;
const TERMINAL_ACK_FAILURE_CODES = new Set(["forbidden", "unresolvable", "no_such_seq"]);

export type InboxPullContentEncoding = "identity" | "gzip" | "deflate" | "br" | "other";

export type ParsedRequestPathResult =
  | { ok: true; requestUrl: URL; pathname: string; normalizedDecodedPath: string }
  | { ok: false };

export function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

export function normalizeContentEncoding(value: string | string[] | undefined): InboxPullContentEncoding {
  const normalized = (Array.isArray(value) ? value.join(",") : value ?? "").trim().toLowerCase();
  if (!normalized || normalized === "identity") return "identity";
  if (normalized === "gzip" || normalized === "deflate" || normalized === "br") return normalized;
  return "other";
}

export function decodeAttachmentHeaderFilename(rawHeader: string | null, fallbackId: string): string {
  if (!rawHeader) return `attachment-${fallbackId}`;
  const trimmed = rawHeader.trim();
  const rfcMatch = /^utf-8''(.+)$/i.exec(trimmed);
  const candidate = rfcMatch ? rfcMatch[1] : trimmed;
  try {
    const decoded = decodeURIComponent(candidate).replace(/[\r\n\t\0/\\]+/g, "_").trim();
    return decoded || `attachment-${fallbackId}`;
  } catch {
    return trimmed.replace(/[\r\n\t\0/\\]+/g, "_").trim() || `attachment-${fallbackId}`;
  }
}

function decodePathUntilStable(input: string): string | null {
  let current = input;
  for (let i = 0; i < 4; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return /%[0-9a-f]{2}/i.test(current) ? null : current;
}

export function parseAndValidateRequestPath(rawUrl: string): ParsedRequestPathResult {
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\")) {
    return { ok: false };
  }
  const rawPath = rawUrl.split("?")[0] ?? rawUrl;
  let requestUrl: URL;
  let normalizedDecodedPath: string;
  try {
    requestUrl = new URL(rawUrl, "http://placeholder");
    const stableDecoded = decodePathUntilStable(requestUrl.pathname);
    if (stableDecoded === null) throw new Error("malformed");
    const decoded = stableDecoded.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");
    normalizedDecodedPath = path.posix.normalize(decoded.startsWith("/") ? decoded : `/${decoded}`);
  } catch {
    return { ok: false };
  }
  if (rawPath !== requestUrl.pathname) {
    return { ok: false };
  }
  const pathname = requestUrl.pathname;
  for (const seg of pathname.split("/")) {
    const decodedSeg = decodePathUntilStable(seg);
    if (decodedSeg === null || decodedSeg === "." || decodedSeg === ".." || decodedSeg.includes("/") || decodedSeg.includes("\\")) {
      return { ok: false };
    }
  }
  return { ok: true, requestUrl, pathname, normalizedDecodedPath };
}

export function joinPath(basePath: string, reqUrl: string): string {
  const base = basePath.replace(/\/+$/, "");
  const reqPath = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  return (base + reqPath) || "/";
}

function isValidCursor(cursor: unknown): cursor is Cursor {
  return Boolean(cursor)
    && typeof cursor === "object"
    && !Array.isArray(cursor)
    && typeof (cursor as { channel?: unknown }).channel === "string"
    && (cursor as { channel: string }).channel.length > 0
    && typeof (cursor as { seq?: unknown }).seq === "number"
    && Number.isSafeInteger((cursor as { seq: number }).seq)
    && (cursor as { seq: number }).seq > 0;
}

export function parseValidCursors(raw: unknown): Cursor[] {
  return Array.isArray(raw) ? raw.filter(isValidCursor) : [];
}

export function parseTerminalFailedCursors(raw: unknown): Cursor[] {
  if (!Array.isArray(raw)) return [];
  const cursors: Cursor[] = [];
  for (const item of raw) {
    if (!isValidCursor(item)) continue;
    const code = (item as Cursor & { code?: unknown }).code;
    if (typeof code === "string" && TERMINAL_ACK_FAILURE_CODES.has(code)) {
      cursors.push({
        channel: item.channel,
        ...(typeof item.channelId === "string" && item.channelId ? { channelId: item.channelId } : {}),
        seq: item.seq,
      });
    }
  }
  return cursors;
}

export function capUpstreamAckCursors(cursors: Cursor[], priorityChannel?: string): Cursor[] {
  if (cursors.length <= MAX_UPSTREAM_ACK_CURSORS) return cursors;
  if (!priorityChannel) return cursors.slice(0, MAX_UPSTREAM_ACK_CURSORS);
  const targetKey = priorityChannel.trim().toLowerCase();
  const prioritized: Cursor[] = [];
  const rest: Cursor[] = [];
  for (const cursor of cursors) {
    if (cursor.channel.trim().toLowerCase() === targetKey) {
      prioritized.push(cursor);
    } else {
      rest.push(cursor);
    }
  }
  return [...prioritized, ...rest].slice(0, MAX_UPSTREAM_ACK_CURSORS);
}

export function parseValidChannelIdCursors(raw: unknown): NonNullable<InboxPullResponse["ackCursors"]> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return parseValidCursors(raw).filter(
    (cursor): cursor is NonNullable<InboxPullResponse["ackCursors"]>[number] =>
      typeof cursor.channelId === "string" && cursor.channelId.length > 0,
  );
}

export function extractUploadedFileFromMultipart(
  reqBody: Buffer,
  contentType: string,
  responseMeta: { filename?: unknown; contentType?: unknown },
): CachedSelfUploadAttachment | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return null;

  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const headerSep = Buffer.from("\r\n\r\n", "utf8");
  let offset = reqBody.indexOf(delimiter);
  while (offset !== -1) {
    let partStart = offset + delimiter.byteLength;
    if (reqBody[partStart] === 0x2d && reqBody[partStart + 1] === 0x2d) break; // closing `--`
    if (reqBody[partStart] === 0x0d && reqBody[partStart + 1] === 0x0a) partStart += 2;
    const nextDelimiter = reqBody.indexOf(delimiter, partStart);
    if (nextDelimiter === -1) break;
    let partEnd = nextDelimiter;
    if (partEnd >= partStart + 2 && reqBody[partEnd - 2] === 0x0d && reqBody[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }
    const headerEnd = reqBody.indexOf(headerSep, partStart);
    if (headerEnd !== -1 && headerEnd < partEnd) {
      const headerText = reqBody.subarray(partStart, headerEnd).toString("utf8");
      const dispositionLine = headerText
        .split("\r\n")
        .find((line) => line.toLowerCase().startsWith("content-disposition:"));
      if (dispositionLine && /(?:^|;\s*)name="file"(?:;|$)/i.test(dispositionLine)) {
        const payload = reqBody.subarray(headerEnd + headerSep.byteLength, partEnd);
        if (payload.byteLength === 0) return null;
        const filenameMatch = /(?:^|;\s*)filename="([^"]*)"/i.exec(dispositionLine);
        const typeLine = headerText
          .split("\r\n")
          .find((line) => line.toLowerCase().startsWith("content-type:"));
        const partType = typeLine?.slice(typeLine.indexOf(":") + 1).trim();
        const bytes = new Uint8Array(payload.byteLength);
        bytes.set(payload);
        const filename = typeof responseMeta.filename === "string" && responseMeta.filename
          ? responseMeta.filename
          : (filenameMatch?.[1] || "attachment");
        const resolvedType = typeof responseMeta.contentType === "string" && responseMeta.contentType
          ? responseMeta.contentType
          : (partType || "application/octet-stream");
        return {
          bytes,
          filename,
          contentType: resolvedType,
          size: bytes.byteLength,
        };
      }
    }
    offset = nextDelimiter;
  }
  return null;
}

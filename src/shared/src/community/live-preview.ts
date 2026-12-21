import { z } from "zod";

export const LIVE_PREVIEW_CAPABILITY = "live-preview-v1";
export const LIVE_PREVIEW_PAGE_TYPE = "live-preview" as const;
export const LIVE_PREVIEW_ID_RE = /^lp_[a-f0-9]{16,32}$/;
export const LIVE_PREVIEW_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const LIVE_PREVIEW_DEFAULT_TTL_MS = 60 * 60_000;
export const LIVE_PREVIEW_MIN_TTL_MS = 60_000;
export const LIVE_PREVIEW_MAX_TTL_MS = 4 * 60 * 60_000;
export const LIVE_PREVIEW_MAX_CONCURRENT_REQUESTS = 8;
export const LIVE_PREVIEW_MAX_REQ_BYTES = 2 * 1024 * 1024;
export const LIVE_PREVIEW_MAX_RES_BYTES = 4 * 1024 * 1024;
export const LIVE_PREVIEW_MAX_DO_INFLIGHT_BYTES = 8 * 1024 * 1024;
export const LIVE_PREVIEW_WS_CHUNK_BYTES = 192 * 1024;
export const LIVE_PREVIEW_WS_CHUNK_B64_CHARS = (LIVE_PREVIEW_WS_CHUNK_BYTES / 3) * 4;
export const LIVE_PREVIEW_MAX_HEADER_PAIRS = 128;
export const LIVE_PREVIEW_MAX_HEADER_BYTES = 64 * 1024;
export const LIVE_PREVIEW_MAX_WS_FRAME_BYTES = 768 * 1024;
export const LIVE_PREVIEW_REQ_TIMEOUT_MS = 20_000;

export const LIVE_PREVIEW_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1234, 2375, 2376, 2377, 2379, 2380, 3306, 3389, 4222, 4243, 4646, 5005, 5432, 5433, 5672,
  5858, 5900, 5984, 6080, 6333, 6334, 6379, 6380, 6443, 7474, 7687, 8001, 8123, 8188, 8200, 8222,
  8500, 8787, 8789, 8790, 8791, 8795, 9001, 9009, 9042, 9092, 9200, 9222, 9223, 9224, 9225, 9226,
  9227, 9228, 9229, 9230, 9231, 9232, 9233, 9234, 9235, 9236, 9237, 9238, 9239, 10250, 10255, 11211,
  11434, 11435, 15210, 15211, 15212, 15213, 15214, 15672, 27017, 27018, 27019,
]);

export const LIVE_PREVIEW_BLOCKED_PATH_RE =
  /(?:^|\/)(?:__open-in-editor|__open-stack-frame-in-editor|__nextjs_launch-editor|__launch_editor)(?:[/.;?#]|$)/i;

export function isLivePreviewId(value: string | null | undefined): value is string {
  return typeof value === "string" && LIVE_PREVIEW_ID_RE.test(value);
}

export function isLivePreviewPageRecord(page: { type?: string | null; artifactId?: string | null } | null | undefined): boolean {
  return Boolean(page && (page.type === LIVE_PREVIEW_PAGE_TYPE || isLivePreviewId(page.artifactId)));
}

export function isBlockedLivePreviewPath(rawPath: string): boolean {
  let candidate = rawPath.split(/[?#]/, 1)[0] ?? "";
  for (let i = 0; i < 4; i += 1) {
    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) break;
      candidate = decoded.split(/[?#]/, 1)[0] ?? "";
    } catch { return true; }
  }
  return LIVE_PREVIEW_BLOCKED_PATH_RE.test(candidate.replace(/\\/g, "/").replace(/\/{2,}/g, "/"));
}
export function previewSubdomainLabel(previewId: string): string { return previewId.replace("_", "-"); }
export function parseLivePreviewTtlMs(raw?: string | number): number {
  if (raw === undefined || raw === null || raw === "") return LIVE_PREVIEW_DEFAULT_TTL_MS;
  let ms = typeof raw === "number" ? raw : NaN;
  if (typeof raw === "string") {
    if (raw.length > 32) throw new Error(`Invalid live preview TTL "${raw.slice(0, 32)}" (expected e.g. 15m, 60m, 2h)`);
    const match = /^(\d+)\s?(ms|s|m|h)?$/i.exec(raw.trim());
    if (!match) throw new Error(`Invalid live preview TTL "${raw}" (expected e.g. 15m, 60m, 2h)`);
    const unit = (match[2] ?? "m").toLowerCase();
    ms = Number(match[1]) * (unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : 60_000);
  }
  if (!Number.isFinite(ms) || ms < LIVE_PREVIEW_MIN_TTL_MS || ms > LIVE_PREVIEW_MAX_TTL_MS) throw new Error("Live preview TTL must be between 1m and 4h");
  return Math.floor(ms);
}
export type LivePreviewTargetValidation =
  | { ok: true; host: "127.0.0.1"; port: number }
  | { ok: false; code: "NON_LOOPBACK_HOST" | "INVALID_PORT" | "BLOCKED_PORT"; error: string };
export function validateLivePreviewTarget(input: { host?: string; port: number; dynamicBlockedPorts?: Iterable<number> }): LivePreviewTargetValidation {
  if (input.host !== undefined && input.host !== "127.0.0.1") return { ok: false, code: "NON_LOOPBACK_HOST", error: `Live Preview Page only allows loopback 127.0.0.1 (got "${input.host}")` };
  const { port } = input;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return { ok: false, code: "INVALID_PORT", error: `Invalid port: ${String(port)}` };
  if (port < 1024 || LIVE_PREVIEW_BLOCKED_PORTS.has(port)) return { ok: false, code: "BLOCKED_PORT", error: `Port ${port} is blocked for Live Preview Page security` };
  for (const blocked of input.dynamicBlockedPorts ?? []) {
    if (blocked === port) return { ok: false, code: "BLOCKED_PORT", error: `Port ${port} is reserved by Alook local services and cannot be exposed` };
  }
  return { ok: true, host: "127.0.0.1", port };
}
let headerEncoder: InstanceType<typeof TextEncoder> | undefined;
const headerPairs = z.array(z.tuple([z.string().min(1).max(128), z.string().max(8192)])).max(LIVE_PREVIEW_MAX_HEADER_PAIRS).refine((pairs) => {
  const encoder = (headerEncoder ??= new TextEncoder());
  let total = 0;
  for (const [key, value] of pairs) {
    total += encoder.encode(key).byteLength + encoder.encode(value).byteLength;
    if (total > LIVE_PREVIEW_MAX_HEADER_BYTES) return false;
  }
  return true;
}, "Headers exceed 64 KiB total size limit");
const chunkBase64 = z.string().max(LIVE_PREVIEW_WS_CHUNK_B64_CHARS + 16);
const previewIdField = z.string().regex(LIVE_PREVIEW_ID_RE);
const requestIdField = z.string().regex(LIVE_PREVIEW_REQUEST_ID_RE);

export const LivePreviewRegisterFrameSchema = z.strictObject({
  type: z.literal("live_preview:register"), previewId: previewIdField, port: z.number().int().min(1024).max(65_535), title: z.string().trim().min(1).max(256), expiresAt: z.number().int().positive(),
});
export const LivePreviewCloseFrameSchema = z.strictObject({ type: z.literal("live_preview:close"), previewId: previewIdField });
export const LivePreviewHttpReqFrameSchema = z.strictObject({
  type: z.literal("live_preview:http_req"), requestId: requestIdField, previewId: previewIdField, method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]), path: z.string().startsWith("/").max(4096), headers: headerPairs, bodyBase64: chunkBase64.optional(), done: z.boolean().optional(),
});
export const LivePreviewHttpReqChunkFrameSchema = z.strictObject({
  type: z.literal("live_preview:http_req_chunk"), requestId: requestIdField, seq: z.number().int().min(1).max(64), bodyBase64: chunkBase64, done: z.boolean(),
});
export const LivePreviewHttpCancelFrameSchema = z.strictObject({ type: z.literal("live_preview:http_cancel"), requestId: requestIdField });
export const LivePreviewHttpResFrameSchema = z.strictObject({
  type: z.literal("live_preview:http_res"), requestId: requestIdField, status: z.number().int().min(200).max(599), headers: headerPairs, bodyBase64: chunkBase64.optional(), done: z.boolean(), error: z.string().max(512).optional(),
});
export const LivePreviewHttpResChunkFrameSchema = z.strictObject({
  type: z.literal("live_preview:http_res_chunk"), requestId: requestIdField, seq: z.number().int().min(1).max(256), bodyBase64: chunkBase64, done: z.boolean(), error: z.string().max(512).optional(),
});
export const LivePreviewRegisterResultFrameSchema = z.strictObject({
  type: z.literal("live_preview:register_result"), previewId: previewIdField, ok: z.boolean(),
  status: z.number().int().min(400).max(599).optional(), code: z.string().min(1).max(64).optional(), error: z.string().min(1).max(512).optional(),
});
export const LivePreviewHostCommandSchema = z.discriminatedUnion("type", [
  LivePreviewRegisterResultFrameSchema, LivePreviewHttpReqFrameSchema, LivePreviewHttpReqChunkFrameSchema, LivePreviewHttpCancelFrameSchema,
]);

export type LivePreviewHttpReqFrame = z.infer<typeof LivePreviewHttpReqFrameSchema>;
export type LivePreviewHostCommand = z.infer<typeof LivePreviewHostCommandSchema>;
export type LivePreviewUplinkFrame =
  | z.infer<typeof LivePreviewRegisterFrameSchema> | z.infer<typeof LivePreviewCloseFrameSchema>
  | z.infer<typeof LivePreviewHttpResFrameSchema> | z.infer<typeof LivePreviewHttpResChunkFrameSchema>;
export interface LivePreviewSessionSummary { previewId: string; port: number; title: string; expiresAt: string; liveUrl?: string; contentOrigin?: string; }
export interface LivePreviewServerApi {
  livePreviewOpen?(req: { port: number; ttl?: string; title?: string }): Promise<LivePreviewSessionSummary>;
  livePreviewList?(): Promise<{ previews: LivePreviewSessionSummary[] }>;
  livePreviewClose?(req: { previewId: string }): Promise<{ closed: boolean; previewId: string }>;
}

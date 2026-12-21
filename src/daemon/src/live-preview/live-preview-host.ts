import { randomBytes } from "node:crypto";
import * as http from "node:http";
import {
  LIVE_PREVIEW_MAX_CONCURRENT_REQUESTS, LIVE_PREVIEW_MAX_HEADER_BYTES, LIVE_PREVIEW_MAX_HEADER_PAIRS,
  LIVE_PREVIEW_MAX_PER_BOT, LIVE_PREVIEW_MAX_PER_MACHINE, LIVE_PREVIEW_MAX_REQ_BYTES,
  LIVE_PREVIEW_MAX_RES_BYTES, LIVE_PREVIEW_MAX_WS_FRAME_BYTES, LIVE_PREVIEW_REQ_TIMEOUT_MS,
  LIVE_PREVIEW_WS_CHUNK_BYTES, isBlockedLivePreviewPath, parseLivePreviewTtlMs, previewSubdomainLabel,
  validateLivePreviewTarget, type LivePreviewHostCommand, type LivePreviewHttpReqFrame,
  type LivePreviewSessionSummary, type LivePreviewUplinkFrame,
} from "@alook/shared";

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const STRIPPED_REQ = new Set([...HOP_BY_HOP, "x-forwarded-host", "x-forwarded-proto"]);
const HEAD_ONLY_HEADER_THRESHOLD_BYTES = 16 * 1024;

export type LivePreviewError = Error & { code: string; status: number };
const previewError = (code: string, message: string, status = 400): LivePreviewError => Object.assign(new Error(message), { code, status });
export const isLivePreviewError = (err: unknown): err is LivePreviewError =>
  err instanceof Error && typeof (err as Partial<LivePreviewError>).code === "string" && typeof (err as Partial<LivePreviewError>).status === "number";

export function collectDynamicBlockedPorts(explicitPorts: Iterable<number | undefined> = [], env: Readonly<Record<string, string | undefined>> = process.env): Set<number> {
  const blocked = new Set<number>([...explicitPorts].filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p > 0));
  try {
    const p = Number(new URL(env.ALOOK_PROXY_URL?.trim() ?? "").port);
    if (Number.isInteger(p) && p > 0) blocked.add(p);
  } catch {}
  return blocked;
}

interface LocalPreviewEntry {
  previewId: string; port: number; title: string; expiresAt: number; agentId?: string;
  loopbackHost: "127.0.0.1" | "::1"; timer: ReturnType<typeof setTimeout>;
}
interface ActiveUpstreamRequest {
  previewId: string; req: http.ClientRequest; nextReqSeq: number; reqBytes: number;
  acceptingBody: boolean; cancel: (status?: number, error?: string) => void;
}
export interface LivePreviewHostOptions {
  sendFrame: (frame: LivePreviewUplinkFrame) => boolean;
  getBufferedAmount?: () => number;
  getBlockedPorts?: () => Iterable<number>;
  machineId?: string;
  openUrlOrigin?: string;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  backpressureHighWaterBytes?: number;
  backpressureStallMs?: number;
  now?: () => number;
}

function stripTrailingSlashes(value: string): string {
  let s = value;
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

function rewritePreviewOrigin(value: string, expectedHostname: string, previewLabel: string, localOrigin: string): string {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    const matchesExpected =
      (parsed.protocol === "https:" && host === expectedHostname)
      || (parsed.protocol === "http:" && host === `${previewLabel}.localhost`);
    if (matchesExpected) {
      return value === parsed.origin ? localOrigin : `${localOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {}
  return value;
}

export class LivePreviewHost {
  private readonly previews = new Map<string, LocalPreviewEntry>();
  private readonly activeRequests = new Map<string, ActiveUpstreamRequest>();

  constructor(private readonly opts: LivePreviewHostOptions) {}

  private now(): number { return this.opts.now ? this.opts.now() : Date.now(); }

  private toSummary(entry: LocalPreviewEntry): LivePreviewSessionSummary {
    const contentOrigin = `https://${previewSubdomainLabel(entry.previewId)}.alook.page`;
    const openOrigin = this.opts.openUrlOrigin ? stripTrailingSlashes(this.opts.openUrlOrigin.trim()) : "";
    const liveUrl = openOrigin && this.opts.machineId
      ? `${openOrigin}/api/community/machines/${encodeURIComponent(this.opts.machineId)}/live-previews/${entry.previewId}/open`
      : contentOrigin;
    return { previewId: entry.previewId, port: entry.port, title: entry.title, expiresAt: new Date(entry.expiresAt).toISOString(), liveUrl, contentOrigin };
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, entry] of this.previews) {
      if (entry.expiresAt <= now) this.close(id);
    }
  }

  open(input: { port: number; host?: string; ttl?: string; ttlMs?: number; title?: string; agentId?: string }): LivePreviewSessionSummary {
    this.pruneExpired();
    const checked = validateLivePreviewTarget({ host: input.host, port: input.port, dynamicBlockedPorts: this.opts.getBlockedPorts?.() });
    if (!checked.ok) throw previewError(checked.code, checked.error, checked.code === "BLOCKED_PORT" ? 403 : 400);
    if (this.previews.size >= LIVE_PREVIEW_MAX_PER_MACHINE) throw previewError("TOO_MANY_PREVIEWS", `Maximum ${LIVE_PREVIEW_MAX_PER_MACHINE} active Live Previews reached`, 429);
    if (input.agentId && [...this.previews.values()].filter((e) => e.agentId === input.agentId).length >= LIVE_PREVIEW_MAX_PER_BOT) {
      throw previewError("TOO_MANY_BOT_PREVIEWS", `Maximum ${LIVE_PREVIEW_MAX_PER_BOT} active Live Previews per bot reached`, 429);
    }
    let ttlMs: number;
    try { ttlMs = parseLivePreviewTtlMs(input.ttlMs ?? input.ttl); } catch (err) {
      throw previewError("INVALID_TTL", err instanceof Error ? err.message : String(err), 400);
    }
    const previewId = `lp_${randomBytes(12).toString("hex")}`;
    const title = (input.title?.trim() || `Local Preview :${checked.port}`).slice(0, 256);
    const expiresAt = this.now() + ttlMs;
    const timer = setTimeout(() => { this.close(previewId); }, ttlMs);
    timer.unref?.();
    const entry: LocalPreviewEntry = { previewId, port: checked.port, title, expiresAt, ...(input.agentId ? { agentId: input.agentId } : {}), loopbackHost: "127.0.0.1", timer };
    this.previews.set(previewId, entry);
    if (!this.opts.sendFrame({ type: "live_preview:register", previewId, port: checked.port, title, expiresAt })) {
      clearTimeout(timer);
      this.previews.delete(previewId);
      throw previewError("MACHINE_OFFLINE", "Control channel is offline; cannot register Live Preview", 503);
    }
    return this.toSummary(entry);
  }

  list(agentId?: string): LivePreviewSessionSummary[] {
    this.pruneExpired();
    return [...this.previews.values()].filter((e) => !agentId || e.agentId === agentId).map((e) => this.toSummary(e));
  }

  close(previewId: string, agentId?: string): { closed: boolean; previewId: string } {
    const entry = this.previews.get(previewId);
    if (!entry) return { closed: false, previewId };
    if (agentId && entry.agentId && entry.agentId !== agentId) throw previewError("FORBIDDEN", "Cannot close another bot's Live Preview", 403);
    clearTimeout(entry.timer);
    this.previews.delete(previewId);
    for (const active of [...this.activeRequests.values()]) {
      if (active.previewId === previewId) active.cancel();
    }
    this.opts.sendFrame({ type: "live_preview:close", previewId });
    return { closed: true, previewId };
  }

  closeAll(): void {
    for (const id of [...this.previews.keys()]) this.close(id);
    for (const active of [...this.activeRequests.values()]) active.cancel();
  }

  private sendErrorResponse(requestId: string, status: number, error: string): void {
    this.opts.sendFrame({
      type: "live_preview:http_res", requestId, status, headers: [["content-type", "application/json; charset=utf-8"]],
      bodyBase64: Buffer.from(JSON.stringify({ error }), "utf8").toString("base64"), done: true, error,
    });
  }

  async handleHostCommand(command: LivePreviewHostCommand): Promise<void> {
    if (command.type === "live_preview:http_cancel") {
      this.activeRequests.get(command.requestId)?.cancel();
      return;
    }
    if (command.type === "live_preview:http_req_chunk") {
      const active = this.activeRequests.get(command.requestId);
      if (!active?.acceptingBody) return;
      if (command.seq !== active.nextReqSeq) return active.cancel(400, "Out-of-order request body chunk");
      active.nextReqSeq += 1;
      const chunk = Buffer.from(command.bodyBase64, "base64");
      active.reqBytes += chunk.byteLength;
      if (active.reqBytes > LIVE_PREVIEW_MAX_REQ_BYTES) return active.cancel(413, "Request body exceeds 2 MiB limit");
      if (active.req.destroyed || active.req.writableEnded) {
        active.acceptingBody = false;
        return active.cancel(502, "Local upstream closed request stream early");
      }
      try {
        if (chunk.byteLength > 0) active.req.write(chunk);
        if (command.done) {
          active.acceptingBody = false;
          active.req.end();
        }
      } catch (err) {
        active.acceptingBody = false;
        active.cancel(502, `Local upstream write error: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    this.pruneExpired();
    if (isBlockedLivePreviewPath(command.path)) return this.sendErrorResponse(command.requestId, 403, "Forbidden Live Preview path");
    const entry = this.previews.get(command.previewId);
    if (!entry || entry.expiresAt <= this.now()) return this.sendErrorResponse(command.requestId, 410, "Live Preview closed or expired");
    const recheck = validateLivePreviewTarget({ host: "127.0.0.1", port: entry.port, dynamicBlockedPorts: this.opts.getBlockedPorts?.() });
    if (!recheck.ok) {
      this.close(command.previewId);
      return this.sendErrorResponse(command.requestId, 403, recheck.error);
    }
    if (this.activeRequests.size >= (this.opts.maxConcurrent ?? LIVE_PREVIEW_MAX_CONCURRENT_REQUESTS)) {
      return this.sendErrorResponse(command.requestId, 429, "Too many concurrent Live Preview requests");
    }
    await this.proxyToLoopback(command, entry);
  }

  private proxyToLoopback(frame: LivePreviewHttpReqFrame, entry: LocalPreviewEntry): Promise<void> {
    const port = entry.port;
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of frame.headers) {
      const lower = key.toLowerCase();
      if (STRIPPED_REQ.has(lower)) continue;
      const existing = headers[lower];
      headers[lower] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
    const localOrigin = `http://127.0.0.1:${port}`;
    const previewLabel = previewSubdomainLabel(entry.previewId);
    const expectedHostname = new URL(this.toSummary(entry).contentOrigin!).hostname.toLowerCase();
    headers.host = `127.0.0.1:${port}`;
    if (typeof headers.origin === "string") headers.origin = rewritePreviewOrigin(headers.origin, expectedHostname, previewLabel, localOrigin);
    if (typeof headers.referer === "string") headers.referer = rewritePreviewOrigin(headers.referer, expectedHostname, previewLabel, localOrigin);
    const isChunkedReq = frame.done === false;
    const firstBuf = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, "base64") : null;
    if (!isChunkedReq && firstBuf && firstBuf.byteLength > 0) headers["content-length"] = String(firstBuf.byteLength);
    else if (isChunkedReq) delete headers["content-length"];

    const timeoutMs = this.opts.requestTimeoutMs ?? LIVE_PREVIEW_REQ_TIMEOUT_MS;
    const highWater = this.opts.backpressureHighWaterBytes ?? 256 * 1024;
    const stallMs = this.opts.backpressureStallMs ?? 5_000;

    return new Promise<void>((resolve) => {
      let finished = false;
      let sentFirst = false;
      let seq = 0;
      let currentRes: http.IncomingMessage | null = null;
      let currentReq: http.ClientRequest | null = null;
      let bpTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(wallTimer);
        if (bpTimer) clearTimeout(bpTimer);
        this.activeRequests.delete(frame.requestId);
        resolve();
      };

      const cancel = (status?: number, message?: string) => {
        if (finished) return;
        if (status && message) {
          if (!sentFirst) this.sendErrorResponse(frame.requestId, status, message);
          else this.opts.sendFrame({ type: "live_preview:http_res_chunk", requestId: frame.requestId, seq: ++seq, bodyBase64: "", done: true, error: message });
        }
        finish();
        currentRes?.destroy();
        currentReq?.destroy();
      };

      const wallTimer = setTimeout(() => { cancel(504, "Local upstream timed out"); }, timeoutMs);
      wallTimer.unref?.();
      const active: ActiveUpstreamRequest = {
        previewId: frame.previewId, req: null as unknown as http.ClientRequest, nextReqSeq: 1, reqBytes: firstBuf?.byteLength ?? 0, acceptingBody: isChunkedReq, cancel,
      };
      this.activeRequests.set(frame.requestId, active);

      const attempt = (targetHost: "127.0.0.1" | "::1") => {
        const req = http.request({
          host: targetHost,
          port,
          method: frame.method,
          path: frame.path,
          headers,
          timeout: timeoutMs,
          maxHeaderSize: LIVE_PREVIEW_MAX_HEADER_BYTES + 16 * 1024,
        }, (res) => {
          entry.loopbackHost = targetHost;
          currentRes = res;
          const status = res.statusCode ?? 502;
          if (status < 200 || status > 599) return cancel(502, `Unsupported upstream HTTP status ${status}`);
          const resHeaders: [string, string][] = [];
          let headerBytes = 0;
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            const k = res.rawHeaders[i];
            const v = res.rawHeaders[i + 1] ?? "";
            if (!k || HOP_BY_HOP.has(k.toLowerCase())) continue;
            const kBytes = Buffer.byteLength(k, "utf8");
            const vBytes = Buffer.byteLength(v, "utf8");
            headerBytes += kBytes + vBytes;
            if (resHeaders.length >= LIVE_PREVIEW_MAX_HEADER_PAIRS || kBytes > 128 || vBytes > 8192 || headerBytes > LIVE_PREVIEW_MAX_HEADER_BYTES) {
              return cancel(502, "Upstream response headers exceed 64 KiB limit");
            }
            resHeaders.push([k, v]);
          }
          let totalBytes = 0;
          let pendingBuf: Buffer = Buffer.alloc(0);
          let endSeen = false;
          let bpPausedAt = 0;

          const sendGuardedFrame = (payload: LivePreviewUplinkFrame): boolean => {
            if (Buffer.byteLength(JSON.stringify(payload), "utf8") > LIVE_PREVIEW_MAX_WS_FRAME_BYTES) {
              cancel(502, "Live Preview frame exceeds size limit");
              return false;
            }
            return this.opts.sendFrame(payload);
          };

          const sendOne = (buf: Buffer, isFinal: boolean): boolean => {
            if (!sentFirst) {
              const splitHead = headerBytes > HEAD_ONLY_HEADER_THRESHOLD_BYTES && buf.byteLength > 0;
              const ok = sendGuardedFrame({
                type: "live_preview:http_res", requestId: frame.requestId, status, headers: resHeaders,
                ...(!splitHead && buf.byteLength > 0 ? { bodyBase64: buf.toString("base64") } : {}),
                done: splitHead ? false : isFinal,
              });
              if (!ok) return false;
              sentFirst = true;
              if (!splitHead) return true;
            }
            return sendGuardedFrame({ type: "live_preview:http_res_chunk", requestId: frame.requestId, seq: ++seq, bodyBase64: buf.toString("base64"), done: isFinal });
          };

          const pauseIfBackpressured = (): boolean => {
            if ((this.opts.getBufferedAmount?.() ?? 0) <= highWater) return false;
            if (!bpPausedAt) {
              bpPausedAt = this.now();
              res.pause();
            } else if (this.now() - bpPausedAt >= stallMs) {
              cancel(503, "Control channel backpressure timeout");
              return true;
            }
            if (!bpTimer) {
              bpTimer = setTimeout(() => {
                bpTimer = null;
                drain();
              }, 20);
              bpTimer.unref?.();
            }
            return true;
          };

          const drain = () => {
            if (finished || pauseIfBackpressured()) return;
            if (bpPausedAt) {
              bpPausedAt = 0;
              res.resume();
            }
            while (pendingBuf.byteLength >= LIVE_PREVIEW_WS_CHUNK_BYTES) {
              const slice = pendingBuf.subarray(0, LIVE_PREVIEW_WS_CHUNK_BYTES);
              pendingBuf = pendingBuf.subarray(LIVE_PREVIEW_WS_CHUNK_BYTES);
              if (!sendOne(slice, false)) return cancel();
              if (pauseIfBackpressured()) return;
            }
            if (endSeen) {
              sendOne(pendingBuf, true);
              finish();
            }
          };

          res.on("data", (chunk: Buffer) => {
            if (finished) return;
            totalBytes += chunk.byteLength;
            if (totalBytes > LIVE_PREVIEW_MAX_RES_BYTES) return cancel(502, "Upstream response exceeds 4 MiB limit");
            pendingBuf = pendingBuf.byteLength === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);
            drain();
          });
          res.on("end", () => {
            if (finished) return;
            endSeen = true;
            drain();
          });
          res.on("error", (err) => cancel(502, `Local upstream error: ${err.message}`));
        });
        currentReq = req;
        active.req = req;
        req.on("timeout", () => req.destroy(new Error("Local upstream timed out")));
        req.on("error", (err: NodeJS.ErrnoException) => {
          if (finished) return;
          if (targetHost === "127.0.0.1" && err.code === "ECONNREFUSED" && !sentFirst && !isChunkedReq) return attempt("::1");
          cancel(err.message.includes("timed out") ? 504 : 502, `Failed to reach loopback:${port}: ${err.message}`);
        });
        try {
          if (firstBuf && firstBuf.byteLength > 0) req.write(firstBuf);
          if (!isChunkedReq) req.end();
        } catch (err) {
          cancel(502, `Local upstream write error: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      attempt(entry.loopbackHost);
    });
  }
}

import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { CachedSelfUploadAttachment } from "../daemon/local-self-upload-cache.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import {
  decodeAttachmentHeaderFilename,
  extractUploadedFileFromMultipart,
  firstHeaderValue,
  joinPath,
} from "./proxy-body-helpers.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  type MatchedProxyRoute,
  type ProxyRouteSpec,
} from "./route-policy.js";

const SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const MAX_LOCAL_IM_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_UPSTREAM_FETCH_MAX_BYTES = 2 * 1024 * 1024;

export type LocalExternalSendAttachment = CachedSelfUploadAttachment;

export interface UpstreamFetchInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface UpstreamFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface SelfUploadCapture {
  readonly active: boolean;
  setBufferedBody(body: Buffer, contentType?: string): void;
  attachRequestStream(req: http.IncomingMessage): void;
  observeJsonBody(parsed: Record<string, unknown>, agentId: string): void;
}

export function resolveUpstreamTimeoutMs(
  matched: MatchedProxyRoute | null,
  requestUrl: URL,
  explicitOverride: number | undefined,
): number {
  if (explicitOverride !== undefined) return explicitOverride;
  if (!matched) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  const locality = matched.spec.locality;
  switch (locality.kind) {
    case "local_first":
      return locality.cloudTimeoutMs ? locality.cloudTimeoutMs(requestUrl) : DEFAULT_UPSTREAM_TIMEOUT_MS;
    case "cloud_only":
      return locality.timeoutMs ? locality.timeoutMs(requestUrl) : DEFAULT_UPSTREAM_TIMEOUT_MS;
    case "local_only":
    case "denied":
      return DEFAULT_UPSTREAM_TIMEOUT_MS;
  }
}

export function fetchUpstreamAttachmentViaPool(
  upstream: URL,
  upstreamClient: typeof http | typeof https,
  upstreamAgent: http.Agent,
  broker: CredentialBroker,
  reg: InternalRegistration,
  attachmentId: string,
  timeoutMs: number,
  options?: { purpose?: "external_send" },
): Promise<
  | { ok: true; attachment: LocalExternalSendAttachment }
  | { ok: false; status: number; error: string; code?: string; hint?: string }
> {
  const basePath = `/api/community/channels/resolve/attachments/${encodeURIComponent(attachmentId)}`;
  const pathname = options?.purpose ? `${basePath}?purpose=${encodeURIComponent(options.purpose)}` : basePath;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { ok: true; attachment: LocalExternalSendAttachment }
        | { ok: false; status: number; error: string; code?: string; hint?: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const upstreamReq = upstreamClient.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
        method: "GET",
        path: joinPath(upstream.pathname, pathname),
        headers: {
          authorization: `Bearer ${reg.runnerKey}`,
          [broker.headerNames.agentId.toLowerCase()]: reg.agentId,
          [broker.headerNames.client.toLowerCase()]: broker.clientLabel,
          [broker.headerNames.capabilities.toLowerCase()]: [...reg.capabilities].join(","),
          connection: "keep-alive",
        },
        agent: upstreamAgent,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          res.on("data", (chunk: Buffer) => {
            if (errLen < 4096) {
              errChunks.push(chunk.subarray(0, 4096 - errLen));
              errLen += chunk.byteLength;
            }
          });
          res.on("end", () => {
            const outStatus = status === 403 || status === 404 ? status : 502;
            let error = `Attachment unavailable (${attachmentId}: HTTP ${status})`;
            let code: string | undefined;
            let hint: string | undefined;
            try {
              const parsed = JSON.parse(Buffer.concat(errChunks).toString("utf8")) as Record<string, unknown>;
              if (typeof parsed.error === "string" && parsed.error) error = parsed.error;
              if (typeof parsed.code === "string" && parsed.code) code = parsed.code;
              if (typeof parsed.hint === "string" && parsed.hint) hint = parsed.hint;
            } catch {
              // Non-JSON upstream error body; fall back to default status message.
            }
            finish({
              ok: false,
              status: outStatus,
              error,
              ...(code ? { code } : {}),
              ...(hint ? { hint } : {}),
            });
          });
          res.on("error", () => {
            finish({
              ok: false,
              status: status === 403 || status === 404 ? status : 502,
              error: `Attachment unavailable (${attachmentId}: HTTP ${status})`,
            });
          });
          return;
        }
        const declared = Number(firstHeaderValue(res.headers["content-length"]) ?? "");
        if (Number.isFinite(declared) && declared > MAX_LOCAL_IM_ATTACHMENT_BYTES) {
          res.destroy();
          finish({ ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          total += chunk.byteLength;
          if (total > MAX_LOCAL_IM_ATTACHMENT_BYTES) {
            res.destroy();
            finish({ ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` });
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => {
          finish({
            ok: false,
            status: 502,
            error: err instanceof Error ? err.message : "Failed to fetch attachment for local IM send",
          });
        });
        res.on("end", () => {
          if (settled) return;
          if (total === 0) {
            finish({ ok: false, status: 413, error: `Attachment size invalid (${attachmentId})` });
            return;
          }
          const combined = Buffer.concat(chunks, total);
          const bytes = new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
          const rawContentType = firstHeaderValue(res.headers["content-type"]) ?? "application/octet-stream";
          finish({
            ok: true,
            attachment: {
              bytes,
              filename: decodeAttachmentHeaderFilename(firstHeaderValue(res.headers["x-alook-filename"]), attachmentId),
              contentType: rawContentType.split(";")[0]?.trim() || "application/octet-stream",
              size: bytes.byteLength,
            },
          });
        });
      },
    );

    upstreamReq.on("error", (err) => {
      finish({
        ok: false,
        status: 502,
        error: err instanceof Error ? err.message : "Failed to fetch attachment for local IM send",
      });
    });
    upstreamReq.setTimeout(timeoutMs, () => {
      upstreamReq.destroy();
      finish({
        ok: false,
        status: 502,
        error: `Attachment download timed out (${attachmentId})`,
      });
    });
    upstreamReq.end();
  });
}

export function createSelfUploadCapture(
  req: http.IncomingMessage,
  observer: ProxyRouteSpec["responseObserver"],
  selfUploads: DaemonLocalServices["selfUploads"] | undefined,
  piiPolicyRevision?: string,
): SelfUploadCapture {
  let activeContentType = firstHeaderValue(req.headers["content-type"]) ?? "";
  const shouldCaptureSelfUpload = Boolean(
    observer === "selfUploadCache"
    && selfUploads
    && activeContentType.toLowerCase().includes("multipart/form-data"),
  );
  const maxUploadCaptureBytes = selfUploads
    ? selfUploads.maxEntryBytes + SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES
    : 0;
  const declaredUploadLength = Number(req.headers["content-length"] ?? "");
  let captureSelfUpload = shouldCaptureSelfUpload
    && (!Number.isFinite(declaredUploadLength) || declaredUploadLength <= maxUploadCaptureBytes);
  const uploadReqChunks: Buffer[] = [];
  let uploadCapturedBytes = 0;

  const pushChunk = (chunk: Buffer): void => {
    if (!captureSelfUpload) return;
    uploadCapturedBytes += chunk.byteLength;
    if (uploadCapturedBytes > maxUploadCaptureBytes) {
      captureSelfUpload = false;
      uploadReqChunks.length = 0;
    } else {
      uploadReqChunks.push(Buffer.from(chunk));
    }
  };

  return {
    get active(): boolean {
      return captureSelfUpload;
    },
    setBufferedBody(body: Buffer, contentType?: string): void {
      if (!shouldCaptureSelfUpload) return;
      if (contentType) activeContentType = contentType;
      uploadReqChunks.length = 0;
      uploadCapturedBytes = 0;
      if (body.byteLength > maxUploadCaptureBytes) {
        captureSelfUpload = false;
        return;
      }
      captureSelfUpload = true;
      uploadReqChunks.push(body);
      uploadCapturedBytes = body.byteLength;
    },
    attachRequestStream(incomingReq: http.IncomingMessage): void {
      if (!captureSelfUpload) return;
      incomingReq.on("data", pushChunk);
    },
    observeJsonBody(parsed: Record<string, unknown>, agentId: string): void {
      if (!captureSelfUpload || !selfUploads || uploadReqChunks.length === 0) return;
      try {
        if (typeof parsed.id === "string" && parsed.id.length > 0) {
          const extracted = extractUploadedFileFromMultipart(
            Buffer.concat(uploadReqChunks, uploadCapturedBytes),
            activeContentType,
            parsed,
          );
          if (extracted) {
            selfUploads.set(agentId, parsed.id, {
              ...extracted,
              ...(piiPolicyRevision !== undefined ? { piiPolicyRevision } : {}),
            });
          }
        }
      } catch {
        // Best-effort cache population — never disrupt upload response.
      } finally {
        uploadReqChunks.length = 0;
      }
    },
  };
}

export function createUpstreamFetch(
  upstream: URL,
  upstreamClient: typeof http | typeof https,
  upstreamAgent: http.Agent,
): (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse> {
  return (pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse> => {
    const bodyBuf = init.body === undefined ? undefined : Buffer.from(init.body, "utf8");
    return new Promise<UpstreamFetchResponse>((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(init.signal.reason ?? new Error("upstream request aborted"));
        return;
      }
      const headers: http.OutgoingHttpHeaders = {
        ...(init.headers ?? {}),
        connection: "keep-alive",
      };
      if (bodyBuf !== undefined) {
        headers["content-length"] = String(bodyBuf.byteLength);
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        upstreamReq.destroy();
        reject(init.signal?.reason ?? new Error("upstream request aborted"));
      };
      const cleanupAbort = () => {
        init.signal?.removeEventListener("abort", onAbort);
      };
      const upstreamReq = upstreamClient.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || undefined,
          method: init.method,
          path: joinPath(upstream.pathname, pathname),
          headers,
          agent: upstreamAgent,
        },
        (upstreamRes) => {
          const maxBytes = init.maxBytes ?? DEFAULT_UPSTREAM_FETCH_MAX_BYTES;
          const declaredLength = Number(firstHeaderValue(upstreamRes.headers["content-length"]) ?? "");
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            settled = true;
            cleanupAbort();
            upstreamRes.destroy();
            reject(
              Object.assign(new Error(`upstream response exceeds ${maxBytes} bytes`), {
                status: 413,
                code: "payload_too_large",
              }),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          upstreamRes.on("data", (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              settled = true;
              cleanupAbort();
              upstreamRes.destroy();
              reject(
                Object.assign(new Error(`upstream response exceeds ${maxBytes} bytes`), {
                  status: 413,
                  code: "payload_too_large",
                }),
              );
              return;
            }
            chunks.push(chunk);
          });
          upstreamRes.on("error", (err) => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            reject(err);
          });
          upstreamRes.on("end", () => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            const status = upstreamRes.statusCode ?? 0;
            const combined = Buffer.concat(chunks, totalBytes);
            resolve({
              ok: status >= 200 && status < 300,
              status,
              json: async () => JSON.parse(combined.toString("utf8")),
            });
          });
        },
      );
      upstreamReq.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        reject(err);
      });
      init.signal?.addEventListener("abort", onAbort, { once: true });
      if (bodyBuf !== undefined) upstreamReq.end(bodyBuf);
      else upstreamReq.end();
    });
  };
}

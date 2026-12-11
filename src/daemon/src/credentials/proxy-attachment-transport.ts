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
  normalizeContentEncoding,
} from "./proxy-body-helpers.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  type MatchedProxyRoute,
  type ProxyRouteSpec,
} from "./route-policy.js";

const SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const MAX_LOCAL_IM_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type LocalExternalSendAttachment = CachedSelfUploadAttachment;

export interface UpstreamFetchInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface UpstreamFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface SelfUploadCapture {
  readonly active: boolean;
  attachRequestStream(req: http.IncomingMessage): void;
  tryHandleResponse(
    upstreamRes: http.IncomingMessage,
    res: http.ServerResponse,
    agentId: string,
  ): boolean;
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
): Promise<
  | { ok: true; attachment: LocalExternalSendAttachment }
  | { ok: false; status: number; error: string }
> {
  const pathname = `/api/community/channels/resolve/attachments/${encodeURIComponent(attachmentId)}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { ok: true; attachment: LocalExternalSendAttachment }
        | { ok: false; status: number; error: string },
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
          res.resume();
          finish({
            ok: false,
            status: status === 404 ? 404 : 502,
            error: `Attachment unavailable (${attachmentId}: HTTP ${status})`,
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
): SelfUploadCapture {
  const reqContentType = firstHeaderValue(req.headers["content-type"]) ?? "";
  const shouldCaptureSelfUpload = Boolean(
    observer === "selfUploadCache"
    && selfUploads
    && reqContentType.toLowerCase().includes("multipart/form-data"),
  );
  const maxUploadCaptureBytes = selfUploads
    ? selfUploads.maxEntryBytes + SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES
    : 0;
  const declaredUploadLength = Number(req.headers["content-length"] ?? "");
  let captureSelfUpload = shouldCaptureSelfUpload
    && (!Number.isFinite(declaredUploadLength) || declaredUploadLength <= maxUploadCaptureBytes);
  const uploadReqChunks: Buffer[] = [];
  let uploadCapturedBytes = 0;

  return {
    get active(): boolean {
      return captureSelfUpload;
    },
    attachRequestStream(incomingReq: http.IncomingMessage): void {
      if (!captureSelfUpload) return;
      incomingReq.on("data", (chunk: Buffer) => {
        if (!captureSelfUpload) return;
        uploadCapturedBytes += chunk.byteLength;
        if (uploadCapturedBytes > maxUploadCaptureBytes) {
          captureSelfUpload = false;
          uploadReqChunks.length = 0;
        } else {
          uploadReqChunks.push(Buffer.from(chunk));
        }
      });
    },
    tryHandleResponse(
      upstreamRes: http.IncomingMessage,
      res: http.ServerResponse,
      agentId: string,
    ): boolean {
      if (
        !captureSelfUpload
        || !selfUploads
        || uploadReqChunks.length === 0
        || upstreamRes.statusCode === undefined
        || upstreamRes.statusCode < 200
        || upstreamRes.statusCode >= 300
        || normalizeContentEncoding(upstreamRes.headers["content-encoding"]) !== "identity"
      ) {
        return false;
      }
      const chunks: Buffer[] = [];
      upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
      upstreamRes.on("end", () => {
        void (async () => {
          const body = Buffer.concat(chunks);
          try {
            const parsed = JSON.parse(body.toString("utf8")) as {
              id?: unknown;
              filename?: unknown;
              contentType?: unknown;
            };
            if (typeof parsed?.id === "string" && parsed.id.length > 0) {
              const extracted = extractUploadedFileFromMultipart(
                Buffer.concat(uploadReqChunks, uploadCapturedBytes),
                reqContentType,
                parsed,
              );
              if (extracted) {
                selfUploads.set(agentId, parsed.id, extracted);
              }
            }
          } catch {
            // Best-effort cache population — never disrupt upload response.
          } finally {
            uploadReqChunks.length = 0;
          }
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(upstreamRes.statusCode!, upstreamRes.headers);
            res.end(body);
          }
        })();
      });
      return true;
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
          const chunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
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
            const raw = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: status >= 200 && status < 300,
              status,
              json: async () => JSON.parse(raw),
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

import { handleLocalMemoryCommit, type LocalCommitResult } from "../memory/proxy.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  matchProxyRoute,
  resolveProxyCapability,
  type LocalityPredicateContext,
  type MatchedProxyRoute,
} from "./route-policy.js";
import {
  createAnnotatePiiTransform,
  createIngestLocalWakesTransform,
  createSyncChannelFollowTransform,
  pipeJsonResponse,
  type JsonResponseTransform,
} from "./json-response-pipeline.js";
import {
  PullSendAlignmentGuard,
  type PullSendAlignmentGuardOptions,
} from "./pull-send-alignment-guard.js";
import { LOCAL_MACHINE_ID_HEADER } from "@alook/shared";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { URL } from "url";
import {
  type Cursor,
  type ExternalSendResponse,
  type InboxPullResponse,
  type Message,
} from "../server/contract.js";
import {
  handleLocalPii,
  filterPiiRequest,
  filterPiiDocUpdateRequest,
  filterPiiExternalSendRequest,
  writePiiError,
  type PiiProxy,
} from "../pii/proxy.js";
import type { ChannelFollowMutation } from "../daemon/channel-follow-watchdog.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { CachedSelfUploadAttachment } from "../daemon/local-self-upload-cache.js";

const LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES = 4 * 1024;
const SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const MAX_LOCAL_IM_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS = 180_000;
const DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS = 15_000;
const DEFAULT_UPSTREAM_MAX_SOCKETS = 32;
const DEFAULT_UPSTREAM_MAX_FREE_SOCKETS = 8;

export type LocalExternalSendAttachment = CachedSelfUploadAttachment;

export type { ChannelFollowMutation as LocalChannelFollowMutationInput } from "../daemon/channel-follow-watchdog.js";

/** A capability token gating which actions a voucher may perform. */
export type Capability = string;

/** Header names the proxy stamps onto the upstream request. Host-overridable. */
export interface ProxyHeaderNames {
  agentId: string;
  client: string;
  capabilities: string;
}

const DEFAULT_HEADER_NAMES: ProxyHeaderNames = {
  agentId: "X-Agent-Id",
  client: "X-Client",
  capabilities: "X-Agent-Active-Capabilities",
};

export interface CredentialBrokerConfig {
  upstreamBaseUrl: string;
  clientLabel?: string;
  voucherPrefix?: string;
  headerNames?: ProxyHeaderNames;
  voucherDir?: string;
}

export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  voucherFile: string;
}

interface InternalRegistration {
  agentId: string;
  launchId: string;
  capabilities: Set<Capability>;
  voucherFile: string;
  runnerKey: string;
}

export type VoucherCheck =
  | { ok: true; reg: InternalRegistration }
  | { ok: false; status: number; code: string; error: string };

function randomVoucher(prefix: string): string {
  return prefix + crypto.randomBytes(32).toString("base64url");
}

function sanitizeIdSegment(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

export class CredentialBroker {
  private readonly registrations = new Map<string, InternalRegistration>();
  private readonly voucherPrefix: string;
  private readonly voucherDir: string;
  readonly upstreamBaseUrl: string;
  readonly clientLabel: string;
  readonly headerNames: ProxyHeaderNames;

  constructor(config: CredentialBrokerConfig) {
    if (!config.upstreamBaseUrl) throw new Error("CredentialBroker: upstreamBaseUrl is required");
    this.upstreamBaseUrl = config.upstreamBaseUrl.replace(/\/+$/, "");
    this.voucherPrefix = config.voucherPrefix ?? "vch_";
    this.clientLabel = config.clientLabel ?? "cli";
    this.headerNames = config.headerNames ?? DEFAULT_HEADER_NAMES;
    this.voucherDir = config.voucherDir ?? path.join(os.tmpdir(), "agent-vouchers");
  }

  mint(agentId: string, launchId: string, capabilities: Capability[], runnerKey: string): VoucherRegistration {
    if (!runnerKey) throw new Error("CredentialBroker.mint: runnerKey is required (per-agent tier-2 credential)");
    const voucher = randomVoucher(this.voucherPrefix);
    const dir = path.join(this.voucherDir, sanitizeIdSegment(agentId));
    fs.mkdirSync(dir, { recursive: true });
    const voucherFile = path.join(dir, `${sanitizeIdSegment(launchId)}.token`);
    fs.writeFileSync(voucherFile, voucher, { mode: 0o600 });

    this.registrations.set(voucher, {
      agentId,
      launchId,
      capabilities: new Set(capabilities),
      voucherFile,
      runnerKey,
    });
    return { voucher, agentId, launchId, capabilities: [...capabilities], voucherFile };
  }

  revoke(voucher: string): boolean {
    const reg = this.registrations.get(voucher);
    if (!reg) return false;
    this.registrations.delete(voucher);
    try {
      fs.rmSync(reg.voucherFile, { force: true });
    } catch {
      // ignore
    }
    return true;
  }

  revokeAgent(agentId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.agentId === agentId && this.revoke(voucher)) n++;
    }
    return n;
  }

  updateRunnerKey(agentId: string, runnerKey: string): number {
    if (!runnerKey) throw new Error("CredentialBroker.updateRunnerKey: runnerKey is required (per-agent tier-2 credential)");
    let n = 0;
    for (const reg of this.registrations.values()) {
      if (reg.agentId === agentId) {
        reg.runnerKey = runnerKey;
        n++;
      }
    }
    return n;
  }

  get size(): number {
    return this.registrations.size;
  }

  check(authHeader: string | undefined, requiredCapability?: Capability): VoucherCheck {
    const voucher = parseBearer(authHeader);
    if (!voucher) {
      return { ok: false, status: 401, code: "missing_voucher", error: "missing bearer voucher" };
    }
    const reg = this.registrations.get(voucher);
    if (!reg) {
      return { ok: false, status: 401, code: "invalid_proxy_token", error: "invalid local agent proxy token" };
    }
    if (requiredCapability && !reg.capabilities.has(requiredCapability)) {
      return {
        ok: false,
        status: 403,
        code: "capability_denied",
        error: `capability '${requiredCapability}' not granted to this voucher`,
      };
    }
    return { ok: true, reg };
  }
}

function parseBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

export type CapabilityResolver = (method: string, pathname: string) => Capability | undefined;

export const DEFAULT_CAPABILITY_RESOLVER: CapabilityResolver = resolveProxyCapability;

export interface ProxySendTarget {
  channel?: string;
  channelId?: string;
}

export interface CredentialProxyOptions {
  /** Shared daemon domain services (preferred over individual legacy callbacks). */
  localServices?: Partial<DaemonLocalServices>;
  onMemoryCommit?: (identity: { agentId: string; launchId: string }, input: { log: string; reset: boolean }) => LocalCommitResult;
  onMemoryCommitResetError?: (agentId: string, error: unknown) => void;
  pii?: PiiProxy;
  host?: string;
  port?: number;
  capabilityResolver?: CapabilityResolver;
  onInboxPullStart?: (agentId: string) => unknown;
  onInboxPullResponse?: (
    agentId: string,
    messages: Message[],
    observationToken?: unknown,
    ackCursors?: InboxPullResponse["ackCursors"],
  ) => void;
  onInboxPullObservationError?: (failure: InboxPullObservationFailure) => void;
  onInboxAckStart?: (agentId: string) => unknown;
  onInboxAckResponse?: (agentId: string, applied: Cursor[], observationToken?: unknown) => void;
  onInboxAckObservationError?: (failure: InboxAckObservationFailure) => void;
  onProxyRequest?: (
    agentId: string,
    method: string,
    pathname: string,
    metadata?: { propertyType: "emoji" | "tag" | "mark" },
    operation?: string | null,
    sendTarget?: ProxySendTarget,
  ) => void;
  onChannelFollowMutation?: (input: ChannelFollowMutation) => void;
  onLocalExternalSend?: (input: {
    agentId: string;
    externalRef: string;
    text: string;
    attachments?: LocalExternalSendAttachment[];
  }) => Promise<
    | { ok: true; response: ExternalSendResponse }
    | { ok: false; status: number; error: string }
  >;
  upstreamTimeoutMs?: number;
  upstreamKeepAliveTimeoutMs?: number;
  beforeForwardRequest?: (agentId: string, method: string, pathname: string) => Promise<void> | void;
  pullSendAlignment?: PullSendAlignmentGuardOptions;
}

export type InboxPullObservationFailureReason =
  | "unexpected_content_encoding"
  | "invalid_json"
  | "invalid_inbox_shape"
  | "observer_failed";

export type InboxPullContentEncoding = "identity" | "gzip" | "deflate" | "br" | "other";

export interface InboxPullObservationFailure {
  agentId: string;
  reason: InboxPullObservationFailureReason;
  contentEncoding: InboxPullContentEncoding;
}

export type InboxAckObservationFailureReason =
  | "unexpected_content_encoding"
  | "invalid_json"
  | "invalid_ack_shape"
  | "observer_failed";

export interface InboxAckObservationFailure {
  agentId: string;
  reason: InboxAckObservationFailureReason;
  contentEncoding: InboxPullContentEncoding;
}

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

export interface RunningProxy {
  url: string;
  port: number;
  fetchUpstream(pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse>;
  close(): Promise<void>;
}

function decodeAttachmentHeaderFilename(rawHeader: string | null, fallbackId: string): string {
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

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

function fetchUpstreamAttachmentViaPool(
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

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function normalizeContentEncoding(value: string | string[] | undefined): InboxPullContentEncoding {
  const normalized = (Array.isArray(value) ? value.join(",") : value ?? "").trim().toLowerCase();
  if (!normalized || normalized === "identity") return "identity";
  if (normalized === "gzip" || normalized === "deflate" || normalized === "br") return normalized;
  return "other";
}

async function readBoundedRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (!Number.isFinite(declaredLength) || declaredLength > maxBytes) {
    return null;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooLarge = false;
  await new Promise<void>((resolve) => {
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", resolve);
    req.on("error", resolve);
  });
  return tooLarge ? null : Buffer.concat(chunks, bytes);
}

async function readBoundedJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (!Number.isFinite(declaredLength) || declaredLength > maxBytes) {
    req.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooLarge = false;
  await new Promise<void>((resolve) => {
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", resolve);
    req.on("error", resolve);
  });
  if (tooLarge || bytes === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function extractUploadedFileFromMultipart(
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

function resolveUpstreamTimeoutMs(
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

export async function startCredentialProxy(
  broker: CredentialBroker,
  options: CredentialProxyOptions = {},
): Promise<RunningProxy> {
  const host = options.host ?? "127.0.0.1";
  const resolveCap = options.capabilityResolver;
  const upstream = new URL(broker.upstreamBaseUrl);
  const upstreamClient = upstream.protocol === "https:" ? https : http;
  const upstreamAgent = new upstreamClient.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS,
    timeout: options.upstreamKeepAliveTimeoutMs ?? DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS,
    maxSockets: DEFAULT_UPSTREAM_MAX_SOCKETS,
    maxFreeSockets: DEFAULT_UPSTREAM_MAX_FREE_SOCKETS,
  });

  const localServices = options.localServices;
  const memoryCommit = localServices?.memory?.commit ?? options.onMemoryCommit;
  const memoryCommitResetError = localServices?.memory?.onResetError ?? options.onMemoryCommitResetError;
  const piiProxy = localServices?.pii ?? options.pii;
  const applyFollowMutation = localServices?.follow?.applyMutation ?? options.onChannelFollowMutation;
  const onFollowMessageSent = localServices?.follow?.onMessageSent;
  const localExternalSend = localServices?.im?.sendExternalReply ?? options.onLocalExternalSend;
  const machineService = localServices?.machine;
  const selfMachineId = localServices?.machineId ?? machineService?.machineId;
  const selfUploads = localServices?.selfUploads;
  const waitInFlightAcks = localServices?.waitInFlightAcks;
  const wakeIngress = localServices?.wakeIngress;
  const recordLocalWakeError = localServices?.recordLocalWakeError;

  const onPull = options.onInboxPullResponse;
  const onAck = options.onInboxAckResponse;
  const onProxyRequest = options.onProxyRequest;
  const pullSendAlignmentGuard = new PullSendAlignmentGuard(options.pullSendAlignment);
  const pendingPullObservations = new Map<ReturnType<typeof setImmediate>, () => void>();
  const reportInboxPullObservationError = (failure: InboxPullObservationFailure): void => {
    try {
      options.onInboxPullObservationError?.(failure);
    } catch {
      // Observational callback — never disrupt the proxy response.
    }
  };
  const reportInboxAckObservationError = (failure: InboxAckObservationFailure): void => {
    try {
      options.onInboxAckObservationError?.(failure);
    } catch {
      return;
    }
  };

  const emitProxyRequestObservation = (
    agentId: string,
    method: string,
    pathname: string,
    matched: MatchedProxyRoute | null,
    sendTarget?: ProxySendTarget,
  ): void => {
    if (!onProxyRequest) return;
    try {
      const metadata = matched?.propertyMetadata;
      const operation = matched?.auditOperation ?? null;
      if (sendTarget) {
        onProxyRequest(agentId, method, pathname, metadata, operation, sendTarget);
      } else {
        onProxyRequest(agentId, method, pathname, metadata, operation);
      }
    } catch {
      // Observational callback — never disrupt the proxy.
    }
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const requestUrl = new URL(rawUrl, "http://placeholder");
      const pathname = requestUrl.pathname;
      const matched = matchProxyRoute(method, pathname, rawUrl);

      // ── 1. Local-only `/__alook/local/*` boundary (handled before generic auth) ──
      if (matched && (matched.spec.locality.kind === "local_only" || matched.spec.id === "local.deniedFallback")) {
        if (matched.queryMismatchStatus) {
          writeJson(
            res,
            matched.queryMismatchStatus,
            matched.queryMismatchStatus === 404
              ? { error: "unknown local route", code: "not_found" }
              : { error: "method not allowed", code: "method_not_allowed" },
          );
          req.resume();
          return;
        }
        if (matched.methodMismatchStatus) {
          writeJson(res, matched.methodMismatchStatus, { error: "method not allowed", code: "method_not_allowed" });
          req.resume();
          return;
        }
        if (matched.spec.locality.kind === "denied") {
          writeJson(res, matched.spec.locality.status, {
            error: matched.spec.locality.error,
            code: matched.spec.locality.code,
          });
          req.resume();
          return;
        }
        if (matched.spec.locality.kind !== "local_only") {
          writeJson(res, 404, { error: "unknown local route", code: "not_found" });
          req.resume();
          return;
        }
        const localVerdict = broker.check(req.headers["authorization"], matched.capability);
        if (!localVerdict.ok) {
          writeJson(res, localVerdict.status, { error: localVerdict.error, code: localVerdict.code });
          req.resume();
          return;
        }
        switch (matched.spec.locality.handler) {
          case "memoryCommit":
            await handleLocalMemoryCommit(req, res, localVerdict.reg, memoryCommit, memoryCommitResetError);
            return;
          case "piiLocal":
            await handleLocalPii(req, res, localVerdict.reg.agentId, piiProxy);
            return;
          default:
            writeJson(res, 404, { error: "unknown local route", code: "not_found" });
            req.resume();
            return;
        }
      }

      // ── 2. Voucher & capability validation ───────────────────────────────
      const requiredCap = resolveCap ? resolveCap(method, pathname) : matched?.capability;
      const verdict = broker.check(req.headers["authorization"], requiredCap);
      if (!verdict.ok) {
        writeJson(res, verdict.status, { error: verdict.error, code: verdict.code });
        req.resume();
        return;
      }
      const reg = verdict.reg;

      // ── 3. Declarative denied routes (`403` / `404` / `410`) ─────────────
      if (matched && matched.spec.locality.kind === "denied") {
        writeJson(res, matched.spec.locality.status, {
          error: matched.spec.locality.error,
          code: matched.spec.locality.code,
        });
        req.resume();
        return;
      }

      // ── 4. Request transforms (PII send / external-send) ─────────────────
      let filteredBody: Buffer | undefined;
      let filteredSendChannel: string | undefined;
      let piiTriggeredFilters: { id: string; name: string }[] = [];
      let extFiltered: Awaited<ReturnType<typeof filterPiiExternalSendRequest>> | undefined;

      if (matched?.spec.requestTransform === "piiExternalSend") {
        try {
          extFiltered = await filterPiiExternalSendRequest(req, reg.agentId, piiProxy);
          filteredBody = extFiltered.body;
          piiTriggeredFilters = extFiltered.triggeredFilters;
        } catch (error) {
          writePiiError(res, error);
          return;
        }
        if (res.destroyed) return;
      } else if (piiProxy && matched?.spec.requestTransform === "piiSend") {
        try {
          const filtered = await filterPiiRequest(req, reg.agentId, piiProxy);
          filteredBody = filtered.body;
          filteredSendChannel = filtered.channel;
          piiTriggeredFilters = filtered.triggeredFilters;
        } catch (error) {
          writePiiError(res, error);
          return;
        }
        if (res.destroyed) return;
      } else if (piiProxy && matched?.spec.requestTransform === "piiDocWrite") {
        try {
          const filtered = await filterPiiDocUpdateRequest(req, reg.agentId, piiProxy);
          filteredBody = filtered.body;
          piiTriggeredFilters = filtered.triggeredFilters;
        } catch (error) {
          writePiiError(res, error);
          return;
        }
        if (res.destroyed) return;
      } else if (
        matched?.spec.id === "channels.messages.send"
        && pullSendAlignmentGuard.hasStateForAgent(reg.agentId)
      ) {
        const rawSendBody = await readBoundedRawBody(req, 256 * 1024);
        if (res.destroyed) return;
        if (rawSendBody !== null) {
          filteredBody = rawSendBody;
          if (rawSendBody.byteLength > 0) {
            try {
              const parsedSend = JSON.parse(rawSendBody.toString("utf8")) as { channel?: unknown };
              if (typeof parsedSend?.channel === "string" && parsedSend.channel.trim()) {
                filteredSendChannel = parsedSend.channel;
              }
            } catch {
              // Preserve invalid JSON for upstream error handling.
            }
          }
        }
      }

      // ── 5. Declarative `local_first` dispatch (self-machine / `ext_wx_*`) ─
      if (matched && matched.spec.locality.kind === "local_first") {
        const predicateCtx: LocalityPredicateContext = {
          method,
          pathname,
          url: requestUrl,
          params: matched.params,
          ...(selfMachineId ? { machineId: selfMachineId } : {}),
          ...(extFiltered ? { externalRef: extFiltered.externalRef } : {}),
          hasLocalMachineService: Boolean(machineService),
        };
        if (matched.spec.locality.shouldHandleLocally(predicateCtx)) {
          emitProxyRequestObservation(reg.agentId, method, pathname, matched);
          switch (matched.spec.locality.handler) {
            case "localExternalSend": {
              if (!extFiltered) {
                writeJson(res, 400, { error: "invalid external send request" });
                return;
              }
              if (!localExternalSend) {
                writeJson(res, 503, { error: "WeChat IM connector unavailable", code: "im_unavailable" });
                return;
              }
              try {
                const resolvedAttachments: LocalExternalSendAttachment[] = [];
                const fetchTimeout = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
                for (const attachmentId of extFiltered.attachments) {
                  const cached = selfUploads?.get(reg.agentId, attachmentId) ?? null;
                  if (cached) {
                    resolvedAttachments.push(cached);
                    continue;
                  }
                  const fetched = await fetchUpstreamAttachmentViaPool(
                    upstream,
                    upstreamClient,
                    upstreamAgent,
                    broker,
                    reg,
                    attachmentId,
                    fetchTimeout,
                  );
                  if (!fetched.ok) {
                    writeJson(res, fetched.status, { error: fetched.error });
                    return;
                  }
                  resolvedAttachments.push(fetched.attachment);
                }
                const localResult = await localExternalSend({
                  agentId: reg.agentId,
                  externalRef: extFiltered.externalRef,
                  text: extFiltered.text,
                  ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
                });
                if (!localResult.ok) {
                  writeJson(res, localResult.status, { error: localResult.error });
                  return;
                }
                writeJson(res, 200, {
                  ...localResult.response,
                  ...(piiTriggeredFilters.length > 0 ? { pii: { triggeredFilters: piiTriggeredFilters } } : {}),
                });
              } catch (err) {
                writeJson(res, 502, {
                  error: err instanceof Error ? err.message : "Local external send failed",
                });
              }
              return;
            }
            case "machineInfo": {
              const reply = machineService!.handleMachineInfo(matched.params.id!);
              writeJson(res, reply.status, reply.body);
              req.resume();
              return;
            }
            case "machineModels": {
              const reply = machineService!.handleMachineModels(matched.params.id!, requestUrl);
              writeJson(res, reply.status, reply.body);
              req.resume();
              return;
            }
            case "machineDiscoverModels": {
              const body = await readBoundedJsonBody(req, LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES);
              if (res.destroyed) return;
              const reply = await machineService!.handleMachineDiscoverModels(matched.params.id!, requestUrl, body);
              if (!res.destroyed && !res.writableEnded) {
                writeJson(res, reply.status, reply.body);
              }
              return;
            }
            default:
              break;
          }
        }
      }

      // ── 6. Cloud forwarding setup (send target, observers, pre-forward) ──
      let sendTarget: ProxySendTarget | undefined;
      if (matched?.spec.requestTransform === "piiSend") {
        const pathChannelId = matched.params.channelId && matched.params.channelId !== "resolve"
          ? matched.params.channelId
          : undefined;
        if (filteredSendChannel || pathChannelId) {
          sendTarget = {
            ...(filteredSendChannel ? { channel: filteredSendChannel } : {}),
            ...(pathChannelId ? { channelId: pathChannelId } : {}),
          };
        }
      }

      const observer = matched?.spec.responseObserver;
      const isInboxPull = observer === "inboxPull";
      const isInboxAck = observer === "inboxAck";
      const shouldObserveInboxPull = Boolean(isInboxPull && onPull);
      const shouldObserveInboxAck = Boolean(isInboxAck && onAck);
      let inboxPullObservationToken: unknown;
      let inboxAckObservationToken: unknown;
      if (shouldObserveInboxPull) {
        try {
          inboxPullObservationToken = options.onInboxPullStart?.(reg.agentId);
        } catch {
          reportInboxPullObservationError({
            agentId: reg.agentId,
            reason: "observer_failed",
            contentEncoding: "identity",
          });
        }
      }
      if (shouldObserveInboxAck) {
        try {
          inboxAckObservationToken = options.onInboxAckStart?.(reg.agentId);
        } catch {
          reportInboxAckObservationError({
            agentId: reg.agentId,
            reason: "observer_failed",
            contentEncoding: "identity",
          });
        }
      }

      emitProxyRequestObservation(reg.agentId, method, pathname, matched, sendTarget);

      if (matched?.spec.id === "channels.messages.send") {
        await pullSendAlignmentGuard.waitForInFlightPulls(reg.agentId);
        if (res.destroyed) return;
        const alignment = pullSendAlignmentGuard.checkSend(reg.agentId, {
          channel: sendTarget?.channel,
          channelId: sendTarget?.channelId,
        });
        if (alignment.blocked) {
          writeJson(res, 409, {
            error: alignment.error,
            code: "channel_not_aligned",
            hint: alignment.hint,
          });
          return;
        }
      }

      if (matched?.spec.preForward?.includes("waitInFlightAcks") && waitInFlightAcks) {
        try {
          await waitInFlightAcks(reg.agentId);
        } catch {
          // Pre-forward synchronization is best-effort.
        }
        if (res.destroyed) return;
      }
      if (options.beforeForwardRequest) {
        try {
          await options.beforeForwardRequest(reg.agentId, method, pathname);
        } catch {
          // Pre-forward synchronization is best-effort.
        }
        if (res.destroyed) return;
      }

      // ── 7. Response transforms & self-upload cache capture setup ─────────
      const declaredResponseTransforms = matched?.spec.responseTransform ?? [];
      const wantsPiiAnnotation = Boolean(
        declaredResponseTransforms.includes("annotatePii")
        && piiTriggeredFilters.length > 0,
      );

      const responseTransforms: JsonResponseTransform[] = [];
      const responseHeaderTransforms: Array<(headers: http.OutgoingHttpHeaders, statusCode: number) => void> = [];
      if (declaredResponseTransforms.includes("syncChannelFollow")) {
        responseTransforms.push(
          createSyncChannelFollowTransform({
            agentId: reg.agentId,
            ...(sendTarget?.channelId ? { targetChannelId: sendTarget.channelId } : {}),
            applyFollowMutation,
            onMessageSent: onFollowMessageSent,
          }),
        );
      }
      if (wantsPiiAnnotation) {
        responseTransforms.push(createAnnotatePiiTransform(piiTriggeredFilters));
      }
      if (declaredResponseTransforms.includes("ingestLocalWakes") && selfMachineId && wakeIngress) {
        responseTransforms.push(createIngestLocalWakesTransform({ wakeIngress, recordLocalWakeError }));
      }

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

      // ── 8. Build upstream request headers ────────────────────────────────
      const outHeaders: http.OutgoingHttpHeaders = { ...req.headers };
      delete outHeaders["authorization"];
      delete outHeaders["host"];
      delete outHeaders["connection"];
      delete outHeaders["keep-alive"];
      delete outHeaders[LOCAL_MACHINE_ID_HEADER.toLowerCase()];
      delete outHeaders["x-alook-shell-ppid"];
      outHeaders["authorization"] = `Bearer ${reg.runnerKey}`;
      outHeaders[broker.headerNames.agentId.toLowerCase()] = reg.agentId;
      outHeaders[broker.headerNames.client.toLowerCase()] = broker.clientLabel;
      outHeaders[broker.headerNames.capabilities.toLowerCase()] = [...reg.capabilities].join(",");
      if (matched?.spec.id === "channels.messages.send" && selfMachineId) {
        outHeaders[LOCAL_MACHINE_ID_HEADER.toLowerCase()] = selfMachineId;
      }
      if (
        isInboxPull
        || isInboxAck
        || responseTransforms.length > 0
        || captureSelfUpload
      ) {
        outHeaders["accept-encoding"] = "identity";
      }
      if (filteredBody) {
        delete outHeaders["transfer-encoding"];
        outHeaders["content-length"] = filteredBody.byteLength;
      }

      let responded = false;
      let upstreamRes: http.IncomingMessage | undefined;
      const releaseInFlightPull = isInboxPull ? pullSendAlignmentGuard.beginInboxPull(reg.agentId) : null;

      const upstreamReq = upstreamClient.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
          method,
          path: joinPath(upstream.pathname, rawUrl),
          headers: outHeaders,
          agent: upstreamAgent,
        },
        (res_) => {
          responded = true;
          upstreamRes = res_;
          const destroyResIfIncomplete = () => {
            releaseInFlightPull?.();
            if (!res_.complete) res.destroy();
          };
          res_.on("error", destroyResIfIncomplete);
          res_.on("close", destroyResIfIncomplete);

          if (
            (isInboxPull || isInboxAck)
            && res_.statusCode !== undefined
            && res_.statusCode >= 200
            && res_.statusCode < 300
          ) {
            const chunks: Buffer[] = [];
            res_.on("data", (chunk: Buffer) => chunks.push(chunk));
            res_.on("end", () => {
              const body = Buffer.concat(chunks);
              const contentEncoding = normalizeContentEncoding(res_.headers["content-encoding"]);
              let parsedJson: unknown;
              let jsonValid = false;
              if (contentEncoding === "identity") {
                try {
                  parsedJson = JSON.parse(body.toString("utf8"));
                  jsonValid = true;
                } catch {
                  jsonValid = false;
                }
              }
              if (jsonValid && parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
                if (isInboxPull && Array.isArray((parsedJson as { messages?: unknown }).messages)) {
                  const messages = (parsedJson as { messages: Message[] }).messages;
                  const rawAckCursors = (parsedJson as { ackCursors?: unknown }).ackCursors;
                  const ackCursors = Array.isArray(rawAckCursors)
                    ? rawAckCursors.filter((cursor): cursor is NonNullable<InboxPullResponse["ackCursors"]>[number] => (
                        Boolean(cursor)
                        && typeof cursor === "object"
                        && !Array.isArray(cursor)
                        && typeof (cursor as { channel?: unknown }).channel === "string"
                        && (cursor as { channel: string }).channel.length > 0
                        && typeof (cursor as { channelId?: unknown }).channelId === "string"
                        && (cursor as { channelId: string }).channelId.length > 0
                        && typeof (cursor as { seq?: unknown }).seq === "number"
                        && Number.isSafeInteger((cursor as { seq: number }).seq)
                        && (cursor as { seq: number }).seq > 0
                      ))
                    : undefined;
                  pullSendAlignmentGuard.recordInboxPull(reg.agentId, {
                    messages,
                    ackCursors,
                  });
                } else if (isInboxAck && Array.isArray((parsedJson as { applied?: unknown }).applied)) {
                  const applied = (parsedJson as { applied: unknown[] }).applied.filter((cursor): cursor is Cursor => (
                    Boolean(cursor)
                    && typeof cursor === "object"
                    && !Array.isArray(cursor)
                    && typeof (cursor as { channel?: unknown }).channel === "string"
                    && (cursor as { channel: string }).channel.length > 0
                    && typeof (cursor as { seq?: unknown }).seq === "number"
                    && Number.isSafeInteger((cursor as { seq: number }).seq)
                    && (cursor as { seq: number }).seq > 0
                  ));
                  pullSendAlignmentGuard.recordInboxAck(reg.agentId, {
                    applied,
                  });
                }
              }
              releaseInFlightPull?.();
              res.writeHead(res_.statusCode!, res_.headers);
              res.end(body);
              if (!shouldObserveInboxPull && !shouldObserveInboxAck) return;
              const runObservation = () => {
                if (contentEncoding !== "identity") {
                  if (shouldObserveInboxPull) {
                    reportInboxPullObservationError({
                      agentId: reg.agentId,
                      reason: "unexpected_content_encoding",
                      contentEncoding,
                    });
                  } else {
                    reportInboxAckObservationError({
                      agentId: reg.agentId,
                      reason: "unexpected_content_encoding",
                      contentEncoding,
                    });
                  }
                  return;
                }
                if (!jsonValid) {
                  if (shouldObserveInboxPull) {
                    reportInboxPullObservationError({ agentId: reg.agentId, reason: "invalid_json", contentEncoding });
                  } else {
                    reportInboxAckObservationError({ agentId: reg.agentId, reason: "invalid_json", contentEncoding });
                  }
                  return;
                }
                const parsed = parsedJson;
                if (shouldObserveInboxPull) {
                  if (
                    !parsed
                    || typeof parsed !== "object"
                    || Array.isArray(parsed)
                    || !Array.isArray((parsed as { messages?: unknown }).messages)
                  ) {
                    reportInboxPullObservationError({
                      agentId: reg.agentId,
                      reason: "invalid_inbox_shape",
                      contentEncoding,
                    });
                  } else {
                    const messages = (parsed as { messages: Message[] }).messages;
                    const rawAckCursors = (parsed as { ackCursors?: unknown }).ackCursors;
                    const ackCursors = Array.isArray(rawAckCursors)
                      ? rawAckCursors.filter((cursor): cursor is NonNullable<InboxPullResponse["ackCursors"]>[number] => (
                          Boolean(cursor)
                          && typeof cursor === "object"
                          && !Array.isArray(cursor)
                          && typeof (cursor as { channel?: unknown }).channel === "string"
                          && (cursor as { channel: string }).channel.length > 0
                          && typeof (cursor as { channelId?: unknown }).channelId === "string"
                          && (cursor as { channelId: string }).channelId.length > 0
                          && typeof (cursor as { seq?: unknown }).seq === "number"
                          && Number.isSafeInteger((cursor as { seq: number }).seq)
                          && (cursor as { seq: number }).seq > 0
                        ))
                      : undefined;
                    if (messages.length > 0) {
                      try {
                        if (ackCursors && ackCursors.length > 0) {
                          onPull!(reg.agentId, messages, inboxPullObservationToken, ackCursors);
                        } else {
                          onPull!(reg.agentId, messages, inboxPullObservationToken);
                        }
                      } catch {
                        reportInboxPullObservationError({
                          agentId: reg.agentId,
                          reason: "observer_failed",
                          contentEncoding,
                        });
                      }
                    }
                  }
                } else if (
                  !parsed
                  || typeof parsed !== "object"
                  || Array.isArray(parsed)
                  || !Array.isArray((parsed as { applied?: unknown }).applied)
                  || !(parsed as { applied: unknown[] }).applied.every((cursor) => (
                    Boolean(cursor)
                    && typeof cursor === "object"
                    && !Array.isArray(cursor)
                    && typeof (cursor as { channel?: unknown }).channel === "string"
                    && (cursor as { channel: string }).channel.length > 0
                    && typeof (cursor as { seq?: unknown }).seq === "number"
                    && Number.isSafeInteger((cursor as { seq: number }).seq)
                    && (cursor as { seq: number }).seq > 0
                  ))
                ) {
                  reportInboxAckObservationError({
                    agentId: reg.agentId,
                    reason: "invalid_ack_shape",
                    contentEncoding,
                  });
                } else {
                  const applied = (parsed as { applied: Cursor[] }).applied;
                  if (applied.length > 0) {
                    try {
                      onAck!(reg.agentId, applied, inboxAckObservationToken);
                    } catch {
                      reportInboxAckObservationError({
                        agentId: reg.agentId,
                        reason: "observer_failed",
                        contentEncoding,
                      });
                    }
                  }
                }
              };
              if (shouldObserveInboxPull) {
                const handle = setImmediate(() => {
                  pendingPullObservations.delete(handle);
                  runObservation();
                });
                pendingPullObservations.set(handle, runObservation);
              } else {
                runObservation();
              }
            });
            return;
          }
          releaseInFlightPull?.();

          if (
            captureSelfUpload
            && selfUploads
            && uploadReqChunks.length > 0
            && res_.statusCode !== undefined
            && res_.statusCode >= 200
            && res_.statusCode < 300
            && normalizeContentEncoding(res_.headers["content-encoding"]) === "identity"
          ) {
            const chunks: Buffer[] = [];
            res_.on("data", (chunk: Buffer) => chunks.push(chunk));
            res_.on("end", () => {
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
                      selfUploads.set(reg.agentId, parsed.id, extracted);
                    }
                  }
                } catch {
                  // Best-effort cache population — never disrupt upload response.
                } finally {
                  uploadReqChunks.length = 0;
                }
                if (!res.destroyed && !res.writableEnded) {
                  res.writeHead(res_.statusCode!, res_.headers);
                  res.end(body);
                }
              })();
            });
            return;
          }

          pipeJsonResponse(res_, res, {
            transforms: responseTransforms,
            headerTransforms: responseHeaderTransforms,
          });
        },
      );

      upstreamReq.on("error", (err) => {
        releaseInFlightPull?.();
        if (responded) return;
        responded = true;
        writeJson(res, 502, { error: `upstream error: ${err.message}`, code: "upstream_error" });
      });

      const upstreamTimeoutMs = resolveUpstreamTimeoutMs(matched, requestUrl, options.upstreamTimeoutMs);
      upstreamReq.setTimeout(upstreamTimeoutMs, () => {
        releaseInFlightPull?.();
        upstreamReq.destroy();
        upstreamRes?.destroy();
        if (responded) {
          res.destroy();
          return;
        }
        responded = true;
        writeJson(res, 504, {
          error: `upstream request timed out after ${upstreamTimeoutMs}ms`,
          code: "upstream_timeout",
        });
      });

      res.on("close", () => {
        releaseInFlightPull?.();
        if (!res.writableEnded) {
          upstreamReq.destroy();
          upstreamRes?.destroy();
        }
      });

      if (filteredBody) {
        upstreamReq.end(filteredBody);
      } else {
        if (captureSelfUpload) {
          req.on("data", (chunk: Buffer) => {
            if (!captureSelfUpload) return;
            uploadCapturedBytes += chunk.byteLength;
            if (uploadCapturedBytes > maxUploadCaptureBytes) {
              captureSelfUpload = false;
              uploadReqChunks.length = 0;
            } else {
              uploadReqChunks.push(Buffer.from(chunk));
            }
          });
        }
        req.pipe(upstreamReq);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);
  const url = `http://${host}:${port}`;

  const fetchUpstream = (pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse> => {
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

  return {
    url,
    port,
    fetchUpstream,
    close: () =>
      new Promise<void>((resolve) => {
        for (const [handle, runObservation] of [...pendingPullObservations]) {
          clearImmediate(handle);
          pendingPullObservations.delete(handle);
          runObservation();
        }
        selfUploads?.clear();
        upstreamAgent.destroy();
        server.close(() => resolve());
      }),
  };
}

function joinPath(basePath: string, reqUrl: string): string {
  const base = basePath.replace(/\/+$/, "");
  const reqPath = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  return (base + reqPath) || "/";
}

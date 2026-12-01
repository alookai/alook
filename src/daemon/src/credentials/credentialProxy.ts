import { LOCAL_MEMORY_COMMIT_PATH } from "../memory/commit.js";
import { handleLocalMemoryCommit, type LocalCommitResult } from "../memory/proxy.js";
import { resolveProxyCapability, resolveProxyRoute } from "./route-policy.js";
/**
 * Credential proxy — zero-trust credential isolation for spawned agents.
 *
 * THE PROBLEM. A runtime child process (Claude, Codex, …) needs *some* credential
 * to call back to the server ("I am agent X, send this message"). The naive way is
 * to hand the child the real API key in an env var — but then the agent process
 * (and any code/tool it runs) can read the real key, use it for anything, can't be
 * scoped down, and a leak forces a key rotation. So `cliTransport` does NOT do
 * that: it requires this proxy and gives the child only a voucher.
 *
 * THE FIX (vouchers, not cash). The host never gives the child the real key.
 * Instead:
 *
 *   1. A local HTTP proxy listens on `127.0.0.1:<port>` (loopback only).
 *   2. For each agent launch, the broker mints a short-lived **voucher** —
 *      `vch_` + random — written to a per-launch 0600 file, BOUND to that agent's
 *      tier-2 **runner key**. The child is given the proxy URL, the voucher file
 *      path, and its capability set. **No real key ever enters the child's env.**
 *   3. The child's CLI calls the proxy with `Authorization: Bearer vch_…`.
 *   4. The proxy validates the voucher, then **swaps the header for that voucher's
 *      runner key** (`Authorization: Bearer <reg.runnerKey>`), stamps identity/
 *      capability headers (`X-Agent-Id`, `X-Client`, `X-Agent-Active-Capabilities`),
 *      and forwards to the host-supplied upstream.
 *
 * Three-tier model: machine master key → per-agent **runner key** (tier 2, minted
 * by the server's enrollment from the daemon's machine key) → `vch_` voucher
 * (tier 3, this broker). The broker stores the runner key PER VOUCHER (not one
 * global key), so each agent's voucher swaps to ITS OWN runner key.
 *
 * What that buys: credential isolation (the agent only ever holds a voucher),
 * capability scoping (the proxy can reject endpoints outside the voucher's caps),
 * and revocability (vouchers are per-launch and individually revocable; rotating
 * a leaked voucher never touches a real key).
 *
 * HOST-NEUTRAL. This module hardcodes no platform. The runner key (per `mint`),
 * the upstream base URL, the voucher prefix, and the header names all come from
 * the host via `mint(...)` / `CredentialBrokerConfig`. The defaults are generic
 * (`vch_`, `X-Agent-*`); an Alook deployment passes its own.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { URL } from "url";
import { formatRef, parseRef, type Cursor, type ExternalSendResponse, type InboxPullResponse, type Message } from "../server/contract.js";
import { parseNameAndTag } from "@alook/shared/lib/discriminator";
import { LOCAL_PII_PATH, handleLocalPii, filterPiiRequest, filterPiiExternalSendRequest, forwardPiiSendResponse, writePiiError, type PiiProxy } from "../pii/proxy.js";
import { LOCAL_REMIND_AFTER_HEADER, LOCAL_REMINDER_CLEARED_HEADER } from "../cli/proxyServerApi.js";

export const LOCAL_MESSAGE_REMINDER_PATH = "/__alook/local/message-reminder";
const LOCAL_MESSAGE_REMINDER_BODY_MAX_BYTES = 4 * 1024;
const LOCAL_MESSAGE_REMINDER_MIN_MS = 60_000;
const LOCAL_MESSAGE_REMINDER_MAX_MS = 24 * 60 * 60_000;
const DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS = 180_000;
const DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS = 15_000;
const DEFAULT_UPSTREAM_MAX_SOCKETS = 32;
const DEFAULT_UPSTREAM_MAX_FREE_SOCKETS = 8;

export interface LocalExternalSendAttachment {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  size: number;
}

export interface LocalMessageReminderArmInput {
  agentId: string;
  channel: string;
  sentSeq: number;
  remindAfterMs: number;
}

export type LocalMessageReminderArmResult =
  | { armed: true; dueAt: number }
  | { armed: false; reason: string };

/** A capability token gating which actions a voucher may perform. */
export type Capability = string;

/** Header names the proxy stamps onto the upstream request. Host-overridable. */
export interface ProxyHeaderNames {
  /** Carries the agent id the voucher belongs to. */
  agentId: string;
  /** Marks the request as coming through the CLI/proxy path. */
  client: string;
  /** Comma-joined capability set the upstream may enforce against. */
  capabilities: string;
}

const DEFAULT_HEADER_NAMES: ProxyHeaderNames = {
  agentId: "X-Agent-Id",
  client: "X-Client",
  capabilities: "X-Agent-Active-Capabilities",
};

export interface CredentialBrokerConfig {
  /** Upstream base URL the proxy forwards to, e.g. "https://api.example.com". */
  upstreamBaseUrl: string;
  /** Value stamped into the `client` header (default "cli"). */
  clientLabel?: string;
  /** Voucher string prefix (default "vch_"). */
  voucherPrefix?: string;
  /** Override the stamped header names (default generic `X-Agent-*`). */
  headerNames?: ProxyHeaderNames;
  /**
   * Directory under which per-launch voucher files are written. Each launch gets
   * `<dir>/<agentId>/<launchId>.token` (0600). Defaults to the OS temp dir.
   */
  voucherDir?: string;
}

/** A minted voucher and where its file lives. */
export interface VoucherRegistration {
  voucher: string;
  agentId: string;
  launchId: string;
  capabilities: Capability[];
  /** Absolute path to the 0600 file holding the voucher string. */
  voucherFile: string;
}

interface InternalRegistration {
  agentId: string;
  launchId: string;
  capabilities: Set<Capability>;
  voucherFile: string;
  /**
   * The per-agent runner credential the proxy swaps IN for THIS voucher. In the
   * three-tier model (machine master key → per-agent runner key → voucher) this
   * is tier 2 — minted by the server's enrollment from the daemon's machine key.
   * Stored per-voucher (not one global key) so each agent's voucher swaps to its
   * OWN runner key.
   */
  runnerKey: string;
}

/** Result of validating an inbound proxy request's voucher + capability. */
export type VoucherCheck =
  | { ok: true; reg: InternalRegistration }
  | { ok: false; status: number; code: string; error: string };

function randomVoucher(prefix: string): string {
  return prefix + crypto.randomBytes(32).toString("base64url");
}

function sanitizeIdSegment(id: string): string {
  // Keep filenames safe across platforms; collapse anything unusual to "_".
  return id.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

/**
 * Mints, tracks, and revokes per-launch vouchers, and answers voucher/capability
 * checks for the proxy. Pure in-memory + 0600 voucher files; holds the real key
 * only in its own closure, never writes it to disk or env.
 */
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

  /**
   * Mint a voucher for one agent launch, bound to that agent's `runnerKey` (the
   * tier-2 per-agent credential the server's enrollment minted from the daemon's
   * machine key). Writes a 0600 file holding the voucher string and returns the
   * registration (including the file path to inject as a `*_PROXY_TOKEN_FILE`
   * env var). The proxy later swaps THIS voucher for THIS `runnerKey`.
   */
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

  /** Revoke a single voucher (e.g. when its launch ends). Removes the file too. */
  revoke(voucher: string): boolean {
    const reg = this.registrations.get(voucher);
    if (!reg) return false;
    this.registrations.delete(voucher);
    try {
      fs.rmSync(reg.voucherFile, { force: true });
    } catch {

    }
    return true;
  }

  /** Revoke every voucher minted for an agent (e.g. agent shutdown). */
  revokeAgent(agentId: string): number {
    let n = 0;
    for (const [voucher, reg] of this.registrations) {
      if (reg.agentId === agentId && this.revoke(voucher)) n++;
    }
    return n;
  }

  /** Number of live vouchers (for tests / introspection). */
  get size(): number {
    return this.registrations.size;
  }

  /**
   * Validate the `Authorization` header of an inbound proxy request and, if a
   * `requiredCapability` is given, that the voucher carries it.
   */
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

/**
 * Map an inbound request path to the capability it requires, so the proxy can
 * enforce scoping. Host-overridable; the default maps the common Alook endpoints.
 * Returns `undefined` when a path needs no specific capability.
 */
export type CapabilityResolver = (method: string, pathname: string) => Capability | undefined;

export const DEFAULT_CAPABILITY_RESOLVER: CapabilityResolver = resolveProxyCapability;

/** Default cap on how long a forwarded upstream request may stay open. */
const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;

export interface ProxySendTarget {
  channel?: string;
  channelId?: string;
}

export interface CredentialProxyOptions {
  onMemoryCommit?: (identity: { agentId: string; launchId: string }, input: { log: string; reset: boolean }) => LocalCommitResult;
  onMemoryCommitResetError?: (agentId: string, error: unknown) => void;
  pii?: PiiProxy;
  /** Bind host (default loopback). Keep it loopback in production. */
  host?: string;
  /** Port (default 0 ⇒ OS picks a free port). */
  port?: number;
  /** Path → capability mapping for scoping. Default `DEFAULT_CAPABILITY_RESOLVER`. */
  capabilityResolver?: CapabilityResolver;
  /**
   * Called after a successful inboxPull response is validated and before it is
   * forwarded back to the agent.
   * The proxy knows the agentId (from voucher) and can parse the response body to
   * surface the pulled messages — used by the daemon to write timeline entries
   * regardless of whether the agent is an in-process stub or a real subprocess.
   */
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
  /**
   * Called once per successfully-authorized upstream proxy request, BEFORE the
   * upstream is dispatched. Fires only on `verdict.ok === true` — never on
   * failed/expired-voucher attempts (those short-circuit with a 401/403 and
   * MUST NOT be surfaced as bot activity). Purely observational: the daemon
   * uses this to emit a `cli_invocation` bot audit event derived from the
   * pathname. Property mutations may carry a validated type from the request
   * query; community message sends may carry their target channel ref/id for
   * scoped typing-stop bookkeeping.
   */
  onProxyRequest?: (
    agentId: string,
    method: string,
    pathname: string,
    metadata?: { propertyType: "emoji" | "tag" | "mark" },
    operation?: string | null,
    sendTarget?: ProxySendTarget,
  ) => void;
  /** Consume an authenticated reminder arm request locally; never forwarded. */
  onMessageReminderArm?: (
    input: LocalMessageReminderArmInput,
  ) => LocalMessageReminderArmResult | Promise<LocalMessageReminderArmResult>;
  /** O(1) in-memory check whether the agent currently holds any armed reminder. */
  hasActiveMessageReminder?: (agentId: string) => boolean;
  /** Handle local daemon-hosted IM replies (e.g. WeChat `ext_wx_*`) without leaking tokens to cloud. */
  onLocalExternalSend?: (input: {
    agentId: string;
    externalRef: string;
    text: string;
    attachments?: LocalExternalSendAttachment[];
  }) => Promise<
    | { ok: true; response: ExternalSendResponse }
    | { ok: false; status: number; error: string }
  >;
  /**
   * Max time (ms) a forwarded upstream request may stay open before the proxy
   * gives up on it. Without this, a slow/hung upstream (or an agent that
   * abandons its own request early) leaks the outbound connection FOREVER —
   * there is nothing else in this handler that ever times it out. Enough of
   * these piling up exhausts the daemon process's fds/sockets, at which point
   * the proxy can't accept ANY new local connection — surfacing to every
   * agent's CLI as a raw `fetch failed`, daemon-wide, until old leaked
   * connections eventually get reclaimed. Default 20s.
   */
  upstreamTimeoutMs?: number;
  /**
   * Idle timeout (ms) for pooled keep-alive sockets to upstream. Node 22's
   * default global agent tears down idle sockets after 5s, forcing a fresh
   * TCP+TLS handshake on almost every bot turn. Default 180s (3m).
   */
  upstreamKeepAliveTimeoutMs?: number;
  /**
   * Optional pre-forward hook executed after voucher authorization and before
   * dispatching upstream. Used by the daemon to wait briefly for any in-flight
   * background inbox ack before forwarding `message send` / `inbox pull`.
   */
  beforeForwardRequest?: (agentId: string, method: string, pathname: string) => Promise<void> | void;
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
  /**
   * Perform an HTTP request directly against the broker's upstream using the
   * proxy's dedicated keep-alive socket pool so daemon-originated JIT inbox
   * pulls and background acks share the same warm TLS connections as CLI calls.
   */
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

async function fetchUpstreamAttachmentForLocalIm(
  broker: CredentialBroker,
  reg: InternalRegistration,
  attachmentId: string,
): Promise<
  | { ok: true; attachment: LocalExternalSendAttachment }
  | { ok: false; status: number; error: string }
> {
  const MAX_BYTES = 25 * 1024 * 1024;
  const url = `${broker.upstreamBaseUrl}/api/community/channels/resolve/attachments/${encodeURIComponent(attachmentId)}`;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${reg.runnerKey}`,
        [broker.headerNames.agentId]: reg.agentId,
        [broker.headerNames.client]: broker.clientLabel,
        [broker.headerNames.capabilities]: [...reg.capabilities].join(","),
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status === 404 ? 404 : 502,
        error: `Attachment unavailable (${attachmentId}: HTTP ${res.status})`,
      };
    }
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      return { ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` };
    }
    let bytes: Uint8Array;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (total === 0) {
        return { ok: false, status: 413, error: `Attachment size invalid (${attachmentId})` };
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) {
        return { ok: false, status: 413, error: `Attachment size invalid (${attachmentId})` };
      }
    }
    return {
      ok: true,
      attachment: {
        bytes,
        filename: decodeAttachmentHeaderFilename(res.headers.get("x-alook-filename"), attachmentId),
        contentType: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]?.trim() || "application/octet-stream",
        size: bytes.byteLength,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "Failed to fetch attachment for local IM send",
    };
  }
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

function isCanonicalChannelScope(channel: string): boolean {
  try {
    const parsed = parseRef(channel);
    if (!parsed.channel || parsed.seq !== undefined) return false;
    if (parsed.threadRootSeq !== undefined && (!Number.isSafeInteger(parsed.threadRootSeq) || parsed.threadRootSeq < 1)) {
      return false;
    }
    const handle = parseNameAndTag(parsed.server === ".dm" ? parsed.channel : parsed.server);
    if (!handle || `${handle.name}#${handle.discriminator}` !== (parsed.server === ".dm" ? parsed.channel : parsed.server)) {
      return false;
    }
    return formatRef(parsed) === channel;
  } catch {
    return false;
  }
}

function parseLocalMessageReminderBody(body: Buffer, agentId: string): LocalMessageReminderArmInput | null {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "channel,remindAfterMs,sentSeq") return null;
  if (typeof record.channel !== "string" || !isCanonicalChannelScope(record.channel)) return null;
  if (!Number.isSafeInteger(record.sentSeq) || (record.sentSeq as number) < 1) return null;
  if (
    !Number.isSafeInteger(record.remindAfterMs) ||
    ((record.remindAfterMs as number) !== 0 &&
      (record.remindAfterMs as number) < LOCAL_MESSAGE_REMINDER_MIN_MS) ||
    (record.remindAfterMs as number) > LOCAL_MESSAGE_REMINDER_MAX_MS
  ) return null;
  return {
    agentId,
    channel: record.channel,
    sentSeq: record.sentSeq as number,
    remindAfterMs: record.remindAfterMs as number,
  };
}

async function handleLocalMessageReminder(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string,
  onArm: NonNullable<CredentialProxyOptions["onMessageReminderArm"]> | undefined,
): Promise<void> {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    writeJson(res, 415, { error: "content-type must be application/json", code: "unsupported_media_type" });
    req.resume();
    return;
  }
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (!Number.isFinite(declaredLength) || declaredLength > LOCAL_MESSAGE_REMINDER_BODY_MAX_BYTES) {
    writeJson(res, 413, { error: "request body too large", code: "body_too_large" });
    req.resume();
    return;
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooLarge = false;
  await new Promise<void>((resolve) => {
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > LOCAL_MESSAGE_REMINDER_BODY_MAX_BYTES) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", resolve);
    req.on("error", resolve);
  });
  if (tooLarge) {
    writeJson(res, 413, { error: "request body too large", code: "body_too_large" });
    return;
  }
  const input = parseLocalMessageReminderBody(Buffer.concat(chunks), agentId);
  if (!input) {
    writeJson(res, 400, { error: "invalid local message reminder request", code: "invalid_request" });
    return;
  }
  if (!onArm) {
    writeJson(res, 503, { error: "local message reminder unavailable", code: "reminder_unavailable" });
    return;
  }
  try {
    writeJson(res, 200, await onArm(input));
  } catch {
    writeJson(res, 500, { error: "local message reminder failed", code: "reminder_failed" });
  }
}

/**
 * Start the local credential proxy. It validates the inbound voucher against the
 * broker, swaps in the real key, stamps identity/capability headers, and forwards
 * the request to the broker's upstream. Returns the bound URL (with the real port
 * when `port: 0` was used) and a `close()`.
 */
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

  const onPull = options.onInboxPullResponse;
  const onAck = options.onInboxAckResponse;
  const onProxyRequest = options.onProxyRequest;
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

  const server = http.createServer((req, res) => {
    void (async () => {
    const requestUrl = new URL(req.url ?? "/", "http://placeholder");
    const pathname = requestUrl.pathname;
    if (pathname === LOCAL_MEMORY_COMMIT_PATH) {
      if (req.method !== "POST" || req.url !== LOCAL_MEMORY_COMMIT_PATH) {
        writeJson(res, 405, { error: "method not allowed" }); req.resume(); return;
      }
      const verdict = broker.check(req.headers["authorization"], "send");
      if (!verdict.ok) { writeJson(res, verdict.status, { error: verdict.error, code: verdict.code }); req.resume(); return; }
      await handleLocalMemoryCommit(req, res, verdict.reg, options.onMemoryCommit, options.onMemoryCommitResetError);
      return;
    }
    if (pathname === LOCAL_PII_PATH && (req.method === "GET" || req.method === "POST")) {
      const localVerdict = broker.check(req.headers["authorization"], req.method === "GET" ? "read" : "send");
      if (!localVerdict.ok) { writeJson(res, localVerdict.status, { error: localVerdict.error, code: localVerdict.code }); req.resume(); return; }
      await handleLocalPii(req, res, localVerdict.reg.agentId, options.pii);
      return;
    }
    if (pathname.startsWith("/__alook/local/")) {
      if (req.url !== LOCAL_MESSAGE_REMINDER_PATH) {
        writeJson(res, 404, { error: "unknown local route", code: "not_found" });
        req.resume();
        return;
      }
      if (req.method !== "PUT") {
        writeJson(res, 405, { error: "method not allowed", code: "method_not_allowed" });
        req.resume();
        return;
      }
      // This local-only endpoint deliberately bypasses the generic resolver:
      // its send capability check must stay explicit and cannot regress to
      // resolver(undefined) if the path catalog changes.
      const localVerdict = broker.check(req.headers["authorization"], "send");
      if (!localVerdict.ok) {
        writeJson(res, localVerdict.status, { error: localVerdict.error, code: localVerdict.code });
        req.resume();
        return;
      }
      void handleLocalMessageReminder(
        req,
        res,
        localVerdict.reg.agentId,
        options.onMessageReminderArm,
      );
      return;
    }
    const route = resolveProxyRoute(pathname, req.method ?? "GET", req.url ?? pathname);
    const requiredCap = resolveCap ? resolveCap(req.method ?? "GET", pathname) : route.capability;
    const verdict = broker.check(req.headers["authorization"], requiredCap);

    if (!verdict.ok) {
      res.writeHead(verdict.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: verdict.error, code: verdict.code }));
      // Drain the request body so the socket can close cleanly.
      req.resume();
      return;
    }

    // Bot traffic has one canonical REST namespace. The deleted flat
    // `/api/<verb>` surface must fail at this boundary rather than reaching an
    // upstream that might accidentally grow a matching route later.
    if (pathname.startsWith("/api/community/machines") && !(
      (req.method === "GET" && /^\/api\/community\/machines(?:\/[^/]+(?:\/models)?)?$/.test(pathname))
      || (req.method === "POST" && /^\/api\/community\/machines\/[^/]+\/discover-models$/.test(pathname))
    )) {
      writeJson(res, 403, { error: "Machine management is not available to bots", code: "forbidden" });
      return;
    }
    if (pathname === "/api" || (pathname.startsWith("/api/") && !route.canonicalCommunityDoor)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown API route", code: "not_found" }));
      req.resume();
      return;
    }

    if (/^\/api\/community\/bots\/me\/nap(?:\/|$)/.test(pathname)) {
      writeJson(res, 410, { error: "nap was removed; use local commit to record a memory review", code: "command_removed" });
      req.resume();
      return;
    }
    const reg = verdict.reg;
    if (/^\/api\/community\/bots\/[^/]+\/pii\/?$/.test(pathname)) {
      writeJson(res, 403, { error: "PII management requires a human owner session", code: "forbidden" });
      req.resume();
      return;
    }
    let filteredBody: Buffer | undefined;
    let filteredSendChannel: string | undefined;
    let piiTriggeredFilters: { id: string; name: string }[] = [];
    if (route.externalSend) {
      let extFiltered: Awaited<ReturnType<typeof filterPiiExternalSendRequest>>;
      try {
        extFiltered = await filterPiiExternalSendRequest(req, reg.agentId, options.pii);
        filteredBody = extFiltered.body;
        piiTriggeredFilters = extFiltered.triggeredFilters;
      } catch (error) {
        writePiiError(res, error);
        return;
      }
      if (res.destroyed) return;
      if (extFiltered.externalRef.startsWith("ext_wx_")) {
        if (onProxyRequest) {
          try {
            onProxyRequest(reg.agentId, req.method ?? "POST", pathname, route.propertyMetadata, route.auditOperation);
          } catch {
            // observational callback
          }
        }
        if (!options.onLocalExternalSend) {
          writeJson(res, 503, { error: "WeChat IM connector unavailable", code: "im_unavailable" });
          return;
        }
        try {
          const resolvedAttachments: LocalExternalSendAttachment[] = [];
          for (const attachmentId of extFiltered.attachments) {
            const fetched = await fetchUpstreamAttachmentForLocalIm(broker, reg, attachmentId);
            if (!fetched.ok) {
              writeJson(res, fetched.status, { error: fetched.error });
              return;
            }
            resolvedAttachments.push(fetched.attachment);
          }
          const localResult = await options.onLocalExternalSend({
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
    } else if (options.pii && route.filterPiiSend) {
      try {
        const filtered = await filterPiiRequest(req, reg.agentId, options.pii);
        filteredBody = filtered.body;
        filteredSendChannel = filtered.channel;
        piiTriggeredFilters = filtered.triggeredFilters;
      }
      catch (error) { writePiiError(res, error); return; }
      if (res.destroyed) return;
    }
    let sendTarget: ProxySendTarget | undefined;
    if (route.filterPiiSend) {
      const pathMatch = /^\/api\/community\/channels\/([^/]+)\/messages\/?$/.exec(pathname);
      let pathChannelId: string | undefined;
      if (pathMatch?.[1] && pathMatch[1] !== "resolve") {
        try {
          pathChannelId = decodeURIComponent(pathMatch[1]);
        } catch {
          pathChannelId = pathMatch[1];
        }
      }
      if (filteredSendChannel || pathChannelId) {
        sendTarget = {
          ...(filteredSendChannel ? { channel: filteredSendChannel } : {}),
          ...(pathChannelId ? { channelId: pathChannelId } : {}),
        };
      }
    }
    const isInboxPull = route.inboxObservation === "pull";
    const isInboxAck = route.inboxObservation === "ack";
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

    if (onProxyRequest) {
      try {
        const method = req.method ?? "GET";
        if (sendTarget) {
          onProxyRequest(reg.agentId, method, pathname, route.propertyMetadata, route.auditOperation, sendTarget);
        } else {
          onProxyRequest(reg.agentId, method, pathname, route.propertyMetadata, route.auditOperation);
        }
      } catch {
        // observational callback — never disrupt the proxy.
      }
    }

    if (options.beforeForwardRequest) {
      try {
        await options.beforeForwardRequest(reg.agentId, req.method ?? "GET", pathname);
      } catch {
        // Pre-forward synchronization is best-effort; never fail-closed a proxy request.
      }
      if (res.destroyed) return;
    }

    // Build the upstream request: same method/path, this voucher's per-agent
    // runner key swapped in, identity + capability headers stamped, hop-specific
    // headers stripped.
    const outHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    delete outHeaders["authorization"];
    delete outHeaders["host"];
    delete outHeaders["connection"];
    delete outHeaders["keep-alive"];
    delete outHeaders[LOCAL_REMIND_AFTER_HEADER];
    outHeaders["authorization"] = `Bearer ${reg.runnerKey}`;
    outHeaders[broker.headerNames.agentId.toLowerCase()] = reg.agentId;
    outHeaders[broker.headerNames.client.toLowerCase()] = broker.clientLabel;
    outHeaders[broker.headerNames.capabilities.toLowerCase()] = [...reg.capabilities].join(",");
    const wantsZeroReminderClear = Boolean(
      route.filterPiiSend
      && req.headers[LOCAL_REMIND_AFTER_HEADER] === "0"
      && options.onMessageReminderArm,
    );
    const needsActiveReminderInspection = Boolean(
      wantsZeroReminderClear
      && (options.hasActiveMessageReminder ? options.hasActiveMessageReminder(reg.agentId) : true),
    );
    if (isInboxPull || isInboxAck || needsActiveReminderInspection) outHeaders["accept-encoding"] = "identity";
    if (filteredBody) {
      delete outHeaders["transfer-encoding"];
      outHeaders["content-length"] = filteredBody.byteLength;
    }

    // `responded` guards only against writing a second response to the
    // DOWNSTREAM client (writeHead/end can't fire twice) — it does NOT gate
    // upstream socket cleanup. Those are two separate concerns: headers can
    // arrive from upstream (responded=true) while the body is still
    // streaming, and a stall or client disconnect at that point is just as
    // much of a leak as one before headers ever arrived. `upstreamRes` is
    // tracked so close/timeout can destroy it too once it exists — an
    // in-flight `.pipe(res)` doesn't end `res` on a non-graceful destroy.
    let responded = false;
    if (piiTriggeredFilters.length) outHeaders["accept-encoding"] = "identity";
    let upstreamRes: http.IncomingMessage | undefined;

    const upstreamReq = upstreamClient.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
        method: req.method,
        path: joinPath(upstream.pathname, req.url ?? "/"),
        headers: outHeaders,
        agent: upstreamAgent,
      },
      (res_) => {
        responded = true;
        upstreamRes = res_;
        // `.pipe()` does NOT forward source errors to the destination, and a
        // hard upstream reset/crash mid-body (unlike a mere stall) fires
        // 'error'/'close' on `res_` immediately rather than waiting for the
        // idle timer above — without this, `res` would hang forever on a
        // reset exactly like it would on a stall. `res_.complete` is set by
        // Node once `'end'` has actually fired, so this is a no-op on the
        // normal successful-completion path.
        const destroyResIfIncomplete = () => {
          if (!res_.complete) res.destroy();
        };
        res_.on("error", destroyResIfIncomplete);
        res_.on("close", destroyResIfIncomplete);
        if (
          (shouldObserveInboxPull || shouldObserveInboxAck)
          && res_.statusCode !== undefined
          && res_.statusCode >= 200
          && res_.statusCode < 300
        ) {
          // Buffer observed inbox responses, flush the HTTP response to the CLI first,
          // and run pull observation off the response critical path.
          const chunks: Buffer[] = [];
          res_.on("data", (chunk: Buffer) => chunks.push(chunk));
          res_.on("end", () => {
            const body = Buffer.concat(chunks);
            const contentEncoding = normalizeContentEncoding(res_.headers["content-encoding"]);
            res.writeHead(res_.statusCode!, res_.headers);
            res.end(body);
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
              let parsed: unknown;
              try {
                parsed = JSON.parse(body.toString("utf8"));
              } catch {
                if (shouldObserveInboxPull) {
                  reportInboxPullObservationError({ agentId: reg.agentId, reason: "invalid_json", contentEncoding });
                } else {
                  reportInboxAckObservationError({ agentId: reg.agentId, reason: "invalid_json", contentEncoding });
                }
                return;
              }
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
        } else if (
          needsActiveReminderInspection
          && res_.statusCode !== undefined
          && res_.statusCode >= 200
          && res_.statusCode < 300
          && normalizeContentEncoding(res_.headers["content-encoding"]) === "identity"
        ) {
          const chunks: Buffer[] = [];
          let bytes = 0;
          let streaming = false;
          const writeChunk = (chunk: Buffer) => {
            if (!res.write(chunk)) {
              res_.pause();
              res.once("drain", () => res_.resume());
            }
          };
          res_.on("data", (chunk: Buffer) => {
            if (streaming) { writeChunk(chunk); return; }
            chunks.push(Buffer.from(chunk));
            bytes += chunk.byteLength;
            if (bytes > 64 * 1024) {
              streaming = true;
              res.writeHead(res_.statusCode ?? 502, res_.headers);
              chunks.forEach(writeChunk);
              chunks.length = 0;
            }
          });
          res_.on("end", () => {
            void (async () => {
              if (streaming) { res.end(); return; }
              const body = Buffer.concat(chunks);
              let output = body;
              let cleared = false;
              try {
                const value: unknown = JSON.parse(body.toString("utf8"));
                if (
                  value
                  && typeof value === "object"
                  && !Array.isArray(value)
                  && (value as { state?: unknown }).state === "sent"
                  && (value as { message?: unknown }).message
                  && typeof (value as { message: unknown }).message === "object"
                ) {
                  const message = (value as { message: { channel?: unknown; seq?: unknown } }).message;
                  if (typeof message.channel === "string" && typeof message.seq === "string") {
                    const seqText = message.seq.replace(/^#/, "");
                    const sentSeq = Number(seqText);
                    if (/^\d+$/.test(seqText) && Number.isSafeInteger(sentSeq) && sentSeq >= 1 && isCanonicalChannelScope(message.channel)) {
                      try {
                        await options.onMessageReminderArm!({
                          agentId: reg.agentId,
                          channel: message.channel,
                          sentSeq,
                          remindAfterMs: 0,
                        });
                        cleared = true;
                      } catch {
                        cleared = false;
                      }
                    }
                    if (piiTriggeredFilters.length) {
                      output = Buffer.from(JSON.stringify({ ...value, pii: { triggeredFilters: piiTriggeredFilters } }));
                    }
                  }
                }
              } catch {}
              const headers: http.OutgoingHttpHeaders = { ...res_.headers };
              if (cleared) headers[LOCAL_REMINDER_CLEARED_HEADER] = "1";
              if (output !== body) {
                delete headers["transfer-encoding"];
                delete headers.etag;
                headers["content-length"] = String(output.byteLength);
              }
              res.writeHead(res_.statusCode ?? 502, headers);
              res.end(output);
            })();
          });
        } else if (piiTriggeredFilters.length && res_.statusCode !== undefined && res_.statusCode >= 200 && res_.statusCode < 300
          && normalizeContentEncoding(res_.headers["content-encoding"]) === "identity") {
          if (wantsZeroReminderClear && !needsActiveReminderInspection) {
            res_.headers[LOCAL_REMINDER_CLEARED_HEADER] = "1";
          }
          forwardPiiSendResponse(res_, res, piiTriggeredFilters);
        } else {
          const downstreamHeaders: http.OutgoingHttpHeaders = (
            wantsZeroReminderClear
            && !needsActiveReminderInspection
            && res_.statusCode !== undefined
            && res_.statusCode >= 200
            && res_.statusCode < 300
          )
            ? { ...res_.headers, [LOCAL_REMINDER_CLEARED_HEADER]: "1" }
            : res_.headers;
          res.writeHead(res_.statusCode ?? 502, downstreamHeaders);
          res_.pipe(res);
        }
      },
    );
    upstreamReq.on("error", (err) => {
      if (responded) return;
      responded = true;
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `upstream error: ${err.message}`, code: "upstream_error" }));
    });
    // Without a timeout, a slow/hung upstream (or one that stalls mid-body
    // after headers) leaks this outbound connection forever — nothing else
    // here ever destroys it. Enough of these pile up and the daemon can't
    // accept ANY new local connection (see module doc comment) — this is the
    // actual fix, not just cosmetic. `setTimeout` is a socket-idle timeout,
    // so it keeps firing across the whole exchange, not just while waiting
    // for headers — always destroy, but only write a 504 if we haven't
    // already committed to a response.
    const waitingForModels = route.modelDiscovery && requestUrl.searchParams.get("wait") === "1";
    const upstreamTimeoutMs = options.upstreamTimeoutMs ?? (waitingForModels ? 55_000 : DEFAULT_UPSTREAM_TIMEOUT_MS);
    upstreamReq.setTimeout(upstreamTimeoutMs, () => {
      upstreamReq.destroy();
      upstreamRes?.destroy();
      if (responded) {
        // Headers already went out (e.g. `res_.pipe(res)` is mid-flight and
        // stalled, or the inboxPull buffering never saw an `'end'`) — we
        // can't writeHead/end a response that's already started, but `res`
        // would otherwise hang on the destroyed source forever (destroying
        // `upstreamReq`/`upstreamRes` does NOT auto-end a stream piped FROM
        // them). `res.destroy()` is safe/idempotent, so unblock the agent's
        // own client the same way a downstream disconnect would.
        res.destroy();
        return;
      }
      responded = true;
      res.writeHead(504, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `upstream request timed out after ${upstreamTimeoutMs}ms`, code: "upstream_timeout" }));
    });
    // If the agent gives up (its own fetch aborts/times out) at ANY point —
    // before upstream responds, or mid-body after it started — stop pumping
    // into/from a request nobody's waiting on anymore. `.destroy()` on an
    // already-finished request/response is a safe no-op, so this can fire
    // unconditionally on every close, including the normal success path.
    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        upstreamRes?.destroy();
      }
    });
    if (filteredBody) upstreamReq.end(filteredBody);
    else req.pipe(upstreamReq);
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
        upstreamAgent.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Join an upstream base path with an incoming request path, avoiding `//`. */
function joinPath(basePath: string, reqUrl: string): string {
  const base = basePath.replace(/\/+$/, "");
  const reqPath = reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`;
  return (base + reqPath) || "/";
}

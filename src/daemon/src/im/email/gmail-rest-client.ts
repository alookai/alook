import http from "node:http";
import type net from "node:net";
import { createEmailFencedError } from "./email-protocol.js";
import { isTransientGmail403, parseRetryAfterMs } from "./gmail-poll-policy.js";
import { IMAP_MAX_LITERAL_BYTES } from "./imap-client.js";
import { connectTlsWithSystemProxy, type ConnectTlsOptions } from "./proxy-tunnel.js";

const SMALL_MAX = 64 * 1024;
const MEDIUM_MAX = 2 * 1024 * 1024;
const RAW_MAX = Math.ceil((IMAP_MAX_LITERAL_BYTES * 4) / 3) + SMALL_MAX;
const METADATA_HEADERS = [
  "From", "To", "Cc", "Reply-To", "Subject", "Date", "Message-ID", "References",
  "Authentication-Results", "Auto-Submitted", "Precedence", "X-Autoreply",
] as const;

type GmailTokenRefreshInput = { botId: string; triggerId: string; refreshToken: string };
type GmailTokenRefreshResult =
  | { ok: true; accessToken: string; expiresAtMs: number }
  | {
      ok: false;
      code: "token_expired" | "connection_failed";
      error: string;
      httpStatus?: number;
      errorCode?: string;
      retryAfterMs?: number;
    };
export type GmailTokenRefreshFn = (input: GmailTokenRefreshInput) => Promise<GmailTokenRefreshResult>;

export class GmailTokenExpiredError extends Error {
  readonly code = "token_expired" as const;
  constructor(message = "Gmail sign-in expired — reconnect with Google.") {
    super(message);
    this.name = "GmailTokenExpiredError";
  }
}

export interface GmailProxyHttpOptions extends ConnectTlsOptions { rejectUnauthorized?: boolean; }
interface GmailRestClientOpts extends GmailProxyHttpOptions {
  botId: string; triggerId: string; refreshToken: string;
  initialAccessToken?: string; initialExpiresAtMs?: number;
  refreshAccessToken: GmailTokenRefreshFn; apiBaseUrl?: string;
}
interface GmailRestMetadata {
  id: string; threadId: string; labelIds: string[]; sizeEstimate: number; rawHeaders: string;
}
interface GmailRestRawMessage { id: string; threadId: string; labelIds: string[]; raw: string; }

interface GmailApiMsg {
  id?: string; threadId?: string; labelIds?: string[]; sizeEstimate?: number; raw?: string;
  payload?: { headers?: Array<{ name?: string; value?: string }> };
}
interface RequestJsonInit {
  method?: "GET" | "POST"; body?: unknown; maxBytes: number;
  isWriteAlive?: () => boolean; allowNotFound?: boolean; signal?: AbortSignal;
}

const encodeRaw = (input: Buffer | string) =>
  (Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8")).toString("base64url");
const isValidGmailMessageId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id);

export async function requestWithSystemProxy(opts: {
  url: string; method?: "GET" | "POST"; headers?: Record<string, string>;
  body?: string | Buffer; maxBytes: number; timeoutMs: number;
} & GmailProxyHttpOptions): Promise<{ status: number; body: Buffer; retryAfterMs?: number }> {
  const target = new URL(opts.url);
  const timeoutSig = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;
  if (signal.aborted) throw signal.reason ?? new Error("aborted");

  const bodyBuf = opts.body === undefined
    ? undefined
    : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
  const headers: Record<string, string> = {
    Host: target.host, Connection: "close", "Accept-Encoding": "identity", "User-Agent": "alook-daemon",
    ...opts.headers,
    ...(bodyBuf !== undefined ? { "Content-Length": String(bodyBuf.byteLength) } : {}),
  };
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const port = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  const sock = target.protocol === "https:"
    ? await connectTlsWithSystemProxy(
        { host, port, rejectUnauthorized: opts.rejectUnauthorized ?? true }, opts.timeoutMs,
        {
          signal, env: opts.env, platform: opts.platform,
          detectProxy: opts.detectProxy, ca: opts.ca, proxyCa: opts.proxyCa,
        },
      )
    : null;
  let clientReq: http.ClientRequest;
  try {
    clientReq = http.request({
      hostname: host, port, method: opts.method ?? "GET", path: `${target.pathname}${target.search}`, headers,
      ...(sock ? { createConnection: () => sock as unknown as net.Socket } : { agent: false }),
    });
  } catch (err) {
    sock?.destroy();
    throw err;
  }

  return await new Promise<{ status: number; body: Buffer; retryAfterMs?: number }>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error, val?: { status: number; body: Buffer; retryAfterMs?: number }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      sock?.destroy();
      if (!err) return resolve(val!);
      clientReq.destroy();
      reject(err);
    };
    const onAbort = () => done(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    clientReq.once("response", (res) => {
      const status = res.statusCode ?? 0;
      const retryAfterMs = parseRetryAfterMs(res.headers["retry-after"]);
      if (status >= 300 && status < 400) {
        res.destroy();
        clientReq.destroy();
        return done(undefined, { status, body: Buffer.alloc(0) });
      }
      const failCap = () => {
        res.destroy();
        done(Object.assign(new Error("Response exceeds byte cap"), { code: "response_too_large" }));
      };
      if (Number(res.headers["content-length"] ?? "0") > opts.maxBytes) return failCap();
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer | Uint8Array) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        if ((total += buf.length) > opts.maxBytes) return failCap();
        chunks.push(buf);
      });
      res.once("end", () => done(undefined, {
        status,
        body: Buffer.concat(chunks, total),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }));
      res.once("close", () => {
        if (!res.complete) done(new Error("Response truncated"));
      });
      res.once("error", (e) => done(e instanceof Error ? e : new Error(String(e))));
    });
    clientReq.once("error", (e) => done(e instanceof Error ? e : new Error(String(e))));
    clientReq.end(bodyBuf);
  });
}

export class GmailRestClient {
  private readonly baseUrl: string;
  private accessToken: string | null;
  private expiresAtMs: number;
  private inFlightRefresh: Promise<string> | null = null;
  private labelCache = new Map<string, string>();

  constructor(private readonly opts: GmailRestClientOpts) {
    this.baseUrl = (opts.apiBaseUrl?.trim() || "https://gmail.googleapis.com").replace(/\/+$/, "");
    this.accessToken = opts.initialAccessToken?.trim() || null;
    this.expiresAtMs = opts.initialExpiresAtMs ?? 0;
  }

  clearLabelCache(): void {
    this.labelCache.clear();
  }

  private assertAlive(isWriteAlive?: () => boolean, reqSignal?: AbortSignal): void {
    if (this.opts.signal?.aborted || reqSignal?.aborted || (isWriteAlive && !isWriteAlive())) {
      throw createEmailFencedError();
    }
  }

  private async getAccessToken(forceRefresh = false, reqSignal?: AbortSignal): Promise<string> {
    this.assertAlive(undefined, reqSignal);
    if (!forceRefresh && this.accessToken && this.expiresAtMs > Date.now() + 60_000) return this.accessToken;
    if (this.inFlightRefresh) return this.inFlightRefresh;
    const task = (async () => {
      const { botId, triggerId, refreshToken } = this.opts;
      const res = await this.opts.refreshAccessToken({ botId, triggerId, refreshToken });
      if (!res.ok) {
        this.accessToken = null;
        this.expiresAtMs = 0;
        if (res.code === "token_expired" || res.errorCode === "invalid_grant") {
          throw new GmailTokenExpiredError(res.error);
        }
        const err = new Error(res.error || "Failed to refresh Gmail access token") as Error & {
          status?: number;
          code?: string;
          retryAfterMs?: number;
        };
        if (res.httpStatus !== undefined) err.status = res.httpStatus;
        if (res.errorCode) err.code = res.errorCode;
        if (res.retryAfterMs !== undefined) err.retryAfterMs = res.retryAfterMs;
        throw err;
      }
      this.accessToken = res.accessToken;
      this.expiresAtMs = res.expiresAtMs;
      return res.accessToken;
    })();
    const wrapped = task.finally(() => {
      if (this.inFlightRefresh === wrapped) this.inFlightRefresh = null;
    });
    this.inFlightRefresh = wrapped;
    return wrapped;
  }

  private async requestJson<T>(apiPath: string, init: RequestJsonInit): Promise<{ status: number; data: T | null }> {
    const { signal: baseSignal, env, platform, detectProxy, ca, proxyCa, rejectUnauthorized } = this.opts;
    const reqSignal = baseSignal && init.signal
      ? AbortSignal.any([baseSignal, init.signal])
      : (init.signal ?? baseSignal);
    const run = async (forceRefresh: boolean) => {
      this.assertAlive(init.isWriteAlive, init.signal);
      const usedToken = await this.getAccessToken(forceRefresh, init.signal);
      this.assertAlive(init.isWriteAlive, init.signal);
      const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
      const res = await requestWithSystemProxy({
        url: `${this.baseUrl}/gmail/v1/users/me${apiPath}`, method: init.method ?? "GET",
        headers: { Authorization: `Bearer ${usedToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body } : {}), maxBytes: init.maxBytes, timeoutMs: 20_000,
        signal: reqSignal, env, platform, detectProxy, ca, proxyCa, rejectUnauthorized,
      });
      return { res, usedToken };
    };
    const first = await run(false);
    let { res } = first;
    if (res.status === 401) {
      if (this.accessToken === first.usedToken) {
        this.accessToken = null;
        this.expiresAtMs = 0;
      }
      ({ res } = await run(this.accessToken === null));
    }
    if (res.status === 401) throw new GmailTokenExpiredError();
    if (res.status === 404 && init.allowNotFound) return { status: 404, data: null };
    let parsed: unknown = null;
    if (res.body.byteLength > 0) {
      try { parsed = JSON.parse(res.body.toString("utf8")); } catch { parsed = null; }
    }
    if (res.status < 200 || res.status >= 300) {
      const errObj = (parsed as {
        error?: {
          message?: string;
          status?: string;
          errors?: Array<{ reason?: string; domain?: string; message?: string }>;
        };
      } | null)?.error;
      const msg = errObj?.message;
      const apiReason = errObj?.errors?.[0]?.reason;
      const apiDomain = errObj?.errors?.[0]?.domain;
      const apiStatus = errObj?.status;
      const rateLimit403 = res.status === 403 && isTransientGmail403({
        apiReason, apiDomain, message: msg,
      });
      throw Object.assign(new Error(msg || `Gmail API HTTP ${res.status}`), {
        status: res.status,
        ...(rateLimit403 ? { code: "rate_limited" } : {}),
        ...(apiReason ? { apiReason } : {}),
        ...(apiDomain ? { apiDomain } : {}),
        ...(apiStatus ? { apiStatus } : {}),
        ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
      });
    }
    return { status: res.status, data: parsed as T | null };
  }

  async getProfile(signal?: AbortSignal): Promise<{ emailAddress: string; historyId: string }> {
    const { data } = await this.requestJson<{ emailAddress?: string; historyId?: string }>(
      "/profile", { maxBytes: SMALL_MAX, ...(signal ? { signal } : {}) },
    );
    if (!data?.emailAddress || !data.historyId) throw new Error("Invalid Gmail profile response");
    return { emailAddress: data.emailAddress.trim().toLowerCase(), historyId: String(data.historyId) };
  }

  async resolveLabelId(folderOrLabel: string, signal?: AbortSignal): Promise<string> {
    const trimmed = folderOrLabel.trim();
    if (!trimmed || trimmed.toUpperCase() === "INBOX") return "INBOX";
    const key = trimmed.toLowerCase();
    const cached = this.labelCache.get(key);
    if (cached) return cached;
    const { data } = await this.requestJson<{ labels?: Array<{ id?: string; name?: string }> }>(
      "/labels", { maxBytes: MEDIUM_MAX, ...(signal ? { signal } : {}) },
    );
    this.labelCache.clear();
    for (const l of data?.labels ?? []) {
      if (!l.id || !l.name) continue;
      this.labelCache.set(l.name.toLowerCase(), l.id);
      this.labelCache.set(l.id.toLowerCase(), l.id);
    }
    const found = this.labelCache.get(key);
    if (!found) {
      throw Object.assign(
        new Error("Gmail label not found."),
        { code: "label_not_found" as const },
      );
    }
    return found;
  }

  async listHistoryAdded(startHistoryId: string, labelId: string, signal?: AbortSignal) {
    const seen = new Set<string>();
    const messageIds: string[] = [];
    let latestHistoryId = startHistoryId;
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const params = new URLSearchParams({
        startHistoryId, historyTypes: "messageAdded", maxResults: "100", labelId,
        ...(pageToken ? { pageToken } : {}),
      });
      const { status, data } = await this.requestJson<{
        historyId?: string; nextPageToken?: string;
        history?: Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>;
      }>(`/history?${params}`, { maxBytes: MEDIUM_MAX, allowNotFound: true, ...(signal ? { signal } : {}) });
      if (status === 404) return { expired: true as const };
      if (data?.historyId) latestHistoryId = String(data.historyId);
      for (const entry of data?.history ?? []) {
        for (const added of entry.messagesAdded ?? []) {
          const id = added.message?.id;
          if (id && isValidGmailMessageId(id) && !seen.has(id)) {
            seen.add(id);
            messageIds.push(id);
          }
        }
      }
      if (!data?.nextPageToken) return { expired: false as const, messageIds, historyId: latestHistoryId };
      pageToken = data.nextPageToken;
    }
    return { expired: true as const };
  }

  async listMessages(
    opts: { labelId: string; query?: string; unread?: boolean; maxResults: number; pageToken?: string },
  ) {
    const q = [opts.unread ? "is:unread" : "", opts.query?.trim() ?? ""].filter(Boolean).join(" ");
    const params = new URLSearchParams({
      maxResults: String(opts.maxResults), labelIds: opts.labelId,
      ...(q ? { q } : {}), ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
    });
    const { data } = await this.requestJson<{ messages?: Array<{ id?: string }>; nextPageToken?: string }>(
      `/messages?${params}`, { maxBytes: MEDIUM_MAX },
    );
    const messageIds = (data?.messages ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string" && isValidGmailMessageId(id));
    return { messageIds, ...(data?.nextPageToken ? { nextPageToken: data.nextPageToken } : {}) };
  }

  private async fetchMessage(
    id: string, params: string, maxBytes: number, signal?: AbortSignal,
  ): Promise<GmailApiMsg | null> {
    if (!isValidGmailMessageId(id)) return null;
    const { status, data } = await this.requestJson<GmailApiMsg>(
      `/messages/${encodeURIComponent(id)}?${params}`,
      { maxBytes, allowNotFound: true, ...(signal ? { signal } : {}) },
    );
    return status === 404 || !data?.id ? null : data;
  }

  async getMessageMetadata(id: string, signal?: AbortSignal): Promise<GmailRestMetadata | null> {
    const params = new URLSearchParams({ format: "metadata" });
    for (const h of METADATA_HEADERS) params.append("metadataHeaders", h);
    const data = await this.fetchMessage(id, params.toString(), MEDIUM_MAX, signal);
    if (!data?.id) return null;
    const lines = (data.payload?.headers ?? [])
      .filter((h): h is { name: string; value: string } => typeof h.name === "string" && typeof h.value === "string")
      .map((h) => `${h.name}: ${h.value.replace(/\r?\n/g, " ")}`);
    return {
      id: data.id, threadId: data.threadId ?? data.id, labelIds: data.labelIds ?? [],
      sizeEstimate: typeof data.sizeEstimate === "number" ? data.sizeEstimate : 0,
      rawHeaders: `${lines.join("\r\n")}\r\n\r\n`,
    };
  }

  async getMessageRaw(id: string, signal?: AbortSignal): Promise<GmailRestRawMessage | null> {
    const data = await this.fetchMessage(id, "format=raw", RAW_MAX, signal);
    if (!data?.id || typeof data.raw !== "string") return null;
    return {
      id: data.id, threadId: data.threadId ?? data.id, labelIds: data.labelIds ?? [],
      raw: Buffer.from(data.raw, "base64url").toString("utf8"),
    };
  }

  private async postRaw(
    endpoint: "/messages/send" | "/drafts", raw: Buffer | string,
    opts?: { threadId?: string; isWriteAlive?: () => boolean },
  ): Promise<{ id: string; threadId?: string }> {
    const msg = { raw: encodeRaw(raw), ...(opts?.threadId ? { threadId: opts.threadId } : {}) };
    const { data } = await this.requestJson<{ id?: string; threadId?: string }>(endpoint, {
      method: "POST", maxBytes: SMALL_MAX, isWriteAlive: opts?.isWriteAlive,
      body: endpoint === "/drafts" ? { message: msg } : msg,
    });
    if (!data?.id) throw new Error(`Gmail ${endpoint} returned no ID`);
    return { id: data.id, ...(data.threadId ? { threadId: data.threadId } : {}) };
  }

  sendRawMessage(raw: Buffer | string, opts?: { threadId?: string; isWriteAlive?: () => boolean }) {
    return this.postRaw("/messages/send", raw, opts);
  }
  createRawDraft(raw: Buffer | string, opts?: { threadId?: string; isWriteAlive?: () => boolean }) {
    return this.postRaw("/drafts", raw, opts);
  }
}

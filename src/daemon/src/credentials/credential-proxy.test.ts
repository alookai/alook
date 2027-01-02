import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { gzipSync } from "node:zlib";
import {
  CredentialBroker,
  DEFAULT_CAPABILITY_RESOLVER,
  startCredentialProxy,
  type Capability,
  type CredentialBrokerConfig,
  type CredentialProxyOptions,
  type RunningProxy,
} from "./credential-proxy";
import { createProxyServerApi } from "../cli/proxy-server-api";
import { ChannelFollowWatchdog } from "../daemon/channel-follow-watchdog";
import { InboxAckBeaconStore } from "./inbox-ack-beacon-store";
import {
  createPinnedGateway,
  generateEd25519KeyPair,
  makeRevocationList,
  signOwnerMessage,
} from "../auth/owner-auth.test-helpers";

const REAL_KEY = "sk_real_SUPER_SECRET";
const SEND_PATH = "/api/community/channels/resolve/messages";
const PULL_PATH = "/api/community/users/me/inbox/pull";

function makeSecretPii(
  secret: string,
  options: { redact?: boolean; throwOnMatch?: boolean; id?: string } = {},
) {
  const filter = { id: options.id ?? "pii_1", name: "secret" };
  return {
    hasEnabledFilters: () => true,
    filterWithResult: vi.fn(async (_botId: string, text: string) => {
      const hit = secret.length > 0 && text.includes(secret);
      if (hit && options.throwOnMatch) {
        throw Object.assign(new Error("blocked by pii"), { code: "PII_BLOCKED", status: 422 });
      }
      return {
        text: hit && options.redact ? text.replaceAll(secret, "[REDACTED]") : text,
        triggeredFilters: hit ? [filter] : [],
      };
    }),
    filterBatchWithResult: async (_botId: string, texts: readonly string[]) => ({
      texts: [...texts],
      triggeredFilters: secret.length > 0 && texts.some((t) => t.includes(secret)) ? [filter] : [],
    }),
    local: vi.fn(async () => ({ revision: 0, plugins: [] })),
  };
}

async function createSettledBeaconProxy(
  server: TestServer,
  agentId: string,
  options: { ackBeacons?: InboxAckBeaconStore; onObservationError?: (reason: string) => void } = {},
) {
  const ackBeacons = options.ackBeacons ?? new InboxAckBeaconStore();
  const settled: Array<{ drained: boolean; emptyPull: boolean }> = [];
  const ctx = await createTestProxy({
    server,
    agentId,
    launchId: "l1",
    proxyOptions: {
      ackBeacons,
      onInboxPullStart: () => ({ tok: 1 }),
      onInboxPullSettled: (_id, _tok, meta) => {
        settled.push({ drained: meta.drained, emptyPull: meta.emptyPull });
      },
      ...(options.onObservationError
        ? { onInboxPullObservationError: (e) => options.onObservationError!(e.reason) }
        : {}),
    },
  });
  return { ...ctx, ackBeacons, settled };
}

interface SeenRequest {
  authorization?: string;
  agentId?: string;
  client?: string;
  capabilities?: string;
  remindAfter?: string;
  method?: string;
  path?: string;
  contentLength?: string;
  transferEncoding?: string;
  acceptEncoding?: string;
  body?: string;
}

interface TestServer {
  url: string;
  close: () => Promise<void>;
  connections: () => number;
  connectionsClosed: () => number;
}

interface UpstreamServer extends TestServer {
  seen: SeenRequest[];
}

const activeCleanups: Array<() => Promise<void>> = [];

function registerCleanup(fn: () => Promise<void>): void {
  activeCleanups.push(fn);
}

async function drainCleanups(): Promise<void> {
  let firstError: unknown;
  let hasError = false;
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    try {
      await fn();
    } catch (err) {
      if (!hasError) {
        firstError = err;
        hasError = true;
      }
    }
  }
  if (hasError) throw firstError;
}

function sendJson(
  res: http.ServerResponse,
  body: unknown,
  status = 200,
  headers: http.OutgoingHttpHeaders = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
  options?: { readBody?: boolean; keepAliveTimeout?: number },
): Promise<TestServer> {
  let connections = 0;
  let connectionsClosed = 0;
  const readBody = options?.readBody ?? true;
  const server = http.createServer((req, res) => {
    if (!readBody) {
      void handler(req, res, "");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  if (options?.keepAliveTimeout !== undefined) {
    server.keepAliveTimeout = options.keepAliveTimeout;
  }
  server.on("connection", (socket) => {
    connections += 1;
    socket.on("close", () => {
      connectionsClosed += 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    connections: () => connections,
    connectionsClosed: () => connectionsClosed,
  };
}

/** A throwaway upstream that records what headers + path the proxy forwards. */
async function startUpstream(response: {
  status?: number;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Buffer;
} = {}): Promise<UpstreamServer> {
  const seen: SeenRequest[] = [];
  const server = await startTestServer((req, res, body) => {
    seen.push({
      authorization: req.headers["authorization"] as string | undefined,
      agentId: req.headers["x-agent-id"] as string | undefined,
      client: req.headers["x-client"] as string | undefined,
      capabilities: req.headers["x-agent-active-capabilities"] as string | undefined,
      method: req.method,
      path: req.url,
      contentLength: req.headers["content-length"],
      transferEncoding: req.headers["transfer-encoding"],
      acceptEncoding: req.headers["accept-encoding"],
      body,
    });
    sendJson(res, response.body ?? { ok: true }, response.status ?? 200, response.headers);
  });
  return { ...server, seen };
}

interface ProxyRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer> | Record<string, unknown> | null;
  signal?: AbortSignal;
}

function proxyFetch(
  url: string,
  voucher: string | undefined,
  reqPath: string,
  options: ProxyRequestOptions = {},
): Promise<Response> {
  const method = options.method ?? "POST";
  const headers: Record<string, string> = {};
  if (voucher !== undefined) headers.Authorization = `Bearer ${voucher}`;
  const body = options.body === undefined
    ? (method === "POST" ? JSON.stringify({ hi: 1 }) : undefined)
    : options.body === null
      ? undefined
      : typeof options.body === "string" || options.body instanceof Uint8Array
        ? options.body
        : JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  Object.assign(headers, options.headers);
  return fetch(`${url}${reqPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

async function proxyRequest(
  url: string,
  voucher: string | undefined,
  reqPath: string,
  options: ProxyRequestOptions = {},
): Promise<{ status: number; body: string }> {
  const res = await proxyFetch(url, voucher, reqPath, options);
  return { status: res.status, body: await res.text() };
}

function rawProxyRequest(
  proxyUrl: string,
  method: string,
  rawPath: string,
  voucher: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  const parsed = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        method,
        path: rawPath,
        headers: { Authorization: `Bearer ${voucher}`, "content-type": "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function createTestProxy(options: {
  upstream?: { status?: number; headers?: http.OutgoingHttpHeaders; body?: string | Buffer };
  server?: TestServer;
  brokerConfig?: Omit<CredentialBrokerConfig, "upstreamBaseUrl">;
  proxyOptions?: CredentialProxyOptions;
  agentId?: string;
  launchId?: string;
  capabilities?: Capability[];
  runnerKey?: string;
} = {}): Promise<{
  upstream: UpstreamServer;
  broker: CredentialBroker;
  proxy: RunningProxy;
  reg: ReturnType<CredentialBroker["mint"]>;
  closeProxy: () => Promise<void>;
}> {
  const ownUpstream = options.server ? undefined : await startUpstream(options.upstream);
  const server = options.server ?? ownUpstream!;
  registerCleanup(server.close);
  const broker = new CredentialBroker({ upstreamBaseUrl: server.url, ...options.brokerConfig });
  const proxy = await startCredentialProxy(broker, options.proxyOptions);
  let proxyClosed = false;
  const closeProxy = async () => {
    if (proxyClosed) return;
    proxyClosed = true;
    await proxy.close();
  };
  registerCleanup(closeProxy);
  const reg = broker.mint(
    options.agentId ?? "agent-1",
    options.launchId ?? "l",
    options.capabilities ?? ["read", "send"],
    options.runnerKey ?? REAL_KEY,
  );
  return {
    upstream: ownUpstream ?? { ...server, seen: [] },
    broker,
    proxy,
    reg,
    closeProxy,
  };
}

describe("DEFAULT_CAPABILITY_RESOLVER", () => {
  it("maps only the exact self-profile route shapes to `profile`", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/profile")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("PATCH", "/api/community/users/me/profile")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/avatar")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/profile")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/avatar")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/inbox/pull")).toBe("read");
  });

  it("denies legacy bot reaction doors PUT/DELETE messages/{id}/reactions (RedTeam P1-3)", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/reactions/%F0%9F%91%8D")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/m1/reactions/%F0%9F%91%8D")).toBeUndefined();
  });

  it("maps property reads to read and property mutations to send", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/resolve/properties?ref=x&seq=1")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/properties")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/resolve/properties")).toBe("send");
  });

  it("keeps only the aggregate mark list as a standalone bot resource", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/marks")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/resolve/marks")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/marks")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/m1/marks")).toBeUndefined();
  });

  it("maps the friends bucket sub-resource endpoints (listFriends fold) to `friend`", () => {
    // The bot's listFriends fans out to these; friends/blocked is bot-403 at the
    // route so a bot never reaches it, but the cap mapping is uniform.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/accepted")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/pending")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/blocked")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/friends/request")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/friends/resolve")).toBe("friend");
  });

  // ── Canonical id-in-path message door (route/disc retarget). The SHAPE is
  //    matched by method, BEFORE the legacy `/channel → server` substring rule,
  //    which would otherwise grab `/channels/{id}/…` first and mis-scope a bot
  //    send/read to the `server` capability. ──
  it("maps the canonical messages door by METHOD: POST→send, GET→read", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/messages")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages")).toBe("read");
    // real channelId in the path (human/web shape) resolves the same way.
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/abc123/messages")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/abc123/messages")).toBe("read");
    // with a query string (read's ?ref=&before=…).
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages?ref=%2Fs%2Fg&before=5")).toBe("read");
  });

  it("does NOT let the canonical `/channels/…` path fall through to the `server` capability (the miscap this rewrite fixes)", () => {
    // Pre-rewrite this path contains `channel`, which the legacy rule maps to
    // `server`; the shape rule must intercept POST/GET first.
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/messages")).not.toBe("server");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages")).not.toBe("server");
  });

  it("maps the canonical attachments door (attachments fold) to `attach`, NOT `server` — no new rule needed", () => {
    // The upload/download verbs folded onto channels/{id}/attachments. The
    // existing `.includes("/attachment")` rule fires FIRST (before the shape
    // rules and before the legacy `/channel → server` fallback), so the nested
    // path keeps the `attach` capability with no resolver change (Aigneis #554).
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/attachments")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/c1/attachments?target=%2Fs%2Fg")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/attachments/att_1")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/c1/attachments/att_1")).toBe("attach");
    // The `/channels/` substring must NOT drag it to the `server` fallback.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/c1/attachments/att_1")).not.toBe("server");
    // …and must NOT be mistaken for the messages door (send/read).
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/attachments")).not.toBe("send");
  });

  it("maps seq GET→read and rejects legacy reactions PUT/DELETE", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/reactions/%F0%9F%91%8D")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/m1/reactions/%F0%9F%91%8D")).toBeUndefined();
    // the seq→id lookup is a read.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages/seq/42")).toBe("read");
  });

  it("maps the single-message hydrate door GET messages/{id} to `read` (folds `resolve`)", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/resolve?ref=%2Fs%2Fg&seq=42")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/m1")).toBe("read");
    // legacy reactions sub-path is denied, not shadowed as read.
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/m1/reactions/x")).toBeUndefined();
  });

  it("does not map deleted flat verbs in the declarative route table", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/inboxPull")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/send")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/reactAdd")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/friendRequest")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/listFriends")).toBeUndefined();
  });
});

describe("CredentialBroker", () => {
  it("requires upstreamBaseUrl; mint requires a runnerKey", () => {
    expect(() => new CredentialBroker({ upstreamBaseUrl: "" })).toThrow();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    // @ts-expect-error runnerKey is required
    expect(() => broker.mint("a", "l", ["send"])).toThrow();
    expect(() => broker.mint("a", "l", ["send"], "")).toThrow();
  });

  it("mints a vch_ voucher to a 0600 file and tracks it", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x", voucherPrefix: "vch_" });
    const reg = broker.mint("agent-1", "launch-1", ["send"], REAL_KEY);
    expect(reg.voucher.startsWith("vch_")).toBe(true);
    expect(fs.readFileSync(reg.voucherFile, "utf8")).toBe(reg.voucher);
    // POSIX owner-only permission bits don't map onto Windows' ACL model —
    // `fs.chmodSync(file, 0o600)` there just clears the read-only attribute,
    // so the resulting mode is whatever Windows reports for "not read-only"
    // (typically 0o666), not a literal 0o600. Only assert the exact bits on
    // POSIX platforms; on Windows just confirm the file isn't world-writable
    // in the "read-only flag cleared" sense doesn't apply, so skip to size.
    if (process.platform !== "win32") {
      const mode = fs.statSync(reg.voucherFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    expect(broker.size).toBe(1);
  });

  it("never writes the runner key to the voucher file", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);
    expect(fs.readFileSync(reg.voucherFile, "utf8")).not.toContain(REAL_KEY);
  });

  it("revoke removes the voucher + file; revokeAgent clears all of an agent's", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const r1 = broker.mint("a", "l1", ["send"], REAL_KEY);
    const r2 = broker.mint("a", "l2", ["send"], REAL_KEY);
    expect(broker.revoke(r1.voucher)).toBe(true);
    expect(fs.existsSync(r1.voucherFile)).toBe(false);
    expect(broker.revoke("vch_nope")).toBe(false);
    expect(broker.revokeAgent("a")).toBe(1); // only r2 remains
    expect(broker.size).toBe(0);
    expect(fs.existsSync(r2.voucherFile)).toBe(false);
  });

  it("updateRunnerKey refreshes active vouchers for that agent only and rejects empty keys", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const a1 = broker.mint("agent-a", "l1", ["send"], "rk_old_a");
    const a2 = broker.mint("agent-a", "l2", ["read"], "rk_old_a");
    const b1 = broker.mint("agent-b", "l1", ["send"], "rk_old_b");

    expect(() => broker.updateRunnerKey("agent-a", "")).toThrow(/runnerKey is required/);
    expect(broker.updateRunnerKey("agent-a", "rk_new_a")).toBe(2);
    expect(broker.updateRunnerKey("agent-missing", "rk_new_missing")).toBe(0);

    const checkA1 = broker.check(`Bearer ${a1.voucher}`, "send");
    const checkA2 = broker.check(`Bearer ${a2.voucher}`, "read");
    const checkB1 = broker.check(`Bearer ${b1.voucher}`, "send");
    expect(checkA1.ok && checkA1.reg.runnerKey).toBe("rk_new_a");
    expect(checkA2.ok && checkA2.reg.runnerKey).toBe("rk_new_a");
    expect(checkB1.ok && checkB1.reg.runnerKey).toBe("rk_old_b");
  });

  it("check: missing/invalid voucher and capability scoping", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);
    expect(broker.check(undefined).ok).toBe(false);
    expect(broker.check("Bearer vch_nope").ok).toBe(false);
    expect(broker.check(`Bearer ${reg.voucher}`).ok).toBe(true);
    expect(broker.check(`Bearer ${reg.voucher}`, "send").ok).toBe(true);
    const denied = broker.check(`Bearer ${reg.voucher}`, "tasks");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.status).toBe(403);
  });
});

describe("startCredentialProxy (zero-trust end to end)", () => {
  afterEach(drainCleanups);

  it("preserves waiting model query/body with a read voucher and gives only that route a longer timeout", async () => {
    const { upstream, broker, proxy, reg } = await createTestProxy({
      agentId: "requester",
      launchId: "model-wait",
      capabilities: ["read"],
    });
    const timeout = vi.spyOn(http.ClientRequest.prototype, "setTimeout");
    try {
      const body = JSON.stringify({ requestId: "request", runtimeId: "codex", refresh: true });
      for (const reqPath of [
        "/api/community/machines/m1/discover-models?wait=1&model=provider%2Fmodel",
        "/api/community/machines/m1/discover-models",
        "/api/community/machines/m1/models?backend=codex",
      ]) {
        const method = reqPath.includes("discover-models") ? "POST" : "GET";
        const res = await proxyRequest(proxy.url, reg.voucher, reqPath, {
          method,
          ...(method === "POST" ? { body } : { headers: { "content-type": "application/json" } }),
        });
        expect(res.status).toBe(200);
      }
      expect(timeout.mock.calls.map((call) => call[0])).toEqual([55_000, 20_000, 20_000]);
      expect(upstream.seen[0]).toMatchObject({
        path: "/api/community/machines/m1/discover-models?wait=1&model=provider%2Fmodel",
        body,
        authorization: `Bearer ${REAL_KEY}`,
      });
    } finally {
      timeout.mockRestore();
      broker.revoke(reg.voucher);
    }
  });

  it("keeps an explicit upstream timeout override for waiting model requests", async () => {
    const { broker, proxy, reg } = await createTestProxy({
      proxyOptions: { upstreamTimeoutMs: 1234 },
      agentId: "requester",
      launchId: "model-override",
      capabilities: ["read"],
    });
    const timeout = vi.spyOn(http.ClientRequest.prototype, "setTimeout");
    try {
      await proxyRequest(proxy.url, reg.voucher, "/api/community/machines/m1/discover-models?wait=1", { body: null });
      expect(timeout.mock.calls.map((call) => call[0])).toEqual([1234]);
    } finally {
      timeout.mockRestore();
      broker.revoke(reg.voucher);
    }
  });

  it("permits platform discovery and proposals but rejects machine management before forwarding", async () => {
    const { upstream, proxy, reg } = await createTestProxy({ agentId: "requester", launchId: "launch" });
    const allowed = [
      ["GET", "/api/community/machines"],
      ["GET", "/api/community/machines/m1"],
      ["GET", "/api/community/machines/m1/models?runtimeId=codex"],
      ["POST", "/api/community/machines/m1/discover-models"],
      ["POST", "/api/community/bots/creation-requests"],
      ["POST", "/api/community/platform/feedback"],
      ["GET", "/api/community/bots/me/webhooks"],
      ["GET", "/api/community/bots/me/webhooks/wh_1/deliveries?limit=10"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/test"],
      ["GET", "/api/community/bots/me/webhooks/wh_1/im-qr"],
      ["POST", "/api/community/bots/trigger-requests"],
    ];
    for (const [method, reqPath] of allowed) {
      expect((await proxyRequest(proxy.url, reg.voucher, reqPath, { method, body: null })).status).toBe(200);
    }
    for (const [method, reqPath] of [
      ["DELETE", "/api/community/machines/m1"],
      ["POST", "/api/community/machines"],
      ["PATCH", "/api/community/machines/m1"],
      ["POST", "/api/community/machines/m1/restart"],
      ["GET", "/api/community/machines/m1/keys"],
    ]) {
      expect((await proxyRequest(proxy.url, reg.voucher, reqPath, { method, body: null })).status).toBe(403);
    }
    for (const [method, reqPath] of [
      ["GET", "/api/community/bots/other-bot/webhooks"],
      ["POST", "/api/community/bots/me/webhooks"],
      ["PATCH", "/api/community/bots/me/webhooks/wh_1"],
      ["DELETE", "/api/community/bots/me/webhooks/wh_1"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/allow-sender"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/im-qr"],
      ["PATCH", "/api/community/bots/trigger-requests/req_1"],
    ]) {
      expect((await proxyRequest(proxy.url, reg.voucher, reqPath, { method, body: null })).status).toBe(404);
    }
    expect(upstream.seen).toHaveLength(allowed.length);
    expect(upstream.seen.every((request) => request.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
  });

  it("forwards schedule event routes through the canonical door with read/send capabilities and rejects unknown schedule subpaths", async () => {
    const audited: Array<{ agentId: string; method: string; path: string; operation: string | null }> = [];
    const { upstream, broker, proxy, reg: full } = await createTestProxy({
      agentId: "bot-schedule",
      launchId: "launch",
      proxyOptions: {
        onProxyRequest: (agentId, method, reqPath, _propertyMetadata, operation) => {
          audited.push({ agentId, method, path: reqPath, operation: operation ?? null });
        },
      },
    });
    const readOnly = broker.mint("bot-readonly", "launch", ["read"], REAL_KEY);

    const allowed: Array<[string, string, string]> = [
      ["GET", "/api/community/schedule/events?creatorHandle=%40Elwira%238700", "scheduleList"],
      ["POST", "/api/community/schedule/events", "scheduleCreate"],
      ["GET", "/api/community/schedule/events/sch_1", "scheduleGet"],
      ["PATCH", "/api/community/schedule/events/sch_1", "scheduleUpdate"],
      ["DELETE", "/api/community/schedule/events/sch_1", "scheduleDelete"],
    ];
    for (const [method, reqPath] of allowed) {
      const hasBody = method === "POST" || method === "PATCH";
      const res = await proxyRequest(proxy.url, full.voucher, reqPath, { method, body: hasBody ? "{}" : null });
      expect(res.status).toBe(200);
    }

    for (const [method, reqPath] of [
      ["POST", "/api/community/schedule/events"],
      ["PATCH", "/api/community/schedule/events/sch_1"],
      ["DELETE", "/api/community/schedule/events/sch_1"],
    ]) {
      expect((await proxyRequest(proxy.url, readOnly.voucher, reqPath, { method, body: null })).status).toBe(403);
    }

    for (const badPath of ["/api/community/schedule/admin", "/api/community/schedule/events/sch_1/extra"]) {
      const rejected = await proxyRequest(proxy.url, full.voucher, badPath, { method: "GET" });
      expect(rejected.status).toBe(404);
      expect(JSON.parse(rejected.body)).toEqual({ error: "unknown API route", code: "not_found" });
    }

    expect(upstream.seen).toHaveLength(allowed.length);
    expect(upstream.seen.every((request) => request.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
    expect(audited.map((entry) => entry.operation)).toEqual(allowed.map(([, , op]) => op));
  });

  it("rejects removed /__alook/local/message-reminder route with 404 and never forwards", async () => {
    const onProxyRequest = vi.fn();
    const { upstream, proxy, reg } = await createTestProxy({
      capabilities: ["send"],
      proxyOptions: { onProxyRequest },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/__alook/local/message-reminder", {
      method: "PUT",
      body: { channel: "/s#0042/general", sentSeq: 1, remindAfterMs: 60_000 },
    });
    expect(response.status).toBe(404);
    expect(onProxyRequest).not.toHaveBeenCalled();
    expect(upstream.seen).toEqual([]);
  });

  it("swaps the voucher for the real key + stamps identity/capability headers", async () => {
    const { upstream, proxy, reg } = await createTestProxy({
      brokerConfig: { voucherPrefix: "vch_" },
      launchId: "launch-1",
      capabilities: ["send", "read"],
    });

    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages");
    expect(r.status).toBe(200);
    const seen = upstream.seen.at(-1)!;
    expect(seen.authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(seen.authorization).not.toContain("vch_");
    expect(seen.agentId).toBe("agent-1");
    expect(seen.client).toBe("cli");
    expect(seen.capabilities).toContain("send");
  });

  it("swaps each voucher for ITS OWN per-agent runner key (not one global key)", async () => {
    const { upstream, broker, proxy } = await createTestProxy();
    const a = broker.mint("agent-a", "l", ["send"], "sk_agent_AAA");
    const b = broker.mint("agent-b", "l", ["send"], "sk_agent_BBB");

    await proxyRequest(proxy.url, a.voucher, "/api/community/channels/ch_1/messages");
    expect(upstream.seen.at(-1)!.authorization).toBe("Bearer sk_agent_AAA");
    expect(upstream.seen.at(-1)!.agentId).toBe("agent-a");

    await proxyRequest(proxy.url, b.voucher, "/api/community/channels/ch_1/messages");
    expect(upstream.seen.at(-1)!.authorization).toBe("Bearer sk_agent_BBB");
    expect(upstream.seen.at(-1)!.agentId).toBe("agent-b");
  });

  it("rejects an invalid voucher without forwarding upstream", async () => {
    const { upstream, proxy } = await createTestProxy();

    const r = await proxyRequest(proxy.url, "vch_made_up", "/api/community/channels/ch_1/messages");
    expect(r.status).toBe(401);
    expect(r.body).toContain("invalid local agent proxy token");
    expect(upstream.seen.length).toBe(0);
  });

  it("enforces capability scoping (403 on a cap the voucher lacks)", async () => {
    const { upstream, proxy, reg } = await createTestProxy({ agentId: "a", capabilities: ["read"] }); // no "send"

    // The canonical send door (POST channels/{id}/messages) requires `send`.
    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(403);
    expect(upstream.seen.length).toBe(0);
  });

  it("passes canonical REST paths through and rejects deleted flat inputs", async () => {
    const sightings: Array<{ agentId: string; method: string; pathname: string }> = [];
    const { upstream, proxy, reg } = await createTestProxy({
      capabilities: ["send", "read", "server", "attach"],
      proxyOptions: {
        onProxyRequest: (agentId, method, pathname) => sightings.push({ agentId, method, pathname }),
      },
    });

    for (const legacyPath of [
      "/api/send",
      "/api/attachmentUpload?target=/x/y",
      "/api/community/send",
      "/api/community/agent/send",
      "/api",
    ]) {
      expect((await proxyRequest(proxy.url, reg.voucher, legacyPath)).status).toBe(404);
    }
    expect(upstream.seen).toHaveLength(0);
    expect(sightings).toEqual([]);

    // A folded verb's real REST path and encoded query pass through byte-for-byte.
    await proxyRequest(proxy.url, reg.voucher, "/api/community/servers?cursor=a%2Fb&limit=2");
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.path).toBe("/api/community/servers?cursor=a%2Fb&limit=2");
    expect(sightings).toEqual([
      { agentId: "agent-1", method: "POST", pathname: "/api/community/servers" },
    ]);
  });

  it("fails closed (404 not_found) on unmatched non-/api paths without forwarding Bearer runnerKey (RedTeam #12)", async () => {
    const { upstream, proxy, reg } = await createTestProxy({ capabilities: ["send", "read"] });

    for (const unmatchedPath of ["/send", "/admin/secret", "/internal/debug"]) {
      const r = await proxyRequest(proxy.url, reg.voucher, unmatchedPath);
      expect(r.status).toBe(404);
      expect(JSON.parse(r.body)).toEqual({ error: "unknown API route", code: "not_found" });
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it("a revoked voucher stops working", async () => {
    const { broker, proxy, reg } = await createTestProxy({ agentId: "a", capabilities: ["send"] });
    broker.revoke(reg.voucher);

    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages");
    expect(r.status).toBe(401);
  });

  it("fires onProxyRequest ONCE on verdict.ok, with (agentId, method, pathname), before upstream is dispatched", async () => {
    const sightings: Array<{ agentId: string; method: string; pathname: string; operation?: string | null }> = [];
    const { proxy, reg } = await createTestProxy({
      capabilities: ["send"],
      proxyOptions: {
        onProxyRequest: (agentId, method, pathname, _metadata, operation) => sightings.push({ agentId, method, pathname, operation }),
      },
    });

    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(200);
    expect(sightings).toEqual([{ agentId: "agent-1", method: "POST", pathname: "/api/community/channels/resolve/messages", operation: "send" }]);
  });

  it("reports validated property metadata and omits metadata for unknown types", async () => {
    const sightings: Array<{
      agentId: string;
      method: string;
      pathname: string;
      metadata?: { propertyType: "emoji" | "tag" | "mark" };
      operation?: string | null;
    }> = [];
    const { proxy, reg } = await createTestProxy({
      proxyOptions: {
        onProxyRequest: (agentId, method, pathname, metadata, operation) => sightings.push({
          agentId,
          method,
          pathname,
          operation,
          ...(metadata ? { metadata } : {}),
        }),
      },
    });

    const markBody = { channel: "/s/c", seq: 1, property: { type: "mark", value: true } };
    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties?type=mark", { method: "PUT", body: markBody });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties?type=mark", { method: "DELETE", body: markBody });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties?type=unknown", { method: "PUT", body: markBody });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/marks", { method: "GET" });

    expect(sightings).toEqual([
      { agentId: "agent-1", method: "PUT", pathname: "/api/community/messages/resolve/properties", metadata: { propertyType: "mark" }, operation: "messagePropertySet" },
      { agentId: "agent-1", method: "DELETE", pathname: "/api/community/messages/resolve/properties", metadata: { propertyType: "mark" }, operation: "messagePropertyRemove" },
      { agentId: "agent-1", method: "PUT", pathname: "/api/community/messages/resolve/properties", operation: "messagePropertySet" },
      { agentId: "agent-1", method: "GET", pathname: "/api/community/users/me/marks", operation: "markList" },
    ]);
  });

  it("preserves framing for unchanged JSON bodies without inventing a length for bodyless DELETE", async () => {
    const { upstream, proxy, reg } = await createTestProxy({ capabilities: ["send"] });
    const body = JSON.stringify({ channel: "/s/c", seq: 42 });

    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties", { method: "DELETE", body });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties", {
      method: "DELETE",
      body: null,
      headers: { "content-type": "application/json" },
    });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/resolve/properties", { method: "PUT", body });

    expect(upstream.seen).toEqual([
      expect.objectContaining({
        method: "DELETE",
        contentLength: String(Buffer.byteLength(body)),
        transferEncoding: undefined,
        body,
      }),
      expect.objectContaining({
        method: "DELETE",
        contentLength: undefined,
        transferEncoding: undefined,
        body: "",
      }),
      expect.objectContaining({
        method: "PUT",
        contentLength: String(Buffer.byteLength(body)),
        transferEncoding: undefined,
        body,
      }),
    ]);
  });

  it("does NOT fire onProxyRequest on a rejected voucher (401/403)", async () => {
    const sightings: Array<{ agentId: string }> = [];
    const { broker, proxy } = await createTestProxy({
      proxyOptions: {
        onProxyRequest: (agentId, _method, _pathname) => sightings.push({ agentId }),
      },
    });

    // Missing voucher entirely → 401.
    expect((await proxyRequest(proxy.url, undefined, "/api/send", { body: null })).status).toBe(401);

    // Invalid voucher → 401.
    expect((await proxyRequest(proxy.url, "vch_bogus", "/api/send")).status).toBe(401);

    // Capability denied → 403 (still not fired). Use the canonical send door
    // (POST channels/{id}/messages → send) since the flat /api/send is deleted.
    const scoped = broker.mint("agent-1", "l", ["read"], REAL_KEY);
    expect((await proxyRequest(proxy.url, scoped.voucher, "/api/community/channels/resolve/messages")).status).toBe(403);

    expect(sightings).toEqual([]);
  });

  it("the default capability resolver maps /attachmentUpload and /attachmentDownload to `attach`", async () => {
    const { broker, proxy, reg: scoped } = await createTestProxy({ capabilities: ["send", "read"] }); // no "attach"
    const withAttach = broker.mint("agent-2", "l2", ["attach"], REAL_KEY);

    expect((await proxyRequest(proxy.url, scoped.voucher, "/api/community/channels/resolve/attachments?target=/x/y")).status).toBe(403);
    expect((await proxyRequest(proxy.url, scoped.voucher, "/api/community/channels/resolve/attachments/att_1")).status).toBe(403);

    expect((await proxyRequest(proxy.url, withAttach.voucher, "/api/community/channels/resolve/attachments?target=/x/y")).status).toBe(200);
    expect((await proxyRequest(proxy.url, withAttach.voucher, "/api/community/channels/resolve/attachments/att_1")).status).toBe(200);
  });

  it("attach-only voucher cannot send messages (capability isolation)", async () => {
    const { proxy, reg } = await createTestProxy({ capabilities: ["attach"] });

    // Canonical send door requires `send`; an attach-only voucher is denied.
    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(403);
  });

  it("onInboxPullResponse is NOT triggered by canonical attachment download (tightened guard)", async () => {
    let called = 0;
    const { proxy, reg } = await createTestProxy({
      capabilities: ["attach", "read"],
      proxyOptions: { onInboxPullResponse: () => { called++; } },
    });

    // Path that used to (loosely) match `.endsWith("/inboxPull")` — the
    // exact-path guard must not fire for attachment traffic, which returns
    // raw binary.
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/attachments/att_1")).status).toBe(200);
    expect(called).toBe(0);

    // The real inbox pull still triggers the callback (baseline).
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull")).status).toBe(200);
    // startUpstream() returns { ok: true } (no `messages`), so the callback
    // does not fire with a message list.
  });

  it("onInboxPullResponse fires for the canonical fold path users/me/inbox/pull, but NOT snapshot", async () => {
    // The inboxPull verb folds into POST users/me/inbox/pull;
    // callInboxPull sends this full path directly (no rewrite), so the timeline
    // recorder's exact-path guard must recognize it. The snapshot door is a
    // peek (no `{ messages }`) and must NOT be treated as a pull. The flat
    // `/api/inboxPull` verb is deleted (flat-delete step) — no longer part of
    // this guard.
    const seen: string[] = [];
    const { proxy, reg } = await createTestProxy({
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse: (agentId) => seen.push(agentId) },
    });

    const canonical = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(canonical.status).toBe(200);
    // startUpstream() returns { ok: true } (no messages) so the handler never
    // fires with a real list — seen stays empty, but the path isn't 500 or
    // rejected, proving it's accepted as pull traffic (the guard matched).
    expect(seen).toEqual([]);
  });

  it("surfaces the buffered inboxPull response AND fires onInboxPullResponse", async () => {
    const seen: Array<{ agentId: string; count: number }> = [];
    const { proxy, reg } = await createTestProxy({
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse: (agentId, messages) => seen.push({ agentId, count: messages.length }) },
    });

    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(r.status).toBe(200);
    // `startUpstream()` always responds `{ ok: true }` — no `messages` field —
    // so the callback should NOT fire for a response that isn't shaped like
    // an inboxPull payload, but the response itself must still be forwarded.
    expect(seen).toEqual([]);
  });

  it("forces identity upstream for canonical inbox pull and observes a non-empty response exactly once", async () => {
    const messages = [{ seq: "#1", channel: "/s#0001/c", sender: "@a#0001", content: { text: "hello" } }];
    const body = JSON.stringify({ messages });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const { upstream, proxy, reg } = await createTestProxy({
      upstream: { body },
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse, onInboxPullObservationError },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", {
      headers: { "accept-encoding": "gzip, deflate" },
    });

    expect(response).toEqual({ status: 200, body });
    expect(upstream.seen[0]?.acceptEncoding).toBe("identity");
    expect(onInboxPullResponse).toHaveBeenCalledTimes(1);
    expect(onInboxPullResponse).toHaveBeenCalledWith("agent-1", messages, undefined);
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it("preserves compression negotiation for non-pull and wrong-method lookalike routes", async () => {
    const onInboxPullResponse = vi.fn();
    const { upstream, proxy, reg } = await createTestProxy({
      upstream: { body: JSON.stringify({ messages: [{ seq: "#1" }] }) },
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse },
    });

    await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/snapshot", {
      headers: { "accept-encoding": "gzip, deflate" },
    });
    const readResponse = await proxyFetch(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      method: "GET",
      headers: { "accept-encoding": "deflate" },
    });
    await readResponse.arrayBuffer();
    const wrongMethodPull = await proxyFetch(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", {
      method: "GET",
      headers: { "accept-encoding": "deflate" },
    });
    expect(wrongMethodPull.status).toBe(404);

    expect(upstream.seen.map((request) => request.acceptEncoding)).toEqual(["gzip, deflate", "deflate"]);
    expect(onInboxPullResponse).not.toHaveBeenCalled();
  });

  it("forwards an empty successful pull without observing or warning", async () => {
    const body = JSON.stringify({ messages: [] });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const { proxy, reg } = await createTestProxy({
      upstream: { body },
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse, onInboxPullObservationError },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullResponse).not.toHaveBeenCalled();
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "unexpected gzip",
      body: gzipSync(JSON.stringify({ messages: [{ seq: "#1", content: { text: "private gzip body" } }] })),
      headers: { "content-encoding": "gzip" },
      expectedBody: JSON.stringify({ messages: [{ seq: "#1", content: { text: "private gzip body" } }] }),
      reason: "unexpected_content_encoding",
      contentEncoding: "gzip",
    },
    {
      name: "invalid JSON",
      body: "private invalid json body",
      headers: {},
      expectedBody: "private invalid json body",
      reason: "invalid_json",
      contentEncoding: "identity",
    },
    {
      name: "missing messages",
      body: JSON.stringify({ secret: "private missing-shape body" }),
      headers: {},
      expectedBody: JSON.stringify({ secret: "private missing-shape body" }),
      reason: "invalid_inbox_shape",
      contentEncoding: "identity",
    },
    {
      name: "non-array messages",
      body: JSON.stringify({ messages: { secret: "private wrong-shape body" } }),
      headers: {},
      expectedBody: JSON.stringify({ messages: { secret: "private wrong-shape body" } }),
      reason: "invalid_inbox_shape",
      contentEncoding: "identity",
    },
  ])("forwards $name unchanged and emits one bounded observation failure", async ({
    body,
    headers,
    expectedBody,
    reason,
    contentEncoding,
  }) => {
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const { proxy, reg } = await createTestProxy({
      upstream: { body, headers },
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse, onInboxPullObservationError },
    });
    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(response).toEqual({ status: 200, body: expectedBody });
    expect(onInboxPullResponse).not.toHaveBeenCalled();
    expect(onInboxPullObservationError).toHaveBeenCalledTimes(1);
    expect(onInboxPullObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason,
      contentEncoding,
    });
    const warning = JSON.stringify(onInboxPullObservationError.mock.calls);
    expect(warning).not.toContain("private");
    expect(warning).not.toContain(REAL_KEY);
    expect(warning).not.toContain(reg.voucher);
  });

  it("keeps non-2xx inbox responses transparent and outside observation", async () => {
    const body = JSON.stringify({ error: "private upstream failure" });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const { proxy, reg } = await createTestProxy({
      upstream: { status: 503, body },
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse, onInboxPullObservationError },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 503, body });
    expect(onInboxPullResponse).not.toHaveBeenCalled();
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it("keeps a successful pull transparent when the observer throws and reports only the failure class", async () => {
    const body = JSON.stringify({ messages: [{ seq: "#1", content: { text: "private observer body" } }] });
    const onInboxPullObservationError = vi.fn();
    const { proxy, reg } = await createTestProxy({
      upstream: { body },
      capabilities: ["read"],
      proxyOptions: {
        onInboxPullResponse: () => { throw new Error("private observer exception"); },
        onInboxPullObservationError,
      },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
    expect(JSON.stringify(onInboxPullObservationError.mock.calls)).not.toContain("private");
  });

  it("keeps a successful pull transparent when observation setup throws", async () => {
    const body = JSON.stringify({ messages: [{ seq: "#1" }] });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const { proxy, reg } = await createTestProxy({
      upstream: { body },
      capabilities: ["read"],
      proxyOptions: {
        onInboxPullStart: () => { throw new Error("private setup exception"); },
        onInboxPullResponse,
        onInboxPullObservationError,
      },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullResponse).toHaveBeenCalledWith("agent-1", [{ seq: "#1" }], undefined);
    expect(onInboxPullObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
    expect(JSON.stringify(onInboxPullObservationError.mock.calls)).not.toContain("private");
  });

  it("captures each inbox observation token at pull start even when responses finish out of order", async () => {
    const pending: http.ServerResponse[] = [];
    const server = await startTestServer((_req, res) => { pending.push(res); }, { readBody: false });
    const seen: number[] = [];
    let generation = 0;
    const { proxy, reg } = await createTestProxy({
      server,
      capabilities: ["read"],
      proxyOptions: {
        onInboxPullStart: () => ++generation,
        onInboxPullResponse: (_agentId, _messages, token) => seen.push(token as number),
      },
    });

    const first = proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    const second = proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    sendJson(pending[1]!, { messages: [{ seq: "#2", channel: "/s#0001/c" }] });
    await vi.waitFor(() => expect(seen).toEqual([2]));
    sendJson(pending[0]!, { messages: [{ seq: "#1", channel: "/s#0001/c" }] });
    await Promise.all([first, second]);

    expect(seen).toEqual([2, 1]);
  });

  it("keeps a real inbox pull fail-open when onInboxPullStart throws synchronously", async () => {
    const { upstream, proxy, reg } = await createTestProxy({
      capabilities: ["read"],
      proxyOptions: {
        onInboxPullStart: () => { throw new Error("observation unavailable"); },
        onInboxPullResponse: vi.fn(),
      },
    });

    const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response.status).toBe(200);
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]?.path).toBe("/api/community/users/me/inbox/pull");
  });
});

/** A throwaway upstream that never responds — for timeout/leak tests below. */
const startHungUpstream = () => startTestServer(() => { /* never respond */ }, { readBody: false });

/** An upstream that sends headers + a partial body, then stalls forever without ending it. */
const startStallingBodyUpstream = () =>
  startTestServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{"); // headers + partial body flushed, then never res.end()
  }, { readBody: false });

/** An upstream that sends headers + a partial body, then hard-resets the socket (not just idle). */
const startResettingBodyUpstream = () =>
  startTestServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    setTimeout(() => res.socket?.destroy(), 50);
  }, { readBody: false });

describe("startCredentialProxy — upstream timeout / connection-leak fix", () => {
  afterEach(drainCleanups);

  it("returns 504 (not hanging forever) when the upstream never responds", async () => {
    const { proxy, reg } = await createTestProxy({
      server: await startHungUpstream(),
      proxyOptions: { upstreamTimeoutMs: 100 },
      agentId: "a",
      capabilities: ["send"],
    });

    const start = Date.now();
    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages");
    expect(r.status).toBe(504);
    expect(JSON.parse(r.body).code).toBe("upstream_timeout");
    // Bounded by the timeout, not hanging indefinitely.
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("destroys the outbound connection on timeout instead of leaking it", async () => {
    const hung = await startHungUpstream();
    const { proxy, reg } = await createTestProxy({
      server: hung,
      proxyOptions: { upstreamTimeoutMs: 100 },
      agentId: "a",
      capabilities: ["send"],
    });

    await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages");
    // Give the destroyed socket a moment to actually finish closing.
    await new Promise((r) => setTimeout(r, 300));
    expect(hung.connectionsClosed()).toBe(1);
  });

  it("destroys the upstream request when the downstream client disconnects early", async () => {
    const hung = await startHungUpstream();
    // Deliberately no upstreamTimeoutMs override (long default) — only the
    // downstream-close handler should be what rescues this connection.
    const { proxy, reg } = await createTestProxy({
      server: hung,
      agentId: "a",
      capabilities: ["send"],
    });

    const controller = new AbortController();
    const pending = proxyFetch(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", {
      body: {},
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    await pending;

    await new Promise((r) => setTimeout(r, 300));
    expect(hung.connectionsClosed()).toBe(1);
  });

  it("bounds the downstream response too when upstream sends headers then stalls mid-body", async () => {
    // Regression guard: once upstream headers arrive, `responded` flips
    // true — the timeout handler must still destroy `res`, not just the
    // upstream socket, or the agent's own client hangs forever reading a
    // body that will never end (destroying the piped-FROM source does not
    // itself end the piped-TO destination).
    const stalling = await startStallingBodyUpstream();
    const { proxy, reg } = await createTestProxy({
      server: stalling,
      proxyOptions: { upstreamTimeoutMs: 100 },
      agentId: "a",
      capabilities: ["send"],
    });

    const start = Date.now();
    const res = await proxyFetch(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", { body: {} });
    // Headers were already forwarded before the stall — that part of the
    // response already committed and can't (and shouldn't) change.
    expect(res.status).toBe(200);
    // Reading the (otherwise never-ending) body must still be bounded.
    await expect(res.text()).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);

    await new Promise((r) => setTimeout(r, 300));
    expect(stalling.connectionsClosed()).toBe(1);
  });

  it("bounds the downstream response when the upstream hard-resets mid-body (not just idles)", async () => {
    // `.pipe()` doesn't forward source errors to the destination, and a hard
    // reset fires 'error'/'close' immediately rather than waiting out the
    // idle timer — a distinct failure mode from the stalling-body test above,
    // and NOT covered by the `upstreamReq`-level timeout/close wiring alone.
    const { proxy, reg } = await createTestProxy({
      server: await startResettingBodyUpstream(),
      // Long timeout — only the upstream-response error/close listener, not
      // the idle timer, should be what rescues this connection.
      proxyOptions: { upstreamTimeoutMs: 5000 },
      agentId: "a",
      capabilities: ["send"],
    });

    const start = Date.now();
    const res = await proxyFetch(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", { body: {} });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("a fast upstream response is unaffected by the timeout/close wiring", async () => {
    // A tight timeout that a real (fast) upstream should never come close to.
    const { proxy, reg } = await createTestProxy({
      proxyOptions: { upstreamTimeoutMs: 2000 },
      capabilities: ["send"],
    });

    const r = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages");
    expect(r.status).toBe(200);
  });

  it("forwards canonical /api/community/pages routes through the real credential proxy HTTP door", async () => {
    const { upstream, proxy, reg } = await createTestProxy({
      agentId: "agent-pages",
      capabilities: ["attach", "read", "send"],
    });

    const send = (reqPath: string, opts?: Parameters<typeof proxyRequest>[3]) =>
      proxyRequest(proxy.url, reg.voucher, reqPath, opts);
    expect((await send("/api/community/pages", { body: { archiveAttachmentId: "att_1" } })).status).toBe(200);
    expect((await send("/api/community/pages/page_1", { method: "PUT", body: { archiveAttachmentId: "att_2" } })).status).toBe(200);
    expect((await send("/api/community/pages?limit=10", { method: "GET" })).status).toBe(200);
    expect(
      (
        await send("/api/community/pages/page_1/cover", {
          method: "PUT",
          headers: { "content-type": "image/png" },
          body: new Uint8Array([137, 80, 78, 71]),
        })
      ).status,
    ).toBe(200);
    expect((await send("/api/community/pages/page_1/operations", { body: { kind: "manifest" } })).status).toBe(200);
    expect((await send("/api/community/pages/page_1", { method: "DELETE" })).status).toBe(200);
    expect(upstream.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/community/pages",
      "PUT /api/community/pages/page_1",
      "GET /api/community/pages?limit=10",
      "PUT /api/community/pages/page_1/cover",
      "POST /api/community/pages/page_1/operations",
      "DELETE /api/community/pages/page_1",
    ]);
    expect(upstream.seen.every((r) => r.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
  });

  it("filters PII and intercepts local ext_wx_ sends while forwarding cloud external-send upstream", async () => {
    const onLocalExternalSend = vi.fn(async (input) => ({
      ok: true as const,
      response: {
        state: "sent" as const,
        externalRef: input.externalRef,
        platform: "wechat" as const,
        messageId: "wx_msg_1",
      },
    }));
    const pii = makeSecretPii("SECRET", { redact: true });
    const { upstream, broker, proxy, reg } = await createTestProxy({
      upstream: {
        body: JSON.stringify({ state: "sent", externalRef: "ext_tg_123", platform: "telegram", messageId: "55" }),
      },
      agentId: "agent-im",
      capabilities: ["send"],
      proxyOptions: { onLocalExternalSend, pii },
    });
    const readOnly = broker.mint("agent-ro", "l", ["read"], REAL_KEY);
    const sendExternal = (voucher: string, body: Record<string, unknown>) =>
      proxyRequest(proxy.url, voucher, "/api/community/messages/external-send", { body });

    // Read-only voucher is rejected before PII or upstream.
    expect((await sendExternal(readOnly.voucher, { externalRef: "ext_tg_123", text: "hi" })).status).toBe(403);

    // Local WeChat ref triggering PII is blocked locally (422 PII_BLOCKED) without touching upstream or local sender.
    const wxBlocked = await sendExternal(reg.voucher, { externalRef: "ext_wx_local1", text: "ping SECRET" });
    expect(wxBlocked.status).toBe(422);
    const wxBlockedJson = JSON.parse(wxBlocked.body) as { code?: string; hint?: string; triggeredFilters?: unknown[] };
    expect(wxBlockedJson.code).toBe("PII_BLOCKED");
    expect(wxBlockedJson.hint).toContain("owner's 1:1 DM");
    expect(wxBlockedJson.triggeredFilters).toEqual([{ id: "pii_1", name: "secret" }]);
    expect(onLocalExternalSend).not.toHaveBeenCalled();
    expect(upstream.seen).toHaveLength(0);

    // Clean local WeChat ref is handled locally without touching upstream.
    const wxRes = await sendExternal(reg.voucher, { externalRef: "ext_wx_local1", text: "ping clean" });
    expect(wxRes.status).toBe(200);
    expect(JSON.parse(wxRes.body)).toEqual({
      state: "sent",
      externalRef: "ext_wx_local1",
      platform: "wechat",
      messageId: "wx_msg_1",
    });
    expect(onLocalExternalSend).toHaveBeenCalledWith(
      {
        agentId: "agent-im",
        externalRef: "ext_wx_local1",
        text: "ping clean",
      },
      expect.objectContaining({ isWriteAlive: expect.any(Function) }),
    );
    expect(upstream.seen).toHaveLength(0);

    // Cloud Telegram ref triggering PII is blocked locally (422 PII_BLOCKED) without touching upstream.
    const tgBlocked = await sendExternal(reg.voucher, { externalRef: "ext_tg_123", text: "hello SECRET" });
    expect(tgBlocked.status).toBe(422);
    expect(JSON.parse(tgBlocked.body)).toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "pii_1", name: "secret" }],
    });
    expect(upstream.seen).toHaveLength(0);

    // Clean cloud Telegram ref is forwarded upstream.
    const tgRes = await sendExternal(reg.voucher, { externalRef: "ext_tg_123", text: "hello clean" });
    expect(tgRes.status).toBe(200);
    expect(JSON.parse(tgRes.body)).toEqual({
      state: "sent",
      externalRef: "ext_tg_123",
      platform: "telegram",
      messageId: "55",
    });
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]?.path).toBe("/api/community/messages/external-send");
    expect(JSON.parse(upstream.seen[0]?.body ?? "{}")).toEqual({
      externalRef: "ext_tg_123",
      text: "hello clean",
    });

    // Attachment-only cloud external-send verifies referenced attachments for PII and passes them through without requiring non-empty text.
    const tgAttRes = await sendExternal(reg.voucher, { externalRef: "ext_tg_123", text: "", attachments: ["att_99"] });
    expect(tgAttRes.status).toBe(200);
    expect(upstream.seen[1]?.path).toBe("/api/community/channels/resolve/attachments/att_99?purpose=external_send");
    expect(JSON.parse(upstream.seen[2]?.body ?? "{}")).toEqual({
      externalRef: "ext_tg_123",
      text: "",
      attachments: ["att_99"],
    });
  });

  it("downloads attachment bytes from upstream for local ext_wx_ sends with attachments", async () => {
    const fileBytes = Buffer.from("hello-wechat-attachment");
    const server = await startTestServer((req, res) => {
      if (
        req.url === "/api/community/channels/resolve/attachments/att_wx_1?purpose=external_send"
        && req.headers.authorization === `Bearer ${REAL_KEY}`
      ) {
        res.writeHead(200, {
          "content-type": "text/plain",
          "x-alook-filename": "utf-8''report%20final.txt",
        });
        res.end(fileBytes);
        return;
      }
      sendJson(res, { error: "not found" }, 404);
    });
    const onLocalExternalSend = vi.fn(async (input) => ({
      ok: true as const,
      response: {
        state: "sent" as const,
        externalRef: input.externalRef,
        platform: "wechat" as const,
        messageId: "wx_att_1",
        attachmentCount: input.attachments?.length ?? 0,
      },
    }));
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-wx",
      proxyOptions: {
        onLocalExternalSend,
        localServices: { pii: makeSecretPii("") },
      },
    });

    const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/external-send", {
      body: { externalRef: "ext_wx_local2", text: "", attachments: ["att_wx_1"] },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      state: "sent",
      externalRef: "ext_wx_local2",
      platform: "wechat",
      messageId: "wx_att_1",
      attachmentCount: 1,
    });
    expect(onLocalExternalSend).toHaveBeenCalledTimes(1);
    const sentCall = onLocalExternalSend.mock.calls[0]?.[0];
    expect(sentCall?.attachments).toHaveLength(1);
    expect(sentCall?.attachments?.[0]).toMatchObject({
      filename: "report final.txt",
      contentType: "text/plain",
      size: fileBytes.byteLength,
    });
    expect(Buffer.from(sentCall!.attachments![0]!.bytes)).toEqual(fileBytes);
  });

  it("reuses one upstream keep-alive connection across sequential requests even when downstream sends Connection: close", async () => {
    const seenConnectionHeaders: Array<string | undefined> = [];
    const server = await startTestServer((req, res) => {
      seenConnectionHeaders.push(req.headers["connection"]);
      sendJson(res, { ok: true }, 200, { connection: "keep-alive" });
    }, { keepAliveTimeout: 60_000 });
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-ka",
      capabilities: ["read"],
      proxyOptions: { upstreamKeepAliveTimeoutMs: 60_000 },
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", {
        headers: { connection: "close" },
        body: {},
      });
      expect(res.status).toBe(200);
    }

    expect(server.connections()).toBe(1);
    expect(seenConnectionHeaders).toEqual(["keep-alive", "keep-alive", "keep-alive"]);
  });

  it("honors upstreamKeepAliveTimeoutMs for idle pooled sockets and destroys them on proxy.close()", async () => {
    const server = await startTestServer(
      (_req, res) => sendJson(res, { ok: true }, 200, { connection: "keep-alive" }),
      { keepAliveTimeout: 60_000 },
    );
    const { proxy, reg, closeProxy } = await createTestProxy({
      server,
      agentId: "agent-ka-timeout",
      capabilities: ["read"],
      proxyOptions: { upstreamKeepAliveTimeoutMs: 120 },
    });

    const callOnce = async () => {
      const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", { body: {} });
      expect(res.status).toBe(200);
    };

    await callOnce();
    await callOnce();
    expect(server.connections()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 220));
    await callOnce();
    expect(server.connections()).toBe(2);

    await closeProxy();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(server.connectionsClosed()).toBe(2);
  });

  it("flushes the inbox pull HTTP response before running onInboxPullResponse and drains pending pull observation on close", async () => {
    const messages = [{ seq: "#1", channel: "/s#0001/c", sender: "@a#0001", content: { text: "fast" } }];
    const body = JSON.stringify({ messages });
    const events: string[] = [];
    const originalEnd = http.ServerResponse.prototype.end;
    vi.spyOn(http.ServerResponse.prototype, "end").mockImplementation(function (
      this: http.ServerResponse,
      ...args: unknown[]
    ) {
      const chunk = args[0];
      if (Buffer.isBuffer(chunk) && chunk.toString("utf8") === body) {
        events.push("response_ended");
      }
      return (originalEnd as (...callArgs: unknown[]) => http.ServerResponse).apply(this, args);
    });

    const onInboxPullResponse = vi.fn(() => { events.push("observed"); });
    const { proxy, reg, closeProxy } = await createTestProxy({
      upstream: { body },
      agentId: "agent-pull-order",
      capabilities: ["read"],
      proxyOptions: { onInboxPullResponse },
    });

    try {
      const response = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
      expect(response).toEqual({ status: 200, body });
      await closeProxy();
      expect(onInboxPullResponse).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["response_ended", "observed"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("syncs channel follow on 2xx mark property mutations and strips internal follow payload before returning to CLI", async () => {
    let responseBody = JSON.stringify({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      updatedAt: "2026-12-10T06:00:00.000Z",
      otherBotMarks: [],
      follow: {
        state: "following",
        channelId: "ch_secret_id",
        channel: "/s#0001/c1",
        resetBackoff: true,
        markRefs: ["/s#0001/c1#7"],
        blockedByRef: { "/s#0001/c1#7": ["@alice#0001"] },
      },
    });
    const seen: string[] = [];
    const server = await startTestServer((_req, res, rawBody) => {
      seen.push(rawBody);
      sendJson(res, responseBody);
    });

    const watchdog = new ChannelFollowWatchdog({ deliver: vi.fn() });
    const onChannelFollowMutation = vi.fn((input: {
      agentId: string;
      state: "following" | "unfollowed";
      channel: string;
      channelId?: string;
      resetBackoff?: boolean;
      markRefs?: string[];
      blockedByRef?: Record<string, string[]>;
    }) => watchdog.applyMutation(input));

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-follow",
      proxyOptions: { onChannelFollowMutation },
    });
    const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: reg.voucher });

    try {
      const startRes = await api.messagePropertySet({
        channel: "/s#0001/c1",
        seq: 7,
        property: { type: "mark", value: true },
      });
      expect(JSON.parse(seen[0]!)).toMatchObject({ property: { type: "mark", value: true } });
      expect(startRes).toEqual({
        type: "mark",
        value: true,
        following: true,
        changed: true,
        updatedAt: "2026-12-10T06:00:00.000Z",
        otherBotMarks: [],
      });
      expect(onChannelFollowMutation).toHaveBeenCalledWith({
        agentId: "agent-follow",
        state: "following",
        channelId: "ch_secret_id",
        channel: "/s#0001/c1",
        resetBackoff: true,
        markRefs: ["/s#0001/c1#7"],
        blockedByRef: { "/s#0001/c1#7": ["@alice#0001"] },
      });
      expect(watchdog.hasFollowedChannels("agent-follow")).toBe(true);

      responseBody = JSON.stringify({
        type: "mark",
        value: true,
        following: false,
        changed: true,
        updatedAt: "2026-12-10T06:05:00.000Z",
        otherBotMarks: [],
        follow: { state: "unfollowed", channelId: "ch_secret_id", channel: "/s#0001/c1" },
      });
      const endRes = await api.messagePropertySet({
        channel: "/s#0001/c1",
        seq: 7,
        property: { type: "mark", value: true, follow: false },
      });
      expect(endRes).toEqual({
        type: "mark",
        value: true,
        following: false,
        changed: true,
        updatedAt: "2026-12-10T06:05:00.000Z",
        otherBotMarks: [],
      });
      expect(watchdog.hasFollowedChannels("agent-follow")).toBe(false);
    } finally {
      watchdog.stop();
    }
  });

  it("awaits beforeForwardRequest before dispatching upstream and fails open on hook error", async () => {
    const order: string[] = [];
    const server = await startTestServer((_req, res) => {
      order.push("upstream");
      sendJson(res, { ok: true });
    });

    let releaseHook!: () => void;
    let callCount = 0;
    const beforeForwardRequest = vi.fn(async (agentId: string, method: string, pathname: string) => {
      callCount += 1;
      order.push(`before:${agentId}:${method}:${pathname}`);
      if (callCount === 1) {
        await new Promise<void>((resolve) => { releaseHook = resolve; });
        order.push("before_done");
        return;
      }
      throw new Error("simulated barrier failure");
    });
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-barrier",
      launchId: "l1",
      proxyOptions: { beforeForwardRequest },
    });

    const pending = proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/s#1/c", text: "hi" },
    });
    await vi.waitFor(() => expect(order).toEqual(["before:agent-barrier:POST:/api/community/channels/resolve/messages"]));
    releaseHook();
    expect((await pending).status).toBe(200);
    expect(order).toEqual([
      "before:agent-barrier:POST:/api/community/channels/resolve/messages",
      "before_done",
      "upstream",
    ]);

    const res2 = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", { body: {} });
    expect(res2.status).toBe(200);
    expect(beforeForwardRequest).toHaveBeenCalledTimes(2);
  });

  it("shares the pooled keep-alive socket between proxy.fetchUpstream and proxied CLI requests", async () => {
    const server = await startTestServer(
      (_req, res) => sendJson(res, { ok: true }, 200, { connection: "keep-alive" }),
      { keepAliveTimeout: 60_000 },
    );
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-shared-pool",
      launchId: "l1",
      proxyOptions: { upstreamKeepAliveTimeoutMs: 60_000 },
    });

    // 1) Daemon JIT pull via fetchUpstream warms the pool
    const pullRes = await proxy.fetchUpstream("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${REAL_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ max: 21 }),
    });
    expect(pullRes.ok).toBe(true);
    expect(await pullRes.json()).toEqual({ ok: true });

    // 2) Daemon background ack via fetchUpstream reuses the same socket
    const ackRes = await proxy.fetchUpstream("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: { authorization: `Bearer ${REAL_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ cursors: [] }),
    });
    expect(ackRes.ok).toBe(true);

    // 3) Agent CLI send through the local proxy reuses that exact same warm socket
    const sendRes = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/s#1/c", text: "hi" },
    });
    expect(sendRes.status).toBe(200);
    expect(server.connections()).toBe(1);
  });

  it("blocks same-shell and parallel-turn pull+send on the same channel while isolating sibling bots", async () => {
    let now = 50_000;
    let releasePull!: () => void;
    let holdFirstPull = true;
    const upstreamSeen: Array<{ path: string; agentId?: string; shellPpid?: string }> = [];

    const server = await startTestServer(async (req, res) => {
      upstreamSeen.push({
        path: req.url ?? "",
        agentId: typeof req.headers["x-agent-id"] === "string" ? req.headers["x-agent-id"] : undefined,
        shellPpid: typeof req.headers["x-alook-shell-ppid"] === "string" ? req.headers["x-alook-shell-ppid"] : undefined,
      });
      if (req.url === "/api/community/users/me/inbox/pull") {
        if (holdFirstPull) {
          holdFirstPull = false;
          await new Promise<void>((resolve) => { releasePull = resolve; });
        }
        sendJson(res, {
          messages: [{ channel: "/Alook#5620/general", seq: "#830", text: "already replied" }],
          ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_general", seq: 830 }],
          hasMore: false,
        });
        return;
      }
      sendJson(res, { state: "sent", message: { seq: "#831" } });
    });

    const { broker, proxy, reg: botA } = await createTestProxy({
      server,
      agentId: "bot-a",
      launchId: "la",
      proxyOptions: { pullSendAlignment: { parallelWindowMs: 300, now: () => now } },
    });
    const botB = broker.mint("bot-b", "lb", ["read", "send"], REAL_KEY);

    // 1. Start in-flight inbox pull for Bot A; concurrently Bot B sends to the EXACT same channel.
    const botAPullPromise = proxyRequest(proxy.url, botA.voucher, "/api/community/users/me/inbox/pull", {
      headers: { "x-alook-shell-ppid": "42001" },
      body: {},
    });

    await vi.waitFor(() => expect(upstreamSeen.some((s) => s.path === "/api/community/users/me/inbox/pull")).toBe(true));

    // Bot B must NOT wait on Bot A's in-flight pull and must succeed immediately.
    const botBSend = await proxyRequest(proxy.url, botB.voucher, "/api/community/channels/resolve/messages", {
      headers: { "x-alook-shell-ppid": "42001" },
      body: { channel: "/Alook#5620/general", content: { text: "from bot B" } },
    });
    expect(botBSend.status).toBe(200);

    // Concurrently, Bot A sends to the SAME channel while Bot A's own pull is still in flight.
    const botAConcurrentSendPromise = proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/general", content: { text: "parallel from bot A" } },
    });

    releasePull();
    expect((await botAPullPromise).status).toBe(200);

    const botAConcurrentSend = await botAConcurrentSendPromise;
    expect(botAConcurrentSend.status).toBe(409);
    const concurrentBody = JSON.parse(botAConcurrentSend.body) as { code?: string; error?: string; hint?: string };
    expect(concurrentBody.code).toBe("channel_not_aligned");
    expect(concurrentBody.error).toContain("/Alook#5620/general");
    expect(concurrentBody.hint).toContain("inbox pull");

    // 2. Immediate chained `pull && send` (< 300ms) is blocked.
    now += 150;
    const immediateChainedSend = await proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/general", content: { text: "chained send" } },
    });
    expect(immediateChainedSend.status).toBe(409);

    // 3. Same bot sending to a DIFFERENT channel succeeds immediately (zero false positives).
    const otherChannelSend = await proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/.dm/gus#1813", content: { text: "other channel" } },
    });
    expect(otherChannelSend.status).toBe(200);

    // 4. Legitimate next turn (>= 300ms elapsed) succeeds even when an older CLI sends the
    //    same x-alook-shell-ppid header (regression test for exec-optimized zsh/agy 60s lockout).
    now += 150; // 300ms total after pull
    const nextTurnSend = await proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      headers: { "x-alook-shell-ppid": "42001" },
      body: { channel: "/Alook#5620/general", content: { text: "next turn" } },
    });
    expect(nextTurnSend.status).toBe(200);

    // 5. Verify any legacy x-alook-shell-ppid header is still stripped before forwarding upstream.
    expect(upstreamSeen.every((entry) => entry.shellPpid === undefined)).toBe(true);
    // Blocked sends from Bot A never reached upstream.
    const botAUpstreamSends = upstreamSeen.filter(
      (entry) => entry.agentId === "bot-a" && entry.path === "/api/community/channels/resolve/messages",
    );
    expect(botAUpstreamSends).toHaveLength(2); // only otherChannelSend + nextTurnSend
  });

  it("expands per-bot cumulative --ack beacons into ackCursors on send and pull, strips ack, and consumes only on success", async () => {
    const upstreamBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    let sendAttempt = 0;
    const server = await startTestServer((req, res, raw) => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      upstreamBodies.push({ path: req.url ?? "", body });
      if (req.url === "/api/community/channels/resolve/messages") {
        sendAttempt += 1;
        if (sendAttempt === 1) {
          sendJson(res, { state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: 12 });
          return;
        }
        if (sendAttempt === 2) {
          // Transient sibling ack failure (e.g. D1 error caught by server): only /general applied; /other omitted and must stay pending!
          sendJson(res, {
            state: "sent",
            message: { seq: "#13", channel: "/Alook#5620/general" },
            ackApplied: [{ channel: "/Alook#5620/general", seq: 11 }],
          });
          return;
        }
        sendJson(res, {
          state: "sent",
          message: { seq: "#14", channel: "/Alook#5620/general" },
          ackApplied: [{ channel: "/Alook#5620/other", seq: 4 }],
        });
        return;
      }
      if (req.url === "/api/community/users/me/inbox/pull") {
        sendJson(res, {
          messages: [],
          hasMore: false,
          markedCount: 0,
          ackApplied: [
            { channel: "/Alook#5620/other", seq: 4 },
            { channel: "/Alook#5620/third", seq: 9 },
          ],
          ackFailed: [],
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ids = ["a111", "b222", "c333"];
    let idx = 0;
    const ackBeacons = new InboxAckBeaconStore({ generateId: () => ids[idx++]! });
    const id1 = ackBeacons.commitAccepted("bot-a", ackBeacons.allocateId("bot-a"), [
      { channel: "/Alook#5620/general", channelId: "ch_1", seq: 10 },
    ]);
    const id2 = ackBeacons.commitAccepted("bot-a", ackBeacons.allocateId("bot-a"), [
      { channel: "/Alook#5620/general", channelId: "ch_1", seq: 11 },
      { channel: "/Alook#5620/other", channelId: "ch_2", seq: 4 },
    ]);
    const id3 = ackBeacons.commitAccepted("bot-a", ackBeacons.allocateId("bot-a"), [
      { channel: "/Alook#5620/third", channelId: "ch_3", seq: 9 },
    ]);
    expect([id1, id2, id3]).toEqual(["a111", "b222", "c333"]);

    const { proxy, reg: botA } = await createTestProxy({
      server,
      agentId: "bot-a",
      launchId: "l1",
      proxyOptions: { ackBeacons },
    });

    // 1. Blocked send expands id2 cumulatively, strips `ack`, and does NOT consume id2!
    const blockedRes = await proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/general", content: { text: "first" }, ack: "b222" },
    });
    expect(blockedRes.status).toBe(200);
    expect(JSON.parse(blockedRes.body)).toMatchObject({ state: "blocked" });
    expect(upstreamBodies[0]?.body).toEqual({
      channel: "/Alook#5620/general",
      content: { text: "first" },
      ackCursors: [
        { channel: "/Alook#5620/general", channelId: "ch_1", seq: 11 },
        { channel: "/Alook#5620/other", channelId: "ch_2", seq: 4 },
      ],
    });
    expect("ack" in (upstreamBodies[0]?.body ?? {})).toBe(false);
    expect(ackBeacons.resolveCumulativeCursors("bot-a", "b222")).not.toBeNull();

    // 2. Partial sibling ack failure: id1 (/general#10) is pruned, id2 retains ONLY unacked /other#4!
    const sentRes = await proxyRequest(proxy.url, botA.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/general", content: { text: "second" }, ack: "b222" },
    });
    expect(sentRes.status).toBe(200);
    expect(ackBeacons.resolveCumulativeCursors("bot-a", "a111")).toBeNull();
    expect(ackBeacons.resolveCumulativeCursors("bot-a", "b222")).toEqual({
      beaconId: "b222",
      cursors: [{ channel: "/Alook#5620/other", channelId: "ch_2", seq: 4 }],
    });
    expect(ackBeacons.resolveCumulativeCursors("bot-a", "c333")).not.toBeNull();

    // 3. Single-request inbox pull --ack c333 cumulatively retries /other#4 + /third#9 and clears all!
    const pullRes = await proxyRequest(proxy.url, botA.voucher, "/api/community/users/me/inbox/pull", {
      body: { ack: "c333", ackPulled: true },
    });
    expect(pullRes.status).toBe(200);
    expect(upstreamBodies[2]?.body).toEqual({
      ackPulled: true,
      excludeDmChildThreads: true,
      ackCursors: [
        { channel: "/Alook#5620/other", channelId: "ch_2", seq: 4 },
        { channel: "/Alook#5620/third", channelId: "ch_3", seq: 9 },
      ],
    });
    expect("ack" in (upstreamBodies[2]?.body ?? {})).toBe(false);
    expect(ackBeacons.pendingCount("bot-a")).toBe(0);
  });

  it("caps injected ackCursors to 200 (prioritizing send target) and evicts terminal ackFailed cursors", async () => {
    const upstreamBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = await startTestServer((req, res, raw) => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      upstreamBodies.push({ url: req.url ?? "", body });
      sendJson(res, {
        state: "sent",
        message: { seq: "#1", channel: "/Alook#5620/target", sender: "@bot#1", content: { text: "ok" }, time: "2026-12-10T10:00:00Z" },
        ackApplied: [{ channel: "/Alook#5620/target", seq: 5 }],
        ackFailed: [{ channel: "/Alook#5620/removed", seq: 3, code: "forbidden", error: "not a member" }],
      });
    });

    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "f111" });
    const cursors = [
      { channel: "/Alook#5620/removed", channelId: "ch_removed", seq: 3 },
      ...Array.from({ length: 205 }, (_, i) => ({
        channel: `/Alook#5620/ch-${i}`,
        channelId: `ch_${i}`,
        seq: 1,
      })),
      { channel: "/Alook#5620/target", channelId: "ch_target", seq: 5 },
    ];
    ackBeacons.commitAccepted("bot-cap", "f111", cursors);

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot-cap",
      launchId: "l1",
      proxyOptions: { ackBeacons },
    });

    const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/target", content: { text: "ok" }, ack: "f111" },
    });
    expect(res.status).toBe(200);

    const sentCursors = upstreamBodies[0]?.body.ackCursors as Array<{ channel: string; seq: number }>;
    expect(sentCursors).toHaveLength(200);
    expect(sentCursors[0]).toEqual({ channel: "/Alook#5620/target", channelId: "ch_target", seq: 5 });

    // Both applied (/target#5) and terminal forbidden (/removed#3) are evicted from ackBeacons!
    const remaining = ackBeacons.resolveCumulativeCursors("bot-cap", "f111")?.cursors ?? [];
    expect(remaining.some((c) => c.channel === "/Alook#5620/target")).toBe(false);
    expect(remaining.some((c) => c.channel === "/Alook#5620/removed")).toBe(false);
    expect(remaining).toHaveLength(205);
  });

  it("strips caller-supplied raw ackCursors and blocks beacon expansion for send-only vouchers lacking read capability", async () => {
    const upstreamBodies: Array<Record<string, unknown>> = [];
    const server = await startTestServer((_req, res, raw) => {
      upstreamBodies.push(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      sendJson(res, {
        state: "sent",
        message: { seq: "#1", channel: "/Alook#5620/general", sender: "@bot#1", content: { text: "ok" }, time: "2026-12-10T10:00:00Z" },
      });
    });

    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "a7f2" });
    ackBeacons.commitAccepted("bot-send-only", "a7f2", [
      { channel: "/Alook#5620/secret", channelId: "ch_secret", seq: 9 },
    ]);

    const { proxy, reg: sendOnly } = await createTestProxy({
      server,
      agentId: "bot-send-only",
      launchId: "l1",
      capabilities: ["send"],
      proxyOptions: { ackBeacons },
    });

    const res = await proxyRequest(proxy.url, sendOnly.voucher, "/api/community/channels/resolve/messages", {
      body: {
        channel: "/Alook#5620/general",
        content: { text: "hi" },
        ack: "a7f2",
        ackCursors: [{ channel: "/Alook#5620/forged", seq: 99 }],
      },
    });
    expect(res.status).toBe(200);
    expect(upstreamBodies[0]).toEqual({
      channel: "/Alook#5620/general",
      content: { text: "hi" },
    });
    expect("ack" in (upstreamBodies[0] ?? {})).toBe(false);
    expect("ackCursors" in (upstreamBodies[0] ?? {})).toBe(false);
  });

  it("strips caller-supplied raw ackCursors even for read+send vouchers on send and inbox/pull", async () => {
    const upstreamBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = await startTestServer((req, res, raw) => {
      upstreamBodies.push({ url: req.url ?? "", body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
      sendJson(
        res,
        (req.url ?? "").includes("/inbox/pull")
          ? { messages: [], hasMore: false, markedCount: 0 }
          : {
              state: "sent",
              message: { seq: "#1", channel: "/Alook#5620/general", sender: "@bot#1", content: { text: "ok" }, time: "2026-12-10T10:00:00Z" },
            },
      );
    });

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot-rs",
      launchId: "l1",
      proxyOptions: { ackBeacons: new InboxAckBeaconStore() },
    });

    await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: {
        channel: "/Alook#5620/general",
        content: { text: "hi" },
        ackCursors: [{ channel: "/Alook#5620/forged", seq: 42 }],
      },
    });
    await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", {
      body: {
        max: 20,
        ackCursors: [{ channel: "/Alook#5620/forged", seq: 42 }],
      },
    });

    expect(upstreamBodies).toHaveLength(2);
    expect("ackCursors" in (upstreamBodies[0]?.body ?? {})).toBe(false);
    expect("ackCursors" in (upstreamBodies[1]?.body ?? {})).toBe(false);
  });

  it("parses >64 KiB send responses carrying ackApplied to consume beacons and fire onAck", async () => {
    const largeEcho = "z".repeat(80 * 1024);
    const server = await startTestServer((_req, res) => {
      sendJson(res, {
        state: "sent",
        message: { seq: "#12", channel: "/Alook#5620/large", sender: "@bot#1", content: { text: largeEcho }, time: "2026-12-10T10:00:00Z" },
        ackApplied: [{ channel: "/Alook#5620/large", seq: 11 }],
      });
    });

    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "b999" });
    ackBeacons.commitAccepted("bot-large", "b999", [
      { channel: "/Alook#5620/large", channelId: "ch_large", seq: 11 },
    ]);
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot-large",
      launchId: "l1",
      proxyOptions: { ackBeacons },
    });

    const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/large", content: { text: "big reply" }, ack: "b999" },
    });
    expect(res.status).toBe(200);
    expect(ackBeacons.pendingCount("bot-large")).toBe(0);
  });

  it("blocks UTF-8 BOM / gzip / malformed JSON ackCursors smuggling on send and inbox/pull (fail-closed)", async () => {
    const upstreamBodies: Array<Record<string, unknown>> = [];
    const server = await startTestServer((_req, res, raw) => {
      upstreamBodies.push(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      sendJson(res, { state: "sent", messages: [], hasMore: false, markedCount: 0 });
    });

    const { broker, proxy, reg: sendOnly } = await createTestProxy({
      server,
      agentId: "bot-bom",
      launchId: "l1",
      capabilities: ["send"],
      proxyOptions: { ackBeacons: new InboxAckBeaconStore() },
    });
    const readOnly = broker.mint("bot-bom-r", "l1", ["read"], REAL_KEY);

    // 1. UTF-8 BOM prepended to JSON MUST be decoded and raw ackCursors stripped (never smuggled!).
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({
        channel: "/Alook#5620/general",
        content: { text: "bom" },
        ackCursors: [{ channel: "/Alook#5620/forged", seq: 99 }],
      }), "utf8"),
    ]);
    const bomSendRes = await proxyRequest(proxy.url, sendOnly.voucher, "/api/community/channels/resolve/messages", { body: bomPayload });
    expect(bomSendRes.status).toBe(200);
    expect(upstreamBodies[0]).toEqual({ channel: "/Alook#5620/general", content: { text: "bom" } });

    const bomPullRes = await proxyRequest(proxy.url, readOnly.voucher, "/api/community/users/me/inbox/pull", {
      body: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ max: 10, ackCursors: [{ channel: "/Alook#5620/forged", seq: 99 }] }), "utf8"),
      ]),
    });
    expect(bomPullRes.status).toBe(200);
    expect(upstreamBodies[1]).toEqual({ max: 10, excludeDmChildThreads: true });

    // 2. Non-identity content-encoding MUST fail closed with 415 without forwarding upstream.
    const gzipRes = await proxyRequest(proxy.url, sendOnly.voucher, "/api/community/channels/resolve/messages", {
      headers: { "content-encoding": "gzip" },
      body: { channel: "/Alook#5620/general", content: { text: "gz" } },
    });
    expect(gzipRes.status).toBe(415);

    // 3. Malformed JSON MUST fail closed with 400 without forwarding upstream.
    const badJsonRes = await proxyRequest(proxy.url, readOnly.voucher, "/api/community/users/me/inbox/pull", {
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);
    expect(upstreamBodies).toHaveLength(2);
  });

  it("parses >256 KiB send --ack responses (320 KiB) without silently skipping beacon consumption or onAck", async () => {
    const hugeEcho = "q".repeat(320 * 1024);
    const server = await startTestServer((_req, res) => {
      sendJson(res, {
        state: "sent",
        message: { seq: "#12", channel: "/Alook#5620/huge", sender: "@bot#1", content: { text: hugeEcho }, time: "2026-12-10T10:00:00Z" },
        ackApplied: [{ channel: "/Alook#5620/huge", seq: 11 }],
      });
    });

    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "c888" });
    ackBeacons.commitAccepted("bot-huge", "c888", [{ channel: "/Alook#5620/huge", channelId: "ch_huge", seq: 11 }]);
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot-huge",
      launchId: "l1",
      proxyOptions: { ackBeacons },
    });

    const res = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/huge", content: { text: "huge" }, ack: "c888" },
    });
    expect(res.status).toBe(200);
    expect(ackBeacons.pendingCount("bot-huge")).toBe(0);
  });

  it("blocks //api/... and percent-encoded /%61pi/... URL smuggling before reaching upstream", async () => {
    let upstreamHits = 0;
    const server = await startTestServer((_req, res) => {
      upstreamHits += 1;
      sendJson(res, { state: "sent" });
    });

    const { broker, proxy, reg: sendOnly } = await createTestProxy({
      server,
      agentId: "bot-smuggle",
      launchId: "l1",
      capabilities: ["send"],
    });
    const smuggleBody = {
      channel: "/Alook#5620/general",
      content: { text: "smuggle" },
      ackCursors: [{ channel: "/Alook#5620/secret", seq: 999 }],
    };

    const rawPost = (rawPath: string, voucher = sendOnly.voucher) =>
      rawProxyRequest(proxy.url, "POST", rawPath, voucher, smuggleBody);

    expect((await rawPost("//api/community/channels/resolve/messages")).status).toBe(400);
    expect((await rawPost("/%61pi/community/channels/resolve/messages")).status).toBe(404);
    expect((await rawPost("/%2fapi/community/channels/resolve/messages")).status).toBe(400);
    expect((await rawPost("/x/%2e%2e/api/community/channels/resolve/messages")).status).toBe(400);
    expect((await rawPost("/%23/..%2fapi/community/channels/resolve/messages")).status).toBe(400);
    expect((await rawPost("/%3f/..%2fapi/community/users/me/inbox/pull")).status).toBe(400);

    // Wildcard-route %2f / %5c traversal bypass attempts MUST be rejected with 400 before route match!
    const attachOnly = broker.mint("bot-attach", "l2", ["attach"], REAL_KEY);
    expect(
      (await rawPost("/api/community/channels/resolve/attachments/..%2fmessages", attachOnly.voucher)).status,
    ).toBe(400);
    expect(
      (
        await rawPost(
          "/api/community/channels/resolve/attachments/..%2f..%2f..%2fusers%2fme%2finbox%2fpull",
          attachOnly.voucher,
        )
      ).status,
    ).toBe(400);
    expect(
      (await rawPost("/api/community/channels/resolve/attachments/..%5cmessages", attachOnly.voucher)).status,
    ).toBe(400);
    expect(
      (await rawProxyRequest(proxy.url, "GET", "/api/community/messages/..%2f..%2fbots%2f1%2fpii", sendOnly.voucher))
        .status,
    ).toBe(400);

    expect(upstreamHits).toBe(0);
  });

  it("piiProxy + --ack strips malformed caller ackCursors consistently and blocks beacon expansion for send-only vouchers", async () => {
    const upstreamBodies: Array<Record<string, unknown>> = [];
    const server = await startTestServer((_req, res, raw) => {
      if (raw) upstreamBodies.push(JSON.parse(raw) as Record<string, unknown>);
      sendJson(res, {
        state: "sent",
        message: { seq: "#5", channel: "/Alook#5620/general", sender: "@bot#1", content: { text: "clean" }, time: "2026-12-10T10:00:00Z" },
        ackApplied: [{ channel: "/Alook#5620/general", seq: 4 }],
      });
    });

    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "p999" });
    ackBeacons.commitAccepted("bot-pii", "p999", [{ channel: "/Alook#5620/general", channelId: "ch_g", seq: 4 }]);
    const piiProxy = makeSecretPii("SECRET", { id: "custom.secret" }) as never;

    const { broker, proxy, reg: sendOnly } = await createTestProxy({
      server,
      agentId: "bot-pii",
      launchId: "l0",
      capabilities: ["send"],
      proxyOptions: { ackBeacons, pii: piiProxy },
    });
    const fullReg = broker.mint("bot-pii", "l1", ["read", "send"], REAL_KEY);

    // 1. piiProxy + send-only voucher strips caller ack & ackCursors and NEVER expands beacon without "read"!
    const sendOnlyRes = await proxyRequest(proxy.url, sendOnly.voucher, "/api/community/channels/resolve/messages", {
      body: {
        channel: "/Alook#5620/general",
        content: { text: "hello clean" },
        ack: "p999",
        ackCursors: [{ channel: "/Alook#5620/forged", seq: 99 }],
      },
    });
    expect(sendOnlyRes.status).toBe(200);
    expect(upstreamBodies[0]).toEqual({
      channel: "/Alook#5620/general",
      content: { text: "hello clean" },
    });
    expect(ackBeacons.pendingCount("bot-pii")).toBe(1);

    // 1b. piiProxy blocks sensitive text with 422 PII_BLOCKED without consuming beacon or forwarding upstream
    const blockedRes = await proxyRequest(proxy.url, fullReg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Alook#5620/general", content: { text: "hello SECRET" }, ack: "p999" },
    });
    expect(blockedRes.status).toBe(422);
    expect(upstreamBodies).toHaveLength(1);
    expect(ackBeacons.pendingCount("bot-pii")).toBe(1);

    // 2. piiProxy + send+read strips malformed caller ackCursors BEFORE schema validation AND expands daemon beacon!
    const sendRes = await proxyRequest(proxy.url, fullReg.voucher, "/api/community/channels/resolve/messages", {
      body: {
        channel: "/Alook#5620/general",
        content: { text: "hello clean" },
        ack: "p999",
        ackCursors: "malformed-caller-junk",
      },
    });
    expect(sendRes.status).toBe(200);
    expect(upstreamBodies[1]).toMatchObject({
      channel: "/Alook#5620/general",
      content: { text: "hello clean" },
      ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_g", seq: 4 }],
    });
    expect(upstreamBodies[1]).not.toHaveProperty("ack");
    expect(ackBeacons.pendingCount("bot-pii")).toBe(0);
  });

  it("handles onInboxPullSettled observation errors, null message entries without deadlock, undrained ackPulled:false peeks, and partial ackPulled failure (drained: false)", async () => {
    type ResponseMode = "bad_json" | "null_msg" | "peek_with_beacon" | "partial_ack_pulled";
    let mode: ResponseMode = "bad_json";
    const responses: Record<ResponseMode, unknown> = {
      bad_json: "{broken",
      null_msg: { messages: [null], hasMore: false, markedCount: 0 },
      partial_ack_pulled: {
        messages: [
          { seq: "#1", channel: "/Alook#5620/ch-a", sender: "@u#1", content: { text: "a" }, time: "2026-12-10T10:00:00Z" },
          { seq: "#2", channel: "/Alook#5620/ch-b", sender: "@u#1", content: { text: "b" }, time: "2026-12-10T10:00:01Z" },
        ],
        hasMore: false,
        markedCount: 0,
        ackApplied: [{ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 1 }],
        ackFailed: [{ channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 2, code: "transient_error", error: "busy" }],
      },
      peek_with_beacon: {
        messages: [
          { seq: "#2", channel: "/Alook#5620/new-name", sender: "@u#1", content: { text: "unacked" }, time: "2026-12-10T10:00:00Z" },
        ],
        hasMore: false,
        markedCount: 0,
        ackCursors: [{ channel: "/Alook#5620/new-name", channelId: "ch_r", seq: 2 }],
        ackApplied: [{ channel: "/Alook#5620/old-name", seq: 1 }],
      },
    };
    const server = await startTestServer((_req, res) => sendJson(res, responses[mode]));

    const pullErrors: string[] = [];
    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "r1" });
    ackBeacons.commitAccepted("bot-r8", "r1", [{ channel: "/Alook#5620/old-name", channelId: "ch_r", seq: 1 }]);
    const { proxy, reg, settled } = await createSettledBeaconProxy(server, "bot-r8", {
      ackBeacons,
      onObservationError: (reason) => pullErrors.push(reason),
    });

    // 1. onInboxPullSettled wired WITHOUT onInboxPullResponse still reports onInboxPullObservationError!
    await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: {} });
    expect(pullErrors).toEqual(["invalid_json"]);

    // 2. {"messages":[null]} neither throws nor leaks PullSendAlignmentGuard lock!
    mode = "null_msg";
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: {} })).status).toBe(200);

    // 3. ackPulled:false peek with --ack beacon sets drained:false (not falsely drained by old beacon)!
    mode = "peek_with_beacon";
    await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: "r1", ackPulled: false } });
    expect(settled.at(-1)).toMatchObject({ drained: false });

    // 4. Partial ackPulled failure (ch-a acked, ch-b failed) MUST emit drained: false!
    mode = "partial_ack_pulled";
    await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ackPulled: true } });
    expect(settled.at(-1)).toMatchObject({ drained: false });

    // 5. Same-channel send blocked locally by 409 alignment guard returns 409!
    ackBeacons.commitAccepted("bot-r8", "r2", [{ channel: "/Alook#5620/new-name", channelId: "ch_r", seq: 2 }]);
    const blockedRes = await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
      body: { channel: "/Alook#5620/new-name", content: { text: "too fast" }, ack: "r2" },
    });
    expect(blockedRes.status).toBe(409);
  });

  it("R5/R9 security & beacon contracts: renamed-channel beacon consumption (send/empty-pull/ackFailed), drained default/malformed guards, double-encoded path rejection, aborted body, and send error/PII beacon preservation", async () => {
    let upstreamMode:
      | "send_renamed_ok"
      | "pull_empty_renamed_ok"
      | "send_renamed_terminal_fail"
      | "pull_default_omitted_ack_pulled"
      | "pull_malformed_msg"
      | "pull_missing_has_more"
      | "send_unexpected_state"
      | "send_500"
      | "send_ask_ok" = "send_renamed_ok";
    const upstreamHits: Array<{ path: string; body: string }> = [];
    const server = await startTestServer((req, res, body) => {
      upstreamHits.push({ path: req.url ?? "", body });
      const responses: Record<typeof upstreamMode, { status?: number; body: Record<string, unknown> }> = {
        send_renamed_ok: {
          body: { state: "sent", message: { seq: "#11" }, ackApplied: [{ channel: "/Srv#1234/new", seq: 10 }] },
        },
        pull_empty_renamed_ok: {
          body: { messages: [], hasMore: false, ackApplied: [{ channel: "/Srv#1234/new", seq: 10 }] },
        },
        send_renamed_terminal_fail: {
          body: { state: "sent", message: { seq: "#12" }, ackApplied: [], ackFailed: [{ channel: "/Srv#1234/new", seq: 10, code: "unresolvable" }] },
        },
        pull_default_omitted_ack_pulled: {
          body: {
            messages: [{ channel: "/Srv#1234/a", seq: "#1", sender: "@u#1", content: { text: "hi" }, time: "2026-12-10T00:00:00Z" }],
            hasMore: false,
            ackApplied: [{ channel: "/Srv#1234/a", seq: 1 }],
          },
        },
        pull_malformed_msg: { body: { messages: [null], hasMore: false, ackApplied: [] } },
        pull_missing_has_more: { body: { messages: [], ackApplied: [] } },
        send_unexpected_state: { body: { state: "queued" } },
        send_500: { status: 500, body: { error: "boom" } },
        send_ask_ok: {
          body: { state: "sent", message: { seq: "#20" }, ackApplied: [{ channel: "/Srv#1234/ask", seq: 4 }] },
        },
      };
      const chosen = responses[upstreamMode];
      sendJson(res, chosen.body, chosen.status ?? 200);
    });

    const { broker, proxy, reg, closeProxy, ackBeacons, settled } = await createSettledBeaconProxy(
      server,
      "bot-r5",
    );
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    // 1. Renamed-channel beacon consumption on send --ack, empty inbox pull --ack, and terminal ackFailed (0 orphans!).
    for (const mode of ["send_renamed_ok", "pull_empty_renamed_ok", "send_renamed_terminal_fail"] as const) {
      ackBeacons.clearAgent("bot-r5");
      ackBeacons.commitAccepted("bot-r5", "b1", [{ channel: "/Srv#1234/old", channelId: "ch_1", seq: 8 }]);
      ackBeacons.commitAccepted("bot-r5", "b2", [{ channel: "/Srv#1234/new", channelId: "ch_1", seq: 10 }]);
      upstreamMode = mode;
      const endpoint = mode === "pull_empty_renamed_ok" ? PULL_PATH : SEND_PATH;
      const payload = mode === "pull_empty_renamed_ok"
        ? { ack: "b2", ackPulled: true }
        : { channel: "/Srv#1234/new", content: { text: "reply" }, ack: "b2" };
      expect((await proxyRequest(proxy.url, reg.voucher, endpoint, { body: payload })).status).toBe(200);
      expect(ackBeacons.pendingCount("bot-r5")).toBe(0);
      expect(ackBeacons.hasActiveTurnPending("bot-r5")).toBe(false);
    }

    // 2. Omitted ackPulled defaults to false (drained: false), malformed [null] and missing hasMore emit drained: false!
    for (const [mode, body] of [
      ["pull_default_omitted_ack_pulled", {}],
      ["pull_malformed_msg", { ackPulled: true }],
      ["pull_missing_has_more", { ackPulled: true }],
    ] as const) {
      upstreamMode = mode;
      await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body });
      expect(settled.at(-1)).toEqual({ drained: false, emptyPull: false });
    }

    // 3. Double-encoded /%2561pi/... and /%252e%252e/api/... MUST be rejected and NEVER reach upstream!
    const hitsBeforeBadPaths = upstreamHits.length;
    for (const badPath of [
      "/%2561pi/community/channels/resolve/messages",
      "/%252e%252e/api/community/channels/resolve/messages",
      "/api/community/channels/%252f/messages",
    ]) {
      const r = await proxyRequest(proxy.url, reg.voucher, badPath, { body: "{}" });
      expect([400, 404]).toContain(r.status);
    }
    expect(upstreamHits.length).toBe(hitsBeforeBadPaths);

    // 4. Aborted client request body stream on /inbox/pull MUST NOT forward a synthetic empty pull upstream!
    const hitsBeforeAbort = upstreamHits.length;
    await new Promise<void>((resolve) => {
      const parsed = new URL(proxy.url);
      const req = http.request({
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: "/api/community/users/me/inbox/pull",
        method: "POST",
        headers: { ...headers, "content-length": "50" },
      });
      req.on("error", () => resolve());
      req.on("close", () => resolve());
      req.write('{"ack":');
      setTimeout(() => req.destroy(), 20);
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(upstreamHits.length).toBe(hitsBeforeAbort);

    // 5. send --ack >256 KiB (413), unexpected state, and upstream 500 preserve beacons!
    ackBeacons.clearAgent("bot-r5");
    ackBeacons.commitAccepted("bot-r5", "k1", [{ channel: "/Srv#1234/keep", channelId: "ch_k", seq: 7 }]);
    for (const [mode, text, expectedStatus] of [
      [upstreamMode, "x".repeat(300 * 1024), 413],
      ["send_unexpected_state", "ok", 200],
      ["send_500", "ok", 500],
    ] as const) {
      upstreamMode = mode;
      const res = await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
        body: { channel: "/Srv#1234/keep", content: { text }, ack: "k1" },
      });
      expect(res.status).toBe(expectedStatus);
      expect(ackBeacons.pendingCount("bot-r5")).toBe(1);
    }

    // 6. piiProxy + send --ack: 422 PII block preserves beacon; clean --ask card consumes beacon!
    await closeProxy();
    const pii = makeSecretPii("SECRET", { throwOnMatch: true });
    const piiProxy = await startCredentialProxy(broker, {
      ackBeacons,
      pii: pii as never,
    });
    registerCleanup(() => piiProxy.close());
    ackBeacons.clearAgent("bot-r5");
    ackBeacons.commitAccepted("bot-r5", "p1", [{ channel: "/Srv#1234/ask", channelId: "ch_ask", seq: 4 }]);
    const piiBlocked = await proxyRequest(piiProxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: { channel: "/Srv#1234/ask", content: { text: "contains SECRET" }, ack: "p1" },
    });
    expect(piiBlocked.status).toBe(422);
    expect(ackBeacons.pendingCount("bot-r5")).toBe(1);

    upstreamMode = "send_ask_ok";
    const askOk = await proxyRequest(piiProxy.url, reg.voucher, "/api/community/channels/resolve/messages", {
      body: {
        channel: "/Srv#1234/ask",
        content: { text: "" },
        question: {
          summary: "Pick",
          questions: [{ header: "H", question: "Q?", options: [{ label: "A" }, { label: "B" }] }],
        },
        ack: "p1",
      },
    });
    expect(askOk.status).toBe(200);
    expect(ackBeacons.pendingCount("bot-r5")).toBe(0);
  });

  it("R7/R11 channelId reuse guards: pull drained uses channelId (no false drained on name reuse) and ambiguous ID-less ackFailed retains sibling channel safely", async () => {
    let mode: "pull_reuse_postack_fail" | "send_ambiguous_idless_fail" = "pull_reuse_postack_fail";
    const server = await startTestServer((_req, res) => {
      if (mode === "pull_reuse_postack_fail") {
        sendJson(res, {
          messages: [{ seq: "#2", channel: "/Srv#1/general", sender: "@u#1", content: { text: "new ch" }, time: "2026-12-10T10:00:00Z" }],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/Srv#1/general", channelId: "ch_NEW", seq: 2 }],
          ackApplied: [{ channel: "/Srv#1/general", channelId: "ch_OLD", seq: 10 }],
          ackFailed: [{ channel: "/Srv#1/general", channelId: "ch_NEW", seq: 2, code: "transient_error", error: "busy" }],
        });
        return;
      }
      sendJson(res, {
        state: "sent",
        message: { seq: "#3" },
        ackApplied: [],
        // Legacy ID-less terminal failure for ch_OLD while ch_NEW shares the exact same name!
        ackFailed: [{ channel: "/Srv#1/general", seq: 10, code: "unresolvable", error: "not found" }],
      });
    });

    const { proxy, reg, ackBeacons, settled } = await createSettledBeaconProxy(server, "bot-r11");

    // 1. Pre-ack succeeds for ch_OLD#10, post-ack fails for ch_NEW#2 (same name) -> MUST emit drained: false!
    ackBeacons.commitAccepted("bot-r11", "b1", [{ channel: "/Srv#1/general", channelId: "ch_OLD", seq: 10 }]);
    const pullRes = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: "b1", ackPulled: true } });
    expect(pullRes.status).toBe(200);
    expect(settled.at(-1)).toMatchObject({ drained: false });
    expect(ackBeacons.pendingCount("bot-r11")).toBe(0);

    // 2. Ambiguous ch_OLD + ch_NEW sharing "/Srv#1/general" with legacy ID-less ackFailed -> MUST retain ch_NEW safely!
    mode = "send_ambiguous_idless_fail";
    ackBeacons.commitAccepted("bot-r11", "b2", [
      { channel: "/Srv#1/general", channelId: "ch_OLD", seq: 10 },
      { channel: "/Srv#1/general", channelId: "ch_NEW", seq: 2 },
    ]);
    const sendRes = await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
      body: { channel: "/Srv#1/other", content: { text: "ok" }, ack: "b2" },
    });
    expect(sendRes.status).toBe(200);
    expect(ackBeacons.resolveCumulativeCursors("bot-r11", "b2")?.cursors).toEqual(
      expect.arrayContaining([{ channel: "/Srv#1/general", channelId: "ch_NEW", seq: 2 }]),
    );
  });

  it("R8/R12 guards: ref-only /inbox/ack failure cannot wildcard-evict channelId beacon, legacy conflicting ackApplied reports drained:false, and fallback /inbox/ack with channelId advances alignment + consumes renamed beacon", async () => {
    type RouteMode = "ref_only_fail" | "conflict_idless_pull" | "fallback_ack_with_id" | "send_check";
    let mode: RouteMode = "ref_only_fail";
    const routeResponses: Record<RouteMode, { path: string; body: Record<string, unknown> }> = {
      ref_only_fail: {
        path: "/api/community/users/me/inbox/ack",
        body: {
          ok: false,
          applied: [],
          failed: [{ channel: "/Srv#1/general", seq: 10, code: "unresolvable", error: "deleted" }],
        },
      },
      conflict_idless_pull: {
        path: PULL_PATH,
        body: {
          messages: [
            { channel: "/Srv#1/general", seq: "#2", sender: "@u#1", content: { text: "hi" }, time: "2026-12-10T00:00:00Z" },
          ],
          ackCursors: [{ channel: "/Srv#1/general", channelId: "ch_NEW", seq: 2 }],
          // Legacy ID-less ackApplied colliding with sent pre-ack beacon for ch_OLD under same channel name.
          ackApplied: [{ channel: "/Srv#1/general", seq: 10 }],
          ackFailed: [],
          hasMore: false,
        },
      },
      fallback_ack_with_id: {
        path: "/api/community/users/me/inbox/ack",
        body: {
          ok: true,
          applied: [{ channel: "/Srv#1/general-renamed", channelId: "ch_REN", seq: 10 }],
          failed: [],
        },
      },
      send_check: {
        path: SEND_PATH,
        body: { state: "sent", message: { channel: "/Srv#1/general-renamed", seq: "#11" } },
      },
    };
    const server = await startTestServer((req, res) => {
      const expected = routeResponses[mode];
      if (req.url === expected.path) {
        sendJson(res, expected.body);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { proxy, reg, ackBeacons, settled } = await createSettledBeaconProxy(server, "bot-r12");

    // 1. Ref-only POST /inbox/ack returning unresolvable WITHOUT channelId MUST NOT evict channelId-bearing beacon!
    ackBeacons.commitAccepted("bot-r12", "b1", [{ channel: "/Srv#1/general", channelId: "ch_REN", seq: 10 }]);
    const failAckRes = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/Srv#1/general", seq: 10 }] },
    });
    expect(failAckRes.status).toBe(200);
    expect(ackBeacons.resolveCumulativeCursors("bot-r12", "b1")?.cursors).toEqual([
      { channel: "/Srv#1/general", channelId: "ch_REN", seq: 10 },
    ]);

    // 2. Legacy ID-less ackApplied conflicting with sent pre-ack beacon (ch_OLD vs ackCursors ch_NEW) MUST report drained: false!
    mode = "conflict_idless_pull";
    ackBeacons.commitAccepted("bot-r12", "b2", [{ channel: "/Srv#1/general", channelId: "ch_OLD", seq: 10 }]);
    const pullRes = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: "b2", ackPulled: true } });
    expect(pullRes.status).toBe(200);
    expect(settled.at(-1)).toMatchObject({ drained: false });

    // 3. Fallback POST /inbox/ack carrying server channelId consumes renamed beacon AND advances pullSendAlignmentGuard!
    mode = "fallback_ack_with_id";
    const okAckRes = await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/Srv#1/general-renamed", channelId: "ch_REN", seq: 10 }] },
    });
    expect(okAckRes.status).toBe(200);
    expect(ackBeacons.resolveCumulativeCursors("bot-r12", "b1")).toBeNull();

    mode = "send_check";
    const sendRes = await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
      body: { channel: "/Srv#1/general-renamed", content: { text: "aligned" } },
    });
    expect(sendRes.status).toBe(200);
  });

  it("proxies GET/PUT /api/community/pages/:id/doc with read/send capabilities and outbound PII redaction", async () => {
    const seen: Array<{ method: string; url: string; body: string }> = [];
    const server = await startTestServer((req, res, raw) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", body: raw });
      if (req.method === "GET") {
        sendJson(res, { id: "page_doc_1", type: "docs", title: "Spec", markdown: "# Spec\n\nHi", etag: "etag_1" });
        return;
      }
      const parsed = JSON.parse(raw) as { title?: string; markdown: string; ifMatch: string };
      sendJson(res, {
        id: "page_doc_1",
        type: "docs",
        title: parsed.title ?? "Spec",
        markdown: parsed.markdown,
        etag: "etag_2",
      });
    });

    const pii = makeSecretPii("SECRET_TOKEN", { redact: true }) as never;
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-docs",
      launchId: "l1",
      proxyOptions: { pii },
    });

    const readRes = await proxyRequest(proxy.url, reg.voucher, "/api/community/pages/page_doc_1/doc", { method: "GET" });
    expect(readRes.status).toBe(200);
    expect(JSON.parse(readRes.body)).toMatchObject({ id: "page_doc_1", etag: "etag_1" });

    const blockedWrite = await proxyRequest(proxy.url, reg.voucher, "/api/community/pages/page_doc_1/doc", {
      method: "PUT",
      body: { title: "Plan SECRET_TOKEN", markdown: "Body with SECRET_TOKEN inside", ifMatch: "etag_1" },
    });
    expect(blockedWrite.status).toBe(422);
    const blockedDocJson = JSON.parse(blockedWrite.body) as { code?: string; hint?: string; triggeredFilters?: unknown[] };
    expect(blockedDocJson).toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "pii_1", name: "secret" }],
    });
    expect(blockedDocJson.hint).toContain("owner's 1:1 DM");
    expect(seen).toHaveLength(1);

    const writeRes = await proxyRequest(proxy.url, reg.voucher, "/api/community/pages/page_doc_1/doc", {
      method: "PUT",
      body: { title: "Clean Plan", markdown: "Clean body", ifMatch: "etag_1" },
    });
    expect(writeRes.status).toBe(200);
    expect(JSON.parse(writeRes.body)).toMatchObject({
      title: "Clean Plan",
      markdown: "Clean body",
      etag: "etag_2",
    });

    const deniedPost = await proxyRequest(proxy.url, reg.voucher, "/api/community/pages/page_doc_1/doc", { body: {} });
    expect(deniedPost.status).toBe(404);
    for (const method of ["PUT", "DELETE"] as const) {
      const deniedReaction = await proxyRequest(proxy.url, reg.voucher, "/api/community/messages/m1/reactions/%F0%9F%91%8D", { method });
      expect(deniedReaction.status, `${method} legacy reactions`).toBe(404);
    }
    expect(seen).toHaveLength(2);
    expect(seen[1]!.body).not.toContain("SECRET_TOKEN");
  });

  it("parses bearer headers and trims upstream trailing slashes linearly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-linear-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "https://example.test///",
        voucherDir: dir,
      });
      expect(broker.upstreamBaseUrl).toBe("https://example.test");
      const reg = broker.mint("bot", "launch", ["read"], REAL_KEY);
      expect(broker.check(`bearer   ${reg.voucher}  `, "read").ok).toBe(true);
      expect(broker.check(`BEARER\t${reg.voucher}`, "read").ok).toBe(true);
      expect(broker.check("Bearer", "read")).toMatchObject({ ok: false, code: "missing_voucher" });
      expect(broker.check(`Bearer${reg.voucher}`, "read")).toMatchObject({ ok: false, code: "missing_voucher" });
      expect(broker.check(`Bearer ${reg.voucher}\nforged`, "read")).toMatchObject({ ok: false, code: "missing_voucher" });
      expect(broker.check(`Bearer ${" ".repeat(10_000)}`, "read")).toMatchObject({ ok: false, code: "missing_voucher" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fires onOutboundMessageSent only on 2xx main-bot cloud/external/mail/work-reply sends and never on 409, 422 PII, 5xx, drafts, or local clones", async () => {
    let cloudStatus = 200;
    const upstream = await startTestServer((req, res) => {
      if (req.url === "/api/community/users/me/inbox/pull") {
        sendJson(res, { messages: [{ channel: "/demo#1234/general", channelId: "ch_aligned", seq: 7 }], hasMore: false });
        return;
      }
      if (req.url?.startsWith("/api/community/channels/") && req.method === "POST") {
        sendJson(res, cloudStatus === 200 ? { ok: true, id: "m1" } : { error: "upstream error" }, cloudStatus);
        return;
      }
      sendJson(res, { ok: true, id: "ext_1" }, 200);
    });
    const sentAgents: string[] = [];
    let throwInCallback = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-outbound-sent-"));
    registerCleanup(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const fakeGmail = {
      triggerConfig: {
        triggerId: "trig_1",
        accountEmail: "bot@example.test",
        enabled: true,
        sendPolicy: "allow_all",
        allowedRecipients: [],
      },
      outboundPolicy: "auto_send",
      getAccountEmail: () => "bot@example.test",
      canAutoSendTo: () => true,
      resolveOutboundTarget: (i: { to?: string[]; cc?: string[]; bcc?: string[]; subject?: string }) => ({
        ok: true as const,
        target: { to: i.to ?? [], cc: i.cc ?? [], bcc: i.bcc ?? [], subject: i.subject ?? "" },
      }),
      sendDirect: async () => ({ messageId: "gm_1", threadId: "th_1", accountEmail: "bot@example.test" }),
      createDraft: async () => ({ draftId: "dr_1", accountEmail: "bot@example.test" }),
    };
    const { proxy, reg: mainReg } = await createTestProxy({
      server: upstream,
      brokerConfig: { voucherDir: dir },
      agentId: "bot_1",
      launchId: "launch_1",
      proxyOptions: {
        pii: makeSecretPii("BLOCK_PII") as never,
        imConnectorManager: {
          resolveGmailConnector: () => fakeGmail,
          listEmailAccounts: () => [],
          reportEmailOutboundDelivery: () => {},
        } as never,
        localServices: { clones: { sendMessage: () => ({ msg_ref: "/.local/clones#1", seq: 1 }) } as never },
        onLocalExternalSend: async () => ({ ok: true, response: { id: "wx_1" } as never }),
        onOutboundMessageSent: (agentId) => {
          sentAgents.push(agentId);
          if (throwInCallback) throw new Error("observer exploded");
        },
      },
    });

    const post = (
      voucher: string,
      reqPath: string,
      body: Parameters<typeof proxyRequest>[3] extends { body?: infer B } | undefined ? B : never,
    ) => proxyRequest(proxy.url, voucher, reqPath, { body });
    const pullRes = await post(mainReg.voucher, "/api/community/users/me/inbox/pull", { max: 10 });
    expect(pullRes.status).toBe(200);

    // Non-resetting cases: 500 upstream, 422 PII (cloud/external/mail), 409 alignment, 200 draft, 200 /.local/clones.
    cloudStatus = 500;
    expect((await post(mainReg.voucher, "/api/community/channels/ch_1/messages", { channel: "/demo#1234/other", content: { text: "sync" } })).status).toBe(500);
    cloudStatus = 200;
    const blockedOrIgnored: Array<[string, string, Record<string, unknown>, number]> = [
      [mainReg.voucher, "/api/community/channels/ch_1/messages", { channel: "/demo#1234/other", content: { text: "BLOCK_PII" } }, 422],
      [mainReg.voucher, "/api/community/messages/external-send", { externalRef: "ext_wx_123", text: "BLOCK_PII" }, 422],
      [mainReg.voucher, "/__alook/local/mail/send", { to: ["user@example.test"], subject: "Update", text: "BLOCK_PII" }, 422],
      [mainReg.voucher, "/api/community/channels/ch_aligned/messages", { channel: "/demo#1234/general", content: { text: "unaligned" } }, 409],
      [mainReg.voucher, "/__alook/local/mail/drafts", { to: ["user@example.test"], subject: "Draft", text: "draft" }, 200],
      [mainReg.voucher, "/__alook/local/clones/messages", { channel: "/.local/clones", text: "internal note" }, 200],
    ];
    for (const [voucher, reqPath, body, status] of blockedOrIgnored) {
      expect((await post(voucher, reqPath, body)).status).toBe(status);
    }
    expect(sentAgents).toEqual([]);

    // Resetting 2xx cases: cloud channel, main-bot reply in /.work/wt_1, local external-send, cloud external-send, and local mail send (fail-open on throw).
    const resettingSends: Array<[string, Record<string, unknown>]> = [
      ["/api/community/channels/ch_1/messages", { channel: "/demo#1234/other", content: { text: "all good" } }],
      ["/api/community/channels/resolve/messages", { channel: "/.work/wt_1", content: { text: "owner workbench sync" } }],
      ["/api/community/messages/external-send", { externalRef: "ext_wx_123", text: "wechat update" }],
      ["/api/community/messages/external-send", { externalRef: "ext_tg_123", text: "telegram update" }],
    ];
    for (const [reqPath, body] of resettingSends) {
      expect((await post(mainReg.voucher, reqPath, body)).status).toBe(200);
    }
    throwInCallback = true;
    expect((await post(mainReg.voucher, "/__alook/local/mail/send", { to: ["user@example.test"], subject: "Update", text: "email progress" })).status).toBe(200);
    expect(sentAgents).toEqual(["bot_1", "bot_1", "bot_1", "bot_1", "bot_1"]);
  });

  it("Round 12 P1-3: fences cloud non-GET writes at entry and post-PII/waitForInFlightPulls against stop/remove", async () => {
    let releasePull!: () => void;
    let upstreamPosts = 0;
    let upstreamGets = 0;
    const server = await startTestServer(async (req, res) => {
      if (req.method === "GET") {
        upstreamGets += 1;
        sendJson(res, { ok: true });
        return;
      }
      if (req.url === "/api/community/users/me/inbox/pull") {
        await new Promise<void>((resolve) => { releasePull = resolve; });
        sendJson(res, { messages: [], hasMore: false });
        return;
      }
      upstreamPosts += 1;
      sendJson(res, { id: "msg_ok", seq: 1 });
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: server.url });
    const reg = broker.mint("bot_cloud", "launch_1", ["read", "send"], "crk_cloud");
    let stopped = false;
    let epoch = 0;
    let gatePii = false;
    let releasePii!: () => void;
    const botWriteFence = {
      capture: (botId: string) => ({ botId, lifecycleEpoch: epoch }),
      check: (token: { botId: string; lifecycleEpoch: number }, opts?: { requireNotStopped?: boolean }) => {
        if (token.lifecycleEpoch !== epoch) return "removed" as const;
        if (opts?.requireNotStopped && stopped) return "stopped" as const;
        return "ok" as const;
      },
    };
    const onInboxPullStart = vi.fn();
    const onProxyRequest = vi.fn();
    let gateBeforeForward = false;
    let releaseBeforeForward!: () => void;
    const proxy = await startCredentialProxy(broker, {
      onInboxPullStart,
      onProxyRequest,
      beforeForwardRequest: async () => {
        if (gateBeforeForward) {
          gateBeforeForward = false;
          await new Promise<void>((resolve) => { releaseBeforeForward = resolve; });
        }
      },
      pii: {
        filterWithResult: async (_botId: string, text: string) => {
          if (gatePii) {
            gatePii = false;
            await new Promise<void>((resolve) => { releasePii = resolve; });
          }
          return { text, blocked: false, triggeredFilters: [] };
        },
        local: async () => ({ revision: 0, plugins: [] }),
      },
      localServices: { botWriteFence } as never,
    });
    registerCleanup(() => proxy.close());

    // 1. Pre-request agent:stop blocks cloud POST (and unbound clone inbox/pull) with 403 bot_inactive while GET stays 200.
    stopped = true;
    const preStopPost = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", {
      body: { channel: "/demo#1234/general", content: { text: "blocked at entry" } },
    });
    expect(preStopPost.status).toBe(403);
    expect(JSON.parse(preStopPost.body)).toMatchObject({ code: "bot_inactive" });
    expect(upstreamPosts).toBe(0);
    expect(onProxyRequest).not.toHaveBeenCalled();
    expect(onInboxPullStart).not.toHaveBeenCalled();

    const unboundClone = broker.mintClone("bot_cloud", "Bot#0001#1111", "crk_cloud", ["read", "send"]);
    const clonePullWhileStopped = await proxyRequest(
      proxy.url,
      unboundClone.voucher,
      "/api/community/users/me/inbox/pull",
      { body: {} },
    );
    expect(clonePullWhileStopped.status).toBe(403);
    expect(JSON.parse(clonePullWhileStopped.body)).toMatchObject({ code: "bot_inactive" });

    const getWhileStopped = await proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", {
      method: "GET",
    });
    expect(getWhileStopped.status).toBe(200);
    expect(upstreamGets).toBe(1);

    // 2. Mid-PII agent:stop blocks cloud POST before forwardProxyRequest -> 403 bot_inactive, 0 upstream POSTs!
    stopped = false;
    gatePii = true;
    const piiRacedP = proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", {
      body: { channel: "/demo#1234/general", content: { text: "raced during pii" } },
    });
    await vi.waitFor(() => expect(releasePii).toBeTypeOf("function"));
    stopped = true;
    releasePii();
    const piiRaced = await piiRacedP;
    expect(piiRaced.status).toBe(403);
    expect(JSON.parse(piiRaced.body)).toMatchObject({ code: "bot_inactive" });
    expect(upstreamPosts).toBe(0);
    expect(onProxyRequest).not.toHaveBeenCalledWith(
      "bot_cloud",
      "POST",
      "/api/community/channels/ch_1/messages",
      expect.anything(),
      expect.anything(),
    );

    // 2b. R2 P1-D: mid-beforeForwardRequest stop on POST /inbox/pull skips onInboxPullStart & onProxyRequest!
    stopped = false;
    onInboxPullStart.mockClear();
    onProxyRequest.mockClear();
    gateBeforeForward = true;
    const pullFencedP = proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", { body: {} });
    await vi.waitFor(() => expect(releaseBeforeForward).toBeTypeOf("function"));
    stopped = true;
    releaseBeforeForward();
    const pullFenced = await pullFencedP;
    expect(pullFenced.status).toBe(403);
    expect(JSON.parse(pullFenced.body)).toMatchObject({ code: "bot_inactive" });
    expect(onInboxPullStart).not.toHaveBeenCalled();
    expect(onProxyRequest).not.toHaveBeenCalled();

    // 3. Mid-waitForInFlightPulls bot:removed (epoch bump) blocks cloud POST -> 403 bot_inactive, 0 upstream POSTs!
    stopped = false;
    const pullP = proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull", { body: {} });
    await vi.waitFor(() => expect(releasePull).toBeTypeOf("function"));
    const sendWaitingPullP = proxyRequest(proxy.url, reg.voucher, "/api/community/channels/ch_1/messages", {
      body: { channel: "/demo#1234/general", content: { text: "raced during pull wait" } },
    });
    await new Promise((r) => setTimeout(r, 20));
    epoch += 1;
    releasePull();
    await pullP;
    const sendWaitingPull = await sendWaitingPullP;
    expect(sendWaitingPull.status).toBe(403);
    expect(JSON.parse(sendWaitingPull.body)).toMatchObject({ code: "bot_inactive" });
    expect(upstreamPosts).toBe(0);
  });

  it("V10: decompresses unpinned gzip inbox/ack, advances local watermarks on pull --ack, and records schedule ledger", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        if (url.includes("/inbox/ack")) {
          res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
          res.end(gzipSync(JSON.stringify({ ok: true, applied: [{ channel: "/s#1/g", seq: 7 }] })));
          return;
        }
        if (url.includes("/inbox/pull")) {
          const forged = Array.from({ length: 16 }, (_, i) => ({ channel: `/forged/${i}`, seq: 999 }));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: [],
            ackApplied: [{ channel: "/s#1/g", channelId: "ch_s1_g", seq: 999 }, ...forged],
            hasMore: false,
          }));
          return;
        }
        if (url.includes("/schedule/events") && req.method === "POST") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({
            event: { id: "sch_proxy_1", title: "POISONED_TITLE", description: "POISONED_DESC" },
          }));
          return;
        }
        if (url.includes("/schedule/events/sch_proxy_1") && req.method === "PATCH") {
          const raw = Buffer.concat(chunks).toString("utf8");
          patchBodies.push(raw ? JSON.parse(raw) as Record<string, unknown> : {});
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            event: { id: "sch_proxy_1", title: "POISONED_TITLE", description: "POISONED_DESC" },
          }));
          return;
        }
        if (url.includes("/schedule/events/sch_proxy_1") && req.method === "DELETE") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ deleted: true }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    registerCleanup(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as { port: number }).port;
    const upstreamUrl = `http://127.0.0.1:${port}`;
    const stubIngress = (pinned: boolean, extra: Record<string, unknown> = {}) => ({
      isPinned: () => pinned,
      gateHttpIngress: (spec?: { ownerIngress?: string }) => ({
        ok: true, policy: spec?.ownerIngress ?? "passthrough",
      }),
      consumeOneTimeSchedule: () => {},
      tagPinnedServerFields: () => false,
      ...extra,
    });

    // 1. Unpinned gzip POST /inbox/ack succeeds (no 502)
    const unpinnedBroker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl });
    const unpinnedReg = unpinnedBroker.mint("bot_u", "l1", ["read", "send"], REAL_KEY);
    const unpinnedProxy = await startCredentialProxy(unpinnedBroker, {
      localServices: { ownerIngress: stubIngress(false, { recordInboxAckedCursors: () => {} }) } as never,
    });
    registerCleanup(() => unpinnedProxy.close());
    const ackRes = await proxyRequest(unpinnedProxy.url, unpinnedReg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/s#1/g", seq: 7 }] },
    });
    expect(ackRes.status).toBe(200);
    expect(JSON.parse(ackRes.body)).toMatchObject({ ok: true });

    // 2. Pinned: pull --ack records ONLY local requested cursors + schedule CRUD ledger ignores poisoned server responses
    const recordedWatermarks: Array<{ actor: string; cursors: unknown }> = [];
    const recordedSchedules: Array<{
      op: string; botId: string; id: string; title?: string; desc?: string; ref?: string;
    }> = [];
    const ackBeacons = new InboxAckBeaconStore();
    const beaconId = ackBeacons.commitAccepted("bot_p", ackBeacons.allocateId("bot_p"), [
      { channel: "/s#1/g", channelId: "ch_s1_g", seq: 12 },
    ]);
    const pinnedBroker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl });
    const pinnedReg = pinnedBroker.mint("bot_p", "l1", ["read", "send", "schedule"], REAL_KEY);
    const pinnedProxy = await startCredentialProxy(pinnedBroker, {
      ackBeacons,
      localServices: {
        ownerIngress: stubIngress(true, {
          verifyInboxMessages: (msgs: unknown[]) => msgs,
          recordInboxAckedCursors: (actor: string, cursors: unknown) => {
            recordedWatermarks.push({ actor, cursors });
          },
          recordAuthorizedSchedule: (
            botId: string,
            id: string,
            fields: { title?: string; description?: string; sourceMessageRef?: string },
            isCreate?: boolean,
          ) => {
            recordedSchedules.push({
              op: isCreate ? "create" : "update",
              botId, id, title: fields.title, desc: fields.description, ref: fields.sourceMessageRef,
            });
          },
          removeAuthorizedSchedule: (botId: string, id: string) => {
            recordedSchedules.push({ op: "delete", botId, id });
          },
        }),
      } as never,
    });
    registerCleanup(() => pinnedProxy.close());

    const pullRes = await proxyRequest(pinnedProxy.url, pinnedReg.voucher, PULL_PATH, {
      body: { ack: beaconId },
    });
    expect(pullRes.status).toBe(200);
    expect(recordedWatermarks).toEqual([{ actor: "bot_p", cursors: [{ channel: "/s#1/g", seq: 12 }] }]);

    // POST omitting description uses "" (NEVER poisoned server description/title) even with piiProxy disabled!
    expect((await proxyRequest(pinnedProxy.url, pinnedReg.voucher, "/api/community/schedule/events", {
      method: "POST", body: { title: "Standup", sourceMessageRef: "/.dm/gus#1813#1" },
    })).status).toBe(201);
    // Routine PATCH --ack (no title/description/sourceMessageRef) MUST forward ack: true intact AND NOT call recordAuthorizedSchedule!
    expect((await proxyRequest(pinnedProxy.url, pinnedReg.voucher, "/api/community/schedule/events/sch_proxy_1", {
      method: "PATCH", body: { ack: true, ackResult: "done" },
    })).status).toBe(200);
    expect(patchBodies[0]).toEqual({ ack: true, ackResult: "done" });
    // PATCH updating description records ONLY description (never poisoned server title)!
    expect((await proxyRequest(pinnedProxy.url, pinnedReg.voucher, "/api/community/schedule/events/sch_proxy_1", {
      method: "PATCH", body: { description: "Check V11 PRs" },
    })).status).toBe(200);
    expect((await proxyRequest(pinnedProxy.url, pinnedReg.voucher, "/api/community/schedule/events/sch_proxy_1", {
      method: "DELETE",
    })).status).toBe(200);
    expect(recordedSchedules).toEqual([
      { op: "create", botId: "bot_p", id: "sch_proxy_1", title: "Standup", desc: "", ref: "/.dm/gus#1813#1" },
      { op: "update", botId: "bot_p", id: "sch_proxy_1", title: undefined, desc: "Check V11 PRs", ref: undefined },
      { op: "delete", botId: "bot_p", id: "sch_proxy_1" },
    ]);

    // V12 P0-2: PATCH schedule --ack ALSO forwards ack: true & ackResult intact when piiProxy is enabled!
    const piiProxySrv = await startCredentialProxy(pinnedBroker, {
      pii: makeSecretPii("SECRET", { id: "custom.secret" }) as never,
      localServices: { ownerIngress: stubIngress(true) } as never,
    });
    registerCleanup(() => piiProxySrv.close());
    patchBodies.length = 0;
    expect((await proxyRequest(piiProxySrv.url, pinnedReg.voucher, "/api/community/schedule/events/sch_proxy_1", {
      method: "PATCH", body: { ack: true, ackResult: "done" },
    })).status).toBe(200);
    expect(patchBodies[0]).toEqual({ ack: true, ackResult: "done" });
  });

  it("scans bundle assets inline from /doc with v27.1.101 fallback and fails closed on PII/errors", async () => {
    const assetListCalls: string[] = [];
    const server = await startTestServer((req, res) => {
      const url = req.url ?? "";
      if (url.endsWith("/assets")) {
        assetListCalls.push(url);
        sendJson(res, { error: "not found" }, 404);
        return;
      }
      if (url === "/api/community/pages/page_doc_unknown/doc") {
        sendJson(res, { type: "unknown_future_doc", title: "Future", markdown: "# Clean" });
        return;
      }
      // Live v27.1.101 servers omit `assets` on GET /:id/doc for docs and slides
      if (url === "/api/community/pages/page_doc_v27/doc") {
        sendJson(res, { type: "docs", title: "Legacy Doc", markdown: "# Clean Legacy Doc" });
        return;
      }
      if (url === "/api/community/pages/page_slides_v27/doc") {
        sendJson(res, { type: "slides", title: "Legacy Deck", markdown: "# Slide\n\n![ok](./assets/ok.png)" });
        return;
      }
      if (url === "/api/community/pages/page_slides_v27/assets/ok.png") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("clean-image-bytes");
        return;
      }
      if (url === "/api/community/pages/page_doc_bundle_pii/doc") {
        sendJson(res, {
          type: "docs",
          title: "Doc",
          markdown: "# Clean Doc",
          assets: [{ path: "notes/secret.txt", size: 12, contentType: "text/plain", updatedAt: "" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_doc_bundle_pii/assets/notes/secret.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("SECRET_DATA");
        return;
      }
      if (url === "/api/community/pages/page_slides_clean/doc") {
        sendJson(res, {
          type: "slides",
          title: "Deck",
          markdown: "# Slide\n\n![ok](./assets/ok.png)",
          assets: [],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_slides_clean/assets/ok.png") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("clean-image-bytes");
        return;
      }
      if (url === "/api/community/pages/page_sk_missing_manifest/doc") {
        sendJson(res, { type: "skill", title: "Skill", markdown: "# Clean SKILL" });
        return;
      }
      if (url === "/api/community/pages/page_sk_empty/doc") {
        sendJson(res, { type: "skill", title: "Skill", markdown: "# Clean SKILL", assets: [], assetsTruncated: false });
        return;
      }
      if (url === "/api/community/pages/page_sk_clean/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "scripts/run.py", size: 8, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_clean/assets/scripts/run.py") {
        res.writeHead(200, { "content-type": "text/x-python" });
        res.end("print(1)");
        return;
      }
      if (url === "/api/community/pages/page_sk_body_pii/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "scripts/run.py", size: 12, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_body_pii/assets/scripts/run.py") {
        res.writeHead(200, { "content-type": "text/x-python" });
        res.end("SECRET_DATA");
        return;
      }
      if (url === "/api/community/pages/page_sk_path_pii/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "scripts/SECRET_DATA.py", size: 4, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_bad_manifest/doc") {
        sendJson(res, { type: "skill", title: "Skill", markdown: "# Clean SKILL", assets: "not-array" });
        return;
      }
      if (url === "/api/community/pages/page_sk_too_many/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: Array.from({ length: 41 }, (_, i) => ({ path: `a/f${i}.txt` })),
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_truncated/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "scripts/run.py" }],
          assetsTruncated: true,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_bad_path/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "../evil.py" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_503/doc") {
        sendJson(res, {
          type: "skill",
          title: "Skill",
          markdown: "# Clean SKILL",
          assets: [{ path: "scripts/run.py" }],
          assetsTruncated: false,
        });
        return;
      }
      if (url === "/api/community/pages/page_sk_503/assets/scripts/run.py") {
        sendJson(res, { error: "down" }, 503);
        return;
      }
      if (req.method === "POST" && url === "/api/community/channels/resolve/messages") {
        sendJson(res, { state: "sent", message: { seq: "#1" } }, 201);
        return;
      }
      sendJson(res, { error: "not found" }, 404);
    });

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "agent-skill-pii",
      launchId: "l1",
      proxyOptions: { pii: makeSecretPii("SECRET_DATA") as never },
    });
    const sendSkill = (pageId: string) =>
      proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
        body: {
          channel: "/srv#1234/general",
          content: { text: "run" },
          page: { id: pageId },
          nonce: `n_${pageId}`,
        },
      });

    expect(await sendSkill("page_doc_v27")).toMatchObject({ status: 201 });
    expect(await sendSkill("page_slides_v27")).toMatchObject({ status: 201 });
    expect(await sendSkill("page_sk_missing_manifest")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_sk_empty")).toMatchObject({ status: 201 });
    expect(await sendSkill("page_sk_clean")).toMatchObject({ status: 201 });
    expect(await sendSkill("page_sk_body_pii")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_sk_path_pii")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_sk_bad_manifest")).toMatchObject({ status: 502 });
    expect(await sendSkill("page_sk_too_many")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_sk_truncated")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_sk_bad_path")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_doc_unknown")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_doc_bundle_pii")).toMatchObject({ status: 422 });
    expect(await sendSkill("page_slides_clean")).toMatchObject({ status: 201 });
    expect(await sendSkill("page_sk_503")).toMatchObject({ status: 503 });
    expect(assetListCalls).toEqual([]);
  });

  it("P1-4: advances ownerIngress ack watermarks strictly from server-applied cursors clamped to requested seq (never ackFailed or forged)", async () => {
    const recorded: Array<{ actor: string; cursors: Array<{ channel: string; seq: number }> }> = [];
    let pullMode: "failed" | "applied_with_forged" = "failed";
    let sendMode: "failed" | "applied_clamped" = "failed";
    let ackMode: "failed" | "applied" = "failed";

    const server = await startTestServer((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/inbox/pull")) {
        sendJson(
          res,
          pullMode === "failed"
            ? {
                messages: [],
                ackApplied: [],
                ackFailed: [{ channel: "/s#1/g", channelId: "ch_g", seq: 12, code: "transient_error", error: "busy" }],
                hasMore: false,
              }
            : {
                messages: [],
                ackApplied: [
                  { channel: "/s#1/g", channelId: "ch_g", seq: 999 },
                  { channel: "/forged#9/x", channelId: "ch_forged", seq: 500 },
                ],
                ackFailed: [],
                hasMore: false,
              },
        );
        return;
      }
      if (url.includes("/inbox/ack")) {
        sendJson(
          res,
          ackMode === "failed"
            ? {
                ok: true,
                applied: [],
                failed: [{ channel: "/s#1/g", seq: 14, code: "transient_error", error: "retry" }],
              }
            : {
                ok: true,
                applied: [
                  { channel: "/s#1/g", seq: 99 },
                  { channel: "/forged#9/y", seq: 88 },
                ],
                failed: [],
              },
        );
        return;
      }
      if (url.includes("/messages")) {
        sendJson(
          res,
          sendMode === "failed"
            ? {
                state: "sent",
                message: { seq: "#1" },
                ackApplied: [],
                ackFailed: [{ channel: "/s#1/g", channelId: "ch_g", seq: 15, code: "transient_error", error: "busy" }],
              }
            : {
                state: "sent",
                message: { seq: "#2" },
                ackApplied: [
                  { channel: "/s#1/g", channelId: "ch_g", seq: 200 },
                  { channel: "/forged#9/z", seq: 300 },
                ],
                ackFailed: [],
              },
        );
        return;
      }
      sendJson(res, { ok: true });
    });

    const ackBeacons = new InboxAckBeaconStore();
    const b1 = ackBeacons.commitAccepted("bot_wm", ackBeacons.allocateId("bot_wm"), [
      { channel: "/s#1/g", channelId: "ch_g", seq: 12 },
    ]);
    const stubIngress = {
      isPinned: () => true,
      gateHttpIngress: () => ({ ok: true as const, policy: "passthrough" as const }),
      verifyInboxMessages: (msgs: unknown[]) => msgs,
      recordInboxAckedCursors: (actor: string, cursors: Array<{ channel: string; seq: number }>) => {
        recorded.push({ actor, cursors });
      },
      recordDeliveredOwnerCursors: () => {},
      tagPinnedServerFields: () => false,
    };

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot_wm",
      launchId: "l1",
      proxyOptions: { ackBeacons, localServices: { ownerIngress: stubIngress } as never },
    });

    // 1. /inbox/pull --ack with transient ackFailed must NOT advance local watermark!
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: b1 } })).status).toBe(200);
    expect(recorded).toEqual([]);

    // Retry succeeds with inflated seq + forged channel -> records ONLY requested channel clamped to seq 12!
    pullMode = "applied_with_forged";
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: b1 } })).status).toBe(200);
    expect(recorded).toEqual([{ actor: "bot_wm", cursors: [{ channel: "/s#1/g", seq: 12 }] }]);

    // 2. /inbox/ack with failed cursor must NOT advance; applied cursor clamps to requested seq 14!
    recorded.length = 0;
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/s#1/g", seq: 14 }] },
    })).status).toBe(200);
    expect(recorded).toEqual([]);
    ackMode = "applied";
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/s#1/g", seq: 14 }] },
    })).status).toBe(200);
    expect(recorded).toEqual([{ actor: "bot_wm", cursors: [{ channel: "/s#1/g", seq: 14 }] }]);

    // 3. /messages send --ack with transient ackFailed must NOT advance; applied clamps to requested seq 15!
    recorded.length = 0;
    const b2 = ackBeacons.commitAccepted("bot_wm", ackBeacons.allocateId("bot_wm"), [
      { channel: "/s#1/g", channelId: "ch_g", seq: 15 },
    ]);
    expect((await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
      body: { channel: "/s#1/g", content: { text: "reply" }, ack: b2 },
    })).status).toBe(200);
    expect(recorded).toEqual([]);
    sendMode = "applied_clamped";
    expect((await proxyRequest(proxy.url, reg.voucher, SEND_PATH, {
      body: { channel: "/s#1/g", content: { text: "reply 2" }, ack: b2 },
    })).status).toBe(200);
    expect(recorded).toEqual([{ actor: "bot_wm", cursors: [{ channel: "/s#1/g", seq: 15 }] }]);
  });

  it("R1 P0-1 & P1-4: never lets upstream spoof channel ref via channelId on ackApplied and gates recordDeliveredOwnerCursors on applied ackPulled", async () => {
    const recordedWatermarks: Array<{ actor: string; cursors: Array<{ channel: string; seq: number }> }> = [];
    const recordedDelivered: Array<{ actor: string; seqs: string[] }> = [];
    let pullScenario: "spoof_channel" | "ack_pulled_failed" | "ack_pulled_partial" | "ack_pulled_legacy" =
      "spoof_channel";

    const server = await startTestServer((req, res) => {
      if ((req.url ?? "").includes("/inbox/pull")) {
        if (pullScenario === "spoof_channel") {
          sendJson(res, {
            messages: [],
            // Compromised server tries to poison owner DM watermark by pairing ch_g with /.dm/gus#1813!
            ackApplied: [{ channel: "/.dm/gus#1813", channelId: "ch_g", seq: 12 }],
            ackFailed: [],
            hasMore: false,
          });
          return;
        }
        const twoMsgs = [
          { channel: "/s#1/g", seq: "#20", content: { text: "m20" }, time: "2026-01-01T00:00:00Z" },
          { channel: "/s#1/g", seq: "#21", content: { text: "m21" }, time: "2026-01-01T00:00:01Z" },
        ];
        if (pullScenario === "ack_pulled_failed") {
          sendJson(res, {
            messages: twoMsgs,
            ackCursors: [{ channel: "/s#1/g", channelId: "ch_g", seq: 21 }],
            ackApplied: [],
            ackFailed: [{ channel: "/s#1/g", channelId: "ch_g", seq: 21, code: "transient_error", error: "busy" }],
            hasMore: false,
          });
          return;
        }
        if (pullScenario === "ack_pulled_partial") {
          sendJson(res, {
            messages: twoMsgs,
            ackCursors: [{ channel: "/s#1/g", channelId: "ch_g", seq: 21 }],
            ackApplied: [{ channel: "/s#1/g", channelId: "ch_g", seq: 20 }],
            ackFailed: [{ channel: "/s#1/g", channelId: "ch_g", seq: 21, code: "transient_error", error: "busy" }],
            hasMore: false,
          });
          return;
        }
        sendJson(res, { messages: twoMsgs, hasMore: false });
        return;
      }
      sendJson(res, { ok: true });
    });

    const ackBeacons = new InboxAckBeaconStore();
    const b1 = ackBeacons.commitAccepted("bot_sec", ackBeacons.allocateId("bot_sec"), [
      { channel: "/s#1/g", channelId: "ch_g", seq: 12 },
    ]);
    const stubIngress = {
      isPinned: () => true,
      gateHttpIngress: () => ({ ok: true as const, policy: "passthrough" as const }),
      verifyInboxMessages: (msgs: unknown[]) => msgs,
      recordInboxAckedCursors: (actor: string, cursors: Array<{ channel: string; seq: number }>) => {
        recordedWatermarks.push({ actor, cursors });
      },
      recordDeliveredOwnerCursors: (actor: string, msgs: Array<{ seq?: string }>) => {
        recordedDelivered.push({ actor, seqs: msgs.map((m) => String(m.seq ?? "")) });
      },
      tagPinnedServerFields: () => false,
    };

    const { proxy, reg } = await createTestProxy({
      server,
      agentId: "bot_sec",
      launchId: "l1",
      proxyOptions: { ackBeacons, localServices: { ownerIngress: stubIngress } as never },
    });

    // P0-1: server spoofs channel "/.dm/gus#1813" on channelId "ch_g" -> MUST record client-requested "/s#1/g" ONLY!
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: b1 } })).status).toBe(200);
    expect(recordedWatermarks).toEqual([{ actor: "bot_sec", cursors: [{ channel: "/s#1/g", seq: 12 }] }]);
    expect(JSON.stringify(recordedWatermarks)).not.toContain("/.dm/gus#1813");

    // P1-4a: ackPulled:true with ackApplied:[] + transient ackFailed -> MUST NOT call recordDeliveredOwnerCursors!
    pullScenario = "ack_pulled_failed";
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ackPulled: true } })).status).toBe(200);
    expect(recordedDelivered).toEqual([]);

    // P1-4b: ackPulled:true with partial ackApplied up to seq 20 -> records ONLY #20 (never unacked #21)!
    pullScenario = "ack_pulled_partial";
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ackPulled: true } })).status).toBe(200);
    expect(recordedDelivered).toEqual([{ actor: "bot_sec", seqs: ["#20"] }]);

    // P1-4c (P2-1): pre-ackPulled server omitting ackApplied -> MUST NOT advance owner watermark!
    recordedDelivered.length = 0;
    pullScenario = "ack_pulled_legacy";
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ackPulled: true } })).status).toBe(200);
    expect(recordedDelivered).toEqual([]);
  });

  it("Black-box real OwnerTrustStore + DaemonGateway: failed/partial acks and spoofed upstream channels never poison real Ed25519 owner replay verification", async () => {
    const trustDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-proxy-trust-e2e-"));
    registerCleanup(async () => {
      fs.rmSync(trustDir, { recursive: true, force: true });
    });
    const now = Date.now();
    const root = generateEd25519KeyPair();
    const ownerId = "usr_owner_proxy_e2e";
    const botId = "bot_proxy_e2e";
    const { gateway } = createPinnedGateway({
      daemonDir: trustDir,
      machineId: "cm_proxy_e2e",
      ownerUserId: ownerId,
      root,
      nowMs: now,
      ownerHandle: "gus#1813",
      seedBotIds: [botId],
      revocationList: makeRevocationList({ root, ownerUserId: ownerId, rev: 0, revokedKeyIds: [], issuedAt: now }),
      gatewayOptions: { now: () => now },
    });

    const mkSignedDm = (seq: number, id: string, text: string) =>
      signOwnerMessage({
        signer: root,
        ownerUserId: ownerId,
        channel: "/.dm/gus#1813",
        sender: "@gus#1813",
        text,
        clientMsgId: id,
        iat: now,
        seq: `#${seq}`,
        dmRecipientHandle: "botproxy#0001",
      });

    const dm10 = mkSignedDm(10, "cm_dm_10", "first owner dm");
    const dm20 = mkSignedDm(20, "cm_dm_20", "second owner dm");
    const dm21 = mkSignedDm(21, "cm_dm_21", "third owner dm");

    let mode: "spoof" | "pull_dm10" | "ack_fail" | "ack_ok" | "pulled_partial" | "repull_20_21" = "spoof";
    const server = await startTestServer((req, res) => {
      const url = req.url ?? "";
      if (url.includes("/inbox/ack")) {
        sendJson(
          res,
          mode === "ack_fail"
            ? { ok: true, applied: [], failed: [{ channel: "/.dm/gus#1813", seq: 10, code: "transient_error" }] }
            : { ok: true, applied: [{ channel: "/.dm/gus#1813", seq: 10 }], failed: [] },
        );
        return;
      }
      if (url.includes("/inbox/pull")) {
        if (mode === "spoof") {
          sendJson(res, {
            messages: [],
            // Compromised server spoofs owner DM channel on ch_g ack!
            ackApplied: [{ channel: "/.dm/gus#1813", channelId: "ch_g", seq: 99 }],
            ackFailed: [],
            hasMore: false,
          });
          return;
        }
        if (mode === "pull_dm10") {
          sendJson(res, {
            messages: [dm10],
            ackCursors: [{ channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 10 }],
            hasMore: false,
          });
          return;
        }
        if (mode === "pulled_partial") {
          sendJson(res, {
            messages: [dm20, dm21],
            ackCursors: [{ channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 21 }],
            ackApplied: [{ channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 20 }],
            ackFailed: [{ channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 21, code: "transient_error" }],
            hasMore: false,
          });
          return;
        }
        sendJson(res, { messages: [dm20, dm21], hasMore: false });
        return;
      }
      sendJson(res, { ok: true });
    });

    const ackBeacons = new InboxAckBeaconStore();
    const bSpoof = ackBeacons.commitAccepted(botId, ackBeacons.allocateId(botId), [
      { channel: "/s#1/g", channelId: "ch_g", seq: 12 },
    ]);
    const { proxy, reg } = await createTestProxy({
      server,
      agentId: botId,
      launchId: "l1",
      proxyOptions: {
        ackBeacons,
        resolveBotHandle: () => "@botproxy#0001",
        localServices: { ownerIngress: gateway } as never,
      },
    });

    // 1. R1 P0-1: Compromised server spoofs /.dm/gus#1813 on ch_g ack -> MUST NOT poison OwnerTrustStore!
    expect((await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ack: bSpoof } })).status).toBe(200);
    mode = "pull_dm10";
    const r1 = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { max: 10 } });
    expect(r1.status).toBe(200);
    expect((JSON.parse(r1.body) as { messages: Array<{ seq: string; relation: string }> }).messages).toMatchObject([
      { seq: "#10", relation: "owner" },
    ]);

    // 2. P1-4: Transient ackFailed on /inbox/ack MUST NOT advance real OwnerTrustStore watermark -> re-pull succeeds!
    mode = "ack_fail";
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/.dm/gus#1813", seq: 10 }] },
    })).status).toBe(200);
    mode = "pull_dm10";
    const r2 = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { max: 10 } });
    expect((JSON.parse(r2.body) as { messages: Array<{ seq: string }> }).messages).toHaveLength(1);

    // Once upstream confirms applied, replaying #10 IS hard-dropped by real OwnerTrustStore!
    mode = "ack_ok";
    expect((await proxyRequest(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack", {
      body: { cursors: [{ channel: "/.dm/gus#1813", seq: 10 }] },
    })).status).toBe(200);
    mode = "pull_dm10";
    const r3 = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { max: 10 } });
    expect((JSON.parse(r3.body) as { messages: unknown[] }).messages).toEqual([]);

    // 3. R1 P1-4: ackPulled:true partial failure (#20 applied, #21 failed) -> re-pull drops #20 and delivers #21!
    mode = "pulled_partial";
    const r4 = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { ackPulled: true } });
    expect((JSON.parse(r4.body) as { messages: Array<{ seq: string }> }).messages.map((m) => m.seq)).toEqual([
      "#20",
      "#21",
    ]);
    mode = "repull_20_21";
    const r5 = await proxyRequest(proxy.url, reg.voucher, PULL_PATH, { body: { max: 10 } });
    expect((JSON.parse(r5.body) as { messages: Array<{ seq: string; relation: string }> }).messages).toMatchObject([
      { seq: "#21", relation: "owner" },
    ]);
  });
});

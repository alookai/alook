import * as crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_MAIL_PROXY_ROUTES } from "@alook/shared";
import { CredentialBroker } from "../../../credentials/credential-broker.js";
import { startCredentialProxy } from "../../../credentials/credential-proxy.js";
import type { PiiProxy } from "../../../pii/proxy.js";
import type { DaemonImTriggerConfig, ImStatusFrame } from "../../../server/contract.js";
import { createDaemonImConnectorManager } from "../../../daemon/daemon-ws-handlers.js";
import { createLogger } from "../../../logger.js";
import { classifyImError } from "../../../telemetry/native-analytics.js";
import { ImConnectorManager } from "../../im-connector-manager.js";
import { sanitizeEmailTransportError } from "../email-protocol.js";
import { EmailStore } from "../email-store.js";
import { GmailConnector } from "../gmail-connector.js";
import {
  GmailRestClient,
  GmailTokenExpiredError,
  requestWithSystemProxy,
  type GmailTokenRefreshFn,
} from "../gmail-rest-client.js";
import { parseRawEmail } from "../mime-parser.js";
import {
  generateSelfSignedTlsCert,
  getCachedLocalTlsCert,
  type TestCertPair,
} from "./mock-gmail-tls.js";

const toBase64Url = (input: string | Buffer): string =>
  (Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8")).toString("base64url");

interface MockGoogleState {
  email: string;
  historyId: string;
  validAccessToken: string;
  validRefreshToken: string;
  refreshRevoked: boolean;
  refreshCount: number;
  historyExpiredOnce: boolean;
  historyPages?: Array<{ ids: string[]; historyId: string }>;
  messages: Map<string, { id: string; threadId: string; labelIds: string[]; raw: string }>;
  historyAddedIds: string[];
  sentPayloads: Array<{ raw: string; threadId?: string }>;
  draftRaws: string[];
  listPageSize?: number;
  listMaxResultsSeen: number[];
  failMessageIdOnce?: string;
  oversizedMessageId?: string;
}

function createMockGoogleHandler(state: MockGoogleState): http.RequestListener {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(bodyText);
      if (form.get("grant_type") === "refresh_token") {
        state.refreshCount += 1;
        if (state.refreshRevoked || form.get("refresh_token") !== state.validRefreshToken) {
          return sendJson(400, { error: "invalid_grant", error_description: "Token revoked." });
        }
        state.validAccessToken = `ya29.mock_${state.refreshCount}`;
        return sendJson(200, { access_token: state.validAccessToken, expires_in: 3600 });
      }
      return sendJson(400, { error: "unsupported_grant_type" });
    }

    if (req.headers.authorization !== `Bearer ${state.validAccessToken}`) {
      return sendJson(401, { error: { code: 401, message: "Invalid Credentials" } });
    }
    if (url.pathname === "/gmail/v1/users/me/profile") {
      return sendJson(200, { emailAddress: state.email, historyId: state.historyId });
    }
    if (url.pathname === "/gmail/v1/users/me/labels") {
      return sendJson(200, { labels: [{ id: "INBOX", name: "INBOX" }, { id: "Label_42", name: "Priority" }] });
    }
    if (url.pathname === "/gmail/v1/users/me/history") {
      if (state.historyExpiredOnce) {
        state.historyExpiredOnce = false;
        return sendJson(404, { error: { code: 404, message: "Start history id not found" } });
      }
      if (state.historyPages && state.historyPages.length > 0) {
        const idx = Number(url.searchParams.get("pageToken") ?? "0");
        const page = state.historyPages[idx];
        if (!page) return sendJson(200, { historyId: state.historyId });
        const nextPageToken = idx + 1 < state.historyPages.length ? String(idx + 1) : undefined;
        return sendJson(200, {
          historyId: page.historyId,
          history: [{ messagesAdded: page.ids.map((id) => ({ message: { id } })) }],
          ...(nextPageToken ? { nextPageToken } : {}),
        });
      }
      const added = state.historyAddedIds.splice(0).map((id) => ({ message: { id } }));
      return sendJson(200, {
        historyId: state.historyId,
        ...(added.length ? { history: [{ messagesAdded: added }] } : {}),
      });
    }
    if (url.pathname === "/gmail/v1/users/me/messages" && req.method === "GET") {
      const reqMax = Number(url.searchParams.get("maxResults") ?? "0");
      if (reqMax > 0) state.listMaxResultsSeen.push(reqMax);
      const all = [...state.messages.values()].map((m) => ({ id: m.id, threadId: m.threadId }));
      const pageSize = state.listPageSize ?? all.length;
      const offset = Number(url.searchParams.get("pageToken") ?? "0");
      const slice = all.slice(offset, offset + pageSize);
      const next = offset + pageSize < all.length ? String(offset + pageSize) : undefined;
      return sendJson(200, { messages: slice, ...(next ? { nextPageToken: next } : {}) });
    }
    if (url.pathname === "/gmail/v1/users/me/messages/send" && req.method === "POST") {
      const parsed = JSON.parse(bodyText) as { raw?: string; threadId?: string };
      state.sentPayloads.push({
        raw: Buffer.from(parsed.raw ?? "", "base64url").toString("utf8"),
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      });
      return sendJson(200, { id: `sent_${state.sentPayloads.length}`, threadId: parsed.threadId ?? "thr_sent" });
    }
    if (url.pathname === "/gmail/v1/users/me/drafts" && req.method === "POST") {
      const parsed = JSON.parse(bodyText) as { message?: { raw?: string; threadId?: string } };
      state.draftRaws.push(Buffer.from(parsed.message?.raw ?? "", "base64url").toString("utf8"));
      return sendJson(200, {
        id: `draft_${state.draftRaws.length}`,
        message: { id: `dmsg_${state.draftRaws.length}`, threadId: parsed.message?.threadId ?? "thr_draft" },
      });
    }
    const msgMatch = url.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
    if (msgMatch && req.method === "GET") {
      const id = decodeURIComponent(msgMatch[1]!);
      if (state.failMessageIdOnce === id) {
        state.failMessageIdOnce = undefined;
        return sendJson(503, { error: { code: 503, message: "Transient upstream failure" } });
      }
      if (state.oversizedMessageId === id) {
        res.writeHead(200, { "content-type": "application/json", "content-length": String(20 * 1024 * 1024) });
        res.end("{}");
        return;
      }
      const msg = state.messages.get(id);
      if (!msg) return sendJson(404, { error: { code: 404, message: "Not Found" } });
      if (url.searchParams.get("format") === "metadata") {
        const headerPart = msg.raw.split("\r\n\r\n")[0] ?? "";
        const headers = headerPart.split("\r\n").map((line) => {
          const idx = line.indexOf(":");
          return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
        });
        return sendJson(200, {
          id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds,
          sizeEstimate: Buffer.byteLength(msg.raw), payload: { headers },
        });
      }
      return sendJson(200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds, raw: toBase64Url(msg.raw) });
    }
    sendJson(404, { error: { code: 404, message: "Unknown mock endpoint" } });
  };
}

describe("Gmail OAuth REST API (HTTPS 443) local E2E prototype", () => {
  let certPair: TestCertPair;
  let tmpDir: string;
  let mock: { baseUrl: string; close: () => Promise<void> };
  let state: MockGoogleState;

  beforeAll(() => {
    certPair = getCachedLocalTlsCert();
  });

  const baseConfig = (overrides: Partial<DaemonImTriggerConfig> = {}): DaemonImTriggerConfig => ({
    triggerId: "tr_gm_oauth",
    botId: "bot_1",
    provider: "gmail",
    name: "Work Gmail",
    enabled: true,
    accessPolicy: "allowlist",
    allowedSenders: ["alice@example.com"],
    instruction: "",
    accountEmail: "owner@gmail.com",
    folderOrLabel: "INBOX",
    outboundPolicy: "approval_required",
    replyMode: "ask_first",
    readScope: "allowed_senders",
    ...overrides,
  });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-gmail-oauth-e2e-"));
    state = {
      email: "owner@gmail.com",
      historyId: "1000",
      validAccessToken: "ya29.initial",
      validRefreshToken: "1//refresh-secret-token-xyz",
      refreshRevoked: false,
      refreshCount: 0,
      historyExpiredOnce: false,
      messages: new Map(),
      historyAddedIds: [],
      sentPayloads: [],
      draftRaws: [],
      listMaxResultsSeen: [],
    };
    const server = http.createServer(createMockGoogleHandler(state));
    mock = await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({
          baseUrl: `http://127.0.0.1:${port}`,
          close: () => {
            server.closeAllConnections?.();
            return new Promise<void>((r) => server.close(() => r()));
          },
        });
      });
    });
  });

  afterEach(async () => {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeRefreshFn = (): GmailTokenRefreshFn => async ({ botId, triggerId, refreshToken }) => {
    expect(botId).toBe("bot_1");
    expect(triggerId).toBe("tr_gm_oauth");
    const res = await fetch(`${mock.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    });
    const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok) {
      return body.error === "invalid_grant"
        ? { ok: false, code: "token_expired", error: "Gmail sign-in expired." }
        : { ok: false, code: "connection_failed", error: "Refresh failed" };
    }
    return { ok: true, accessToken: body.access_token!, expiresAtMs: Date.now() + (body.expires_in ?? 3600) * 1000 };
  };

  it("encrypts credentials with AES-256-GCM + AAD, atomic 0600 key, and upgrades legacy plaintext files", () => {
    const store = new EmailStore(tmpDir, "bot_1", "tr_gm_oauth");
    const credsPath = path.join(tmpDir, "email", "bot_1", "tr_gm_oauth", "credentials.json");
    const keyPath = path.join(tmpDir, "email", ".store.key");
    fs.writeFileSync(
      credsPath,
      JSON.stringify({
        accountEmail: "owner@gmail.com",
        appPassword: "abcdefghijklmnop",
        updatedAt: "2027-01-01T00:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    expect(store.loadCredentials()).toMatchObject({ authType: "app_password", appPassword: "abcdefghijklmnop" });

    store.saveOAuthCredentials("owner@gmail.com", "1//refresh-secret-token-xyz", ["gmail.readonly", "gmail.compose"]);
    const diskText = fs.readFileSync(credsPath, "utf8");
    expect(diskText).toContain('"v":2');
    expect(diskText).not.toContain("1//refresh-secret-token-xyz");
    expect(fs.readFileSync(keyPath).byteLength).toBe(32);
    if (process.platform !== "win32") expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);

    // P2-1: Copying encrypted credentials to another (botId, triggerId) fails AAD check
    const otherStore = new EmailStore(tmpDir, "bot_2", "tr_other");
    const otherPath = path.join(tmpDir, "email", "bot_2", "tr_other", "credentials.json");
    fs.writeFileSync(otherPath, diskText, { mode: 0o600 });
    expect(otherStore.loadCredentials()).toBeNull();
  });

  it("runs full OAuth REST 443 lifecycle: Bcc + threadId, pagination, refresh coalesce & expire", async () => {
    const inbound: Array<{ subject: string; ref: string; text: string }> = [];
    const blocked: Array<{ senderAddress: string }> = [];
    const statuses: ImStatusFrame[] = [];

    const connector = new GmailConnector(tmpDir, baseConfig(), {
      onInboundEmail: async (ev) => {
        inbound.push({ subject: ev.payload.subject, ref: ev.payload.ref, text: ev.payload.text });
      },
      onBlockedEmail: async (ev) => {
        blocked.push({ senderAddress: ev.senderAddress });
      },
      onStatus: (frame) => { statuses.push(frame); },
      refreshGmailOAuth: makeRefreshFn(),
      gmailApiBaseUrl: mock.baseUrl,
      disableBackgroundLoop: true,
    });

    const connected = await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken,
      accessToken: state.validAccessToken,
      expiresAtMs: Date.now() + 3600_000,
      scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
    });
    expect(connected).toEqual({ ok: true, accountEmail: "owner@gmail.com" });

    const allowedRaw = [
      "From: Alice <alice@example.com>",
      "To: owner@gmail.com",
      "Subject: Q2 Launch Check",
      "Date: Fri, 01 Jan 2027 12:00:00 +0000",
      "Message-ID: <msg-allowed-1@example.com>",
      "Authentication-Results: mx.google.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Ready to launch Gmail OAuth over HTTPS 443.",
    ].join("\r\n");
    const strangerRaw = [
      "From: Spam <spam@evil.org>",
      "To: owner@gmail.com",
      "Subject: Untrusted Pitch",
      "Date: Fri, 01 Jan 2027 12:01:00 +0000",
      "Message-ID: <msg-spam-1@evil.org>",
      "Authentication-Results: mx.google.com; dkim=pass header.d=evil.org",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Buy now",
    ].join("\r\n");
    state.messages.set("gm_2", { id: "gm_2", threadId: "thr_2", labelIds: ["INBOX", "UNREAD"], raw: strangerRaw });
    state.messages.set("gm_1", { id: "gm_1", threadId: "thr_1", labelIds: ["INBOX", "UNREAD"], raw: allowedRaw });
    // P1-3: multi-page history traversal
    state.historyPages = [
      { ids: ["gm_1"], historyId: "1004" },
      { ids: ["gm_2"], historyId: "1005" },
    ];
    state.historyId = "1005";

    expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 1, blocked: 1 });
    state.historyPages = undefined;
    expect(inbound[0]).toMatchObject({
      subject: "Q2 Launch Check",
      text: "Ready to launch Gmail OAuth over HTTPS 443.",
    });
    expect(blocked).toEqual([{ senderAddress: "spam@evil.org" }]);

    // P1-3: >10 page history overflow safely re-anchors instead of skipping messages
    state.historyPages = Array.from({ length: 12 }, (_, i) => ({ ids: ["gm_1"], historyId: String(2000 + i) }));
    state.historyId = "2500";
    expect(await connector.pollOnce()).toEqual({ reanchored: true, delivered: 0, blocked: 0 });
    state.historyPages = undefined;

    // listMessages paginates past page 1 when allowed_senders filters out page 1 (gm_1 on page 2)
    state.listPageSize = 1;
    const listed = await connector.listMessages({ limit: 1 });
    expect(listed.messages).toHaveLength(1);
    expect(listed.messages[0]!.from.address).toBe("alice@example.com");
    state.listPageSize = undefined;

    // P0-6: sendDirect includes Bcc header in raw MIME AND passes threadId on reply
    const targetRes = connector.resolveOutboundTarget({
      replyRef: inbound[0]!.ref,
      bcc: ["audit@example.com"],
    });
    expect(targetRes.ok).toBe(true);
    if (targetRes.ok) {
      expect(targetRes.target.threadId).toBe("thr_1");
      await connector.sendDirect({ ...targetRes.target, text: "Sent over HTTPS 443 with Bcc." });
    }
    expect(state.sentPayloads[0]!.threadId).toBe("thr_1");
    expect(state.sentPayloads[0]!.raw).toContain("Bcc: audit@example.com");
    expect(parseRawEmail(state.sentPayloads[0]!.raw).text).toContain("Sent over HTTPS 443 with Bcc.");

    // P1-2 + P2-3: resolveLabelId fails closed on unknown label; invalid msg ID rejected
    const directClient = new GmailRestClient({
      botId: "bot_1", triggerId: "tr_gm_oauth", refreshToken: state.validRefreshToken,
      initialAccessToken: state.validAccessToken, initialExpiresAtMs: Date.now() + 3600_000,
      refreshAccessToken: makeRefreshFn(), apiBaseUrl: mock.baseUrl,
    });
    await expect(directClient.resolveLabelId("NoSuchLabel")).rejects.toThrow("Gmail label not found");
    expect(await directClient.getMessageRaw("../bad/id")).toBeNull();

    // Concurrent refresh coalescing (3 parallel calls -> 1 refresh)
    state.validAccessToken = "ya29.rotated-server-side";
    const beforeRefreshCount = state.refreshCount;
    await Promise.all([
      connector.listMessages({ limit: 5 }),
      connector.listMessages({ limit: 5 }),
      connector.listMessages({ limit: 5 }),
    ]);
    expect(state.refreshCount - beforeRefreshCount).toBe(1);

    // Revoked token -> session_expired; 1-click reconnect restores connected
    state.validAccessToken = "ya29.invalidated";
    state.refreshRevoked = true;
    await connector.pollOnce();
    expect(connector.getAccountSummary().status).toBe("session_expired");
    expect(statuses.at(-1)).toMatchObject({ provider: "gmail", status: "session_expired" });

    state.refreshRevoked = false;
    state.validRefreshToken = "1//refresh-token-reconnected";
    state.validAccessToken = "ya29.reconnected";
    expect(await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken,
      accessToken: state.validAccessToken,
      expiresAtMs: Date.now() + 3600_000,
      scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
    })).toEqual({ ok: true, accountEmail: "owner@gmail.com" });
    expect(connector.getAccountSummary().status).toBe("connected");
    connector.stop();
  });

  it("generates an in-process X.509 v3 localhost TLS cert with SAN, key pair, and valid signature", () => {
    const fresh = generateSelfSignedTlsCert();
    const x509 = new crypto.X509Certificate(fresh.cert);
    expect(x509.ca).toBe(true);
    expect(x509.subjectAltName).toContain("DNS:localhost");
    expect(x509.subjectAltName).toContain("IP Address:127.0.0.1");
    expect(x509.verify(x509.publicKey)).toBe(true);
    expect(x509.checkPrivateKey(crypto.createPrivateKey(fresh.key))).toBe(true);
    expect(x509.checkHost("localhost")).toBe("localhost");
    expect(x509.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(x509.checkHost("evil.example")).toBeUndefined();
    expect(x509.checkIP("127.0.0.2")).toBeUndefined();
  });

  it("tunnels GmailRestClient and refresh request through HTTP CONNECT TLS proxy with byte caps", async () => {
    const tlsServer = https.createServer(
      { key: certPair.key, cert: certPair.cert },
      createMockGoogleHandler(state),
    );
    const tlsPort = await new Promise<number>((resolve) => {
      tlsServer.listen(0, "127.0.0.1", () => resolve((tlsServer.address() as net.AddressInfo).port));
    });

    const connectTargets: string[] = [];
    const proxySockets = new Set<net.Socket>();
    const proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectTargets.push(req.url ?? "");
      proxySockets.add(clientSocket as net.Socket);
      const upstream = net.connect(tlsPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      proxySockets.add(upstream);
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
      clientSocket.on("close", () => {
        proxySockets.delete(clientSocket as net.Socket);
        upstream.destroy();
      });
      upstream.on("close", () => proxySockets.delete(upstream));
    });
    const proxyPort = await new Promise<number>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", () => resolve((proxyServer.address() as net.AddressInfo).port));
    });

    try {
      const proxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "" };
      const client = new GmailRestClient({
        botId: "bot_1",
        triggerId: "tr_gm_oauth",
        refreshToken: state.validRefreshToken,
        initialAccessToken: state.validAccessToken,
        initialExpiresAtMs: Date.now() + 3600_000,
        refreshAccessToken: makeRefreshFn(),
        apiBaseUrl: "https://gmail.googleapis.com",
        env: proxyEnv,
        ca: certPair.cert,
        rejectUnauthorized: false,
      });
      const profile = await client.getProfile();
      expect(profile.emailAddress).toBe("owner@gmail.com");

      // Also verify refreshGmailOAuth transport path tunnels through HTTP CONNECT
      const refreshRes = await requestWithSystemProxy({
        url: "https://alook.ai/oauth/token",
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: state.validRefreshToken }).toString(),
        maxBytes: 64 * 1024,
        timeoutMs: 10_000,
        env: proxyEnv,
        ca: certPair.cert,
        rejectUnauthorized: false,
      });
      expect(refreshRes.status).toBe(200);
      expect(connectTargets).toEqual(["gmail.googleapis.com:443", "alook.ai:443"]);

      // P0-7: response byte cap rejects oversized body
      await expect(requestWithSystemProxy({
        url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
        headers: { Authorization: `Bearer ${state.validAccessToken}` },
        maxBytes: 8,
        timeoutMs: 10_000,
        env: proxyEnv,
        ca: certPair.cert,
        rejectUnauthorized: false,
      })).rejects.toThrow("Response exceeds byte cap");
    } finally {
      for (const s of proxySockets) s.destroy();
      proxyServer.closeAllConnections?.();
      tlsServer.closeAllConnections?.();
      await new Promise<void>((r) => proxyServer.close(() => r()));
      await new Promise<void>((r) => tlsServer.close(() => r()));
    }
  });

  it("enforces local PII block, replyMode (read_only / draft_only), and App Password -> OAuth upgrade", async () => {
    const manager = new ImConnectorManager({
      stateRootDir: tmpDir,
      onStatus: () => undefined,
      onDeliverImEvent: async () => undefined,
      onReportDelivery: async () => undefined,
      refreshGmailOAuth: makeRefreshFn(),
      gmailApiBaseUrl: mock.baseUrl,
      disableEmailBackgroundLoop: true,
    });
    const legacyStore = new EmailStore(tmpDir, "bot_1", "tr_gm_oauth");
    legacyStore.saveCredentials("owner@gmail.com", "abcdefghijklmnop");
    manager.syncTriggers([baseConfig({ outboundPolicy: "auto_send", replyMode: "ask_first" })]);
    const connector = manager.resolveGmailConnector("bot_1", { account: "owner@gmail.com" })!;
    expect(connector.getAccountSummary().authType).toBe("app_password");

    expect(await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken,
      accessToken: state.validAccessToken,
      expiresAtMs: Date.now() + 3600_000,
      scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
    })).toEqual({ ok: true, accountEmail: "owner@gmail.com" });
    expect(connector.getAccountSummary().authType).toBe("oauth");

    const piiProxy: PiiProxy = {
      filterWithResult: vi.fn(async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("SSN-123-45-6789") ? [{ id: "builtin.ssn", name: "SSNFilter" }] : [],
      })),
      local: vi.fn(async () => ({ revision: 0, plugins: [] })),
    };

    const broker = new CredentialBroker({
      upstreamBaseUrl: mock.baseUrl,
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "runner_key_1");
    const proxy = await startCredentialProxy(broker, {
      localServices: { imConnectorManager: manager, pii: piiProxy },
    });
    const postMail = async (route: string, body: Record<string, unknown>) => {
      const res = await fetch(`${proxy.url}${route}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reg.voucher}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    try {
      const piiRes = await postMail(LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["alice@example.com"], subject: "Tax docs", text: "My secret SSN-123-45-6789",
      });
      expect(piiRes.status).toBe(422);
      expect(state.sentPayloads).toHaveLength(0);

      manager.syncTriggers([baseConfig({ outboundPolicy: "auto_send", replyMode: "read_only" })]);
      expect((await postMail(LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["alice@example.com"], subject: "Hi", text: "Draft attempt",
      })).status).toBe(403);
      expect((await postMail(LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["alice@example.com"], subject: "Hi", text: "Send attempt",
      })).status).toBe(403);

      manager.syncTriggers([baseConfig({ outboundPolicy: "auto_send", replyMode: "draft_only" })]);
      expect((await postMail(LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["alice@example.com"], subject: "Draft ok", text: "Safe draft text",
      })).status).toBe(200);
      expect(state.draftRaws).toHaveLength(1);
      expect((await postMail(LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["alice@example.com"], subject: "Send blocked", text: "Should be blocked",
      })).status).toBe(403);
      expect(state.sentPayloads).toHaveLength(0);
    } finally {
      await proxy.close();
      manager.stopAll();
    }
  });

  it("covers poison skip, partial-batch dedupe, list/detail expiry, maxResults & HTTP edge cases", async () => {
    const inboundIds: string[] = [];
    const statuses: ImStatusFrame[] = [];
    const connector = new GmailConnector(tmpDir, baseConfig(), {
      onInboundEmail: async (ev) => {
        inboundIds.push(ev.externalDeliveryId);
      },
      onBlockedEmail: async () => undefined,
      onStatus: (f) => {
        statuses.push(f);
      },
      refreshGmailOAuth: makeRefreshFn(),
      gmailApiBaseUrl: mock.baseUrl,
      disableBackgroundLoop: true,
    });

    // P2-4: email mismatch failure must not pollute restClientCache
    const mismatch = await connector.connectWithOAuth("wrong@gmail.com", {
      refreshToken: "1//wrong-refresh-token",
      accessToken: state.validAccessToken,
      expiresAtMs: Date.now() + 3600_000,
    });
    expect(mismatch.ok).toBe(false);

    // R5 P2-2: failed OAuth upgrade on a connected App Password connector preserves status="connected"
    connector.store.saveCredentials("owner@gmail.com", "abcdefghijklmnop");
    expect(connector.getAccountSummary().status).toBe("connected");
    const failedUpgrade = await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: "1//revoked-upgrade-token",
      accessToken: "ya29.bad-access-token",
      expiresAtMs: Date.now() + 3600_000,
    });
    expect(failedUpgrade.ok).toBe(false);
    expect(connector.getAccountSummary().status).toBe("connected");

    expect(await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken,
      accessToken: state.validAccessToken,
      expiresAtMs: Date.now() + 3600_000,
    })).toEqual({ ok: true, accountEmail: "owner@gmail.com" });

    // P1-4: oversized poison message skipped + partial-batch transient failure does not re-deliver msg 1
    const mkRaw = (id: string, subj: string) => [
      "From: Alice <alice@example.com>",
      "To: owner@gmail.com",
      `Subject: ${subj}`,
      `Message-ID: <${id}@example.com>`,
      "Authentication-Results: mx.google.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com",
      "",
      `Body ${id}`,
    ].join("\r\n");
    state.messages.set("gm_a", { id: "gm_a", threadId: "thr_a", labelIds: ["INBOX"], raw: mkRaw("a", "Msg A") });
    state.messages.set("gm_big", { id: "gm_big", threadId: "thr_big", labelIds: ["INBOX"], raw: mkRaw("big", "Big") });
    state.messages.set("gm_b", { id: "gm_b", threadId: "thr_b", labelIds: ["INBOX"], raw: mkRaw("b", "Msg B") });
    state.oversizedMessageId = "gm_big";
    state.failMessageIdOnce = "gm_b";
    state.historyPages = [{ ids: ["gm_a", "gm_big", "gm_b"], historyId: "1020" }];

    await expect(connector.pollOnce()).rejects.toThrow("Transient upstream failure");
    expect(inboundIds).toEqual(["gmail:gm_a"]);

    // Second poll retries same history window: gm_a is deduped, gm_big is skipped as poison, gm_b delivers!
    expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 1, blocked: 0 });
    expect(inboundIds).toEqual(["gmail:gm_a", "gmail:gm_b"]);
    state.historyPages = undefined;
    state.oversizedMessageId = undefined;

    // P1-5: listMessages passes remaining limit - messages.length per page
    state.listMaxResultsSeen = [];
    state.listPageSize = 1;
    const listed = await connector.listMessages({ limit: 2 });
    expect(listed.messages).toHaveLength(2);
    expect(state.listMaxResultsSeen).toEqual([2, 1]);

    // P1-5: token_expired during listMessages & getMessageDetail marks session_expired + sanitize copy
    expect(sanitizeEmailTransportError(new GmailTokenExpiredError())).toContain("reconnect with Google");
    expect(
      sanitizeEmailTransportError(Object.assign(new Error("boom"), { code: "timeout" }), "fallback", "oauth"),
    ).not.toContain("993/465");

    const refA = listed.messages[0]!.mailRef;
    state.validAccessToken = "ya29.stale";
    state.refreshRevoked = true;
    await expect(connector.listMessages({ limit: 1 })).rejects.toThrow(GmailTokenExpiredError);
    expect(connector.getAccountSummary().status).toBe("session_expired");
    expect(statuses.at(-1)?.status).toBe("session_expired");
    await expect(connector.getMessageDetail(refA)).rejects.toThrow(GmailTokenExpiredError);

    // P2-1: Accept-Encoding: identity, 3xx immediate close, and premature socket close ("Response truncated")
    let seenAcceptEncoding: string | undefined;
    const edgeSrv = http.createServer((req, res) => {
      seenAcceptEncoding = req.headers["accept-encoding"];
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://evil.example/" });
        res.end("ignored body");
        return;
      }
      if (req.url === "/truncate") {
        res.writeHead(200, { "content-length": "100" });
        res.flushHeaders();
        res.write("partial", () => res.socket?.destroy());
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    const edgePort = await new Promise<number>((r) =>
      edgeSrv.listen(0, "127.0.0.1", () => r((edgeSrv.address() as net.AddressInfo).port)),
    );
    try {
      const redir = await requestWithSystemProxy({
        url: `http://127.0.0.1:${edgePort}/redirect`, maxBytes: 1024, timeoutMs: 5_000,
      });
      expect(redir.status).toBe(302);
      expect(redir.body.byteLength).toBe(0);
      expect(seenAcceptEncoding).toBe("identity");
      await expect(requestWithSystemProxy({
        url: `http://127.0.0.1:${edgePort}/truncate`, maxBytes: 1024, timeoutMs: 5_000,
      })).rejects.toThrow(/aborted|Response truncated/i);
    } finally {
      edgeSrv.closeAllConnections?.();
      await new Promise<void>((r) => edgeSrv.close(() => r()));
    }
    connector.stop();
  });

  it("wires refreshGmailOAuth across 200, token_expired, 502, and network error", async () => {
    let mode: "ok" | "expired" | "err" = "ok";
    const apiSrv = http.createServer((req, res) => {
      if (req.url !== "/api/community/email/oauth/refresh" || req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accessToken: "ya29.wired", expiresAtMs: Date.now() + 60_000 }));
      } else if (mode === "expired") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "token_expired", error: "Revoked by Google" }));
      } else {
        res.writeHead(502, { "content-type": "application/json" });
        res.end("");
      }
    });
    const apiPort = await new Promise<number>((r) =>
      apiSrv.listen(0, "127.0.0.1", () => r((apiSrv.address() as net.AddressInfo).port)),
    );
    const ac = new AbortController();
    const mgr = createDaemonImConnectorManager({
      stateRootDir: tmpDir,
      serverUrl: `http://127.0.0.1:${apiPort}///`,
      machineKey: "cmk_test_key",
      stopSignal: ac.signal,
      log: createLogger({ level: "error", out: () => {}, err: () => {} }),
      isStopping: () => false,
      getChannel: () => null,
      getManager: () => null,
      getRouter: () => null,
      getBotSync: () => ({ syncNow: async () => undefined } as never),
    });
    const refresh = (mgr as unknown as { opts: { refreshGmailOAuth: GmailTokenRefreshFn } }).opts.refreshGmailOAuth;
    try {
      const ok = await refresh({ botId: "bot_1", triggerId: "tr_1", refreshToken: "1//ref" });
      expect(ok).toMatchObject({ ok: true, accessToken: "ya29.wired" });

      mode = "expired";
      const exp = await refresh({ botId: "bot_1", triggerId: "tr_1", refreshToken: "1//ref" });
      expect(exp).toEqual({
        ok: false, code: "token_expired", error: "Revoked by Google", httpStatus: 401,
      });

      mode = "err";
      const fail = await refresh({ botId: "bot_1", triggerId: "tr_1", refreshToken: "1//ref" });
      expect(fail).toEqual({
        ok: false, code: "connection_failed", error: "Token refresh failed (HTTP 502)", httpStatus: 502,
      });
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
    }
    const netErr = await refresh({ botId: "bot_1", triggerId: "tr_1", refreshToken: "1//ref" });
    expect(netErr).toMatchObject({ ok: false, code: "connection_failed" });
    mgr.stopAll();
  });

  it("clears inFlightRefresh, emits telemetry, skips bad list msgs, and re-anchors history", async () => {
    // P0-1: 2 sequential expirations call refreshAccessToken TWICE, and transient refresh failure recovers
    let tokenSeq = 0;
    let transientFail = false;
    const apiSrv = http.createServer((req, res) => {
      const auth = req.headers.authorization;
      const expected = `Bearer ya29.seq_${tokenSeq}`;
      if (auth !== expected) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 401, message: "expired" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ emailAddress: "owner@gmail.com", historyId: String(100 + tokenSeq) }));
    });
    const apiPort = await new Promise<number>((r) =>
      apiSrv.listen(0, "127.0.0.1", () => r((apiSrv.address() as net.AddressInfo).port)),
    );
    let refreshCalls = 0;
    const client = new GmailRestClient({
      botId: "bot_p0", triggerId: "tr_p0", refreshToken: "1//ref_p0",
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      refreshAccessToken: async () => {
        refreshCalls += 1;
        if (transientFail) {
          return { ok: false, code: "connection_failed", error: "Upstream 502", httpStatus: 502 };
        }
        tokenSeq += 1;
        return { ok: true, accessToken: `ya29.seq_${tokenSeq}`, expiresAtMs: Date.now() + 1_000 };
      },
    });
    try {
      // First refresh succeeds (expiresAtMs within 60s skew window -> next call must refresh again!)
      const p1 = await client.getProfile();
      expect(p1.historyId).toBe("101");
      expect(refreshCalls).toBe(1);

      // Second sequential expiration MUST call refreshAccessToken a 2nd time (P0-1 regression!)
      const p2 = await client.getProfile();
      expect(p2.historyId).toBe("102");
      expect(refreshCalls).toBe(2);

      // Transient refresh failure rejects with preserved httpStatus=502, and does NOT poison next call!
      transientFail = true;
      let caughtErr: (Error & { status?: number }) | null = null;
      try {
        await client.getProfile();
      } catch (e) {
        caughtErr = e as Error & { status?: number };
      }
      expect(caughtErr?.status).toBe(502);
      expect(classifyImError(caughtErr, { protocol: "http", httpStatus: caughtErr?.status })).toEqual({
        outcome: "error", errorCode: "http_5xx",
      });
      transientFail = false;
      const p3 = await client.getProfile();
      expect(p3.historyId).toBe("103");
      expect(refreshCalls).toBe(4);
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
    }

    // P1-5: classifyImError classifies token_expired as auth_failed & handleTokenExpired emits daemon.im telemetry
    expect(classifyImError(new GmailTokenExpiredError())).toEqual({ outcome: "error", errorCode: "auth_failed" });

    // P1-6 + P1-4 + P2-4: listMessages skips oversized/malformed messages, OAuth->AP->OAuth re-anchors cursor,
    // wakeup payload includes replyMode, and OAuth getMessageDetail + blocked raw sender + telemetry work!
    const opEvents: Array<{ errorCode?: string; target?: string }> = [];
    const wakeups: Array<{ payload: { replyMode?: string } }> = [];
    const blockedSenders: string[] = [];
    const cfg = baseConfig({
      replyMode: "draft_only",
      readScope: "allowed_senders", allowedSenders: ["boss@acme.com"],
    });
    const connector = new GmailConnector(tmpDir, cfg, {
      gmailApiBaseUrl: mock.baseUrl,
      refreshGmailOAuth: makeRefreshFn(),
      onOpTelemetry: (ev) => { opEvents.push({ errorCode: ev.errorCode, target: ev.target }); },
      onInboundEmail: async (ev) => { wakeups.push({ payload: ev.payload }); },
      onBlockedEmail: async (ev) => { blockedSenders.push(ev.senderAddress); },
      disableBackgroundLoop: true,
    });
    const c1 = await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken, accessToken: state.validAccessToken, expiresAtMs: Date.now() + 3_600_000,
    });
    expect(c1.ok).toBe(true);
    expect(connector.store.loadHistoryCursor()?.historyId).toBe(state.historyId);

    // Simulate switching OAuth -> App Password -> OAuth with same email: cursor MUST re-anchor to new historyId!
    connector.store.saveCredentials("owner@gmail.com", "abcdefghijklmnop");
    state.historyId = "2500";
    const c2 = await connector.connectWithOAuth("owner@gmail.com", {
      refreshToken: state.validRefreshToken, accessToken: state.validAccessToken, expiresAtMs: Date.now() + 3_600_000,
    });
    expect(c2.ok).toBe(true);
    expect(connector.store.loadHistoryCursor()?.historyId).toBe("2500");

    // P1-4: inbound OAuth wakeup includes replyMode ("draft_only") + P2-4 getMessageDetail returns detail
    const goodRaw = [
      "From: Boss <boss@acme.com>", "To: owner@gmail.com", "Subject: Status",
      "Date: Tue, 01 Jan 2027 10:00:00 +0000", "Message-ID: <good@acme.com>",
      "Authentication-Results: mx.google.com; dkim=pass header.d=acme.com", "", "Hello team",
    ].join("\r\n");
    state.messages.set("gm_good", { id: "gm_good", threadId: "th_good", labelIds: ["INBOX", "UNREAD"], raw: goodRaw });
    // Malformed-header message (no From) & oversized message in listMessages MUST be skipped, not crash 502!
    state.messages.set("gm_bad_hdr", {
      id: "gm_bad_hdr", threadId: "th_bad", labelIds: ["INBOX"],
      raw: "From: not-an-email\r\nSubject: Broken\r\n\r\nbad",
    });
    state.messages.set("gm_huge_meta", {
      id: "gm_huge_meta", threadId: "th_huge", labelIds: ["INBOX"], raw: "From: boss@acme.com\r\n\r\nx",
    });
    state.oversizedMessageId = "gm_huge_meta";

    const listed = await connector.listMessages({ limit: 5 });
    expect(listed.messages.map((m) => m.subject)).toEqual(["Status"]);
    const detail = await connector.getMessageDetail(listed.messages[0]!.mailRef);
    expect(detail?.text).toContain("Hello team");

    // P1-4: pollOnce delivers wakeup with replyMode="draft_only"
    state.oversizedMessageId = undefined;
    state.historyAddedIds.push("gm_good");
    state.historyId = "2501";
    const polled = await connector.pollOnce();
    expect(polled).toEqual({ reanchored: false, delivered: 1, blocked: 0 });
    expect(wakeups[0]?.payload.replyMode).toBe("draft_only");

    // P1-5: handleTokenExpired on poll emits daemon.im auth_failed telemetry
    state.validAccessToken = "ya29.stale";
    state.refreshRevoked = true;
    await connector.pollOnce();
    expect(opEvents.some((e) => e.errorCode === "auth_failed" && e.target === "poll")).toBe(true);
    expect(blockedSenders).toEqual([]);
    connector.stop();

    // P2-2: Cold-restart recovery — fresh GmailConnector loads persisted encrypted OAuth credentials from disk
    // without calling connectWithOAuth(), then runs listMessages() and pollOnce() (incl. blocked sender raw fetch)
    state.refreshRevoked = false;
    state.validAccessToken = "ya29.cold_restart_ok";
    const coldBlocked: string[] = [];
    const coldConnector = new GmailConnector(tmpDir, cfg, {
      gmailApiBaseUrl: mock.baseUrl,
      refreshGmailOAuth: makeRefreshFn(),
      onInboundEmail: async () => undefined,
      onBlockedEmail: async (ev) => { coldBlocked.push(ev.senderAddress); },
      disableBackgroundLoop: true,
    });
    const coldListed = await coldConnector.listMessages({ limit: 5 });
    expect(coldListed.messages.map((m) => m.subject)).toEqual(["Status"]);
    const blockedRaw = [
      "From: Stranger <stranger@evil.test>", "To: owner@gmail.com", "Subject: Blocked",
      "Date: Tue, 01 Jan 2027 10:05:00 +0000", "Message-ID: <blocked@evil.test>",
      "Authentication-Results: mx.google.com; dkim=pass header.d=evil.test", "", "Nope",
    ].join("\r\n");
    state.messages.set("gm_blocked", {
      id: "gm_blocked", threadId: "th_blocked", labelIds: ["INBOX", "UNREAD"], raw: blockedRaw,
    });
    state.historyAddedIds.push("gm_blocked");
    state.historyId = "2502";
    const coldPolled = await coldConnector.pollOnce();
    expect(coldPolled).toEqual({ reanchored: false, delivered: 0, blocked: 1 });
    expect(coldBlocked).toEqual(["stranger@evil.test"]);
    coldConnector.stop();
  });
});

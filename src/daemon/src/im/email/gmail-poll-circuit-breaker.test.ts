import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import type { DaemonImTriggerConfig, ImStatusFrame } from "../../server/contract.js";
import { classifyImError } from "../../telemetry/native-analytics.js";
import type { DaemonOpEvent } from "../../telemetry/op-telemetry-buffer.js";
import { GmailConnector } from "./gmail-connector.js";
import {
  DEFAULT_MAX_POLL_BACKOFF_MS,
  DEFAULT_POLL_INTERVAL_MS,
  GmailPollCircuitState,
  classifyGmailPollError,
  computePollBackoffMs,
  isTransientGmail403,
  parseRetryAfterMs,
} from "./gmail-poll-policy.js";
import { GmailRestClient, GmailTokenExpiredError, type GmailTokenRefreshFn } from "./gmail-rest-client.js";
import { GmailImapClient } from "./imap-client.js";

const toBase64Url = (input: string): string => Buffer.from(input, "utf8").toString("base64url");

interface MockHttpServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startMockServer(handler: http.RequestListener): Promise<MockHttpServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    ...headers,
  });
  res.end(payload);
}

function makeConfig(overrides: Partial<DaemonImTriggerConfig> = {}): DaemonImTriggerConfig {
  return {
    triggerId: "tr_gm_941",
    botId: "bot_941",
    provider: "gmail",
    name: "Gmail",
    enabled: true,
    accessPolicy: "allowlist",
    allowedSenders: ["boss@acme.test"],
    instruction: "",
    accountEmail: "owner@gmail.com",
    folderOrLabel: "INBOX",
    outboundPolicy: "approval_required",
    replyMode: "ask_first",
    readScope: "allowed_senders",
    ...overrides,
  };
}

function assertAllOpsValid(ops: readonly DaemonOpEvent[], forbiddenSubstrings: readonly string[] = []): void {
  for (const ev of ops) {
    const parsed = parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "linux" });
    expect(parsed).not.toBeNull();
    const serialized = JSON.stringify(ev);
    for (const secret of forbiddenSubstrings) {
      expect(serialized).not.toContain(secret);
    }
  }
}

async function waitUntil(pred: () => boolean, maxTurns = 400): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (pred()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createScriptedImapTransport(
  responder: (line: string, send: (raw: string) => void) => void,
) {
  let connectCount = 0;
  return {
    getConnectCount: () => connectCount,
    transport: {
      connect: async () => {
        connectCount += 1;
        const clientSide = new PassThrough();
        const serverSide = new PassThrough();
        const pushToClient = clientSide.write.bind(clientSide);
        let buf = "";
        const send = (raw: string) => {
          pushToClient(raw);
        };
        serverSide.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let idx = buf.indexOf("\r\n");
          while (idx !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            responder(line, send);
            idx = buf.indexOf("\r\n");
          }
        });
        const combined = Object.assign(clientSide, {
          write: ((chunk: Buffer | string, ...rest: unknown[]) => {
            serverSide.write(chunk);
            const cb = rest.find((a) => typeof a === "function") as (() => void) | undefined;
            cb?.();
            return true;
          }) as typeof clientSide.write,
        });
        queueMicrotask(() => send("* OK Gimap ready\r\n"));
        return combined;
      },
    },
  };
}

describe("gmail-poll-policy pure helpers", () => {
  it("parses and clamps Retry-After delta-seconds and HTTP-date to [0, 15m]", () => {
    const now = Date.parse("2027-01-02T12:00:00.000Z");
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
    expect(parseRetryAfterMs("   ", now)).toBeUndefined();
    expect(parseRetryAfterMs("invalid-date", now)).toBeUndefined();
    expect(parseRetryAfterMs("45", now)).toBe(45_000);
    expect(parseRetryAfterMs(["120", "30"], now)).toBe(120_000);
    expect(parseRetryAfterMs("999999", now)).toBe(DEFAULT_MAX_POLL_BACKOFF_MS);
    expect(parseRetryAfterMs("Sat, 02 Jan 2027 12:02:00 GMT", now)).toBe(120_000);
    expect(parseRetryAfterMs("Sat, 02 Jan 2027 14:00:00 GMT", now)).toBe(DEFAULT_MAX_POLL_BACKOFF_MS);
    expect(parseRetryAfterMs("Sat, 02 Jan 2027 11:00:00 GMT", now)).toBe(0);
  });

  it("splits Gmail 403 rate-limit reasons vs permanent permission reasons", () => {
    for (const reason of [
      "rateLimitExceeded",
      "userRateLimitExceeded",
      "dailyLimitExceeded",
      "quotaExceeded",
      "concurrentLimitExceeded",
      "backendError",
    ]) {
      expect(isTransientGmail403({ apiReason: reason })).toBe(true);
    }
    expect(isTransientGmail403({ apiDomain: "usageLimits" })).toBe(true);
    expect(isTransientGmail403({ message: "User-rate limit exceeded" })).toBe(true);
    expect(isTransientGmail403({ apiReason: "insufficientPermissions" })).toBe(false);
    expect(isTransientGmail403({ apiReason: "accessNotConfigured" })).toBe(false);
    expect(isTransientGmail403({ apiDomain: "usageLimits", apiReason: "accessNotConfigured" })).toBe(false);
    expect(isTransientGmail403({ apiDomain: "usageLimits", apiReason: "ipRefererBlocked" })).toBe(false);
    expect(isTransientGmail403({ apiReason: "forbidden", message: "Rate limit" })).toBe(false);
    expect(
      classifyGmailPollError(
        Object.assign(new Error("Gmail API disabled"), {
          status: 403,
          apiDomain: "usageLimits",
          apiReason: "accessNotConfigured",
        }),
        "oauth",
      ),
    ).toMatchObject({ kind: "permanent", circuitReason: "permission_denied", authScoped: true });
  });

  it("computes deterministic jittered exponential backoff 30s -> 15m and honors clamped Retry-After", () => {
    const seq = [1, 2, 3, 4, 5, 6, 7].map((n) =>
      computePollBackoffMs({
        consecutiveFailures: n,
        baseIntervalMs: DEFAULT_POLL_INTERVAL_MS,
        maxBackoffMs: DEFAULT_MAX_POLL_BACKOFF_MS,
        random: () => 0.5,
      }),
    );
    expect(seq).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);

    // Bounded jitter [0.8, 1.2] clamped to [base, cap]
    expect(
      computePollBackoffMs({
        consecutiveFailures: 2,
        baseIntervalMs: 30_000,
        maxBackoffMs: 900_000,
        random: () => 0,
      }),
    ).toBe(48_000);
    expect(
      computePollBackoffMs({
        consecutiveFailures: 2,
        baseIntervalMs: 30_000,
        maxBackoffMs: 900_000,
        random: () => 1,
      }),
    ).toBe(72_000);

    // Retry-After wins when larger than jittered backoff, clamped at 15m
    expect(
      computePollBackoffMs({
        consecutiveFailures: 1,
        baseIntervalMs: 30_000,
        maxBackoffMs: 900_000,
        retryAfterMs: 180_000,
        random: () => 0.5,
      }),
    ).toBe(180_000);
    expect(
      computePollBackoffMs({
        consecutiveFailures: 1,
        baseIntervalMs: 30_000,
        maxBackoffMs: 900_000,
        retryAfterMs: 3_600_000,
        random: () => 0.5,
      }),
    ).toBe(900_000);
  });

  it("classifies permanent vs transient errors and updates classifyImError 403 precedence", () => {
    expect(classifyGmailPollError(Object.assign(new Error("x"), { code: "invalid_credentials" }), "app_password"))
      .toMatchObject({ kind: "permanent", circuitReason: "auth_failed", authScoped: true });
    expect(classifyGmailPollError(Object.assign(new Error("x"), { code: "label_not_found" }), "oauth"))
      .toMatchObject({ kind: "permanent", circuitReason: "label_not_found", authScoped: false });
    expect(classifyGmailPollError(Object.assign(new Error("x"), { code: "forbidden", status: 403 }), "oauth"))
      .toMatchObject({ kind: "permanent", circuitReason: "permission_denied", authScoped: true });
    expect(classifyGmailPollError(Object.assign(new Error("x"), { code: "invalid_request", status: 400 }), "oauth"))
      .toMatchObject({ kind: "permanent", circuitReason: "invalid_request", authScoped: false });
    expect(classifyGmailPollError(Object.assign(new Error("x"), { status: 404 }), "oauth"))
      .toMatchObject({ kind: "permanent", circuitReason: "invalid_request", authScoped: false });
    expect(
      classifyGmailPollError(
        Object.assign(new Error("limit"), {
          status: 403,
          code: "rate_limited",
          apiReason: "userRateLimitExceeded",
          retryAfterMs: 60_000,
        }),
        "oauth",
      ),
    ).toEqual({ kind: "transient", retryAfterMs: 60_000 });

    expect(
      classifyImError(
        Object.assign(new Error("User rate limit"), { code: "rate_limited", status: 403 }),
        { protocol: "http", httpStatus: 403 },
      ),
    ).toEqual({ outcome: "error", errorCode: "rate_limited" });
    expect(
      classifyImError(
        Object.assign(new Error("Gmail label not found."), { code: "label_not_found" }),
        { protocol: "http" },
      ),
    ).toEqual({ outcome: "error", errorCode: "label_not_found" });
  });
});

describe("GmailConnector poll guards, backoff, circuit breaker & recovery", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-gmail-cb-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stops timer loop on tokenExpired, ignores unchanged syncTriggers, and drains on finishConnect", async () => {
    let historyCalls = 0;
    let mode: "expire" | "ok" = "expire";
    const srv = await startMockServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return sendJson(res, 200, { emailAddress: "owner@gmail.com", historyId: "100" });
      }
      if (url.pathname === "/gmail/v1/users/me/history") {
        historyCalls += 1;
        if (mode === "expire") return sendJson(res, 401, { error: { message: "Invalid Credentials" } });
        return sendJson(res, 200, {
          historyId: "101",
          history: [{ messagesAdded: [{ message: { id: "msg_after_reauth" } }] }],
        });
      }
      if (url.pathname === "/gmail/v1/users/me/messages/msg_after_reauth") {
        const raw = [
          "From: Boss <boss@acme.test>",
          "To: owner@gmail.com",
          "Subject: Recovered",
          "Date: Sat, 02 Jan 2027 12:00:00 +0000",
          "Message-ID: <rec@acme.test>",
          "Authentication-Results: mx.google.com; dkim=pass header.d=acme.test",
          "",
          "Back online",
        ].join("\r\n");
        if (url.searchParams.get("format") === "metadata") {
          return sendJson(res, 200, {
            id: "msg_after_reauth",
            threadId: "th_rec",
            labelIds: ["INBOX", "UNREAD"],
            sizeEstimate: raw.length,
            payload: {
              headers: [
                { name: "From", value: "Boss <boss@acme.test>" },
                { name: "To", value: "owner@gmail.com" },
                { name: "Subject", value: "Recovered" },
                { name: "Date", value: "Sat, 02 Jan 2027 12:00:00 +0000" },
                { name: "Message-ID", value: "<rec@acme.test>" },
                { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.d=acme.test" },
              ],
            },
          });
        }
        return sendJson(res, 200, {
          id: "msg_after_reauth",
          threadId: "th_rec",
          labelIds: ["INBOX", "UNREAD"],
          raw: toBase64Url(raw),
        });
      }
      sendJson(res, 404, { error: { message: "not found" } });
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const statuses: ImStatusFrame[] = [];
      const ops: DaemonOpEvent[] = [];
      const delivered: string[] = [];
      let refreshCalls = 0;
      const refreshFn: GmailTokenRefreshFn = async () => {
        refreshCalls += 1;
        if (mode === "expire") {
          return { ok: false, code: "connection_failed", errorCode: "invalid_grant", error: "Token revoked" };
        }
        return { ok: true, accessToken: "ya29.fresh", expiresAtMs: Date.now() + 3_600_000 };
      };

      const connector = new GmailConnector(tmpDir, makeConfig(), {
        gmailApiBaseUrl: srv.baseUrl,
        refreshGmailOAuth: refreshFn,
        pollIntervalMs: 30_000,
        onStatus: (f) => statuses.push(f),
        onOpTelemetry: (e) => ops.push(e),
        onInboundEmail: async (ev) => { delivered.push(ev.payload.subject); },
        onBlockedEmail: async () => undefined,
      });

      const connRes = await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//revoked",
        accessToken: "ya29.stale",
        expiresAtMs: Date.now() + 3_600_000,
      });
      expect(connRes.ok).toBe(true);

      // Immediate poll (0ms) hits 401 -> refresh invalid_grant -> GmailTokenExpiredError.
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => statuses.length >= 1 && vi.getTimerCount() === 0);
      expect(historyCalls).toBe(1);
      expect(refreshCalls).toBe(1);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ provider: "gmail", status: "session_expired" });
      expect(ops.filter((e) => e.name === "daemon.im" && e.outcome === "error")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);

      // Advancing 10 minutes + unchanged syncTriggers + pause/resume must NEVER re-arm timer.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      connector.updateConfig(makeConfig());
      connector.updateConfig(makeConfig({ enabled: false }));
      connector.updateConfig(makeConfig({ enabled: true, folderOrLabel: "Work" }));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(historyCalls).toBe(1);
      expect(refreshCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      // Re-auth via connectWithOAuth resets tokenExpired and immediately drains queued mail.
      mode = "ok";
      connector.updateConfig(makeConfig({ folderOrLabel: "INBOX" }));
      const reauth = await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//fresh",
        accessToken: "ya29.fresh",
        expiresAtMs: Date.now() + 3_600_000,
      });
      expect(reauth.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => delivered.length >= 1);
      expect(delivered).toEqual(["Recovered"]);
      assertAllOpsValid(ops, ["owner@gmail.com", "1//revoked"]);
      connector.stop();
    } finally {
      await srv.close();
    }
  });

  it("splits Gmail 403 rate-limit vs permanent errors, honors Retry-After, and guards #936 cooldown", async () => {
    let historyCalls = 0;
    let mode: "rate_limit_403" | "ok" | "perm_403" = "rate_limit_403";
    const srv = await startMockServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return sendJson(res, 200, { emailAddress: "owner@gmail.com", historyId: "200" });
      }
      if (url.pathname === "/gmail/v1/users/me/history") {
        historyCalls += 1;
        if (mode === "rate_limit_403") {
          return sendJson(
            res,
            403,
            {
              error: {
                code: 403,
                message: "User-rate limit exceeded",
                status: "PERMISSION_DENIED",
                errors: [{ domain: "usageLimits", reason: "userRateLimitExceeded" }],
              },
            },
            { "Retry-After": "120" },
          );
        }
        if (mode === "perm_403") {
          return sendJson(res, 403, {
            error: {
              code: 403,
              message: "Insufficient Permission for owner@gmail.com",
              status: "PERMISSION_DENIED",
              errors: [{ domain: "global", reason: "insufficientPermissions" }],
            },
          });
        }
        return sendJson(res, 200, { historyId: "200", history: [] });
      }
      sendJson(res, 404, {});
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const statuses: ImStatusFrame[] = [];
      const ops: DaemonOpEvent[] = [];
      let canDeliver = true;
      const connector = new GmailConnector(tmpDir, makeConfig(), {
        gmailApiBaseUrl: srv.baseUrl,
        refreshGmailOAuth: async () => ({ ok: true, accessToken: "ya29.ok", expiresAtMs: Date.now() + 3_600_000 }),
        pollIntervalMs: 30_000,
        pollCircuitBreakerThreshold: 3,
        random: () => 0.5,
        canDeliverInbound: () => canDeliver,
        onStatus: (f) => statuses.push(f),
        onOpTelemetry: (e) => ops.push(e),
        onInboundEmail: async () => undefined,
        onBlockedEmail: async () => undefined,
      });
      await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//ok",
        accessToken: "ya29.ok",
        expiresAtMs: Date.now() + 3_600_000,
      });

      // Poll #1 hits transient 403 userRateLimitExceeded with Retry-After: 120s.
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => ops.length >= 1 && vi.getTimerCount() === 1);
      expect(historyCalls).toBe(1);
      expect(statuses).toEqual([]);
      expect(ops).toEqual([
        expect.objectContaining({
          name: "daemon.im",
          surface: "gmail",
          target: "poll",
          outcome: "error",
          errorCode: "rate_limited",
        }),
      ]);

      // Must NOT poll at 30s or 90s — Retry-After 120s governs!
      await vi.advanceTimersByTimeAsync(110_000);
      expect(historyCalls).toBe(1);

      // At 120s, recover cleanly on 200.
      mode = "ok";
      await vi.advanceTimersByTimeAsync(15_000);
      await waitUntil(() => historyCalls >= 2 && connector.getAccountSummary().status === "connected");
      expect(historyCalls).toBe(2);
      expect(connector.getAccountSummary().status).toBe("connected");

      // #936 wake cooldown: canDeliverInbound() === false for > threshold ticks (6 ticks) must not trip breaker.
      canDeliver = false;
      const opsBeforeCooldown = ops.length;
      await vi.advanceTimersByTimeAsync(6 * 30_000);
      expect(historyCalls).toBe(2);
      expect(ops).toHaveLength(opsBeforeCooldown);
      expect(statuses).toEqual([]);
      expect(connector.getAccountSummary().status).toBe("connected");

      // Lift cooldown + inject permanent 403 insufficientPermissions -> immediate auth-scoped circuit trip.
      canDeliver = true;
      mode = "perm_403";
      await vi.advanceTimersByTimeAsync(30_000);
      await waitUntil(() => statuses.length >= 1 && vi.getTimerCount() === 0);
      expect(historyCalls).toBe(3);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ provider: "gmail", status: "error" });
      expect(statuses[0]!.error).not.toContain("owner@gmail.com");
      expect(vi.getTimerCount()).toBe(0);
      expect(ops.slice(opsBeforeCooldown)).toHaveLength(1);
      expect(ops.at(-1)).toMatchObject({ errorCode: "auth_failed", outcome: "error" });

      // Auth-scoped circuit MUST NOT reset on folder change or pause->resume!
      connector.updateConfig(makeConfig({ folderOrLabel: "Other" }));
      connector.updateConfig(makeConfig({ enabled: false }));
      connector.updateConfig(makeConfig({ enabled: true, folderOrLabel: "INBOX" }));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(historyCalls).toBe(3);
      expect(vi.getTimerCount()).toBe(0);

      assertAllOpsValid(ops, ["owner@gmail.com"]);
      connector.stop();
    } finally {
      await srv.close();
    }
  });

  it("handles label_not_found with 0-PII status, resets on folder fix, and emits connected once", async () => {
    let labelsCalls = 0;
    let historyCalls = 0;
    const srv = await startMockServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return sendJson(res, 200, { emailAddress: "owner@gmail.com", historyId: "300" });
      }
      if (url.pathname === "/gmail/v1/users/me/labels") {
        labelsCalls += 1;
        return sendJson(res, 200, { labels: [{ id: "Label_Work", name: "Work" }] });
      }
      if (url.pathname === "/gmail/v1/users/me/history") {
        historyCalls += 1;
        return sendJson(res, 200, { historyId: "300", history: [] });
      }
      sendJson(res, 404, {});
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const statuses: ImStatusFrame[] = [];
      const ops: DaemonOpEvent[] = [];
      const connector = new GmailConnector(
        tmpDir,
        makeConfig({ folderOrLabel: "SecretVIP-Payroll" }),
        {
          gmailApiBaseUrl: srv.baseUrl,
          refreshGmailOAuth: async () => ({ ok: true, accessToken: "ya29.ok", expiresAtMs: Date.now() + 3_600_000 }),
          pollIntervalMs: 30_000,
          onStatus: (f) => statuses.push(f),
          onOpTelemetry: (e) => ops.push(e),
          onInboundEmail: async () => undefined,
          onBlockedEmail: async () => undefined,
        },
      );
      await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//ok",
        accessToken: "ya29.ok",
        expiresAtMs: Date.now() + 3_600_000,
      });

      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => statuses.length >= 1 && vi.getTimerCount() === 0);
      expect(labelsCalls).toBe(1);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ provider: "gmail", status: "error" });
      expect(statuses[0]!.error).not.toContain("SecretVIP-Payroll");
      expect(ops).toEqual([
        expect.objectContaining({ name: "daemon.im", surface: "gmail", target: "poll", errorCode: "label_not_found" }),
      ]);
      expect(vi.getTimerCount()).toBe(0);

      // Unchanged syncTriggers must NOT reset label_not_found circuit.
      connector.updateConfig(makeConfig({ folderOrLabel: "SecretVIP-Payroll" }));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(labelsCalls).toBe(1);

      // Fixing folderOrLabel resets non-auth circuit, clears label cache, polls immediately, and emits connected ONCE.
      connector.updateConfig(makeConfig({ folderOrLabel: "Work" }));
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => statuses.length >= 2 && historyCalls >= 1 && vi.getTimerCount() === 1);
      expect(labelsCalls).toBe(2);
      expect(historyCalls).toBe(1);
      expect(statuses).toHaveLength(2);
      expect(statuses[1]).toMatchObject({ provider: "gmail", status: "connected", error: null });
      expect(ops.at(-1)).toMatchObject({
        name: "daemon.im",
        surface: "gmail",
        target: "poll_recovered",
        outcome: "ok",
      });

      // Subsequent healthy polls do NOT re-emit connected.
      await vi.advanceTimersByTimeAsync(30_000);
      await waitUntil(() => historyCalls >= 2);
      expect(historyCalls).toBe(2);
      expect(statuses).toHaveLength(2);

      assertAllOpsValid(ops, ["SecretVIP-Payroll", "owner@gmail.com"]);
      connector.stop();
    } finally {
      await srv.close();
    }
  });

  it("backs off on transient 5xx, trips breaker at N failures (1 error/poll), and fences stale polls", async () => {
    let historyCalls = 0;
    let mode: "503" | "slow_403" | "ok" = "503";
    const slowGate: { release: (() => void) | null } = { release: null };
    const srv = await startMockServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return sendJson(res, 200, { emailAddress: "owner@gmail.com", historyId: "400" });
      }
      if (url.pathname === "/gmail/v1/users/me/history") {
        historyCalls += 1;
        if (mode === "503") return sendJson(res, 503, { error: { message: "Backend Error" } });
        if (mode === "slow_403") {
          slowGate.release = () => {
            if (!res.destroyed) {
              sendJson(res, 403, { error: { errors: [{ reason: "insufficientPermissions" }] } });
            }
          };
          return;
        }
        return sendJson(res, 200, { historyId: "400", history: [] });
      }
      sendJson(res, 404, {});
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const statuses: ImStatusFrame[] = [];
      const ops: DaemonOpEvent[] = [];
      const connector = new GmailConnector(tmpDir, makeConfig(), {
        gmailApiBaseUrl: srv.baseUrl,
        refreshGmailOAuth: async () => ({ ok: true, accessToken: "ya29.ok", expiresAtMs: Date.now() + 3_600_000 }),
        pollIntervalMs: 30_000,
        pollCircuitBreakerThreshold: 3,
        random: () => 0.5,
        onStatus: (f) => statuses.push(f),
        onOpTelemetry: (e) => ops.push(e),
        onInboundEmail: async () => undefined,
        onBlockedEmail: async () => undefined,
      });
      await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//ok",
        accessToken: "ya29.ok",
        expiresAtMs: Date.now() + 3_600_000,
      });

      // Fail #1 at t=0 -> schedules 30s
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => ops.length >= 1 && vi.getTimerCount() === 1);
      expect(historyCalls).toBe(1);
      expect(statuses).toEqual([]);

      // Fail #2 at t=30s -> schedules 60s
      await vi.advanceTimersByTimeAsync(30_000);
      await waitUntil(() => ops.length >= 2 && vi.getTimerCount() === 1);
      expect(historyCalls).toBe(2);
      expect(statuses).toEqual([]);

      // Must NOT fire at +30s (still waiting for 60s backoff)
      await vi.advanceTimersByTimeAsync(30_000);
      expect(historyCalls).toBe(2);

      // Fail #3 at +60s -> trips circuit breaker (threshold=3), emits im_status error, 1 error per poll (3 total)
      await vi.advanceTimersByTimeAsync(30_000);
      await waitUntil(() => statuses.length >= 1 && vi.getTimerCount() === 0);
      expect(historyCalls).toBe(3);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({ provider: "gmail", status: "error" });
      expect(ops.filter((e) => e.outcome === "error")).toHaveLength(3);
      expect(vi.getTimerCount()).toBe(0);

      // Pause -> Resume resets non-auth consecutive-failure circuit and starts slow_403 poll.
      mode = "slow_403";
      connector.updateConfig(makeConfig({ enabled: false }));
      connector.updateConfig(makeConfig({ enabled: true }));
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => historyCalls >= 4 && slowGate.release !== null);
      expect(historyCalls).toBe(4);

      // While poll #4 is in-flight, folderOrLabel config change synchronously bumps epoch, aborts pollAbort,
      // and arms pendingImmediatePoll so poll #5 runs immediately after poll #4 unwinds without tripping breaker!
      mode = "ok";
      connector.updateConfig(makeConfig({ readScope: "folder" }));
      slowGate.release?.();
      await waitUntil(() => vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => historyCalls >= 5 && statuses.length >= 2);

      // Stale slow_403 must NOT have tripped circuit or emitted extra error; fresh poll succeeded!
      expect(historyCalls).toBe(5);
      expect(connector.getAccountSummary().status).toBe("connected");
      expect(ops.filter((e) => e.outcome === "error")).toHaveLength(3);
      expect(statuses.at(-1)).toMatchObject({ provider: "gmail", status: "connected", error: null });

      assertAllOpsValid(ops);
      connector.stop();
    } finally {
      await srv.close();
    }
  });

  it("classifies IMAP login invalid_credentials vs UNAVAILABLE and SELECT NONEXISTENT with 0-PII status", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let loginMode: "unavailable" | "auth_fail" | "ok" = "unavailable";
    let selectMode: "nonexistent" | "ok" = "nonexistent";
    const imapMock = createScriptedImapTransport((line, send) => {
      const m = line.match(/^(A\d+)\s+(.+)$/i);
      if (!m) {
        if (line.includes("{")) send("+ go ahead\r\n");
        else if (loginMode === "unavailable") send("A0001 NO [UNAVAILABLE] Temporary System Error\r\n");
        else if (loginMode === "auth_fail") send("A0001 NO [AUTHENTICATIONFAILED] Invalid credentials\r\n");
        else send("A0001 OK Authenticated\r\n");
        return;
      }
      const [, tag, cmd] = m;
      if (/^LOGIN\b/i.test(cmd!)) {
        send("+ go ahead\r\n");
        return;
      }
      if (/^SELECT\b/i.test(cmd!)) {
        if (selectMode === "nonexistent") {
          send(`${tag} NO [NONEXISTENT] Unknown Mailbox: SecretFolder941 (Failure)\r\n`);
        } else {
          send("* 0 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1]\r\n");
          send(`${tag} OK Selected\r\n`);
        }
        return;
      }
      if (/^LOGOUT\b/i.test(cmd!)) {
        send(`* BYE\r\n${tag} OK Bye\r\n`);
      }
    });

    // Direct unit check on GmailImapClient for UNAVAILABLE vs invalid_credentials vs NONEXISTENT
    const c1 = new GmailImapClient({ testTransport: imapMock.transport });
    await c1.connect();
    await expect(c1.login("owner@gmail.com", "abcdefghijklmnop")).rejects.toSatisfy(
      (e: Error & { code?: string }) => e.code === undefined && /unavailable/i.test(e.message),
    );
    c1.close();

    // GmailConnector IMAP poll: UNAVAILABLE -> backoff; NONEXISTENT -> 0-PII breaker; auth_fail -> auth breaker.
    const statuses: ImStatusFrame[] = [];
    const ops: DaemonOpEvent[] = [];
    const connector = new GmailConnector(
      tmpDir,
      makeConfig({ folderOrLabel: "SecretFolder941" }),
      {
        imapTestTransport: imapMock.transport,
        pollIntervalMs: 30_000,
        pollCircuitBreakerThreshold: 5,
        random: () => 0.5,
        onStatus: (f) => statuses.push(f),
        onOpTelemetry: (e) => ops.push(e),
        onInboundEmail: async () => undefined,
        onBlockedEmail: async () => undefined,
      },
    );
    connector.store.saveCredentials("owner@gmail.com", "abcdefghijklmnop");
    connector.start();

    // Poll #1: UNAVAILABLE -> transient backoff (no circuit trip)
    await vi.advanceTimersByTimeAsync(10);
    await waitUntil(() => ops.length >= 1 && vi.getTimerCount() === 1);
    expect(statuses).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // Poll #2 at +30s: login OK, SELECT NO [NONEXISTENT] -> permanent label_not_found with 0 raw folder name
    loginMode = "ok";
    await vi.advanceTimersByTimeAsync(30_000);
    await waitUntil(() => statuses.length >= 1 && vi.getTimerCount() === 0);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ provider: "gmail", status: "error" });
    expect(statuses[0]!.error).not.toContain("SecretFolder941");
    expect(ops.at(-1)).toMatchObject({
      name: "daemon.im",
      surface: "gmail",
      target: "poll",
      errorCode: "label_not_found",
    });
    expect(vi.getTimerCount()).toBe(0);

    // Fix folder -> poll #3 hits auth_fail -> permanent auth-scoped circuit
    loginMode = "auth_fail";
    selectMode = "ok";
    connector.updateConfig(makeConfig({ folderOrLabel: "INBOX" }));
    await vi.advanceTimersByTimeAsync(10);
    await waitUntil(() => statuses.length >= 2 && vi.getTimerCount() === 0);
    expect(statuses).toHaveLength(2);
    expect(statuses[1]).toMatchObject({ provider: "gmail", status: "error" });
    expect(ops.at(-1)).toMatchObject({ errorCode: "auth_failed" });
    expect(vi.getTimerCount()).toBe(0);

    // Pause->resume must NOT reset IMAP auth-scoped circuit
    const connectsAfterAuthFail = imapMock.getConnectCount();
    connector.updateConfig(makeConfig({ enabled: false }));
    connector.updateConfig(makeConfig({ enabled: true }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(imapMock.getConnectCount()).toBe(connectsAfterAuthFail);

    assertAllOpsValid(ops, ["SecretFolder941", "abcdefghijklmnop", "owner@gmail.com"]);
    connector.stop();
  });

  it("handles refresh proxy 403/400/429 codes properly via GmailRestClient", async () => {
    const srv = await startMockServer((_req, res) => sendJson(res, 200, {}));
    try {
      const client403 = new GmailRestClient({
        botId: "b1",
        triggerId: "t1",
        refreshToken: "rt",
        apiBaseUrl: srv.baseUrl,
        refreshAccessToken: async () => ({
          ok: false,
          code: "connection_failed",
          errorCode: "forbidden",
          httpStatus: 403,
          error: "Forbidden",
        }),
      });
      await expect(client403.getProfile()).rejects.toSatisfy((e: Error & { code?: string; status?: number }) => {
        const decision = classifyGmailPollError(e, "oauth");
        return e.code === "forbidden" && decision.kind === "permanent" && decision.authScoped;
      });

      const client429 = new GmailRestClient({
        botId: "b1",
        triggerId: "t1",
        refreshToken: "rt",
        apiBaseUrl: srv.baseUrl,
        refreshAccessToken: async () => ({
          ok: false,
          code: "connection_failed",
          errorCode: "rate_limited",
          httpStatus: 429,
          retryAfterMs: 90_000,
          error: "Too many",
        }),
      });
      await expect(client429.getProfile()).rejects.toSatisfy((e: Error & { code?: string; retryAfterMs?: number }) => {
        const decision = classifyGmailPollError(e, "oauth");
        return decision.kind === "transient" && decision.retryAfterMs === 90_000;
      });
    } finally {
      await srv.close();
    }
  });

  it("keeps session_expired when concurrent runRestRead 401 races an in-flight pollOnce", async () => {
    const stateUnit = new GmailPollCircuitState();
    stateUnit.markTokenExpired();
    expect(stateUnit.markSuccess()).toEqual({ emitRecovered: false });
    expect(stateUnit.tokenExpired).toBe(true);
    expect(stateUnit.degradedReported).toBe(true);

    let expireNext = false;
    const rawEmail = [
      "From: Boss <boss@acme.test>",
      "To: owner@gmail.com",
      "Subject: InFlight",
      "Date: Sat, 02 Jan 2027 12:00:00 +0000",
      "Message-ID: <inflight@acme.test>",
      "Authentication-Results: mx.google.com; dkim=pass header.d=acme.test",
      "",
      "Body text",
    ].join("\r\n");
    const srv = await startMockServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return sendJson(res, 200, { emailAddress: "owner@gmail.com", historyId: "500" });
      }
      if (expireNext) {
        return sendJson(res, 401, { error: { message: "Token expired" } });
      }
      if (url.pathname === "/gmail/v1/users/me/history") {
        return sendJson(res, 200, {
          historyId: "501",
          history: [{ messagesAdded: [{ message: { id: "msg_race" } }] }],
        });
      }
      if (url.pathname === "/gmail/v1/users/me/messages/msg_race") {
        if (url.searchParams.get("format") === "metadata") {
          return sendJson(res, 200, {
            id: "msg_race",
            threadId: "th_race",
            labelIds: ["INBOX"],
            sizeEstimate: rawEmail.length,
            payload: {
              headers: [
                { name: "From", value: "Boss <boss@acme.test>" },
                { name: "To", value: "owner@gmail.com" },
                { name: "Subject", value: "InFlight" },
                { name: "Date", value: "Sat, 02 Jan 2027 12:00:00 +0000" },
                { name: "Message-ID", value: "<inflight@acme.test>" },
                { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.d=acme.test" },
              ],
            },
          });
        }
        return sendJson(res, 200, {
          id: "msg_race",
          threadId: "th_race",
          labelIds: ["INBOX"],
          raw: toBase64Url(rawEmail),
        });
      }
      sendJson(res, 404, {});
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const statuses: ImStatusFrame[] = [];
      const ops: DaemonOpEvent[] = [];
      const inboundGate: { entered: boolean; release: (() => void) | null } = {
        entered: false,
        release: null,
      };
      const connector = new GmailConnector(tmpDir, makeConfig(), {
        gmailApiBaseUrl: srv.baseUrl,
        refreshGmailOAuth: async () =>
          expireNext
            ? { ok: false, code: "token_expired", error: "Revoked", httpStatus: 401 }
            : { ok: true, accessToken: "ya29.ok", expiresAtMs: Date.now() + 3_600_000 },
        pollIntervalMs: 30_000,
        onStatus: (f) => statuses.push(f),
        onOpTelemetry: (e) => ops.push(e),
        onInboundEmail: async () => {
          inboundGate.entered = true;
          await new Promise<void>((resolve) => {
            inboundGate.release = resolve;
          });
        },
        onBlockedEmail: async () => undefined,
      });

      await connector.connectWithOAuth("owner@gmail.com", {
        refreshToken: "1//ok",
        accessToken: "ya29.ok",
        expiresAtMs: Date.now() + 3_600_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      await waitUntil(() => inboundGate.entered);

      // Concurrent runRestRead (listMessages) hits 401 while pollOnce is awaiting onInboundEmail.
      expireNext = true;
      await expect(connector.listMessages({ limit: 5 })).rejects.toBeInstanceOf(GmailTokenExpiredError);
      expect(statuses.map((s) => s.status)).toEqual(["session_expired"]);

      // Completing the in-flight pollOnce MUST NOT overwrite session_expired with connected or re-arm timers.
      inboundGate.release?.();
      await waitUntil(() => vi.getTimerCount() === 0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(statuses.map((s) => s.status)).toEqual(["session_expired"]);
      expect(connector.getAccountSummary().status).toBe("session_expired");
      expect(vi.getTimerCount()).toBe(0);
      expect(ops.filter((e) => e.target === "poll_recovered")).toEqual([]);
      assertAllOpsValid(ops, ["owner@gmail.com"]);
      connector.stop();
    } finally {
      await srv.close();
    }
  });
});

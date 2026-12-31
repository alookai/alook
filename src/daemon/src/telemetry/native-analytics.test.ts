import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import {
  classifyDaemonStartError,
  classifyImError,
  classifyWsSocketError,
  classifyWsUpgradeStatus,
  DEFAULT_ANALYTICS_SERVER_URL,
  flushPendingCrashMarker,
  PENDING_CRASH_MAX_AGE_MS,
  pendingCrashMarkerPath,
  recordWsControlTelemetryEvent,
  reportBootOrCrashFailure,
  resolveAnalyticsServerUrl,
  sanitizeCloneErrorCode,
  sanitizeExitErrorCode,
  sendDaemonNativeAnalytics,
  writePendingCrashMarker,
  WsTelemetryTracker,
} from "./native-analytics.js";
import { reportDaemonBootFailure } from "../cli/daemon-runner.js";
import { buildCloneTurnTelemetryEvent, OpTelemetryBuffer } from "./op-telemetry-buffer.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-native-analytics-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("native-analytics", () => {
  it("posts validated daemon operation/lifecycle events with X-Alook-Client: native and fails open", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchOk = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const sent = await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai/",
      appVersion: "26.12.3002",
      platform: "darwin",
      fetchImpl: fetchOk,
      events: [
        {
          kind: "lifecycle",
          name: "daemon.crash",
          surface: "daemon_cli",
          target: "runtime",
          outcome: "error",
          errorCode: "uncaught_exception",
        },
        { kind: "feature" as never, name: "daemon.ignored" },
        { kind: "operation", name: "daemon.oversized", value: 9_999 },
      ],
    });
    expect(sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://alook.ai/api/analytics/events");
    expect(calls[0]!.init.headers).toEqual({
      "content-type": "application/json",
      "x-alook-client": "native",
    });
    const parsedBody = JSON.parse(String(calls[0]!.init.body)) as { events: Record<string, unknown>[] };
    expect(parsedBody.events).toEqual([
      {
        kind: "lifecycle",
        name: "daemon.crash",
        clientType: "daemon",
        platform: "macos",
        appVersion: "26.12.3002",
        surface: "daemon_cli",
        target: "runtime",
        outcome: "error",
        errorCode: "uncaught_exception",
      },
    ]);
    expect(parseAnalyticsEvent(parsedBody.events[0])).not.toBeNull();

    // Non-http URL, empty/invalid batch, prod URL without explicit fetch in test env, and fetch throw all fail open
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "ftp://invalid.example",
      events: [{ kind: "lifecycle", name: "daemon.boot" }],
      fetchImpl: fetchOk,
    })).toBe(false);
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai",
      events: [{ kind: "feature" as never, name: "daemon.bad" }],
      fetchImpl: fetchOk,
    })).toBe(false);
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai",
      events: [{ kind: "lifecycle", name: "daemon.boot" }],
    })).toBe(false);
    const fetchThrow = vi.fn(async () => { throw new Error("network down"); }) as unknown as typeof fetch;
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai",
      events: [{ kind: "lifecycle", name: "daemon.boot", platform: "freebsd" } as never],
      platform: "freebsd",
      fetchImpl: fetchThrow,
    })).toBe(false);
    const fetchHang = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as unknown as typeof fetch;
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai",
      events: [{ kind: "lifecycle", name: "daemon.boot" }],
      fetchImpl: fetchHang,
      timeoutMs: 10,
    })).toBe(false);
  });

  it("writes/consumes pending-crash.json with symlink refusal, corrupt JSON, and offline retry", async () => {
    const dir = makeTempDir();
    expect(writePendingCrashMarker(dir, {
      name: "daemon.crash",
      stage: "runtime",
      errorCode: "uncaught_exception",
      occurredAtMs: 1_000_000,
    })).toBe(true);
    expect(writePendingCrashMarker(dir, {
      name: "daemon.bad" as never,
      stage: "runtime",
      errorCode: "uncaught_exception",
    })).toBe(false);
    const blockingFile = path.join(dir, "not-a-dir");
    fs.writeFileSync(blockingFile, "x");
    expect(writePendingCrashMarker(blockingFile, {
      name: "daemon.boot",
      stage: "start",
      errorCode: "init_failed",
    })).toBe(false);

    const flushedPayloads: Record<string, unknown>[] = [];
    const captureFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { events: Record<string, unknown>[] };
      flushedPayloads.push(...parsed.events);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: captureFetch, nowMs: 1_005_000,
    })).toBe(true);
    expect(flushedPayloads).toEqual([expect.objectContaining({
      kind: "lifecycle",
      name: "daemon.crash",
      surface: "daemon_cli",
      target: "runtime",
      outcome: "error",
      errorCode: "uncaught_exception",
    })]);
    expect(parseAnalyticsEvent(flushedPayloads[0])).not.toBeNull();
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // Expired marker (>7d) is discarded on flush
    expect(writePendingCrashMarker(dir, {
      name: "daemon.boot",
      stage: "lock",
      errorCode: "lock_busy",
      occurredAtMs: 1_000,
    })).toBe(true);
    expect(await flushPendingCrashMarker({
      baseDir: dir,
      serverUrl: "https://alook.ai",
      fetchImpl: captureFetch,
      nowMs: 1_000 + PENDING_CRASH_MAX_AGE_MS + 1,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // Oversized and small corrupt-JSON markers are discarded and unlinked
    fs.writeFileSync(pendingCrashMarkerPath(dir), "x".repeat(5_000));
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: captureFetch,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);
    fs.writeFileSync(pendingCrashMarkerPath(dir), "{not-valid-json");
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: captureFetch,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // Symlink target is refused without overwriting
    const symlinkTarget = path.join(dir, "victim.txt");
    fs.writeFileSync(symlinkTarget, "untouched");
    fs.symlinkSync(symlinkTarget, pendingCrashMarkerPath(dir));
    expect(writePendingCrashMarker(dir, {
      name: "daemon.crash",
      stage: "runtime",
      errorCode: "unhandled_rejection",
    })).toBe(false);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: captureFetch,
    })).toBe(false);
    expect(fs.readFileSync(symlinkTarget, "utf8")).toBe("untouched");
    if (fs.existsSync(pendingCrashMarkerPath(dir))) fs.unlinkSync(pendingCrashMarkerPath(dir));

    // Online report clears marker; offline report leaves marker for next boot flush
    const fetchOk = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const fetchFail = vi.fn(async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
    expect(await reportBootOrCrashFailure({
      baseDir: dir,
      serverUrl: "https://alook.ai",
      name: "daemon.boot",
      stage: "activate",
      errorCode: "activation_timeout",
      fetchImpl: fetchOk,
    })).toBe(true);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // Offline report leaves marker; offline flush retains marker across attempts 1 & 2, then succeeds when online
    expect(await reportBootOrCrashFailure({
      baseDir: dir,
      serverUrl: "https://alook.ai",
      name: "daemon.boot",
      stage: "spawn",
      errorCode: "receipt_timeout",
      fetchImpl: fetchFail,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(true);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchFail,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(true);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchOk,
    })).toBe(true);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchOk,
    })).toBe(false);

    // Exhausting max offline flush attempts (3) unlinks marker so stale crash cannot stick forever
    expect(writePendingCrashMarker(dir, {
      name: "daemon.crash", stage: "runtime", errorCode: "uncaught_exception",
    })).toBe(true);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchFail,
    })).toBe(false);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchFail,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(true);
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: fetchFail,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // P2-2: concurrent newer crash written during in-flight flush is NOT clobbered
    expect(writePendingCrashMarker(dir, {
      name: "daemon.boot", stage: "lock", errorCode: "lock_busy", occurredAtMs: 2_000_000,
    })).toBe(true);
    const racyFetch = vi.fn(async () => {
      writePendingCrashMarker(dir, {
        name: "daemon.crash", stage: "runtime", errorCode: "unhandled_rejection", occurredAtMs: 2_001_000,
      });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    expect(await flushPendingCrashMarker({
      baseDir: dir, serverUrl: "https://alook.ai", fetchImpl: racyFetch, nowMs: 2_002_000,
    })).toBe(true);
    expect(JSON.parse(fs.readFileSync(pendingCrashMarkerPath(dir), "utf8"))).toMatchObject({
      name: "daemon.crash", errorCode: "unhandled_rejection",
    });
    fs.unlinkSync(pendingCrashMarkerPath(dir));

    // P2-3: sendDaemonNativeAnalytics cancels non-empty error response body to free keep-alive socket
    const cancelSpy = vi.fn(async () => {});
    const bodyRes = { ok: false, body: { cancel: cancelSpy } } as unknown as Response;
    expect(await sendDaemonNativeAnalytics({
      serverUrl: "https://alook.ai",
      events: [{ kind: "lifecycle", name: "daemon.boot", surface: "daemon_cli", target: "lock", outcome: "error" }],
      fetchImpl: (async () => bodyRes) as unknown as typeof fetch,
    })).toBe(false);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // P1-2: resolveAnalyticsServerUrl + reportBootOrCrashFailure empty-URL isolation
    expect(resolveAnalyticsServerUrl({ env: {} })).toBe(DEFAULT_ANALYTICS_SERVER_URL);
    expect(resolveAnalyticsServerUrl({ serverUrl: "https://self.example", env: {} })).toBe("https://self.example");
    expect(resolveAnalyticsServerUrl({ env: { ALOOK_SERVER_URL: "https://env.example" } })).toBe("https://env.example");
    expect(resolveAnalyticsServerUrl({ wsUrl: "wss://self.example/ws", env: {} })).toBe("");
    expect(resolveAnalyticsServerUrl({ env: { ALOOK_SERVER_WS_URL: "wss://self.example/ws" } })).toBe("");
    expect(await reportBootOrCrashFailure({
      baseDir: dir, serverUrl: "", name: "daemon.boot", stage: "runner", errorCode: "init_failed", fetchImpl: fetchOk,
    })).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);

    // P1-5: reportDaemonBootFailure skips CLI typos and self-hosted --ws-url-only, but defaults for Alook Cloud
    expect(await reportDaemonBootFailure(
      { baseDir: dir, serverUrl: "http://127.0.0.1:1", machineKey: "bad_prefix" },
      new Error("invalid machine key format"),
    )).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);
    expect(await reportDaemonBootFailure(
      { baseDir: dir, serverUrl: undefined, wsUrl: "wss://self.example/ws", machineKey: "cmt_valid" },
      new Error("daemon start timed out"),
    )).toBe(false);
    expect(fs.existsSync(pendingCrashMarkerPath(dir))).toBe(false);
    // Cloud default (no serverUrl and no custom wsUrl) writes marker safely (network blocked in test env)
    expect(await reportDaemonBootFailure(
      { baseDir: dir, serverUrl: undefined, machineKey: "cmt_valid" },
      new Error("daemon start timed out"),
    )).toBe(false);
    expect(JSON.parse(fs.readFileSync(pendingCrashMarkerPath(dir), "utf8"))).toMatchObject({
      name: "daemon.boot", stage: "spawn", errorCode: "receipt_timeout",
    });
  });

  it("classifies start, WS socket, WS HTTP, IM, and exit errors into strict 0-PII slugs", () => {
    const activationErr = (props: Record<string, unknown>, msg = "activate failed") => {
      const e = Object.assign(new Error(msg), props);
      e.name = "PairingActivationError";
      return e;
    };
    expect(classifyDaemonStartError(activationErr({ timedOut: true }))).toEqual({
      stage: "activate", errorCode: "activation_timeout",
    });
    expect(classifyDaemonStartError(activationErr({ statusCode: 401 }))).toEqual({
      stage: "activate", errorCode: "activation_http_4xx",
    });
    expect(classifyDaemonStartError(activationErr({ statusCode: 503 }))).toEqual({
      stage: "activate", errorCode: "activation_http_5xx",
    });
    expect(classifyDaemonStartError(activationErr({}))).toEqual({
      stage: "activate", errorCode: "activation_error",
    });
    expect(classifyDaemonStartError(new Error("daemon start timed out"))).toEqual({
      stage: "spawn", errorCode: "receipt_timeout",
    });
    expect(classifyDaemonStartError(new Error("failed to spawn daemon child"))).toEqual({
      stage: "spawn", errorCode: "spawn_failed",
    });
    expect(classifyDaemonStartError(new Error("launch lock timeout"))).toEqual({
      stage: "lock", errorCode: "lock_timeout",
    });
    expect(classifyDaemonStartError(new Error("another daemon start is in progress (pid 42)"))).toEqual({
      stage: "lock", errorCode: "lock_busy",
    });
    expect(classifyDaemonStartError(new Error("unexpected"))).toEqual({
      stage: "start", errorCode: "init_failed",
    });

    expect(classifyWsSocketError({ code: "ENOTFOUND" })).toBe("dns_not_found");
    expect(classifyWsSocketError({ code: "EAI_AGAIN" })).toBe("dns_temp_fail");
    expect(classifyWsSocketError({ code: "CERT_HAS_EXPIRED" })).toBe("tls_cert_error");
    expect(classifyWsSocketError({ code: "ECONNREFUSED" })).toBe("conn_refused");
    expect(classifyWsSocketError({ code: "ECONNRESET" })).toBe("conn_reset");
    expect(classifyWsSocketError({ code: "ETIMEDOUT" })).toBe("conn_timeout");
    expect(classifyWsSocketError(new Error("tunneling socket could not be established"))).toBe("proxy_error");
    expect(classifyWsSocketError(new Error("unknown socket failure"))).toBe("socket_error");

    expect(classifyWsUpgradeStatus(401)).toBe("http_401");
    expect(classifyWsUpgradeStatus(403)).toBe("http_403");
    expect(classifyWsUpgradeStatus(429)).toBe("http_429");
    expect(classifyWsUpgradeStatus(502)).toBe("http_5xx");
    expect(classifyWsUpgradeStatus(418)).toBe("http_other");

    expect(classifyImError(null, { httpStatus: 401 })).toEqual({ outcome: "error", errorCode: "auth_failed" });
    expect(classifyImError(null, { httpStatus: 429 })).toEqual({ outcome: "error", errorCode: "rate_limited" });
    expect(classifyImError(null, { httpStatus: 404 })).toEqual({ outcome: "error", errorCode: "http_4xx" });
    expect(classifyImError(null, { httpStatus: 503 })).toEqual({ outcome: "error", errorCode: "http_5xx" });
    expect(classifyImError({ code: "invalid_credentials" })).toEqual({ outcome: "error", errorCode: "auth_failed" });
    expect(classifyImError({ code: "ETIMEDOUT" })).toEqual({ outcome: "timeout", errorCode: "network_error" });
    expect(classifyImError({ code: "ERR_TLS_CERT_ALTNAME_INVALID" })).toEqual({
      outcome: "error",
      errorCode: "tls_error",
    });
    expect(classifyImError(new Error("rate limit exceeded"))).toEqual({ outcome: "error", errorCode: "rate_limited" });
    expect(classifyImError({ code: "ECONNRESET" })).toEqual({ outcome: "error", errorCode: "network_error" });
    expect(classifyImError(new Error("550 rejected"), { protocol: "smtp" })).toEqual({
      outcome: "error", errorCode: "smtp_rejected",
    });
    expect(classifyImError(new Error("NO mailbox"), { protocol: "imap" })).toEqual({
      outcome: "error", errorCode: "imap_error",
    });
    expect(classifyImError(new Error("other"))).toEqual({ outcome: "error", errorCode: "network_error" });

    expect(sanitizeExitErrorCode("SIGKILL", null)).toBe("signal_sigkill");
    expect(sanitizeExitErrorCode(null, 137)).toBe("exit_137");
    expect(sanitizeExitErrorCode(null, -1073741510)).toBe("exit_0xc000013a");
    expect(sanitizeExitErrorCode(null, -1)).toBe("exit_0xffffffff");
    expect(sanitizeExitErrorCode(null, 3221225786)).toBe("exit_0xc000013a");
    expect(sanitizeExitErrorCode(null, null)).toBe("abnormal_exit");

    expect(sanitizeCloneErrorCode("enoent", "clone_spawn_failed")).toBe("enoent");
    expect(sanitizeCloneErrorCode("signal_sigterm", "abnormal_exit")).toBe("signal_sigterm");
    expect(sanitizeCloneErrorCode("exit_0xc000013a", "abnormal_exit")).toBe("exit_0xc000013a");
    expect(sanitizeCloneErrorCode("claude.rate_limited", "errored")).toBe("claude.rate_limited");
    expect(sanitizeCloneErrorCode("429", "errored")).toBe("errored");
    expect(sanitizeCloneErrorCode("ERR_THIRD_PARTY_LEAK_USER", "clone_spawn_failed")).toBe("clone_spawn_failed");
    expect(sanitizeCloneErrorCode("12345", "abnormal_exit")).toBe("abnormal_exit");
  });

  it("aggregates error-only ops with 25-key cap, case-insensitive keys, and WS native fallback", async () => {
    const buf = new OpTelemetryBuffer();
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

    recordWsControlTelemetryEvent({ kind: "reconnect", attempt: 2, durationMs: 400 }, buf);
    recordWsControlTelemetryEvent({ kind: "pong_timeout" }, buf);
    recordWsControlTelemetryEvent(
      { kind: "connect_error", errorCode: "dns_not_found", consecutivePreOpenFailures: 2 },
      buf,
      { serverUrl: "https://alook.ai", fetchImpl: fetchMock },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    recordWsControlTelemetryEvent(
      { kind: "connect_error", errorCode: "dns_not_found", consecutivePreOpenFailures: 3 },
      buf,
      { serverUrl: "https://alook.ai", appVersion: "26.12.3002", fetchImpl: fetchMock },
    );
    recordWsControlTelemetryEvent(
      { kind: "auth_rejected", errorCode: "auth_401_verified" },
      buf,
      { serverUrl: "https://alook.ai", appVersion: "26.12.3002", fetchImpl: fetchMock },
    );
    recordWsControlTelemetryEvent({ kind: "close", errorCode: "ws_close_1006" }, buf);

    // Repeated counter-aggregated subsystem events coalesce into single counter entries
    for (let i = 0; i < 4; i += 1) {
      buf.record({
        kind: "operation",
        name: "daemon.im",
        surface: "gmail",
        target: "poll",
        outcome: "error",
        errorCode: "imap_error",
      });
    }
    buf.record({
      kind: "operation",
      name: "daemon.local_bridge",
      surface: "server",
      target: "request",
      outcome: "error",
      errorCode: "unauthorized",
    });

    const drained = buf.drain();
    expect(drained.find((e) => e.name === "daemon.im")).toMatchObject({ value: 4, errorCode: "imap_error" });
    expect(drained.find((e) => e.name === "daemon.local_bridge")).toMatchObject({
      value: 1,
      errorCode: "unauthorized",
    });
    expect(drained.find((e) => e.name === "daemon.ws_reconnect" && e.target === "connect_error")).toMatchObject({
      value: 2, errorCode: "dns_not_found",
    });
    expect(drained.find((e) => e.name === "daemon.ws_reconnect" && e.target === "auth_rejected")).toMatchObject({
      errorCode: "auth_401_verified",
    });
    for (const ev of drained) {
      expect(parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "macos" })).not.toBeNull();
    }
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Case-variant keys coalesce into one counter slot, and counter map caps at 25 distinct keys
    const capBuf = new OpTelemetryBuffer();
    capBuf.record({
      kind: "operation", name: "daemon.account_login", surface: "claude",
      target: "oauth", outcome: "error", errorCode: "LOGIN_TIMEOUT",
    });
    capBuf.record({
      kind: "operation", name: "daemon.account_login", surface: "claude",
      target: "oauth", outcome: "error", errorCode: "login_timeout",
    });
    for (let i = 0; i < 30; i += 1) {
      capBuf.record({
        kind: "operation", name: "daemon.im", surface: "gmail",
        target: "poll", outcome: "error", errorCode: `err_key_${i}`,
      });
    }
    const capped = capBuf.drain(100);
    expect(capped).toHaveLength(25);
    expect(capped.find((e) => e.name === "daemon.account_login")).toMatchObject({
      errorCode: "login_timeout", value: 2,
    });

    // WsTelemetryTracker: pre-open close(1006) x3 triggers nativeOnly fallback once, flapping dedupes, open resets
    const tracker = new WsTelemetryTracker();
    const c1 = tracker.recordClose(1006, false);
    const c2 = tracker.recordClose(1006, false);
    const c3 = tracker.recordClose(1006, false);
    const c4 = tracker.recordClose(1006, false);
    expect(c1).toEqual({ kind: "close", errorCode: "ws_close_1006" });
    expect(c2).toBeNull();
    expect(c3).toEqual({ kind: "close", errorCode: "ws_close_1006", consecutivePreOpenFailures: 3, nativeOnly: true });
    expect(c4).toBeNull();
    const closeBuf = new OpTelemetryBuffer();
    const closeFetch = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    recordWsControlTelemetryEvent(c1!, closeBuf, { serverUrl: "https://alook.ai", fetchImpl: closeFetch });
    recordWsControlTelemetryEvent(c3!, closeBuf, { serverUrl: "https://alook.ai", fetchImpl: closeFetch });
    expect(closeBuf.drain()).toEqual([expect.objectContaining({ errorCode: "ws_close_1006", value: 1 })]);
    await vi.waitFor(() => expect(closeFetch).toHaveBeenCalledTimes(1));

    tracker.resetEpisode();
    expect(tracker.recordConnectError("dns_not_found", true)).toMatchObject({ errorCode: "dns_not_found" });
    expect(tracker.recordConnectError("conn_timeout", true)).toMatchObject({ errorCode: "conn_timeout" });
    expect(tracker.recordConnectError("dns_not_found", true)).toBeNull();
    expect(tracker.recordConnectError("conn_timeout", true)).toBeNull();

    // buildCloneTurnTelemetryEvent maps all TurnEndReason outcomes and preserves explicit errorCode
    expect(buildCloneTurnTelemetryEvent({
      backendId: "claude", endReason: "completed", durationMs: 10,
    })).toMatchObject({
      name: "daemon.agent_turn", surface: "claude", target: "clone_turn", outcome: "ok", endReason: "completed",
    });
    expect(buildCloneTurnTelemetryEvent({
      backendId: null, endReason: "stall_timeout", errorCode: "stuck_turn", durationMs: 20,
    })).toMatchObject({ surface: "unknown", outcome: "timeout", errorCode: "stuck_turn" });
    expect(buildCloneTurnTelemetryEvent({
      backendId: "codex-cli", endReason: "interrupted", durationMs: 5,
    })).toMatchObject({ outcome: "cancelled", endReason: "interrupted" });
    expect(buildCloneTurnTelemetryEvent({
      backendId: "claude", endReason: "abnormal_exit", errorCode: "signal_sigterm", durationMs: 15,
    })).toMatchObject({ outcome: "error", errorCode: "signal_sigterm" });
    expect(buildCloneTurnTelemetryEvent({ backendId: "claude", endReason: "errored", durationMs: 15 })).toMatchObject({
      outcome: "error", errorCode: "errored",
    });
  });
});

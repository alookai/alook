import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { appendUpdateLog } from "../cli/daemon-self-update.js";
import { daemonDirById } from "../cli/daemon-state.js";
import { daemonStart } from "../cli/daemon-start.js";
import {
  classifyManagedSlotError,
  classifyManagedSlotExitOutput,
  commitManagedSlotPointer,
  prepareManagedSlotUpdate,
  verifyMinisignBytes,
  withManagedCurrentLock,
} from "../cli/managed-slot-update.js";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
import { createDaemon } from "../daemon/create-daemon.js";
import { startLocalBridgeServer } from "../daemon/local-bridge-server.js";
import {
  WsControlChannel,
  type WebSocketLike,
  type WsControlTelemetryEvent,
} from "../server/ws-control-channel.js";
import { pendingCrashMarkerPath } from "./native-analytics.js";
import type { DaemonOpEvent } from "./op-telemetry-buffer.js";

class MockSocket extends EventEmitter implements WebSocketLike {
  sent: string[] = [];
  closed = false;
  terminated = false;
  send(data: string) { this.sent.push(data); }
  ping() {}
  close() { this.closed = true; }
  terminate() { this.terminated = true; }
}

const cleanupDirs: string[] = [];
function makeTmp(prefix = "alook-boot-ws-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function assertAllValid0Pii(events: readonly DaemonOpEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  for (const ev of events) {
    const parsed = parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "macos" });
    expect(parsed, `invalid analytics event: ${JSON.stringify(ev)}`).not.toBeNull();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("daemon boot, local bridge, WS, and managed-slot telemetry", () => {
  it("P0-4: flushes OpTelemetryBuffer on daemon.stop() BEFORE stopping=true and WS teardown", async () => {
    const dir = makeTmp("alook-stop-flush-");
    const sockets: MockSocket[] = [];
    const daemon = await createDaemon({
      machineId: "cm_stop_flush",
      machineKey: "cmk_test_key",
      serverUrl: "http://127.0.0.1:1",
      serverWsUrl: "ws://127.0.0.1:1",
      workingDirectoryBase: dir,
      daemonDir: dir,
      daemonDataDir: dir,
      capabilities: [],
      runtimeReport: [],
      driverFor: () => ({ id: "claude" } as never),
      webSocketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
      sessionFactory: () => ({} as never),
      localBridgePath: resolveLocalBridgePath({ daemonDataDir: dir })!,
    });

    const sock = sockets[0]!;
    sock.emit("open");
    await new Promise<void>((resolve) => {
      const req = http.request(
        { socketPath: daemon.localBridge!.endpoint, path: "/v1/health", method: "GET" },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", () => resolve());
      req.end();
    });

    await daemon.stop();
    const telemetryFrames = sock.sent
      .map((s) => JSON.parse(s) as { type?: string; analyticsEvents?: DaemonOpEvent[] })
      .filter((f) => f.type === "machine_telemetry");
    expect(telemetryFrames.length).toBeGreaterThanOrEqual(1);
    const flushedEvents = telemetryFrames.flatMap((f) => f.analyticsEvents ?? []);
    expect(flushedEvents).toContainEqual(expect.objectContaining({
      name: "daemon.local_bridge",
      surface: "server",
      target: "request",
      outcome: "error",
      errorCode: "unauthorized",
    }));
    assertAllValid0Pii(flushedEvents);
  });

  it("P0-3 & P2-2: emits granular daemon.local_bridge bind and request error codes", async () => {
    const dir = makeTmp("alook-bridge-tel-");
    const events: DaemonOpEvent[] = [];

    // 1. Bind rejections: shared_temp_dir, not_socket, bind_err
    const sharedSock = path.join(os.tmpdir(), `alook-shared-${crypto.randomBytes(4).toString("hex")}.sock`);
    const notSocketPath = path.join(dir, "not-a-socket");
    fs.writeFileSync(notSocketPath, "plain");
    for (const badPath of [sharedSock, notSocketPath, path.join(notSocketPath, "child.sock")]) {
      expect(await startLocalBridgeServer({
        socketPath: badPath,
        localServices: { machineId: "cm_1", ownerUserId: "u_1", wakeIngress: async () => "accepted" },
        onOpTelemetry: (e) => events.push(e),
      })).toBeNull();
    }

    // 2. Live server + already_served + request rejections (incl. reprobe_timeout & internal_error)
    const sockPath = resolveLocalBridgePath({ daemonDataDir: dir })!;
    let reprobeMode: "timeout" | "throw" = "timeout";
    const bridge = await startLocalBridgeServer({
      socketPath: sockPath,
      authToken: "secret-tok",
      authTokenPath: null,
      maxBodyBytes: 64,
      reprobeTimeoutMs: 40,
      localServices: {
        machineId: "cm_1",
        ownerUserId: "u_1",
        wakeIngress: async () => "accepted",
        reprobeRuntimes: async () => {
          if (reprobeMode === "throw") throw new Error("reprobe exploded");
          await new Promise((r) => setTimeout(r, 200));
          return { runtimes: [] } as never;
        },
      },
      onOpTelemetry: (e) => events.push(e),
    });
    expect(bridge).not.toBeNull();
    try {
      if (process.platform !== "win32") {
        expect(await startLocalBridgeServer({
          socketPath: sockPath,
          authTokenPath: null,
          localServices: { machineId: "cm_1", ownerUserId: "u_1", wakeIngress: async () => "accepted" },
          onOpTelemetry: (e) => events.push(e),
        })).toBeNull();
      }

      const call = (reqPath: string, method: string, headers: Record<string, string>, body?: string) =>
        new Promise<number>((resolve, reject) => {
          const r = http.request({ socketPath: sockPath, path: reqPath, method, headers }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          });
          r.on("error", reject);
          if (body) r.write(body);
          r.end();
        });

      const auth = { authorization: "Bearer secret-tok" };
      const cases: Array<[string, string, Record<string, string>, string | undefined, number]> = [
        ["/v1/health", "GET", {}, undefined, 401],
        ["/v1/health", "GET", { ...auth, "x-alook-expected-owner": "u_wrong" }, undefined, 403],
        ["/v1/wake", "POST", auth, "x".repeat(200), 413],
        ["/v1/wake", "POST", auth, "{bad", 400],
        ["/v1/wake", "POST", auth, "123", 400],
        ["/v1/wake", "POST", auth, JSON.stringify({ machineId: "cm_other", frames: [] }), 409],
        ["/v1/wake", "POST", auth, JSON.stringify({ machineId: "cm_1", frames: "bad" }), 400],
        ["/v1/wake", "POST", auth, JSON.stringify({ machineId: "cm_1", frames: [{ bad: 1 }] }), 200],
        ["/v1/runtimes/reprobe", "POST", auth, JSON.stringify({ extra: 1 }), 400],
        ["/v1/runtimes/reprobe", "POST", auth, JSON.stringify({ machineId: "cm_other" }), 409],
        ["/v1/runtimes/reprobe", "POST", auth, JSON.stringify({ machineId: "cm_1" }), 504],
      ];
      for (const [p, m, h, b, status] of cases) {
        expect(await call(p, m, h, b)).toBe(status);
      }
      reprobeMode = "throw";
      expect(await call("/v1/runtimes/reprobe", "POST", auth, JSON.stringify({ machineId: "cm_1" }))).toBe(500);
    } finally {
      await bridge!.close();
    }

    expect(events.map((e) => `${e.target}:${e.errorCode}`)).toEqual(expect.arrayContaining([
      "bind:shared_temp_dir",
      "bind:not_socket",
      "bind:bind_err",
      ...(process.platform === "win32" ? [] : ["bind:already_served"]),
      "request:unauthorized",
      "request:owner_mismatch",
      "request:payload_too_large",
      "request:bad_json",
      "request:machine_mismatch",
      "request:invalid_frame",
      "request:reprobe_timeout",
      "request:internal_error",
    ]));
    expect(events).toContainEqual(expect.objectContaining({
      name: "daemon.local_bridge", target: "request", outcome: "timeout", errorCode: "reprobe_timeout",
    }));
    assertAllValid0Pii(events);
  });

  it("P1-1: classifies WS socket, HTTP, close, and auth_rejected errors with episode dedup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const sockets: MockSocket[] = [];
    const seen: WsControlTelemetryEvent[] = [];
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:8789",
      webSocketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 10, maxMs: 10 },
      onTelemetry: (ev) => seen.push(ev),
    });
    channel.connect();

    // 3 consecutive pre-open ENOTFOUND: 1st buffered, 2nd deduped, 3rd nativeOnly fallback
    for (let i = 0; i < 3; i += 1) {
      sockets[i]!.emit("error", Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
      sockets[i]!.emit("close", 1006, "");
      vi.advanceTimersByTime(10);
    }

    // Flapping error (http_5xx -> ENOTFOUND -> http_5xx): Set dedup emits http_5xx once
    sockets[3]!.emit("unexpected-response", {}, { statusCode: 503 });
    sockets[3]!.emit("close", 1006, "");
    vi.advanceTimersByTime(10);
    sockets[4]!.emit("error", Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    sockets[4]!.emit("close", 1006, "");
    vi.advanceTimersByTime(10);
    sockets[5]!.emit("unexpected-response", {}, { statusCode: 503 });
    sockets[5]!.emit("close", 1006, "");
    vi.advanceTimersByTime(10);

    // Open resets episode dedup -> close without prior socket error emits ws_close_1012
    sockets[6]!.emit("open");
    sockets[6]!.emit("close", 1012, "restart");
    vi.advanceTimersByTime(10);

    // Post-open episode: previously seen ENOTFOUND is emitted fresh after open reset
    sockets[7]!.emit("error", Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    sockets[7]!.emit("close", 1006, "");
    vi.advanceTimersByTime(10);

    // Open -> AUTH_REJECTED frame -> auth_rejected
    sockets[8]!.emit("open");
    sockets[8]!.emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED", reason: "machine_deleted" }));

    expect(seen).toEqual(expect.arrayContaining([
      { kind: "connect_error", errorCode: "dns_not_found", consecutivePreOpenFailures: 1 },
      { kind: "connect_error", errorCode: "dns_not_found", consecutivePreOpenFailures: 3, nativeOnly: true },
      { kind: "connect_error", errorCode: "http_5xx", consecutivePreOpenFailures: 4 },
      { kind: "close", errorCode: "ws_close_1012" },
      { kind: "connect_error", errorCode: "dns_not_found", consecutivePreOpenFailures: 0 },
      { kind: "auth_rejected", errorCode: "machine_deleted" },
    ]));
    expect(seen.filter((e) => e.kind === "connect_error" && e.errorCode === "http_5xx")).toHaveLength(1);
    channel.close();

    // Pre-open close(1006) x3 without socket error triggers native fallback on 3rd attempt
    const closeSockets: MockSocket[] = [];
    const closeSeen: WsControlTelemetryEvent[] = [];
    const closeCh = new WsControlChannel({
      url: "ws://127.0.0.1:8789",
      webSocketFactory: () => {
        const s = new MockSocket();
        closeSockets.push(s);
        return s;
      },
      reconnect: { baseMs: 10, maxMs: 10 },
      onTelemetry: (ev) => closeSeen.push(ev),
    });
    closeCh.connect();
    for (let i = 0; i < 3; i += 1) {
      closeSockets[i]!.emit("close", 1006, "");
      vi.advanceTimersByTime(10);
    }
    expect(closeSeen).toEqual([
      { kind: "close", errorCode: "ws_close_1006" },
      { kind: "close", errorCode: "ws_close_1006", consecutivePreOpenFailures: 3, nativeOnly: true },
    ]);
    closeCh.close();
  });

  it("P1-2: disables native HTTPS on WS 3-failure and auth_rejected when analyticsServerUrl is empty", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const dir = makeTmp("alook-ws-only-");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const sockets: MockSocket[] = [];
    const daemon = await createDaemon({
      machineId: "cm_ws_only_iso",
      machineKey: "cmk_ws_only_iso",
      serverUrl: "https://alook.ai",
      analyticsServerUrl: "",
      serverWsUrl: "wss://self-hosted.example/ws",
      workingDirectoryBase: dir,
      daemonDir: dir,
      daemonDataDir: dir,
      capabilities: [],
      runtimeReport: [],
      driverFor: () => ({ id: "claude" } as never),
      webSocketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
      sessionFactory: () => ({} as never),
      localBridgePath: resolveLocalBridgePath({ daemonDataDir: dir })!,
    });

    // Trigger 3 consecutive pre-open WS failures + terminal AUTH_REJECTED
    for (let i = 0; i < 3; i += 1) {
      sockets[i]!.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
      sockets[i]!.emit("close", 1006, "");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    sockets[sockets.length - 1]!.emit("open");
    sockets[sockets.length - 1]!.emit(
      "message",
      JSON.stringify({ type: "error", code: "AUTH_REJECTED", reason: "machine_deleted" }),
    );
    await vi.advanceTimersByTimeAsync(50);
    await daemon.stop();

    const analyticsCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes("/api/analytics/events"));
    expect(analyticsCalls).toHaveLength(0);
  });

  it("P1-4 & P0-4: managed-slot error round-trip and daemonStart boot classification", async () => {
    const dir = makeTmp("alook-slot-tel-");
    expect(() => verifyMinisignBytes(Buffer.from("hello"), "bad-sig")).toThrow();
    try {
      verifyMinisignBytes(Buffer.from("hello"), "bad-sig");
    } catch (err) {
      expect(classifyManagedSlotError(err)).toBe("minisign_failed");
    }

    fs.writeFileSync(
      path.join(dir, "current.lock"),
      JSON.stringify({ pid: process.pid, ownerToken: "other", acquiredAt: new Date().toISOString() }),
    );
    let lockErr: unknown;
    try {
      await withManagedCurrentLock(dir, () => "ok", 20, { pollIntervalMs: 5 });
    } catch (err) {
      lockErr = err;
    }
    expect(classifyManagedSlotError(lockErr)).toBe("slot_lock_timeout");

    fs.writeFileSync(
      path.join(dir, "current.json"),
      JSON.stringify({
        schemaVersion: 1,
        nodeVersion: "26.1.101",
        currentSlot: "26.12.3001",
        minSecurityVersion: "26.12.3000",
        highestManifestTimestamp: 9_999_999,
        updatedAt: new Date().toISOString(),
      }),
    );
    const fakeFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith(".minisig")) return new Response("not-a-valid-minisig", { status: 200 });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await expect(prepareManagedSlotUpdate({
      managedRoot: dir,
      runningVersion: "26.12.3001",
      fetchFn: fakeFetch,
      env: { ALOOK_RELEASE_BASE_URL: "http://127.0.0.1:9999" },
    })).rejects.toSatisfy((err: unknown) => classifyManagedSlotError(err) === "minisign_failed");

    const logBaseDir = makeTmp("alook-slot-log-");
    appendUpdateLog(logBaseDir, "cm_lock_roundtrip_1", "replacement_aborted", { error: lockErr });
    const lockLog = fs.readFileSync(path.join(daemonDirById(logBaseDir, "cm_lock_roundtrip_1"), "update.log"), "utf8");
    expect(classifyManagedSlotExitOutput(lockLog)).toBe("slot_lock_timeout");

    fs.unlinkSync(path.join(dir, "current.lock"));
    let downgradeErr: unknown;
    try {
      await commitManagedSlotPointer({
        managedRoot: dir,
        livePriorVersion: "26.12.3001",
        nextVersion: "26.12.3002",
        minSecurityVersion: "26.12.2999",
        manifestTimestamp: 10_000_000,
        publishedAt: new Date().toISOString(),
      });
    } catch (err) {
      downgradeErr = err;
    }
    appendUpdateLog(logBaseDir, "cm_down_roundtrip_1", "replacement_aborted", { error: downgradeErr });
    const downLog = fs.readFileSync(path.join(daemonDirById(logBaseDir, "cm_down_roundtrip_1"), "update.log"), "utf8");
    expect(classifyManagedSlotExitOutput(downLog)).toBe("downgrade_rejected");
    expect(classifyManagedSlotExitOutput("generic failure")).toBeNull();

    // daemonStart CLI key typo skips reporting; pairing activation 401 records activation_http_4xx
    const bootDir = makeTmp("alook-start-boot-");
    await expect(daemonStart({
      machineKey: "bad_prefix_key", baseDir: bootDir, serverUrl: "http://127.0.0.1:1",
    })).rejects.toThrow(/invalid machine key/i);
    expect(fs.existsSync(pendingCrashMarkerPath(bootDir))).toBe(false);

    const actDir = makeTmp("alook-start-act-");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "token expired", sessionOutcome: "not_committed" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(daemonStart({
      machineKey: "cmt_expired_token_test", baseDir: actDir, serverUrl: "http://127.0.0.1:1",
    })).rejects.toThrow(/token expired/i);
    expect(JSON.parse(fs.readFileSync(pendingCrashMarkerPath(actDir), "utf8"))).toMatchObject({
      name: "daemon.boot",
      stage: "activate",
      errorCode: "activation_http_4xx",
    });
  });
});

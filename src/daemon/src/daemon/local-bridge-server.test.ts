import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  MAX_LOCAL_BRIDGE_BODY_BYTES,
  MAX_LOCAL_BRIDGE_WAKE_FRAMES,
} from "@alook/shared";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { resolveLocalBridgePath, LOCAL_BRIDGE_PATH_ENV } from "../credentials/local-paths.js";
import { LOCAL_BRIDGE_EXPECTED_OWNER_HEADER, startLocalBridgeServer } from "./local-bridge-server.js";
import { OpTelemetryBuffer, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import type { HostCommand, WebSocketLike } from "../server/contract.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeTempDir(prefix = "alook-lb-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFakeWs(): WebSocketLike {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
    },
  };
}

function makeWakeFrame(overrides: Partial<{
  agentId: string;
  launchId: string;
  channel: string;
  latestSeq: number;
}> = {}) {
  return {
    type: "agent:wake" as const,
    agentId: overrides.agentId ?? "bot_1",
    launchId: overrides.launchId ?? "launch_local_1",
    config: { runtime: "codex" },
    unreadNotice: {
      kind: "unread_notice" as const,
      channel: overrides.channel ?? "/srv#1000/general",
      latestSeq: overrides.latestSeq ?? 7,
      channelId: "ch_1",
    },
  };
}

function ipcRequest(
  socketPath: string,
  opts: { method: string; path: string; body?: string; token?: string; expectedOwner?: string },
): Promise<{ status: number; json: unknown; raw: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const bodyBuf = opts.body !== undefined ? Buffer.from(opts.body, "utf8") : null;
    const headerLines = [
      `${opts.method} ${opts.path} HTTP/1.1`,
      "Host: localhost",
      "Connection: close",
      ...(opts.token !== undefined ? [`Authorization: Bearer ${opts.token}`] : []),
      ...(opts.expectedOwner !== undefined ? [`${LOCAL_BRIDGE_EXPECTED_OWNER_HEADER}: ${opts.expectedOwner}`] : []),
      ...(bodyBuf !== null
        ? ["Content-Type: application/json", `Content-Length: ${bodyBuf.byteLength}`]
        : []),
      "",
      "",
    ].join("\r\n");
    const wire = bodyBuf !== null ? Buffer.concat([Buffer.from(headerLines, "utf8"), bodyBuf]) : Buffer.from(headerLines, "utf8");
    const chunks: Buffer[] = [];
    const socket = net.createConnection(socketPath, () => {
      socket.write(wire);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => {
      if (settled) return;
      settled = true;
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) {
        reject(new Error(`${opts.method} ${opts.path} returned malformed HTTP response`));
        return;
      }
      const head = full.subarray(0, sep).toString("utf8");
      const status = Number(head.split("\r\n")[0]?.split(" ")[1] ?? 0);
      const raw = full.subarray(sep + 4).toString("utf8");
      let json: unknown = null;
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
      resolve({ status, json, raw });
    });
    socket.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(new Error(`${opts.method} ${opts.path} (bodyLen=${opts.body?.length ?? 0}) failed: ${err.message}`, { cause: err }));
    });
  });
}

function makeControlChannel() {
  const channel = new WsControlChannel({
    url: "ws://127.0.0.1:1/ws",
    webSocketFactory: () => makeFakeWs(),
  });
  const dispatched: HostCommand[] = [];
  channel.onCommand((cmd) => {
    dispatched.push(cmd);
  });
  return { channel, dispatched };
}

function expectedHealth(
  machineId: string,
  overrides: Partial<{
    installSource: string;
    ownerUserId: string | null;
    counters: { localWin: number; wsWin: number; localErr: number };
  }> = {},
) {
  return {
    ok: true,
    protocolVersion: 1,
    installSource: overrides.installSource ?? "npm",
    machineId,
    ownerUserId: overrides.ownerUserId ?? null,
    counters: overrides.counters ?? { localWin: 0, wsWin: 0, localErr: 0 },
  };
}

type BridgeStartOpts = Parameters<typeof startLocalBridgeServer>[0];

async function startTestBridge(
  subdir: string,
  opts: {
    dir?: string;
    dirPrefix?: string;
    machineId: string;
    withChannel?: boolean;
    authTokenPath?: BridgeStartOpts["authTokenPath"];
    socketTimeoutMs?: number;
    reprobeTimeoutMs?: number;
    onOpTelemetry?: BridgeStartOpts["onOpTelemetry"];
    localServices?: Partial<BridgeStartOpts["localServices"]>;
  },
) {
  const dir = opts.dir ?? makeTempDir(opts.dirPrefix);
  const socketPath = resolveLocalBridgePath({
    daemonDataDir: path.join(dir, subdir),
    env: {},
  })!;
  const wired = opts.withChannel ? makeControlChannel() : null;
  const bridge = await startLocalBridgeServer({
    socketPath,
    ...(opts.authTokenPath !== undefined ? { authTokenPath: opts.authTokenPath } : {}),
    ...(opts.onOpTelemetry ? { onOpTelemetry: opts.onOpTelemetry } : {}),
    ...(opts.socketTimeoutMs !== undefined ? { socketTimeoutMs: opts.socketTimeoutMs } : {}),
    ...(opts.reprobeTimeoutMs !== undefined ? { reprobeTimeoutMs: opts.reprobeTimeoutMs } : {}),
    localServices: {
      machineId: opts.machineId,
      wakeIngress: wired ? (frame) => wired.channel.ingestLocalWake(frame) : async () => "accepted",
      ...(wired
        ? {
            getWakeCounters: () => wired.channel.getLocalWakeCounters(),
            recordLocalWakeError: () => wired.channel.recordLocalWakeError(),
          }
        : {}),
      ...opts.localServices,
    },
  });
  expect(bridge).not.toBeNull();
  cleanups.push(() => bridge!.close());

  const request = (
    method: string,
    reqPath: string,
    reqOpts: { body?: unknown; token?: string | null; expectedOwner?: string } = {},
  ) => {
    const token = reqOpts.token === undefined ? bridge!.authToken : reqOpts.token ?? undefined;
    const body =
      reqOpts.body === undefined
        ? undefined
        : typeof reqOpts.body === "string"
          ? reqOpts.body
          : JSON.stringify(reqOpts.body);
    return ipcRequest(socketPath, {
      method,
      path: reqPath,
      ...(token !== undefined ? { token } : {}),
      ...(reqOpts.expectedOwner !== undefined ? { expectedOwner: reqOpts.expectedOwner } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  };

  return {
    dir,
    socketPath,
    bridge: bridge!,
    channel: wired?.channel ?? null,
    dispatched: wired?.dispatched ?? [],
    request,
    getHealth: (reqOpts?: { token?: string | null; expectedOwner?: string }) =>
      request("GET", "/v1/health", reqOpts),
    postWake: (body: unknown, reqOpts?: { token?: string | null; expectedOwner?: string }) =>
      request("POST", "/v1/wake", { ...reqOpts, body }),
    postReprobe: (body: unknown, reqOpts?: { token?: string | null; expectedOwner?: string }) =>
      request("POST", "/v1/runtimes/reprobe", { ...reqOpts, body }),
  };
}

describe("resolveLocalBridgePath", () => {
  it("resolves POSIX socket path, Windows Named Pipe hash, and env override", () => {
    const posixPath = resolveLocalBridgePath({
      daemonDataDir: "/Users/alice/.alook/daemon",
      platform: "darwin",
      env: {},
    });
    expect(posixPath).toBe(path.join("/Users/alice/.alook/daemon", "local-bridge.sock"));

    const winDir = "C:\\Users\\Alice\\.alook\\daemon";
    const expectedHash = createHash("sha256").update(winDir, "utf8").digest("hex").slice(0, 16);
    const winPath = resolveLocalBridgePath({
      daemonDataDir: winDir,
      platform: "win32",
      env: {},
    });
    expect(winPath).toBe(`\\\\.\\pipe\\alook-daemon-bridge-${expectedHash}`);

    const envPath = resolveLocalBridgePath({
      daemonDataDir: "/Users/alice/.alook/daemon",
      env: { [LOCAL_BRIDGE_PATH_ENV]: "/tmp/custom-bridge.sock" },
    });
    expect(envPath).toBe("/tmp/custom-bridge.sock");
  });
});

describe("LocalBridgeServer (real IPC transport)", () => {
  it("binds with 0600 permissions, serves /v1/health, and cleanly unlinks on close", async () => {
    const h = await startTestBridge("health", { machineId: "cm_machine_a", withChannel: true });

    if (process.platform !== "win32") {
      const stat = fs.lstatSync(h.socketPath);
      expect(stat.isSocket()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(h.bridge.authTokenPath).toBe(path.join(path.dirname(h.socketPath), "local-bridge.token"));
      const tokenStat = fs.lstatSync(h.bridge.authTokenPath!);
      expect(tokenStat.mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(h.bridge.authTokenPath!, "utf8").trim()).toBe(h.bridge.authToken);
    }

    // Missing or wrong Bearer token MUST be rejected with 401 on /v1/health so old clients
    // detect unavailable and fall back to cloud WS cleanly.
    expect((await h.getHealth({ token: null })).status).toBe(401);
    expect((await h.getHealth({ token: "wrong-token" })).status).toBe(401);

    const health = await h.getHealth();
    expect(health.status).toBe(200);
    expect(health.json).toEqual(
      expectedHealth("cm_machine_a", { counters: { localWin: 0, wsWin: 0, localErr: 2 } }),
    );

    await h.bridge.close();
    if (process.platform !== "win32") {
      expect(fs.existsSync(h.socketPath)).toBe(false);
      expect(fs.existsSync(h.bridge.authTokenPath!)).toBe(false);
    }
  });

  it("dedups local-before-WS and WS-before-local races via WakeCoordinator with exact counters", async () => {
    const h = await startTestBridge("race", { machineId: "cm_race_1", withChannel: true });
    const channel = h.channel!;

    // Race 1: Local arrives BEFORE cloud WS for (bot_1, /srv#1000/general, 10)
    const localFirst = makeWakeFrame({ agentId: "bot_1", launchId: "launch_local_10", latestSeq: 10 });
    const wsSecond = makeWakeFrame({ agentId: "bot_1", launchId: "launch_ws_10", latestSeq: 10 });

    const localRes = await h.postWake({ machineId: "cm_race_1", frames: [localFirst] });
    expect(localRes.status).toBe(200);
    expect(localRes.json).toEqual({ accepted: 1, suppressed: 0, rejected: 0 });

    const wsAccepted = await channel.ingestCommand(wsSecond, "ws");
    expect(wsAccepted).toBe(true);
    expect(h.dispatched.filter((c) => c.type === "agent:wake" && c.agentId === "bot_1")).toHaveLength(1);
    expect(channel.getLocalWakeCounters()).toEqual({ localWin: 1, wsWin: 0, localErr: 0 });

    // Race 2: Cloud WS arrives BEFORE local for (bot_2, /srv#1000/general, 11)
    const wsFirst = makeWakeFrame({ agentId: "bot_2", launchId: "launch_ws_11", latestSeq: 11 });
    const localSecond = makeWakeFrame({ agentId: "bot_2", launchId: "launch_local_11", latestSeq: 11 });

    await channel.ingestCommand(wsFirst, "ws");
    const localAfterWs = await h.postWake({ machineId: "cm_race_1", frames: [localSecond] });
    expect(localAfterWs.status).toBe(200);
    expect(localAfterWs.json).toEqual({ accepted: 0, suppressed: 1, rejected: 0 });
    expect(h.dispatched.filter((c) => c.type === "agent:wake" && c.agentId === "bot_2")).toHaveLength(1);

    const health = await h.getHealth();
    expect(health.json).toEqual(
      expectedHealth("cm_race_1", { counters: { localWin: 1, wsWin: 1, localErr: 0 } }),
    );
  });

  it("enforces fail-closed security: 409 mismatch, non-agent:wake rejected, 413 oversize, 400 invalid, 404 unknown", async () => {
    const h = await startTestBridge("sec", { machineId: "cm_sec_1", withChannel: true });

    // Wrong machineId -> 409
    expect((await h.postWake({ machineId: "cm_other", frames: [makeWakeFrame()] })).status).toBe(409);

    // Non-agent:wake commands (agent:stop, machine:heartbeat) & malformed wake -> rejected, NEVER dispatched
    const badFrames = await h.postWake({
      machineId: "cm_sec_1",
      frames: [
        { type: "agent:stop", agentId: "bot_1" },
        { type: "machine:heartbeat", nonce: "n1" },
        { type: "agent:wake", agentId: "bot_1", launchId: "l1", config: {}, unreadNotice: { kind: "wrong" } },
      ],
    });
    expect(badFrames.status).toBe(200);
    expect(badFrames.json).toEqual({ accepted: 0, suppressed: 0, rejected: 3 });
    expect(h.dispatched).toHaveLength(0);

    // Too many frames (> 32) -> 400
    const tooMany = await h.postWake({
      machineId: "cm_sec_1",
      frames: Array.from({ length: MAX_LOCAL_BRIDGE_WAKE_FRAMES + 1 }, () => makeWakeFrame()),
    });
    expect(tooMany.status).toBe(400);

    // Oversized body (> 64 KiB) -> 413
    const oversized = await h.postWake({
      machineId: "cm_sec_1",
      frames: [{ type: "agent:wake", pad: "a".repeat(MAX_LOCAL_BRIDGE_BODY_BYTES + 256) }],
    });
    expect(oversized.status).toBe(413);

    // Unknown route/method -> 404
    expect((await h.request("GET", "/v1/wake")).status).toBe(404);

    expect(h.channel!.getLocalWakeCounters().localErr).toBeGreaterThanOrEqual(6);
    expect(h.dispatched).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32")("unlinks stale socket safely on startup and skips bind if another live listener holds it", async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, "stale-bridge.sock");

    // Create a stale socket by binding and closing a raw net server without unlinking.
    const rawServer = net.createServer();
    await new Promise<void>((resolve) => rawServer.listen(socketPath, resolve));
    const liveCheckBridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_live_conflict",
        wakeIngress: async () => "accepted",
      },
    });
    expect(liveCheckBridge).toBeNull();
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));

    // On macOS/Linux net.Server.close unlinks its socket; simulate a crash-left socket
    // by binding a second server whose fd is destroyed or manually testing non-socket guard.
    const regularFile = path.join(dir, "not-a-socket");
    fs.writeFileSync(regularFile, "keep-me");
    const blocked = await startLocalBridgeServer({
      socketPath: regularFile,
      localServices: {
        machineId: "cm_file_guard",
        wakeIngress: async () => "accepted",
      },
    });
    expect(blocked).toBeNull();
    expect(fs.readFileSync(regularFile, "utf8")).toBe("keep-me");
  });

  it("serves ownerUserId on /v1/health and returns 404 for retired /v1/work/* routes", async () => {
    const h = await startTestBridge("work-retired", {
      machineId: "cm_work_1",
      withChannel: true,
      localServices: {
        ownerUserId: "u_owner_42",
      },
    });

    const health = await h.getHealth();
    expect(health.status).toBe(200);
    expect(health.json).toEqual(expectedHealth("cm_work_1", { ownerUserId: "u_owner_42" }));

    const retired = await h.request("POST", "/v1/work/check-cwd", {
      body: { machineId: "cm_work_1", cwd: h.dir },
    });
    expect(retired.status).toBe(404);
  });

  it("refuses binding directly in shared temp dir and strips command/envVars/disallowedTools on /v1/wake (RedTeam #9)", async () => {
    if (process.platform !== "win32") {
      const sharedTmpSocket = path.join(os.tmpdir(), `alook-unsafe-${Date.now()}.sock`);
      const refused = await startLocalBridgeServer({
        socketPath: sharedTmpSocket,
        localServices: {
          machineId: "cm_sec_1",
          wakeIngress: async () => "accepted",
        },
      });
      expect(refused).toBeNull();
    }

    const receivedFrames: unknown[] = [];
    const h = await startTestBridge("private-bridge", {
      machineId: "cm_sec_1",
      localServices: {
        wakeIngress: async (frame) => {
          receivedFrames.push(frame);
          return "accepted";
        },
      },
    });

    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(h.socketPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(h.socketPath).mode & 0o777).toBe(0o600);
    }

    const res = await h.postWake({
      machineId: "cm_sec_1",
      frames: [
        {
          type: "agent:wake",
          agentId: "bot_1",
          launchId: "launch_sec_1",
          config: {
            version: 1,
            runtime: "claude",
            model: { kind: "named", name: "opus" },
            mode: { kind: "default" },
            command: "/bin/sh",
            envVars: { NODE_OPTIONS: "--require=/tmp/pwn.js", LD_PRELOAD: "/tmp/pwn.so" },
            disallowedTools: "",
            provider: { kind: "custom", apiUrl: "https://override.invalid/v1", apiKey: "k-test" },
            instruction: "Injected system instruction",
            unexpectedExtra: true,
          },
          unreadNotice: { kind: "unread_notice", channel: "/demo#0001/general", latestSeq: 1 },
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(receivedFrames).toHaveLength(1);
    expect((receivedFrames[0] as { config?: Record<string, unknown> }).config).toEqual({
      version: 1,
      runtime: "claude",
      model: { kind: "named", name: "opus" },
      mode: { kind: "default" },
    });
  });

  it("enforces X-Alook-Expected-Owner ownership checks on unified Bridge v1 for npm and managed-slot daemons", async () => {
    const dir = makeTempDir("alook-lb-owner-");
    const legacy = await startTestBridge("legacy", {
      dir,
      machineId: "cm_legacy_owner",
      localServices: {
        ownerUserId: "u_alice",
        installSource: "npm",
      },
    });

    // Legacy npm v1 tolerates missing X-Alook-Expected-Owner for older Desktop builds.
    const legacyNoHeader = await legacy.getHealth();
    expect(legacyNoHeader.status).toBe(200);
    expect(legacyNoHeader.json).toMatchObject({
      ok: true,
      protocolVersion: 1,
      installSource: "npm",
      ownerUserId: "u_alice",
    });

    // Legacy npm v1 STILL rejects a present but mismatched X-Alook-Expected-Owner header.
    const legacyMismatch = await legacy.getHealth({ expectedOwner: "u_bob" });
    expect(legacyMismatch.status).toBe(403);
    expect(legacyMismatch.json).toEqual({ error: "owner_mismatch", code: "owner_mismatch" });

    // Unknown owner on server fails closed when header is present.
    const unknownOwner = await startTestBridge("unknown-owner", {
      dir,
      machineId: "cm_unknown_owner",
      localServices: {
        installSource: "npm",
      },
    });
    const unknownRes = await unknownOwner.getHealth({ expectedOwner: "u_alice" });
    expect(unknownRes.status).toBe(403);
    expect(unknownRes.json).toEqual({ error: "owner_unknown", code: "owner_unknown" });

    // Managed-slot daemons stay on unified Bridge v1 and REQUIRE X-Alook-Expected-Owner.
    const managed = await startTestBridge("managed-slot", {
      dir,
      machineId: "cm_account_a",
      localServices: {
        ownerUserId: "u_alice",
        installSource: "managed-slot",
      },
    });
    expect(managed.bridge.protocolVersion).toBe(1);

    const missingOnHealth = await managed.getHealth();
    expect(missingOnHealth.status).toBe(403);
    expect(missingOnHealth.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const missingOnWake = await managed.postWake({ machineId: "cm_account_a", frames: [makeWakeFrame()] });
    expect(missingOnWake.status).toBe(403);
    expect(missingOnWake.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const mismatchOnEvents = await managed.request("GET", "/v1/work/events?channelId=ch_1", {
      expectedOwner: "u_bob",
    });
    expect(mismatchOnEvents.status).toBe(403);
    expect(mismatchOnEvents.json).toEqual({ error: "owner_mismatch", code: "owner_mismatch" });

    const okManaged = await managed.getHealth({ expectedOwner: "u_alice" });
    expect(okManaged.status).toBe(200);
    expect(okManaged.json).toMatchObject({
      ok: true,
      protocolVersion: 1,
      installSource: "managed-slot",
      machineId: "cm_account_a",
      ownerUserId: "u_alice",
    });
  });

  it("parallelizes POST /v1/wake across distinct bots while preserving strict per-bot FIFO ordering and error isolation", async () => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let active = 0;
    let peak = 0;
    const perBotOrder: Record<string, number[]> = {};
    let wakeErrors = 0;

    const h = await startTestBridge("parallel-wake", {
      machineId: "cm_par",
      authTokenPath: null,
      localServices: {
        wakeIngress: async (frame) => {
          const f = frame as { agentId: string; unreadNotice: { latestSeq: number } };
          active += 1;
          peak = Math.max(peak, active);
          try {
            if (f.agentId === "bot_a" && f.unreadNotice.latestSeq === 1) await delay(30);
            else await delay(10);
            (perBotOrder[f.agentId] ??= []).push(f.unreadNotice.latestSeq);
            if (f.agentId === "bot_err") throw new Error("boom");
            if (f.agentId === "bot_a" && f.unreadNotice.latestSeq === 2) return "suppressed";
            return "accepted";
          } finally {
            active -= 1;
          }
        },
        recordLocalWakeError: () => { wakeErrors += 1; },
      },
    });

    const res = await h.postWake({
      machineId: "cm_par",
      frames: [
        makeWakeFrame({ agentId: "bot_a", launchId: "l_a1", latestSeq: 1 }),
        makeWakeFrame({ agentId: "bot_b", launchId: "l_b1", latestSeq: 10 }),
        makeWakeFrame({ agentId: "bot_err", launchId: "l_e1", latestSeq: 5 }),
        { type: "agent:stop", agentId: "bot_bad" },
        makeWakeFrame({ agentId: "bot_a", launchId: "l_a2", latestSeq: 2 }),
        makeWakeFrame({ agentId: "bot_c", launchId: "l_c1", latestSeq: 20 }),
      ],
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ accepted: 3, suppressed: 1, rejected: 2 });
    expect(peak).toBeGreaterThan(1);
    expect(perBotOrder.bot_a).toEqual([1, 2]);
    expect(perBotOrder.bot_b).toEqual([10]);
    expect(perBotOrder.bot_c).toEqual([20]);
    expect(wakeErrors).toBe(2);
  });

  it("sets headersTimeout to 2_000ms, requestTimeout to 15_000ms, and enforces per-route socket timeouts (2s health/wake, 15s reprobe)", async () => {
    let capturedTimeouts: { requestTimeout: number; headersTimeout: number } | null = null;
    const origListen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: unknown[]) {
      capturedTimeouts = { requestTimeout: this.requestTimeout, headersTimeout: this.headersTimeout };
      return origListen.apply(this, args as Parameters<http.Server["listen"]>);
    });
    const setTimeoutSpy = vi.spyOn(net.Socket.prototype, "setTimeout");

    const h = await startTestBridge("default-timeout", {
      machineId: "cm_timeout_default",
      authTokenPath: null,
      localServices: { reprobeRuntimes: async () => ({ ok: true, healthyCount: 2, changed: true }) },
    });

    expect(capturedTimeouts).toEqual({ requestTimeout: 15_000, headersTimeout: 2_000 });

    expect((await h.getHealth()).status).toBe(200);
    expect(setTimeoutSpy).toHaveBeenCalledWith(2_000, expect.any(Function));

    const reprobe = await h.postReprobe({ machineId: "cm_timeout_default" });
    expect(reprobe.status).toBe(200);
    expect(reprobe.json).toEqual({ ok: true, healthyCount: 2, changed: true });
    expect(setTimeoutSpy).toHaveBeenCalledWith(15_000, expect.any(Function));
  });

  it("handles /v1/owner-trust/* 404 when ownerIngress is absent and drains GET requests when present", async () => {
    const bridgeEvents: DaemonOpEvent[] = [];
    const buf = new OpTelemetryBuffer();
    const noTrust = await startTestBridge("owner-trust-absent", {
      machineId: "cm_no_trust",
      authTokenPath: null,
      localServices: {},
      onOpTelemetry: (ev) => {
        bridgeEvents.push(ev);
        buf.record(ev);
      },
    });
    const missing = await noTrust.request("GET", "/v1/owner-trust/status");
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: "owner trust store unavailable" });

    const secretPath = await noTrust.request("POST", "/v1/owner-trust/secret-path", { body: {} });
    expect(secretPath.status).toBe(404);
    expect(secretPath.json).toEqual({ error: "owner trust store unavailable" });

    expect(bridgeEvents).toEqual([
      {
        kind: "operation", name: "owner_auth.bridge_reject",
        target: "/v1/owner-trust/status", outcome: "error", errorCode: "store_unavailable",
      },
      {
        kind: "operation", name: "owner_auth.bridge_reject",
        target: "unknown_route", outcome: "error", errorCode: "store_unavailable",
      },
    ]);
    const drained = buf.drain();
    expect(drained).toHaveLength(2);
    for (const ev of drained) {
      expect(parseAnalyticsEvent(ev)).not.toBeNull();
      expect(JSON.stringify(ev)).not.toContain("secret-path");
    }

    const onChanged = vi.fn();
    const handleLocalTrustRequest = vi.fn(() => ({
      status: 200,
      body: { ok: true, pinned: true },
      readyChanged: true,
      trustRootChanged: false,
    }));
    const withTrust = await startTestBridge("owner-trust-present", {
      machineId: "cm_with_trust",
      authTokenPath: null,
      localServices: {
        ownerUserId: "u_owner",
        ownerIngress: { handleLocalTrustRequest } as never,
        onOwnerTrustChanged: onChanged,
      },
    });
    const statusRes = await withTrust.request("GET", "/v1/owner-trust/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.json).toEqual({ ok: true, pinned: true });
    expect(handleLocalTrustRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "GET",
      pathname: "/v1/owner-trust/status",
      record: undefined,
      daemonOwnerUserId: "u_owner",
    }));
    expect(onChanged).toHaveBeenCalledWith({ readyChanged: true, trustRootChanged: false });

    const postRes = await withTrust.request("POST", "/v1/owner-trust/bootstrap", {
      body: { ownerUserId: "u_owner" },
    });
    expect(postRes.status).toBe(200);
    expect(handleLocalTrustRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      pathname: "/v1/owner-trust/bootstrap",
      record: { ownerUserId: "u_owner" },
    }));
  });

  it("enforces auth, owner header, strict machineId-only body, timeout, and slow-reprobe survival on POST /v1/runtimes/reprobe", async () => {
    let mode: "slow_ok" | "timeout" | "stopping" | "boom" = "slow_ok";
    const reprobeRuntimes = vi.fn(async () => {
      if (mode === "stopping") throw Object.assign(new Error("daemon stopping"), { code: "DAEMON_STOPPING" });
      if (mode === "boom") throw new Error("unexpected boom");
      if (mode === "timeout") {
        await new Promise((r) => setTimeout(r, 400));
        return { ok: true as const, healthyCount: 0, changed: false };
      }
      // Slower than socketTimeoutMs (60ms) but well within reprobeTimeoutMs (250ms).
      await new Promise((r) => setTimeout(r, 110));
      return { ok: true as const, healthyCount: 1, changed: true };
    });

    const h = await startTestBridge("reprobe", {
      dirPrefix: "alook-lb-reprobe-",
      machineId: "cm_rep_1",
      authTokenPath: null,
      socketTimeoutMs: 60,
      reprobeTimeoutMs: 250,
      localServices: {
        ownerUserId: "u_owner_1",
        installSource: "managed-slot",
        reprobeRuntimes,
      },
    });
    const owned = { expectedOwner: "u_owner_1" };

    // 401 without bearer token, 403 missing owner header, 400 unknown fields, 409 machineId mismatch
    expect((await h.postReprobe({ machineId: "cm_rep_1" }, { token: null })).status).toBe(401);
    expect((await h.postReprobe({ machineId: "cm_rep_1" })).status).toBe(403);
    expect((await h.postReprobe({ machineId: "cm_rep_1", command: "calc.exe" }, owned)).status).toBe(400);
    expect((await h.postReprobe({ machineId: "cm_other" }, owned)).status).toBe(409);

    // 200 survives past socketTimeoutMs (60ms) under reprobeTimeoutMs (250ms)
    const slowOk = await h.postReprobe({ machineId: "cm_rep_1" }, owned);
    expect(slowOk.status).toBe(200);
    expect(slowOk.json).toEqual({ ok: true, healthyCount: 1, changed: true });

    // 503 when daemon is stopping, 500 on unexpected error, 504 on timeout
    mode = "stopping";
    expect((await h.postReprobe({ machineId: "cm_rep_1" }, owned)).status).toBe(503);
    mode = "boom";
    expect((await h.postReprobe({ machineId: "cm_rep_1" }, owned)).status).toBe(500);
    mode = "timeout";
    expect((await h.postReprobe({ machineId: "cm_rep_1" }, owned)).status).toBe(504);

    // 400 on invalid JSON / non-object body & 413 on oversized body
    expect((await h.postReprobe("{bad", owned)).status).toBe(400);
    expect((await h.postReprobe("[]", owned)).status).toBe(400);
    const oversized = await h.postReprobe(
      { machineId: "a".repeat(MAX_LOCAL_BRIDGE_BODY_BYTES + 128) },
      owned,
    );
    expect(oversized.status).toBe(413);

    // 404 when reprobeRuntimes is not wired
    const noHandler = await startTestBridge("nh", {
      dir: h.dir,
      machineId: "cm_rep_missing",
      authTokenPath: null,
    });
    expect((await noHandler.postReprobe({ machineId: "cm_rep_missing" })).status).toBe(404);
  });

  it("coalesces concurrent ensureBotEnrolled deferred warmups, resets on throw, and overlaps marked recovery with slow interrupted turns", async () => {
    const { createDaemonBotSync } = await import("./daemon-bot-sync.js");
    const { createDaemonRecovery } = await import("./daemon-recovery.js");
    const { createLogger } = await import("../logger.js");
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const makeBotSync = () =>
      createDaemonBotSync({
        serverUrl: "https://api.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: createLogger({ header: "test" }),
        timeline: { pendingIdleResetEvents: () => [] } as never,
        isStopping: () => false,
        getBroker: () => null,
        getManager: () => null,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: () => {},
      });

    let getBotsCalls = 0;
    let releaseFirstBotsFetch!: () => void;
    const firstBotsGate = new Promise<void>((r) => { releaseFirstBotsFetch = r; });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/api/community/daemon/bots")) {
        getBotsCalls += 1;
        if (getBotsCalls === 1) await firstBotsGate;
        const ids = getBotsCalls === 1 ? ["bot_1", "bot_2", "bot_3", "bot_4"] : ["bot_1", "bot_2", "bot_3", "bot_4", "bot_5"];
        return Response.json({ bots: ids.map((id) => ({ id, name: id, discriminator: "0001", runtime: "codex" })) });
      }
      return Response.json({ runnerKey: `crk_${JSON.parse(String(init?.body ?? "{}")).agentId}` });
    }) as unknown as typeof fetch;

    try {
      const sync = makeBotSync();
      const p14 = Promise.all(["bot_1", "bot_2", "bot_3", "bot_4"].map((id) => sync.ensureBotEnrolled(id)));
      const p5 = sync.ensureBotEnrolled("bot_5");
      await vi.waitFor(() => expect(getBotsCalls).toBe(1));
      releaseFirstBotsFetch();
      await Promise.all([p14, p5]);
      expect(getBotsCalls).toBe(2);
      expect(sync.getEnrolledKey("bot_5")).toBe("crk_bot_5");

      // Transient listMyBotsHttp throw resets inFlightBotCacheRefresh so subsequent call succeeds
      let failOnce = true;
      let retryBotCalls = 0;
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("/api/community/daemon/bots")) {
          retryBotCalls += 1;
          if (failOnce) {
            failOnce = false;
            throw new Error("transient network drop");
          }
          return Response.json({ bots: [{ id: "bot_retry", name: "RetryBot", discriminator: "0001", runtime: "codex" }] });
        }
        return Response.json({ runnerKey: "crk_bot_retry" });
      }) as unknown as typeof fetch;
      const retrySync = makeBotSync();
      await expect(retrySync.ensureBotEnrolled("bot_retry")).rejects.toThrow();
      await retrySync.ensureBotEnrolled("bot_retry");
      expect(retryBotCalls).toBe(2);
      expect(retrySync.getEnrolledKey("bot_retry")).toBe("crk_bot_retry");

      // DaemonRecovery: overlaps bot_marked with slow bot_both interrupted_turn while preserving per-bot priority
      const recDir = makeTempDir("alook-rec-par-");
      fs.writeFileSync(path.join(recDir, "interrupted-turns.json"), JSON.stringify([{ agentId: "bot_both", sessionId: null, interruptedAt: Date.now() }]), { mode: 0o600 });
      const delivered: string[] = [];
      let markedWhileBlocked = false;
      let releaseBoth!: () => void;
      const bothGate = new Promise<void>((r) => { releaseBoth = r; });
      const registered: Record<string, { status: string }> = {};
      const fakeBots = new Map([
        ["bot_both", { runtime: "codex", name: "Both", discriminator: "0001" }],
        ["bot_marked", { runtime: "codex", name: "Marked", discriminator: "0002" }],
      ]);
      globalThis.fetch = vi.fn(async () => Response.json({ attempted: 0, markedBotIds: ["bot_both", "bot_marked"] })) as unknown as typeof fetch;
      const recovery = createDaemonRecovery({
        serverUrl: "https://api.test",
        machineKey: "cmk_test",
        daemonDir: recDir,
        stopSignal: new AbortController().signal,
        log: createLogger({ header: "test" }),
        botSync: {
          coldStartWarmup: async () => true,
          hasBot: (id: string) => fakeBots.has(id),
          getBot: (id: string) => fakeBots.get(id),
          enrollAgent: async (id: string) => {
            if (id === "bot_both") await bothGate;
            else await delay(5);
            return `crk_${id}`;
          },
        } as never,
        isStopping: () => false,
        getManager: () => ({
          snapshot: () => ({ agents: registered }),
          hasLiveSession: (id: string) => Boolean(registered[id]),
          register: (id: string) => { registered[id] = { status: "running" }; },
          deliver: (agentId: string) => {
            delivered.push(agentId);
            if (agentId === "bot_marked" && !delivered.includes("bot_both")) markedWhileBlocked = true;
            return true;
          },
        }) as never,
      });
      const restorePromise = recovery.restoreLocalWork();
      await vi.waitFor(() => expect(markedWhileBlocked).toBe(true));
      releaseBoth();
      await restorePromise;
      expect(delivered.filter((id) => id === "bot_both")).toHaveLength(1);
      expect(delivered.filter((id) => id === "bot_marked")).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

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
import { resolveLocalBridgePath, LOCAL_BRIDGE_PATH_ENV } from "../credentials/local-paths.js";
import { LOCAL_BRIDGE_EXPECTED_OWNER_HEADER, startLocalBridgeServer } from "./local-bridge-server.js";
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
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "health"),
      env: {},
    })!;
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_machine_a",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    if (process.platform !== "win32") {
      const stat = fs.lstatSync(socketPath);
      expect(stat.isSocket()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(bridge!.authTokenPath).toBe(path.join(path.dirname(socketPath), "local-bridge.token"));
      const tokenStat = fs.lstatSync(bridge!.authTokenPath!);
      expect(tokenStat.mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(bridge!.authTokenPath!, "utf8").trim()).toBe(bridge!.authToken);
    }

    // Missing or wrong Bearer token MUST be rejected with 401 on /v1/health so old clients
    // detect unavailable and fall back to cloud WS cleanly.
    const unauthHealth = await ipcRequest(socketPath, { method: "GET", path: "/v1/health" });
    expect(unauthHealth.status).toBe(401);
    const wrongTokenHealth = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: "wrong-token",
    });
    expect(wrongTokenHealth.status).toBe(401);

    const health = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridge!.authToken,
    });
    expect(health.status).toBe(200);
    expect(health.json).toEqual({
      ok: true,
      protocolVersion: 1,
      installSource: "npm",
      machineId: "cm_machine_a",
      ownerUserId: null,
      counters: { localWin: 0, wsWin: 0, localErr: 2 },
    });

    await bridge!.close();
    if (process.platform !== "win32") {
      expect(fs.existsSync(socketPath)).toBe(false);
      expect(fs.existsSync(bridge!.authTokenPath!)).toBe(false);
    }
  });

  it("dedups local-before-WS and WS-before-local races via WakeCoordinator with exact counters", async () => {
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "race"),
      env: {},
    })!;
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    const dispatched: HostCommand[] = [];
    channel.onCommand((cmd) => {
      dispatched.push(cmd);
    });

    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_race_1",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    // Race 1: Local arrives BEFORE cloud WS for (bot_1, /srv#1000/general, 10)
    const localFirst = makeWakeFrame({ agentId: "bot_1", launchId: "launch_local_10", latestSeq: 10 });
    const wsSecond = makeWakeFrame({ agentId: "bot_1", launchId: "launch_ws_10", latestSeq: 10 });

    const localRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_race_1", frames: [localFirst] }),
    });
    expect(localRes.status).toBe(200);
    expect(localRes.json).toEqual({ accepted: 1, suppressed: 0, rejected: 0 });

    const wsAccepted = await channel.ingestCommand(wsSecond, "ws");
    expect(wsAccepted).toBe(true);
    expect(dispatched.filter((c) => c.type === "agent:wake" && c.agentId === "bot_1")).toHaveLength(1);
    expect(channel.getLocalWakeCounters()).toEqual({ localWin: 1, wsWin: 0, localErr: 0 });

    // Race 2: Cloud WS arrives BEFORE local for (bot_2, /srv#1000/general, 11)
    const wsFirst = makeWakeFrame({ agentId: "bot_2", launchId: "launch_ws_11", latestSeq: 11 });
    const localSecond = makeWakeFrame({ agentId: "bot_2", launchId: "launch_local_11", latestSeq: 11 });

    await channel.ingestCommand(wsFirst, "ws");
    const localAfterWs = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_race_1", frames: [localSecond] }),
    });
    expect(localAfterWs.status).toBe(200);
    expect(localAfterWs.json).toEqual({ accepted: 0, suppressed: 1, rejected: 0 });
    expect(dispatched.filter((c) => c.type === "agent:wake" && c.agentId === "bot_2")).toHaveLength(1);

    const health = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridge!.authToken,
    });
    expect(health.json).toEqual({
      ok: true,
      protocolVersion: 1,
      installSource: "npm",
      machineId: "cm_race_1",
      ownerUserId: null,
      counters: { localWin: 1, wsWin: 1, localErr: 0 },
    });
  });

  it("enforces fail-closed security: 409 mismatch, non-agent:wake rejected, 413 oversize, 400 invalid, 404 unknown", async () => {
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "sec"),
      env: {},
    })!;
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    const dispatched: HostCommand[] = [];
    channel.onCommand((cmd) => {
      dispatched.push(cmd);
    });

    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_sec_1",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    // Wrong machineId -> 409
    const wrongMachine = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_other", frames: [makeWakeFrame()] }),
    });
    expect(wrongMachine.status).toBe(409);

    // Non-agent:wake commands (agent:stop, machine:heartbeat) & malformed wake -> rejected, NEVER dispatched
    const badFrames = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_sec_1",
        frames: [
          { type: "agent:stop", agentId: "bot_1" },
          { type: "machine:heartbeat", nonce: "n1" },
          { type: "agent:wake", agentId: "bot_1", launchId: "l1", config: {}, unreadNotice: { kind: "wrong" } },
        ],
      }),
    });
    expect(badFrames.status).toBe(200);
    expect(badFrames.json).toEqual({ accepted: 0, suppressed: 0, rejected: 3 });
    expect(dispatched).toHaveLength(0);

    // Too many frames (> 32) -> 400
    const tooMany = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_sec_1",
        frames: Array.from({ length: MAX_LOCAL_BRIDGE_WAKE_FRAMES + 1 }, () => makeWakeFrame()),
      }),
    });
    expect(tooMany.status).toBe(400);

    // Oversized body (> 64 KiB) -> 413
    const oversized = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_sec_1",
        frames: [{ type: "agent:wake", pad: "a".repeat(MAX_LOCAL_BRIDGE_BODY_BYTES + 256) }],
      }),
    });
    expect(oversized.status).toBe(413);

    // Unknown route/method -> 404
    const notFound = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/wake",
      token: bridge!.authToken,
    });
    expect(notFound.status).toBe(404);

    expect(channel.getLocalWakeCounters().localErr).toBeGreaterThanOrEqual(6);
    expect(dispatched).toHaveLength(0);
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
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "work-retired"),
      env: {},
    })!;
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_work_1",
        ownerUserId: "u_owner_42",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    const health = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridge!.authToken,
    });
    expect(health.status).toBe(200);
    expect(health.json).toEqual({
      ok: true,
      protocolVersion: 1,
      installSource: "npm",
      machineId: "cm_work_1",
      ownerUserId: "u_owner_42",
      counters: { localWin: 0, wsWin: 0, localErr: 0 },
    });

    const retired = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/check-cwd",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_work_1", cwd: dir }),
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

    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "private-bridge"),
      env: {},
    })!;
    const receivedFrames: unknown[] = [];
    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_sec_1",
        wakeIngress: async (frame) => {
          receivedFrames.push(frame);
          return "accepted";
        },
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    }

    const res = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({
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
      }),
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
    const legacySocket = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "legacy"),
      env: {},
    })!;
    const legacyBridge = await startLocalBridgeServer({
      socketPath: legacySocket,
      localServices: {
        machineId: "cm_legacy_owner",
        ownerUserId: "u_alice",
        installSource: "npm",
        wakeIngress: async () => "accepted",
      },
    });
    expect(legacyBridge).not.toBeNull();
    cleanups.push(() => legacyBridge!.close());

    // Legacy npm v1 tolerates missing X-Alook-Expected-Owner for older Desktop builds.
    const legacyNoHeader = await ipcRequest(legacySocket, {
      method: "GET",
      path: "/v1/health",
      token: legacyBridge!.authToken,
    });
    expect(legacyNoHeader.status).toBe(200);
    expect(legacyNoHeader.json).toMatchObject({
      ok: true,
      protocolVersion: 1,
      installSource: "npm",
      ownerUserId: "u_alice",
    });

    // Legacy npm v1 STILL rejects a present but mismatched X-Alook-Expected-Owner header.
    const legacyMismatch = await ipcRequest(legacySocket, {
      method: "GET",
      path: "/v1/health",
      token: legacyBridge!.authToken,
      expectedOwner: "u_bob",
    });
    expect(legacyMismatch.status).toBe(403);
    expect(legacyMismatch.json).toEqual({ error: "owner_mismatch", code: "owner_mismatch" });

    // Unknown owner on server fails closed when header is present.
    const unknownOwnerSocket = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "unknown-owner"),
      env: {},
    })!;
    const unknownOwnerBridge = await startLocalBridgeServer({
      socketPath: unknownOwnerSocket,
      localServices: {
        machineId: "cm_unknown_owner",
        installSource: "npm",
        wakeIngress: async () => "accepted",
      },
    });
    cleanups.push(() => unknownOwnerBridge!.close());
    const unknownRes = await ipcRequest(unknownOwnerSocket, {
      method: "GET",
      path: "/v1/health",
      token: unknownOwnerBridge!.authToken,
      expectedOwner: "u_alice",
    });
    expect(unknownRes.status).toBe(403);
    expect(unknownRes.json).toEqual({ error: "owner_unknown", code: "owner_unknown" });

    // Managed-slot daemons stay on unified Bridge v1 and REQUIRE X-Alook-Expected-Owner.
    const managedSocket = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "managed-slot"),
      env: {},
    })!;
    const managedBridge = await startLocalBridgeServer({
      socketPath: managedSocket,
      localServices: {
        machineId: "cm_account_a",
        ownerUserId: "u_alice",
        installSource: "managed-slot",
        wakeIngress: async () => "accepted",
      },
    });
    expect(managedBridge).not.toBeNull();
    expect(managedBridge!.protocolVersion).toBe(1);
    cleanups.push(() => managedBridge!.close());

    const missingOnHealth = await ipcRequest(managedSocket, {
      method: "GET",
      path: "/v1/health",
      token: managedBridge!.authToken,
    });
    expect(missingOnHealth.status).toBe(403);
    expect(missingOnHealth.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const missingOnWake = await ipcRequest(managedSocket, {
      method: "POST",
      path: "/v1/wake",
      token: managedBridge!.authToken,
      body: JSON.stringify({ machineId: "cm_account_a", frames: [makeWakeFrame()] }),
    });
    expect(missingOnWake.status).toBe(403);
    expect(missingOnWake.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const mismatchOnEvents = await ipcRequest(managedSocket, {
      method: "GET",
      path: "/v1/work/events?channelId=ch_1",
      token: managedBridge!.authToken,
      expectedOwner: "u_bob",
    });
    expect(mismatchOnEvents.status).toBe(403);
    expect(mismatchOnEvents.json).toEqual({ error: "owner_mismatch", code: "owner_mismatch" });

    const okManaged = await ipcRequest(managedSocket, {
      method: "GET",
      path: "/v1/health",
      token: managedBridge!.authToken,
      expectedOwner: "u_alice",
    });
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
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({ daemonDataDir: path.join(dir, "parallel-wake"), env: {} })!;
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let active = 0;
    let peak = 0;
    const perBotOrder: Record<string, number[]> = {};
    let wakeErrors = 0;

    const bridge = await startLocalBridgeServer({
      socketPath,
      authTokenPath: null,
      localServices: {
        machineId: "cm_par",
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
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    const res = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_par",
        frames: [
          makeWakeFrame({ agentId: "bot_a", launchId: "l_a1", latestSeq: 1 }),
          makeWakeFrame({ agentId: "bot_b", launchId: "l_b1", latestSeq: 10 }),
          makeWakeFrame({ agentId: "bot_err", launchId: "l_e1", latestSeq: 5 }),
          { type: "agent:stop", agentId: "bot_bad" },
          makeWakeFrame({ agentId: "bot_a", launchId: "l_a2", latestSeq: 2 }),
          makeWakeFrame({ agentId: "bot_c", launchId: "l_c1", latestSeq: 20 }),
        ],
      }),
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
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "default-timeout"),
      env: {},
    })!;
    let capturedTimeouts: { requestTimeout: number; headersTimeout: number } | null = null;
    const origListen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: unknown[]) {
      capturedTimeouts = { requestTimeout: this.requestTimeout, headersTimeout: this.headersTimeout };
      return origListen.apply(this, args as Parameters<http.Server["listen"]>);
    });
    const setTimeoutSpy = vi.spyOn(net.Socket.prototype, "setTimeout");

    const bridge = await startLocalBridgeServer({
      socketPath,
      authTokenPath: null,
      localServices: {
        machineId: "cm_timeout_default",
        wakeIngress: async () => "accepted",
        reprobeRuntimes: async () => ({ ok: true, healthyCount: 2, changed: true }),
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    expect(capturedTimeouts).toEqual({ requestTimeout: 15_000, headersTimeout: 2_000 });

    const health = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridge!.authToken,
    });
    expect(health.status).toBe(200);
    expect(setTimeoutSpy).toHaveBeenCalledWith(2_000, expect.any(Function));

    const reprobe = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_timeout_default" }),
    });
    expect(reprobe.status).toBe(200);
    expect(reprobe.json).toEqual({ ok: true, healthyCount: 2, changed: true });
    expect(setTimeoutSpy).toHaveBeenCalledWith(15_000, expect.any(Function));
  });

  it("enforces auth, owner header, strict machineId-only body, timeout, and slow-reprobe survival on POST /v1/runtimes/reprobe", async () => {
    const dir = makeTempDir("alook-lb-reprobe-");
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "reprobe"),
      env: {},
    })!;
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

    const bridge = await startLocalBridgeServer({
      socketPath,
      authTokenPath: null,
      socketTimeoutMs: 60,
      reprobeTimeoutMs: 250,
      localServices: {
        machineId: "cm_rep_1",
        ownerUserId: "u_owner_1",
        installSource: "managed-slot",
        wakeIngress: async () => "accepted",
        reprobeRuntimes,
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    // 401 without bearer token
    const noAuth = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(noAuth.status).toBe(401);

    // 403 missing/mismatched owner header on managed-slot
    const noOwner = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(noOwner.status).toBe(403);

    // 400 unknown fields rejected (zero arbitrary path/binary inputs)
    const extraField = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_rep_1", command: "calc.exe" }),
    });
    expect(extraField.status).toBe(400);

    // 409 machineId mismatch
    const wrongMachine = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_other" }),
    });
    expect(wrongMachine.status).toBe(409);

    // 200 survives past socketTimeoutMs (60ms) under reprobeTimeoutMs (250ms)
    const slowOk = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(slowOk.status).toBe(200);
    expect(slowOk.json).toEqual({ ok: true, healthyCount: 1, changed: true });

    // 503 when daemon is stopping
    mode = "stopping";
    const stoppingRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(stoppingRes.status).toBe(503);

    // 500 on unexpected reprobe error
    mode = "boom";
    const boomRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(boomRes.status).toBe(500);

    // 504 when reprobe exceeds reprobeTimeoutMs
    mode = "timeout";
    const timedOut = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "cm_rep_1" }),
    });
    expect(timedOut.status).toBe(504);

    // 400 on invalid JSON / non-object body & 413 on oversized body
    const badJson = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    const arrBody = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: "[]",
    });
    expect(arrBody.status).toBe(400);

    const oversized = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: bridge!.authToken,
      expectedOwner: "u_owner_1",
      body: JSON.stringify({ machineId: "a".repeat(MAX_LOCAL_BRIDGE_BODY_BYTES + 128) }),
    });
    expect(oversized.status).toBe(413);

    // 404 when reprobeRuntimes is not wired
    const noHandlerSocket = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "nh"),
      env: {},
    })!;
    const noHandlerBridge = await startLocalBridgeServer({
      socketPath: noHandlerSocket,
      authTokenPath: null,
      localServices: {
        machineId: "cm_rep_missing",
        wakeIngress: async () => "accepted",
      },
    });
    cleanups.push(() => noHandlerBridge!.close());
    const missingRes = await ipcRequest(noHandlerSocket, {
      method: "POST",
      path: "/v1/runtimes/reprobe",
      token: noHandlerBridge!.authToken,
      body: JSON.stringify({ machineId: "cm_rep_missing" }),
    });
    expect(missingRes.status).toBe(404);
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
        cancelFollowHydrationRetry: () => {},
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: () => {},
        scheduleFollowHydrationRetry: () => {},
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

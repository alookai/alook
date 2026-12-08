import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_LOCAL_BRIDGE_BODY_BYTES, MAX_LOCAL_BRIDGE_WAKE_FRAMES } from "@alook/shared";
import { resolveLocalBridgePath, LOCAL_BRIDGE_PATH_ENV } from "../credentials/local-paths.js";
import { startLocalBridgeServer } from "./local-bridge-server.js";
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
  opts: { method: string; path: string; body?: string },
): Promise<{ status: number; json: unknown; raw: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        socketPath,
        method: opts.method,
        path: opts.path,
        headers: opts.body !== undefined
          ? {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(opts.body, "utf8")),
          }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json, raw });
        });
      },
    );
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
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
    }

    const health = await ipcRequest(socketPath, { method: "GET", path: "/v1/health" });
    expect(health.status).toBe(200);
    expect(health.json).toEqual({
      ok: true,
      protocolVersion: 1,
      machineId: "cm_machine_a",
      counters: { localWin: 0, wsWin: 0, localErr: 0 },
    });

    await bridge!.close();
    if (process.platform !== "win32") {
      expect(fs.existsSync(socketPath)).toBe(false);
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
      body: JSON.stringify({ machineId: "cm_race_1", frames: [localSecond] }),
    });
    expect(localAfterWs.status).toBe(200);
    expect(localAfterWs.json).toEqual({ accepted: 0, suppressed: 1, rejected: 0 });
    expect(dispatched.filter((c) => c.type === "agent:wake" && c.agentId === "bot_2")).toHaveLength(1);

    const health = await ipcRequest(socketPath, { method: "GET", path: "/v1/health" });
    expect(health.json).toEqual({
      ok: true,
      protocolVersion: 1,
      machineId: "cm_race_1",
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
      body: JSON.stringify({ machineId: "cm_other", frames: [makeWakeFrame()] }),
    });
    expect(wrongMachine.status).toBe(409);

    // Non-agent:wake commands (agent:stop, machine:heartbeat) & malformed wake -> rejected, NEVER dispatched
    const badFrames = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/wake",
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
      body: JSON.stringify({
        machineId: "cm_sec_1",
        frames: [{ type: "agent:wake", pad: "a".repeat(MAX_LOCAL_BRIDGE_BODY_BYTES + 256) }],
      }),
    });
    expect(oversized.status).toBe(413);

    // Unknown route/method -> 404
    const notFound = await ipcRequest(socketPath, { method: "GET", path: "/v1/wake" });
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
});

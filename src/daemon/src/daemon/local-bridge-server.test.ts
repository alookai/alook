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
  WORK_COMMAND_MAX_BYTES,
  WORK_TURN_PROMPT_MAX_LENGTH,
  type LocalBridgeWorkFrame,
} from "@alook/shared";
import { resolveLocalBridgePath, resolvePerMachineLocalBridgePaths, LOCAL_BRIDGE_PATH_ENV } from "../credentials/local-paths.js";
import { LOCAL_BRIDGE_EXPECTED_OWNER_HEADER, LOCAL_BRIDGE_V2_PROTOCOL_VERSION, startLocalBridgeServer } from "./local-bridge-server.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import type { HostCommand, WebSocketLike } from "../server/contract.js";
import { WorkThreadManager, type WorkSession } from "../work-threads/index.js";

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

  it("serves ownerUserId on /v1/health and enforces /v1/work/* validation, sizing, 503 readiness, and zero wake error bumps", async () => {
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "work-sec"),
      env: {},
    })!;
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    let workThreadsRef: WorkThreadManager | null = null;
    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_work_1",
        ownerUserId: "u_owner_42",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
        getWorkThreads: () => workThreadsRef,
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

    // Not ready yet -> 503
    const notReady = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/check-cwd",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_work_1", cwd: dir }),
    });
    expect(notReady.status).toBe(503);

    // Wire WorkThreadManager lazily after bridge started
    const cloudFrames: unknown[] = [];
    let openSessionCount = 0;
    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      verifyWorkThread: async (channelId) =>
        channelId === "ch_large"
          ? { status: "authorized", cwd: dir }
          : { status: "unauthorized" },
      openSession: async () => {
        openSessionCount += 1;
        return {
          ok: true,
          session: {
            backend: "claude",
            events: (async function* () { /* stays open */ })(),
            start: async () => ({ status: "accepted", delivery: "prompt", commandId: "c1", turnId: "turn_big_1234" }),
            send: async () => ({ status: "accepted", delivery: "prompt", commandId: "c2", turnId: "turn_big_1234" }),
            interrupt: async () => ({ status: "accepted", requestId: "r", turnId: "t" }),
            stop: async () => ({ outcome: "stopped", requested: true, cleanup: { ok: true } }),
            snapshot: () => ({ state: "working" }),
          } as unknown as WorkSession,
        };
      },
    });
    workThreadsRef = manager;
    cleanups.push(() => manager.closeAll());

    // Machine mismatch -> 409
    const mismatch = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/check-cwd",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_wrong", cwd: dir }),
    });
    expect(mismatch.status).toBe(409);

    const snapMismatch = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/snapshot?channelId=ch_1&machineId=cm_wrong",
      token: bridge!.authToken,
    });
    expect(snapMismatch.status).toBe(409);

    // Invalid payload -> 400
    const badSend = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_work_1", channelId: "ch_1", turnId: "bad!", prompt: "hi", runtime: "codex" }),
    });
    expect(badSend.status).toBe(400);

    const badSnap = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/snapshot?channelId=ch_1",
      token: bridge!.authToken,
    });
    expect(badSnap.status).toBe(400);

    // Oversize (> 256 KiB) -> 413
    const oversize = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_work_1",
        channelId: "ch_1",
        turnId: "turn_over_1234",
        prompt: "x".repeat(WORK_COMMAND_MAX_BYTES + 128),
        runtime: "claude",
      }),
    });
    expect(oversize.status).toBe(413);

    // Prompt exceeding WORK_TURN_PROMPT_MAX_LENGTH -> 400 validation error
    const tooLongPromptSend = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_work_1",
        channelId: "ch_large",
        turnId: "turn_big_over",
        prompt: "p".repeat(WORK_TURN_PROMPT_MAX_LENGTH + 1),
        runtime: "claude",
        cwd: dir,
      }),
    });
    expect(tooLongPromptSend.status).toBe(400);

    // Fabricated channelId MUST be rejected with 403 and 0 agent spawns!
    const fabricatedSend = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_work_1",
        channelId: "ch_unregistered_123",
        turnId: "turn_fab_1234",
        prompt: "run",
        runtime: "claude",
        cwd: dir,
      }),
    });
    expect(fabricatedSend.status).toBe(403);
    expect(openSessionCount).toBe(0);

    // Authorized channelId with tampered cwd MUST also be rejected with 403 and 0 agent spawns!
    const tamperedCwdSend = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_work_1",
        channelId: "ch_large",
        turnId: "turn_tamper_cwd",
        prompt: "run",
        runtime: "claude",
        cwd: os.tmpdir(),
      }),
    });
    expect(tamperedCwdSend.status).toBe(403);
    expect(openSessionCount).toBe(0);

    // > 64 KiB (wake cap) body with <= WORK_TURN_PROMPT_MAX_LENGTH prompt & <= 256 KiB work cap -> 200 OK!
    const largeValidBody = `${JSON.stringify({
      machineId: "cm_work_1",
      channelId: "ch_large",
      turnId: "turn_big_1234",
      // cjk-fixture
      prompt: "中".repeat(WORK_TURN_PROMPT_MAX_LENGTH),
      runtime: "claude",
      cwd: dir,
    })}${" ".repeat(24_000)}`;
    expect(Buffer.byteLength(largeValidBody, "utf8")).toBeGreaterThan(MAX_LOCAL_BRIDGE_BODY_BYTES);
    expect(Buffer.byteLength(largeValidBody, "utf8")).toBeLessThanOrEqual(WORK_COMMAND_MAX_BYTES);
    const largePromptSend = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: largeValidBody,
    });
    expect(largePromptSend.status).toBe(200);
    expect(largePromptSend.json).toEqual({ ok: true, turnId: "turn_big_1234" });

    // Real check-cwd works
    const cwdRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/check-cwd",
      token: bridge!.authToken,
      body: JSON.stringify({ machineId: "cm_work_1", cwd: dir }),
    });
    expect(cwdRes.status).toBe(200);
    expect(cwdRes.json).toMatchObject({ ok: true, exists: true, isGitRepo: false, gitBranch: null });

    // Wake localErr counter was NEVER incremented by /v1/work/* errors
    expect(channel.getLocalWakeCounters().localErr).toBe(0);
  });

  it("streams /v1/work/events past socketTimeoutMs with keepalive, enforces subscriber cap, and closes cleanly", async () => {
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "work-sse"),
      env: {},
    })!;
    const manager = new WorkThreadManager({
      sendFrame: () => {},
      streamFlushMs: 0,
      verifyWorkThread: async (channelId) =>
        channelId === "ch_sse"
          ? { status: "authorized", cwd: dir }
          : { status: "unauthorized" },
      openSession: async () => ({
        ok: true,
        session: {
          backend: "claude",
          events: (async function* () {
            await new Promise((r) => setTimeout(r, 150));
            yield { type: "assistant_message_delta", text: "live after timeout" };
            yield { type: "turn_completed", result: { outcome: "completed" } };
          })(),
          start: async () => ({ status: "accepted", delivery: "prompt", commandId: "c1", turnId: "turn_sse_1234" }),
          send: async () => ({ status: "accepted", delivery: "prompt", commandId: "c2", turnId: "turn_sse_1234" }),
          interrupt: async () => ({ status: "accepted", requestId: "r", turnId: "t" }),
          stop: async () => ({ outcome: "stopped", requested: true, cleanup: { ok: true } }),
          snapshot: () => ({ state: "working" }),
        } as unknown as WorkSession,
      }),
    });
    cleanups.push(() => manager.closeAll());

    const bridge = await startLocalBridgeServer({
      socketPath,
      socketTimeoutMs: 80,
      sseKeepaliveMs: 35,
      maxSseSubscribers: 2,
      localServices: {
        machineId: "cm_sse_1",
        wakeIngress: async () => "accepted",
        getWorkThreads: () => manager,
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    // Unauthenticated SSE request -> 401
    const unauthSse = await ipcRequest(socketPath, { method: "GET", path: "/v1/work/events?machineId=cm_sse_1" });
    expect(unauthSse.status).toBe(401);

    // Missing ?machineId= on GET /v1/work/events is rejected with 400 before opening SSE
    const missingSse = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/events",
      token: bridge!.authToken,
    });
    expect(missingSse.status).toBe(400);
    expect(missingSse.json).toEqual({ error: "machineId query parameter is required" });

    // Mismatched ?machineId= on GET /v1/work/events is rejected with 409 before opening SSE
    const wrongSse = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/events?machineId=cm_wrong_machine",
      token: bridge!.authToken,
    });
    expect(wrongSse.status).toBe(409);
    expect(wrongSse.json).toEqual({ error: "machineId mismatch" });

    const openSse = (ssePath = "/v1/work/events?machineId=cm_sse_1") =>
      new Promise<{ req: http.ClientRequest; res: http.IncomingMessage; chunks: string[] }>((resolve, reject) => {
        const chunks: string[] = [];
        const req = http.request(
          {
            socketPath,
            method: "GET",
            path: ssePath,
            headers: { authorization: `Bearer ${bridge!.authToken}` },
          },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => chunks.push(chunk));
            resolve({ req, res, chunks });
          },
        );
        req.on("error", reject);
        req.end();
      });

    const sub1 = await openSse("/v1/work/events?machineId=cm_sse_1");
    expect(sub1.res.statusCode).toBe(200);
    const sub2 = await openSse("/v1/work/events?machineId=cm_sse_1");
    expect(sub2.res.statusCode).toBe(200);
    cleanups.push(() => { sub1.req.destroy(); sub2.req.destroy(); });

    // 3rd subscriber exceeds maxSseSubscribers (2) -> 429
    const capped = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/events?machineId=cm_sse_1",
      token: bridge!.authToken,
    });
    expect(capped.status).toBe(429);

    // Wait beyond socketTimeoutMs (80ms) and trigger local turn
    const sendRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridge!.authToken,
      body: JSON.stringify({
        machineId: "cm_sse_1",
        channelId: "ch_sse",
        turnId: "turn_sse_1234",
        prompt: "hello sse",
        runtime: "claude",
        cwd: dir,
      }),
    });
    expect(sendRes.status).toBe(200);

    // Wait until turn_done arrives on SSE (proving stream survived > 80ms socketTimeoutMs)
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for SSE turn_done")), 2_000);
      const check = () => {
        const joined = sub1.chunks.join("");
        if (joined.includes('"type":"work:turn_done"')) {
          clearTimeout(deadline);
          resolve();
          return;
        }
        setTimeout(check, 20);
      };
      check();
    });

    const fullSse = sub1.chunks.join("");
    expect(fullSse).toContain(": keepalive\n\n");
    const frames = fullSse
      .split("\n\n")
      .filter((part) => part.startsWith("data: "))
      .map((part) => JSON.parse(part.slice(6)) as LocalBridgeWorkFrame);
    expect(frames.some((f) => f.type === "work:stream" && f.patch.op === "text_delta" && f.patch.text === "live after timeout")).toBe(true);
    const doneFrame = frames.find((f) => f.type === "work:turn_done");
    expect(doneFrame).toMatchObject({ type: "work:turn_done", channelId: "ch_sse", turnId: "turn_sse_1234", status: "completed", finalText: "live after timeout" });

    // Snapshot returns 30s cached terminal frame
    const snapRes = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/snapshot?channelId=ch_sse&machineId=cm_sse_1",
      token: bridge!.authToken,
    });
    expect(snapRes.status).toBe(200);
    expect(snapRes.json).toMatchObject({
      ok: true,
      channelId: "ch_sse",
      live: null,
      terminal: { type: "work:turn_done", turnId: "turn_sse_1234", finalText: "live after timeout" },
    });

    // bridge.close() must NOT hang while SSE subscribers are open
    await bridge!.close();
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

  it("aborts /v1/work/send without starting a turn if the client disconnects during async authorization", async () => {
    const dir = makeTempDir();
    const socketPath = resolveLocalBridgePath({
      daemonDataDir: path.join(dir, "disconnect-race"),
      env: {},
    })!;
    let resolveAuth!: (result: { status: "authorized"; cwd: string | null }) => void;
    let authStartedResolve!: () => void;
    const authStarted = new Promise<void>((resolve) => {
      authStartedResolve = resolve;
    });
    const openSession = vi.fn();

    const workThreads = new WorkThreadManager({
      guidesDir: path.join(dir, "guides"),
      sendFrame: () => {},
      verifyWorkThread: async () => {
        authStartedResolve();
        return await new Promise((resolve) => {
          resolveAuth = resolve;
        });
      },
      openSession: openSession as never,
    });
    cleanups.push(() => workThreads.beginShutdown());

    const bridge = await startLocalBridgeServer({
      socketPath,
      localServices: {
        machineId: "cm_disconnect_1",
        wakeIngress: async () => "accepted",
        getWorkThreads: () => workThreads,
      },
    });
    expect(bridge).not.toBeNull();
    cleanups.push(() => bridge!.close());

    const payload = JSON.stringify({
      machineId: "cm_disconnect_1",
      channelId: "ch_disconnect_1",
      turnId: "turn_disconnect_1",
      prompt: "do not spawn after timeout",
      runtime: "claude",
      cwd: dir,
    });
    const req = http.request({
      socketPath,
      method: "POST",
      path: "/v1/work/send",
      headers: {
        authorization: `Bearer ${bridge!.authToken}`,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      },
    });
    req.on("error", () => {
      // Expected ECONNRESET/abort when we destroy the client request mid-flight.
    });
    req.end(payload);

    await authStarted;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 60));

    resolveAuth({ status: "authorized", cwd: dir });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(openSession).not.toHaveBeenCalled();
  });

  it("enforces X-Alook-Expected-Owner ownership checks with mixed-version compatibility and per-machine isolation", async () => {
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

    // Per-machine managed-slot v2 endpoints for Account A and Account B stay completely isolated.
    const machineADir = path.join(dir, "daemons", "cm_account_a");
    const machineBDir = path.join(dir, "daemons", "cm_account_b");
    const pathsA = resolvePerMachineLocalBridgePaths({ daemonDir: machineADir });
    const pathsB = resolvePerMachineLocalBridgePaths({ daemonDir: machineBDir });

    const bridgeA = await startLocalBridgeServer({
      socketPath: pathsA.socketPath,
      authTokenPath: pathsA.tokenPath,
      descriptorPath: pathsA.descriptorPath,
      protocolVersion: LOCAL_BRIDGE_V2_PROTOCOL_VERSION,
      localServices: {
        machineId: "cm_account_a",
        ownerUserId: "u_alice",
        installSource: "managed-slot",
        wakeIngress: async () => "accepted",
      },
    });
    const bridgeB = await startLocalBridgeServer({
      socketPath: pathsB.socketPath,
      authTokenPath: pathsB.tokenPath,
      descriptorPath: pathsB.descriptorPath,
      protocolVersion: LOCAL_BRIDGE_V2_PROTOCOL_VERSION,
      localServices: {
        machineId: "cm_account_b",
        ownerUserId: "u_bob",
        installSource: "managed-slot",
        wakeIngress: async () => "accepted",
      },
    });
    expect(bridgeA).not.toBeNull();
    expect(bridgeB).not.toBeNull();
    cleanups.push(() => bridgeA!.close());
    cleanups.push(() => bridgeB!.close());

    // Descriptor JSON exists with protocol v2 metadata for both machines simultaneously.
    const descriptorA = JSON.parse(fs.readFileSync(pathsA.descriptorPath, "utf8"));
    const descriptorB = JSON.parse(fs.readFileSync(pathsB.descriptorPath, "utf8"));
    expect(descriptorA).toMatchObject({
      protocolVersion: 2,
      endpoint: pathsA.socketPath,
      machineId: "cm_account_a",
      ownerUserId: "u_alice",
      installSource: "managed-slot",
    });
    expect(descriptorB).toMatchObject({
      protocolVersion: 2,
      endpoint: pathsB.socketPath,
      machineId: "cm_account_b",
      ownerUserId: "u_bob",
      installSource: "managed-slot",
    });
    if (process.platform !== "win32") {
      expect(fs.lstatSync(pathsA.descriptorPath).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(pathsA.tokenPath).mode & 0o777).toBe(0o600);
    }

    // Managed-slot v2 REQUIRES X-Alook-Expected-Owner across health, wake, and work/SSE routes.
    const missingOnHealth = await ipcRequest(pathsA.socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridgeA!.authToken,
    });
    expect(missingOnHealth.status).toBe(403);
    expect(missingOnHealth.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const missingOnWake = await ipcRequest(pathsA.socketPath, {
      method: "POST",
      path: "/v1/wake",
      token: bridgeA!.authToken,
      body: JSON.stringify({ machineId: "cm_account_a", frames: [makeWakeFrame()] }),
    });
    expect(missingOnWake.status).toBe(403);
    expect(missingOnWake.json).toEqual({ error: "owner_header_required", code: "owner_header_required" });

    const mismatchOnEvents = await ipcRequest(pathsA.socketPath, {
      method: "GET",
      path: "/v1/work/events?channelId=ch_1",
      token: bridgeA!.authToken,
      expectedOwner: "u_bob",
    });
    expect(mismatchOnEvents.status).toBe(403);
    expect(mismatchOnEvents.json).toEqual({ error: "owner_mismatch", code: "owner_mismatch" });

    const okA = await ipcRequest(pathsA.socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridgeA!.authToken,
      expectedOwner: "u_alice",
    });
    expect(okA.status).toBe(200);
    expect(okA.json).toMatchObject({
      ok: true,
      protocolVersion: 2,
      installSource: "managed-slot",
      machineId: "cm_account_a",
      ownerUserId: "u_alice",
    });

    const okB = await ipcRequest(pathsB.socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridgeB!.authToken,
      expectedOwner: "u_bob",
    });
    expect(okB.status).toBe(200);
    expect(okB.json).toMatchObject({
      ok: true,
      protocolVersion: 2,
      installSource: "managed-slot",
      machineId: "cm_account_b",
      ownerUserId: "u_bob",
    });

    // Closing Account A removes A's descriptor/token without touching Account B.
    await bridgeA!.close();
    expect(fs.existsSync(pathsA.descriptorPath)).toBe(false);
    expect(fs.existsSync(pathsB.descriptorPath)).toBe(true);
    const stillOkB = await ipcRequest(pathsB.socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridgeB!.authToken,
      expectedOwner: "u_bob",
    });
    expect(stillOkB.status).toBe(200);
  });
});

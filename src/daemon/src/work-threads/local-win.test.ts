import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentEvent,
  AgentInteractiveInputResponse,
  AgentInteractiveInputResponseResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  DeliveryReceipt,
  InterruptResult,
  OpenSessionInput,
} from "@alook/agent-driver";
import {
  LocalBridgeWorkSnapshotResponseSchema,
  type LocalBridgeWorkFrame,
  type WorkHostCommand,
  type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { readCredentialFile, writeCredentialFile } from "../cli/daemon-state.js";
import { createDaemon } from "../daemon/create-daemon.js";
import { resolveLocalBridgePath, resolveLocalBridgeTokenPath } from "../credentials/local-paths.js";
import { LocalWinCoordinator } from "./local-win-coordinator.js";
import { executeLocalWorkSend } from "./local-win-handlers.js";
import { WorkThreadManager, type WorkSession } from "./manager.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeTempDir(prefix = "alook-lw-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

class FakeWorkSession {
  readonly started: Array<{ id: string; text: string }> = [];
  readonly sent: Array<{ id: string; text: string; delivery?: string }> = [];
  readonly responses: AgentInteractiveInputResponse[] = [];
  readonly stops: string[] = [];
  interruptCalls = 0;
  interruptResult: InterruptResult = { status: "accepted", requestId: "r", turnId: "t" };
  private readonly queue: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  emit(event: Record<string, unknown>): void {
    this.queue.push(event as unknown as AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>);
    this.waiter?.();
    this.waiter = null;
  }

  closeStream(): void {
    this.closed = true;
    this.waiter?.();
    this.waiter = null;
  }

  asWorkSession(backend: BuiltinBackendId = "claude"): WorkSession {
    return {
      backend,
      events: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (this.queue.length === 0 && !this.closed) {
              await new Promise<void>((r) => { this.waiter = r; });
            }
            if (this.queue.length > 0) return { value: this.queue.shift()!, done: false };
            return { value: undefined as never, done: true };
          },
        }),
      },
      start: async (msg): Promise<DeliveryReceipt> => {
        this.started.push({ id: msg.id, text: msg.text });
        return { status: "accepted", delivery: "prompt", commandId: msg.id, turnId: msg.id };
      },
      send: async (msg): Promise<DeliveryReceipt> => {
        this.sent.push({ id: msg.id, text: msg.text, ...(msg.delivery ? { delivery: msg.delivery } : {}) });
        return {
          status: "accepted",
          delivery: msg.delivery === "steer_only" ? "steer" : "prompt",
          commandId: msg.id,
          turnId: msg.id,
        };
      },
      interrupt: async () => {
        this.interruptCalls += 1;
        return this.interruptResult;
      },
      respondToInput: async (input: AgentInteractiveInputResponse): Promise<AgentInteractiveInputResponseResult> => {
        this.responses.push(input);
        return { status: "accepted" };
      },
      stop: async (input) => {
        this.stops.push(input.reason);
        this.closeStream();
        return { outcome: "stopped", requested: true, cleanup: { ok: true } };
      },
      snapshot: () => ({ state: "working" } as never),
    } as unknown as WorkSession;
  }
}

class MockSocket extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.emit("close"); }
  emitOpen(): void { this.emit("open"); }
}

function ipcRequest(
  socketPath: string,
  opts: { method: string; path: string; body?: string; token?: string },
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method: opts.method,
        path: opts.path,
        headers: {
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.body !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(opts.body, "utf8")) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try { json = JSON.parse(raw); } catch { json = null; }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("WorkThreadManager Local-Win Coordinator", () => {
  it("streams locally immediately while gating cloud uplink until ack-sync, and deduplicates cloud echoes", async () => {
    const cwd = makeTempDir();
    const session = new FakeWorkSession();
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 5_000,
      openSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
    });
    cleanups.push(() => manager.closeAll());
    const unsub = manager.subscribeLocalEvents((frame) => localFrames.push(frame));
    cleanups.push(unsub);

    const sendResult = manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      prompt: "hello local win",
      clientNonce: "nonce_local_1",
      runtime: "claude",
      cwd,
    });
    expect(sendResult).toEqual({ ok: true, turnId: "turn_local_001" });

    await waitFor(() => session.started.length === 1);

    // Emit delta & interactive input BEFORE ack-sync
    session.emit({ type: "assistant_message_delta", text: "instant local token" });
    session.emit({
      type: "input_requested",
      request: {
        requestId: "req_approve_1",
        kind: "question",
        title: "Choose option?",
        options: [{ id: "allow", label: "Proceed", kind: "option" }],
      },
    });
    await waitFor(() => localFrames.some((f) => f.type === "work:waiting_input"));

    // Local SSE got 0-based streamSeq + waiting_input immediately; cloud uplink is STILL GATED (0 frames)!
    const firstStream = localFrames.find((f) => f.type === "work:stream");
    expect(firstStream).toMatchObject({
      type: "work:stream",
      streamSeq: 0,
      patch: { op: "text_delta", text: "instant local token" },
    });
    expect(cloudFrames).toHaveLength(0);

    // Live snapshot reflects active state + 0-based streamSeq + pendingInput
    const liveSnap = manager.getLocalSnapshot("ch_lw_1");
    expect(LocalBridgeWorkSnapshotResponseSchema.safeParse(liveSnap).success).toBe(true);
    expect(liveSnap.live).toMatchObject({
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      streamSeq: 0,
      sessionPhase: "waiting_input",
      pendingInput: { requestId: "req_approve_1" },
    });
    expect(liveSnap.terminal).toBeNull();

    // Local steer + cloud duplicate echo -> only delivered ONCE
    expect(manager.handleLocalSteer({
      machineId: "cm_1",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      steerId: "steer_0001",
      prompt: "also check tests",
    })).toEqual({ ok: true, steerId: "steer_0001" });
    await waitFor(() => session.sent.length === 1);
    await manager.handleCommand({
      type: "work:steer",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      steerId: "steer_0001",
      prompt: "also check tests",
    });
    expect(session.sent).toHaveLength(1);

    // Local respond + cloud duplicate echo -> only responded ONCE
    expect(manager.handleLocalRespond({
      machineId: "cm_1",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      requestId: "req_approve_1",
      optionId: "allow",
      approved: true,
    })).toEqual({ ok: true, requestId: "req_approve_1" });
    await waitFor(() => session.responses.length === 1);
    await manager.handleCommand({
      type: "work:respond",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      requestId: "req_approve_1",
      optionId: "allow",
      approved: true,
    });
    expect(session.responses).toHaveLength(1);

    // Cloud ack-sync opens gate & flushes buffered frames to cloud
    expect(manager.ackLocalTurnSync("ch_lw_1", "turn_local_001")).toBe(true);
    expect(cloudFrames.some((f) => f.type === "work:session")).toBe(true);
    expect(cloudFrames.some((f) => f.type === "work:stream")).toBe(true);
    expect(cloudFrames.some((f) => f.type === "work:waiting_input")).toBe(true);

    // Cancelling an already-synced turn MUST be rejected (no-op)
    expect(manager.cancelUnsyncedLocalTurn("ch_lw_1", "turn_local_001")).toBe(false);
    expect(session.interruptCalls).toBe(0);

    // Duplicate cloud work:send for same turnId must NOT start a second turn
    await manager.handleCommand({
      type: "work:send",
      channelId: "ch_lw_1",
      turnId: "turn_local_001",
      cwd,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "hello local win",
    });
    expect(session.started).toHaveLength(1);

    // Finish turn -> cloud receives work:turn_done WITHOUT localOrigin (already synced)
    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done"));
    const cloudDone = cloudFrames.find((f) => f.type === "work:turn_done")!;
    expect(cloudDone.type === "work:turn_done" && cloudDone.localOrigin).toBeUndefined();
  });

  it("releases cloud gate via fallback timer with localOrigin attached on work:turn_done (both pre-finish and post-finish)", async () => {
    const cwd = makeTempDir();
    const session1 = new FakeWorkSession();
    const session2 = new FakeWorkSession();
    let opens = 0;
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 50,
      openSession: async () => ({
        ok: true,
        session: (++opens === 1 ? session1 : session2).asWorkSession("claude"),
      }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    // Case 1: Turn finishes BEFORE 50ms fallback timer fires
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_fb_1",
      turnId: "turn_fb_fast_1",
      prompt: "fast prompt",
      clientNonce: "nonce_fast",
      attachments: [{ id: "att_1", filename: "a.txt", contentType: "text/plain", size: 12 }],
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session1.started.length === 1);
    session1.emit({ type: "assistant_message_delta", text: "fast reply" });
    session1.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_fast_1"));

    // Local SSE got turn_done without localOrigin; cloud still 0 before timer
    const localDone1 = localFrames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_fast_1")!;
    expect(localDone1.type === "work:turn_done" && localDone1.localOrigin).toBeUndefined();
    expect(cloudFrames).toHaveLength(0);

    // Wait for 50ms fallback timer -> cloud receives work:turn_done WITH localOrigin!
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_fast_1"));
    const cloudDone1 = cloudFrames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_fast_1")!;
    expect(cloudDone1).toMatchObject({
      type: "work:turn_done",
      turnId: "turn_fb_fast_1",
      finalText: "fast reply",
      localOrigin: {
        prompt: "fast prompt",
        clientNonce: "nonce_fast",
        attachments: [{ id: "att_1", filename: "a.txt", contentType: "text/plain", size: 12 }],
      },
    });

    // Case 2: Turn finishes AFTER 50ms fallback timer fires
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_fb_2",
      turnId: "turn_fb_slow_2",
      prompt: "slow prompt",
      clientNonce: "nonce_slow",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session2.started.length === 1);
    session2.emit({ type: "assistant_message_delta", text: "slow reply" });
    await waitFor(() => cloudFrames.some((f) => f.type === "work:stream" && f.turnId === "turn_fb_slow_2"));
    session2.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_slow_2"));
    const cloudDone2 = cloudFrames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_slow_2")!;
    expect(cloudDone2).toMatchObject({
      type: "work:turn_done",
      turnId: "turn_fb_slow_2",
      finalText: "slow reply",
      localOrigin: { prompt: "slow prompt", clientNonce: "nonce_slow" },
    });
  });

  it("cancel-unsynced aborts running turn and discards fast-finished buffered turn with ZERO cloud frames", async () => {
    const cwd = makeTempDir();
    const session1 = new FakeWorkSession();
    const session2 = new FakeWorkSession();
    let opens = 0;
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 200,
      openSession: async () => ({
        ok: true,
        session: (++opens === 1 ? session1 : session2).asWorkSession("claude"),
      }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    // 1. Cancel while running & waiting on input
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_cancel_run",
      turnId: "turn_cancel_01",
      prompt: "should be rejected by cloud",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session1.started.length === 1);
    session1.emit({
      type: "input_requested",
      request: { requestId: "req_c1", kind: "question", title: "Pick option?", options: [] },
    });
    await waitFor(() => localFrames.some((f) => f.type === "work:waiting_input" && f.turnId === "turn_cancel_01"));

    expect(manager.cancelUnsyncedLocalTurn("ch_cancel_run", "turn_cancel_01")).toBe(true);
    // Excluded from reconcile while aborting
    expect(manager.buildReconcileFrame().activeTurns.some((t) => t.turnId === "turn_cancel_01")).toBe(false);

    await waitFor(() => session1.interruptCalls === 1);
    // Pending driver input was cancelled
    expect(session1.responses).toEqual([{ requestId: "req_c1" }]);
    session1.emit({ type: "turn_completed", result: { outcome: "interrupted" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_cancel_01"));
    // Terminal cache NOT populated for cancelled-unsynced turn
    expect(manager.getLocalSnapshot("ch_cancel_run")).toEqual({
      ok: true,
      channelId: "ch_cancel_run",
      live: null,
      terminal: null,
    });

    // 2. Cancel after local turn ALREADY finished within awaitingCloudSync window
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_cancel_done",
      turnId: "turn_cancel_02",
      prompt: "fast turn then cloud 403",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session2.started.length === 1);
    session2.emit({ type: "assistant_message_delta", text: "done fast" });
    session2.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_cancel_02"));
    expect(manager.getLocalSnapshot("ch_cancel_done").terminal?.turnId).toBe("turn_cancel_02");

    expect(manager.cancelUnsyncedLocalTurn("ch_cancel_done", "turn_cancel_02")).toBe(true);
    expect(manager.getLocalSnapshot("ch_cancel_done").terminal).toBeNull();

    // Wait past cloudSyncFallbackMs (200ms) -> ZERO cloud frames ever emitted!
    await new Promise((r) => setTimeout(r, 260));
    expect(cloudFrames).toHaveLength(0);
  });

  it("treats cloud work:send for an awaitingCloudSync local turn as an idempotent ACK and expires 30s terminal cache", async () => {
    const cwd = makeTempDir();
    let nowMs = 10_000;
    const session = new FakeWorkSession();
    const cloudFrames: WorkUplinkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 5_000,
      terminalCacheTtlMs: 30_000,
      now: () => nowMs,
      openSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
    });
    cleanups.push(() => manager.closeAll());

    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_ack_ws",
      turnId: "turn_ws_ack_01",
      prompt: "race cloud send",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session.started.length === 1);
    session.emit({ type: "assistant_message_delta", text: "hello" });
    await new Promise((r) => setTimeout(r, 20));
    expect(cloudFrames).toHaveLength(0);

    // Cloud WS work:send arrives for same turn -> opens gate & flushes without duplicating turn
    await manager.handleCommand({
      type: "work:send",
      channelId: "ch_ack_ws",
      turnId: "turn_ws_ack_01",
      cwd,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "race cloud send",
    });
    expect(session.started).toHaveLength(1);
    expect(cloudFrames.some((f) => f.type === "work:stream")).toBe(true);

    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done"));

    // Terminal cache present within 30s TTL
    expect(manager.getLocalSnapshot("ch_ack_ws").terminal?.turnId).toBe("turn_ws_ack_01");
    // Expires after 30s TTL
    nowMs += 30_001;
    expect(manager.getLocalSnapshot("ch_ack_ws").terminal).toBeNull();
  });

  it("wires lazy getWorkThreads and ownerUserId through createDaemon local bridge end-to-end", async () => {
    const dir = makeTempDir("alook-daemon-lw-");
    const socketPath = resolveLocalBridgePath({ daemonDataDir: dir, env: {} })!;
    const tokenPath = resolveLocalBridgeTokenPath({ socketPath, daemonDataDir: dir, env: {} })!;
    const ws = new MockSocket();
    const session = new FakeWorkSession();

    const apiServer = http.createServer((req, res) => {
      if (
        req.method === "GET"
        && req.url === "/api/community/daemon/work-threads/ch_e2e"
        && req.headers.authorization === "Bearer cmk_test_key"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authorized: true, channelId: "ch_e2e", cwd: dir }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "work thread not found" }));
    });
    await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const apiPort = (apiServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => apiServer.close(() => resolve())));

    const daemon = await createDaemon({
      machineId: "cm_e2e_local_1",
      ownerUserId: "u_owner_e2e",
      daemonDataDir: dir,
      localBridgePath: socketPath,
      machineKey: "cmk_test_key",
      serverUrl: `http://127.0.0.1:${apiPort}`,
      serverWsUrl: "ws://127.0.0.1:1",
      webSocketFactory: () => ws,
      runtimeReport: [{ id: "claude", status: "healthy" }],
      driverFor: () => { throw new Error("unused"); },
      workThreadOpenSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
      capabilities: ["send", "read"],
      workingDirectoryBase: dir,
    });
    cleanups.push(() => daemon.stop());
    ws.emitOpen();

    const bridgeToken = fs.readFileSync(tokenPath, "utf8").trim();
    expect(bridgeToken.length).toBeGreaterThanOrEqual(32);

    // Unauthenticated local bridge calls are rejected with 401.
    const unauthHealth = await ipcRequest(socketPath, { method: "GET", path: "/v1/health" });
    expect(unauthHealth.status).toBe(401);

    const health = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      token: bridgeToken,
    });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      ok: true,
      protocolVersion: 1,
      machineId: "cm_e2e_local_1",
      ownerUserId: "u_owner_e2e",
    });

    // Fabricated channelId is rejected with 403 and spawns 0 sessions.
    const fabricated = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridgeToken,
      body: JSON.stringify({
        machineId: "cm_e2e_local_1",
        channelId: "ch_fabricated_999",
        turnId: "turn_fab_0001",
        prompt: "should not run",
        runtime: "claude",
        cwd: dir,
      }),
    });
    expect(fabricated.status).toBe(403);
    expect(session.started).toHaveLength(0);

    const sendRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/send",
      token: bridgeToken,
      body: JSON.stringify({
        machineId: "cm_e2e_local_1",
        channelId: "ch_e2e",
        turnId: "turn_e2e_0001",
        prompt: "run e2e",
        runtime: "claude",
        cwd: dir,
      }),
    });
    expect(sendRes.status).toBe(200);
    await waitFor(() => session.started.length === 1);

    const ackRes = await ipcRequest(socketPath, {
      method: "POST",
      path: "/v1/work/ack-sync",
      token: bridgeToken,
      body: JSON.stringify({
        machineId: "cm_e2e_local_1",
        channelId: "ch_e2e",
        turnId: "turn_e2e_0001",
      }),
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.json).toEqual({ ok: true, acked: true });

    session.emit({ type: "assistant_message_delta", text: "done via daemon bridge" });
    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => ws.sent.some((f) => f.type === "work:turn_done" && f.turnId === "turn_e2e_0001"));

    const snap = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/work/snapshot?channelId=ch_e2e&machineId=cm_e2e_local_1",
      token: bridgeToken,
    });
    expect(snap.status).toBe(200);
    expect(snap.json).toMatchObject({
      ok: true,
      channelId: "ch_e2e",
      live: null,
      terminal: { type: "work:turn_done", turnId: "turn_e2e_0001", finalText: "done via daemon bridge" },
    });
  });

  it("P1-1: includes fast-finished awaitingCloudSync turns in buildReconcileFrame activeTurns and excludes them from warmChannelIds", async () => {
    const cwd = makeTempDir();
    const session = new FakeWorkSession();
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 5_000,
      openSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_rec_1",
      turnId: "turn_rec_fast_1",
      prompt: "reconcile me",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session.started.length === 1);
    session.emit({ type: "assistant_message_delta", text: "done fast" });
    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done"));

    // Turn finished locally while awaitingCloudSync -> cloud has 0 frames yet
    expect(cloudFrames).toHaveLength(0);

    // WS reconnects right now: buildReconcileFrame MUST keep turn_rec_fast_1 in activeTurns and NOT warmChannelIds
    const reconcile = manager.buildReconcileFrame();
    expect(reconcile.activeTurns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channelId: "ch_rec_1",
          turnId: "turn_rec_fast_1",
          runtime: "claude",
          sessionPhase: "running",
        }),
      ]),
    );
    expect(reconcile.warmChannelIds ?? []).not.toContain("ch_rec_1");

    // Once ack-sync flushes bufferedDone, reconcile no longer lists it as active and lists channel warm
    expect(manager.ackLocalTurnSync("ch_rec_1", "turn_rec_fast_1")).toBe(true);
    const reconcileAfter = manager.buildReconcileFrame();
    expect(reconcileAfter.activeTurns).toHaveLength(0);
    expect(reconcileAfter.warmChannelIds).toContain("ch_rec_1");
  });

  it("P1-2: flushes buffered work:turn_done with localOrigin during beginShutdown for both fast-finished and running unsynced turns", async () => {
    const cwd = makeTempDir();
    const session1 = new FakeWorkSession();
    const session2 = new FakeWorkSession();
    let opens = 0;
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 5_000,
      openSession: async () => ({
        ok: true,
        session: (++opens === 1 ? session1 : session2).asWorkSession("claude"),
      }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    // 1. Fast-finished unsynced turn buffered in pendingSync
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_shut_1",
      turnId: "turn_shut_done1",
      prompt: "finished before shutdown",
      clientNonce: "nonce_shut_1",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session1.started.length === 1);
    session1.emit({ type: "assistant_message_delta", text: "finished output" });
    session1.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_shut_done1"));

    // 2. Still-running unsynced turn interrupted by shutdown
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_shut_2",
      turnId: "turn_shut_run_2",
      prompt: "running at shutdown",
      clientNonce: "nonce_shut_2",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session2.started.length === 1);
    session2.emit({ type: "assistant_message_delta", text: "partial output" });
    await waitFor(() => localFrames.some((f) => f.type === "work:stream" && f.turnId === "turn_shut_run_2"));
    expect(cloudFrames).toHaveLength(0);

    manager.beginShutdown();

    const done1 = cloudFrames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_shut_done1");
    const done2 = cloudFrames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_shut_run_2");
    expect(done1).toMatchObject({
      type: "work:turn_done",
      status: "completed",
      finalText: "finished output",
      localOrigin: { prompt: "finished before shutdown", clientNonce: "nonce_shut_1" },
    });
    expect(done2).toMatchObject({
      type: "work:turn_done",
      status: "interrupted",
      finalText: "partial output",
      localOrigin: { prompt: "running at shutdown", clientNonce: "nonce_shut_2" },
    });
  });

  it("P1-3: supports cancel-unsynced even after 5s fallback moved a still-running turn into fallbackOrigins", async () => {
    const cwd = makeTempDir();
    const session = new FakeWorkSession();
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 40,
      openSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_fb_cancel",
      turnId: "turn_fb_cancel1",
      prompt: "slow cloud 403 after fallback",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => session.started.length === 1);
    session.emit({ type: "assistant_message_delta", text: "streamed before fallback" });
    // Wait for 40ms fallback timer to move turn from pendingSync -> fallbackOrigins
    await waitFor(() => cloudFrames.some((f) => f.type === "work:stream" && f.turnId === "turn_fb_cancel1"));

    // Late cloud 403 triggers cancel-unsynced AFTER fallback fired
    expect(manager.cancelUnsyncedLocalTurn("ch_fb_cancel", "turn_fb_cancel1")).toBe(true);
    await waitFor(() => session.interruptCalls === 1);
    session.emit({ type: "turn_completed", result: { outcome: "interrupted" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_fb_cancel1"));

    // ZERO cloud work:turn_done emitted!
    expect(cloudFrames.filter((f) => f.type === "work:turn_done")).toHaveLength(0);
  });

  it("P1-5 & P2-1: resumes cached externalSessionId after idle eviction and suppresses late cloud work:stop after terminal cache expiry", async () => {
    const cwd = makeTempDir();
    let nowMs = 50_000;
    const openedInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const sessions: FakeWorkSession[] = [];
    const cloudFrames: WorkUplinkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      idleTimeoutMs: 40,
      terminalCacheTtlMs: 30_000,
      now: () => nowMs,
      openSession: async (input) => {
        openedInputs.push(input);
        const s = new FakeWorkSession();
        sessions.push(s);
        return { ok: true, session: s.asWorkSession("claude") };
      },
    });
    cleanups.push(() => manager.closeAll());

    // Turn 1 establishes externalSessionId
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_resume",
      turnId: "turn_resume_01",
      prompt: "first message",
      runtime: "claude",
      cwd,
    });
    await waitFor(() => sessions.length === 1 && sessions[0]!.started.length === 1);
    sessions[0]!.emit({ type: "session_started", backendSessionId: "sess_persist_42" });
    sessions[0]!.emit({ type: "turn_completed", result: { outcome: "completed", backendSessionId: "sess_persist_42" } });
    expect(manager.ackLocalTurnSync("ch_resume", "turn_resume_01")).toBe(true);
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_resume_01"));

    // Wait for idle eviction to stop session 1
    await waitFor(() => sessions[0]!.stops.includes("idle_timeout"));

    // Turn 2 via local-win WITHOUT externalSessionId resumes cached sess_persist_42!
    manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_resume",
      turnId: "turn_resume_02",
      prompt: "follow-up after idle close",
      runtime: "claude",
      cwd,
      externalSessionId: null,
    });
    await waitFor(() => sessions.length === 2 && sessions[1]!.started.length === 1);
    expect(openedInputs[1]?.launch.resumeSessionId).toBe("sess_persist_42");
    sessions[1]!.emit({ type: "turn_completed", result: { outcome: "completed" } });
    expect(manager.ackLocalTurnSync("ch_resume", "turn_resume_02")).toBe(true);
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_resume_02"));

    // P2-1: Expire 30s terminal cache, then deliver delayed cloud work:stop for turn_resume_01 -> NO duplicate done frame!
    nowMs += 60_000;
    const doneCountBefore = cloudFrames.filter((f) => f.type === "work:turn_done").length;
    await manager.handleCommand({ type: "work:stop", channelId: "ch_resume", turnId: "turn_resume_01" });
    expect(cloudFrames.filter((f) => f.type === "work:turn_done")).toHaveLength(doneCountBefore);
  });

  it("P1-4: persists and restores optional ownerUserId in daemon credential launch record", () => {
    const dir = makeTempDir("alook-cred-owner-");
    const credPath = path.join(dir, "cm_owner_test01.credential.json");
    writeCredentialFile(credPath, {
      schemaVersion: 1,
      credential: "cmk_test_secret_123456",
      machineId: "cm_owner_test01",
      ownerUserId: "u_owner_persisted_7",
      serverUrl: "https://alook.ai",
      wsUrl: "wss://alook.ai/api/ws/community-daemon",
      daemonVersion: "0.1.92",
    });
    const loaded = readCredentialFile(credPath);
    expect(loaded).toMatchObject({
      machineId: "cm_owner_test01",
      ownerUserId: "u_owner_persisted_7",
    });
  });

  it("P2-1: deduplicates retried local send for already-settled cloud or cancelled-unsynced turns", async () => {
    const cwd = makeTempDir();
    const session = new FakeWorkSession();
    const cloudFrames: WorkUplinkFrame[] = [];
    const localFrames: LocalBridgeWorkFrame[] = [];

    const manager = new WorkThreadManager({
      sendFrame: (frame) => cloudFrames.push(frame),
      streamFlushMs: 0,
      cloudSyncFallbackMs: 5_000,
      openSession: async () => ({ ok: true, session: session.asWorkSession("claude") }),
    });
    cleanups.push(() => manager.closeAll());
    cleanups.push(manager.subscribeLocalEvents((f) => localFrames.push(f)));

    // 1. Cloud-initiated turn completes (recorded in settledTurns, NOT knownLocalTurns).
    await manager.handleCommand({
      type: "work:send",
      channelId: "ch_dedup_settled",
      turnId: "turn_cloud_settled_1",
      cwd,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "cloud prompt",
    });
    await waitFor(() => session.started.length === 1);
    session.emit({ type: "assistant_message_delta", text: "done" });
    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => cloudFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_cloud_settled_1"));

    // Retried local send for the same settled turnId MUST deduplicate without re-running!
    expect(manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_dedup_settled",
      turnId: "turn_cloud_settled_1",
      prompt: "cloud prompt",
      runtime: "claude",
      cwd,
    })).toEqual({ ok: true, turnId: "turn_cloud_settled_1", deduped: true });
    await new Promise((r) => setTimeout(r, 25));
    expect(session.started).toHaveLength(1);
    expect(session.sent).toHaveLength(0);

    // 2. Local turn cancelled via cancel-unsynced (deleted from knownLocalTurns, added to settledTurns).
    expect(manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_dedup_settled",
      turnId: "turn_cancel_retry_2",
      prompt: "will cancel",
      runtime: "claude",
      cwd,
    })).toEqual({ ok: true, turnId: "turn_cancel_retry_2" });
    await waitFor(() => session.sent.length === 1);
    session.emit({ type: "turn_completed", result: { outcome: "completed" } });
    await waitFor(() => localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_cancel_retry_2"));
    expect(manager.cancelUnsyncedLocalTurn("ch_dedup_settled", "turn_cancel_retry_2")).toBe(true);

    // Retried local send for the cancelled-unsynced turnId MUST deduplicate without re-running!
    expect(manager.handleLocalSend({
      machineId: "cm_1",
      channelId: "ch_dedup_settled",
      turnId: "turn_cancel_retry_2",
      prompt: "will cancel",
      runtime: "claude",
      cwd,
    })).toEqual({ ok: true, turnId: "turn_cancel_retry_2", deduped: true });
    await new Promise((r) => setTimeout(r, 25));
    expect(session.sent).toHaveLength(1);
  });

  it("P2-2: stops buffering work:stream once byte or frame cap is hit so flushed streams form a contiguous 0..k prefix", () => {
    const cloudFrames: WorkUplinkFrame[] = [];
    const coord = new LocalWinCoordinator({
      sendCloudFrame: (frame) => cloudFrames.push(frame),
      cloudSyncFallbackMs: 5_000,
    });
    cleanups.push(() => coord.clearOnShutdown());

    // 1. Byte-cap hit on seq 1 MUST drop seq 2 as well (no gap [0, 2]).
    coord.registerLocalTurn(
      "ch_trunc_bytes",
      "turn_tb_1",
      { prompt: "big stream" },
      { runtime: "claude", model: null, effort: null, startedAt: new Date().toISOString() },
    );
    coord.emitFrame({
      type: "work:stream",
      channelId: "ch_trunc_bytes",
      turnId: "turn_tb_1",
      streamSeq: 0,
      patch: { op: "text_delta", text: "first" },
    });
    coord.emitFrame({
      type: "work:stream",
      channelId: "ch_trunc_bytes",
      turnId: "turn_tb_1",
      streamSeq: 1,
      patch: { op: "text_delta", text: "x".repeat(130 * 1024) },
    });
    coord.emitFrame({
      type: "work:stream",
      channelId: "ch_trunc_bytes",
      turnId: "turn_tb_1",
      streamSeq: 2,
      patch: { op: "text_delta", text: "tiny tail after gap" },
    });

    expect(coord.ackSync("ch_trunc_bytes", "turn_tb_1")).toBe(true);
    const byteCappedSeqs = cloudFrames
      .filter((f): f is Extract<WorkUplinkFrame, { type: "work:stream" }> => f.type === "work:stream" && f.turnId === "turn_tb_1")
      .map((f) => f.streamSeq);
    expect(byteCappedSeqs).toEqual([0]);

    // 2. Frame-count cap (128) keeps exact contiguous 0..127 prefix.
    coord.registerLocalTurn(
      "ch_trunc_count",
      "turn_tc_1",
      { prompt: "many frames" },
      { runtime: "claude", model: null, effort: null, startedAt: new Date().toISOString() },
    );
    for (let seq = 0; seq < 130; seq += 1) {
      coord.emitFrame({
        type: "work:stream",
        channelId: "ch_trunc_count",
        turnId: "turn_tc_1",
        streamSeq: seq,
        patch: { op: "text_delta", text: "a" },
      });
    }
    expect(coord.ackSync("ch_trunc_count", "turn_tc_1")).toBe(true);
    const countCappedSeqs = cloudFrames
      .filter((f): f is Extract<WorkUplinkFrame, { type: "work:stream" }> => f.type === "work:stream" && f.turnId === "turn_tc_1")
      .map((f) => f.streamSeq);
    expect(countCappedSeqs).toEqual(Array.from({ length: 128 }, (_, i) => i));
  });

  it("P1-7: executeLocalWorkSend forwards ownerHandle and defaults owner sender framing", () => {
    const dispatched: Array<Extract<WorkHostCommand, { type: "work:send" }>> = [];
    const coord = new LocalWinCoordinator({ fallbackDelayMs: 60_000, onCloudFrame: () => {} });
    const host = {
      isClosing: () => false,
      isRuntimeHealthy: () => true,
      now: () => Date.now(),
      getActiveTurnState: () => null,
      getPendingStartTurnIds: () => undefined,
      hasPendingStop: () => false,
      getLiveSnapshot: () => null,
      startLocalSend: (cmd: Extract<WorkHostCommand, { type: "work:send" }>) => { dispatched.push(cmd); },
      dispatchLocalSteer: () => {},
      dispatchLocalRespond: () => {},
      dispatchStop: () => {},
    };

    const res1 = executeLocalWorkSend(host, coord, {
      machineId: "m1",
      channelId: "wt_lw_sender",
      turnId: "turn_lw_s1",
      prompt: "hello from local",
      runtime: "claude",
      ownerHandle: "gus#1813",
    });
    expect(res1).toEqual({ ok: true, turnId: "turn_lw_s1" });
    expect(dispatched[0]).toMatchObject({
      ownerHandle: "gus#1813",
      sender: { role: "owner", handle: "gus#1813" },
    });

    const res2 = executeLocalWorkSend(host, coord, {
      machineId: "m1",
      channelId: "wt_lw_sender_2",
      turnId: "turn_lw_s2",
      prompt: "legacy client without handle",
      runtime: "claude",
    });
    expect(res2).toEqual({ ok: true, turnId: "turn_lw_s2" });
    expect(dispatched[1]?.ownerHandle).toBeUndefined();
    expect(dispatched[1]?.sender).toEqual({ role: "owner", handle: "" });
  });
});

import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copilotWorker } from "./copilot/worker.js";
import { cursorSdkWorker } from "./cursor-sdk/worker.js";
import { OpenCodeServiceLane } from "./opencode/service-lane.js";
import { OpenCodeV2ServiceLane } from "./opencode/v2-service-lane.js";
import {
  DEFAULT_REQUIRED_API_PATHS,
  OpenCodeHttpError,
  type OpenCodeServiceProcessFactory,
  type ServiceIdentity,
} from "./opencode/service-protocol.js";
import {
  createServiceStreamState,
  runDurableStreamLoop,
  runLiveStreamLoop,
  type StreamLoopHost,
} from "./opencode/service-streams.js";
import { consumeSseStream } from "./opencode/service-transport.js";
import { PiDriver } from "./pi/index.js";
import { SdkLane } from "../controller/sdk-host.js";
import type { SpawnedProcessHandle } from "../internal/adapter.js";
import { getSpawnFailureDetails, killProcessTree } from "../internal/kill-tree.js";
import type { SdkWorkerEvent, SdkWorkerSession } from "../internal/sdk-worker-api.js";
import { fakeLaunchContext } from "../testing/adapter-fixture.js";
import {
  createTempDirTracker,
  openRealSession,
  waitFor,
} from "../testing/liveness-child-fixtures.spec.js";
import { buildSdkWorkerArtifact } from "../testing/sdk-worker-artifact.spec.js";

let artifact: Awaited<ReturnType<typeof buildSdkWorkerArtifact>>;
beforeAll(async () => {
  artifact = await buildSdkWorkerArtifact();
}, 45_000);
afterAll(() => artifact?.dispose());

const tempDirs = createTempDirTracker();
const spawned: ChildProcess[] = [];
const closedProcs = new WeakSet<ChildProcess>();

function mockDynamicImport() {
  vi.spyOn(globalThis, "Function").mockImplementationOnce(function () {
    return (url: string) => import(url);
  } as unknown as FunctionConstructor);
}

function trackChild(proc: ChildProcess): ChildProcess {
  proc.once("close", () => { closedProcs.add(proc); });
  spawned.push(proc);
  return proc;
}

function makeFakeProcess(pid: number | undefined = 42_100): {
  proc: SpawnedProcessHandle & EventEmitter;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => true);
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin: new PassThrough(),
    pid,
    exitCode: null,
    signalCode: null,
    kill,
  }) as unknown as SpawnedProcessHandle & EventEmitter;
  return { proc, stdout, stderr, kill };
}

function startLoopbackOpenCodeServer(options: {
  v2?: boolean;
  failLive503?: boolean;
  failDurableAfterFirst?: boolean;
  stallLiveHeaders?: boolean;
  onSseOpen?: (kind: "live" | "durable", res: ServerResponse) => void;
}) {
  const liveResponses: ServerResponse[] = [];
  const durableResponses: ServerResponse[] = [];
  let liveOpened = 0;
  let liveClosed = 0;
  let durableOpened = 0;
  let durableClosed = 0;
  let durableCount = 0;
  const requiredPaths = options.v2
    ? [
        "/api/session", "/api/session/active", "/api/session/{sessionID}",
        "/api/session/{sessionID}/prompt", "/api/session/{sessionID}/inbox",
        "/api/session/{sessionID}/message", "/api/session/{sessionID}/message/{messageID}",
        "/api/session/{sessionID}/interrupt", "/api/session/{sessionID}/model",
        "/api/session/{sessionID}/permission", "/api/session/{sessionID}/permission/{requestID}/reply",
        "/api/event",
      ]
    : DEFAULT_REQUIRED_API_PATHS;
  const pathsDoc = Object.fromEntries(requiredPaths.map((p) => [p, { get: {} }]));
  const writeJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/global/health") {
      return writeJson(res, 200, { healthy: true });
    }
    if (url.pathname === "/api/info") {
      return writeJson(res, 200, { version: "2.0.1", pid: process.pid });
    }
    if (url.pathname === "/doc" || url.pathname === "/openapi.json") {
      return writeJson(res, 200, { paths: pathsDoc });
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      return writeJson(res, 200, { data: { id: "ses_se_1" } });
    }
    if (url.pathname === "/api/session/ses_se_1/history") {
      return writeJson(res, 200, { data: [], hasMore: false });
    }
    if (url.pathname === "/api/session/ses_se_1/message") {
      return writeJson(res, 200, { data: [], cursor: {} });
    }
    if (url.pathname === "/api/session/ses_se_1/permission") {
      return writeJson(res, 200, { data: [] });
    }
    if (url.pathname === "/api/session/active") {
      return writeJson(res, 200, { data: { ses_se_1: { status: "running" } } });
    }
    if (req.method === "POST" && url.pathname === "/api/session/ses_se_1/prompt") {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk.toString(); });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { id: string; delivery: string };
        return writeJson(res, 200, {
          data: options.v2
            ? { id: parsed.id, sessionID: "ses_se_1", type: "user", delivery: parsed.delivery }
            : { id: parsed.id, sessionID: "ses_se_1", delivery: parsed.delivery, admittedSeq: 1 },
        });
      });
      return;
    }
    if (url.pathname === "/api/event") {
      if (options.failLive503) return writeJson(res, 503, { error: "unavailable" });
      if (options.stallLiveHeaders) {
        liveResponses.push(res);
        return;
      }
      liveOpened += 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write('data: {"type":"server.connected","data":{}}\n\n');
      liveResponses.push(res);
      res.on("close", () => { liveClosed += 1; });
      options.onSseOpen?.("live", res);
      return;
    }
    if (url.pathname === "/api/session/ses_se_1/event") {
      durableCount += 1;
      if (options.failDurableAfterFirst && durableCount >= 2) {
        return writeJson(res, 503, { error: "durable unavailable" });
      }
      durableOpened += 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": connected\n\n");
      durableResponses.push(res);
      res.on("close", () => { durableClosed += 1; });
      options.onSseOpen?.("durable", res);
      return;
    }
    writeJson(res, 404, { error: "not found" });
  });
  return {
    server,
    async listen(): Promise<number> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP port");
      return address.port;
    },
    disconnectAllDurable() {
      for (const res of durableResponses.splice(0)) res.end();
    },
    stats: () => ({ liveOpened, liveClosed, durableOpened, durableClosed }),
    async close() {
      for (const res of [...liveResponses, ...durableResponses]) {
        try { res.destroy(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeDummyChildFactory(): {
  factory: OpenCodeServiceProcessFactory;
  procs: ChildProcess[];
} {
  const procs: ChildProcess[] = [];
  return {
    procs,
    factory: {
      spawnService: async () => {
        const proc = trackChild(spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 60_000)"],
          { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] },
        ));
        procs.push(proc);
        return { process: proc };
      },
    },
  };
}

function writeCopilotDisconnectSdk(dir: string, mode: "conn-close" | "conn-error" | "client-event" | "state-poll") {
  const sdkPath = join(dir, `copilot-sdk-${mode}.mjs`);
  const lines = [
    'import { existsSync, unlinkSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `const dir = ${JSON.stringify(dir)};`,
    `const mode = ${JSON.stringify(mode)};`,
    'export const approveAll = () => true;',
    'export const RuntimeConnection = { forStdio: (opts) => opts };',
    'export class CopilotClient {',
    '  constructor() {',
    '    this.state = "connected";',
    '    this.handlers = new Map();',
    '    this.closeCbs = [];',
    '    this.errorCbs = [];',
    '    if (mode === "conn-close" || mode === "conn-error") {',
    '      this.connection = {',
    '        onClose: (cb) => { this.closeCbs.push(cb); return { dispose: () => { this.disposed = true; } }; },',
    '        onError: (cb) => { this.errorCbs.push(cb); return () => { this.errUnsub = true; }; },',
    '      };',
    '    }',
    '    if (mode === "client-event") {',
    '      this.on = (ev, fn) => {',
    '        const list = this.handlers.get(ev) || [];',
    '        list.push(fn);',
    '        this.handlers.set(ev, list);',
    '      };',
    '      this.off = (ev, fn) => {',
    '        const list = this.handlers.get(ev) || [];',
    '        this.handlers.set(ev, list.filter((f) => f !== fn));',
    '      };',
    '    }',
    '    if (mode === "state-poll") {',
    '      this.getState = () => this.state;',
    '    }',
    '  }',
    '  async start() {',
    '    this.timer = setInterval(() => {',
    '      const trigger = join(dir, "trigger-drop");',
    '      if (!existsSync(trigger)) return;',
    '      unlinkSync(trigger);',
    '      if (mode === "conn-close") for (const cb of this.closeCbs) cb();',
    '      else if (mode === "conn-error") for (const cb of this.errorCbs) cb([new Error("stdio broken")]);',
    '      else if (mode === "client-event") {',
    '        for (const fn of this.handlers.get("stateChange") || []) fn("disconnected");',
    '      } else if (mode === "state-poll") {',
    '        this.state = "error";',
    '      }',
    '    }, 15);',
    '  }',
    '  async stop() { clearInterval(this.timer); writeFileSync(join(dir, "stopped"), "1"); }',
    '  async createSession() {',
    '    let listener = null;',
    '    return {',
    '      sessionId: "cop-se-1",',
    '      on(fn) { listener = fn; },',
    '      async send({ prompt }) {',
    '        const id = "m-1";',
    '        listener?.({ type: "user.message", data: { messageId: id } });',
    '        if (prompt === "complete-now") {',
    '          listener?.({ type: "assistant.message_delta", data: { deltaContent: "ok" } });',
    '          listener?.({ type: "session.idle", data: {} });',
    '        }',
    '        return id;',
    '      },',
    '      async abort() {},',
    '      async disconnect() {},',
    '    };',
    '  }',
    '}',
  ];
  writeFileSync(sdkPath, `${lines.join("\n")}\n`, "utf8");
  return sdkPath;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(spawned.splice(0).map(async (proc) => {
    if (!proc.pid || closedProcs.has(proc)) return;
    const waitClosed = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      proc.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      await killProcessTree(proc.pid, { graceMs: 0 });
    } catch {
      try { proc.kill("SIGKILL"); } catch { /* already dead */ }
    }
    await waitClosed;
  }));
  tempDirs.cleanup();
});

describe("Surface E -- OpenCode, SDK workers, Copilot, Pi, Cursor SDK", () => {
  it(
    "E-P0-2 + R2-P2-3: OpenCodeServiceLane absorbs spawn error, preserves ENOENT, and rejects pid <= 1",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep02-");
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown) => uncaught.push(err);
      process.on("uncaughtException", onUncaught);
      try {
        // 1. Real missing binary -> preserves classified ENOENT (retryable: false) without uncaught crash
        const lane = new OpenCodeServiceLane(
          {
            spawnService: async (ctx) => ({
              process: trackChild(spawn(join(dir, "missing-opencode-bin"), [], {
                cwd: ctx.workingDirectory,
                stdio: ["pipe", "pipe", "pipe"],
              })),
            }),
          },
          fakeLaunchContext("opencode", dir),
          { allocatePort: async () => 43_999, portAttempts: 1 },
        );
        let caught: unknown;
        try {
          await lane.start({ text: "hi" });
        } catch (err) {
          caught = err;
        }
        expect(getSpawnFailureDetails(caught)).toMatchObject({ errno: "ENOENT" });

        // 2. pid === 1 and pid === undefined (no error) -> rejects & absorbs late error event
        for (const badPid of [1, undefined]) {
          const fake = makeFakeProcess(42_100);
          Object.defineProperty(fake.proc, "pid", { value: badPid, configurable: true });
          const badLane = new OpenCodeServiceLane(
            { spawnService: async () => ({ process: fake.proc }) },
            fakeLaunchContext("opencode", dir),
            { allocatePort: async () => 43_998, portAttempts: 1 },
          );
          await expect(badLane.start({ text: "hi" })).rejects.toThrow("did not expose a process id");
          fake.proc.emit("error", new Error("late error"));
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(uncaught).toEqual([]);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    },
  );

  it(
    "E-P0-3: OpenCodeServiceLane & OpenCodeV2ServiceLane time out waitForLiveStreamReady & waitForAllStreamsReady",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep03-");

      // 1. Live stream persistent 503 on OpenCodeServiceLane.start() times out cleanly
      const srv1 = startLoopbackOpenCodeServer({ failLive503: true });
      const port1 = await srv1.listen();
      try {
        const { factory } = makeDummyChildFactory();
        const lane = new OpenCodeServiceLane(factory, fakeLaunchContext("opencode", dir), {
          allocatePort: async () => port1,
          portAttempts: 1,
          reconnectDelayMs: 15,
          streamReadyTimeoutMs: 150,
        });
        await expect(lane.start({ text: "hi" })).rejects.toThrow("did not become ready before the deadline");
      } finally {
        await srv1.close();
      }

      // 2. Live stream stalled headers on OpenCodeV2ServiceLane.start() times out cleanly
      const srv2 = startLoopbackOpenCodeServer({ v2: true, stallLiveHeaders: true });
      const port2 = await srv2.listen();
      try {
        const { factory } = makeDummyChildFactory();
        const lane = new OpenCodeV2ServiceLane(factory, fakeLaunchContext("opencode", dir), {
          allocatePort: async () => port2,
          portAttempts: 1,
          requestTimeoutMs: 80,
          reconnectDelayMs: 15,
          streamReadyTimeoutMs: 150,
        });
        await expect(lane.start({ text: "hi" })).rejects.toThrow("did not become ready before the deadline");
      } finally {
        await srv2.close();
      }

      // 3. Durable stream persistent 503 on post-gap send() times out waitForAllStreamsReady
      const srv3 = startLoopbackOpenCodeServer({ failDurableAfterFirst: true });
      const port3 = await srv3.listen();
      try {
        const { factory } = makeDummyChildFactory();
        const lane = new OpenCodeServiceLane(factory, fakeLaunchContext("opencode", dir), {
          allocatePort: async () => port3,
          portAttempts: 1,
          reconnectDelayMs: 15,
          streamReadyTimeoutMs: 150,
        });
        const reconnects: unknown[] = [];
        lane.on("runtime_event", (ev) => {
          if (ev.kind === "runtime_metric" && ev.name === "sse_reconnect") reconnects.push(ev);
        });
        lane.on("error", () => {});
        await expect(lane.start({ text: "root", terminalOwner: "msg_root" }))
          .resolves.toMatchObject({ ok: true, acceptedAs: "prompt" });
        await waitFor(() => expect(srv3.stats().durableOpened).toBeGreaterThanOrEqual(1));
        srv3.disconnectAllDurable();
        await waitFor(() => expect(reconnects.length).toBeGreaterThanOrEqual(1));
        await expect(lane.send({ text: "steer", mode: "busy" }))
          .rejects.toThrow("did not recover before the deadline");
        await lane.stop({ reason: "test", forceAfterMs: 0 });
      } finally {
        await srv3.close();
      }
    },
  );

  it(
    "E-P1-1 (OpenCode): all 5 fire-and-forget stop() paths absorb killProcessTree rejections",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep11-");
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      try {
        const makeStartedLane = async (v2 = false) => {
          const srv = startLoopbackOpenCodeServer({ v2 });
          const port = await srv.listen();
          const { factory, procs } = makeDummyChildFactory();
          const LaneCtor = v2 ? OpenCodeV2ServiceLane : OpenCodeServiceLane;
          const lane = new LaneCtor(
            factory,
            fakeLaunchContext("opencode", dir),
            { allocatePort: async () => port, portAttempts: 1, reconnectDelayMs: 20 },
          );
          lane.on("error", () => {});
          await lane.start({ text: "root", terminalOwner: "msg_root" });
          return { srv, proc: procs[0]!, lane };
        };

        // 1. service-lane.ts protocolFailure -> void this.stop(...).catch()
        const c1 = await makeStartedLane(false);
        vi.spyOn(c1.lane, "stop").mockRejectedValue(new Error("kill fail 1"));
        (c1.lane as unknown as { protocolFailure(msg: string): void }).protocolFailure("bad proto");
        await c1.srv.close();

        // 2. service-process.ts handleActiveProcessError -> void host.stop(...).catch()
        const c2 = await makeStartedLane(false);
        vi.spyOn(c2.lane, "stop").mockRejectedValue(new Error("kill fail 2"));
        c2.proc.emit("error", new Error("active crash"));
        await c2.srv.close();

        // 3. service-process.ts failPidIdentity -> void host.stop(...).catch()
        const c3 = await makeStartedLane(false);
        vi.spyOn(c3.lane, "stop").mockRejectedValue(new Error("kill fail 3"));
        const c3OrigPid = c3.proc.pid;
        Object.defineProperty(c3.proc, "pid", { value: (c3OrigPid ?? 100) + 1, configurable: true });
        try {
          await expect(c3.lane.send({ text: "after-pid-change", mode: "busy" }))
            .resolves.toMatchObject({ ok: false, reason: "closed" });
        } finally {
          Object.defineProperty(c3.proc, "pid", { value: c3OrigPid, configurable: true });
        }
        await c3.srv.close();

        // 4. service-turn-coordinator.ts interruptActiveRoot -> void host.stop(...).catch()
        const c4 = await makeStartedLane(false);
        vi.spyOn(c4.lane, "stop").mockRejectedValue(new Error("kill fail 4"));
        await expect(c4.lane.interrupt({ requestId: "i4" })).rejects.toThrow(OpenCodeHttpError);
        await c4.srv.close();

        // 5. v2-service-lane.ts interrupt -> void this.stop(...).catch()
        const c5 = await makeStartedLane(true);
        vi.spyOn(c5.lane, "stop").mockRejectedValue(new Error("kill fail 5"));
        await expect(c5.lane.interrupt({ requestId: "i5" })).rejects.toThrow(OpenCodeHttpError);
        await c5.srv.close();

        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(rejections).toEqual([]);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    },
  );

  it(
    "E-P1-2: sdkWorkerMain awaits in-flight session.close() across concurrent close RPC + EOF/SIGTERM",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep12-");
      const markerPath = join(dir, "closed-cleanly.txt");
      const modulePath = join(dir, "slow-close-sdk.mjs");
      writeFileSync(modulePath, [
        'import { writeFileSync } from "node:fs";',
        'export const closeSession = async (marker) => {',
        '  await new Promise((resolve) => setTimeout(resolve, 120));',
        '  writeFileSync(marker, "done", "utf8");',
        '};',
      ].join("\n"), "utf8");

      const lane = new artifact.SdkWorkerLane(
        async (init) => {
          const load = new Function("s", "return import(s)") as (s: string) => Promise<{
            closeSession: (marker: string) => Promise<void>;
          }>;
          const mod = await load(init.moduleUrl);
          return {
            sessionId: "slow-close-s1",
            async send() { return { ok: true, acceptedAs: "prompt", receipt: "r1" }; },
            async interrupt() { return false; },
            async close() { await mod.closeSession(init.storageDir!); },
          };
        },
        { modulePath, cwd: dir, storageDir: markerPath, config: {} },
        process.env,
      );
      try {
        await expect(lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
        const child = (lane as unknown as { child: ChildProcess }).child;
        const exited = new Promise<number | null>((resolve) => {
          child.once("exit", (code) => resolve(code));
        });
        // Trigger close RPC + stdin EOF (+ SIGTERM on POSIX) simultaneously!
        child.stdin!.write(`${JSON.stringify({ id: 99, method: "close", params: {} })}\n`);
        child.stdin!.end();
        if (process.platform !== "win32") child.kill("SIGTERM");
        await exited;
        expect(existsSync(markerPath)).toBe(true);
        expect(readFileSync(markerPath, "utf8")).toBe("done");
      } finally {
        await lane.stop({ reason: "test", forceAfterMs: 200 });
      }
      // Also exercise sdkWorkerMain() in-process so concurrent close() memoization
      // and all RPC / EOF / signal paths stay verified and covered in the parent runner.
      const runInProcessWorker = async (
        mode: "probe" | "session",
      ): Promise<{ frames: unknown[]; exits: Array<number | undefined>; closedCount: number }> => {
        const lineBus = new EventEmitter();
        let linesClosed = false;
        const fakeRl = Object.assign(lineBus, {
          close: () => {
            if (linesClosed) return;
            linesClosed = true;
            lineBus.emit("close");
          },
        });
        const origStdoutWrite = process.stdout.write;
        const frames: unknown[] = [];
        const exits: Array<number | undefined> = [];
        const sigHandlers = new Map<string, () => void>();
        let closedCount = 0;
        let releaseClose!: () => void;
        const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
        const fnSpy = vi.spyOn(globalThis, "Function").mockImplementationOnce(function () {
          return async () => ({ createInterface: () => fakeRl });
        } as unknown as FunctionConstructor);
        const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          exits.push(code);
          return undefined as never;
        }) as never);
        const onSpy = vi.spyOn(process, "on").mockImplementation(((ev: string, fn: () => void) => {
          if (ev === "SIGTERM" || ev === "SIGINT") sigHandlers.set(ev, fn);
          return process;
        }) as never);
        process.stdout.write = ((chunk: string | Uint8Array) => {
          const text = String(chunk).trim();
          if (text) frames.push(JSON.parse(text));
          return true;
        }) as typeof process.stdout.write;
        try {
          const { sdkWorkerMain } = await import("../internal/sdk-worker-api.js");
          await sdkWorkerMain(async (_init, emit) => {
            if (mode === "probe") return { status: "healthy" };
            emit({ kind: "internal_progress", source: "test", itemType: "open" });
            return {
              sessionId: "inproc-s1",
              async send() { return { ok: true, acceptedAs: "prompt", receipt: "r1" }; },
              async interrupt() { return true; },
              async close() {
                closedCount += 1;
                await closeGate;
              },
            };
          });
          if (mode === "probe") {
            const probeOpen = { id: 1, method: "open", params: { probe: { includeModels: false } } };
            lineBus.emit("line", JSON.stringify(probeOpen));
            await waitFor(() => expect(frames).toContainEqual({ id: 1, result: { status: "healthy" } }));
            lineBus.emit("line", JSON.stringify({ id: 2, method: "send", params: {} }));
            await waitFor(() => expect(frames).toContainEqual(
              expect.objectContaining({ id: 2, error: expect.objectContaining({ code: "sdk_request_failed" }) }),
            ));
            lineBus.emit("line", "x".repeat(8 * 1024 * 1024 + 8));
            await waitFor(() => expect(exits.length).toBeGreaterThanOrEqual(1));
            process.exitCode = undefined;
            return { frames, exits, closedCount };
          }
          lineBus.emit("line", JSON.stringify({ id: 1, method: "open", params: {} }));
          await waitFor(() => expect(frames).toContainEqual({ id: 1, result: { sessionId: "inproc-s1" } }));
          lineBus.emit("line", JSON.stringify({ id: 2, method: "open", params: {} }));
          lineBus.emit("line", JSON.stringify({ id: 3, method: "send", params: { text: "hi", mode: "idle" } }));
          lineBus.emit("line", JSON.stringify({ id: 4, method: "interrupt", params: {} }));
          lineBus.emit("line", JSON.stringify({ id: 5, method: "unknown", params: {} }));
          await waitFor(() => expect(frames.some((f) => (f as { id?: number }).id === 5)).toBe(true));
          // Concurrent close RPC + lines close + SIGTERM must all await the single closePromise
          lineBus.emit("line", JSON.stringify({ id: 6, method: "close", params: {} }));
          fakeRl.close();
          sigHandlers.get("SIGTERM")?.();
          await new Promise((resolve) => setTimeout(resolve, 25));
          expect(exits).toEqual([]);
          expect(closedCount).toBe(1);
          releaseClose();
          await waitFor(() => expect(exits.length).toBeGreaterThanOrEqual(2));
          expect(frames).toContainEqual({ id: 6, result: null });
          lineBus.emit("line", "{bad-json");
          await new Promise((resolve) => setTimeout(resolve, 10));
          process.exitCode = undefined;
          return { frames, exits, closedCount };
        } finally {
          process.stdout.write = origStdoutWrite;
          fnSpy.mockRestore();
          exitSpy.mockRestore();
          onSpy.mockRestore();
        }
      };
      await runInProcessWorker("probe");
      const sessionRun = await runInProcessWorker("session");
      expect(sessionRun.closedCount).toBe(1);
    },
  );

  it(
    "E-P1-3: copilotWorker detects mid-turn CopilotClient disconnects and recovers cleanly",
    { timeout: 45_000 },
    async () => {
      // Representative real-subprocess SdkWorkerLane disconnect via compiled worker artifact
      const subprocDir = tempDirs.make("alook-se-ep13-conn-close-");
      const subprocSdk = writeCopilotDisconnectSdk(subprocDir, "conn-close");
      const adapter = new artifact.OptionalSdkDriver(
        "copilot",
        "@github/copilot-sdk",
        artifact.copilotWorker,
        () => ({ entry: subprocSdk, version: "1.0.0" }),
      );
      const opened = await openRealSession("copilot", { model: { kind: "default" } }, subprocDir, {
        adapterOverride: adapter,
      });
      expect(await opened.session.start({ id: "cop-1", kind: "user", text: "hold" }))
        .toMatchObject({ status: "accepted" });
      writeFileSync(join(subprocDir, "trigger-drop"), "1");
      const closed = await opened.session.closed;
      await opened.collecting;
      expect(closed.outcome).toBe("crashed");
      expect(opened.session.snapshot().state).toBe("closed");

      // Also verify in-process clean close unsubscribes monitors without emitting worker_error
      const dir = tempDirs.make("alook-se-ep13-inproc-");
      const sdkPath = writeCopilotDisconnectSdk(dir, "conn-close");
      const events: SdkWorkerEvent[] = [];
      mockDynamicImport();
      const session = await copilotWorker(
        { moduleUrl: pathToFileURL(sdkPath).href, cwd: dir, config: {} },
        (e) => events.push(e),
      ) as SdkWorkerSession;
      await session.send({ text: "complete-now", mode: "idle", terminalOwner: "cop:ok" });
      await session.close();
      expect(events.some((e) => e.kind === "worker_error")).toBe(false);

      // And verify all 4 disconnect modes in-process for complete branch/line coverage
      for (const mode of ["conn-close", "conn-error", "client-event", "state-poll"] as const) {
        const subDir = tempDirs.make(`alook-se-ep13-in-${mode}-`);
        const subSdk = writeCopilotDisconnectSdk(subDir, mode);
        const subEvents: SdkWorkerEvent[] = [];
        mockDynamicImport();
        const subSession = await copilotWorker(
          { moduleUrl: pathToFileURL(subSdk).href, cwd: subDir, config: {} },
          (e) => subEvents.push(e),
        ) as SdkWorkerSession;
        writeFileSync(join(subDir, "trigger-drop"), "1");
        await waitFor(() => expect(
          subEvents.some((e) => e.kind === "worker_error" && e.code === "copilot_connection_closed"),
        ).toBe(true));
        await subSession.close();
      }
      // Verify fluent client.on() returning `this` with dispose() never calls client.dispose(),
      // throwing cleanups do not block client.stop(), and startup monitor failure closes client.
      const guardDir = tempDirs.make("alook-se-ep13-guard-");
      const guardSdk = join(guardDir, "copilot-guard.mjs");
      writeFileSync(guardSdk, [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const dir = ${JSON.stringify(guardDir)};`,
        'export const approveAll = () => true;',
        'export const RuntimeConnection = { forStdio: (opts) => opts };',
        'export class CopilotClient {',
        '  constructor() {',
        '    this.connection = {',
        '      onClose: () => {',
        '        if (existsSync(join(dir, "throw-on"))) throw new Error("onClose failed");',
        '        return () => {};',
        '      },',
        '    };',
        '  }',
        '  on(_ev, _fn) { return this; }',
        '  off() { throw new Error("off boom"); }',
        '  dispose() { writeFileSync(join(dir, "disposed"), "bad"); }',
        '  async start() {}',
        '  async stop() { writeFileSync(join(dir, "stopped"), "ok"); }',
        '  async createSession() {',
        '    return { sessionId: "g1", on() {}, async send() { return "m1"; },',
        '      async abort() {}, async disconnect() {} };',
        '  }',
        '}',
      ].join("\n"), "utf8");
      mockDynamicImport();
      const guardSession = await copilotWorker(
        { moduleUrl: pathToFileURL(guardSdk).href, cwd: guardDir, config: {} },
        () => {},
      ) as SdkWorkerSession;
      await guardSession.close();
      expect(existsSync(join(guardDir, "disposed"))).toBe(false);
      expect(existsSync(join(guardDir, "stopped"))).toBe(true);

      // Startup monitorConnection() throw closes client cleanly without leaking
      writeFileSync(join(guardDir, "throw-on"), "1");
      mockDynamicImport();
      await expect(
        copilotWorker({ moduleUrl: pathToFileURL(guardSdk).href, cwd: guardDir, config: {} }, () => {}),
      ).rejects.toThrow("onClose failed");
    },
  );

  it(
    "E-P1-5 (OpenCode): bounds runaway stdout line and flushes trailing newline-less line on EOF",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep15-oc-");
      const srv = startLoopbackOpenCodeServer({});
      const port = await srv.listen();
      const rawLines: string[] = [];
      const stdoutScript = join(dir, "opencode-stdout.mjs");
      writeFileSync(stdoutScript, [
        'import { existsSync } from "node:fs";',
        'import { join } from "node:path";',
        `const trigger = join(${JSON.stringify(dir)}, "emit-now");`,
        'const timer = setInterval(() => {',
        '  if (!existsSync(trigger)) return;',
        '  clearInterval(timer);',
        '  const chunk = "a".repeat(1024 * 1024);',
        '  for (let i = 0; i < 9; i++) process.stdout.write(chunk);',
        '  process.stdout.write("still-overflow-no-nl");',
        '  setTimeout(() => {',
        '    process.stdout.write("tail-discarded\\nfinal-opencode-line");',
        '    process.stdout.end();',
        '  }, 10);',
        '}, 15);',
      ].join("\n"), "utf8");
      try {
        const lane = new OpenCodeServiceLane(
          {
            spawnService: async () => ({
              process: trackChild(spawn(process.execPath, [stdoutScript], {
                cwd: dir,
                stdio: ["pipe", "pipe", "pipe"],
              })),
            }),
          },
          fakeLaunchContext("opencode", dir),
          {
            allocatePort: async () => port,
            portAttempts: 1,
            onRawStdoutLine: (line) => rawLines.push(line),
          },
        );
        await lane.start({ text: "root", terminalOwner: "msg_root" });
        writeFileSync(join(dir, "emit-now"), "1");
        await waitFor(() => expect(rawLines).toEqual(["final-opencode-line"]));
        await lane.stop({ reason: "test", forceAfterMs: 0 });
      } finally {
        await srv.close();
      }
    },
  );

  it(
    "E-P2-2: OpenCodeServiceLane cancels SSE response bodies on post-open errors and reconnects",
    { timeout: 15_000 },
    async () => {
      const makeHostWithStreams = (kind: "durable" | "live") => {
        let stopping = false;
        let opens = 0;
        const cancels: number[] = [];
        const signals: AbortSignal[] = [];
        const proc = makeFakeProcess(46_001).proc;
        const identity: ServiceIdentity = { generation: 1, process: proc, pid: 46_001 };
        const host: StreamLoopHost = {
          events: new EventEmitter(),
          streamState: createServiceStreamState(),
          reconnectDelayMs: 5,
          isStopping: () => stopping,
          isIdentity: () => true,
          getSessionId: () => "ses_se_22",
          getLastDurableSeq: () => 0,
          setDurableGap: () => {},
          getPermissionEventType: () => "permission.v2.asked",
          getPermissionReply: () => ({ reply: "once" }),
          openStream: async (_path, lifecycle) => {
            opens += 1;
            const idx = opens;
            signals.push(lifecycle.signal);
            const stream = new ReadableStream({
              cancel() { cancels.push(idx); },
            });
            return new Response(stream, { status: 200 });
          },
          catchUpHistory: async () => {
            if (kind === "durable" && opens === 1) throw new OpenCodeHttpError(503, "history");
          },
          recoverPendingPermissions: async () => {
            if (kind === "live" && opens === 1) throw new OpenCodeHttpError(503, "permissions");
          },
          consumeSse: async () => {
            if (opens === 2) stopping = true;
          },
          handleDurableEvent: async () => 0,
          handleLiveEvent: async () => {},
          fetchJsonWithTimeout: async () => ({ response: new Response(null, { status: 200 }), body: {} }),
          requestNoContent: async () => {},
          replyPermission: async () => {},
          scheduleEvaluation: () => {},
          diagnostic: () => {},
          protocolFailure: () => {},
        };
        return { host, identity, cancels, signals, getOpens: () => opens };
      };

      for (const kind of ["durable", "live"] as const) {
        const ctx = makeHostWithStreams(kind);
        await (kind === "durable"
          ? runDurableStreamLoop(ctx.host, ctx.identity)
          : runLiveStreamLoop(ctx.host, ctx.identity));
        expect(ctx.getOpens()).toBe(2);
        expect(ctx.signals[0]?.aborted).toBe(true);
        expect(ctx.cancels).toContain(1);
      }

      // Also verify consumeSseStream releases/cancels reader on consumer throw
      let canceled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
        },
        cancel() { canceled = true; },
      });
      await expect(
        consumeSseStream(new Response(body), () => false, async () => {
          throw new Error("consumer boom");
        }),
      ).rejects.toThrow("consumer boom");
      expect(canceled).toBe(true);

      // Real loopback HTTP+SSE server confirms liveClosed & durableClosed sockets close on abort
      const srv = startLoopbackOpenCodeServer({});
      const port = await srv.listen();
      try {
        const base = `http://127.0.0.1:${port}`;
        for (const [kind, path] of [["live", "/api/event"], ["durable", "/api/session/ses_se_1/event"]] as const) {
          const ctx = makeHostWithStreams(kind);
          const origOpen = ctx.host.openStream;
          ctx.host.openStream = async (p, lifecycle, op) => {
            const placeholder = await origOpen(p, lifecycle, op);
            void placeholder.body?.cancel().catch(() => {});
            return fetch(`${base}${path}`, { signal: lifecycle.signal });
          };
          await (kind === "durable"
            ? runDurableStreamLoop(ctx.host, ctx.identity)
            : runLiveStreamLoop(ctx.host, ctx.identity));
        }
        await waitFor(() => {
          expect(srv.stats().liveClosed).toBeGreaterThanOrEqual(1);
          expect(srv.stats().durableClosed).toBeGreaterThanOrEqual(1);
        });
      } finally {
        await srv.close();
      }
    },
  );

  it(
    "E-P2-3: SdkLane.stop(), cursor-sdk worker close(), and PiDriver dispose() always clean up",
    async () => {
      // 1. SdkLane.stop() calls dispose() even when abort() throws
      const dispose = vi.fn(async () => {});
      const abort = vi.fn(async () => { throw new Error("abort boom"); });
      const sdkLane = new SdkLane({
        isStreaming: true,
        prompt: async () => {},
        steer: async () => {},
        abort,
        dispose,
      }, "sdk-se-1");
      await expect(sdkLane.stop()).rejects.toThrow("abort boom");
      expect(dispose).toHaveBeenCalledOnce();

      // 2. cursor-sdk worker close() calls agent.close() even when active.cancel() throws
      const dir = tempDirs.make("alook-se-ep23-");
      const closedFile = join(dir, "agent-closed.txt");
      const cursorSdkPath = join(dir, "cursor-cancel-throw.mjs");
      writeFileSync(cursorSdkPath, [
        'import { writeFileSync } from "node:fs";',
        `const closedFile = ${JSON.stringify(closedFile)};`,
        'export class JsonlLocalAgentStore {}',
        'export const Cursor = { models: { list: async () => [] } };',
        'export const Agent = {',
        '  async create() {',
        '    return {',
        '      agentId: "cs-se-1",',
        '      async send() {',
        '        return {',
        '          id: "run-1",',
        '          wait: () => new Promise(() => {}),',
        '          cancel: async () => { throw new Error("cancel boom"); },',
        '        };',
        '      },',
        '      async close() { writeFileSync(closedFile, "closed"); },',
        '    };',
        '  },',
        '  async resume() { throw new Error("unused"); },',
        '};',
      ].join("\n"), "utf8");
      vi.spyOn(globalThis, "Function").mockImplementationOnce(function () {
        return (url: string) => import(url);
      } as unknown as FunctionConstructor);
      const cursorSession = await cursorSdkWorker(
        { moduleUrl: pathToFileURL(cursorSdkPath).href, cwd: dir, config: { model: "m1" } },
        () => {},
      ) as SdkWorkerSession;
      await cursorSession.send({ text: "hi", mode: "idle", terminalOwner: "cs:1" });
      await expect(cursorSession.close()).rejects.toThrow("cancel boom");
      expect(existsSync(closedFile)).toBe(true);

      // 3. PiDriver invokes session.subscribe() unsubscribe on stop()/dispose()
      const unsubscribe = vi.fn(() => { throw new Error("unsub boom"); });
      const piDispose = vi.fn();
      const piDriver = new PiDriver(
        () => ({
          buildSpawnEnv: async () => ({}),
          createAgentSession: async () => ({
            sessionId: "pi-se-1",
            session: {
              isStreaming: false,
              prompt: async () => {},
              steer: async () => {},
              abort: async () => {},
              dispose: piDispose,
              subscribe: () => unsubscribe,
            },
          }),
        }) as never,
      );
      const piLane = await piDriver.openLane(fakeLaunchContext("pi", dir));
      await expect(piLane.stop()).rejects.toThrow("unsub boom");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(piDispose).toHaveBeenCalledOnce();
    },
  );
});

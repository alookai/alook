import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgyAcpLane } from "../adapters/agy/acp-lane.js";
import { AgyDriver } from "../adapters/agy/index.js";
import { copilotWorker } from "../adapters/copilot/worker.js";
import { CursorAcpLane } from "../adapters/cursor/acp-lane.js";
import { CursorDriver } from "../adapters/cursor/index.js";
import { DevinAcpLane } from "../adapters/devin/acp-lane.js";
import {
  createServiceStreamState,
  waitForAllStreamsReady,
  waitForLiveStreamReady,
} from "../adapters/opencode/service-streams.js";
import type {
  RuntimeLaneEventMap,
  SpawnedProcessHandle,
  VendorSessionHandle,
} from "../internal/adapter.js";
import { killProcessTree } from "../internal/kill-tree.js";
import type { SdkWorkerEvent } from "../internal/sdk-worker-api.js";
import { stopSpawnedProcess } from "../internal/stop-process.js";
import { Utf8LineFramer } from "../internal/utf8-lines.js";
import { fakeLaunchContext } from "../testing/adapter-fixture.js";
import {
  createTempDirTracker,
  openRealSession,
  waitFor,
} from "../testing/liveness-child-fixtures.spec.js";
import { buildSdkWorkerArtifact } from "../testing/sdk-worker-artifact.spec.js";
import { ProcessLane, type ProcessAdapterPrimitives } from "./process-host.js";
import { SdkLane } from "./sdk-host.js";

let artifact: Awaited<ReturnType<typeof buildSdkWorkerArtifact>>;
beforeAll(async () => {
  artifact = await buildSdkWorkerArtifact();
}, 45_000);
afterAll(() => artifact?.dispose());

const tempDirs = createTempDirTracker();
const spawned: ChildProcess[] = [];
const closedProcs = new WeakSet<ChildProcess>();

function trackChild(proc: ChildProcess): ChildProcess {
  proc.once("close", () => { closedProcs.add(proc); });
  spawned.push(proc);
  return proc;
}

function makeFakeProcess(pid: number | undefined = undefined): {
  proc: SpawnedProcessHandle & EventEmitter;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const kill = vi.fn(() => true);
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin,
    pid,
    exitCode: null,
    signalCode: null,
    kill,
  }) as unknown as SpawnedProcessHandle & EventEmitter;
  return { proc, stdout, stderr, stdin, kill };
}

function wireMockAcpResponder(fake: ReturnType<typeof makeFakeProcess>, holdPrompt = true): {
  promptIds: number[];
} {
  const promptIds: number[] = [];
  let buf = "";
  fake.stdin.on("data", (chunk) => {
    buf += chunk.toString();
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          fake.stdout.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "Antigravity ACP Server", version: "1.5.17" },
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, list: {} },
              },
              authMethods: [{ id: "cursor_login" }],
            },
          })}\n`);
        } else if (
          msg.method === "authenticate"
          || msg.method === "session/set_mode"
          || msg.method === "session/set_config_option"
        ) {
          fake.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
        } else if (msg.method === "session/new") {
          fake.stdout.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "acp-r2-1",
              configOptions: [],
              modes: { currentModeId: "bypass", availableModes: [{ id: "bypass", name: "Bypass" }] },
            },
          })}\n`);
        } else if (msg.method === "session/prompt" && typeof msg.id === "number") {
          promptIds.push(msg.id);
          if (!holdPrompt) {
            fake.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            }));
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });
  return { promptIds };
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

describe("Surface E Round 2 -- liveness, framing, SdkWorkerLane, ACP write, and SSOT PID safety", () => {
  it(
    "R2-P1-2: ProcessLane and AcpLaneBase await stdout flush before exit settlement",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p12-");

      // 1. ProcessLane post-start: exit fires 10ms before non-newline-terminated turn_end
      const f1 = makeFakeProcess();
      const events1: string[] = [];
      const lane1 = new ProcessLane({
        id: "claude",
        execution: {
          lifetime: "session",
          transport: { kind: "stdio_ndjson", protocol: "claude.stream-json.v1" },
          wakeStart: "immediate",
          terminalOwnership: "vendor_message",
        },
        currentSessionId: null,
        spawn: async () => ({ process: f1.proc }),
        normalizeLine: (line) => {
          const parsed = JSON.parse(line) as { kind: string };
          if (parsed.kind === "turn_end") {
            return [{ kind: "turn_end", sessionId: "s1", turnOwner: "own-1", outcome: "success" }];
          }
          return [];
        },
        encodeMessage: (text) => text,
        interrupt: async () => false,
      }, fakeLaunchContext("claude", dir));
      lane1.on("runtime_event", (ev) => { events1.push(`event:${ev.kind}`); });
      lane1.on("exit", () => { events1.push("exit"); });
      await expect(lane1.start({ text: "hi", terminalOwner: "own-1" }))
        .resolves.toMatchObject({ ok: true, receipt: "own-1" });
      f1.stdout.write(JSON.stringify({ kind: "turn_end" }));
      f1.proc.emit("exit", 0, null);
      setImmediate(() => { f1.stdout.end(); });
      await waitFor(() => expect(events1).toEqual(["event:turn_end", "exit"]));

      // 2. ProcessLane pre-start: exit fires 10ms before non-newline-terminated reset_required
      const f2 = makeFakeProcess();
      const lane2 = new ProcessLane({
        id: "codex-cli",
        execution: {
          lifetime: "session",
          transport: { kind: "stdio_rpc", protocol: "codex.app-server.v1" },
          wakeStart: "immediate",
          terminalOwnership: "transport_request",
        },
        currentSessionId: null,
        spawn: async () => ({ process: f2.proc }),
        normalizeLine: (line) => {
          const parsed = JSON.parse(line) as { code: string };
          return [{ kind: "error", code: parsed.code, message: "session missing" }];
        },
        encodeMessage: () => null,
        interrupt: async () => false,
      }, fakeLaunchContext("codex-cli", dir));
      const p2 = lane2.start({ text: "hi" });
      await waitFor(() => expect(f2.proc.listenerCount("exit")).toBeGreaterThan(0));
      f2.stderr.end();
      f2.stdout.write(JSON.stringify({ code: "reset_required" }));
      f2.proc.emit("exit", 1, null);
      setImmediate(() => { f2.stdout.end(); });
      await expect(p2).resolves.toMatchObject({ ok: false, reason: "reset_required" });

      // 3. AcpLaneBase: exit fires 10ms before non-newline-terminated session/prompt response
      const f3 = makeFakeProcess();
      const { promptIds } = wireMockAcpResponder(f3, true);
      const acpEvents: string[] = [];
      const acpLane = new DevinAcpLane(
        { spawn: async () => ({ process: f3.proc }) },
        fakeLaunchContext("devin", dir),
      );
      acpLane.on("runtime_event", (ev) => {
        if (ev.kind === "turn_end") acpEvents.push(`turn_end:${ev.outcome}`);
      });
      acpLane.on("exit", () => { acpEvents.push("exit"); });
      await expect(acpLane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
      await waitFor(() => expect(promptIds).toHaveLength(1));
      f3.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: promptIds[0],
        result: { stopReason: "end_turn" },
      }));
      f3.proc.emit("exit", 0, null);
      setImmediate(() => { f3.stdout.end(); });
      await waitFor(() => expect(acpEvents).toEqual(["turn_end:success", "exit"]));
    },
  );

  it(
    "R2-P1-3: Utf8LineFramer checks per-line limit; ProcessLane & AcpLaneBase latch overflow and guard error",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p13-");

      // 1. Utf8LineFramer per-line boundary (60 buffered + "aaaa\nbbbb\n" fits 64-byte line cap)
      const framer = new Utf8LineFramer(64);
      expect(framer.write("a".repeat(60))).toEqual([]);
      expect(framer.write("aaaa\nbbbb\n")).toEqual(["a".repeat(64), "bbbb"]);
      expect(framer.write("c".repeat(60))).toEqual([]);
      expect(() => framer.write("ccccc\ndddd\n")).toThrow("byte limit");
      expect(() => framer.write(`ok\n${"z".repeat(65)}`)).toThrow("byte limit");

      // 2. ProcessLane latches stdoutFailed: error once, runtime_exit, chunk 2 never parsed
      const pf = makeFakeProcess();
      const parsedLines: string[] = [];
      const pErrors: unknown[] = [];
      const pExits: RuntimeLaneEventMap["exit"][] = [];
      const pLane = new ProcessLane({
        id: "claude",
        execution: {
          lifetime: "session",
          transport: { kind: "stdio_ndjson", protocol: "claude.stream-json.v1" },
          wakeStart: "immediate",
          terminalOwnership: "vendor_message",
        },
        currentSessionId: null,
        spawn: async () => ({ process: pf.proc }),
        normalizeLine: (line) => {
          parsedLines.push(line);
          return [];
        },
        encodeMessage: (text) => text,
        interrupt: async () => false,
      }, fakeLaunchContext("claude", dir), { maxStdoutLineBytes: 64 });
      pLane.on("error", (err) => pErrors.push(err));
      pLane.on("exit", (info) => pExits.push(info));
      await expect(pLane.start({ text: "hi", terminalOwner: "own-1" })).resolves.toMatchObject({ ok: true });
      pf.stdout.write("a".repeat(80));
      pf.stdout.write('{"type":"result"}\n');
      pf.stdout.end();
      await waitFor(() => expect(pExits).toHaveLength(1));
      expect(pErrors).toHaveLength(1);
      expect(pExits[0]?.reason).toBe("runtime_exit");
      expect(parsedLines).toEqual([]);

      // 3. AcpLaneBase latches stdoutFailed, emits runtime_exit, and never throws with 0 error listeners
      const af = makeFakeProcess();
      wireMockAcpResponder(af, true);
      const acpRawLines: string[] = [];
      const acpErrors: unknown[] = [];
      const acpExits: RuntimeLaneEventMap["exit"][] = [];
      const aLane = new DevinAcpLane(
        { spawn: async () => ({ process: af.proc }) },
        fakeLaunchContext("devin", dir),
        { maxStdoutLineBytes: 512, onRawStdoutLine: (line) => acpRawLines.push(line) },
      );
      aLane.on("error", (err) => acpErrors.push(err));
      aLane.on("exit", (info) => acpExits.push(info));
      await expect(aLane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
      const beforeLines = acpRawLines.length;
      af.stdout.write("x".repeat(600));
      af.stdout.write('{"jsonrpc":"2.0","method":"session/update"}\n');
      af.stdout.end();
      await waitFor(() => expect(acpExits).toHaveLength(1));
      expect(acpErrors).toHaveLength(1);
      expect(acpExits[0]?.reason).toBe("runtime_exit");
      expect(acpRawLines).toHaveLength(beforeLines);

      // 4. AcpLaneBase protocolFailure with ZERO error listeners must not throw ERR_UNHANDLED_ERROR,
      //    and pre-activation multi-line malformed chunk must emit "error" at most once.
      const afNoListener = makeFakeProcess();
      wireMockAcpResponder(afNoListener, true);
      const aLaneQuiet = new DevinAcpLane(
        { spawn: async () => ({ process: afNoListener.proc }) },
        fakeLaunchContext("devin", dir),
      );
      await expect(aLaneQuiet.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
      expect(() => afNoListener.stdout.write("not-json\n")).not.toThrow();

      const afBanner = makeFakeProcess();
      const bannerErrors: unknown[] = [];
      const aLaneBanner = new DevinAcpLane(
        { spawn: async () => ({ process: afBanner.proc }) },
        fakeLaunchContext("devin", dir),
      );
      aLaneBanner.on("error", (err) => bannerErrors.push(err));
      const bannerStart = aLaneBanner.start({ text: "hi" });
      await waitFor(() => expect(afBanner.stdout.listenerCount("data")).toBeGreaterThan(0));
      afBanner.stdout.write("banner1\nbanner2\n");
      await expect(bannerStart).rejects.toThrow();
      expect(bannerErrors).toHaveLength(1);
    },
  );

  it(
    "R2-P1-5 + P1-3: SdkWorkerLane handles mid-turn errors, pre-start exit, protocolFailure, and EOF flush",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p15-");

      // 1. Pre-start worker exits 1 during open -> failed_to_start (never hijacked into crashed)
      const crashSdk = join(dir, "crash-open-sdk.mjs");
      writeFileSync(crashSdk, [
        "export const approveAll = () => true;",
        "export const RuntimeConnection = { forStdio: (o) => o };",
        "export class CopilotClient {",
        "  async start() { process.exit(1); }",
        "  async stop() {}",
        "}",
      ].join("\n"), "utf8");
      const crashDriver = new artifact.OptionalSdkDriver(
        "copilot",
        "@github/copilot-sdk",
        artifact.copilotWorker,
        () => ({ entry: crashSdk, version: "1.0.0" }),
      );
      const sCrash = await openRealSession("copilot", { model: { kind: "default" } }, dir, {
        adapterOverride: crashDriver as never,
      });
      await expect(sCrash.session.start({ id: "w-pre", kind: "user", text: "hi" }))
        .resolves.toMatchObject({ status: "rejected" });
      const cCrash = await sCrash.session.closed;
      await sCrash.collecting;
      expect(cCrash.outcome).toBe("failed_to_start");
      expect(sCrash.session.snapshot().diagnostics.metrics.resumeOutcome).toBe("not_requested");

      // 2. Real worker subprocess: mid-turn child.stdin EPIPE resolves session.closed as crashed
      const holdSdk = join(dir, "hold-sdk.mjs");
      writeFileSync(holdSdk, [
        "export const approveAll = () => true;",
        "export const RuntimeConnection = { forStdio: (o) => o };",
        "export class CopilotClient {",
        "  async start() {}",
        "  async stop() {}",
        "  async createSession() {",
        "    let listener = null;",
        "    return {",
        '      sessionId: "cop-r2-1",',
        "      on(fn) { listener = fn; },",
        "      async send() {",
        '        listener?.({ type: "user.message", data: { messageId: "m1" } });',
        '        return "m1";',
        "      },",
        "      async abort() {},",
        "      async disconnect() {},",
        "    };",
        "  }",
        "}",
      ].join("\n"), "utf8");
      const holdDriver = new artifact.OptionalSdkDriver(
        "copilot",
        "@github/copilot-sdk",
        artifact.copilotWorker,
        () => ({ entry: holdSdk, version: "1.0.0" }),
      );
      let capturedLane: unknown;
      const origOpen = holdDriver.openLane.bind(holdDriver);
      vi.spyOn(holdDriver, "openLane").mockImplementation(async (ctx) => {
        const lane = await origOpen(ctx);
        capturedLane = lane;
        return lane;
      });
      const sEpipe = await openRealSession("copilot", { model: { kind: "default" } }, dir, {
        adapterOverride: holdDriver as never,
      });
      await expect(sEpipe.session.start({ id: "w-epipe", kind: "user", text: "hold" }))
        .resolves.toMatchObject({ status: "accepted" });
      const workerChild = (capturedLane as { child: ChildProcess }).child;
      trackChild(workerChild);
      workerChild.stdin!.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const cEpipe = await sEpipe.session.closed;
      await sEpipe.collecting;
      expect(cEpipe.outcome).toBe("crashed");
    },
  );

  it(
    "R2-P1-5 (subprocess): compiled SdkWorkerLane emits runtime_exit on worker_error, sync throw, and child error",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p15u-");
      const protoSdk = join(dir, "proto-sdk.mjs");
      writeFileSync(protoSdk, [
        "export const approveAll = () => true;",
        "export const RuntimeConnection = { forStdio: (o) => o };",
        "export class CopilotClient {",
        "  async start() {}",
        "  async stop() {}",
        "  async createSession() {",
        "    let listener = null;",
        "    return {",
        '      sessionId: "cop-u1",',
        "      on(fn) { listener = fn; },",
        "      async send() {",
        '        listener?.({ type: "user.message", data: { messageId: "m1" } });',
        '        return "m1";',
        "      },",
        "      async abort() {},",
        "      async disconnect() {},",
        "    };",
        "  }",
        "}",
      ].join("\n"), "utf8");

      // 1. worker_error triggers protocolFailure with exit reason === "runtime_exit"
      const lane1 = new artifact.SdkWorkerLane(artifact.copilotWorker, {
        modulePath: protoSdk,
        cwd: dir,
        config: {},
      }, process.env);
      const exits1: RuntimeLaneEventMap["exit"][] = [];
      lane1.on("exit", (info) => exits1.push(info));
      await expect(lane1.start({ text: "hi", terminalOwner: "t1" })).resolves.toMatchObject({ ok: true });
      const child1 = (lane1 as unknown as { child: ChildProcess }).child;
      trackChild(child1);
      child1.stdout!.emit("data", `${JSON.stringify({
        event: { kind: "worker_error", message: "copilot_connection_closed" },
      })}\n`);
      await waitFor(() => expect(exits1).toHaveLength(1));
      expect(exits1[0]?.reason).toBe("runtime_exit");

      // 2. sync stdin.write throw on active SdkWorkerLane fails closed with runtime_exit
      const lane2 = new artifact.SdkWorkerLane(artifact.copilotWorker, {
        modulePath: protoSdk,
        cwd: dir,
        config: {},
      }, process.env);
      const exits2: RuntimeLaneEventMap["exit"][] = [];
      lane2.on("exit", (info) => exits2.push(info));
      await expect(lane2.start({ text: "hi", terminalOwner: "t2" })).resolves.toMatchObject({ ok: true });
      const child2 = (lane2 as unknown as { child: ChildProcess }).child;
      trackChild(child2);
      vi.spyOn(child2.stdin!, "write").mockImplementation(() => {
        throw Object.assign(new Error("sync EPIPE"), { code: "EPIPE" });
      });
      await expect(lane2.interrupt()).rejects.toThrow("sync EPIPE");
      await waitFor(() => expect(exits2).toHaveLength(1));
      expect(exits2[0]?.reason).toBe("runtime_exit");

      // 3. mid-turn child "error" event fails closed with runtime_exit
      const lane3 = new artifact.SdkWorkerLane(artifact.copilotWorker, {
        modulePath: protoSdk,
        cwd: dir,
        config: {},
      }, process.env);
      const exits3: RuntimeLaneEventMap["exit"][] = [];
      lane3.on("exit", (info) => exits3.push(info));
      await expect(lane3.start({ text: "hi", terminalOwner: "t3" })).resolves.toMatchObject({ ok: true });
      const child3 = (lane3 as unknown as { child: ChildProcess }).child;
      trackChild(child3);
      child3.emit("error", new Error("child EIO"));
      await waitFor(() => expect(exits3).toHaveLength(1));
      expect(exits3[0]?.reason).toBe("runtime_exit");
    },
  );

  it(
    "R2-P1-6: AcpLaneBase & AgyAcpLane fail closed on destroyed stdin during mid-turn steer or interrupt",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p16-");

      // 1. CursorAcpLane: destroy stdin (no error event!) during held turn, then steer -> crashed
      const cf = makeFakeProcess();
      wireMockAcpResponder(cf, true);
      const cursorDriver = new CursorDriver();
      vi.spyOn(cursorDriver, "openLane").mockImplementation(async (ctx) => new CursorAcpLane(
        { spawn: async () => ({ process: cf.proc }) },
        ctx,
      ));
      const sCursor = await openRealSession("cursor", { model: { kind: "default" } }, dir, {
        adapterOverride: cursorDriver,
      });
      await expect(sCursor.session.start({ id: "cur-1", kind: "user", text: "hold" }))
        .resolves.toMatchObject({ status: "accepted" });
      cf.stdin.destroy();
      await sCursor.session.send({ id: "cur-steer", kind: "user", text: "steer" });
      const cCursor = await sCursor.session.closed;
      await sCursor.collecting;
      expect(cCursor.outcome).toBe("crashed");

      // 2. CursorAcpLane: destroy stdin (no error event!) during held turn, then interrupt -> crashed
      const cf2 = makeFakeProcess();
      wireMockAcpResponder(cf2, true);
      const cursorDriver2 = new CursorDriver();
      vi.spyOn(cursorDriver2, "openLane").mockImplementation(async (ctx) => new CursorAcpLane(
        { spawn: async () => ({ process: cf2.proc }) },
        ctx,
      ));
      const sInt = await openRealSession("cursor", { model: { kind: "default" } }, dir, {
        adapterOverride: cursorDriver2,
      });
      await expect(sInt.session.start({ id: "cur-2", kind: "user", text: "hold" }))
        .resolves.toMatchObject({ status: "accepted" });
      cf2.stdin.destroy();
      await sInt.session.interrupt({ requestId: "int-1", reason: "cancel" });
      const cInt = await sInt.session.closed;
      await sInt.collecting;
      expect(cInt.outcome).toBe("crashed");

      // 3. AgyAcpLane: destroy stdin (no error event!) during held turn, then steer -> crashed
      const af = makeFakeProcess();
      wireMockAcpResponder(af, true);
      const agyDriver = new AgyDriver();
      vi.spyOn(agyDriver, "openLane").mockImplementation(async (ctx) => new AgyAcpLane(
        { spawn: async () => ({ process: af.proc, stateHome: dir, appDataDir: dir }) },
        ctx,
        {
          executionReader: {
            checkpoint: async () => ({ index: -1, executionId: null, lastStepIndex: -1 }),
            terminal: async () => ({ outcome: "success" }),
          },
          activityReader: {
            activity: async () => "unknown",
            close: () => {},
          },
        },
      ));
      const sAgy = await openRealSession("agy", { model: { kind: "default" } }, dir, {
        adapterOverride: agyDriver,
      });
      await expect(sAgy.session.start({ id: "agy-1", kind: "user", text: "hold" }))
        .resolves.toMatchObject({ status: "accepted" });
      af.stdin.destroy();
      await sAgy.session.send({ id: "agy-steer", kind: "user", text: "steer" });
      const cAgy = await sAgy.session.closed;
      await sAgy.collecting;
      expect(cAgy.outcome).toBe("crashed");
    },
  );

  it(
    "P1-5: stopSpawnedProcess never invokes ChildProcess.kill() when pid === undefined",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p15-pid-");
      const missingProc = trackChild(spawn(join(dir, "nonexistent-binary-r2"), [], {
        cwd: dir,
        stdio: ["pipe", "pipe", "pipe"],
      }));
      missingProc.on("error", () => {});
      expect(missingProc.pid).toBeUndefined();
      const killSpy = vi.spyOn(missingProc, "kill");
      await stopSpawnedProcess(missingProc, { graceMs: 0 });
      expect(killSpy).not.toHaveBeenCalled();

      // Non-ChildProcess fake handle with pid === undefined still receives kill("SIGTERM")
      const fake = makeFakeProcess(undefined);
      await stopSpawnedProcess(fake.proc, { graceMs: 0 });
      expect(fake.kill).toHaveBeenCalledWith("SIGTERM");
    },
  );

  it(
    "R2-P2-2: SdkLane.stop() latches stopped so waitForStreamingToClear never prompts after dispose",
    { timeout: 15_000 },
    async () => {
      let streaming = true;
      const promptSpy = vi.fn(async () => {});
      const disposeSpy = vi.fn(async () => { streaming = false; });
      const handle: VendorSessionHandle = {
        get isStreaming() { return streaming; },
        prompt: promptSpy,
        steer: vi.fn(async () => {}),
        abort: vi.fn(async () => { streaming = false; }),
        dispose: disposeSpy,
      };
      const lane = new SdkLane(handle, "sdk-r2-1");
      await expect(lane.send({ text: "after-stop", mode: "idle" })).resolves.toMatchObject({ ok: true });
      await lane.stop();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).not.toHaveBeenCalled();
      await expect(lane.send({ text: "late", mode: "idle" })).resolves.toMatchObject({ ok: false, reason: "closed" });
      await expect(lane.interrupt()).resolves.toBe(false);
    },
  );

  it(
    "R2-P2-3: copilotWorker absorbs throwing speculative client.on() and getState() and still detects drop",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p23-");
      const sdkPath = join(dir, "copilot-throwing-on.mjs");
      writeFileSync(sdkPath, [
        "export const approveAll = () => true;",
        "export const RuntimeConnection = { forStdio: (o) => o };",
        "export class CopilotClient {",
        "  constructor() { this.polls = 0; }",
        "  on(ev, _fn) { throw new Error('unsupported event ' + ev); }",
        "  getState() { this.polls += 1; if (this.polls === 1) throw new Error('transient'); return 'disconnected'; }",
        "  async start() {}",
        "  async stop() {}",
        "  async createSession() {",
        "    return {",
        '      sessionId: "cop-r2-p23",',
        "      on() {},",
        '      async send() { return "m-1"; },',
        "      async abort() {},",
        "      async disconnect() {},",
        "    };",
        "  }",
        "}",
      ].join("\n"), "utf8");
      const emitted: SdkWorkerEvent[] = [];
      vi.spyOn(globalThis, "Function").mockImplementationOnce(function () {
        return (url: string) => import(url);
      } as unknown as FunctionConstructor);
      const session = await copilotWorker(
        { moduleUrl: pathToFileURL(sdkPath).href, cwd: dir, config: {} },
        (ev) => emitted.push(ev),
      );
      expect("send" in session).toBe(true);
      await waitFor(() => expect(emitted).toContainEqual(expect.objectContaining({
        kind: "worker_error",
        code: "copilot_connection_closed",
      })));
      if ("close" in session) await session.close();

      // Also verify raceWithDeadline immediate-expiry branch attaches .catch() with zero unhandledRejection
      const rejections: unknown[] = [];
      const onRej = (r: unknown) => rejections.push(r);
      process.on("unhandledRejection", onRej);
      try {
        const state = createServiceStreamState();
        await expect(waitForLiveStreamReady(state, () => false, -10))
          .rejects.toThrow("did not become ready");
        await expect(waitForAllStreamsReady(state, () => false, () => true, -10))
          .rejects.toThrow("did not recover");
        state.liveGate.reject(new Error("stopped"));
        state.durableGate.reject(new Error("stopped"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(rejections).toEqual([]);
      } finally {
        process.off("unhandledRejection", onRej);
      }
    },
  );

  it(
    "P2-4: ProcessLane handles pre-microtask stdin EPIPE when terminalOwner is pre-bound",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-r2-p24-");

      // Case 1: stdin EPIPE fires in the exact microtask after attachProcess + admitPrompt bind terminalOwner
      const f1 = makeFakeProcess();
      const exits1: RuntimeLaneEventMap["exit"][] = [];
      const driver1: ProcessAdapterPrimitives<"claude", unknown> = {
        id: "claude",
        execution: {
          lifetime: "session",
          transport: { kind: "stdio_ndjson", protocol: "claude.stream-json.v1" },
          wakeStart: "immediate",
          terminalOwnership: "vendor_message",
        },
        currentSessionId: null,
        spawn: async () => {
          f1.stdin.once("newListener", (ev) => {
            if (ev === "error") {
              queueMicrotask(() => queueMicrotask(() => {
                f1.stdin.emit("error", Object.assign(new Error("pre-microtask EPIPE"), { code: "EPIPE" }));
              }));
            }
          });
          return { process: f1.proc };
        },
        normalizeLine: () => [],
        encodeMessage: (text) => text,
        interrupt: async () => false,
      };
      const lane1 = new ProcessLane(driver1, fakeLaunchContext("claude", dir));
      lane1.on("exit", (info) => exits1.push(info));
      await expect(lane1.start({ text: "hi", terminalOwner: "pre-own-1" })).resolves.toMatchObject({ ok: true });
      await waitFor(() => expect(exits1).toHaveLength(1));
      expect(exits1[0]?.reason).toBe("runtime_exit");

      // Case 2: non-authoritative ProcessLane also sets initialStartComplete synchronously before microtask EPIPE
      const f2 = makeFakeProcess();
      const exits2: RuntimeLaneEventMap["exit"][] = [];
      const lane2 = new ProcessLane({
        ...driver1,
        execution: {
          lifetime: "session",
          transport: { kind: "stdio_ndjson", protocol: "claude.stream-json.v1" },
          wakeStart: "immediate",
          terminalOwnership: "lane_generation",
        },
        spawn: async () => {
          f2.stdin.once("newListener", (ev) => {
            if (ev === "error") {
              queueMicrotask(() => queueMicrotask(() => {
                f2.stdin.emit("error", Object.assign(new Error("pre-microtask EPIPE 2"), { code: "EPIPE" }));
              }));
            }
          });
          return { process: f2.proc };
        },
      }, fakeLaunchContext("claude", dir));
      lane2.on("exit", (info) => exits2.push(info));
      await expect(lane2.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
      await waitFor(() => expect(exits2).toHaveLength(1));
      expect(exits2[0]?.reason).toBe("runtime_exit");
    },
  );
});

import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDriver } from "../adapters/claude/index.js";
import { CodexDriver } from "../adapters/codex/index.js";
import { DevinAcpLane } from "../adapters/devin/acp-lane.js";
import { DevinDriver } from "../adapters/devin/index.js";
import type { AdapterLaunchContext, BackendConfig, SpawnedProcessHandle } from "../internal/adapter.js";
import { killProcessTree, spawnAgentProcess } from "../internal/kill-tree.js";
import { Utf8LineFramer } from "../internal/utf8-lines.js";
import {
  WINDOWS_JOB_ENV_CHUNK_PREFIX,
  WINDOWS_JOB_ENV_COUNT_ENV,
  WINDOWS_JOB_PAYLOAD_ENV,
  WINDOWS_JOB_RUNNER,
  WINDOWS_JOB_STDIN_PIPE_ENV,
  WINDOWS_RUNNER_SPAWN_ERROR_PREFIX,
} from "../internal/windows-job-supervisor.js";
import { fakeLaunchContext } from "../testing/adapter-fixture.js";
import {
  completedTurns,
  createTempDirTracker,
  openRealSession,
  waitFor,
  writeCodexCliFixture,
} from "../testing/liveness-child-fixtures.spec.js";
import { ProcessLane, type ProcessAdapterPrimitives } from "./process-host.js";

const tempDirs = createTempDirTracker();
const spawned: ChildProcess[] = [];
const closedProcs = new WeakSet<ChildProcess>();

function trackChild(proc: ChildProcess): ChildProcess {
  proc.once("close", () => { closedProcs.add(proc); });
  spawned.push(proc);
  return proc;
}

function makeFakeProcess(): {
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
    pid: undefined,
    exitCode: null,
    signalCode: null,
    kill,
  }) as unknown as SpawnedProcessHandle & EventEmitter;
  return { proc, stdout, stderr, stdin, kill };
}

function makeClaudeProcessFixture(dir: string): string {
  const scriptPath = join(dir, "claude-surface-e.mjs");
  const lines = [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let initialized = false;',
    'let activeUuid = null;',
    'let mode = process.env.FIXTURE_MODE || "normal";',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.type !== "user") return;',
    '  const text = msg.message?.content?.[0]?.text || "";',
    '  if (!initialized) {',
    '    initialized = true;',
    '    emit({ type: "system", subtype: "init", session_id: "claude-se-1" });',
    '  }',
    '  if (!activeUuid) {',
    '    activeUuid = msg.uuid;',
    '    emit({ type: "user", uuid: msg.uuid, message: msg.message });',
    '    if (text === "hold-turn") return;',
    '    if (mode === "eof-no-newline") {',
    '      process.stdout.write(JSON.stringify({ type: "result", subtype: "success",',
    '        user_message_uuid: msg.uuid, session_id: "claude-se-1", result: "eof-ok" }));',
    '      process.exit(0);',
    '    }',
    '    if (mode === "oversized-line") {',
    '      process.stdout.write("x".repeat(256 * 1024));',
    '      return;',
    '    }',
    '    emit({ type: "assistant", message: { content: [{ type: "text", text: "ok:" + text }] } });',
    '    emit({ type: "result", subtype: "success", user_message_uuid: msg.uuid,',
    '      session_id: "claude-se-1", result: "ok:" + text });',
    '    activeUuid = null;',
    '    return;',
    '  }',
    '  emit({ type: "user", uuid: msg.uuid, message: msg.message });',
    '  emit({ type: "result", subtype: "success", user_message_uuid: activeUuid,',
    '    session_id: "claude-se-1", result: "done" });',
    '  activeUuid = null;',
    '});',
  ];
  writeFileSync(scriptPath, `${lines.join("\n")}\n`, "utf8");
  return scriptPath;
}

function makeAcpChildScript(dir: string, behavior: "hold" | "eof-no-newline" | "oversized"): string {
  const scriptPath = join(dir, `acp-${behavior}.mjs`);
  const lines = [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'rl.on("line", (line) => {',
    '  const req = JSON.parse(line);',
    '  if (req.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1,',
    '      agentCapabilities: { loadSession: true } } });',
    '  } else if (req.method === "session/new") {',
    '    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-se-1",',
    '      modes: { currentModeId: "bypass", availableModes: [{ id: "bypass", name: "Bypass" }] } } });',
    '  } else if (req.method === "session/prompt") {',
    `    const mode = ${JSON.stringify(behavior)};`,
    '    if (mode === "hold") {',
    '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-se-1",',
    '        update: { sessionUpdate: "plan" } } });',
    '    } else if (mode === "eof-no-newline") {',
    '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-se-1",',
    '        update: { sessionUpdate: "agent_message_chunk",',
    '          content: { type: "text", text: "tail-frame" } } } });',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id,',
    '        result: { stopReason: "end_turn" } }));',
    '      process.exit(0);',
    '    } else if (mode === "oversized") {',
    '      const chunk = "a".repeat(64 * 1024);',
    '      for (let i = 0; i < 140; i++) process.stdout.write(chunk);',
    '    }',
    '  }',
    '});',
  ];
  writeFileSync(scriptPath, `${lines.join("\n")}\n`, "utf8");
  return scriptPath;
}

function makeDevinNodeDriver(scriptPath: string): DevinDriver {
  const driver = new DevinDriver();
  vi.spyOn(driver, "openLane").mockImplementation(async (ctx, opts) => new DevinAcpLane(
    {
      spawn: async (launchCtx) => ({
        process: trackChild(spawnAgentProcess(process.execPath, [scriptPath], {
          cwd: launchCtx.workingDirectory,
          env: process.env,
          shell: false,
        })),
      }),
    },
    ctx,
    { onRawStdoutLine: opts?.onRawStdoutLine },
  ));
  return driver;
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

describe("Surface E -- ProcessLane, ClaudeDriver, AcpLaneBase, Windows supervisor, CodexDriver", () => {
  it(
    "E-P0-1: async spawn ENOENT and post-start process error settle Claude LogicalAgentSession cleanly",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep01-");
      const missingBin = join(dir, "definitely-missing-claude-binary");
      const missingDriver = new ClaudeDriver();
      vi.spyOn(missingDriver, "spawn").mockImplementation(async (ctx) => ({
        process: trackChild(spawn(missingBin, [], {
          cwd: ctx.workingDirectory,
          stdio: ["pipe", "pipe", "pipe"],
        })),
      }));
      const failed = await openRealSession("claude", { model: { kind: "default" } }, dir, {
        adapterOverride: missingDriver,
      });
      const receipt = await failed.session.start({ id: "cmd-enoent", kind: "user", text: "hi" });
      const closed = await failed.session.closed;
      await failed.collecting;
      expect(receipt).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "enoent", retryable: false, details: { errno: "ENOENT" } },
      });
      expect(closed).toMatchObject({
        outcome: "failed_to_start",
        error: { code: "enoent", retryable: false },
      });

      // Post-start async proc error (e.g. fake ChildProcess emitting error after admission)
      const fake = makeFakeProcess();
      const postErrDriver = new ClaudeDriver();
      vi.spyOn(postErrDriver, "spawn").mockResolvedValue({ process: fake.proc });
      const postErr = await openRealSession("claude", { model: { kind: "default" } }, dir, {
        adapterOverride: postErrDriver,
      });
      const accepted = await postErr.session.start({ id: "cmd-post-err", kind: "user", text: "hi" });
      expect(accepted).toMatchObject({ status: "accepted" });
      fake.proc.emit("error", Object.assign(new Error("late EACCES"), { code: "EACCES" }));
      const postClosed = await postErr.session.closed;
      await postErr.collecting;
      expect(postClosed.outcome).toBe("crashed");
      expect(fake.kill).toHaveBeenCalled();

      // Recovery: a subsequent session with a real working Claude fixture delivers cleanly.
      const script = makeClaudeProcessFixture(dir);
      const okDriver = new ClaudeDriver();
      vi.spyOn(okDriver, "spawn").mockImplementation(async (ctx) => {
        const proc = trackChild(spawn(process.execPath, [script], {
          cwd: ctx.workingDirectory,
          stdio: ["pipe", "pipe", "pipe"],
        }));
        const msg = JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: ctx.prompt }] },
          uuid: (okDriver as unknown as {
            turnProtocol: { rootInputUuid(inputs?: unknown): string };
          }).turnProtocol.rootInputUuid(ctx.inputs),
        });
        proc.stdin!.write(`${msg}\n`);
        return { process: proc };
      });
      const recovered = await openRealSession("claude", { model: { kind: "default" } }, dir, {
        adapterOverride: okDriver,
      });
      try {
        expect(await recovered.session.start({ id: "cmd-ok", kind: "user", text: "hello" }))
          .toMatchObject({ status: "accepted" });
        await waitFor(() => expect(completedTurns(recovered.events)).toHaveLength(1));
        expect(recovered.session.snapshot().state).toBe("idle");
      } finally {
        await recovered.session.stop({ reason: "shutdown", forceAfterMs: 200 });
        await recovered.collecting;
      }
    },
  );

  it(
    "E-P0-4: WINDOWS_JOB_RUNNER destroys named-pipe stdin on sync & async target spawn failure",
    { timeout: 15_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep04-");
      const runRunnerCase = async (payload: Record<string, unknown>) => {
        const endpoint = process.platform === "win32"
          ? `\\\\.\\pipe\\alook-se-ep04-${process.pid}-${randomUUID()}`
          : join(dir, `pipe-${randomUUID()}.sock`);
        const sockets: Socket[] = [];
        const server = createServer((socket) => {
          sockets.push(socket);
          socket.on("error", () => {});
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(endpoint, () => resolve());
        });
        try {
          const envChunk = Buffer.from(JSON.stringify({ PATH: process.env.PATH ?? "" })).toString("base64");
          const runner = trackChild(spawn(process.execPath, ["-e", WINDOWS_JOB_RUNNER], {
            cwd: dir,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              PATH: process.env.PATH,
              [WINDOWS_JOB_PAYLOAD_ENV]: Buffer.from(JSON.stringify(payload)).toString("base64"),
              [WINDOWS_JOB_STDIN_PIPE_ENV]: endpoint,
              [WINDOWS_JOB_ENV_COUNT_ENV]: "1",
              [`${WINDOWS_JOB_ENV_CHUNK_PREFIX}0`]: envChunk,
            },
          }));
          let stderr = "";
          runner.stderr!.on("data", (chunk) => { stderr += chunk.toString(); });
          const exitCode = await new Promise<number | null>((resolve) => {
            runner.once("exit", (code) => resolve(code));
          });
          return { exitCode, stderr };
        } finally {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      };

      // Async ENOENT target spawn failure while server keeps pipe open
      const asyncResult = await runRunnerCase({
        command: join(dir, "missing-target-binary"),
        args: [],
        cwd: dir,
        shell: false,
      });
      expect(asyncResult.exitCode).toBe(1);
      expect(asyncResult.stderr).toContain(WINDOWS_RUNNER_SPAWN_ERROR_PREFIX);
      expect(asyncResult.stderr).toContain('"errno":"ENOENT"');

      // Synchronous spawn throw (NUL byte in command) while server keeps pipe open
      const syncResult = await runRunnerCase({
        command: "bad\0command",
        args: [],
        cwd: dir,
        shell: false,
      });
      expect(syncResult.exitCode).toBe(1);
      expect(syncResult.stderr).toContain(WINDOWS_RUNNER_SPAWN_ERROR_PREFIX);
    },
  );

  it(
    "E-P0-5: AcpLaneBase post-activation stdin EPIPE terminates active prompt and recovers",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep05-");
      const holdScript = makeAcpChildScript(dir, "hold");
      let childProc: SpawnedProcessHandle | undefined;
      const driver = new DevinDriver();
      vi.spyOn(driver, "openLane").mockImplementation(async (ctx, opts) => new DevinAcpLane(
        {
          spawn: async (launchCtx) => {
            const proc = trackChild(spawnAgentProcess(process.execPath, [holdScript], {
              cwd: launchCtx.workingDirectory,
              env: process.env,
              shell: false,
            }));
            childProc = proc;
            return { process: proc };
          },
        },
        ctx,
        { onRawStdoutLine: opts?.onRawStdoutLine },
      ));

      const opened = await openRealSession("devin", { model: { kind: "default" } }, dir, {
        adapterOverride: driver,
      });
      const started = await opened.session.start({ id: "acp-1", kind: "user", text: "hold" });
      expect(started, JSON.stringify(started)).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(
        opened.events.some((e) => e.type === "internal_progress"),
      ).toBe(true));

      // Inject post-activation EPIPE on stdin while session/prompt is still in flight.
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      (childProc!.stdin as unknown as EventEmitter).emit("error", epipe);

      const closed = await opened.session.closed;
      await opened.collecting;
      expect(closed.outcome).toBe("crashed");
      expect(opened.session.snapshot().state).toBe("closed");

      // Subsequent session succeeds cleanly.
      const okScript = makeAcpChildScript(dir, "eof-no-newline");
      const recovered = await openRealSession("devin", { model: { kind: "default" } }, dir, {
        adapterOverride: makeDevinNodeDriver(okScript),
      });
      expect(await recovered.session.start({ id: "acp-2", kind: "user", text: "next" }))
        .toMatchObject({ status: "accepted" });
      await waitFor(() => expect(completedTurns(recovered.events)).toHaveLength(1));
      await recovered.session.stop({ reason: "shutdown", forceAfterMs: 200 });
      await recovered.collecting;
    },
  );

  it(
    "E-P0-6: ProcessLane + ClaudeDriver steer stdin sync throw and async EPIPE tear down lane",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep06-");
      const script = makeClaudeProcessFixture(dir);
      const startHeldClaude = async () => {
        let procRef!: ChildProcess;
        const driver = new ClaudeDriver();
        vi.spyOn(driver, "spawn").mockImplementation(async (ctx) => {
          const proc = trackChild(spawn(process.execPath, [script], {
            cwd: ctx.workingDirectory,
            stdio: ["pipe", "pipe", "pipe"],
          }));
          procRef = proc;
          const msg = JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "text", text: ctx.prompt }] },
            uuid: (driver as unknown as {
              turnProtocol: { rootInputUuid(inputs?: unknown): string };
            }).turnProtocol.rootInputUuid(ctx.inputs),
          });
          proc.stdin!.write(`${msg}\n`);
          return { process: proc };
        });
        const opened = await openRealSession("claude", { model: { kind: "default" } }, dir, {
          adapterOverride: driver,
        });
        expect(await opened.session.start({ id: "u1", kind: "user", text: "hold-turn" }))
          .toMatchObject({ status: "accepted" });
        await waitFor(() => expect(opened.session.snapshot().backendSessionId).toBe("claude-se-1"));
        return { ...opened, proc: procRef };
      };

      // Case 1: synchronous stdin.write throw on busy steer
      const syncCase = await startHeldClaude();
      vi.spyOn(syncCase.proc.stdin!, "write").mockImplementation(() => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      });
      const syncSteer = await syncCase.session.send({ id: "u2-sync", kind: "user", text: "steer" });
      expect(syncSteer.status).toBe("rejected");
      const syncClosed = await syncCase.session.closed;
      await syncCase.collecting;
      expect(syncClosed.outcome).toBe("crashed");

      // Case 2: async EPIPE emitted on proc.stdin during active turn after steer write
      const asyncCase = await startHeldClaude();
      asyncCase.proc.stdin!.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const asyncClosed = await asyncCase.session.closed;
      await asyncCase.collecting;
      expect(asyncClosed.outcome).toBe("crashed");
    },
  );

  it(
    "E-P1-1 (ProcessLane) & E-P2-1: guarded stopAfterTurn rejection and non-hanging interrupt()",
    async () => {
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      try {
        const fake = makeFakeProcess();
        Object.defineProperty(fake.proc, "pid", { value: 99_991, configurable: true });
        const driver: ProcessAdapterPrimitives<string, BackendConfig> = {
          id: "test-stop-after",
          execution: {
            lifetime: "turn",
            transport: { kind: "one_shot_cli", protocol: "test.v1" },
            wakeStart: "immediate",
            terminalOwnership: "lane_generation",
          },
          currentSessionId: null,
          spawn: async () => ({ process: fake.proc }),
          normalizeLine: () => [{ kind: "turn_end", outcome: "success" }],
          encodeMessage: () => null,
          interrupt: async () => false,
        };
        const lane = new ProcessLane(driver, fakeLaunchContext("claude", process.cwd()), {
          stopAfterTurn: true,
        });
        vi.spyOn(lane, "stop").mockRejectedValue(new Error("killProcessTree failed"));
        await lane.start({ text: "go" });
        fake.stdout.write("done\n");
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(rejections).toEqual([]);

        // E-P2-1: interrupt() after failed spawn or after stop() while process === null resolves false
        const failedDriver: ProcessAdapterPrimitives<string, BackendConfig> = {
          ...driver,
          spawn: async () => { throw new Error("spawn boom"); },
        };
        const failedLane = new ProcessLane(failedDriver, fakeLaunchContext("claude", process.cwd()));
        await expect(failedLane.start({ text: "go" })).rejects.toThrow("spawn boom");
        await expect(failedLane.interrupt({ requestId: "r-after-fail" })).resolves.toBe(false);

        const stoppedLane = new ProcessLane(driver, fakeLaunchContext("claude", process.cwd()));
        await stoppedLane.stop({ reason: "shutdown" });
        await expect(stoppedLane.start({ text: "go" })).resolves.toMatchObject({ ok: false, reason: "closed" });
        await expect(stoppedLane.interrupt({ requestId: "r-after-stop" })).resolves.toBe(false);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    },
  );

  it(
    "E-P1-4: pre-ready exit without spawnFailureDetails suppresses early exit & waits for stderr marker",
    { timeout: 30_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep14-");
      const rpcExec = {
        lifetime: "session" as const,
        transport: { kind: "stdio_rpc" as const, protocol: "codex.app-server.v1" },
        wakeStart: "immediate" as const,
        terminalOwnership: "transport_request" as const,
      };
      const codexConfig = { model: { kind: "default" as const }, mode: "default" as const };
      const makeRealExitAdapter = (script: string) => ({
        id: "codex-cli" as const,
        modelCatalogOrigin: "native_report" as const,
        instructionDelivery: { kind: "native" as const },
        execution: rpcExec,
        probe: async () => ({ status: "healthy" as const }),
        openLane: async (ctx: AdapterLaunchContext) => new ProcessLane({
          id: "codex-cli",
          execution: rpcExec,
          currentSessionId: null,
          spawn: async (launchCtx) => ({
            process: trackChild(spawn(process.execPath, ["-e", script], {
              cwd: launchCtx.workingDirectory,
              stdio: ["pipe", "pipe", "pipe"],
            })),
          }),
          normalizeLine: () => [],
          encodeMessage: () => null,
          interrupt: async () => false,
        }, ctx),
      });

      // Case 1: real child exits 1 immediately with no marker -> settles failed_to_start (not crashed)
      const s1 = await openRealSession("codex-cli", codexConfig, dir, {
        adapterOverride: makeRealExitAdapter("process.exit(1)") as never,
      });
      const r1 = await s1.session.start({ id: "c1", kind: "user", text: "hi" });
      const c1 = await s1.session.closed;
      await s1.collecting;
      expect(r1).toMatchObject({ status: "rejected", error: { code: "failed_to_start" } });
      expect(c1.outcome).toBe("failed_to_start");

      // Case 2: real child writes __ALOOK_SPAWN_ERROR__ to stderr and exits 1 -> classified eacces
      const markerPayload = `${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX}{"stage":"target_binary","errno":"EACCES"}`;
      const s2 = await openRealSession("codex-cli", codexConfig, dir, {
        adapterOverride: makeRealExitAdapter(
          `process.stderr.write(${JSON.stringify(markerPayload)}, () => process.exit(1))`,
        ) as never,
      });
      const r2 = await s2.session.start({ id: "c2", kind: "user", text: "hi" });
      const c2 = await s2.session.closed;
      await s2.collecting;
      expect(r2).toMatchObject({
        status: "rejected",
        error: {
          code: "eacces",
          retryable: false,
          details: { spawnStage: "target_binary", errno: "EACCES" },
        },
      });
      expect(c2).toMatchObject({
        outcome: "failed_to_start",
        error: { retryable: false, details: { spawnStage: "target_binary", errno: "EACCES" } },
      });

      // Case 3: explicit exit-before-stderr-flush timing race still waits for stderr marker
      const raced = makeFakeProcess();
      const adapter3 = {
        ...makeRealExitAdapter(""),
        openLane: async (ctx: AdapterLaunchContext) => new ProcessLane({
          id: "codex-cli",
          execution: rpcExec,
          currentSessionId: null,
          spawn: async () => ({ process: raced.proc }),
          normalizeLine: () => [],
          encodeMessage: () => null,
          interrupt: async () => false,
        }, ctx),
      };
      const s3 = await openRealSession("codex-cli", codexConfig, dir, {
        adapterOverride: adapter3 as never,
      });
      const p3 = s3.session.start({ id: "c3", kind: "user", text: "hi" });
      await waitFor(() => expect(raced.proc.listenerCount("exit")).toBeGreaterThan(0));
      raced.proc.emit("exit", 1, null);
      setImmediate(() => {
        raced.stderr.write(markerPayload);
        raced.stderr.end();
      });
      const r3 = await p3;
      const c3 = await s3.session.closed;
      await s3.collecting;
      expect(r3).toMatchObject({
        status: "rejected",
        error: { code: "eacces", retryable: false },
      });
      expect(c3.outcome).toBe("failed_to_start");
    },
  );

  it(
    "E-P1-5: Utf8LineFramer.end(), ProcessLane, and AcpLaneBase flush EOF frames and cap line buffers",
    { timeout: 45_000 },
    async () => {
      // Utf8LineFramer.end() flushes trailing newline-less line, incomplete UTF-8, & empty []
      const framer = new Utf8LineFramer(64);
      expect(framer.write('{"ok":true}')).toEqual([]);
      expect(framer.end()).toEqual(['{"ok":true}']);
      expect(framer.end()).toEqual([]);
      expect(framer.write(Buffer.from([0x61, 0xe2, 0x82]))).toEqual([]);
      expect(framer.end()).toEqual(["a\uFFFD"]);

      const dir = tempDirs.make("alook-se-ep15-");
      const claudeScript = makeClaudeProcessFixture(dir);

      // ProcessLane EOF flush of trailing newline-less JSON result frame
      const eofDriver = new ClaudeDriver();
      vi.spyOn(eofDriver, "spawn").mockImplementation(async (ctx) => {
        const proc = trackChild(spawn(process.execPath, [claudeScript], {
          cwd: ctx.workingDirectory,
          env: { ...process.env, FIXTURE_MODE: "eof-no-newline" },
          stdio: ["pipe", "pipe", "pipe"],
        }));
        const msg = JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: ctx.prompt }] },
          uuid: (eofDriver as unknown as {
            turnProtocol: { rootInputUuid(inputs?: unknown): string };
          }).turnProtocol.rootInputUuid(ctx.inputs),
        });
        proc.stdin!.write(`${msg}\n`);
        return { process: proc };
      });
      const eofSession = await openRealSession("claude", { model: { kind: "default" } }, dir, {
        adapterOverride: eofDriver,
      });
      expect(await eofSession.session.start({ id: "eof-1", kind: "user", text: "go" }))
        .toMatchObject({ status: "accepted" });
      await waitFor(() => expect(completedTurns(eofSession.events)).toHaveLength(1));
      await eofSession.session.closed;
      await eofSession.collecting;

      // ProcessLane pre-start stdout overflow suppresses duplicate follow-up exit event
      const preStartFake = makeFakeProcess();
      const preStartExits: unknown[] = [];
      const preStartLane = new ProcessLane(
        {
          id: "codex-cli",
          execution: {
            lifetime: "session",
            transport: { kind: "stdio_rpc", protocol: "codex.app-server.v1" },
            wakeStart: "immediate",
            terminalOwnership: "transport_request",
          },
          currentSessionId: null,
          spawn: async () => ({ process: preStartFake.proc }),
          normalizeLine: () => [],
          encodeMessage: () => null,
          interrupt: async () => false,
        },
        fakeLaunchContext("codex-cli", dir),
        { maxStdoutLineBytes: 32 },
      );
      preStartLane.on("exit", (info) => preStartExits.push(info));
      const preStartPromise = preStartLane.start({ text: "go" });
      await Promise.resolve();
      preStartFake.stdout.write("x".repeat(64));
      await expect(preStartPromise).resolves.toMatchObject({ ok: false, reason: "runtime_error" });
      preStartFake.proc.emit("exit", 1, null);
      expect(preStartExits).toEqual([]);

      // ProcessLane pre-start stdout overflow WITHOUT pendingPromptAdmission emits exit cleanly
      const preBoundFake = makeFakeProcess();
      const preBoundExits: unknown[] = [];
      const preBoundLane = new ProcessLane(
        {
          id: "claude",
          execution: {
            lifetime: "session",
            transport: { kind: "stdio_stream", protocol: "claude.stream-json.v1" },
            wakeStart: "immediate",
            terminalOwnership: "vendor_message",
          },
          currentSessionId: null,
          spawn: async () => {
            queueMicrotask(() => preBoundFake.stdout.write("y".repeat(64)));
            return { process: preBoundFake.proc };
          },
          normalizeLine: () => [],
          encodeMessage: () => null,
          interrupt: async () => false,
        },
        fakeLaunchContext("claude", dir),
        { maxStdoutLineBytes: 32 },
      );
      preBoundLane.on("exit", (info) => preBoundExits.push(info));
      await expect(preBoundLane.start({ text: "go", terminalOwner: "claude:pre-bound" }))
        .resolves.toMatchObject({ ok: true });
      await waitFor(() => expect(preBoundExits).toHaveLength(1));

      // ProcessLane oversized single line fails closed instead of unbounded buffering
      const bigDriver = new ClaudeDriver();
      vi.spyOn(bigDriver, "openLane").mockImplementation(async (ctx, opts) => new ProcessLane(
        bigDriver,
        ctx,
        { onRawStdoutLine: opts?.onRawStdoutLine, maxStdoutLineBytes: 64 * 1024 },
      ));
      vi.spyOn(bigDriver, "spawn").mockImplementation(async (ctx) => {
        const proc = trackChild(spawn(process.execPath, [claudeScript], {
          cwd: ctx.workingDirectory,
          env: { ...process.env, FIXTURE_MODE: "oversized-line" },
          stdio: ["pipe", "pipe", "pipe"],
        }));
        const msg = JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: ctx.prompt }] },
          uuid: (bigDriver as unknown as {
            turnProtocol: { rootInputUuid(inputs?: unknown): string };
          }).turnProtocol.rootInputUuid(ctx.inputs),
        });
        proc.stdin!.write(`${msg}\n`);
        return { process: proc };
      });
      const bigSession = await openRealSession("claude", { model: { kind: "default" } }, dir, {
        adapterOverride: bigDriver,
      });
      expect(await bigSession.session.start({ id: "big-1", kind: "user", text: "go" }))
        .toMatchObject({ status: "accepted" });
      const bigClosed = await bigSession.session.closed;
      await bigSession.collecting;
      expect(bigClosed.outcome).toBe("crashed");

      // AcpLaneBase EOF flush of trailing newline-less response frame
      const acpEof = await openRealSession("devin", { model: { kind: "default" } }, dir, {
        adapterOverride: makeDevinNodeDriver(makeAcpChildScript(dir, "eof-no-newline")),
      });
      expect(await acpEof.session.start({ id: "acp-eof", kind: "user", text: "hi" }))
        .toMatchObject({ status: "accepted" });
      await waitFor(() => expect(completedTurns(acpEof.events)).toHaveLength(1));
      await acpEof.session.closed;
      await acpEof.collecting;

      // AcpLaneBase oversized stdout line (> 8 MiB) triggers protocolFailure & closes cleanly
      const acpBig = await openRealSession("devin", { model: { kind: "default" } }, dir, {
        adapterOverride: makeDevinNodeDriver(makeAcpChildScript(dir, "oversized")),
      });
      expect(await acpBig.session.start({ id: "acp-big", kind: "user", text: "hi" }))
        .toMatchObject({ status: "accepted" });
      const acpBigClosed = await acpBig.session.closed;
      await acpBig.collecting;
      expect(acpBigClosed.outcome).toBe("crashed");
    },
  );

  it(
    "E-P2-4: CodexDriver stale exit guard protects replacement child and active error fails settings",
    { timeout: 45_000 },
    async () => {
      const dir = tempDirs.make("alook-se-ep24-");
      const codexBin = writeCodexCliFixture(dir, "codex-cli");
      const driver = new CodexDriver();
      const codexLaunch = fakeLaunchContext("codex-cli", dir, {
        config: {
          runtimeConfig: {
            model: { kind: "default" },
            mode: "default",
            command: codexBin,
          },
        },
      });
      const first = await driver.spawn(codexLaunch);
      trackChild(first.process as ChildProcess);
      const second = await driver.spawn(codexLaunch);
      trackChild(second.process as ChildProcess);

      // Establish active threadId so updateSettings registers a pending request on second.process
      driver.normalizeLine(JSON.stringify({
        method: "thread/started",
        params: { thread: { id: "thread-se-1" } },
      }));
      const pendingSettings = driver.updateSettings({ reasoningEffort: "high" });

      // Stale first child exit must NOT clear second child or fail its pending settings update.
      let settled = false;
      void pendingSettings.then(() => { settled = true; });
      (first.process as unknown as EventEmitter).emit("exit", 1, null);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(settled).toBe(false);

      // Active second child error must immediately settle pending settings update with error code.
      (second.process as unknown as EventEmitter).emit("error", new Error("codex EIO"));
      await expect(pendingSettings).resolves.toMatchObject({
        status: "failed",
        error: { code: "settings_process_error" },
      });
    },
  );
});

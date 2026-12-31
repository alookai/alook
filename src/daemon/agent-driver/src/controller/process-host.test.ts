import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "events";
import { spawn, type ChildProcess } from "child_process";
import { PassThrough } from "stream";
import { ProcessLane, type ProcessAdapterPrimitives } from "./process-host.js";
import type { AdapterLaunchContext, BackendConfig } from "../internal/adapter.js";
import { fakeLaunchContext } from "../testing/adapter-fixture.js";

const killProcessTree = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../internal/kill-tree.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../internal/kill-tree.js")>(),
  killProcessTree,
}));

/*
 * Trace-completeness invariant: the synthetic
 * `session.fire("exit", {...})` tests in managerRuntime.test.ts prove the daemon
 * THREADS exitCode/exitSignal/abnormal into the FSM/trace. They do NOT prove the
 * SOURCE is real — that a genuinely killed subprocess actually fills `info.code`
 * / `info.signal` on the runtime session's `exit` event, which is what the
 * abnormal predicate (managerRuntime.ts) reads. A real subprocess dies here to
 * confirm that contract end-to-end (Node fills signal=SIGKILL, code=null; a
 * non-requested death → reason="runtime_exit"). Without this the "hardest to
 * reconstruct" blind spot would rest on an unverified assumption.
 */

const spawned: ChildProcess[] = [];

/** Minimal driver that spawns a real, long-lived child process. */
function realSpawnDriver(): ProcessAdapterPrimitives<string, BackendConfig> {
  return {
    id: "test-real",
    execution: {
      lifetime: "turn",
      transport: { kind: "one_shot_cli", protocol: "test.real.v1" },
      wakeStart: "immediate",
      terminalOwnership: "lane_generation",
    },
    currentSessionId: null,
    interrupt: async () => false,
    spawn: async () => {
      const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawned.push(proc);
      return { process: proc };
    },
    normalizeLine: () => [],
    encodeMessage: () => null,
  };
}

function minimalCtx(): AdapterLaunchContext {
  return fakeLaunchContext("claude", process.cwd(), {
    agentId: "a1",
  });
}

const RPC_EXECUTION = {
  lifetime: "session" as const,
  transport: { kind: "stdio_rpc" as const, protocol: "test.rpc.v1" },
  wakeStart: "immediate" as const,
  terminalOwnership: "transport_request" as const,
};

const STREAM_EXECUTION = {
  lifetime: "session" as const,
  transport: { kind: "stdio_stream" as const, protocol: "test.stream.v1" },
  wakeStart: "immediate" as const,
  terminalOwnership: "vendor_message" as const,
};

function controllableDriver(
  normalizeLine: ProcessAdapterPrimitives<string, BackendConfig>["normalizeLine"] = () => [],
  overrides?: Partial<ProcessAdapterPrimitives<string, BackendConfig>>,
): {
  driver: ProcessAdapterPrimitives<string, BackendConfig>;
  stdout: PassThrough;
  process: ChildProcess;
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
  }) as unknown as ChildProcess;
  const driver = {
    ...realSpawnDriver(),
    spawn: async () => ({ process: proc }),
    normalizeLine,
    ...overrides,
  };
  return { driver, stdout, process: proc, kill };
}

function createGatedSpawnDriver(onRelease?: (proc: ChildProcess) => { process: ChildProcess }) {
  const ctx = controllableDriver();
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  ctx.driver.spawn = async () => {
    await spawnGate;
    return onRelease ? onRelease(ctx.process) : { process: ctx.process };
  };
  const interrupt = vi.fn(async () => true);
  ctx.driver.interrupt = interrupt;
  return { ...ctx, releaseSpawn, interrupt };
}

afterEach(() => {
  vi.useRealTimers();
  killProcessTree.mockClear();
  for (const p of spawned.splice(0)) {
    try { p.kill("SIGKILL"); } catch { /* already dead */ }
  }
});

describe("ProcessLane — real subprocess exit fills the physical fact (T1 red-line-5b)", () => {
  it("a real SIGKILLed subprocess emits exit with signal=SIGKILL, null code, reason=runtime_exit", async () => {
    // POSIX-only: Windows has no real signals — `process.kill(pid, "SIGKILL")`
    // terminates the child but Node reports `code=1, signal=null`, so the
    // `signal === "SIGKILL"` contract this asserts can't hold there. Skip on
    // win32 (same platform-guard as killTree.test.ts). The clean-exit sibling
    // below (code=0/signal=null) is cross-platform and still runs.
    if (process.platform === "win32") return;
    const session = new ProcessLane(realSpawnDriver(), minimalCtx());
    const exitInfo = await new Promise<{ code: number | null; signal: string | null; reason?: string }>(
      (resolve) => {
        session.on("exit", (...args: unknown[]) => resolve(args[0] as never));
        void session.start({ text: "go" }).then(() => {
          // Kill the real child directly (external kill, NOT session.stop()) so
          // requestedStopReason stays unset → reason="runtime_exit", the crash
          // shape the abnormal predicate must catch.
          const pid = session.pid;
          if (pid) process.kill(pid, "SIGKILL");
        });
      },
    );
    expect(exitInfo.signal).toBe("SIGKILL");
    expect(exitInfo.code).toBeNull();
    expect(exitInfo.reason).toBe("runtime_exit");
  });

  it("a real clean exit (code 0) emits code=0, null signal", async () => {
    const cleanDriver = {
      ...realSpawnDriver(),
      spawn: async () => {
        const proc = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: ["pipe", "pipe", "pipe"] });
        spawned.push(proc);
        return { process: proc };
      },
    };
    const session = new ProcessLane(cleanDriver, minimalCtx());
    const exitInfo = await new Promise<{ code: number | null; signal: string | null; reason?: string }>(
      (resolve) => {
        session.on("exit", (...args: unknown[]) => resolve(args[0] as never));
        void session.start({ text: "go" });
      },
    );
    expect(exitInfo.code).toBe(0);
    expect(exitInfo.signal).toBeNull();
  });
});

describe("ProcessLane — raw stdout tap (P0-1)", () => {
  it("taps each complete non-empty line before normalizeLine and preserves the original text", async () => {
    const order: string[] = [];
    const normalizeLine = vi.fn((line: string) => {
      order.push(`parse:${line}`);
      return [];
    });
    const { driver, stdout } = controllableDriver(normalizeLine);
    const session = new ProcessLane(driver, minimalCtx(), {
      onRawStdoutLine: (line) => order.push(`raw:${line}`),
    });
    await session.start({ text: "go" });

    stdout.write(" {\"jsonrpc\":\"2.0\"}");
    stdout.write(" \n\npartial");

    expect(order).toEqual([
      'raw: {"jsonrpc":"2.0"} ',
      'parse: {"jsonrpc":"2.0"} ',
    ]);
    expect(normalizeLine).toHaveBeenCalledTimes(1);
  });

  it("continues through normalizeLine and runtime_event when the tap throws", async () => {
    const parsedEvent = { kind: "assistant_message_completed", text: "ok" } as const;
    const normalizeLine = vi.fn(() => [parsedEvent]);
    const { driver, stdout } = controllableDriver(normalizeLine);
    const session = new ProcessLane(driver, minimalCtx(), {
      onRawStdoutLine: () => {
        throw new Error("sink failed");
      },
    });
    const events: unknown[] = [];
    session.on("runtime_event", (event) => events.push(event));
    await session.start({ text: "go" });

    expect(() => stdout.write('{"type":"message"}\n')).not.toThrow();
    expect(normalizeLine).toHaveBeenCalledWith('{"type":"message"}');
    expect(events).toEqual([parsedEvent]);
  });
});

describe("ProcessLane streamed lines", () => {
  it("preserves fragmented lines, CRLF, whitespace, adjacent records and unfinished tails", async () => {
    const normalizeLine = vi.fn((_line: string) => []);
    const { driver, stdout } = controllableDriver(normalizeLine);
    const tapped: string[] = [];
    const session = new ProcessLane(driver, minimalCtx(), { onRawStdoutLine: (line) => tapped.push(line) });
    await session.start({ text: "go" });

    stdout.write(' {"id":');
    stdout.write('1}\r');
    stdout.write('\n \t\r\n{"id":2}\n{"id":');
    expect(tapped).toEqual([' {"id":1}\r', '{"id":2}']);
    stdout.write('3}');
    expect(normalizeLine).toHaveBeenCalledTimes(2);
    stdout.write('\n');
    expect(tapped).toEqual([' {"id":1}\r', '{"id":2}', '{"id":3}']);
    expect(normalizeLine.mock.calls.map(([line]) => line)).toEqual(tapped);
  });

  it("decodes UTF-8 characters split across pipe chunks", async () => {
    const normalizeLine = vi.fn((_line: string) => []);
    const { driver, stdout } = controllableDriver(normalizeLine);
    const session = new ProcessLane(driver, minimalCtx());
    await session.start({ text: "go" });
    const line = '{"text":"€€€€🌙"}';
    for (const byte of Buffer.from(`${line}\n`)) stdout.write(Buffer.from([byte]));
    expect(normalizeLine).toHaveBeenCalledExactlyOnceWith(line);
  });

  it("admits a command after a large fragmented record within its admission budget", async () => {
    const lines: string[] = [];
    const { driver, stdout } = controllableDriver((line) => {
      lines.push(line);
      return line.startsWith('{"kind":') ? [JSON.parse(line)] : [];
    });
    Object.assign(driver, { execution: { ...driver.execution, lifetime: "session", terminalOwnership: "transport_request" } });
    const admissionBudgetMs = 5_000;
    const session = new ProcessLane(driver, minimalCtx(), { promptAdmissionTimeoutMs: admissionBudgetMs });
    const starting = session.start({ text: "go" });
    await Promise.resolve();
    const line = JSON.stringify({ history: "x".repeat(8 * 1024 * 1024) });
    const began = performance.now();
    for (let offset = 0; offset < line.length; offset += 257) stdout.write(line.slice(offset, offset + 257));
    expect(lines).toEqual([]);
    stdout.write('\n{"kind":"turn_owner","receipt":"resumed-command"}\n');
    await expect(starting).resolves.toEqual({ ok: true, acceptedAs: "prompt", receipt: "resumed-command" });
    expect(performance.now() - began).toBeLessThan(admissionBudgetMs);
    expect(lines).toEqual([line, '{"kind":"turn_owner","receipt":"resumed-command"}']);
  });
});

describe("ProcessLane prompt admission ownership", () => {
  it("exposes process state and rejects a second start", async () => {
    const { driver } = controllableDriver(() => []);
    Object.assign(driver, { currentSessionId: "session-one" });
    const session = new ProcessLane(driver, minimalCtx());

    expect(session.currentSessionId).toBe("session-one");
    expect(session.exitCode).toBeNull();
    await expect(session.start({ text: "go" })).resolves.toMatchObject({ ok: true });
    await expect(session.start({ text: "again" })).resolves.toEqual({
      ok: false,
      reason: "runtime_error",
      error: "runtime session already started",
    });
  });

  it("waits for a transport-owned turn receipt and returns that exact acknowledgement", async () => {
    const { driver, stdout } = controllableDriver((line) => [JSON.parse(line)], { execution: RPC_EXECUTION });
    const session = new ProcessLane(driver, minimalCtx());
    const observed: unknown[] = [];
    session.on("runtime_event", (event) => observed.push(event));
    let settled = false;
    const starting = session.start({ text: "go" }).then((admission) => {
      settled = true;
      return admission;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    stdout.write(`${JSON.stringify({ kind: "turn_owner", receipt: "owner-authoritative" })}\n`);
    await expect(starting).resolves.toEqual({
      ok: true,
      acceptedAs: "prompt",
      receipt: "owner-authoritative",
    });
    stdout.write(`${JSON.stringify({ kind: "turn_end", sessionId: "session-one" })}\n`);
    expect(observed).toEqual([
      { kind: "turn_owner", receipt: "owner-authoritative" },
      { kind: "turn_end", sessionId: "session-one", turnOwner: "owner-authoritative" },
    ]);
  });

  it("rejects a second root while authority is pending and settles transport errors", async () => {
    const { driver, stdout } = controllableDriver((line) => [JSON.parse(line)], { execution: RPC_EXECUTION });
    const session = new ProcessLane(driver, minimalCtx());
    const starting = session.start({ text: "go" });
    await Promise.resolve();

    await expect(session.send({ text: "next", mode: "idle" })).resolves.toEqual({
      ok: false,
      reason: "runtime_busy",
      error: "prompt admission is already pending",
    });
    stdout.write(`${JSON.stringify({ kind: "error", message: "transport rejected" })}\n`);
    await expect(starting).resolves.toEqual({
      ok: false,
      reason: "runtime_error",
      error: "transport rejected",
    });
  });

  it("clears idle ownership when stdin throws synchronously", async () => {
    const { driver, process: proc } = controllableDriver(() => [], { execution: STREAM_EXECUTION, encodeMessage: () => "encoded" });
    const session = new ProcessLane(driver, minimalCtx());
    await session.start({ text: "go", terminalOwner: "owner-start" });
    vi.spyOn(proc.stdin!, "write").mockImplementation(() => {
      throw new Error("stdin exploded");
    });

    await expect(session.send({ text: "next", mode: "idle" })).rejects.toThrow("stdin exploded");
  });

  it("handles async stdin EPIPE without crashing and settles pending prompt admission", async () => {
    const { driver, process: proc } = controllableDriver(() => [], { execution: RPC_EXECUTION, encodeMessage: () => "encoded" });
    const session = new ProcessLane(driver, minimalCtx());
    const errors: unknown[] = [];
    session.on("error", (err) => errors.push(err));
    const starting = session.start({ text: "go" });
    await Promise.resolve();

    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() => proc.stdin!.emit("error", epipe)).not.toThrow();
    await expect(starting).resolves.toEqual({
      ok: false,
      reason: "runtime_error",
      error: "write EPIPE",
    });
    expect(errors).toEqual([epipe]);

    // Non-Error values emitted on stdin are normalized cleanly into Error instances.
    const next = session.send({ text: "retry", mode: "idle" });
    expect(() => proc.stdin!.emit("error", "broken pipe")).not.toThrow();
    await expect(next).resolves.toEqual({
      ok: false,
      reason: "runtime_error",
      error: "broken pipe",
    });
    expect(errors).toHaveLength(2);
    expect(errors[1]).toBeInstanceOf(Error);
    expect((errors[1] as Error).message).toBe("broken pipe");
  });

  it("absorbs async stdin EPIPE during active turns without an error listener, during stop (with or without reason), and after exit", async () => {
    const { driver, process: proc } = controllableDriver(() => [], { execution: STREAM_EXECUTION, encodeMessage: () => "encoded" });
    const session = new ProcessLane(driver, minimalCtx());
    await expect(session.start({ text: "go", terminalOwner: "owner-start" })).resolves.toMatchObject({ ok: true });
    await expect(session.send({ text: "steer", mode: "busy" })).resolves.toMatchObject({ ok: true, acceptedAs: "steer" });

    // No error listener on session: async stdin EPIPE must still never throw uncaught EventEmitter error.
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() => proc.stdin!.emit("error", epipe)).not.toThrow();

    // Argumentless stop() (requestedStopReason undefined, stopPromise set) must suppress stdin errors.
    const errors: unknown[] = [];
    session.on("error", (err) => errors.push(err));
    await session.stop();
    const destroyed = Object.assign(new Error("stream destroyed"), { code: "ERR_STREAM_DESTROYED" });
    expect(() => proc.stdin!.emit("error", destroyed)).not.toThrow();
    expect(errors).toEqual([]);

    // Post-exit late stdin error is ignored safely.
    Object.assign(proc, { exitCode: 1 });
    expect(() => proc.stdin!.emit("error", epipe)).not.toThrow();
    expect(errors).toEqual([]);

    // Explicit stop({ reason }) also suppresses subsequent stdin errors.
    const { driver: reasonDriver, process: reasonProc } = controllableDriver();
    const reasonSession = new ProcessLane(reasonDriver, minimalCtx());
    const reasonErrors: unknown[] = [];
    reasonSession.on("error", (err) => reasonErrors.push(err));
    await reasonSession.start({ text: "go", terminalOwner: "owner-reason" });
    await reasonSession.stop({ reason: "shutdown", forceAfterMs: 0 });
    expect(() => reasonProc.stdin!.emit("error", destroyed)).not.toThrow();
    expect(reasonErrors).toEqual([]);
  });

  it.each(["missing", "destroyed", "ended"] as const)(
    "rejects start when persistent runtime stdin is %s",
    async (state) => {
      const { driver, process: proc } = controllableDriver(() => [], { execution: STREAM_EXECUTION });
      if (state === "missing") Object.assign(proc, { stdin: null });
      else if (state === "destroyed") proc.stdin?.destroy();
      else proc.stdin?.end();

      const session = new ProcessLane(driver, minimalCtx());
      await expect(session.start({ text: "go", terminalOwner: "owner-prebound" })).resolves.toEqual({
        ok: false,
        reason: "stdin_unavailable",
        error: "runtime stdin is not writable",
      });
    },
  );

  it.each(["missing", "destroyed", "ended"] as const)(
    "rejects idle prompts and busy steers when persistent runtime stdin becomes %s",
    async (state) => {
      const { driver, process: proc } = controllableDriver(() => [], { execution: STREAM_EXECUTION });
      const session = new ProcessLane(driver, minimalCtx());
      await expect(session.start({ text: "go", terminalOwner: "owner-start" })).resolves.toMatchObject({ ok: true });
      if (state === "missing") Object.assign(proc, { stdin: null });
      else if (state === "destroyed") proc.stdin?.destroy();
      else proc.stdin?.end();

      await expect(session.send({ text: "next", mode: "idle", terminalOwner: "owner-next" })).resolves.toEqual({
        ok: false,
        reason: "stdin_unavailable",
        error: "runtime stdin is not writable",
      });
      await expect(session.send({ text: "steer", mode: "busy", terminalOwner: "owner-start" })).resolves.toEqual({
        ok: false,
        reason: "stdin_unavailable",
        error: "runtime stdin is not writable",
      });
    },
  );

  it("times out a silent transport authority and stops the lane", async () => {
    vi.useFakeTimers();
    const { driver, kill } = controllableDriver(() => [], { execution: RPC_EXECUTION });
    const session = new ProcessLane(driver, minimalCtx(), { promptAdmissionTimeoutMs: 25 });
    const starting = session.start({ text: "go" });
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(25);
    await expect(starting).resolves.toEqual({
      ok: false,
      reason: "admission_timeout",
      error: "runtime did not acknowledge command admission before the deadline",
    });
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith("SIGTERM");
  });
});

describe("ProcessLane interrupt", () => {
  it("delegates to an adapter-native interrupt without signaling the process", async () => {
    const { driver, kill } = controllableDriver();
    const interrupt = vi.fn(async () => true);
    driver.interrupt = interrupt;
    const session = new ProcessLane(driver, minimalCtx());
    await session.start({ text: "go" });

    await expect(session.interrupt({ requestId: "native-1", reason: "owner_request" })).resolves.toBe(true);
    expect(interrupt).toHaveBeenCalledWith(
      { requestId: "native-1", reason: "owner_request" },
      expect.objectContaining({ stdin: expect.anything() }),
    );
    expect(kill).not.toHaveBeenCalled();
  });

  it("delivers an interrupt that arrives while the process spawn is pending", async () => {
    const { driver, process: proc, kill, releaseSpawn, interrupt } = createGatedSpawnDriver();
    const session = new ProcessLane(driver, minimalCtx());

    const starting = session.start({ text: "go" });
    await Promise.resolve();
    const firstInterrupt = session.interrupt({ requestId: "during-spawn", reason: "owner_request" });
    const secondInterrupt = session.interrupt({ requestId: "retry-during-spawn", reason: "owner_request" });
    expect(interrupt).not.toHaveBeenCalled();

    releaseSpawn();
    await expect(firstInterrupt).resolves.toBe(true);
    await expect(secondInterrupt).resolves.toBe(true);
    await expect(starting).resolves.toMatchObject({ ok: true });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(interrupt).toHaveBeenCalledWith({ requestId: "during-spawn", reason: "owner_request" }, proc);
    expect(kill).not.toHaveBeenCalled();
  });

  it("settles a pending interrupt when process spawn fails", async () => {
    const { driver, releaseSpawn, interrupt } = createGatedSpawnDriver(() => {
      throw new Error("spawn failed");
    });
    const session = new ProcessLane(driver, minimalCtx());

    const starting = session.start({ text: "go" });
    await Promise.resolve();
    const interrupting = session.interrupt({ requestId: "during-failed-spawn" });
    releaseSpawn();

    await expect(interrupting).resolves.toBe(false);
    await expect(starting).rejects.toThrow("spawn failed");
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("settles every waiter false when the lane stops before process spawn", async () => {
    const { driver, releaseSpawn, interrupt, kill } = createGatedSpawnDriver();
    const session = new ProcessLane(driver, minimalCtx());

    const starting = session.start({ text: "go" });
    await Promise.resolve();
    const firstInterrupt = session.interrupt({ requestId: "before-stop" });
    const secondInterrupt = session.interrupt({ requestId: "retry-before-stop" });
    const stopping = session.stop({ reason: "shutdown" });

    await expect(firstInterrupt).resolves.toBe(false);
    await expect(secondInterrupt).resolves.toBe(false);
    expect(interrupt).not.toHaveBeenCalled();
    releaseSpawn();
    await stopping;
    await expect(starting).resolves.toMatchObject({ ok: false, reason: "closed" });
    expect(kill).toHaveBeenCalledOnce();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("does not signal the process when the adapter declines the interrupt", async () => {
    const { driver, process: proc, kill } = controllableDriver(() => []);
    const session = new ProcessLane(driver, minimalCtx());
    await expect(session.interrupt({ requestId: "before-start" })).resolves.toBe(false);
    await session.start({ text: "go" });
    expect(session.signalCode).toBeNull();
    await expect(session.interrupt({ requestId: "declined" })).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalled();
    Object.assign(proc, { exitCode: 0 });
    await expect(session.interrupt({ requestId: "after-exit" })).resolves.toBe(false);
  });
});

describe("ProcessLane settings updates", () => {
  it("delegates to an adapter-provided settings method", async () => {
    const { driver } = controllableDriver(() => []);
    const updateSettings = vi.fn(async () => ({ status: "acknowledged" as const, effective: "next_turn" as const }));
    driver.updateSettings = updateSettings;
    const session = new ProcessLane(driver, minimalCtx());

    await expect(session.updateSettings({ reasoningEffort: "high" })).resolves.toEqual({
      status: "acknowledged",
      effective: "next_turn",
    });
    expect(updateSettings).toHaveBeenCalledWith({ reasoningEffort: "high" });
  });

  it("reports unsupported when the adapter has no settings method", async () => {
    const { driver } = controllableDriver(() => []);
    const session = new ProcessLane(driver, minimalCtx());

    await expect(session.updateSettings({ reasoningEffort: "high" })).resolves.toEqual({
      status: "unsupported",
    });
  });
});

describe("ProcessLane stop", () => {
  it("idempotently kills the detached process group when its root handle is already terminal", async () => {
    const { driver, process: proc, kill } = controllableDriver(() => []);
    Object.defineProperty(proc, "pid", { value: 41_002, configurable: true });
    const session = new ProcessLane(driver, minimalCtx());
    await session.start({ text: "go" });
    Object.assign(proc, { exitCode: 0 });

    await Promise.all([
      session.stop({ reason: "shutdown", forceAfterMs: 0 }),
      session.stop({ reason: "shutdown", forceAfterMs: 0 }),
    ]);

    expect(killProcessTree).toHaveBeenCalledOnce();
    expect(killProcessTree).toHaveBeenCalledWith(41_002, { graceMs: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it("does not fall back to direct handle kill for a terminal root without a pid", async () => {
    const { driver, process: proc, kill } = controllableDriver(() => []);
    const session = new ProcessLane(driver, minimalCtx());
    await session.start({ text: "go" });
    Object.assign(proc, { exitCode: 0 });

    await session.stop({ reason: "runtime_exit", forceAfterMs: 0 });

    expect(killProcessTree).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("P1-6: stop() waits for in-flight async spawn, aborts signal, and kills late child process", async () => {
    const { driver, process: proc, kill } = controllableDriver(() => []);
    Object.defineProperty(proc, "pid", { value: 42_007, configurable: true });
    let capturedSignal: AbortSignal | undefined;
    let releaseSpawn!: () => void;
    driver.spawn = async (ctx) => {
      capturedSignal = ctx.abortSignal;
      await new Promise<void>((resolve) => { releaseSpawn = resolve; });
      return { process: proc };
    };
    const session = new ProcessLane(driver, minimalCtx());
    const startPromise = session.start({ text: "go" });
    await Promise.resolve();

    let stopResolved = false;
    const stopPromise = session.stop({ reason: "bot_removed", forceAfterMs: 0 }).then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(true);
    expect(stopResolved).toBe(false);

    releaseSpawn();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(killProcessTree).toHaveBeenCalledWith(42_007, { graceMs: 0 });
    expect(kill).not.toHaveBeenCalled();
    await expect(startPromise).resolves.toMatchObject({ ok: false, reason: "closed" });

    // Also verify stop() before spawn returns closed immediately without invoking driver.spawn.
    const spawnSpy = vi.fn();
    const preStoppedDriver = { ...controllableDriver(() => []).driver, spawn: spawnSpy };
    const preStopped = new ProcessLane(preStoppedDriver, minimalCtx());
    await preStopped.stop({ reason: "pre_stop" });
    await expect(preStopped.start({ text: "go" })).resolves.toMatchObject({ ok: false, reason: "closed" });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Also verify abort-throwing adapter settles stop() cleanly and returns closed from start().
    let releaseAbortSpawn!: () => void;
    const abortDriver = controllableDriver(() => []).driver;
    abortDriver.spawn = async (ctx) => {
      await new Promise<void>((resolve) => { releaseAbortSpawn = resolve; });
      if (ctx.abortSignal?.aborted) throw new Error("spawn aborted");
      return { process: proc };
    };
    const abortLane = new ProcessLane(abortDriver, minimalCtx());
    const abortStart = abortLane.start({ text: "go" });
    await Promise.resolve();
    const abortStop = abortLane.stop({ reason: "bot_deleted", forceAfterMs: 0 });
    releaseAbortSpawn();
    await abortStop;
    await expect(abortStart).resolves.toMatchObject({ ok: false, reason: "closed" });

    // P2-3: synchronous throw from driver.spawn settles pendingPromptAdmission without leaking.
    const syncThrowDriver = controllableDriver(() => [], {
      execution: {
        lifetime: "session",
        transport: { kind: "stdio_stream", protocol: "test" },
        wakeStart: "immediate",
        terminalOwnership: "vendor_message",
      },
    }).driver;
    syncThrowDriver.spawn = () => { throw new Error("sync spawn boom"); };
    const syncThrowLane = new ProcessLane(syncThrowDriver, minimalCtx());
    await expect(syncThrowLane.start({ text: "go" })).rejects.toThrow("sync spawn boom");
    expect((syncThrowLane as unknown as { pendingPromptAdmission?: unknown }).pendingPromptAdmission).toBeUndefined();

    // P2-3: sibling lanes (AcpLaneBase & OpenCodeServiceLane) wire abortSignal on stop().
    const { AcpLaneBase } = await import("../internal/acp-lane-base.js");
    let acpSignal: AbortSignal | undefined;
    let releaseAcpSpawn!: () => void;
    class TestAcpLane extends AcpLaneBase<never> {
      constructor(
        factory: { spawn: (ctx: AdapterLaunchContext) => Promise<never> },
        ctx: AdapterLaunchContext,
      ) {
        super({ label: "test-acp", sessionErrorScope: "session" } as never, factory, ctx, {});
      }
      override async send() { return { ok: false as const, reason: "closed" }; }
      protected override async handshake() {}
      protected override admitInitialPrompt() { return { ok: false as const, reason: "closed" }; }
      protected override onStopReset() {}
      protected override onProcessTerminalCleanup() {}
      protected override completePrompt() {}
      protected override failPrompt() {}
      protected override handleSessionUpdate() {}
    }
    const acpLane = new TestAcpLane(
      {
        spawn: async (ctx) => {
          acpSignal = ctx.abortSignal;
          await new Promise<void>((resolve) => { releaseAcpSpawn = resolve; });
          throw new Error("acp aborted");
        },
      },
      minimalCtx(),
    );
    const acpStartP = acpLane.start({ text: "hi" });
    await Promise.resolve();
    const acpStopP = acpLane.stop({ reason: "bot_removed", forceAfterMs: 0 });
    expect(acpSignal?.aborted).toBe(true);
    releaseAcpSpawn();
    await acpStopP;
    await expect(acpStartP).rejects.toThrow("acp aborted");

    const { OpenCodeServiceLane } = await import("../adapters/opencode/service-lane.js");
    let ocSignal: AbortSignal | undefined;
    let releaseOcSpawn!: () => void;
    const ocLane = new OpenCodeServiceLane(
      {
        spawnService: async (ctx) => {
          ocSignal = ctx.abortSignal;
          await new Promise<void>((resolve) => { releaseOcSpawn = resolve; });
          throw new Error("oc aborted");
        },
      },
      minimalCtx(),
      { allocatePort: async () => 45123, password: "pw" },
    );
    const ocStartP = ocLane.start({ text: "hi" });
    await vi.waitFor(() => expect(ocSignal).toBeDefined());
    const ocStopP = ocLane.stop({ reason: "bot_removed", forceAfterMs: 0 });
    expect(ocSignal?.aborted).toBe(true);
    releaseOcSpawn();
    await ocStopP;
    await expect(ocStartP).rejects.toThrow("oc aborted");
  });

  it("preserves 0-PII spawnStage and errno across async error events and Windows runner markers into failed_to_start", async () => {
    const { WINDOWS_RUNNER_SPAWN_ERROR_PREFIX } = await import("../internal/kill-tree.js");
    const { LogicalAgentSession } = await import("./logical-session.js");
    const { createFakeAgentDriverHost } = await import("../testing/fake-host.js");
    const { AcpLaneBase } = await import("../internal/acp-lane-base.js");

    // 1. Async proc.on("error") with EPERM -> failed_to_start with details { spawnStage, errno } and retryable: false
    const asyncCtx = controllableDriver(() => [], { execution: RPC_EXECUTION });
    const lane = new ProcessLane(asyncCtx.driver, minimalCtx());
    const laneErrors: unknown[] = [];
    lane.on("error", (err) => laneErrors.push(err));
    const startPromise = lane.start({ text: "hello" });
    await Promise.resolve();
    const eperm = Object.assign(new Error("spawn /Users/private/secret/codex EPERM"), { code: "EPERM" });
    asyncCtx.process.emit("error", eperm);
    const admission = await startPromise;
    expect(laneErrors).toEqual([eperm]);
    const expectedStage = process.platform === "win32" ? "supervisor_powershell" : "target_binary";
    expect(admission).toEqual({
      ok: false,
      reason: "runtime_error",
      error: `Failed to start runtime (stage=${expectedStage}, errno=EPERM)`,
      details: { spawnStage: expectedStage, errno: "EPERM" },
      retryable: false,
    });

    // 2. Windows runner __ALOOK_SPAWN_ERROR__ stderr marker is stripped from user stderr and emitted on exit -> LogicalSession failed_to_start
    const stderrLines: string[] = [];
    const markerCtx = controllableDriver(() => [], { execution: RPC_EXECUTION });
    const adapter = {
      id: "codex-cli" as const,
      instructionDelivery: { kind: "native" as const },
      execution: RPC_EXECUTION,
      probe: async () => ({ status: "healthy" as const }),
      openLane: async (ctx: AdapterLaunchContext) => {
        const l = new ProcessLane(markerCtx.driver, ctx);
        l.on("stderr", (line) => stderrLines.push(line));
        return l;
      },
    };
    const host = createFakeAgentDriverHost();
    const prep = await host.prepareExecution({
      backend: "codex-cli",
      launchId: "launch-eperm-marker",
      workingDirectory: process.cwd(),
    });
    if (!prep.ok) throw new Error("prepareExecution failed");
    const session = new LogicalAgentSession<import("../contract.js").BuiltinBackendSpecs, "codex-cli">(
      "codex-cli",
      { model: { kind: "default" }, mode: "default" },
      {
        workingDirectory: process.cwd(),
        instructions: "",
        launchId: "launch-eperm-marker",
      },
      adapter as never,
      {
        modelSelection: "launchable",
        providerConfiguration: false,
        reasoningEffort: true,
        fastMode: true,
        disallowedTools: false,
        commandOverride: true,
        resume: "by_id",
        sessionLifetime: "persistent",
        midTurnDelivery: "steer",
        interrupt: true,
      },
      host,
      prep.resource,
      1_000,
    );
    const receiptPromise = session.start({ id: "cmd-1", kind: "user", text: "hi" });
    await vi.waitFor(() => expect(markerCtx.process.listenerCount("exit")).toBeGreaterThan(0));
    const markerStderr = markerCtx.process.stderr as PassThrough;
    // Chunk-split __ALOOK_SPAWN_ERROR__ across multiple data chunks + trailing non-newline line on end
    markerStderr.write(`${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX.slice(0, 10)}`);
    markerStderr.write(`${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX.slice(10)}{"stage":"target_`);
    markerStderr.write(`binary","errno":"EPERM"}\nvisible `);
    markerStderr.write("warning");
    markerStderr.end();
    markerCtx.process.emit("exit", 1, null);
    const receipt = await receiptPromise;
    const closed = await session.closed;

    await vi.waitFor(() => expect(stderrLines).toEqual(["visible warning"]));
    expect(stderrLines.join("\n")).not.toContain("__ALOOK_SPAWN_ERROR__");
    expect(receipt).toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: {
        category: "process",
        code: "failed_to_start",
        retryable: false,
        details: { spawnStage: "target_binary", errno: "EPERM" },
      },
    });
    expect(closed).toMatchObject({
      outcome: "failed_to_start",
      error: {
        code: "failed_to_start",
        retryable: false,
        details: { spawnStage: "target_binary", errno: "EPERM" },
      },
    });
    expect(JSON.stringify(closed)).not.toContain("/Users/");

    // 3. AcpLaneBase also handles chunk-split runner markers and preserves spawnStage/errno
    const acpStderr: string[] = [];
    const acpProcCtx = controllableDriver();
    class MarkerAcpLane extends AcpLaneBase<never> {
      constructor() {
        super(
          { label: "test-acp", source: "test.acp", errorPrefix: "test", permissionMode: "active_prompt" },
          { spawn: async () => ({ process: acpProcCtx.process }) },
          minimalCtx(),
          {},
        );
      }
      override async send() { return { ok: false as const, reason: "closed" }; }
      protected override async handshake() {
        const acpStderrStream = acpProcCtx.process.stderr as PassThrough;
        acpStderrStream.write(`${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX.slice(0, 8)}`);
        acpStderrStream.write(`${WINDOWS_RUNNER_SPAWN_ERROR_PREFIX.slice(8)}{"stage":"target_binary",`);
        acpStderrStream.write(`"errno":"EPERM"}\nacp err`);
        acpStderrStream.end();
        throw new Error("acp process exited during startup");
      }
      protected override admitInitialPrompt() { return { ok: false as const, reason: "closed" }; }
      protected override onStopReset() {}
      protected override onProcessTerminalCleanup() {}
      protected override completePrompt() {}
      protected override failPrompt() {}
      protected override handleSessionUpdate() {}
    }
    const markerAcp = new MarkerAcpLane();
    markerAcp.on("stderr", (line) => acpStderr.push(line));
    const acpAdmission = await markerAcp.start({ text: "hi" });
    await vi.waitFor(() => expect(acpStderr).toEqual(["acp err"]));
    expect(acpStderr.join("\n")).not.toContain("__ALOOK_SPAWN_ERROR__");
    expect(acpAdmission).toEqual({
      ok: false,
      reason: "runtime_error",
      error: "Failed to start runtime (stage=target_binary, errno=EPERM)",
      details: { spawnStage: "target_binary", errno: "EPERM" },
      retryable: false,
    });
  });
});

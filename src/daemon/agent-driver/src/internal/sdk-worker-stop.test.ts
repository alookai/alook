import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const processAuthority = vi.hoisted(() => ({ spawn: vi.fn(), stop: vi.fn() }));
vi.mock("./kill-tree.js", async () => {
  const actual = await vi.importActual<typeof import("./kill-tree.js")>("./kill-tree.js");
  return {
    ...actual,
    spawnAgentProcess: processAuthority.spawn,
    killProcessTree: processAuthority.stop,
    SESSION_STOP_GRACE_MS: 2_000,
  };
});
import { SdkRequestError, SdkWorkerLane } from "./sdk-worker-lane.js";
import { OptionalSdkDriver } from "./optional-sdk-driver.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetAllMocks();
});

function worker(includeModels = false) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4_242, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  processAuthority.spawn.mockReturnValue(child);
  const lane = new SdkWorkerLane(async () => ({ status: "healthy" }), {
    modulePath: "unused", cwd: process.cwd(), config: {}, probe: { includeModels },
  }, {});
  const directory = (lane as unknown as { directory: string }).directory;
  directories.push(directory);
  return { lane, child, directory };
}

it("retains worker files until process authority confirms termination", async () => {
  let finish!: () => void;
  processAuthority.stop.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  const { lane, directory } = worker();
  const stopping = lane.stop();
  expect(existsSync(directory)).toBe(true);
  finish();
  await stopping;
  expect(existsSync(directory)).toBe(false);
});

it("preserves termination failure and worker files when cleanup cannot complete", async () => {
  const failure = new Error("owned process did not close");
  processAuthority.stop.mockRejectedValue(failure);
  const { lane, directory } = worker();
  await expect(lane.stop()).rejects.toBe(failure);
  expect(existsSync(directory)).toBe(true);
  await expect(lane.stop()).rejects.toBe(failure);
  expect(processAuthority.stop).toHaveBeenCalledOnce();
});

it("handles async stdin errors across active, non-Error, stopping, and exited states", async () => {
  const { lane, child } = worker();
  const errors: unknown[] = [];
  lane.on("error", (err) => errors.push(err));

  // Active Error instance: rejects pending RPC and emits error.
  const first = lane.probe(5_000);
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  expect(() => child.stdin.emit("error", epipe)).not.toThrow();
  await expect(first).rejects.toBe(epipe);
  expect(errors).toEqual([epipe]);

  // Active non-Error value: normalizes to Error, rejects pending RPC, emits error.
  const second = lane.probe(5_000);
  expect(() => child.stdin.emit("error", "broken pipe")).not.toThrow();
  await expect(second).rejects.toThrow("broken pipe");
  expect(errors).toHaveLength(2);
  expect(errors[1]).toBeInstanceOf(Error);
  expect((errors[1] as Error).message).toBe("broken pipe");

  // Stopping state: suppresses error emission while still safely absorbing stdin error.
  let finishStop!: () => void;
  processAuthority.stop.mockReturnValue(new Promise<void>((resolve) => { finishStop = resolve; }));
  const stopping = lane.stop();
  expect(() => child.stdin.emit("error", epipe)).not.toThrow();
  expect(errors).toHaveLength(2);

  // Exited state: early no-op return.
  child.emit("exit", 0, null);
  expect(() => child.stdin.emit("error", epipe)).not.toThrow();
  expect(errors).toHaveLength(2);

  finishStop();
  await stopping;
});

it.each([
  ["darwin", false, 5_000],
  ["darwin", true, 12_000],
  ["win32", false, 30_000],
  ["win32", true, 30_000],
] as const)(
  "uses the %s default probe deadline (includeModels=%s -> %dms) when timeoutMs is omitted",
  async (platform, includeModels, expectedMs) => {
    vi.useFakeTimers();
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const { lane } = worker(includeModels);
    let settled = false;
    const pending = lane.probe().catch((error: unknown) => {
      settled = true;
      throw error;
    });
    const rejection = expect(pending).rejects.toMatchObject({
      code: "sdk_probe_timeout",
      message: "SDK open did not acknowledge before its deadline",
    });
    await vi.advanceTimersByTimeAsync(expectedMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
  },
);

it(
  "propagates sdk_probe_timeout, typed SdkRequestError codes, and parse_empty in OptionalSdkDriver.probe()",
  async () => {
  vi.useFakeTimers();
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  processAuthority.stop.mockResolvedValue(undefined);
  const child = Object.assign(new EventEmitter(), {
    pid: 4_242, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  processAuthority.spawn.mockReturnValue(child);

  const driver = new OptionalSdkDriver(
    "cursor-sdk",
    "@cursor/sdk",
    async () => ({ status: "healthy" }),
    () => ({ entry: "/fake/cursor-sdk.mjs", version: "1.0.0" }),
  );
  const timedOut = driver.probe(undefined, true);
  await vi.advanceTimersByTimeAsync(12_000);
  await expect(timedOut).resolves.toEqual({
    status: "unhealthy",
    lastError: "sdk_probe_timeout",
  });

  const probeSpy = vi.spyOn(SdkWorkerLane.prototype, "probe");
  probeSpy.mockRejectedValueOnce(new SdkRequestError("authentication_required", "sign in"));
  await expect(driver.probe(undefined, true)).resolves.toEqual({
    status: "unhealthy",
    lastError: "authentication_required",
  });

  probeSpy.mockRejectedValueOnce(new Error("unexpected crash"));
  await expect(driver.probe(undefined, true)).resolves.toEqual({
    status: "unhealthy",
    lastError: "sdk_probe_failed",
  });

  probeSpy.mockResolvedValueOnce({ status: "healthy", reasoning: { updateMode: "unsupported", models: [] } });
  await expect(driver.probe(undefined, true)).resolves.toMatchObject({
    status: "healthy",
    version: "1.0.0",
    modelDiscoveryError: {
      reason: "parse_empty",
      code: "cursor_sdk_model_catalog_empty",
    },
  });

  probeSpy.mockResolvedValueOnce({ status: "healthy" });
  const bootOnly = await driver.probe(undefined, false);
  expect(bootOnly).toEqual({ status: "healthy", version: "1.0.0" });
  expect(bootOnly.modelDiscoveryError).toBeUndefined();
});

it(
  "R2-P1-5 + P1-3: SdkWorkerLane handles pre-start exit, active transport errors, overflow, and EOF flush",
  async () => {
  processAuthority.stop.mockResolvedValue(undefined);
  const startLane = async (failOpen = false) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4_242, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
      exitCode: null as number | null, signalCode: null as string | null, kill: vi.fn(() => true),
    });
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString();
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "open") {
            if (failOpen) {
              child.stdout.end();
              child.emit("exit", 1, null);
            } else {
              child.stdout.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`);
            }
          } else if (req.method === "send") {
            child.stdout.write(`${JSON.stringify({
              id: req.id,
              result: { ok: true, acceptedAs: "prompt", receipt: "sdk:1" },
            })}\n`);
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    processAuthority.spawn.mockReturnValueOnce(child);
    const lane = new SdkWorkerLane(async () => ({ status: "healthy" }), {
      modulePath: "unused", cwd: process.cwd(), config: {},
    }, {});
    directories.push((lane as unknown as { directory: string }).directory);
    return { lane, child };
  };

  // 1. Pre-start exit during open suppresses early "exit" event and rejects start()
  const pre = await startLane(true);
  const preExits: unknown[] = [];
  pre.lane.on("exit", (info) => preExits.push(info));
  await expect(pre.lane.start({ text: "hi" })).rejects.toThrow("SDK worker exited");
  expect(preExits).toEqual([]);

  // 2. Active stdin error triggers failFatalTransport -> runtime_exit
  const s1 = await startLane();
  const exits1: Array<{ reason: string }> = [];
  s1.lane.on("exit", (info) => exits1.push(info));
  await expect(s1.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s1.child.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
  expect(exits1).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  // 3. Active child error triggers failFatalTransport -> runtime_exit
  const s2 = await startLane();
  const exits2: Array<{ reason: string }> = [];
  s2.lane.on("exit", (info) => exits2.push(info));
  await expect(s2.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s2.child.emit("error", new Error("child EIO"));
  expect(exits2).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  // 4. Active sync stdin.write throw & destroyed stdin trigger failFatalTransport
  const s3 = await startLane();
  const exits3: Array<{ reason: string }> = [];
  s3.lane.on("exit", (info) => exits3.push(info));
  await expect(s3.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  vi.spyOn(s3.child.stdin, "write").mockImplementation(() => { throw new Error("sync boom"); });
  await expect(s3.lane.interrupt()).rejects.toThrow("sync boom");
  expect(exits3).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  const s4 = await startLane();
  const exits4: Array<{ reason: string }> = [];
  s4.lane.on("exit", (info) => exits4.push(info));
  await expect(s4.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s4.child.stdin.destroy();
  await expect(s4.lane.interrupt()).rejects.toThrow("stdin is unavailable");
  expect(exits4).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  // 5. worker_error & oversized stdout line trigger protocolFailure -> runtime_exit & latch stdoutFailed
  const s5 = await startLane();
  const exits5: Array<{ reason: string }> = [];
  const events5: unknown[] = [];
  s5.lane.on("exit", (info) => exits5.push(info));
  s5.lane.on("runtime_event", (ev) => events5.push(ev));
  await expect(s5.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s5.child.stdout.write(`${JSON.stringify({ event: { kind: "worker_error", message: "drop" } })}\n`);
  s5.child.stdout.write(`${JSON.stringify({ event: { kind: "assistant_message_delta", text: "ignored" } })}\n`);
  expect(exits5).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);
  expect(events5).toEqual([]);

  const s6 = await startLane();
  const exits6: Array<{ reason: string }> = [];
  s6.lane.on("exit", (info) => exits6.push(info));
  await expect(s6.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s6.child.stdout.write("a".repeat(8 * 1024 * 1024 + 16));
  expect(exits6).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  // 6. stdout EOF flush delivers trailing newline-less event before delayed exit settlement
  const s7 = await startLane();
  const trace7: string[] = [];
  s7.lane.on("runtime_event", (ev) => trace7.push(`event:${ev.kind}`));
  s7.lane.on("exit", (info) => trace7.push(`exit:${info.reason}`));
  await expect(s7.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  s7.child.stdout.write(JSON.stringify({
    event: { kind: "turn_end", sessionId: "s", turnOwner: "sdk:1", outcome: "success" },
  }));
  s7.child.emit("exit", 0, null);
  setImmediate(() => { s7.child.stdout.end(); });
  await vi.waitFor(() => expect(trace7).toEqual(["event:turn_end", "exit:runtime_exit"]));

  // 7. Oversized outgoing send rejects without killing active worker; malformed stdout & error events handled
  const s8 = await startLane();
  const events8: unknown[] = [];
  s8.lane.on("runtime_event", (ev) => events8.push(ev));
  await expect(s8.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
  await expect(s8.lane.send({ text: "x".repeat(8 * 1024 * 1024 + 32), mode: "busy" }))
    .rejects.toThrow("protocol limit");
  s8.child.stdout.write(`${JSON.stringify({ event: { kind: "error", message: "boom" } })}\n`);
  expect(events8).toHaveLength(1);
  const exits8: Array<{ reason: string }> = [];
  s8.lane.on("exit", (info) => exits8.push(info));
  s8.child.stdout.write("{malformed-json\n");
  expect(exits8).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);

  // 8. Pre-start SdkRequestError (authentication_required) & non-ok admission suppress exit
  const authWorker = worker();
  let authBuf = "";
  authWorker.child.stdin.on("data", (chunk) => {
    authBuf += chunk.toString();
    if (authBuf.includes("\n")) {
      const req = JSON.parse(authBuf.trim()) as { id: number };
      authWorker.child.stdout.write(`${JSON.stringify({
        id: req.id,
        error: { code: "authentication_required", message: "login required" },
      })}\n`);
    }
  });
  await expect(authWorker.lane.start({ text: "hi" }))
    .resolves.toMatchObject({ ok: false, reason: "authentication" });

  const preProto = worker();
  preProto.child.stdout.write("{bad-pre-start\n");
  expect(preProto.child.stdout.readable).toBe(true);

  // 9. P1-1: activation-window worker_error / exit / stdin error arriving right after send result
  //    in the same chunk or before start() resumes still emits runtime_exit instead of hanging.
  for (const mode of ["worker_error", "exit", "stdin_error"] as const) {
    const aw = worker();
    const awExits: Array<{ code: number | null; signal: string | null; reason: string }> = [];
    aw.lane.on("exit", (info) => awExits.push(info));
    let awBuf = "";
    aw.child.stdin.on("data", (chunk) => {
      awBuf += chunk.toString();
      let idx = awBuf.indexOf("\n");
      while (idx !== -1) {
        const line = awBuf.slice(0, idx).trim();
        awBuf = awBuf.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "open") {
            aw.child.stdout.write(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`);
          } else if (req.method === "send") {
            const okLine = `${JSON.stringify({
              id: req.id,
              result: { ok: true, acceptedAs: "prompt", receipt: "sdk:1" },
            })}\n`;
            if (mode === "worker_error") {
              aw.child.stdout.write(
                `${okLine}${JSON.stringify({ event: { kind: "worker_error", message: "drop" } })}\n`,
              );
            } else if (mode === "exit") {
              aw.child.stdout.write(okLine);
              aw.child.stdout.end();
              aw.child.emit("exit", 17, null);
            } else {
              aw.child.stdout.write(okLine);
              aw.child.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
            }
          }
        }
        idx = awBuf.indexOf("\n");
      }
    });
    await expect(aw.lane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(awExits).toHaveLength(1));
    expect(awExits[0]?.reason).toBe("runtime_exit");
    if (mode === "exit") expect(awExits[0]?.code).toBe(17);
  }
});

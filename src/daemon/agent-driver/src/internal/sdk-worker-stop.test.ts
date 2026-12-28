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
import { SdkWorkerLane } from "./sdk-worker-lane.js";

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
  ["darwin", true, 10_000],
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
    const rejection = expect(pending).rejects.toThrow("SDK open did not acknowledge before its deadline");
    await vi.advanceTimersByTimeAsync(expectedMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
  },
);

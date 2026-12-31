import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const createDaemonMock = vi.hoisted(() => vi.fn());

vi.mock("../daemon/create-daemon.js", () => ({ createDaemon: createDaemonMock }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, chmodSync: vi.fn(actual.chmodSync), fchmodSync: vi.fn(actual.fchmodSync) };
});

import type { PreparedDaemon } from "./daemon-runner";
import { runPreparedDaemon } from "./daemon-runner";

describe("daemon runner secure log initialization", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    createDaemonMock.mockReset();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects initialization and never reports ready when a log generation cannot be secured", async () => {
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-security-"));
    dirs.push(daemonDir);
    fs.chmodSync(daemonDir, 0o700);
    fs.writeFileSync(path.join(daemonDir, "daemon.log.1"), "old sensitive log\n");
    fs.chmodSync(path.join(daemonDir, "daemon.log.1"), 0o644);
    vi.mocked(fs.chmodSync).mockClear();
    vi.mocked(fs.fchmodSync).mockClear();
    if (process.platform === "win32") {
      vi.mocked(fs.chmodSync)
        .mockImplementationOnce(() => {})
        .mockImplementationOnce(() => { throw new Error("chmod denied"); });
    } else {
      vi.mocked(fs.fchmodSync).mockImplementationOnce(() => { throw new Error("chmod denied"); });
    }
    const releaseOwnership = vi.fn();
    const onReady = vi.fn();
    const prepared = {
      machineId: "machine-1",
      machineKey: "cmk_secret",
      serverUrl: "http://server",
      wsUrl: "wss://server/ws?token=secret",
      baseDir: daemonDir,
      daemonDir,
      statusFilePath: path.join(daemonDir, "status.json"),
      agentCliPath: undefined,
      runtimeReport: [],
      healthyRuntimeIds: [],
      hostname: "host",
      platform: "test",
      arch: "test",
      osRelease: "test",
      daemonVersion: "1.0.0",
      ownerToken: "owner",
      startedAt: new Date().toISOString(),
    } satisfies PreparedDaemon;

    await expect(runPreparedDaemon(prepared, {
      foreground: false,
      releaseOwnership,
      onReady,
    })).rejects.toThrow("failed to secure daemon log generations");

    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(onReady).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(daemonDir, "daemon.log.1"), "utf8")).toBe("old sensitive log\n");
  });

  it.each(["daemon.log", "daemon.log.1"])("rejects a %s symlink without touching its target", async (generation) => {
    if (process.platform === "win32") return;
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-symlink-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-outside-"));
    dirs.push(daemonDir, outsideDir);
    const outside = path.join(outsideDir, "outside.log");
    fs.writeFileSync(outside, "outside stays unchanged\n", { mode: 0o644 });
    const originalMode = fs.statSync(outside).mode & 0o777;
    fs.symlinkSync(outside, path.join(daemonDir, generation));
    const releaseOwnership = vi.fn();
    const onReady = vi.fn();

    await expect(runPreparedDaemon(preparedFor(daemonDir), {
      foreground: false,
      releaseOwnership,
      onReady,
    })).rejects.toThrow("failed to secure daemon log generations");

    expect(fs.readFileSync(outside, "utf8")).toBe("outside stays unchanged\n");
    expect(fs.statSync(outside).mode & 0o777).toBe(originalMode);
    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("rejects a FIFO generation without opening it", async () => {
    if (process.platform === "win32") return;
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-fifo-"));
    dirs.push(daemonDir);
    execFileSync("mkfifo", [path.join(daemonDir, "daemon.log")]);
    const releaseOwnership = vi.fn();
    const onReady = vi.fn();

    await expect(runPreparedDaemon(preparedFor(daemonDir), {
      foreground: false,
      releaseOwnership,
      onReady,
    })).rejects.toThrow("failed to secure daemon log generations");

    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("scrubs credential, bearer, and absolute-path details from initialization failures", async () => {
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-init-error-"));
    dirs.push(daemonDir);
    const rawError = "init cmk_PRIVATE Bearer bearer-secret at /Users/alice/private/socket";
    createDaemonMock.mockRejectedValueOnce(new Error(rawError));
    const releaseOwnership = vi.fn();
    const onReady = vi.fn();

    await expect(runPreparedDaemon(preparedFor(daemonDir), {
      foreground: false,
      releaseOwnership,
      onReady,
    })).rejects.toThrow(rawError);

    const records = fs.readFileSync(path.join(daemonDir, "daemon.log"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const failure = records.find((record) => record.message === "daemon runner initialization failed");
    expect(failure).toMatchObject({
      fields: { errorClass: "Error" },
    });
    expect(failure.fields.error).toContain("[redacted-token]");
    expect(failure.fields.error).toContain("Bearer [redacted]");
    expect(failure.fields.error).toContain("[redacted-path]");
    expect(JSON.stringify(failure)).not.toContain("cmk_PRIVATE");
    expect(JSON.stringify(failure)).not.toContain("bearer-secret");
    expect(JSON.stringify(failure)).not.toContain("/Users/alice/private/socket");
    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(onReady).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "pending-crash.json"))).toBe(true);
  });

  it("flushes pending-crash.json on boot and guards crash marker against secondary shutdown clobber", async () => {
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-crash-"));
    dirs.push(daemonDir);
    fs.chmodSync(daemonDir, 0o700);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const snapshotListeners = () => ({
      unc: [...process.listeners("uncaughtException")],
      rej: [...process.listeners("unhandledRejection")],
      int: [...process.listeners("SIGINT")],
      term: [...process.listeners("SIGTERM")],
    });
    const cleanupNewListeners = (before: ReturnType<typeof snapshotListeners>) => {
      for (const fn of process.listeners("uncaughtException")) {
        if (!before.unc.includes(fn)) {
          process.removeListener("uncaughtException", fn as NodeJS.UncaughtExceptionListener);
        }
      }
      for (const fn of process.listeners("unhandledRejection")) {
        if (!before.rej.includes(fn)) {
          process.removeListener("unhandledRejection", fn as NodeJS.UnhandledRejectionListener);
        }
      }
      for (const fn of process.listeners("SIGINT")) {
        if (!before.int.includes(fn)) process.removeListener("SIGINT", fn as NodeJS.SignalsListener);
      }
      for (const fn of process.listeners("SIGTERM")) {
        if (!before.term.includes(fn)) process.removeListener("SIGTERM", fn as NodeJS.SignalsListener);
      }
    };
    const before1 = snapshotListeners();
    try {
      let capturedReady: (() => void) | undefined;
      createDaemonMock.mockResolvedValueOnce({
        proxyUrl: "http://127.0.0.1:0",
        onOpen: () => {},
        reportMachineUpdateStatus: () => true,
        stop: async () => {},
        localBridge: null,
      });
      void runPreparedDaemon(preparedFor(daemonDir), {
        foreground: true,
        releaseOwnership: vi.fn(),
        onReady: () => { capturedReady?.(); },
      });
      await new Promise<void>((resolve) => { capturedReady = resolve; });
      await new Promise((r) => setImmediate(r));
      const newUnc = process.listeners("uncaughtException").find((fn) => !before1.unc.includes(fn));
      const newRej = process.listeners("unhandledRejection").find((fn) => !before1.rej.includes(fn));
      expect(newUnc).toBeTypeOf("function");
      expect(newRej).toBeTypeOf("function");
      // Primary uncaughtException writes marker; secondary unhandledRejection during shutdown MUST NOT clobber it
      (newUnc as (err: Error) => void)(new Error("boom uncaught"));
      (newRej as (reason: unknown, promise: Promise<unknown>) => void)("secondary string rejection", Promise.resolve());
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
      expect(JSON.parse(fs.readFileSync(path.join(daemonDir, "pending-crash.json"), "utf8"))).toMatchObject({
        name: "daemon.crash",
        stage: "runtime",
        errorCode: "uncaught_exception",
      });
    } finally {
      cleanupNewListeners(before1);
    }

    // Fresh runner: non-Error unhandledRejection writes unhandled_rejection marker safely
    const daemonDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-rej-"));
    dirs.push(daemonDir2);
    fs.chmodSync(daemonDir2, 0o700);
    const before2 = snapshotListeners();
    try {
      exitSpy.mockClear();
      let capturedReady2: (() => void) | undefined;
      createDaemonMock.mockResolvedValueOnce({
        proxyUrl: "http://127.0.0.1:0",
        onOpen: () => {},
        reportMachineUpdateStatus: () => true,
        stop: async () => {},
        localBridge: null,
      });
      void runPreparedDaemon(preparedFor(daemonDir2), {
        foreground: true,
        releaseOwnership: vi.fn(),
        onReady: () => { capturedReady2?.(); },
      });
      await new Promise<void>((resolve) => { capturedReady2 = resolve; });
      const newRej2 = process.listeners("unhandledRejection").find((fn) => !before2.rej.includes(fn));
      expect(newRej2).toBeTypeOf("function");
      (newRej2 as (reason: unknown, promise: Promise<unknown>) => void)("non-error-rejection", Promise.resolve());
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
      expect(JSON.parse(fs.readFileSync(path.join(daemonDir2, "pending-crash.json"), "utf8"))).toMatchObject({
        name: "daemon.crash",
        stage: "runtime",
        errorCode: "unhandled_rejection",
      });
    } finally {
      cleanupNewListeners(before2);
      exitSpy.mockRestore();
    }
  });

  it("P1-1 & P1-2: invokes onInitFailed and sends 0 HTTP requests when analyticsServerUrl is empty", async () => {
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-ws-only-"));
    dirs.push(daemonDir);
    fs.chmodSync(daemonDir, 0o700);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const onInitFailed = vi.fn();
    createDaemonMock.mockRejectedValueOnce(new Error("init boom"));

    await expect(runPreparedDaemon({ ...preparedFor(daemonDir), analyticsServerUrl: "" }, {
      foreground: false,
      onInitFailed,
      releaseOwnership: vi.fn(),
    })).rejects.toThrow("init boom");
    expect(onInitFailed).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "pending-crash.json"))).toBe(false);

    // Crash path with analyticsServerUrl: "" also writes no crash marker and makes 0 HTTP requests
    const daemonDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-ws-only-crash-"));
    dirs.push(daemonDir2);
    fs.chmodSync(daemonDir2, 0o700);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const beforeUnc = [...process.listeners("uncaughtException")];
    const beforeRej = [...process.listeners("unhandledRejection")];
    const beforeInt = [...process.listeners("SIGINT")];
    const beforeTerm = [...process.listeners("SIGTERM")];
    try {
      let capturedReady: (() => void) | undefined;
      createDaemonMock.mockResolvedValueOnce({
        proxyUrl: "http://127.0.0.1:0",
        onOpen: () => {},
        reportMachineUpdateStatus: () => true,
        stop: async () => {},
        localBridge: null,
      });
      void runPreparedDaemon({ ...preparedFor(daemonDir2), analyticsServerUrl: "" }, {
        foreground: true,
        releaseOwnership: vi.fn(),
        onReady: () => { capturedReady?.(); },
      });
      await new Promise<void>((resolve) => { capturedReady = resolve; });
      expect(createDaemonMock).toHaveBeenLastCalledWith(expect.objectContaining({ analyticsServerUrl: "" }));
      const newUnc = process.listeners("uncaughtException").find((fn) => !beforeUnc.includes(fn));
      (newUnc as (err: Error) => void)(new Error("ws-only crash"));
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(daemonDir2, "pending-crash.json"))).toBe(false);
    } finally {
      for (const fn of process.listeners("uncaughtException")) {
        if (!beforeUnc.includes(fn)) {
          process.removeListener("uncaughtException", fn as NodeJS.UncaughtExceptionListener);
        }
      }
      for (const fn of process.listeners("unhandledRejection")) {
        if (!beforeRej.includes(fn)) {
          process.removeListener("unhandledRejection", fn as NodeJS.UnhandledRejectionListener);
        }
      }
      for (const fn of process.listeners("SIGINT")) {
        if (!beforeInt.includes(fn)) process.removeListener("SIGINT", fn as NodeJS.SignalsListener);
      }
      for (const fn of process.listeners("SIGTERM")) {
        if (!beforeTerm.includes(fn)) process.removeListener("SIGTERM", fn as NodeJS.SignalsListener);
      }
      exitSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});

function preparedFor(daemonDir: string): PreparedDaemon {
  return {
    machineId: "cm_machine_security_test",
    machineKey: "cmk_secret",
    serverUrl: "http://server",
    wsUrl: "wss://server/ws?token=secret",
    baseDir: daemonDir,
    daemonDir,
    statusFilePath: path.join(daemonDir, "status.json"),
    agentCliPath: undefined,
    runtimeReport: [],
    healthyRuntimeIds: [],
    hostname: "host",
    platform: "test",
    arch: "test",
    osRelease: "test",
    daemonVersion: "1.0.0",
    ownerToken: "owner",
    startedAt: new Date().toISOString(),
  };
}

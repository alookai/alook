import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { pendingCrashMarkerPath, reportBootOrCrashFailure } from "../telemetry/native-analytics.js";

const boundary = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: boundary.spawn }));
vi.mock("../discovery.js", async (original) => ({ ...await original<typeof import("../discovery.js")>(),
  detectRuntimes: vi.fn(async () => []), resolveAlookCliPathWithFallback: vi.fn(() => undefined) }));
import { daemonResume, daemonRunFromIpc, daemonStart, daemonStartById } from "./daemon-start";
import { writePathSnapshot } from "./path-snapshot-cache";
import { detectRuntimes } from "../discovery.js";
import { readDaemonVersion } from "../version";
import { readPathEnv } from "@alook/shared/child-env";

let baseDir: string;
beforeEach(() => { baseDir = mkdtempSync(join(tmpdir(), "alook-resume-spawn-")); boundary.spawn.mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(baseDir, { recursive: true, force: true }); });

const FIXTURE_ENDPOINTS = { serverUrl: "http://fixture.invalid", wsUrl: "ws://fixture.invalid" };

function seedCredential(
  machineId: string,
  credential: string,
  extra: Record<string, unknown> = {},
): { machineDir: string; recordPath: string; record: string } {
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  const recordPath = join(baseDir, "daemons", `${machineId}.credential.json`);
  const record = JSON.stringify({
    schemaVersion: 1,
    credential,
    machineId,
    ...FIXTURE_ENDPOINTS,
    daemonVersion: readDaemonVersion(),
    ...extra,
  });
  writeFileSync(recordPath, record, { mode: 0o600 });
  return { machineDir, recordPath, record };
}

function makeSpawnChild(
  machineId: string,
  pid: number,
  options: {
    autoAck?: boolean;
    kill?: ChildProcess["kill"];
    onPrepared?: (message: any, child: ChildProcess) => void;
  } = {},
): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const autoAck = options.autoAck ?? true;
  Object.assign(child, {
    pid,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: options.kill ?? vi.fn(),
    send: vi.fn((message, callback) => {
      options.onPrepared?.(message, child);
      callback();
      if (autoAck) {
        queueMicrotask(() =>
          child.emit("message", {
            pid: child.pid,
            machineId,
            startedAt: message.prepared.startedAt,
            logPath: "fixture.log",
          }),
        );
      }
    }),
  });
  return child;
}

it.each(["0", "1"])("resumes with the current executable and an owned startup receipt, wrapper=%s", async (wrapper) => {
  const machineId = "cm_resume_spawn_fixture";
  const { machineDir, recordPath, record } = seedCredential(machineId, "cmk_resume_spawn_fixture", {
    installSource: "npm",
  });
  const child = makeSpawnChild(machineId, 424242, {
    onPrepared: (message, proc) => {
      expect(message.type).toBe("daemon:prepared");
      expect(JSON.parse(readFileSync(join(machineDir, "daemon.pid"), "utf8"))).toMatchObject({
        pid: proc.pid,
        machineId,
        ownerToken: message.prepared.ownerToken,
      });
    },
  });
  boundary.spawn.mockReturnValue(child);
  vi.stubEnv("ALOOK_DAEMON_PACKAGE_WRAPPER", wrapper);
  await daemonResume({ id: machineId, baseDir, requestId: "resume_spawn_fixture" });
  expect(boundary.spawn).toHaveBeenCalledExactlyOnceWith(
    process.execPath,
    [...process.execArgv, process.argv[1], ...(wrapper === "1" ? ["run"] : ["daemon", "run"])],
    expect.objectContaining({ detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] }),
  );
  expect(readFileSync(recordPath, "utf8")).toBe(record);
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

it("strips injected self-update proxy keys, marker, and npm-exec lifecycle keys from the runner spawned by daemonResume while preserving explicit user proxy and npm_config_*", async () => {
  const machineId = "cm_resume_strip_env";
  seedCredential(machineId, "cmk_resume_strip_env");
  boundary.spawn.mockReturnValue(makeSpawnChild(machineId, 424244));
  const envEntries: Record<string, string> = {
    HTTP_PROXY: "http://127.0.0.1:7890",
    http_proxy: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://explicit-proxy:8080",
    ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS: "HTTP_PROXY",
    npm_config_prefer_online: "true",
    npm_execpath: "/mock/npm-cli.js",
    npm_node_execpath: "/usr/bin/node",
    npm_command: "exec",
    npm_lifecycle_event: "exec",
    npm_package_name: "@alook/daemon",
    npm_config_registry: "https://registry.npmmirror.com",
    npm_config_proxy: "http://corp:8080",
  };
  for (const [key, value] of Object.entries(envEntries)) vi.stubEnv(key, value);

  await daemonResume({ id: machineId, baseDir, requestId: "resume_strip_env_1234" });

  const spawnedEnv = (boundary.spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env;
  for (const stripped of [
    "HTTP_PROXY",
    "http_proxy",
    "ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS",
    "npm_config_prefer_online",
    "npm_execpath",
    "npm_node_execpath",
    "npm_command",
    "npm_lifecycle_event",
    "npm_package_name",
  ]) {
    expect(spawnedEnv?.[stripped]).toBeUndefined();
  }
  expect(spawnedEnv?.HTTPS_PROXY).toBe("http://explicit-proxy:8080");
  expect(spawnedEnv?.npm_config_registry ?? spawnedEnv?.NPM_CONFIG_REGISTRY).toBe("https://registry.npmmirror.com");
  expect(spawnedEnv?.npm_config_proxy ?? spawnedEnv?.NPM_CONFIG_PROXY).toBe("http://corp:8080");
});

it("arms ALOOK_DAEMON_TEST_RECEIPT_TIMEOUT_MS only after daemon:accepted arrives", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("ALOOK_DAEMON_TEST_RECEIPT_TIMEOUT_MS", "200");

  const machineId = "cm_coldstart_timeout_fixture";
  seedCredential(machineId, "cmk_coldstart_timeout_fixture", { ownerUserId: "u_coldstart_fixture" });

  let preparedSent = false;
  let child!: ChildProcess;
  const kill = vi.fn((signal?: NodeJS.Signals | number) => {
    Object.assign(child, { signalCode: signal === "SIGKILL" ? "SIGKILL" : "SIGTERM" });
    queueMicrotask(() => child.emit("exit", null, child.signalCode));
    return true;
  });
  child = makeSpawnChild(machineId, 424243, {
    autoAck: false,
    kill: kill as unknown as ChildProcess["kill"],
    onPrepared: () => {
      preparedSent = true;
    },
  });
  boundary.spawn.mockReturnValue(child);

  const startPromise = daemonStart({
    machineKey: "cmk_coldstart_timeout_fixture",
    ...FIXTURE_ENDPOINTS,
    baseDir,
  });
  const settled = startPromise.then(
    () => ({ ok: true as const }),
    (error: Error) => ({ ok: false as const, error }),
  );

  await vi.waitFor(() => expect(preparedSent).toBe(true));

  // Slow cold-start (2500ms > 200ms test timeout) must not terminate before daemon:accepted.
  await vi.advanceTimersByTimeAsync(2500);
  expect(kill).not.toHaveBeenCalled();

  child.emit("message", { type: "daemon:accepted", pid: child.pid, machineId });
  await vi.advanceTimersByTimeAsync(199);
  expect(kill).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  const outcome = await settled;
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error.message).toContain("daemon start timed out");
  expect(kill).toHaveBeenCalledWith("SIGTERM");
});

it("merges fresh Windows Registry Path before detectRuntimes and passes it to the spawned daemon runner", async () => {
  const machineId = "cm_win_path_merge_1";
  seedCredential(machineId, "cmk_win_path_merge_1", { ownerUserId: "u_win_path" });
  boundary.spawn.mockReturnValue(makeSpawnChild(machineId, 424250));

  const originalEnvSnapshot = { ...process.env };
  const addedDir = "C:\\Users\\user\\AppData\\Local\\agy\\bin";
  const isolatedKeys = new Set([
    "PATH",
    "USERPROFILE",
    "HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "PNPM_HOME",
    "SCOOP",
    "BUN_INSTALL",
    "VOLTA_HOME",
    "NVM_SYMLINK",
    "FNM_MULTISHELL_PATH",
    "FNM_DIR",
    "CARGO_HOME",
  ]);
  for (const key of Object.keys(process.env)) {
    if (isolatedKeys.has(key.toUpperCase())) delete process.env[key];
  }
  process.env.Path = "C:\\Windows\\System32";

  let pathSeenByDetectRuntimes: string | undefined;
  vi.mocked(detectRuntimes).mockImplementationOnce(async () => {
    pathSeenByDetectRuntimes = readPathEnv(process.env);
    return [];
  });

  try {
    const readEnvironment = vi.fn(async () => ({
      PATH: `c:\\windows\\system32;${addedDir}`,
    }));
    const callerRunnerEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32", CUSTOM_FLAG: "keep" };
    await daemonStart({
      machineKey: "cmk_win_path_merge_1",
      ...FIXTURE_ENDPOINTS,
      baseDir,
      platform: "win32",
      runnerEnv: callerRunnerEnv,
      readEnvironment,
    });

    expect(readEnvironment).toHaveBeenCalledTimes(1);
    expect(pathSeenByDetectRuntimes).toBe(`C:\\Windows\\System32;${addedDir}`);
    const spawnedEnv = (boundary.spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(readPathEnv(spawnedEnv)).toBe(`C:\\Windows\\System32;${addedDir}`);
    expect(spawnedEnv?.CUSTOM_FLAG).toBe("keep");
    expect(callerRunnerEnv.Path).toBe("C:\\Windows\\System32");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnvSnapshot)) delete process.env[key];
    }
    Object.assign(process.env, originalEnvSnapshot);
  }
});

it("fails open on Windows PATH refresh error and skips shell refresh on non-win32", async () => {
  const machineId = "cm_win_path_failopen";
  seedCredential(machineId, "cmk_win_path_failopen", { ownerUserId: "u_win_path" });
  boundary.spawn
    .mockReturnValueOnce(makeSpawnChild(machineId, 424251))
    .mockReturnValueOnce(makeSpawnChild(machineId, 424252));

  const failingRead = vi.fn(async () => {
    throw new Error("environment_unavailable", { cause: "timeout" });
  });
  await daemonStart({
    machineKey: "cmk_win_path_failopen",
    ...FIXTURE_ENDPOINTS,
    baseDir,
    platform: "win32",
    readEnvironment: failingRead,
  });
  expect(failingRead).toHaveBeenCalledTimes(1);
  expect(boundary.spawn).toHaveBeenCalledTimes(1);

  const posixRead = vi.fn(async () => ({ PATH: "/opt/extra" }));
  await daemonStart({
    machineKey: "cmk_win_path_failopen",
    ...FIXTURE_ENDPOINTS,
    baseDir,
    platform: "darwin",
    readEnvironment: posixRead,
  });
  expect(posixRead).not.toHaveBeenCalled();
  expect(boundary.spawn).toHaveBeenCalledTimes(2);
});

it("activates cmt_ token, passes windowsHide/installSource/startupReceiptPath, and uses cached PATH snapshot on warm start", async () => {
  const machineId = "cm_cmt_spawn_1";
  const receiptPath = join(baseDir, "daemons", machineId, "startup-receipt.json");
  writePathSnapshot(baseDir, ["C:\\Users\\alice\\AppData\\Local\\tool\\bin"], { platform: "win32" });

  let preparedInstallSource: string | undefined;
  let preparedReceiptPath: string | undefined;
  let preparedBootTiming: Record<string, unknown> | undefined;
  boundary.spawn.mockReturnValue(
    makeSpawnChild(machineId, 424260, {
      onPrepared: (message) => {
        preparedInstallSource = message.prepared.installSource;
        preparedReceiptPath = message.prepared.startupReceiptPath;
        preparedBootTiming = message.prepared.bootTiming;
      },
    }),
  );

  const readEnvironment = vi.fn(async () => ({ PATH: "C:\\Unused" }));
  const fetchMock = vi.fn(async () =>
    new Response(
      JSON.stringify({
        machineId,
        ownerUserId: "u_alice",
        credential: "cmk_activated_live_1",
        expiresAt: null,
        sessionOutcome: "committed",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);

  await daemonStart({
    machineKey: "cmt_pair_spawn_1",
    ...FIXTURE_ENDPOINTS,
    baseDir,
    platform: "win32",
    installSource: "managed-slot",
    startupReceiptPath: receiptPath,
    readEnvironment,
  });

  // Warm cached PATH snapshot avoids synchronous shell/registry spawn.
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(preparedInstallSource).toBe("managed-slot");
  expect(preparedReceiptPath).toBe(receiptPath);
  expect(preparedBootTiming).toEqual({
    pathRefreshMs: expect.any(Number),
    pathSource: "cache",
    discoveryTotalMs: expect.any(Number),
    healthyCount: expect.any(Number),
    slowestProbeId: expect.any(String),
    slowestProbeMs: expect.any(Number),
  });
  expect(JSON.stringify(preparedBootTiming)).not.toContain("alice");
  expect(JSON.stringify(preparedBootTiming)).not.toContain("C:\\");
  expect(boundary.spawn).toHaveBeenCalledWith(
    process.execPath,
    expect.any(Array),
    expect.objectContaining({ detached: true, windowsHide: true }),
  );
  const savedCred = JSON.parse(readFileSync(join(baseDir, "daemons", `${machineId}.credential.json`), "utf8"));
  expect(savedCred).toMatchObject({
    machineId,
    ownerUserId: "u_alice",
    credential: "cmk_activated_live_1",
    installSource: "managed-slot",
  });
});

it("daemonStartById uses actual invocation installSource instead of inheriting stale managed-slot from disk", async () => {
  const machineId = "cm_start_by_id_source";
  const { recordPath } = seedCredential(machineId, "cmk_start_by_id_source", {
    ownerUserId: "u_alice",
    installSource: "managed-slot",
  });

  let preparedInstallSource: string | undefined;
  boundary.spawn.mockReturnValue(
    makeSpawnChild(machineId, 424261, {
      onPrepared: (message) => {
        preparedInstallSource = message.prepared.installSource;
      },
    }),
  );
  vi.stubEnv("ALOOK_INSTALL_SOURCE", "");

  await daemonStartById({ id: machineId, baseDir });

  expect(preparedInstallSource).toBe("npm");
  const updatedCred = JSON.parse(readFileSync(recordPath, "utf8"));
  expect(updatedCred.installSource).toBe("npm");
});

it("P1-1: avoids double-reporting or clobbering runner/init_failed when background child reports failure", async () => {
  const machineId = "cm_single_owner_init";
  seedCredential(machineId, "cmk_single_owner_init", {
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
  });
  const postedEvents: Array<Record<string, unknown>> = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { events: Array<Record<string, unknown>> };
    postedEvents.push(...body.events);
    return new Response(null, { status: 204 });
  });

  // 1. Online: child reports runner/init_failed and sends daemon:init_failed -> parent emits 0 extra events
  boundary.spawn.mockReturnValueOnce(
    makeSpawnChild(machineId, 424271, {
      autoAck: false,
      onPrepared: (message, child) => {
        void (async () => {
          child.emit("message", { type: "daemon:accepted", pid: child.pid, machineId });
          await reportBootOrCrashFailure({
            baseDir,
            serverUrl: message.prepared.analyticsServerUrl,
            appVersion: message.prepared.daemonVersion,
            name: "daemon.boot",
            stage: "runner",
            errorCode: "init_failed",
          });
          child.emit("message", { type: "daemon:init_failed", pid: child.pid, machineId });
          (child as { exitCode: number | null }).exitCode = 1;
          child.emit("exit", 1, null);
        })();
      },
    }),
  );
  await expect(daemonStart({
    machineKey: "cmk_single_owner_init",
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
    baseDir,
  })).rejects.toThrow(/daemon child exited before ready/);
  expect(postedEvents).toHaveLength(1);
  expect(postedEvents[0]).toMatchObject({ name: "daemon.boot", target: "runner", errorCode: "init_failed" });

  // 2. Offline: child writes runner/init_failed marker -> parent does NOT clobber it with spawn/spawn_failed
  fetchSpy.mockImplementation(async () => new Response(null, { status: 503 }));
  boundary.spawn.mockReturnValueOnce(
    makeSpawnChild(machineId, 424272, {
      autoAck: false,
      onPrepared: (message, child) => {
        void (async () => {
          child.emit("message", { type: "daemon:accepted", pid: child.pid, machineId });
          await reportBootOrCrashFailure({
            baseDir,
            serverUrl: message.prepared.analyticsServerUrl,
            appVersion: message.prepared.daemonVersion,
            name: "daemon.boot",
            stage: "runner",
            errorCode: "init_failed",
          });
          child.emit("message", { type: "daemon:init_failed", pid: child.pid, machineId });
          (child as { exitCode: number | null }).exitCode = 1;
          child.emit("exit", 1, null);
        })();
      },
    }),
  );
  await expect(daemonStart({
    machineKey: "cmk_single_owner_init",
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
    baseDir,
  })).rejects.toThrow(/daemon child exited before ready/);
  expect(JSON.parse(readFileSync(pendingCrashMarkerPath(baseDir), "utf8"))).toMatchObject({
    name: "daemon.boot", stage: "runner", errorCode: "init_failed",
  });

  // 3. Genuine pre-init child exit (without daemon:init_failed) & !child.pid are still reported by parent
  boundary.spawn.mockReturnValueOnce(
    makeSpawnChild(machineId, 424273, {
      autoAck: false,
      onPrepared: (_message, child) => {
        queueMicrotask(() => {
          (child as { exitCode: number | null }).exitCode = 1;
          child.emit("exit", 1, null);
        });
      },
    }),
  );
  await expect(daemonStart({
    machineKey: "cmk_single_owner_init",
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
    baseDir,
  })).rejects.toThrow(/daemon child exited before ready/);
  expect(JSON.parse(readFileSync(pendingCrashMarkerPath(baseDir), "utf8"))).toMatchObject({
    name: "daemon.boot", stage: "spawn", errorCode: "spawn_failed",
  });

  rmSync(pendingCrashMarkerPath(baseDir), { force: true });
  boundary.spawn.mockReturnValueOnce({ pid: undefined } as unknown as ChildProcess);
  await expect(daemonStart({
    machineKey: "cmk_single_owner_init",
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
    baseDir,
  })).rejects.toThrow("failed to spawn daemon child");
  expect(JSON.parse(readFileSync(pendingCrashMarkerPath(baseDir), "utf8"))).toMatchObject({
    name: "daemon.boot", stage: "spawn", errorCode: "spawn_failed",
  });
  fetchSpy.mockRestore();
});

it("P1-2: passes empty analyticsServerUrl and makes 0 HTTP requests in --ws-url-only mode", async () => {
  const machineId = "cm_self_hosted_ws_only";
  seedCredential(machineId, "cmk_self_hosted_ws_only", {
    ownerUserId: "u_self",
    serverUrl: "https://alook.ai",
    wsUrl: "wss://self-hosted.example/ws",
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  let observedAnalyticsUrl: string | undefined;
  boundary.spawn.mockReturnValueOnce(
    makeSpawnChild(machineId, 424280, {
      autoAck: false,
      onPrepared: (message, child) => {
        observedAnalyticsUrl = message.prepared.analyticsServerUrl;
        queueMicrotask(() => {
          (child as { exitCode: number | null }).exitCode = 1;
          child.emit("exit", 1, null);
        });
      },
    }),
  );
  await expect(daemonStart({
    machineKey: "cmk_self_hosted_ws_only",
    wsUrl: "wss://self-hosted.example/ws",
    baseDir,
  })).rejects.toThrow(/daemon child exited before ready/);
  expect(observedAnalyticsUrl).toBe("");
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(existsSync(pendingCrashMarkerPath(baseDir))).toBe(false);

  boundary.spawn.mockReturnValueOnce({ pid: undefined } as unknown as ChildProcess);
  await expect(daemonStart({
    machineKey: "cmk_self_hosted_ws_only",
    wsUrl: "wss://self-hosted.example/ws",
    baseDir,
  })).rejects.toThrow("failed to spawn daemon child");
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(existsSync(pendingCrashMarkerPath(baseDir))).toBe(false);
  fetchSpy.mockRestore();
});

it("handles IPC edge cases (missing IPC, invalid ack/receipt) and daemonRunFromIpc init_failed", async () => {
  const machineId = "cm_ipc_edge_cases";
  seedCredential(machineId, "cmk_ipc_edge_cases", {
    ownerUserId: "u_ipc",
    serverUrl: "http://127.0.0.1:45199",
    wsUrl: "ws://127.0.0.1:45199/ws",
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    // 1. Child with no IPC send method
    const noIpcChild = Object.assign(new EventEmitter(), {
      pid: 424290, exitCode: 1, signalCode: null, kill: vi.fn(), unref: vi.fn(),
    }) as unknown as ChildProcess;
    boundary.spawn.mockReturnValueOnce(noIpcChild);
    await expect(daemonStart({
      machineKey: "cmk_ipc_edge_cases", serverUrl: "http://127.0.0.1:45199", wsUrl: "ws://127.0.0.1:45199/ws", baseDir,
    })).rejects.toThrow(/no IPC channel/);

    // 2. Child returns invalid prepared ack
    boundary.spawn.mockReturnValueOnce(makeSpawnChild(machineId, 424291, {
      autoAck: false,
      onPrepared: (_m, child) => {
        queueMicrotask(() => {
          child.emit("message", { type: "daemon:accepted", pid: 999, machineId });
          (child as { exitCode: number | null }).exitCode = 1;
        });
      },
    }));
    await expect(daemonStart({
      machineKey: "cmk_ipc_edge_cases", serverUrl: "http://127.0.0.1:45199", wsUrl: "ws://127.0.0.1:45199/ws", baseDir,
    })).rejects.toThrow(/invalid prepared acknowledgment/);

    // 3. Child returns invalid start receipt
    boundary.spawn.mockReturnValueOnce(makeSpawnChild(machineId, 424292, {
      autoAck: false,
      onPrepared: (_m, child) => {
        queueMicrotask(() => {
          child.emit("message", { pid: 999, machineId, startedAt: "wrong", logPath: "x.log" });
          (child as { exitCode: number | null }).exitCode = 1;
        });
      },
    }));
    await expect(daemonStart({
      machineKey: "cmk_ipc_edge_cases", serverUrl: "http://127.0.0.1:45199", wsUrl: "ws://127.0.0.1:45199/ws", baseDir,
    })).rejects.toThrow(/invalid start receipt/);

    // 4. Real daemonRunFromIpc sends daemon:init_failed when runPreparedDaemon fails
    const sentMsgs: unknown[] = [];
    const fakeIpc = Object.assign(new EventEmitter(), {
      pid: process.pid,
      connected: true,
      disconnect: vi.fn(),
      send: vi.fn((msg: unknown, cb?: () => void) => {
        sentMsgs.push(msg);
        cb?.();
        return true;
      }),
    });
    const daemonDir = join(baseDir, "daemons", machineId);
    const ownerToken = "tok_ipc_init_fail";
    writeFileSync(join(daemonDir, "daemon.pid"), JSON.stringify({
      pid: process.pid, machineId, startedAt: "2026-12-31T00:00:00.000Z", ownerToken,
    }));
    const runPromise = daemonRunFromIpc(fakeIpc as unknown as typeof process);
    fakeIpc.emit("message", {
      type: "daemon:prepared",
      prepared: {
        machineId,
        machineKey: "cmk_ipc_edge_cases",
        serverUrl: "http://127.0.0.1:45199",
        analyticsServerUrl: "",
        wsUrl: "not-a-valid-ws-url",
        baseDir,
        daemonDir,
        statusFilePath: join(daemonDir, "status.json"),
        agentCliPath: undefined,
        runtimeReport: [],
        healthyRuntimeIds: [],
        hostname: "h",
        platform: process.platform,
        arch: process.arch,
        osRelease: "1",
        daemonVersion: readDaemonVersion(),
        ownerToken,
        startedAt: "2026-12-31T00:00:00.000Z",
      },
    });
    await expect(runPromise).rejects.toThrow();
    expect(sentMsgs).toContainEqual({ type: "daemon:init_failed", pid: process.pid, machineId });
  } finally {
    fetchSpy.mockRestore();
  }
});

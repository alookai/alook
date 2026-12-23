import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

const boundary = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: boundary.spawn }));
vi.mock("../discovery.js", async (original) => ({ ...await original<typeof import("../discovery.js")>(),
  detectRuntimes: vi.fn(async () => []), resolveAlookCliPathWithFallback: vi.fn(() => undefined) }));
import { daemonResume, daemonStart, daemonStartById } from "./daemon-start";
import { writePathSnapshot } from "./path-snapshot-cache";
import { detectRuntimes } from "../discovery.js";
import { readDaemonVersion } from "../version";
import { readPathEnv } from "@alook/shared/child-env";

let baseDir: string;
beforeEach(() => { baseDir = mkdtempSync(join(tmpdir(), "alook-resume-spawn-")); boundary.spawn.mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(baseDir, { recursive: true, force: true }); });

it.each(["0", "1"])("resumes with the current executable and an owned startup receipt, wrapper=%s", async (wrapper) => {
  const machineId = "cm_resume_spawn_fixture";
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  const recordPath = join(baseDir, "daemons", `${machineId}.credential.json`);
  const record = JSON.stringify({ schemaVersion: 1, credential: "cmk_resume_spawn_fixture", machineId,
    serverUrl: "http://fixture.invalid", wsUrl: "ws://fixture.invalid", daemonVersion: readDaemonVersion(), installSource: "npm" });
  writeFileSync(recordPath, record, { mode: 0o600 });
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { pid: 424242, exitCode: null, signalCode: null, unref: vi.fn(), kill: vi.fn(),
    send: vi.fn((message, callback) => {
      expect(message.type).toBe("daemon:prepared");
      expect(JSON.parse(readFileSync(join(machineDir, "daemon.pid"), "utf8"))).toMatchObject({
        pid: child.pid, machineId, ownerToken: message.prepared.ownerToken,
      });
      callback();
      queueMicrotask(() => child.emit("message", { pid: child.pid, machineId, startedAt: message.prepared.startedAt, logPath: "fixture.log" }));
    }) });
  boundary.spawn.mockReturnValue(child);
  vi.stubEnv("ALOOK_DAEMON_PACKAGE_WRAPPER", wrapper);
  await daemonResume({ id: machineId, baseDir, requestId: "resume_spawn_fixture" });
  expect(boundary.spawn).toHaveBeenCalledExactlyOnceWith(process.execPath,
    [...process.execArgv, process.argv[1], ...(wrapper === "1" ? ["run"] : ["daemon", "run"])],
    expect.objectContaining({ detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] }));
  expect(readFileSync(recordPath, "utf8")).toBe(record);
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.kill).not.toHaveBeenCalled();
});

it("strips injected self-update proxy keys, marker, and npm-exec lifecycle keys from the runner spawned by daemonResume while preserving explicit user proxy and npm_config_*", async () => {
  const machineId = "cm_resume_strip_env";
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(join(baseDir, "daemons", `${machineId}.credential.json`), JSON.stringify({
    schemaVersion: 1,
    credential: "cmk_resume_strip_env",
    machineId,
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
    daemonVersion: readDaemonVersion(),
  }), { mode: 0o600 });
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    pid: 424244,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn(),
    send: vi.fn((message, callback) => {
      callback();
      queueMicrotask(() => child.emit("message", {
        pid: child.pid,
        machineId,
        startedAt: message.prepared.startedAt,
        logPath: "fixture.log",
      }));
    }),
  });
  boundary.spawn.mockReturnValue(child);
  vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:7890");
  vi.stubEnv("http_proxy", "http://127.0.0.1:7890");
  vi.stubEnv("HTTPS_PROXY", "http://explicit-proxy:8080");
  vi.stubEnv("ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS", "HTTP_PROXY");
  vi.stubEnv("npm_config_prefer_online", "true");
  vi.stubEnv("npm_execpath", "/mock/npm-cli.js");
  vi.stubEnv("npm_node_execpath", "/usr/bin/node");
  vi.stubEnv("npm_command", "exec");
  vi.stubEnv("npm_lifecycle_event", "exec");
  vi.stubEnv("npm_package_name", "@alook/daemon");
  vi.stubEnv("npm_config_registry", "https://registry.npmmirror.com");
  vi.stubEnv("npm_config_proxy", "http://corp:8080");

  await daemonResume({ id: machineId, baseDir, requestId: "resume_strip_env_1234" });

  const spawnedEnv = (boundary.spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env;
  expect(spawnedEnv?.HTTP_PROXY).toBeUndefined();
  expect(spawnedEnv?.http_proxy).toBeUndefined();
  expect(spawnedEnv?.ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS).toBeUndefined();
  expect(spawnedEnv?.npm_config_prefer_online).toBeUndefined();
  expect(spawnedEnv?.npm_execpath).toBeUndefined();
  expect(spawnedEnv?.npm_node_execpath).toBeUndefined();
  expect(spawnedEnv?.npm_command).toBeUndefined();
  expect(spawnedEnv?.npm_lifecycle_event).toBeUndefined();
  expect(spawnedEnv?.npm_package_name).toBeUndefined();
  expect(spawnedEnv?.HTTPS_PROXY).toBe("http://explicit-proxy:8080");
  expect(spawnedEnv?.npm_config_registry ?? spawnedEnv?.NPM_CONFIG_REGISTRY).toBe("https://registry.npmmirror.com");
  expect(spawnedEnv?.npm_config_proxy ?? spawnedEnv?.NPM_CONFIG_PROXY).toBe("http://corp:8080");
});

it("arms ALOOK_DAEMON_TEST_RECEIPT_TIMEOUT_MS only after daemon:accepted arrives", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("ALOOK_DAEMON_TEST_RECEIPT_TIMEOUT_MS", "200");

  const machineId = "cm_coldstart_timeout_fixture";
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(join(baseDir, "daemons", `${machineId}.credential.json`), JSON.stringify({
    schemaVersion: 1,
    credential: "cmk_coldstart_timeout_fixture",
    machineId,
    ownerUserId: "u_coldstart_fixture",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
    daemonVersion: readDaemonVersion(),
  }), { mode: 0o600 });

  const child = new EventEmitter() as ChildProcess;
  const kill = vi.fn((signal?: NodeJS.Signals | number) => {
    Object.assign(child, { signalCode: signal === "SIGKILL" ? "SIGKILL" : "SIGTERM" });
    queueMicrotask(() => child.emit("exit", null, child.signalCode));
    return true;
  });
  let preparedSent = false;
  Object.assign(child, {
    pid: 424243,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill,
    send: vi.fn((_message, callback) => {
      preparedSent = true;
      callback();
    }),
  });
  boundary.spawn.mockReturnValue(child);

  const startPromise = daemonStart({
    machineKey: "cmk_coldstart_timeout_fixture",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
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
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(join(baseDir, "daemons", `${machineId}.credential.json`), JSON.stringify({
    schemaVersion: 1,
    credential: "cmk_win_path_merge_1",
    machineId,
    ownerUserId: "u_win_path",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
    daemonVersion: readDaemonVersion(),
  }), { mode: 0o600 });

  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    pid: 424250,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn(),
    send: vi.fn((message, callback) => {
      callback();
      queueMicrotask(() => child.emit("message", {
        pid: child.pid,
        machineId,
        startedAt: message.prepared.startedAt,
        logPath: "fixture.log",
      }));
    }),
  });
  boundary.spawn.mockReturnValue(child);

  const originalEnvSnapshot = { ...process.env };
  const addedDir = "C:\\Users\\user\\AppData\\Local\\agy\\bin";
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === "PATH") delete process.env[key];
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
      serverUrl: "http://fixture.invalid",
      wsUrl: "ws://fixture.invalid",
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
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(join(baseDir, "daemons", `${machineId}.credential.json`), JSON.stringify({
    schemaVersion: 1,
    credential: "cmk_win_path_failopen",
    machineId,
    ownerUserId: "u_win_path",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
    daemonVersion: readDaemonVersion(),
  }), { mode: 0o600 });

  const makeChild = (pid: number) => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, {
      pid,
      exitCode: null,
      signalCode: null,
      unref: vi.fn(),
      kill: vi.fn(),
      send: vi.fn((message, callback) => {
        callback();
        queueMicrotask(() => child.emit("message", {
          pid: child.pid,
          machineId,
          startedAt: message.prepared.startedAt,
          logPath: "fixture.log",
        }));
      }),
    });
    return child;
  };

  boundary.spawn.mockReturnValueOnce(makeChild(424251)).mockReturnValueOnce(makeChild(424252));
  const failingRead = vi.fn(async () => {
    throw new Error("environment_unavailable", { cause: "timeout" });
  });
  await daemonStart({
    machineKey: "cmk_win_path_failopen",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
    baseDir,
    platform: "win32",
    readEnvironment: failingRead,
  });
  expect(failingRead).toHaveBeenCalledTimes(1);
  expect(boundary.spawn).toHaveBeenCalledTimes(1);

  const posixRead = vi.fn(async () => ({ PATH: "/opt/extra" }));
  await daemonStart({
    machineKey: "cmk_win_path_failopen",
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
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
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    pid: 424260,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn(),
    send: vi.fn((message, callback) => {
      preparedInstallSource = message.prepared.installSource;
      preparedReceiptPath = message.prepared.startupReceiptPath;
      preparedBootTiming = message.prepared.bootTiming;
      callback();
      queueMicrotask(() => child.emit("message", {
        pid: child.pid,
        machineId,
        startedAt: message.prepared.startedAt,
        logPath: "fixture.log",
      }));
    }),
  });
  boundary.spawn.mockReturnValue(child);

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
    serverUrl: "http://fixture.invalid",
    wsUrl: "ws://fixture.invalid",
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
  const machineDir = join(baseDir, "daemons", machineId);
  mkdirSync(machineDir, { recursive: true });
  const recordPath = join(baseDir, "daemons", `${machineId}.credential.json`);
  writeFileSync(
    recordPath,
    JSON.stringify({
      schemaVersion: 1,
      credential: "cmk_start_by_id_source",
      machineId,
      ownerUserId: "u_alice",
      serverUrl: "http://fixture.invalid",
      wsUrl: "ws://fixture.invalid",
      daemonVersion: readDaemonVersion(),
      installSource: "managed-slot",
    }),
    { mode: 0o600 },
  );

  let preparedInstallSource: string | undefined;
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    pid: 424261,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn(),
    send: vi.fn((message, callback) => {
      preparedInstallSource = message.prepared.installSource;
      callback();
      queueMicrotask(() => child.emit("message", {
        pid: child.pid,
        machineId,
        startedAt: message.prepared.startedAt,
        logPath: "fixture.log",
      }));
    }),
  });
  boundary.spawn.mockReturnValue(child);
  vi.stubEnv("ALOOK_INSTALL_SOURCE", "");

  await daemonStartById({ id: machineId, baseDir });

  expect(preparedInstallSource).toBe("npm");
  const updatedCred = JSON.parse(readFileSync(recordPath, "utf8"));
  expect(updatedCred.installSource).toBe("npm");
});

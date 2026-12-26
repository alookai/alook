import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const mockRunPreparedDaemon = vi.hoisted(() => vi.fn());

vi.mock("./daemon-runner", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-runner")>(),
  runPreparedDaemon: mockRunPreparedDaemon,
}));

vi.mock("../discovery", async (importOriginal) => ({
  ...await importOriginal<typeof import("../discovery")>(),
  detectRuntimes: vi.fn(async () => []),
  resolveAlookCliPathWithFallback: vi.fn(() => undefined),
}));

import { daemonReconnect, daemonRunFromIpc, daemonStart, daemonStartById } from "./daemon-start";
import { acquireDaemonReplacementLock, removeReplacementLockIfMatches } from "./daemon-state";
import { readDaemonVersion } from "../version";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const readJson = (filePath: string) => JSON.parse(fs.readFileSync(filePath, "utf8"));

function writeJson(filePath: string, value: unknown, mode?: number) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value), mode ? { mode } : undefined);
}

describe("daemon lifecycle ownership cleanup", () => {
  let baseDir: string;

  const credPathFor = (machineId: string) => path.join(baseDir, "daemons", `${machineId}.credential.json`);
  const daemonDirFor = (machineId: string) => path.join(baseDir, "daemons", machineId);

  const startFg = (overrides: Partial<Parameters<typeof daemonStart>[0]> = {}) =>
    daemonStart({
      machineKey: "cmk_test",
      serverUrl: "http://server",
      wsUrl: "ws://server",
      baseDir,
      foreground: true,
      ...overrides,
    });

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-start-lifecycle-"));
    mockRunPreparedDaemon.mockReset();
    mockRunPreparedDaemon.mockRejectedValue(new Error("runner init failed"));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ machineId: "cm_machine_init_failure" }));
  });

  afterEach(() => {
    delete process.env.ALOOK_DAEMON_TEST_FAIL_AFTER_ACTIVATE;
    delete process.env.ALOOK_SERVER_URL;
    delete process.env.ALOOK_SERVER_WS_URL;
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  function writeReconnectState(machineId = "cm_machine_reconnect") {
    const daemonDir = daemonDirFor(machineId);
    writeJson(credPathFor(machineId), {
      schemaVersion: 1,
      credential: "cmk_old",
      machineId,
      serverUrl: "http://server",
      wsUrl: "ws://server",
      daemonVersion: readDaemonVersion(),
    }, 0o600);
    writeJson(path.join(daemonDir, "daemon.pid"), {
      pid: 424_242,
      machineId,
      startedAt: "2026-08-18T00:00:00.000Z",
      ownerToken: "old-owner",
    }, 0o600);
    return { machineId, daemonDir };
  }

  it.each(["missing", "legacy", "invalid-version", "dead-owner"])("recovers an exact machine with a %s launch record", async (kind) => {
    const { machineId, daemonDir } = writeReconnectState();
    const recordPath = credPathFor(machineId);
    if (kind === "missing" || kind === "dead-owner") fs.rmSync(recordPath);
    if (kind === "legacy") writeJson(recordPath, { credential: "cmk_old", machineId });
    if (kind === "invalid-version") writeJson(recordPath, { ...readJson(recordPath), daemonVersion: "invalid" });
    if (kind !== "dead-owner") fs.rmSync(path.join(daemonDir, "daemon.pid"));
    vi.mocked(fetch).mockResolvedValue(jsonRes({
      credential: "cmk_rotated", machineId, expiresAt: null, sessionOutcome: "committed",
    }));
    mockRunPreparedDaemon.mockResolvedValue(undefined);
    const stop = vi.fn(async () => {});

    await daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => false,
      stopExactDaemonPid: stop,
      start: (opts) => daemonStart({ ...opts, foreground: true }),
    });

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(`${kind === "invalid-version" ? "http://server" : "https://alook.ai"}/api/community/daemon/activate`);
    expect(JSON.parse(String(init?.body))).toMatchObject({ expectedMachineId: machineId });
    expect(readJson(recordPath)).toMatchObject({
      schemaVersion: 1, credential: "cmk_rotated", machineId, daemonVersion: readDaemonVersion(),
    });
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(expect.objectContaining({ machineId, machineKey: "cmk_rotated" }), expect.any(Object));
    expect(stop).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "daemon.replace.lock"))).toBe(false);
  });

  it("forwards startupReceiptPath and installSource through daemonReconnect into daemonStart", async () => {
    const { machineId } = writeReconnectState();
    const start = vi.fn(async () => {});
    const receiptPath = path.join(baseDir, "run", "start-receipt-reconnect.json");

    await daemonReconnect(
      { id: machineId, machineKey: "cmt_reconnect_managed", baseDir, startupReceiptPath: receiptPath, installSource: "managed-slot" },
      { isProcessAlive: () => false, stopExactDaemonPid: vi.fn(async () => {}), start },
    );

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      machineKey: "cmt_reconnect_managed",
      baseDir,
      expectedMachineId: machineId,
      startupReceiptPath: receiptPath,
      installSource: "managed-slot",
    }));
  });

  it("preserves a live daemon when its saved credential is missing", async () => {
    const { machineId, daemonDir } = writeReconnectState();
    fs.rmSync(credPathFor(machineId));
    const stop = vi.fn(async () => {});
    const start = vi.fn(async () => {});

    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true, stopExactDaemonPid: stop, start,
    })).rejects.toThrow("cannot safely reconnect a running daemon without its saved credential");

    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(readJson(path.join(daemonDir, "daemon.pid"))).toMatchObject({ ownerToken: "old-owner" });
    expect(fs.existsSync(path.join(daemonDir, "daemon.replace.lock"))).toBe(false);
  });

  it("rejects a legacy credential belonging to another machine before reconnecting", async () => {
    const { machineId } = writeReconnectState();
    writeJson(credPathFor(machineId), { machineId: "cm_other_machine", credential: "cmk_other" });
    const stop = vi.fn(async () => {});
    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true, stopExactDaemonPid: stop,
    })).rejects.toThrow("daemon launch record machine mismatch");
    expect(stop).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("restores a legacy daemon with its credential and explicit endpoints after rejected activation", async () => {
    const { machineId } = writeReconnectState();
    const recordPath = credPathFor(machineId);
    writeJson(recordPath, { credential: "cmk_old", machineId });
    vi.mocked(fetch).mockResolvedValue(jsonRes({ error: "token expired", sessionOutcome: "not_committed" }, 409));
    mockRunPreparedDaemon.mockResolvedValue(undefined);
    const stop = vi.fn(async () => {});

    await expect(daemonReconnect({
      id: machineId, machineKey: "cmt_reconnect", baseDir, serverUrl: "http://custom", wsUrl: "ws://custom",
    }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: stop,
      start: (opts) => daemonStart({ ...opts, foreground: true }),
    })).rejects.toThrow("token expired");

    expect(fetch).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(expect.objectContaining({
      machineId, machineKey: "cmk_old", serverUrl: "http://custom", wsUrl: "ws://custom",
    }), expect.any(Object));
    expect(readJson(recordPath)).toMatchObject({
      schemaVersion: 1, credential: "cmk_old", daemonVersion: readDaemonVersion(),
    });
  });

  it("uses production endpoints when first-pair URL overrides are absent", async () => {
    await expect(daemonStart({ machineKey: "cmk_test", baseDir, foreground: true })).rejects.toThrow("runner init failed");

    expect(globalThis.fetch).toHaveBeenCalledWith("https://alook.ai/api/community/daemon/identity", expect.any(Object));
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ serverUrl: "https://alook.ai", wsUrl: "wss://alook.ai/api/ws/community-daemon" }),
      expect.any(Object),
    );
  });

  it("prefers endpoint environment variables over production defaults", async () => {
    process.env.ALOOK_SERVER_URL = "https://env.example";
    process.env.ALOOK_SERVER_WS_URL = "wss://env.example/control";

    await expect(daemonStart({ machineKey: "cmk_test", baseDir, foreground: true })).rejects.toThrow("runner init failed");

    expect(globalThis.fetch).toHaveBeenCalledWith("https://env.example/api/community/daemon/identity", expect.any(Object));
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ serverUrl: "https://env.example", wsUrl: "wss://env.example/control" }),
      expect.any(Object),
    );
  });

  it("prefers explicit endpoint flags over environment variables", async () => {
    process.env.ALOOK_SERVER_URL = "https://env.example";
    process.env.ALOOK_SERVER_WS_URL = "wss://env.example/control";

    await expect(startFg({ serverUrl: "https://flag.example", wsUrl: "wss://flag.example/control" }))
      .rejects.toThrow("runner init failed");

    expect(globalThis.fetch).toHaveBeenCalledWith("https://flag.example/api/community/daemon/identity", expect.any(Object));
    expect(mockRunPreparedDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ serverUrl: "https://flag.example", wsUrl: "wss://flag.example/control" }),
      expect.any(Object),
    );
  });

  it("fails exact-machine ownership before activation when replacement is already owned", async () => {
    const { machineId, daemonDir } = writeReconnectState();
    writeJson(path.join(daemonDir, "daemon.replace.lock"), {
      pid: process.pid,
      machineId,
      startedAt: new Date().toISOString(),
      ownerToken: "other-owner",
      requestId: "other_request_123456",
    }, 0o600);
    const stop = vi.fn(async () => {});

    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: stop,
    })).rejects.toThrow("replacement already in progress");

    expect(fetch).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("ignores an unrelated first-pair coarse owner during exact-machine reconnect", async () => {
    const { machineId } = writeReconnectState();
    const coarsePath = path.join(baseDir, "daemons", ".start.lock");
    writeJson(coarsePath, {
      pid: process.pid,
      machineId: "coarse",
      startedAt: new Date().toISOString(),
      ownerToken: "unrelated-first-pair-owner",
    }, 0o600);
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonRes({
      credential: "cmk_rotated", machineId, expiresAt: null, sessionOutcome: "committed",
    }));
    mockRunPreparedDaemon.mockResolvedValue(undefined);

    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: vi.fn(async () => {}),
      start: (opts) => daemonStart({ ...opts, foreground: true }),
    })).resolves.toBeUndefined();

    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
    expect(readJson(coarsePath)).toMatchObject({ ownerToken: "unrelated-first-pair-owner" });
  });

  it("restores the old epoch only for an explicit pre-commit 4xx", async () => {
    const { machineId } = writeReconnectState();
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonRes({ error: "token mismatch", sessionOutcome: "not_committed" }, 409));
    const stop = vi.fn(async () => {});
    const resume = vi.fn(async () => {});

    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: stop,
      resume,
    })).rejects.toThrow("token mismatch");

    expect(stop).toHaveBeenCalledWith(424_242);
    expect(resume).toHaveBeenCalledOnce();
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(globalThis.fetch).mock.invocationCallOrder[0]!);
  });

  it.each([
    ["HTTP 500 after a possible commit", () => Promise.resolve(jsonRes({ error: "ambiguous", sessionOutcome: "not_committed" }, 500))],
    ["response loss", () => Promise.reject(new Error("socket reset"))],
    [
      "retry after a lost committed response",
      () => Promise.resolve(jsonRes({ error: "token already revoked", sessionOutcome: "unknown" }, 409)),
    ],
  ])("never restores a revoked old epoch after %s", async (_name, response) => {
    const { machineId } = writeReconnectState();
    vi.mocked(globalThis.fetch).mockImplementation(response as typeof fetch);
    const resume = vi.fn(async () => {});

    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: vi.fn(async () => {}),
      resume,
    })).rejects.toThrow();

    expect(resume).not.toHaveBeenCalled();
    expect(readJson(credPathFor(machineId))).toMatchObject({ credential: "cmk_old", machineId });
  });

  it("bounds an unresponsive activation, never resumes the old epoch, and releases replacement ownership", async () => {
    vi.useFakeTimers();
    const { machineId } = writeReconnectState();
    vi.mocked(globalThis.fetch).mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const resume = vi.fn(async () => {});

    const reconnect = daemonReconnect({ id: machineId, machineKey: "cmt_reconnect", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: vi.fn(async () => {}),
      resume,
    });
    const rejected = expect(reconnect).rejects.toThrow("activation timed out");
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;

    expect(resume).not.toHaveBeenCalled();
    const replacement = acquireDaemonReplacementLock({ baseDir, machineId, requestId: "timeout_recovery_probe" });
    removeReplacementLockIfMatches(replacement.path, replacement.lock);
  });

  it("persists the rotated epoch offline after local start failure and recovers that exact epoch by id", async () => {
    const { machineId, daemonDir } = writeReconnectState();
    const credentialPath = credPathFor(machineId);
    const resume = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    const server = { status: "online" as "online" | "offline", credential: "cmk_old", rotations: 0 };

    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { expectedMachineId?: string };
      expect(body.expectedMachineId).toBe(machineId);
      server.rotations += 1;
      server.status = "offline";
      server.credential = "cmk_rotated";
      return jsonRes({ credential: server.credential, machineId, expiresAt: null, sessionOutcome: "committed" });
    });

    process.env.ALOOK_DAEMON_TEST_FAIL_AFTER_ACTIVATE = "1";
    await expect(daemonReconnect({ id: machineId, machineKey: "cmt_first_rotation", baseDir }, {
      isProcessAlive: () => true,
      stopExactDaemonPid: stop,
      resume,
    })).rejects.toThrow("start failure after activation");

    expect(server).toMatchObject({ status: "offline", credential: "cmk_rotated", rotations: 1 });
    expect(readJson(credentialPath)).toMatchObject({ credential: "cmk_rotated", machineId });
    expect(fs.existsSync(path.join(daemonDir, "daemon.pid"))).toBe(false);
    expect(resume).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();

    delete process.env.ALOOK_DAEMON_TEST_FAIL_AFTER_ACTIVATE;
    mockRunPreparedDaemon.mockImplementationOnce(async (prepared) => {
      expect(prepared.machineKey).toBe("cmk_rotated");
      expect(prepared.machineId).toBe(machineId);
      server.status = "online";
    });
    await expect(daemonStartById({ id: machineId, baseDir, foreground: true })).resolves.toBeUndefined();

    expect(server).toEqual({ status: "online", credential: "cmk_rotated", rotations: 1 });
    expect(readJson(credentialPath)).toMatchObject({ credential: "cmk_rotated", machineId });
    expect(resume).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("compare-deletes foreground final ownership and launch lock when runner init fails", async () => {
    await expect(startFg()).rejects.toThrow("runner init failed");
    const daemonDir = daemonDirFor("cm_machine_init_failure");
    expect(fs.existsSync(path.join(daemonDir, "daemon.pid"))).toBe(false);
    expect(fs.existsSync(path.join(daemonDir, "daemon.launch.lock"))).toBe(false);

    await expect(startFg()).rejects.toThrow("runner init failed");
    expect(mockRunPreparedDaemon).toHaveBeenCalledTimes(2);
  });

  it("recovers malformed final and launch files left by a dead writer", async () => {
    const machineId = "cm_machine_init_failure";
    const daemonDir = daemonDirFor(machineId);
    writeJson(credPathFor(machineId), { credential: "cmk_test", machineId });
    const pidPath = path.join(daemonDir, "daemon.pid");
    const launchLockPath = path.join(daemonDir, "daemon.launch.lock");
    writeJson(pidPath, { pid: 2_147_483_646 });
    fs.writeFileSync(launchLockPath, '{"pid":2147483646');
    const aged = new Date(Date.now() - 5_000);
    fs.utimesSync(pidPath, aged, aged);
    fs.utimesSync(launchLockPath, aged, aged);

    await expect(startFg()).rejects.toThrow("runner init failed");

    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
    expect(fs.existsSync(pidPath)).toBe(false);
    expect(fs.existsSync(launchLockPath)).toBe(false);
  });

  it("never deletes a live final owner while recovering stale ownership", async () => {
    const machineId = "cm_machine_init_failure";
    const finalPath = path.join(daemonDirFor(machineId), "daemon.pid");
    writeJson(credPathFor(machineId), { credential: "cmk_test", machineId });
    const liveOwner = { pid: process.pid, machineId, startedAt: new Date().toISOString(), ownerToken: "live-owner" };
    writeJson(finalPath, liveOwner);

    await expect(startFg()).rejects.toThrow("already running");

    expect(readJson(finalPath)).toEqual(liveOwner);
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });

  it("rejects a live hash-directory legacy owner without exposing its key", async () => {
    const legacyPath = path.join(daemonDirFor("legacyhash01"), "daemon.pid");
    writeJson(legacyPath, { pid: process.pid, key: "cmk_test" });

    let failure: Error | undefined;
    try {
      await startFg();
    } catch (error) {
      failure = error as Error;
    }

    expect(failure?.message).toContain("legacy daemon already running");
    expect(failure?.message).not.toContain("cmk_test");
    expect(readJson(legacyPath)).toEqual({ pid: process.pid, key: "cmk_test" });
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });

  it("removes a dead legacy owner before migrating to the stable machine id", async () => {
    const legacyPath = path.join(daemonDirFor("legacyhash01"), "daemon.pid");
    writeJson(legacyPath, { pid: 2_147_483_646, key: "cmk_test" });

    await expect(startFg()).rejects.toThrow("runner init failed");

    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.existsSync(credPathFor("cm_machine_init_failure"))).toBe(true);
    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
  });

  it("upgrades a legacy two-field credential record to a private resumable launch record", async () => {
    const machineId = "cm_machine_init_failure";
    const recordPath = credPathFor(machineId);
    writeJson(recordPath, { credential: "cmk_test", machineId }, 0o644);

    await expect(startFg()).rejects.toThrow("runner init failed");

    expect(readJson(recordPath)).toEqual({
      schemaVersion: 1,
      credential: "cmk_test",
      machineId,
      serverUrl: "http://server",
      wsUrl: "ws://server",
      daemonVersion: readDaemonVersion(),
      installSource: "npm",
    });
    if (process.platform !== "win32") expect(fs.statSync(recordPath).mode & 0o777).toBe(0o600);
  });

  it("starts a saved machine by id using its private launch record", async () => {
    const machineId = "cm_machine_init_failure";
    writeJson(credPathFor(machineId), {
      schemaVersion: 1,
      credential: "cmk_test",
      machineId,
      ownerUserId: "u_saved_owner",
      serverUrl: "http://server",
      wsUrl: "ws://server",
      daemonVersion: readDaemonVersion(),
    }, 0o600);

    await expect(daemonStartById({ id: machineId, baseDir, foreground: true })).rejects.toThrow("runner init failed");

    expect(fetch).not.toHaveBeenCalled();
    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
  });

  it("rejects a saved-machine start when the private launch record is absent", async () => {
    await expect(daemonStartById({ id: "cm_missing_machine", baseDir })).rejects.toThrow("launch record is missing");
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });

  it("blocks normal start during replacement and lets only the matching resume request bypass", async () => {
    const machineId = "cm_machine_init_failure";
    writeJson(credPathFor(machineId), {
      schemaVersion: 1,
      credential: "cmk_test",
      machineId,
      serverUrl: "http://server",
      wsUrl: "ws://server",
      daemonVersion: readDaemonVersion(),
    }, 0o600);
    writeJson(path.join(daemonDirFor(machineId), "daemon.replace.lock"), {
      pid: process.pid,
      machineId,
      startedAt: new Date().toISOString(),
      ownerToken: "replace-owner",
      requestId: "request_1234567890",
    }, 0o600);

    await expect(startFg()).rejects.toThrow("replacement already in progress");
    await expect(startFg({ resumeRequestId: "wrong_request_123456" })).rejects.toThrow("replacement already in progress");
    await expect(startFg({ resumeRequestId: "request_1234567890" })).rejects.toThrow("runner init failed");
  });

  it.each([
    "../../escape",
    "/absolute",
    "cm_bad\\separator",
    `cm_${"a".repeat(65)}`,
  ])("rejects an unsafe server machine id before deriving filesystem paths: %s", async (machineId) => {
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonRes({ machineId }));

    await expect(startFg()).rejects.toThrow("invalid machine identity");

    expect(fs.existsSync(credPathFor(machineId))).toBe(false);
    expect(fs.existsSync(daemonDirFor(machineId))).toBe(false);
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });

  it("validates a persisted credential machine id before acquiring its launch lock", async () => {
    writeJson(credPathFor("stored"), { credential: "cmk_test", machineId: "../../persisted-escape" });

    await expect(startFg()).rejects.toThrow("invalid machine identity");

    expect(fs.existsSync(path.join(baseDir, "persisted-escape"))).toBe(false);
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });

  it("continues the runner when accepted and ready IPC sends throw after validation", async () => {
    const machineId = "cm_machine_ipc_throw";
    const daemonDir = daemonDirFor(machineId);
    const fakePid = 424_242;
    const prepared = {
      machineId,
      machineKey: "cmk_test",
      serverUrl: "http://server",
      wsUrl: "ws://server",
      baseDir,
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
      ownerToken: "ipc-owner",
      startedAt: new Date().toISOString(),
    };
    writeJson(path.join(daemonDir, "daemon.pid"), {
      pid: fakePid,
      machineId,
      startedAt: prepared.startedAt,
      ownerToken: prepared.ownerToken,
    });
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const ipc = {
      pid: fakePid,
      connected: true,
      send: vi.fn(() => { throw new Error("parent disconnected during send"); }),
      disconnect: vi.fn(),
      once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, listener);
        return ipc;
      }),
    } as unknown as typeof process;
    mockRunPreparedDaemon.mockImplementation((_value, options) => {
      options.onAccepted?.();
      options.onReady?.({ pid: fakePid, machineId, logPath: path.join(daemonDir, "daemon.log"), startedAt: prepared.startedAt });
      return new Promise<never>(() => {});
    });

    void daemonRunFromIpc(ipc);
    listeners.get("message")?.({ type: "daemon:prepared", prepared });
    await Promise.resolve();

    expect(mockRunPreparedDaemon).toHaveBeenCalledOnce();
    expect(ipc.send).toHaveBeenCalledTimes(2);
  });

  it("includes deviceFingerprint from readDeviceFingerprint on activate and prepared daemon when available", async () => {
    const { readDeviceFingerprint } = await import("../util/device-fingerprint");
    const expectedFp = readDeviceFingerprint();
    vi.mocked(fetch).mockResolvedValue(jsonRes({
      credential: "cmk_fp_test", machineId: "cm_machine_fp_test", expiresAt: null, sessionOutcome: "committed",
    }));
    mockRunPreparedDaemon.mockResolvedValue(undefined);

    await daemonStart({ machineKey: "cmt_fp_test", baseDir, foreground: true });

    expect(fetch).toHaveBeenCalledOnce();
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (expectedFp) {
      expect(body.deviceFingerprint).toBe(expectedFp);
      expect(expectedFp).toMatch(/^[0-9a-f]{64}$/);
      expect(mockRunPreparedDaemon).toHaveBeenCalledWith(
        expect.objectContaining({ machineId: "cm_machine_fp_test", deviceFingerprint: expectedFp }),
        expect.any(Object),
      );
    } else {
      expect(body.deviceFingerprint).toBeUndefined();
    }
  });

  it("R9 #5: aborts cleanly and releases launchLock if credential is deleted or rotated before launchLock is acquired", async () => {
    const { machineId, daemonDir } = writeReconnectState("cm_r9_cred_race1");
    fs.rmSync(path.join(daemonDir, "daemon.pid"));
    const credPath = credPathFor(machineId);
    mockRunPreparedDaemon.mockResolvedValue(undefined);

    // 1. Deleted right before launchLock -> aborts cleanly without resurrecting credential or launching.
    await expect(daemonStart({
      machineKey: "cmk_old",
      baseDir,
      foreground: true,
      onBeforeLaunchLock: () => { fs.rmSync(credPath); },
    })).rejects.toThrow("credential was removed or rotated before launch");
    expect(fs.existsSync(credPath)).toBe(false);
    expect(fs.existsSync(path.join(daemonDir, "daemon.launch.lock"))).toBe(false);
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();

    // 2. Rotated to a newer key right before launchLock -> aborts cleanly and preserves rotated credential.
    const r2 = writeReconnectState("cm_r9_cred_race2");
    const credPath2 = credPathFor(r2.machineId);
    fs.rmSync(path.join(r2.daemonDir, "daemon.pid"));
    await expect(daemonStart({
      machineKey: "cmk_old",
      baseDir,
      foreground: true,
      onBeforeLaunchLock: () => {
        writeJson(credPath2, {
          schemaVersion: 1, credential: "cmk_newer", machineId: r2.machineId,
          serverUrl: "http://server", wsUrl: "ws://server", daemonVersion: readDaemonVersion(),
        });
      },
    })).rejects.toThrow("credential was removed or rotated before launch");
    expect(readJson(credPath2).credential).toBe("cmk_newer");
    expect(fs.existsSync(path.join(r2.daemonDir, "daemon.launch.lock"))).toBe(false);
    expect(mockRunPreparedDaemon).not.toHaveBeenCalled();
  });
});

describe("daemon runner IPC entry", () => {
  it("fails immediately when the parent disconnected before handlers were installed", async () => {
    const disconnected = {
      connected: false,
      send: vi.fn(),
    } as unknown as typeof process;

    await expect(daemonRunFromIpc(disconnected)).rejects.toThrow("parent disconnected before prepared payload");
  });
});

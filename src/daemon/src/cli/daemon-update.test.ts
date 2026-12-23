import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lifecycleMocks = vi.hoisted(() => ({
  daemonResume: vi.fn(),
  spawn: vi.fn(),
  stopExactDaemonPid: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: lifecycleMocks.spawn,
}));
vi.mock("./daemon-start", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-start")>(),
  daemonResume: lifecycleMocks.daemonResume,
}));

vi.mock("./daemon-state.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./daemon-state.js")>(),
  stopExactDaemonPid: lifecycleMocks.stopExactDaemonPid,
}));

import { readDaemonVersion } from "../version";
import { daemonReplace } from "./daemon-update";
import {
  DEFAULT_HELPER_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  appendUpdateLog,
  createDaemonSelfUpdateHandler,
  envWithNodeDirOnPath,
  lastUpdateStatusPath,
  peekLastUpdateStatusMarker,
  removeLastUpdateStatusMarker,
  resolveNpmLaunchCommand,
  stripSelfUpdateInheritedEnv,
  type DaemonUpdateStatusEvent,
  type NpmLaunchFileProbe,
} from "./daemon-self-update";
import { createSelfUpdateCommandListener } from "../daemon/self-update-command";

const machineId = "cm_update_unit_123456";
const portableDarwin = {
  npmLaunchPlatform: "darwin" as const,
  npmExecPath: "/mock/npm-cli.js",
  npmLaunchNodePath: "/usr/bin/node",
  npmLaunchFileProbe: { isFile: () => true, isExecutable: () => true },
};
const TEST_SECRET_ENV_KEYS = [
  "ALOOK_MACHINE_KEY",
  "alook_machine_key",
  "ALOOK_ACCESS_CODE",
  "ALOOK_PROXY_TOKEN_FILE",
  "ALOOK_LOCAL_BRIDGE_TOKEN_PATH",
  "npm_config_package",
] as const;

function fakeChild(pid?: number): ChildProcess & { killCalls: Array<string | number | undefined> } {
  const child = new EventEmitter() as ChildProcess & { killCalls: Array<string | number | undefined> };
  const killCalls: Array<string | number | undefined> = [];
  Object.assign(child, {
    pid,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    killCalls,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      killCalls.push(signal);
      (child as { exitCode: number | null }).exitCode = 1;
      return true;
    }),
  });
  return child;
}

describe("daemon self-update lifecycle", () => {
  let baseDir: string;
  let daemonDir: string;
  let npmPath: string;

  beforeEach(() => {
    lifecycleMocks.daemonResume.mockReset();
    lifecycleMocks.spawn.mockReset();
    lifecycleMocks.stopExactDaemonPid.mockReset();
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-update-unit-"));
    daemonDir = path.join(baseDir, "daemons", machineId);
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    npmPath = path.join(baseDir, "npm-cli.js");
    fs.writeFileSync(npmPath, "", { mode: 0o600 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  function writePid(ownerToken = "owner-secret") {
    const owner = {
      pid: 424_242,
      machineId,
      startedAt: "2026-08-13T08:00:00.000Z",
      ownerToken,
    };
    fs.writeFileSync(path.join(daemonDir, "daemon.pid"), JSON.stringify(owner), { mode: 0o600 });
    return owner;
  }

  function writeIntent(owner: ReturnType<typeof writePid>, requestId: string) {
    fs.writeFileSync(path.join(daemonDir, "update-intent.json"), JSON.stringify({
      schemaVersion: 1,
      requestId,
      ...owner,
    }), { mode: 0o600 });
  }

  function createSelfUpdateHandler(
    owner = writePid(),
    deps: Parameters<typeof createDaemonSelfUpdateHandler>[1] = {},
  ) {
    return createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
    }, { npmExecPath: npmPath, ...deps });
  }

  function writeLaunch(version: string) {
    fs.writeFileSync(
      path.join(baseDir, "daemons", `${machineId}.credential.json`),
      JSON.stringify({
        schemaVersion: 1,
        credential: "cmk_UNIT_TEST_SECRET",
        machineId,
        serverUrl: "http://server",
        wsUrl: "ws://server",
        daemonVersion: version,
      }),
      { mode: 0o600 },
    );
  }

  it("spawns one fixed latest helper, persists the full tuple, and becomes retryable after early exit", () => {
    for (const key of TEST_SECRET_ENV_KEYS) vi.stubEnv(key, `secret_${key}`);
    const owner = writePid();
    const children = [fakeChild(), fakeChild()];
    const spawnProcess = vi.fn(() => children.shift()!);
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
    }, { spawnProcess: spawnProcess as typeof import("node:child_process").spawn, npmExecPath: npmPath });

    handle();
    handle();

    expect(spawnProcess).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnProcess.mock.calls[0]!;
    const helperEnv = (options as { env?: NodeJS.ProcessEnv }).env;
    for (const key of TEST_SECRET_ENV_KEYS) expect(helperEnv).not.toHaveProperty(key);
    expect(helperEnv?.npm_config_prefer_online).toBe("true");
    expect(command).toBe(process.execPath);
    expect(args).toEqual([
      npmPath,
      "exec",
      "--yes",
      "--no-audit",
      "--package=@alook/daemon@latest",
      "--",
      "alook-daemon",
      "daemon",
      "replace",
      "--id",
      machineId,
      "--base-dir",
      baseDir,
      "--request-id",
      expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    ]);
    expect(options).toMatchObject({ detached: true, shell: false, windowsHide: true });
    const spawnEnv = (options as { env?: NodeJS.ProcessEnv }).env;
    const pathKey = Object.keys(spawnEnv ?? {}).find((key) => key.toLowerCase() === "path") ?? "PATH";
    expect(spawnEnv?.[pathKey]?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    const serializedInvocation = JSON.stringify([command, args, options]);
    expect(serializedInvocation).not.toContain("cmk_UNIT_TEST_SECRET");
    expect(serializedInvocation).not.toContain(owner.ownerToken);

    const intentPath = path.join(daemonDir, "update-intent.json");
    const intent = JSON.parse(fs.readFileSync(intentPath, "utf8"));
    expect(intent).toMatchObject({ schemaVersion: 1, ...owner });
    if (process.platform !== "win32") expect(fs.statSync(intentPath).mode & 0o777).toBe(0o600);

    const first = spawnProcess.mock.results[0]!.value as ChildProcess;
    first.emit("exit", 1, null);
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
  });

  it("recovers a stale inherited npm path from an absolute executable on PATH", () => {
    const owner = writePid();
    const binDir = "/safe-bin";
    const fallbackNpm = `${binDir}/npm`;
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => filePath === fallbackNpm,
      isExecutable: (filePath) => filePath === fallbackNpm,
    };
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
    }, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmExecPath: "/deleted/npm-cli.js",
      npmLaunchEnv: { PATH: binDir },
      npmLaunchPlatform: "linux",
      npmLaunchFileProbe: probe,
    });

    handle();

    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(spawnProcess.mock.calls[0]![0]).toBe(fallbackNpm);
    expect(spawnProcess.mock.calls[0]![1]).toEqual([
      "exec",
      "--yes",
      "--no-audit",
      "--package=@alook/daemon@latest",
      "--",
      "alook-daemon",
      "daemon",
      "replace",
      "--id",
      machineId,
      "--base-dir",
      baseDir,
      "--request-id",
      expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    ]);
    expect(spawnProcess.mock.calls[0]![2]).toMatchObject({ shell: false });
  });

  it("prepends dirname(nodePath) to child PATH without duplicating when already first", () => {
    const posixEnv = envWithNodeDirOnPath(
      { PATH: "/usr/bin:/bin", HOME: "/home/dev" },
      "/home/dev/.nvm/versions/node/v22.12.0/bin/node",
      "linux",
    );
    expect(posixEnv.PATH).toBe("/home/dev/.nvm/versions/node/v22.12.0/bin:/usr/bin:/bin");
    expect(posixEnv.HOME).toBe("/home/dev");

    const alreadyFirst = envWithNodeDirOnPath(
      { PATH: "/home/dev/.nvm/versions/node/v22.12.0/bin/:/usr/bin" },
      "/home/dev/.nvm/versions/node/v22.12.0/bin/node",
      "linux",
    );
    expect(alreadyFirst.PATH).toBe("/home/dev/.nvm/versions/node/v22.12.0/bin/:/usr/bin");

    const deduplicated = envWithNodeDirOnPath(
      { PATH: "/usr/bin:/home/dev/.nvm/versions/node/v22.12.0/bin:/bin" },
      "/home/dev/.nvm/versions/node/v22.12.0/bin/node",
      "linux",
    );
    expect(deduplicated.PATH).toBe("/home/dev/.nvm/versions/node/v22.12.0/bin:/usr/bin:/bin");

    const windowsEnv = envWithNodeDirOnPath(
      { Path: "C:\\Windows\\System32" },
      "C:\\nvm\\v22.12.0\\node.exe",
      "win32",
    );
    expect(windowsEnv.Path).toBe("C:\\nvm\\v22.12.0;C:\\Windows\\System32");
    expect("PATH" in windowsEnv).toBe(false);
  });

  it("resolves POSIX sibling npm-cli.js ahead of stale PATH entries when npm_execpath is missing", () => {
    const nvmNode = "/home/dev/.nvm/versions/node/v22.12.0/bin/node";
    const siblingCli = "/home/dev/.nvm/versions/node/v22.12.0/lib/node_modules/npm/bin/npm-cli.js";
    const staleSystemNpm = "/usr/bin/npm";
    const files = new Set([siblingCli, staleSystemNpm]);
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => files.has(filePath),
      isExecutable: (filePath) => filePath === staleSystemNpm,
    };

    expect(resolveNpmLaunchCommand({
      env: { PATH: "/usr/bin:/bin" },
      platform: "linux",
      nodePath: nvmNode,
      probe,
    })).toEqual({ file: nvmNode, prefixArgs: [siblingCli] });

    expect(resolveNpmLaunchCommand({
      env: {},
      platform: "linux",
      nodePath: nvmNode,
      probe,
    })).toEqual({ file: nvmNode, prefixArgs: [siblingCli] });
  });

  it("falls back to an executable POSIX sibling npm binary when sibling npm-cli.js is absent", () => {
    const shimNode = "/home/dev/.volta/bin/node";
    const siblingNpm = "/home/dev/.volta/bin/npm";
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => filePath === siblingNpm,
      isExecutable: (filePath) => filePath === siblingNpm,
    };

    expect(resolveNpmLaunchCommand({
      env: {},
      platform: "linux",
      nodePath: shimNode,
      probe,
    })).toEqual({ file: siblingNpm, prefixArgs: [] });
  });

  it("resolves Windows sibling npm-cli.js and npm.exe without a shell when PATH is empty", () => {
    const winNode = "C:\\Users\\dev\\nvm\\v22.12.0\\node.exe";
    const siblingCli = "C:\\Users\\dev\\nvm\\v22.12.0\\node_modules\\npm\\bin\\npm-cli.js";
    expect(resolveNpmLaunchCommand({
      env: {},
      platform: "win32",
      nodePath: winNode,
      probe: {
        isFile: (filePath) => filePath === siblingCli,
        isExecutable: () => false,
      },
    })).toEqual({ file: winNode, prefixArgs: [siblingCli] });

    const siblingExe = "C:\\Users\\dev\\volta\\npm.exe";
    expect(resolveNpmLaunchCommand({
      env: {},
      platform: "win32",
      nodePath: "C:\\Users\\dev\\volta\\node.exe",
      probe: {
        isFile: (filePath) => filePath === siblingExe,
        isExecutable: () => false,
      },
    })).toEqual({ file: siblingExe, prefixArgs: [] });
  });

  it("prepends nodePath directory to child env.PATH when spawning the update helper from a non-PATH nvm install", () => {
    const owner = writePid();
    const nvmBin = "/home/dev/.nvm/versions/node/v22.12.0/bin";
    const nvmNode = `${nvmBin}/node`;
    const siblingCli = "/home/dev/.nvm/versions/node/v22.12.0/lib/node_modules/npm/bin/npm-cli.js";
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
    }, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "/usr/bin:/bin" },
      npmLaunchPlatform: "linux",
      npmLaunchNodePath: nvmNode,
      npmLaunchFileProbe: {
        isFile: (filePath) => filePath === siblingCli,
        isExecutable: () => false,
      },
    });

    handle();

    expect(spawnProcess).toHaveBeenCalledOnce();
    const [command, args, options] = spawnProcess.mock.calls[0]!;
    expect(command).toBe(nvmNode);
    expect(args[0]).toBe(siblingCli);
    expect((options as { env?: NodeJS.ProcessEnv }).env?.PATH).toBe(`${nvmBin}:/usr/bin:/bin`);
  });

  it("resolves missing inherited context from PATH and ignores relative or empty entries", () => {
    const safeDir = "/safe-bin";
    const fallbackNpm = `${safeDir}/npm`;
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => filePath === fallbackNpm,
      isExecutable: (filePath) => filePath === fallbackNpm,
    };

    expect(resolveNpmLaunchCommand({
      env: { PATH: ["", "relative-bin", safeDir].join(":") },
      platform: "linux",
      nodePath: "/absolute/node",
      probe,
    })).toEqual({ file: fallbackNpm, prefixArgs: [] });
  });

  it.runIf(process.platform !== "win32")(
    "requires the executable bit through the default POSIX filesystem probe",
    () => {
      const binDir = path.join(baseDir, "posix-bin");
      const fallbackNpm = path.join(binDir, "npm");
      const isolatedNode = path.join(baseDir, "isolated-node", "bin", "node");
      fs.mkdirSync(binDir);
      fs.writeFileSync(fallbackNpm, "#!/bin/sh\n", { mode: 0o600 });

      expect(() => resolveNpmLaunchCommand({
        env: { PATH: binDir },
        platform: "linux",
        nodePath: isolatedNode,
      })).toThrow("no safe npm executable was found on PATH");

      fs.chmodSync(fallbackNpm, 0o700);
      expect(resolveNpmLaunchCommand({
        env: { PATH: binDir },
        platform: "linux",
        nodePath: isolatedNode,
      })).toEqual({ file: fallbackNpm, prefixArgs: [] });
    },
  );

  it("resolves a Windows npm command shim to its adjacent JavaScript CLI without a shell", () => {
    const npmShim = "C:\\tools\\npm.cmd";
    const npmCli = "C:\\tools\\node_modules\\npm\\bin\\npm-cli.js";
    const files = new Set([npmShim, npmCli]);
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => files.has(filePath),
      isExecutable: () => false,
    };

    expect(resolveNpmLaunchCommand({
      env: { Path: "relative;C:\\tools" },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe,
    })).toEqual({
      file: "C:\\node\\node.exe",
      prefixArgs: [npmCli],
    });
  });

  it("rejects a Windows command shim when its adjacent JavaScript CLI is absent", () => {
    const npmShim = "C:\\tools\\npm.cmd";
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => filePath === npmShim,
      isExecutable: () => false,
    };

    expect(() => resolveNpmLaunchCommand({
      env: { PATH: "C:\\tools" },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe,
    })).toThrow("no safe npm executable was found on PATH");
  });

  it("does not spawn when only the pidfile ownerToken differs from the running owner", () => {
    const diskOwner = writePid("replacement-owner");
    const spawnProcess = vi.fn(() => fakeChild());
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: diskOwner.pid,
      startedAt: diskOwner.startedAt,
      ownerToken: "original-running-owner",
    }, { spawnProcess: spawnProcess as typeof import("node:child_process").spawn, npmExecPath: npmPath });

    handle();

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
  });

  it("keeps ownership untouched when the npm launch context is unavailable", () => {
    const owner = writePid();
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
    }, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmExecPath: path.join(baseDir, "missing-npm-cli.js"),
      npmLaunchEnv: { PATH: "relative-only" },
      npmLaunchPlatform: "linux",
      npmLaunchNodePath: path.join(baseDir, "isolated-node", "bin", "node"),
    });

    handle();

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(path.join(daemonDir, "daemon.pid"), "utf8"))).toEqual(owner);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
    expect(fs.readFileSync(path.join(daemonDir, "update.log"), "utf8"))
      .toContain("no safe npm executable was found on PATH");
  });

  it.each([
    ["pid", { pid: 424_243 }],
    ["machineId", { machineId: "cm_update_other_123456" }],
    ["startedAt", { startedAt: "2026-08-13T08:01:00.000Z" }],
    ["ownerToken", { ownerToken: "new-owner" }],
  ])("refuses a late helper whose %s tuple field changed without signaling", async (_field, change) => {
    const intentOwner = writePid("old-owner");
    writeLaunch("0.0.1");
    const requestId = "request_1234567890";
    fs.writeFileSync(path.join(daemonDir, "update-intent.json"), JSON.stringify({
      schemaVersion: 1,
      requestId,
      ...intentOwner,
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(daemonDir, "daemon.pid"), JSON.stringify({
      ...intentOwner,
      ...change,
    }), { mode: 0o600 });
    vi.stubEnv("npm_execpath", npmPath);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

    await expect(daemonReplace({ id: machineId, baseDir, requestId })).rejects.toThrow(
      "ownership changed before replacement",
    );
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ["same", readDaemonVersion()],
    ["older", "99.0.0"],
  ])("keeps the old daemon alive when the loaded helper is %s", async (_case, recordedVersion) => {
    const owner = writePid();
    writeLaunch(recordedVersion);
    const requestId = "request_1234567890";
    fs.writeFileSync(path.join(daemonDir, "update-intent.json"), JSON.stringify({
      schemaVersion: 1,
      requestId,
      ...owner,
    }), { mode: 0o600 });
    vi.stubEnv("npm_execpath", npmPath);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

    await daemonReplace({ id: machineId, baseDir, requestId });

    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "daemon.pid"))).toBe(true);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
  });

  it("hands rollback off through the resolved npm JavaScript launcher", async () => {
    const owner = writePid();
    writeLaunch("0.0.1");
    const requestId = "request_1234567890";
    fs.writeFileSync(path.join(daemonDir, "update-intent.json"), JSON.stringify({
      schemaVersion: 1,
      requestId,
      ...owner,
    }), { mode: 0o600 });
    vi.stubEnv("npm_execpath", npmPath);
    for (const key of TEST_SECRET_ENV_KEYS) vi.stubEnv(key, `secret_${key}`);
    lifecycleMocks.stopExactDaemonPid.mockResolvedValue(undefined);
    lifecycleMocks.daemonResume.mockRejectedValue(new Error("new daemon failed readiness"));
    lifecycleMocks.spawn.mockImplementation(() => {
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });

    await daemonReplace({ id: machineId, baseDir, requestId });

    expect(lifecycleMocks.stopExactDaemonPid).toHaveBeenCalledWith(owner.pid);
    expect(lifecycleMocks.spawn).toHaveBeenCalledOnce();
    const [command, args, options] = lifecycleMocks.spawn.mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args).toEqual([
      npmPath,
      "exec",
      "--yes",
      "--no-audit",
      "--package=@alook/daemon@0.0.1",
      "--",
      "alook-daemon",
      "daemon",
      "resume",
      "--id",
      machineId,
      "--base-dir",
      baseDir,
      "--request-id",
      requestId,
    ]);
    expect(options).toMatchObject({ shell: false, windowsHide: true });
    const rollbackEnv = (options as { env?: NodeJS.ProcessEnv }).env;
    const rollbackPathKey = Object.keys(rollbackEnv ?? {}).find((key) => key.toLowerCase() === "path") ?? "PATH";
    expect(rollbackEnv?.[rollbackPathKey]?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    for (const key of TEST_SECRET_ENV_KEYS) expect(rollbackEnv).not.toHaveProperty(key);
    expect(JSON.stringify([command, args, options])).not.toContain(owner.ownerToken);
  });

  it("retries bounded times on replacement_not_newer, succeeds on retry, and clears intent cleanly", async () => {
    vi.useFakeTimers();
    const statuses: DaemonUpdateStatusEvent[] = [];
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      onStatus: (status) => statuses.push(status),
    });

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([{ phase: "started", code: "helper_started" }]);
    appendUpdateLog(baseDir, machineId, "replacement_not_newer", { currentVersion: "0.1.101", priorVersion: "0.1.101" });
    (spawnProcess.mock.results[0]!.value as ChildProcess).emit("exit", 0, null);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    for (let i = 0; i < DEFAULT_RETRY_DELAYS_MS.length; i += 1) {
      await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS[i]!);
      expect(spawnProcess).toHaveBeenCalledTimes(i + 2);
      appendUpdateLog(baseDir, machineId, "replacement_not_newer", { currentVersion: "0.1.101", priorVersion: "0.1.101" });
      (spawnProcess.mock.results[i + 1]!.value as ChildProcess).emit("exit", 0, null);
    }

    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawnProcess).toHaveBeenCalledTimes(DEFAULT_RETRY_DELAYS_MS.length + 1);
    expect(statuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "not_newer" },
    ]);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

    // Subsequent clean exit must not inherit the prior attempt's replacement_not_newer log line.
    handle();
    const nextIdx = spawnProcess.mock.calls.length - 1;
    expect(spawnProcess).toHaveBeenCalledTimes(nextIdx + 1);
    (spawnProcess.mock.results[nextIdx]!.value as ChildProcess).emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawnProcess).toHaveBeenCalledTimes(nextIdx + 1);

    // Retry attempt 1 succeeding stops without scheduling attempt 2.
    handle();
    const retryStartIdx = spawnProcess.mock.calls.length - 1;
    appendUpdateLog(baseDir, machineId, "replacement_not_newer", { currentVersion: "0.1.101", priorVersion: "0.1.101" });
    (spawnProcess.mock.results[retryStartIdx]!.value as ChildProcess).emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawnProcess).toHaveBeenCalledTimes(retryStartIdx + 2);
    (spawnProcess.mock.results[retryStartIdx + 1]!.value as ChildProcess).emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawnProcess).toHaveBeenCalledTimes(retryStartIdx + 2);
  });

  it("does not retry non-propagation errors, signal kills, or pre-rotation stale markers", async () => {
    vi.useFakeTimers();
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
    });
    const logPath = path.join(daemonDir, "update.log");

    // Non-propagation npm failure (EACCES / ENOSPC / unrelated exit 1).
    handle();
    fs.appendFileSync(logPath, "npm error code EACCES\nnpm error ENOSPC no space left\n");
    (spawnProcess.mock.results[0]!.value as ChildProcess).emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    // Signal-killed helper does not schedule a retry even if log mentions replacement_not_newer.
    handle();
    appendUpdateLog(baseDir, machineId, "replacement_not_newer", { currentVersion: "0.1.101", priorVersion: "0.1.101" });
    (spawnProcess.mock.results[1]!.value as ChildProcess).emit("exit", null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnProcess).toHaveBeenCalledTimes(2);

    // Log rotation truncating file below startOffset ignores markers before the latest helper_spawn_requested.
    handle();
    fs.writeFileSync(
      logPath,
      '{"event":"replacement_not_newer"}\n{"event":"helper_spawn_requested"}\n',
      { mode: 0o600 },
    );
    (spawnProcess.mock.results[2]!.value as ChildProcess).emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnProcess).toHaveBeenCalledTimes(3);
  });

  it("retries on npm ETARGET/E404 propagation errors and cancels pending retry on stopSignal abort", async () => {
    vi.useFakeTimers();
    const spawnProcess = vi.fn(() => fakeChild());
    const stopController = new AbortController();
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      stopSignal: stopController.signal,
    });
    const logPath = path.join(daemonDir, "update.log");

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    fs.appendFileSync(logPath, "npm error code ETARGET\nnpm error notarget No matching version found\n");
    (spawnProcess.mock.results[0]!.value as ChildProcess).emit("exit", 1, null);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawnProcess).toHaveBeenCalledTimes(2);

    fs.appendFileSync(logPath, "npm error code E404\n");
    (spawnProcess.mock.results[1]!.value as ChildProcess).emit("exit", 1, null);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
    stopController.abort();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
  });

  it("kills a hung helper on timeout, keeps SIGKILL active across a new handle() or stop during grace, and reports helper_timeout", async () => {
    vi.useFakeTimers();
    const statuses: DaemonUpdateStatusEvent[] = [];
    const hung = fakeChild(98_765);
    const next = fakeChild(98_766);
    const children = [hung, next];
    const spawnProcess = vi.fn(() => children.shift()!);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const stopController = new AbortController();

    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      ...portableDarwin,
      helperTimeoutMs: 1_000,
      helperKillGraceMs: 250,
      stopSignal: stopController.signal,
      onStatus: (status) => statuses.push(status),
    });

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(killSpy).toHaveBeenCalledWith(-98_765, "SIGTERM");
    expect(statuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "helper_timeout" },
    ]);
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
    expect(fs.readFileSync(path.join(daemonDir, "update.log"), "utf8")).toContain('"event":"helper_timeout"');

    // Starting a new update or stopping during the grace window must NOT cancel SIGKILL for the timed-out helper.
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    stopController.abort();

    await vi.advanceTimersByTimeAsync(250);
    expect(killSpy).toHaveBeenCalledWith(-98_765, "SIGKILL");
    next.emit("exit", 0, null);
  });

  it("terminates the Windows helper process tree immediately via taskkill /PID /T /F on timeout without calling child.kill first", async () => {
    vi.useFakeTimers();
    const hung = fakeChild(54_321);
    const killer = fakeChild(54_322);
    const spawnProcess = vi.fn((command: string) => (command === "taskkill" ? killer : hung));

    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchPlatform: "win32",
      npmExecPath: "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      npmLaunchNodePath: "C:\\Program Files\\nodejs\\node.exe",
      npmLaunchFileProbe: { isFile: () => true, isExecutable: () => true },
      helperTimeoutMs: 1_000,
      helperKillGraceMs: 250,
    });

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    // Must NOT call hung.kill("SIGTERM") first (which sets exitCode=1 and skips /T tree kill on Windows).
    expect(hung.killCalls).toEqual([]);
    expect(spawnProcess).toHaveBeenCalledWith(
      "taskkill",
      ["/PID", "54321", "/T", "/F"],
      expect.objectContaining({
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      }),
    );
    expect(killer.unref).toHaveBeenCalledOnce();

    // Async taskkill error event (e.g. ENOENT) falls back to child.kill("SIGKILL").
    killer.emit("error", Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }));
    expect(hung.killCalls).toEqual(["SIGKILL"]);
  });

  it("injects OS system proxy env before spawning npm exec, skips when explicit proxy exists, and fails open on detector error", async () => {
    const owner = writePid();
    const spawnProcess = vi.fn(() => fakeChild());
    const detectSystemProxy = vi.fn(async () => ({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1",
    }));

    const handle = createSelfUpdateHandler(owner, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "/usr/bin" },
      ...portableDarwin,
      detectSystemProxy,
    });

    handle();
    handle();
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(1));
    expect(detectSystemProxy).toHaveBeenCalledTimes(1);
    const firstEnv = (spawnProcess.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(firstEnv?.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(firstEnv?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(firstEnv?.ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS).toBe("HTTP_PROXY,HTTPS_PROXY,NO_PROXY");
    (spawnProcess.mock.results[0]!.value as ChildProcess).emit("exit", 0, null);

    // Explicit proxy env skips detector and does not set ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS.
    detectSystemProxy.mockClear();
    const explicitHandle = createSelfUpdateHandler(owner, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "/usr/bin", HTTPS_PROXY: "http://custom:8080", ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS: "HTTPS_PROXY" },
      ...portableDarwin,
      detectSystemProxy,
    });
    explicitHandle();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(detectSystemProxy).not.toHaveBeenCalled();
    const explicitEnv = (spawnProcess.mock.calls[1]![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(explicitEnv?.HTTPS_PROXY).toBe("http://custom:8080");
    expect(explicitEnv?.ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS).toBeUndefined();
    (spawnProcess.mock.results[1]!.value as ChildProcess).emit("exit", 0, null);

    // Pre-existing NO_PROXY is preserved and excluded from ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS.
    const partialHandle = createSelfUpdateHandler(owner, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "/usr/bin", NO_PROXY: "corp.internal" },
      ...portableDarwin,
      detectSystemProxy,
    });
    partialHandle();
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(3));
    const partialEnv = (spawnProcess.mock.calls[2]![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(partialEnv?.NO_PROXY).toBe("corp.internal");
    expect(partialEnv?.ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS).toBe("HTTP_PROXY,HTTPS_PROXY");
    (spawnProcess.mock.results[2]!.value as ChildProcess).emit("exit", 0, null);

    // Failing detector fails open.
    const failingDetector = vi.fn(async () => { throw new Error("scutil unavailable"); });
    const failOpenHandle = createSelfUpdateHandler(owner, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "/usr/bin" },
      ...portableDarwin,
      detectSystemProxy: failingDetector,
    });
    failOpenHandle();
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledTimes(4));
  });

  it("strips injected proxy keys, marker, and npm-exec lifecycle keys while preserving explicit proxy, user npm_config_*, and rollback npm proxy", async () => {
    const stripped = stripSelfUpdateInheritedEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
      HTTPS_PROXY: "http://user-explicit:8443",
      ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS: "HTTP_PROXY,NO_PROXY",
      npm_execpath: npmPath,
      npm_node_execpath: "/usr/bin/node",
      NODE: "/usr/bin/node",
      npm_command: "exec",
      npm_lifecycle_event: "exec",
      npm_package_name: "@alook/daemon",
      npm_config_prefer_online: "true",
      npm_config_yes: "true",
      npm_config_audit: "false",
      npm_config_local_prefix: "/tmp/npx-cache",
      npm_config_global_prefix: "/usr/local",
      INIT_CWD: "/tmp/npx-cache",
      npm_config_registry: "https://registry.npmmirror.com",
      npm_config_proxy: "http://corp:8080",
      npm_config_https_proxy: "http://corp:8443",
      npm_config_cafile: "/etc/ssl/corp.pem",
    });
    expect(stripped).toEqual({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://user-explicit:8443",
      npm_config_registry: "https://registry.npmmirror.com",
      npm_config_proxy: "http://corp:8080",
      npm_config_https_proxy: "http://corp:8443",
      npm_config_cafile: "/etc/ssl/corp.pem",
    });
    expect(stripSelfUpdateInheritedEnv({
      NODE: "/custom/node",
      npm_node_execpath: "/usr/bin/node",
    })).toEqual({ NODE: "/custom/node" });

    // On rollback, daemonReplace preserves process.env so runPinnedResume still receives injected proxy + marker + user npm_config_*.
    const owner = writePid();
    writeLaunch("0.0.1");
    const requestId = "request_strip_proxy_env";
    writeIntent(owner, requestId);
    vi.stubEnv("npm_execpath", npmPath);
    vi.stubEnv("npm_config_registry", "https://registry.npmmirror.com");
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:7890");
    vi.stubEnv("HTTPS_PROXY", "http://user-explicit:8443");
    vi.stubEnv("ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS", "HTTP_PROXY");
    lifecycleMocks.stopExactDaemonPid.mockResolvedValue(undefined);
    lifecycleMocks.daemonResume.mockRejectedValueOnce(new Error("new daemon failed"));
    lifecycleMocks.spawn.mockImplementationOnce(() => {
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });

    await daemonReplace({ id: machineId, baseDir, requestId });

    expect(lifecycleMocks.daemonResume).toHaveBeenCalledExactlyOnceWith({ id: machineId, baseDir, requestId });
    const rollbackEnv = (lifecycleMocks.spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(rollbackEnv?.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(rollbackEnv?.ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS).toBe("HTTP_PROXY");
    expect(rollbackEnv?.HTTPS_PROXY).toBe("http://user-explicit:8443");
    expect(rollbackEnv?.npm_config_registry ?? rollbackEnv?.NPM_CONFIG_REGISTRY).toBe("https://registry.npmmirror.com");
  });

  it("retries transient network/lock errors on exact pinned delays inside timeout budget and emits scrubbed status codes", async () => {
    vi.useFakeTimers();
    const expectedDelays = [5_000, 15_000, 30_000, 45_000];
    expect(DEFAULT_RETRY_DELAYS_MS).toEqual(expectedDelays);
    expect(DEFAULT_HELPER_TIMEOUT_MS).toBeGreaterThanOrEqual(expectedDelays.reduce((sum, ms) => sum + ms, 0));

    const statuses: DaemonUpdateStatusEvent[] = [];
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      onStatus: (status) => statuses.push(status),
    });
    const logPath = path.join(daemonDir, "update.log");

    // Transient network/lock failures retry on exact pinned schedule (never 1ms early) then emit network_error.
    handle();
    const transientOutputs = [
      "npm error code ETIMEDOUT\n",
      "npm error code ECONNRESET\n",
      "npm error code EBUSY\n",
      "npm error fetch failed\n",
      "npm error code E503\n",
    ];
    for (let i = 0; i < transientOutputs.length; i += 1) {
      fs.appendFileSync(logPath, transientOutputs[i]!);
      (spawnProcess.mock.results[i]!.value as ChildProcess).emit("exit", 1, null);
      const delay = expectedDelays[i];
      if (delay !== undefined) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(spawnProcess).toHaveBeenCalledTimes(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(spawnProcess).toHaveBeenCalledTimes(i + 2);
      }
    }
    expect(spawnProcess).toHaveBeenCalledTimes(5);
    expect(statuses.at(-1)).toEqual({ phase: "failed", code: "network_error" });

    // Permission denied fails immediately without retrying.
    statuses.length = 0;
    handle();
    fs.appendFileSync(logPath, "npm error code EACCES /Users/secret/path\n");
    (spawnProcess.mock.results[5]!.value as ChildProcess).emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(spawnProcess).toHaveBeenCalledTimes(6);
    expect(statuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "permission_denied" },
    ]);
  });

  it("writes the rollback status marker with daemonVersion before runPinnedResume starts, ignores version-mismatched markers, and cleans up on failure", async () => {
    const owner = writePid();
    writeLaunch("0.0.1");
    const requestId = "request_rollback_marker";
    const markerFile = lastUpdateStatusPath(baseDir, machineId);
    writeIntent(owner, requestId);
    vi.stubEnv("npm_execpath", npmPath);
    lifecycleMocks.stopExactDaemonPid.mockResolvedValue(undefined);
    lifecycleMocks.daemonResume.mockRejectedValue(new Error("new daemon failed"));
    let markerExistedAtResumeStart = false;
    lifecycleMocks.spawn.mockImplementation(() => {
      markerExistedAtResumeStart = fs.existsSync(markerFile);
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    });

    await daemonReplace({ id: machineId, baseDir, requestId });

    expect(markerExistedAtResumeStart).toBe(true);
    expect(fs.existsSync(markerFile)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(markerFile).mode & 0o777).toBe(0o600);

    // Peek preserves a fresh matching-version marker on disk until explicitly removed after confirmed send.
    expect(peekLastUpdateStatusMarker(baseDir, machineId, { currentVersion: "0.0.1" })).toEqual({
      phase: "rolled_back",
      code: "rollback_ready",
    });
    expect(fs.existsSync(markerFile)).toBe(true);

    // Mismatched daemonVersion (e.g. after a later successful upgrade) is ignored and unlinked.
    expect(peekLastUpdateStatusMarker(baseDir, machineId, { currentVersion: "0.0.2" })).toBeNull();
    expect(fs.existsSync(markerFile)).toBe(false);

    // Explicit remove deletes a matching marker cleanly.
    fs.writeFileSync(markerFile, JSON.stringify({
      phase: "rolled_back",
      code: "rollback_ready",
      daemonVersion: "0.0.1",
      at: new Date().toISOString(),
    }), { mode: 0o600 });
    removeLastUpdateStatusMarker(baseDir, machineId);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Failed rollback unlinks the pre-written marker cleanly before rejecting.
    fs.writeFileSync(path.join(daemonDir, "daemon.pid"), JSON.stringify(owner), { mode: 0o600 });
    writeIntent(owner, requestId);
    let markerExistedBeforeFailure = false;
    lifecycleMocks.spawn.mockImplementation(() => {
      markerExistedBeforeFailure = fs.existsSync(markerFile);
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", 1, null));
      return child;
    });
    await expect(daemonReplace({ id: machineId, baseDir, requestId })).rejects.toThrow("rollback resume exited 1");
    expect(markerExistedBeforeFailure).toBe(true);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Stale marker (> 5 min) is unlinked and ignored on peek.
    fs.writeFileSync(markerFile, JSON.stringify({
      phase: "rolled_back",
      code: "rollback_ready",
      at: new Date(Date.now() - 10 * 60_000).toISOString(),
    }), { mode: 0o600 });
    expect(peekLastUpdateStatusMarker(baseDir, machineId)).toBeNull();
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it("consumes machine:update without propagating sync or async handler failures", async () => {
    const syncListener = createSelfUpdateCommandListener(() => {
      throw new Error("sync boom");
    });
    expect(() => syncListener({ type: "machine:update" })).not.toThrow();

    const asyncListener = createSelfUpdateCommandListener(async () => {
      throw new Error("async boom");
    });
    expect(() => asyncListener({ type: "machine:update" })).not.toThrow();
    await Promise.resolve();
  });

  it("redacts vch_ and aac_ tokens alongside cmk_/cmt_ in update.log", () => {
    appendUpdateLog(baseDir, machineId, "helper_error", {
      detail: "leaked vch_voucherToken_1 aac_accessCode-2 cmk_key_3 cmt_tok_4",
    });
    const logContent = fs.readFileSync(path.join(daemonDir, "update.log"), "utf8");
    expect(logContent).not.toContain("vch_voucherToken_1");
    expect(logContent).not.toContain("aac_accessCode-2");
    expect(logContent).not.toContain("cmk_key_3");
    expect(logContent).not.toContain("cmt_tok_4");
    expect(logContent).toContain("[redacted-token]");
  });

  it("refuses npm self-update and daemonReplace when installSource is managed-slot", async () => {
    const owner = writePid();
    const statuses: DaemonUpdateStatusEvent[] = [];
    const spawnProcess = vi.fn(() => fakeChild());
    const warn = vi.fn();
    const handle = createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
      installSource: "managed-slot",
    }, {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchEnv: { PATH: "" },
      npmLaunchFileProbe: { isFile: () => false, isExecutable: () => false },
      onStatus: (status) => statuses.push(status),
      logger: { info: vi.fn(), warn },
    });

    handle();

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(statuses).toEqual([{ phase: "failed", code: "update_failed" }]);
    expect(warn).toHaveBeenCalledWith(
      "daemon self-update skipped: managed-slot updates are owned by desktop runtime",
      expect.objectContaining({ machineId, installSource: "managed-slot" }),
    );
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

    fs.writeFileSync(
      path.join(baseDir, "daemons", `${machineId}.credential.json`),
      JSON.stringify({
        schemaVersion: 1,
        credential: "cmk_UNIT_TEST_SECRET",
        machineId,
        serverUrl: "http://server",
        wsUrl: "ws://server",
        daemonVersion: "0.0.1",
        installSource: "managed-slot",
      }),
      { mode: 0o600 },
    );
    const requestId = "request_managed_slot_guard";
    writeIntent(owner, requestId);

    await expect(daemonReplace({ id: machineId, baseDir, requestId })).rejects.toThrow(
      "daemon replace is not supported for managed-slot daemons",
    );
    expect(lifecycleMocks.stopExactDaemonPid).not.toHaveBeenCalled();
    expect(lifecycleMocks.daemonResume).not.toHaveBeenCalled();
    expect(lifecycleMocks.spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
  });
});

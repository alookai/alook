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
import { classifyManagedSlotExitOutput } from "./managed-slot-update";
import {
  DEFAULT_HELPER_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_SILENT_EXIT_GRACE_MS,
  appendUpdateLog,
  createDaemonSelfUpdateController,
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
  let testStopControllers: AbortController[];

  beforeEach(() => {
    lifecycleMocks.daemonResume.mockReset();
    lifecycleMocks.spawn.mockReset();
    lifecycleMocks.stopExactDaemonPid.mockReset();
    testStopControllers = [];
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-update-unit-"));
    daemonDir = path.join(baseDir, "daemons", machineId);
    fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    npmPath = path.join(baseDir, "npm-cli.js");
    fs.writeFileSync(npmPath, "", { mode: 0o600 });
  });

  afterEach(() => {
    for (const ctrl of testStopControllers) ctrl.abort();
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

  function writeIntent(owner: ReturnType<typeof writePid>, requestId: string, extra: Record<string, unknown> = {}) {
    fs.writeFileSync(path.join(daemonDir, "update-intent.json"), JSON.stringify({
      schemaVersion: 1,
      requestId,
      ...owner,
      ...extra,
    }), { mode: 0o600 });
  }

  function writeManagedSlotIntent(
    owner: ReturnType<typeof writePid>,
    requestId: string,
    extra: Record<string, unknown> = {},
  ) {
    writeIntent(owner, requestId, {
      priorVersion: "0.0.1",
      targetVersion: readDaemonVersion(),
      minSecurityVersion: "0.0.1",
      manifestTimestamp: 1766000050,
      publishedAt: "2026-12-24T01:00:00Z",
      ...extra,
    });
  }

  function createSelfUpdateHandler(
    owner = writePid(),
    deps: Parameters<typeof createDaemonSelfUpdateHandler>[1] = {},
    configOverrides: Partial<Parameters<typeof createDaemonSelfUpdateHandler>[0]> = {},
  ) {
    let stopSignal = deps.stopSignal;
    if (!stopSignal) {
      const ctrl = new AbortController();
      testStopControllers.push(ctrl);
      stopSignal = ctrl.signal;
    }
    const baseDeps = "npmExecPath" in deps ? deps : { npmExecPath: npmPath, ...deps };
    const resolvedDeps = { ...baseDeps, stopSignal };
    return createDaemonSelfUpdateHandler({
      machineId,
      baseDir,
      pid: owner.pid,
      startedAt: owner.startedAt,
      ownerToken: owner.ownerToken,
      ...configOverrides,
    }, resolvedDeps);
  }

  function writeLaunch(version: string, extra: Record<string, unknown> = {}) {
    fs.writeFileSync(
      path.join(baseDir, "daemons", `${machineId}.credential.json`),
      JSON.stringify({
        schemaVersion: 1,
        credential: "cmk_UNIT_TEST_SECRET",
        machineId,
        serverUrl: "http://server",
        wsUrl: "ws://server",
        daemonVersion: version,
        ...extra,
      }),
      { mode: 0o600 },
    );
  }

  function writeCurrentPointer(managedRoot: string, overrides: Record<string, unknown> = {}) {
    fs.writeFileSync(
      path.join(managedRoot, "current.json"),
      JSON.stringify({
        schemaVersion: 1,
        nodeVersion: "22.24.0",
        currentSlot: "0.0.1",
        minSecurityVersion: "0.0.1",
        highestManifestTimestamp: 1766000000,
        updatedAt: "2026-12-24T00:00:00Z",
        ...overrides,
      }),
    );
  }

  function readCurrentPointer(managedRoot: string) {
    return JSON.parse(fs.readFileSync(path.join(managedRoot, "current.json"), "utf8")) as {
      currentSlot: string;
      highestManifestTimestamp: number;
    };
  }

  function writePriorSlotEntry(managedRoot: string, version = "0.0.1") {
    const entry = path.join(managedRoot, "slots", version, "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "// prior slot\n");
    return entry;
  }

  async function withManagedRoot(
    prefix: string,
    fn: (managedRoot: string) => Promise<void> | void,
    opts?: { setEnv?: boolean },
  ) {
    const managedRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const prevEnvRoot = process.env.ALOOK_MANAGED_ROOT;
    if (opts?.setEnv) process.env.ALOOK_MANAGED_ROOT = managedRoot;
    try {
      await fn(managedRoot);
    } finally {
      if (opts?.setEnv) {
        if (prevEnvRoot === undefined) delete process.env.ALOOK_MANAGED_ROOT;
        else process.env.ALOOK_MANAGED_ROOT = prevEnvRoot;
      }
      fs.rmSync(managedRoot, { recursive: true, force: true });
    }
  }

  function spawnExitingChild(exitCode = 0) {
    const child = fakeChild();
    queueMicrotask(() => child.emit("exit", exitCode, null));
    return child;
  }

  function asSpawn(fn: ReturnType<typeof vi.fn>) {
    return fn as unknown as typeof import("node:child_process").spawn;
  }

  it("spawns one fixed latest helper, persists the full tuple, and becomes retryable after early exit", () => {
    for (const key of TEST_SECRET_ENV_KEYS) vi.stubEnv(key, `secret_${key}`);
    const owner = writePid();
    const children = [fakeChild(), fakeChild()];
    const spawnProcess = vi.fn((..._args: unknown[]) => children.shift()!);
    const handle = createSelfUpdateHandler(owner, { spawnProcess: asSpawn(spawnProcess) });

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
    const binDir = "/safe-bin";
    const fallbackNpm = `${binDir}/npm`;
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => filePath === fallbackNpm,
      isExecutable: (filePath) => filePath === fallbackNpm,
    };
    const spawnProcess = vi.fn((..._args: unknown[]) => fakeChild());
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: asSpawn(spawnProcess),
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
    const nvmBin = "/home/dev/.nvm/versions/node/v22.12.0/bin";
    const nvmNode = `${nvmBin}/node`;
    const siblingCli = "/home/dev/.nvm/versions/node/v22.12.0/lib/node_modules/npm/bin/npm-cli.js";
    const spawnProcess = vi.fn((..._args: unknown[]) => fakeChild());
    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: asSpawn(spawnProcess),
      npmExecPath: undefined,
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
    expect((args as string[])[0]).toBe(siblingCli);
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

  it("never selects extensionless POSIX npm scripts on Windows and unquotes quoted PATH entries", () => {
    const posixSibling = "C:\\Users\\dev\\scoop\\shims\\npm";
    const posixOnPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\npm";
    const quotedCmd = "C:\\Program Files\\nodejs\\npm.cmd";
    const quotedCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    const files = new Set([posixSibling, posixOnPath, quotedCmd, quotedCli]);
    const probe: NpmLaunchFileProbe = {
      isFile: (filePath) => files.has(filePath),
      isExecutable: () => true,
    };

    expect(resolveNpmLaunchCommand({
      env: { Path: "C:\\Users\\dev\\AppData\\Roaming\\npm; \"C:\\Program Files\\nodejs\" " },
      platform: "win32",
      nodePath: "C:\\Users\\dev\\scoop\\shims\\node.exe",
      probe,
    })).toEqual({
      file: "C:\\Users\\dev\\scoop\\shims\\node.exe",
      prefixArgs: [quotedCli],
    });

    expect(() => resolveNpmLaunchCommand({
      env: { Path: "C:\\Users\\dev\\AppData\\Roaming\\npm" },
      platform: "win32",
      nodePath: "C:\\Users\\dev\\scoop\\shims\\node.exe",
      probe: {
        isFile: (filePath) => filePath === posixSibling || filePath === posixOnPath,
        isExecutable: () => true,
      },
    })).toThrow("no safe npm executable was found on PATH");
  });

  it("resolves Windows .cmd shims and realpath targets to verified npm-cli.js while rejecting unsafe targets", () => {
    const shimCmd = "C:\\Users\\dev\\scoop\\shims\\npm.cmd";
    const targetCli = "C:\\Users\\dev\\scoop\\apps\\nodejs\\current\\node_modules\\npm\\bin\\npm-cli.js";
    const hopCmd = "C:\\Users\\dev\\scoop\\apps\\nodejs\\current\\npm.cmd";
    const linkHopCmd = "C:\\Users\\dev\\links\\npm.cmd";
    const files = new Set([shimCmd, targetCli]);

    // 1) Relative %~dp0 shim target (including double-backslash prefix and SET assignment form)
    for (const shimBody of [
      '@echo off\r\n"%~dp0\\..\\apps\\nodejs\\current\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
      '@echo off\r\n"%~dp0\\\\..\\apps\\nodejs\\current\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
      '@echo off\r\nSET "NPM_CLI_JS=%~dp0\\..\\apps\\nodejs\\current\\node_modules\\npm\\bin\\npm-cli.js"\r\n',
      '@echo off\r\nSET "NPM_CLI_JS=\'%~dp0\\..\\apps\\nodejs\\current\\node_modules\\npm\\bin\\npm-cli.js\'"\r\n',
    ]) {
      expect(resolveNpmLaunchCommand({
        env: { PATH: "C:\\Users\\dev\\scoop\\shims" },
        platform: "win32",
        nodePath: "C:\\node\\node.exe",
        probe: {
          isFile: (f) => files.has(f),
          isExecutable: () => false,
          readFileText: (f) => (f === shimCmd ? shimBody : null),
          realpath: () => null,
        },
      })).toEqual({ file: "C:\\node\\node.exe", prefixArgs: [targetCli] });
    }

    // 2) 1-hop .cmd shim (direct and symlinked via realpath)
    expect(resolveNpmLaunchCommand({
      env: { PATH: "C:\\Users\\dev\\scoop\\shims" },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe: {
        isFile: (f) => files.has(f),
        isExecutable: () => false,
        readFileText: (f) => (f === shimCmd ? `@"${hopCmd}" %*\r\n` : null),
      },
    })).toEqual({ file: "C:\\node\\node.exe", prefixArgs: [targetCli] });

    expect(resolveNpmLaunchCommand({
      env: { PATH: "C:\\Users\\dev\\scoop\\shims" },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe: {
        isFile: (f) => files.has(f),
        isExecutable: () => false,
        readFileText: (f) => (f === shimCmd ? `@"${linkHopCmd}" %*\r\n` : null),
        realpath: (f) => (f === linkHopCmd ? hopCmd : null),
      },
    })).toEqual({ file: "C:\\node\\node.exe", prefixArgs: [targetCli] });

    // 3) Rejects non-npm-cli.js, UNC, NUL, shell-control chars, and drive-root escape after %~dp0
    const evilFiles = new Set([
      shimCmd,
      "C:\\evil\\not-npm.js",
      "C:\\evil\\npm-cli.js",
      "\\\\evil\\share\\node_modules\\npm\\bin\\npm-cli.js",
      "C:\\bad&calc\\npm-cli.js",
    ]);
    for (const badBody of [
      '"C:\\evil\\not-npm.js" %*',
      '"\\\\evil\\share\\node_modules\\npm\\bin\\npm-cli.js" %*',
      '"C:\\bad&calc\\npm-cli.js" %*',
      '"%UNEXPANDED%\\npm-cli.js" %*',
      '"C:\\tools\\npm-cli.js\0evil" %*',
      '"%~dp0C:\\evil\\npm-cli.js" %*',
      '"%~dp0\\C:\\evil\\npm-cli.js" %*',
    ]) {
      expect(() => resolveNpmLaunchCommand({
        env: { PATH: "C:\\Users\\dev\\scoop\\shims", NPM_EXECPATH: "\\\\evil\\share\\npm-cli.js" },
        platform: "win32",
        nodePath: "C:\\node\\node.exe",
        probe: {
          isFile: (f) => evilFiles.has(f),
          isExecutable: () => false,
          readFileText: () => badBody,
          realpath: () => null,
        },
      })).toThrow("no safe npm executable was found on PATH");
    }

    // 4) Symlink/junction realpath on node.exe and npm.cmd resolves sibling npm-cli.js
    const realNode = "C:\\Users\\dev\\nvm\\v22.14.0\\node.exe";
    const realCli = "C:\\Users\\dev\\nvm\\v22.14.0\\node_modules\\npm\\bin\\npm-cli.js";
    expect(resolveNpmLaunchCommand({
      env: {},
      platform: "win32",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      probe: {
        isFile: (f) => f === realCli,
        isExecutable: () => false,
        realpath: (f) => (f === "C:\\Program Files\\nodejs\\node.exe" ? realNode : null),
      },
    })).toEqual({ file: "C:\\Program Files\\nodejs\\node.exe", prefixArgs: [realCli] });

    const realCmd = "C:\\Users\\dev\\nvm\\v22.14.0\\npm.cmd";
    expect(resolveNpmLaunchCommand({
      env: { PATH: "C:\\Users\\dev\\scoop\\shims" },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe: {
        isFile: (f) => f === shimCmd || f === realCli,
        isExecutable: () => false,
        realpath: (f) => (f === shimCmd ? realCmd : null),
      },
    })).toEqual({ file: "C:\\node\\node.exe", prefixArgs: [realCli] });
  });

  it("ignores non-npm npm_execpath binaries/shims/scripts and deduplicates Windows PATH keys", () => {
    const pnpmCjs = "C:\\tools\\pnpm.cjs";
    const pnpmExe = "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.exe";
    const pnpmCmd = "C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cmd";
    const fallbackCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    for (const badExec of [pnpmCjs, pnpmExe, pnpmCmd]) {
      expect(resolveNpmLaunchCommand({
        env: { npm_execpath: badExec, ProgramFiles: "C:\\Program Files" },
        platform: "win32",
        nodePath: "C:\\isolated\\node.exe",
        probe: {
          isFile: (f) => f === badExec || f === fallbackCli,
          isExecutable: () => false,
          readFileText: (f) => (f === pnpmCmd ? `"${fallbackCli}"` : null),
        },
      })).toEqual({ file: "C:\\isolated\\node.exe", prefixArgs: [fallbackCli] });
    }

    const posixPnpm = "/opt/homebrew/bin/pnpm";
    const posixNpm = "/opt/homebrew/bin/npm";
    expect(resolveNpmLaunchCommand({
      env: { npm_execpath: posixPnpm, PATH: "/opt/homebrew/bin" },
      platform: "darwin",
      nodePath: "/isolated/node",
      probe: {
        isFile: (f) => f === posixPnpm || f === posixNpm,
        isExecutable: (f) => f === posixPnpm || f === posixNpm,
      },
    })).toEqual({ file: posixNpm, prefixArgs: [] });

    const merged = envWithNodeDirOnPath(
      { PATH: "", Path: "C:\\Windows\\System32" },
      "C:\\node\\node.exe",
      "win32",
    );
    expect(merged).toEqual({ Path: "C:\\node;C:\\Windows\\System32" });
    expect("PATH" in merged).toBe(false);

    const alreadyFirst = envWithNodeDirOnPath(
      { PATH: "", Path: "C:\\node;C:\\Windows\\System32" },
      "C:\\node\\node.exe",
      "win32",
    );
    expect(alreadyFirst).toEqual({ Path: "C:\\node;C:\\Windows\\System32" });
    expect("PATH" in alreadyFirst).toBe(false);
  });

  it("supports case-insensitive NPM_EXECPATH and standard Windows fallback dirs only after sibling and PATH miss", () => {
    const execCli = "C:\\custom\\npm-cli.js";
    expect(resolveNpmLaunchCommand({
      env: { NPM_EXECPATH: execCli },
      platform: "win32",
      nodePath: "C:\\node\\node.exe",
      probe: {
        isFile: (f) => f === execCli,
        isExecutable: () => false,
      },
    })).toEqual({ file: "C:\\node\\node.exe", prefixArgs: [execCli] });

    const fallbackCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    const pathCli = "C:\\preferred\\node_modules\\npm\\bin\\npm-cli.js";
    const pathCmd = "C:\\preferred\\npm.cmd";
    // Fallback used when PATH is empty
    expect(resolveNpmLaunchCommand({
      env: { ProgramFiles: "C:\\Program Files", APPDATA: "\\\\unc\\ignored" },
      platform: "win32",
      nodePath: "C:\\isolated\\node.exe",
      probe: {
        isFile: (f) => f === fallbackCli,
        isExecutable: () => false,
      },
    })).toEqual({ file: "C:\\isolated\\node.exe", prefixArgs: [fallbackCli] });

    // PATH wins ahead of standard Windows fallback dirs
    expect(resolveNpmLaunchCommand({
      env: { PATH: "C:\\preferred", ProgramFiles: "C:\\Program Files" },
      platform: "win32",
      nodePath: "C:\\isolated\\node.exe",
      probe: {
        isFile: (f) => f === pathCmd || f === pathCli || f === fallbackCli,
        isExecutable: () => false,
      },
    })).toEqual({ file: "C:\\isolated\\node.exe", prefixArgs: [pathCli] });
  });

  it("does not spawn when only the pidfile ownerToken differs from the running owner", () => {
    const diskOwner = writePid("replacement-owner");
    const spawnProcess = vi.fn(() => fakeChild());
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const handle = createSelfUpdateHandler(
      diskOwner,
      { spawnProcess: asSpawn(spawnProcess) },
      { ownerToken: "original-running-owner" },
    );

    handle();

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
  });

  it("keeps ownership untouched when the npm launch context is unavailable", () => {
    const owner = writePid();
    const spawnProcess = vi.fn(() => fakeChild());
    const handle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawnProcess),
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
    writeIntent(intentOwner, requestId);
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

  function nextMajorVersion(version: string): string {
    const major = Number(version.split(".")[0]);
    if (!Number.isSafeInteger(major) || major < 0) {
      throw new Error(`Unexpected version format: ${version}`);
    }
    return `${major + 1}.0.0`;
  }

  it.each([
    ["same", readDaemonVersion()],
    ["older", nextMajorVersion(readDaemonVersion())],
  ])("keeps the old daemon alive when the loaded helper is %s", async (_case, recordedVersion) => {
    const owner = writePid();
    writeLaunch(recordedVersion);
    const requestId = "request_1234567890";
    writeIntent(owner, requestId);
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
    writeIntent(owner, requestId);
    vi.stubEnv("npm_execpath", npmPath);
    for (const key of TEST_SECRET_ENV_KEYS) vi.stubEnv(key, `secret_${key}`);
    lifecycleMocks.stopExactDaemonPid.mockResolvedValue(undefined);
    lifecycleMocks.daemonResume.mockRejectedValue(new Error("new daemon failed readiness"));
    lifecycleMocks.spawn.mockImplementation(() => spawnExitingChild(0));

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
    const spawnProcess = vi.fn((..._args: unknown[]) => children.shift()!);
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

  it("terminates the Windows helper process tree immediately via System32\\taskkill.exe /PID /T /F on timeout without calling child.kill first", async () => {
    vi.useFakeTimers();
    const hung = fakeChild(54_321);
    const killer = fakeChild(54_322);
    const expectedTaskkill = "C:\\Windows\\System32\\taskkill.exe";
    const spawnProcess = vi.fn((command: string) => (command === expectedTaskkill ? killer : hung));

    const handle = createSelfUpdateHandler(writePid(), {
      spawnProcess: spawnProcess as typeof import("node:child_process").spawn,
      npmLaunchPlatform: "win32",
      npmLaunchEnv: { SystemRoot: "C:\\Windows" },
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
      expectedTaskkill,
      ["/PID", "54321", "/T", "/F"],
      expect.objectContaining({
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      }),
    );
    expect(killer.unref).toHaveBeenCalledOnce();

    // Async taskkill error event or non-zero exit code falls back to child.kill("SIGKILL").
    killer.emit("exit", 128, null);
    expect(hung.killCalls).toEqual(["SIGKILL"]);
    killer.emit("error", Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }));
    expect(hung.killCalls).toEqual(["SIGKILL", "SIGKILL"]);
  });

  it("injects OS system proxy env before spawning npm exec, skips when explicit proxy exists, and fails open on detector error", async () => {
    const owner = writePid();
    const spawnProcess = vi.fn((..._args: unknown[]) => fakeChild());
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
    vi.stubEnv("NPM_CONFIG_PREFER_ONLINE", "true");
    vi.stubEnv("npm_config_prefer_online", "true");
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
    expect(Object.keys(rollbackEnv ?? {}).some((k) => /^npm_config_prefer_online$/i.test(k))).toBe(false);
    expect(rollbackEnv?.npm_config_prefer_offline).toBe("true");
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

  it("never falls back to npm for managed-slot updates and rolls back live version N when daemonReplace resume fails", async () => {
    const owner = writePid();
    const statuses: DaemonUpdateStatusEvent[] = [];
    const spawnProcess = vi.fn(() => fakeChild());
    const warn = vi.fn();
    await withManagedRoot("alook-replace-managed-", async (managedRoot) => {
      writeCurrentPointer(managedRoot, { currentSlot: "0.1.114", minSecurityVersion: "0.1.110" });
      const handle = createSelfUpdateHandler(owner, {
        spawnProcess: asSpawn(spawnProcess),
        npmExecPath: undefined,
        npmLaunchEnv: { PATH: "", ALOOK_MANAGED_ROOT: managedRoot },
        npmLaunchFileProbe: { isFile: () => false, isExecutable: () => false },
        managedSlotFetch: vi.fn(async () => new Response("offline", { status: 503 })) as unknown as typeof fetch,
        onStatus: (status) => statuses.push(status),
        logger: { info: vi.fn(), warn },
      }, { installSource: "managed-slot", daemonVersion: "0.1.114" });

      handle();
      await vi.waitFor(() => expect(statuses).toHaveLength(2));
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(statuses[0]).toEqual({ phase: "started", code: "helper_started" });
      expect(statuses[1]).toEqual({ phase: "failed", code: "network_error" });
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

      // Managed-slot daemonReplace runs stop N -> resume N+1 directly without npm, and rolls back current.json + resumes live N on failure.
      const priorEntry = writePriorSlotEntry(managedRoot);
      const currentVer = readDaemonVersion();
      writeCurrentPointer(managedRoot);
      writeLaunch("0.0.1", { installSource: "managed-slot" });
      const requestId = "request_managed_slot_rollback";
      writeManagedSlotIntent(owner, requestId);
      const lockPath = path.join(managedRoot, "current.lock");
      let lockHeldDuringStop = false;
      let lockHeldDuringResume = false;
      let lockHeldDuringRollback = false;
      lifecycleMocks.stopExactDaemonPid.mockImplementationOnce(async () => {
        lockHeldDuringStop = fs.existsSync(lockPath);
      });
      lifecycleMocks.daemonResume.mockImplementationOnce(async () => {
        lockHeldDuringResume = fs.existsSync(lockPath);
        throw new Error("new slot crashed on resume");
      });
      lifecycleMocks.spawn.mockImplementationOnce(() => {
        lockHeldDuringRollback = fs.existsSync(lockPath);
        return spawnExitingChild(0);
      });

      await daemonReplace({ id: machineId, baseDir, requestId });

      expect(lockHeldDuringStop).toBe(false);
      expect(lockHeldDuringResume).toBe(false);
      expect(lockHeldDuringRollback).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(lifecycleMocks.stopExactDaemonPid).toHaveBeenCalledWith(owner.pid);
      expect(lifecycleMocks.daemonResume).toHaveBeenCalledWith({ id: machineId, baseDir, requestId });
      expect(lifecycleMocks.spawn).toHaveBeenCalledTimes(1);
      const [spawnFile, spawnArgs] = lifecycleMocks.spawn.mock.calls[0] as [string, string[]];
      expect(spawnFile).toBe(process.execPath);
      expect(spawnArgs).toContain(priorEntry);
      expect(spawnArgs.join(" ")).not.toContain("npm");
      const rolledPointer = readCurrentPointer(managedRoot);
      expect(rolledPointer.currentSlot).toBe("0.0.1");
      expect(rolledPointer.highestManifestTimestamp).toBe(1766000050);
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

      // Multi-daemon catch-up: Daemon B on 0.0.1 catching up to already-committed currentSlot == currentVer
      // MUST succeed and if Daemon B fails resume, MUST NOT roll back Daemon A's current.json pointer!
      const targetSlotDir = path.join(managedRoot, "slots", currentVer);
      fs.mkdirSync(path.join(targetSlotDir, "dist", "cli"), { recursive: true });
      fs.mkdirSync(path.join(targetSlotDir, "dist", "assets", "quickjs"), { recursive: true });
      fs.writeFileSync(path.join(targetSlotDir, "package.json"), JSON.stringify({ name: "@alook/daemon", version: currentVer }));
      fs.writeFileSync(path.join(targetSlotDir, "dist", "cli", "index.js"), "// target\n");
      fs.writeFileSync(path.join(targetSlotDir, "dist", "assets", "quickjs", "package.json"), "{}");
      writeCurrentPointer(managedRoot, {
        currentSlot: currentVer,
        previousSlot: "0.0.1",
        highestManifestTimestamp: 1766000060,
        updatedAt: "2026-12-24T01:30:00Z",
      });
      const catchupReqId = "request_managed_slot_catchup";
      writeManagedSlotIntent(writePid(), catchupReqId, { manifestTimestamp: 1766000060, publishedAt: "2026-12-24T01:30:00Z" });
      lifecycleMocks.daemonResume.mockRejectedValueOnce(new Error("catchup daemon B failed resume"));
      lifecycleMocks.spawn.mockImplementationOnce(() => spawnExitingChild(0));
      await daemonReplace({ id: machineId, baseDir, requestId: catchupReqId });
      // Daemon A's current.json pointer MUST remain untouched at currentVer!
      expect(readCurrentPointer(managedRoot).currentSlot).toBe(currentVer);

      // Cross-daemon race: if another daemon already advanced currentSlot past targetVersion, daemonReplace refuses BEFORE stopping live N.
      writeCurrentPointer(managedRoot, {
        currentSlot: nextMajorVersion(currentVer),
        highestManifestTimestamp: 1766000100,
        updatedAt: "2026-12-24T02:00:00Z",
      });
      const staleReqId = "request_managed_slot_stale";
      writeManagedSlotIntent(writePid(), staleReqId, { manifestTimestamp: 1766000101, publishedAt: "2026-12-24T02:01:00Z" });
      lifecycleMocks.stopExactDaemonPid.mockClear();
      await expect(daemonReplace({ id: machineId, baseDir, requestId: staleReqId })).rejects.toThrow(/not newer than currentSlot/);
      expect(lifecycleMocks.stopExactDaemonPid).not.toHaveBeenCalled();

      // Busy current.lock fails cleanly BEFORE stopping live N and never touches the foreign lock.
      writeCurrentPointer(managedRoot);
      const foreignLock = JSON.stringify({ pid: 999_999_999, ownerToken: "sibling-owner", acquiredAt: "1766000000" });
      fs.writeFileSync(lockPath, foreignLock, { mode: 0o600 });
      const busyReqId = "request_managed_slot_busy";
      writeManagedSlotIntent(writePid(), busyReqId);
      lifecycleMocks.stopExactDaemonPid.mockClear();
      await expect(
        daemonReplace({ id: machineId, baseDir, requestId: busyReqId, lockTimeoutMs: 60 }),
      ).rejects.toThrow(/busy/);
      expect(lifecycleMocks.stopExactDaemonPid).not.toHaveBeenCalled();
      expect(fs.readFileSync(lockPath, "utf8")).toBe(foreignLock);
      fs.unlinkSync(lockPath);

      // Hanging rollback child is deterministically killed at rollbackTimeoutMs and releases current.lock cleanly at fallback cap even if exit never fires.
      const hangReqId = "request_managed_slot_hang_rb";
      writeManagedSlotIntent(writePid(), hangReqId, { manifestTimestamp: 1766000055, publishedAt: "2026-12-24T01:05:00Z" });
      const hungChild = fakeChild(555_123);
      lifecycleMocks.stopExactDaemonPid.mockResolvedValueOnce(undefined);
      lifecycleMocks.daemonResume.mockRejectedValueOnce(new Error("new slot failed on resume"));
      lifecycleMocks.spawn.mockReturnValueOnce(hungChild);
      await expect(
        daemonReplace({ id: machineId, baseDir, requestId: hangReqId, rollbackTimeoutMs: 80 }),
      ).rejects.toThrow(/timed out/);
      expect(hungChild.killCalls).toContain(process.platform === "win32" ? "SIGKILL" : "SIGTERM");
      expect(hungChild.killCalls).toContain("SIGKILL");
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(lastUpdateStatusPath(baseDir, machineId))).toBe(false);

      // Delayed exit after SIGKILL: daemon.replace.lock stays held after SIGKILL until exit fires (while current.lock is NOT held), then releases cleanly.
      const delayedReqId = "request_managed_slot_delayed_rb";
      writeManagedSlotIntent(writePid(), delayedReqId, { manifestTimestamp: 1766000056, publishedAt: "2026-12-24T01:06:00Z" });
      const delayedChild = fakeChild(555_124);
      const replaceLockPath = path.join(daemonDir, "daemon.replace.lock");
      let replaceLockHeldAfterSigkill = false;
      let currentLockHeldAfterSigkill = true;
      let settledBeforeExit = false;
      const origKill = delayedChild.kill.bind(delayedChild);
      delayedChild.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        const res = origKill(signal);
        if (signal === "SIGKILL") {
          setTimeout(() => {
            replaceLockHeldAfterSigkill = fs.existsSync(replaceLockPath);
            currentLockHeldAfterSigkill = fs.existsSync(lockPath);
            delayedChild.emit("exit", null, "SIGKILL");
          }, 30);
        }
        return res;
      }) as typeof delayedChild.kill;
      lifecycleMocks.stopExactDaemonPid.mockResolvedValueOnce(undefined);
      lifecycleMocks.daemonResume.mockRejectedValueOnce(new Error("new slot failed on resume"));
      lifecycleMocks.spawn.mockReturnValueOnce(delayedChild);
      const delayedPromise = daemonReplace({ id: machineId, baseDir, requestId: delayedReqId, rollbackTimeoutMs: 120 });
      delayedPromise.then(
        () => { settledBeforeExit = !replaceLockHeldAfterSigkill; },
        () => { settledBeforeExit = !replaceLockHeldAfterSigkill; },
      );
      await expect(delayedPromise).rejects.toThrow(/timed out/);
      expect(replaceLockHeldAfterSigkill).toBe(true);
      expect(currentLockHeldAfterSigkill).toBe(false);
      expect(settledBeforeExit).toBe(false);
      expect(fs.existsSync(replaceLockPath)).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(lastUpdateStatusPath(baseDir, machineId))).toBe(false);
    }, { setEnv: true });
  });

  it("arms prepare watchdog for managed-slot updates, guards late stale rejections, and never reports npm_not_found on managed-slot ENOENT", async () => {
    vi.useFakeTimers();
    const owner = writePid();
    await withManagedRoot("alook-watchdog-managed-", async (managedRoot) => {
      writeCurrentPointer(managedRoot, { currentSlot: "0.1.114", minSecurityVersion: "0.1.110" });
      const statuses: DaemonUpdateStatusEvent[] = [];
      let rejectFirstFetch!: (err: Error) => void;
      let fetchCall = 0;
      const managedFetch = vi.fn((_url: string | URL | Request) => {
        fetchCall += 1;
        if (fetchCall === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFirstFetch = reject;
          });
        }
        return Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
      }) as unknown as typeof fetch;

      const handle = createSelfUpdateHandler(owner, {
        npmExecPath: undefined,
        npmLaunchEnv: {
          ALOOK_MANAGED_ROOT: managedRoot,
          ALOOK_RELEASE_BASE_URL: "http://127.0.0.1:45999",
          ALOOK_RELEASE_CHANNEL: "stable",
        },
        managedSlotFetch: managedFetch,
        helperTimeoutMs: 500,
        onStatus: (status) => statuses.push(status),
      }, { installSource: "managed-slot", daemonVersion: "0.1.114" });

      // 1. Trigger #1 emits early helper_started before download completes.
      handle();
      expect(statuses).toEqual([{ phase: "started", code: "helper_started" }]);
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(true);

      // 2. Watchdog fires helper_timeout, cleans intent, and releases single-flight.
      await vi.advanceTimersByTimeAsync(500);
      expect(statuses).toEqual([
        { phase: "started", code: "helper_started" },
        { phase: "failed", code: "helper_timeout" },
      ]);
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

      // 3. Late rejection of attempt #1 must NOT double-emit failed or clobber attempt #2.
      rejectFirstFetch(new Error("late hung promise rejection"));
      await Promise.resolve();
      expect(statuses).toHaveLength(2);

      // 4. Subsequent click succeeds in re-entering prepare; ENOENT on managed-slot must NEVER emit npm_not_found.
      handle();
      await vi.waitFor(() => expect(statuses).toHaveLength(4));
      expect(statuses[2]).toEqual({ phase: "started", code: "helper_started" });
      expect(statuses[3]).toEqual({ phase: "failed", code: "update_failed" });
    });
  });

  it("aborts daemonReplace before stopExactDaemonPid if pid ownership shifts after locks are acquired", async () => {
    const owner = writePid();
    await withManagedRoot("alook-postlock-recheck-", async (managedRoot) => {
      writeCurrentPointer(managedRoot);
      writeLaunch("0.0.1", { installSource: "managed-slot" });
      const requestId = "request_postlock_recheck_1";
      writeManagedSlotIntent(owner, requestId);
      writePriorSlotEntry(managedRoot);
      // Hold current.lock briefly so daemonReplace acquires daemon.replace.lock first, then mutate pidfile ownership before current.lock releases!
      const lockPath = path.join(managedRoot, "current.lock");
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ownerToken: "hold-race", acquiredAt: new Date().toISOString() }), { mode: 0o600 });
      setTimeout(() => {
        fs.writeFileSync(
          path.join(daemonDir, "daemon.pid"),
          JSON.stringify({ pid: owner.pid, machineId, startedAt: owner.startedAt, ownerToken: "recycled_owner_tok" }),
        );
        try { fs.unlinkSync(lockPath); } catch {}
      }, 40);

      await expect(daemonReplace({ id: machineId, baseDir, requestId, lockTimeoutMs: 1_000 })).rejects.toThrow(/ownership changed before stopping daemon/);
      expect(lifecycleMocks.stopExactDaemonPid).not.toHaveBeenCalled();
      expect(readCurrentPointer(managedRoot).currentSlot).toBe("0.0.1");
    }, { setEnv: true });
  });

  it("cleans up update-intent.json when stopSignal aborts during managed-slot prepare and surfaces post-settled spawn throws", async () => {
    const owner = writePid();
    await withManagedRoot("alook-cancel-managed-", (managedRoot) => {
      writeCurrentPointer(managedRoot, { currentSlot: "0.1.114", minSecurityVersion: "0.1.110" });
      const stopCtrl = new AbortController();
      const statuses: DaemonUpdateStatusEvent[] = [];
      const handle = createSelfUpdateHandler(owner, {
        npmExecPath: undefined,
        stopSignal: stopCtrl.signal,
        npmLaunchEnv: {
          ALOOK_MANAGED_ROOT: managedRoot,
          ALOOK_RELEASE_BASE_URL: "http://127.0.0.1:45998",
          ALOOK_RELEASE_CHANNEL: "stable",
        },
        managedSlotFetch: vi.fn((_u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_r, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
        })) as unknown as typeof fetch,
        onStatus: (s) => statuses.push(s),
      }, { installSource: "managed-slot", daemonVersion: "0.1.114" });

      handle();
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(true);
      stopCtrl.abort();
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
    });
  });

  it("commits current.json before stopExactDaemonPid (rolling back on stop failure), re-checks minSecurityVersion before resume, and keeps replacement lock if rollback child stays live", async () => {
    const owner = writePid();
    await withManagedRoot("alook-commit-before-stop-", async (managedRoot) => {
      const currentVer = readDaemonVersion();
      writePriorSlotEntry(managedRoot);
      writeCurrentPointer(managedRoot);
      writeLaunch("0.0.1", { installSource: "managed-slot" });

      // 1. current.json is committed BEFORE stopExactDaemonPid runs, and rolled back cleanly if stopExactDaemonPid fails.
      const stopFailReq = "request_commit_before_stop_1";
      writeManagedSlotIntent(owner, stopFailReq);
      let slotSeenDuringStop = "";
      lifecycleMocks.stopExactDaemonPid.mockImplementationOnce(async () => {
        slotSeenDuringStop = readCurrentPointer(managedRoot).currentSlot;
        throw new Error("stop failed before daemon exited");
      });
      await expect(daemonReplace({ id: machineId, baseDir, requestId: stopFailReq })).rejects.toThrow(/stop failed/);
      expect(slotSeenDuringStop).toBe(currentVer);
      expect(readCurrentPointer(managedRoot).currentSlot).toBe("0.0.1");

      // 2. If rollback child stays alive (live process.pid) after kill drain, keep daemon.replace.lock + lastUpdateStatusMarker!
      const liveRbReq = "request_live_rollback_child";
      writeManagedSlotIntent(owner, liveRbReq, { manifestTimestamp: 1766000060, publishedAt: "2026-12-24T01:05:00Z" });
      const liveChild = fakeChild(process.pid);
      lifecycleMocks.stopExactDaemonPid.mockResolvedValueOnce(undefined);
      lifecycleMocks.daemonResume.mockRejectedValueOnce(new Error("resume boom"));
      lifecycleMocks.spawn.mockReturnValueOnce(liveChild);
      await expect(daemonReplace({ id: machineId, baseDir, requestId: liveRbReq, rollbackTimeoutMs: 60 }))
        .rejects.toThrow(/rollback_child_still_alive/);
      expect(fs.existsSync(path.join(daemonDir, "daemon.replace.lock"))).toBe(true);
      expect(fs.existsSync(lastUpdateStatusPath(baseDir, machineId))).toBe(true);
      fs.rmSync(path.join(daemonDir, "daemon.replace.lock"), { force: true });

      // 3. Pre-resume minSecurityVersion floor violation emits downgrade_rejected in update.log.
      const floorReq = "request_pre_resume_floor_fail";
      writePid(owner.ownerToken);
      writeCurrentPointer(managedRoot);
      writeManagedSlotIntent(owner, floorReq, { manifestTimestamp: 1766000070, publishedAt: "2026-12-24T01:10:00Z" });
      lifecycleMocks.stopExactDaemonPid.mockImplementationOnce(async () => {
        writeCurrentPointer(managedRoot, { currentSlot: currentVer, minSecurityVersion: "99.99.99" });
      });
      await expect(daemonReplace({ id: machineId, baseDir, requestId: floorReq })).rejects.toThrow();
      const floorLog = fs.readFileSync(path.join(daemonDir, "update.log"), "utf8");
      expect(classifyManagedSlotExitOutput(floorLog)).toBe("downgrade_rejected");
    }, { setEnv: true });
  });

  it("enforces one shared helperTimeoutMs deadline across npm proxy detection, child spawns, and retry backoffs", async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const owner = writePid();
    const logPath = path.join(daemonDir, "update.log");

    // 1. Slow proxy detection consumes part of the shared budget; child times out at total helperTimeoutMs, not proxy+helperTimeoutMs.
    const slowStatuses: DaemonUpdateStatusEvent[] = [];
    const child1 = fakeChild(77_001);
    const spawn1 = vi.fn(() => child1);
    const detectSlow = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      return {};
    });
    const slowHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawn1),
      ...portableDarwin,
      npmLaunchEnv: { PATH: "/usr/bin" },
      detectSystemProxy: detectSlow,
      helperTimeoutMs: 1_000,
      helperKillGraceMs: 100,
      onStatus: (s) => slowStatuses.push(s),
    });
    slowHandle();
    await vi.advanceTimersByTimeAsync(400);
    expect(spawn1).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(599);
    expect(slowStatuses).toEqual([{ phase: "started", code: "helper_started" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(slowStatuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "helper_timeout" },
    ]);
    expect(killSpy).toHaveBeenCalledWith(-77_001, "SIGTERM");

    // 2. Hung proxy detection exceeding helperTimeoutMs aborts its signal, cleans intent, emits helper_timeout, and releases single-flight.
    const hungStatuses: DaemonUpdateStatusEvent[] = [];
    let detectorSignal: AbortSignal | undefined;
    const spawn2 = vi.fn(() => fakeChild(77_002));
    const detectHung = vi.fn((_platform: NodeJS.Platform, opts?: { signal?: AbortSignal }) => {
      detectorSignal = opts?.signal;
      return new Promise<Record<string, string>>(() => {});
    });
    const hungHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawn2),
      ...portableDarwin,
      npmLaunchEnv: { PATH: "/usr/bin" },
      detectSystemProxy: detectHung,
      helperTimeoutMs: 500,
      onStatus: (s) => hungStatuses.push(s),
    });
    hungHandle();
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(detectorSignal?.aborted).toBe(true);
    expect(spawn2).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);
    expect(hungStatuses).toEqual([{ phase: "failed", code: "helper_timeout" }]);
    expect(fs.readFileSync(logPath, "utf8")).toContain('"stage":"proxy_detect"');

    // 3. Retryable failure fails immediately when remaining budget <= retry delay, and bounds retried child to remaining budget.
    const retryStatuses: DaemonUpdateStatusEvent[] = [];
    const retryChild0 = fakeChild(77_003);
    const retryChild1 = fakeChild(77_004);
    const retryChildren = [retryChild0, retryChild1];
    const spawn3 = vi.fn(() => retryChildren.shift()!);
    const retryHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawn3),
      ...portableDarwin,
      helperTimeoutMs: 8_000,
      helperKillGraceMs: 100,
      onStatus: (s) => retryStatuses.push(s),
    });
    retryHandle();
    expect(spawn3).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    fs.appendFileSync(logPath, "npm error code ETIMEDOUT\n");
    retryChild0.emit("exit", 1, null);
    // Remaining budget = 6,000ms > 5,000ms retry delay -> schedules attempt 1.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawn3).toHaveBeenCalledTimes(2);
    // Remaining budget for attempt 1 is 1,000ms -> times out at total 8,000ms, NOT 15,000ms!
    await vi.advanceTimersByTimeAsync(999);
    expect(retryStatuses).toEqual([{ phase: "started", code: "helper_started" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(retryStatuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "helper_timeout" },
    ]);
    expect(killSpy).toHaveBeenCalledWith(-77_004, "SIGTERM");

    // Budget <= first retry delay (5,000ms) -> fails immediately with network_error without scheduling a retry.
    const tightStatuses: DaemonUpdateStatusEvent[] = [];
    const tightChild = fakeChild(77_005);
    const spawn4 = vi.fn(() => tightChild);
    const tightHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawn4),
      ...portableDarwin,
      helperTimeoutMs: 4_000,
      onStatus: (s) => tightStatuses.push(s),
    });
    tightHandle();
    fs.appendFileSync(logPath, "npm error code ECONNRESET\n");
    tightChild.emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(spawn4).toHaveBeenCalledTimes(1);
    expect(tightStatuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "network_error" },
    ]);
  });

  it("surfaces silent exit-0 without daemon shutdown after grace window while holding single-flight, and cancels cleanly on stopSignal abort", async () => {
    vi.useFakeTimers();
    const owner = writePid();
    const logPath = path.join(daemonDir, "update.log");

    // 1. Daemon stays alive after helper exits 0 -> holds single-flight during grace, then emits failed + releases guard.
    const statuses: DaemonUpdateStatusEvent[] = [];
    const child0 = fakeChild(88_001);
    const child1 = fakeChild(88_002);
    const children = [child0, child1];
    const spawnProcess = vi.fn(() => children.shift()!);
    const handle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawnProcess),
      ...portableDarwin,
      onStatus: (s) => statuses.push(s),
    });

    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    child0.emit("exit", 0, null);

    // During the grace window, no failure is emitted yet and duplicate handle() calls are suppressed.
    await vi.advanceTimersByTimeAsync(DEFAULT_SILENT_EXIT_GRACE_MS - 1);
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([{ phase: "started", code: "helper_started" }]);

    // Once grace elapses without stopSignal abort, emit failed and release single-flight.
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "update_failed" },
    ]);
    expect(fs.readFileSync(logPath, "utf8")).toContain('"event":"helper_exited_without_replacement"');

    // Subsequent update trigger now proceeds cleanly.
    handle();
    expect(spawnProcess).toHaveBeenCalledTimes(2);

    // 2. Normal replacement: stopSignal aborts during grace window -> cancels cleanly with ZERO failed status.
    const normalStatuses: DaemonUpdateStatusEvent[] = [];
    const normalStop = new AbortController();
    const normalChild = fakeChild(88_003);
    const normalSpawn = vi.fn(() => normalChild);
    const normalHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(normalSpawn),
      ...portableDarwin,
      stopSignal: normalStop.signal,
      onStatus: (s) => normalStatuses.push(s),
    });
    normalHandle();
    normalChild.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(200);
    normalStop.abort();
    await vi.advanceTimersByTimeAsync(DEFAULT_SILENT_EXIT_GRACE_MS * 2);
    expect(normalStatuses).toEqual([{ phase: "started", code: "helper_started" }]);
  });

  it("handles helper process error override and wall-clock deadline exhaustion across retry and proxy detection", async () => {
    vi.useFakeTimers();
    const owner = writePid();
    const logPath = path.join(daemonDir, "update.log");
    const intentFile = path.join(daemonDir, "update-intent.json");

    // 1. Child 'error' event surfaces failureOverride code and resets shared npm deadline for the next run.
    const errStatuses: DaemonUpdateStatusEvent[] = [];
    const errChild = fakeChild(88_101);
    const spawnErr = vi.fn(() => errChild);
    const errHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawnErr),
      ...portableDarwin,
      helperTimeoutMs: 5_000,
      onStatus: (s) => errStatuses.push(s),
    });
    errHandle();
    errChild.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
    expect(errStatuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "permission_denied" },
    ]);

    // 2. Wall clock jumping past deadline before retryTimer fires reports stage:"retry" without writing intent.
    const retryStatuses: DaemonUpdateStatusEvent[] = [];
    const retryChild0 = fakeChild(88_102);
    const spawnRetry = vi.fn(() => retryChild0);
    const retryHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawnRetry),
      ...portableDarwin,
      helperTimeoutMs: 8_000,
      onStatus: (s) => retryStatuses.push(s),
    });
    retryHandle();
    expect(spawnRetry).toHaveBeenCalledTimes(1);
    fs.appendFileSync(logPath, "npm error code ETIMEDOUT\n");
    retryChild0.emit("exit", 1, null);
    expect(fs.existsSync(intentFile)).toBe(false);
    vi.setSystemTime(Date.now() + 20_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawnRetry).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(intentFile)).toBe(false);
    expect(retryStatuses).toEqual([
      { phase: "started", code: "helper_started" },
      { phase: "failed", code: "helper_timeout" },
    ]);
    expect(fs.readFileSync(logPath, "utf8")).toContain('"stage":"retry"');

    // 3. Wall clock jumping past deadline while detectSystemProxy resolves reports stage:"proxy_detect" without spawn.
    const proxyStatuses: DaemonUpdateStatusEvent[] = [];
    const spawnProxy = vi.fn(() => fakeChild(88_103));
    const detectJump = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 10_000);
      return {};
    });
    const proxyHandle = createSelfUpdateHandler(owner, {
      spawnProcess: asSpawn(spawnProxy),
      ...portableDarwin,
      npmLaunchEnv: { PATH: "/usr/bin" },
      detectSystemProxy: detectJump,
      helperTimeoutMs: 2_000,
      onStatus: (s) => proxyStatuses.push(s),
    });
    proxyHandle();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnProxy).not.toHaveBeenCalled();
    expect(fs.existsSync(intentFile)).toBe(false);
    expect(proxyStatuses).toEqual([{ phase: "failed", code: "helper_timeout" }]);
    expect(fs.readFileSync(logPath, "utf8")).toContain('"stage":"proxy_detect"');
  });

  it("applyPreparedManagedSlot spawns silent helper, tracks isInFlight, and reports failure via callback", async () => {
    vi.useFakeTimers();
    const owner = writePid();
    await withManagedRoot("auto-apply-ctrl-", async (managedRoot) => {
      const nextEntryPath = writePriorSlotEntry(managedRoot, "1.2.0");
      const prepared = {
        status: "ready" as const,
        nextVersion: "1.2.0",
        nextEntryPath,
        minSecurityVersion: "0.0.1",
        manifestTimestamp: 1766000200,
        publishedAt: "2027-01-01T00:00:00Z",
        managedRoot,
      };
      const statuses: DaemonUpdateStatusEvent[] = [];
      const children: Array<ReturnType<typeof fakeChild>> = [];
      const spawnProcess = vi.fn(() => {
        const c = fakeChild(90_000 + children.length);
        children.push(c);
        return c;
      });
      const ctrl = new AbortController();
      testStopControllers.push(ctrl);
      const controller = createDaemonSelfUpdateController({
        machineId,
        baseDir,
        pid: owner.pid,
        startedAt: owner.startedAt,
        ownerToken: owner.ownerToken,
        installSource: "managed-slot",
        daemonVersion: "1.1.0",
      }, {
        spawnProcess: asSpawn(spawnProcess),
        npmLaunchNodePath: "/usr/bin/node",
        npmLaunchEnv: { PATH: "/usr/bin", ALOOK_MANAGED_ROOT: managedRoot },
        npmLaunchPlatform: "linux",
        helperTimeoutMs: 2_000,
        stopSignal: ctrl.signal,
        onStatus: (s) => statuses.push(s),
      });

      expect(controller.isInFlight()).toBe(false);
      const results: Array<{ ok: boolean; code?: string }> = [];
      expect(controller.applyPreparedManagedSlot(prepared, (r) => results.push(r))).toBe(true);
      expect(controller.isInFlight()).toBe(true);
      // Concurrent apply while in-flight returns false cleanly.
      expect(controller.applyPreparedManagedSlot(prepared)).toBe(false);
      expect(statuses).toEqual([]);

      // Non-zero exit invokes onFinished callback without emitting WS machine_update_status.
      children[0]!.emit("exit", 1, null);
      expect(controller.isInFlight()).toBe(false);
      expect(statuses).toEqual([]);
      expect(results).toEqual([{ ok: false, code: "update_failed" }]);

      // Timeout invokes onFinished with helper_timeout and removes intent.
      expect(controller.applyPreparedManagedSlot(prepared, (r) => results.push(r))).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(results.at(-1)).toEqual({ ok: false, code: "helper_timeout" });
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

      // Synchronous spawn throw cleans up intent and rethrows.
      spawnProcess.mockImplementationOnce(() => {
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      });
      expect(() => controller.applyPreparedManagedSlot(prepared)).toThrow(/ENOENT/);
      expect(fs.existsSync(path.join(daemonDir, "update-intent.json"))).toBe(false);

      // Guardrails: missing entrypoint, ownership mismatch, and non-managed-slot throw cleanly.
      expect(() => controller.applyPreparedManagedSlot({
        ...prepared,
        nextEntryPath: path.join(managedRoot, "slots", "9.9.9", "dist", "cli", "index.js"),
      })).toThrow(/entrypoint missing/);
      writePid("different-owner-token");
      expect(() => controller.applyPreparedManagedSlot(prepared)).toThrow(/ownership changed/);
      writePid(owner.ownerToken);
      const npmCtrl = createDaemonSelfUpdateController({
        machineId,
        baseDir,
        pid: owner.pid,
        startedAt: owner.startedAt,
        ownerToken: owner.ownerToken,
        installSource: "npm",
      }, { stopSignal: ctrl.signal });
      expect(() => npmCtrl.applyPreparedManagedSlot(prepared)).toThrow(/managed-slot install source required/);
    });
  });
});

import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import {
  HostRuntimeUpdateStatusFrameSchema,
  RUNTIME_UPDATE_CAPABILITY,
  type HostControlChannel,
  type HostReadyRuntime,
  type HostRuntimeUpdateStatusFrame,
} from "@alook/shared/community-cli-contract";
import { describe, expect, it, vi } from "vitest";
import { AgentRouter } from "../manager/agent-router.js";
import type { AgentProcessManager } from "../manager/index.js";
import { LocalMachineService } from "./local-machine-service.js";
import {
  resolvePnpmLaunchCommand,
  RuntimeUpdater,
  sanitizeNpmResolverEnv,
  sanitizeRuntimeUpdateError,
} from "./runtime-updater.js";

const STUB_CAPS: BackendCapabilities = {
  modelSelection: "launchable",
  providerConfiguration: false,
  reasoningEffort: true,
  fastMode: false,
  disallowedTools: false,
  commandOverride: true,
  resume: "by_id",
  sessionLifetime: "persistent",
  midTurnDelivery: "steer",
  interrupt: true,
};

interface FakeChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  killCalls: Array<string | number | undefined>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (error: Error) => void;
}

function createFakeChild(): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killCalls: Array<string | number | undefined> = [];
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin: null,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill(signal?: NodeJS.Signals | number) {
      killCalls.push(signal);
      return true;
    },
  }) as unknown as ChildProcess;

  return {
    child,
    stdout,
    stderr,
    killCalls,
    emitClose(code, signal = null) {
      exitCode = code;
      signalCode = signal;
      emitter.emit("close", code, signal);
    },
    emitError(error) {
      emitter.emit("error", error);
    },
  };
}

function healthyProbe(version: string, installMethod: "npm" | "pnpm" | "native" | "brew" | "app_managed" | "unknown", updateCapability: "supported" | "manual" | "app_managed"): BackendProbe<BackendCapabilities> {
  return {
    status: "healthy",
    version,
    capabilities: STUB_CAPS,
    installMethod,
    updateCapability,
  };
}

describe("RuntimeUpdater", () => {
  it("runs allowlisted npm global update with shell: false, re-probes, and emits queued -> updating -> succeeded", async () => {
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const updatedRuntimes: HostReadyRuntime[] = [];
    const spawnCalls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    let probeCount = 0;

    const fake = createFakeChild();
    const spawnProcess = vi.fn(((file: string, args: readonly string[], options: Record<string, unknown>) => {
      spawnCalls.push({ file, args, options });
      queueMicrotask(() => fake.emitClose(0));
      return fake.child;
    }) as unknown as typeof spawn);

    const updater = new RuntimeUpdater({
      reportStatus: (frame) => frames.push(frame),
      onRuntimeUpdated: (rt) => updatedRuntimes.push(rt),
      getKnownRuntime: () => ({ id: "codex-cli", version: "0.10.0", status: "healthy" }),
      probeRuntime: async () => {
        probeCount += 1;
        return probeCount === 1
          ? healthyProbe("0.10.0", "npm", "supported")
          : healthyProbe("0.11.0", "npm", "supported");
      },
      inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
      resolveNpmCommand: () => ({ file: "/usr/local/bin/node", prefixArgs: ["/usr/local/lib/node_modules/npm/bin/npm-cli.js"] }),
      spawnProcess,
      platform: "darwin",
      env: {},
    });

    await updater.handleCommand({
      type: "machine:update_runtime",
      requestId: "req_1",
      runtimeId: "codex-cli",
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.file).toBe("/usr/local/bin/node");
    expect(spawnCalls[0]!.args).toEqual([
      "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
      "install",
      "-g",
      "--no-audit",
      "--no-fund",
      "@openai/codex@latest",
    ]);
    expect(spawnCalls[0]!.options.shell).toBe(false);
    expect(spawnCalls[0]!.options.windowsHide).toBe(true);
    expect(spawnCalls[0]!.options.cwd).toBe(homedir());

    expect(frames).toEqual([
      { type: "runtime_update_status", requestId: "req_1", runtimeId: "codex-cli", status: "queued", previousVersion: "0.10.0" },
      { type: "runtime_update_status", requestId: "req_1", runtimeId: "codex-cli", status: "updating", previousVersion: "0.10.0" },
      { type: "runtime_update_status", requestId: "req_1", runtimeId: "codex-cli", status: "succeeded", previousVersion: "0.10.0", newVersion: "0.11.0" },
    ]);
    expect(updatedRuntimes).toEqual([
      {
        id: "codex-cli",
        status: "healthy",
        version: "0.11.0",
        installMethod: "npm",
        updateCapability: "supported",
      },
    ]);
  });

  it("runs verified native claude update and opencode upgrade strictly with shell: false", async () => {
    const spawnCalls: Array<{ file: string; args: readonly string[]; shell: unknown }> = [];
    const spawnProcess = vi.fn(((file: string, args: readonly string[], options: Record<string, unknown>) => {
      spawnCalls.push({ file, args, shell: options.shell });
      const fake = createFakeChild();
      queueMicrotask(() => fake.emitClose(0));
      return fake.child;
    }) as unknown as typeof spawn);

    const updater = new RuntimeUpdater({
      reportStatus: () => {},
      onRuntimeUpdated: () => {},
      probeRuntime: async () => healthyProbe("2.1.1", "native", "supported"),
      inspectProvenance: (id) => ({
        installMethod: "native",
        updateCapability: "supported",
        verifiedNativeExecutablePath: id === "claude" ? "/home/u/.local/bin/claude" : "/home/u/.opencode/bin/opencode",
      }),
      spawnProcess,
      platform: "linux",
      env: {},
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "r1", runtimeId: "claude" });
    await updater.handleCommand({ type: "machine:update_runtime", requestId: "r2", runtimeId: "opencode" });

    expect(spawnCalls).toEqual([
      { file: "/home/u/.local/bin/claude", args: ["update"], shell: false },
      { file: "/home/u/.opencode/bin/opencode", args: ["upgrade"], shell: false },
    ]);
  });

  it("rejects brew, app_managed, unknown, and IDE-managed runtimes without spawning", async () => {
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const spawnProcess = vi.fn() as unknown as typeof spawn;

    const updater = new RuntimeUpdater({
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: () => {},
      probeRuntime: async () => healthyProbe("1.0.0", "brew", "manual"),
      inspectProvenance: (id) => (
        id === "agy"
          ? { installMethod: "app_managed", updateCapability: "app_managed" }
          : { installMethod: "brew", updateCapability: "manual" }
      ),
      spawnProcess,
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "r_brew", runtimeId: "codex-cli" });
    await updater.handleCommand({ type: "machine:update_runtime", requestId: "r_agy", runtimeId: "agy" });

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(frames.filter((f) => f.status === "failed").map((f) => [f.requestId, f.errorCode])).toEqual([
      ["r_brew", "update_not_supported"],
      ["r_agy", "update_not_supported"],
    ]);
  });

  it("enforces per-runtime mutex lock without blocking other runtimes", async () => {
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const firstChild = createFakeChild();
    const secondChild = createFakeChild();
    let spawns = 0;

    const spawnProcess = vi.fn((() => {
      spawns += 1;
      return spawns === 1 ? firstChild.child : secondChild.child;
    }) as unknown as typeof spawn);

    const updater = new RuntimeUpdater({
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: () => {},
      probeRuntime: async () => healthyProbe("1.0.0", "npm", "supported"),
      inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
      resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
      spawnProcess,
    });

    const first = updater.handleCommand({ type: "machine:update_runtime", requestId: "req_a", runtimeId: "claude" });
    await vi.waitFor(() => expect(updater.isUpdating("claude")).toBe(true));

    // Concurrent update for the SAME runtime is rejected immediately.
    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req_b", runtimeId: "claude" });
    expect(frames.find((f) => f.requestId === "req_b")).toMatchObject({
      status: "failed",
      errorCode: "update_already_in_progress",
    });

    // Update for a DIFFERENT runtime runs concurrently without waiting.
    const other = updater.handleCommand({ type: "machine:update_runtime", requestId: "req_c", runtimeId: "codex-cli" });
    await vi.waitFor(() => expect(spawns).toBe(2));

    firstChild.emitClose(0);
    secondChild.emitClose(0);
    await Promise.all([first, other]);

    expect(updater.isUpdating("claude")).toBe(false);
    expect(updater.isUpdating("codex-cli")).toBe(false);
    expect(frames.find((f) => f.requestId === "req_a" && f.status === "succeeded")).toBeTruthy();
    expect(frames.find((f) => f.requestId === "req_c" && f.status === "succeeded")).toBeTruthy();
  });

  it("enforces strict timeout cap with SIGTERM -> SIGKILL teardown", async () => {
    vi.useFakeTimers();
    try {
      const frames: HostRuntimeUpdateStatusFrame[] = [];
      const stuck = createFakeChild();
      const updater = new RuntimeUpdater({
        reportStatus: (f) => frames.push(f),
        onRuntimeUpdated: () => {},
        probeRuntime: async () => healthyProbe("1.0.0", "npm", "supported"),
        inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
        resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
        spawnProcess: vi.fn((() => stuck.child) as unknown as typeof spawn),
        timeoutMs: 1_000,
        killGraceMs: 250,
      });

      const pending = updater.handleCommand({ type: "machine:update_runtime", requestId: "req_to", runtimeId: "claude" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stuck.killCalls).toEqual(["SIGTERM"]);

      await vi.advanceTimersByTimeAsync(250);
      expect(stuck.killCalls).toEqual(["SIGTERM", "SIGKILL"]);

      stuck.emitClose(null, "SIGKILL");
      await pending;

      expect(frames.at(-1)).toMatchObject({
        requestId: "req_to",
        status: "failed",
        errorCode: "update_timeout",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts tokens, env vars, and home paths and truncates errorMessage to <= 300 chars", async () => {
    const dirty = [
      "npm ERR! Failed at /Users/gustavoye/.npm/_logs/err.log",
      "and C:\\Users\\alice\\AppData\\npm\\log.txt",
      "with Authorization: Bearer secret_bearer_token_12345",
      "NPM_TOKEN=npm_supersecret1234567890",
      "cmk_machineSecretKey12345",
      "sk-ant-secret1234567890",
      "detail ".repeat(80),
    ].join("\n");

    const sanitized = sanitizeRuntimeUpdateError(dirty, "/Users/gustavoye");
    expect(sanitized.length).toBeLessThanOrEqual(300);
    expect(sanitized).not.toContain("/Users/gustavoye");
    expect(sanitized).not.toContain("C:\\Users\\alice");
    expect(sanitized).not.toContain("secret_bearer_token_12345");
    expect(sanitized).not.toContain("npm_supersecret1234567890");
    expect(sanitized).not.toContain("cmk_machineSecretKey12345");
    expect(sanitized).not.toContain("sk-ant-secret1234567890");
    expect(sanitized).not.toMatch(/[\r\n]/);

    // Also verify end-to-end stderr sanitization on updater failure.
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const failing = createFakeChild();
    const updater = new RuntimeUpdater({
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: () => {},
      probeRuntime: async () => healthyProbe("1.0.0", "npm", "supported"),
      inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
      resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
      spawnProcess: vi.fn((() => {
        queueMicrotask(() => {
          failing.stderr.write("Error with NPM_TOKEN=npm_abc123456789 at /Users/alice/secret\n");
          failing.emitClose(1);
        });
        return failing.child;
      }) as unknown as typeof spawn),
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req_err", runtimeId: "claude" });
    const failed = frames.at(-1);
    expect(failed?.status).toBe("failed");
    expect(failed?.errorMessage).toBeDefined();
    expect(failed?.errorMessage).not.toContain("npm_abc123456789");
    expect(failed?.errorMessage).not.toContain("/Users/alice");
    expect(failed!.errorMessage!.length).toBeLessThanOrEqual(300);
  });

  it("resolves Windows pnpm .cmd safely to node + pnpm.cjs (never shell: true) and fails closed otherwise", () => {
    const pnpmHome = "C:\\Users\\alice\\AppData\\Local\\pnpm";
    const cmdPath = `${pnpmHome}\\pnpm.cmd`;
    const cjsPath = `${pnpmHome}\\dist\\pnpm.cjs`;
    expect(
      resolvePnpmLaunchCommand({
        platform: "win32",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        env: { PNPM_HOME: pnpmHome },
        probe: {
          isFile: (p) => p === cmdPath || p === cjsPath,
          isExecutable: () => true,
        },
      }),
    ).toEqual({
      file: "C:\\Program Files\\nodejs\\node.exe",
      prefixArgs: [cjsPath],
    });

    expect(() =>
      resolvePnpmLaunchCommand({
        platform: "win32",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        env: { PNPM_HOME: pnpmHome },
        probe: {
          isFile: (p) => p === cmdPath,
          isExecutable: () => true,
        },
      }),
    ).toThrow(/No safe pnpm executable/);
  });

  it("updates LocalMachineService and resends ready without killing active Bot sessions", async () => {
    const manager = {
      stop: vi.fn(),
      unregister: vi.fn(),
      reset: vi.fn(),
      stopAll: vi.fn(),
      register: vi.fn(),
      deliver: vi.fn(),
      snapshot: vi.fn(() => ({
        agents: {
          bot_active: { sessionId: "sess_live", runtime: "claude", status: "running" },
        },
      })),
    } as unknown as AgentProcessManager;

    const sendReady = vi.fn();
    const statusFrames: HostRuntimeUpdateStatusFrame[] = [];
    const channel: HostControlChannel = {
      sendReady,
      reportRuntimeUpdateStatus: (frame) => statusFrames.push(frame),
      onCommand: () => () => {},
      sendAck: () => {},
      reportSession: () => {},
      reportActivity: () => {},
      reportDiagnostics: () => {},
      reportToolApproval: () => {},
    } as unknown as HostControlChannel;

    const initialRuntimes: HostReadyRuntime[] = [
      {
        id: "claude",
        status: "healthy",
        version: "2.1.0",
        installMethod: "npm",
        updateCapability: "supported",
      },
    ];
    const machineService = new LocalMachineService({
      runtimeReport: initialRuntimes,
    });
    const router = new AgentRouter({
      manager,
      channel,
      machineService,
      runtimeReport: initialRuntimes,
    });
    expect(router.buildReady().capabilities).toContain(RUNTIME_UPDATE_CAPABILITY);

    let probes = 0;
    const updater = new RuntimeUpdater({
      reportStatus: (frame) => channel.reportRuntimeUpdateStatus?.(frame),
      onRuntimeUpdated: (updatedRuntime) => {
        router.applyRuntimeProbe(updatedRuntime);
      },
      probeRuntime: async () => {
        probes += 1;
        return probes === 1
          ? healthyProbe("2.1.0", "npm", "supported")
          : healthyProbe("2.1.5", "npm", "supported");
      },
      inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
      resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
      spawnProcess: vi.fn((() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn),
    });

    await updater.handleCommand({
      type: "machine:update_runtime",
      requestId: "req_live_session",
      runtimeId: "claude",
    });
    await Promise.resolve();

    expect(statusFrames.map((f) => f.status)).toEqual(["queued", "updating", "succeeded"]);
    expect(statusFrames[2]).toMatchObject({ previousVersion: "2.1.0", newVersion: "2.1.5" });
    expect(sendReady).toHaveBeenCalledTimes(1);
    expect(router.buildReady().runtimeReport).toContainEqual(
      expect.objectContaining({
        id: "claude",
        version: "2.1.5",
        installMethod: "npm",
        updateCapability: "supported",
      }),
    );
    expect(manager.stop).not.toHaveBeenCalled();
    expect(manager.unregister).not.toHaveBeenCalled();
    expect(manager.reset).not.toHaveBeenCalled();
    expect(manager.stopAll).not.toHaveBeenCalled();
  });

  it("escalates SIGTERM to SIGKILL on daemon stopSignal abort instead of cancelling the kill timer", async () => {
    vi.useFakeTimers();
    try {
      const stopController = new AbortController();
      const stuck = createFakeChild();
      const frames: HostRuntimeUpdateStatusFrame[] = [];
      const updater = new RuntimeUpdater({
        reportStatus: (f) => frames.push(f),
        onRuntimeUpdated: () => {},
        probeRuntime: async () => healthyProbe("1.0.0", "npm", "supported"),
        inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
        resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
        spawnProcess: vi.fn((() => stuck.child) as unknown as typeof spawn),
        stopSignal: stopController.signal,
        killGraceMs: 250,
      });

      const pending = updater.handleCommand({ type: "machine:update_runtime", requestId: "req_abort", runtimeId: "claude" });
      await vi.advanceTimersByTimeAsync(10);
      stopController.abort();
      await pending;

      expect(stuck.killCalls).toEqual(["SIGTERM"]);
      expect(frames.at(-1)).toMatchObject({ status: "failed", errorCode: "update_cancelled" });

      // Child ignored SIGTERM; SIGKILL timer MUST still fire after killGraceMs.
      await vi.advanceTimersByTimeAsync(250);
      expect(stuck.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles and releases per-runtime lock even when a grandchild keeps stdio open after timeout SIGKILL", async () => {
    vi.useFakeTimers();
    try {
      const stuck = createFakeChild();
      const frames: HostRuntimeUpdateStatusFrame[] = [];
      const updater = new RuntimeUpdater({
        reportStatus: (f) => frames.push(f),
        onRuntimeUpdated: () => {},
        probeRuntime: async () => healthyProbe("1.0.0", "npm", "supported"),
        inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
        resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
        spawnProcess: vi.fn((() => stuck.child) as unknown as typeof spawn),
        timeoutMs: 1_000,
        killGraceMs: 250,
      });

      const pending = updater.handleCommand({ type: "machine:update_runtime", requestId: "req_hang", runtimeId: "claude" });
      // Never emit "close" to simulate a grandchild holding stdout/stderr open.
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;

      expect(stuck.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
      expect(updater.isUpdating("claude")).toBe(false);
      expect(frames.at(-1)).toMatchObject({ status: "failed", errorCode: "update_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sanitizes proxy credentials, .npmrc _authToken, quoted env values, trailing npm errors, pnpm npm_execpath, and >64-char versions", async () => {
    const noisy = [
      "npm warn deprecated foo@1.0.0\n".repeat(45),
      "npm error request to http://alice:SuperSecret123@127.0.0.1:8080 failed",
      "https://user:p!ssword@registry.npmjs.org/pkg",
      "//registry.internal.corp/:_authToken=eyJhbGciOiSuperSecret",
      'API_KEY="my secret token"',
      "npm error E404 Not Found - @openai/codex",
    ].join("\n");

    const sanitized = sanitizeRuntimeUpdateError(noisy, "/Users/alice");
    expect(sanitized).not.toContain("SuperSecret123");
    expect(sanitized).not.toContain("p!ssword");
    expect(sanitized).not.toContain("eyJhbGciOiSuperSecret");
    expect(sanitized).not.toContain("my secret token");
    expect(sanitized).toContain("E404 Not Found");
    expect(sanitized.length).toBeLessThanOrEqual(300);

    // P1-5: strip pnpm/yarn npm_execpath, keep real npm-cli.js.
    expect(
      sanitizeNpmResolverEnv({ npm_execpath: "/opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs", PATH: "/usr/bin" }).npm_execpath,
    ).toBeUndefined();
    expect(
      sanitizeNpmResolverEnv({ npm_execpath: "/usr/local/lib/node_modules/yarn/bin/yarn.js" }).npm_execpath,
    ).toBeUndefined();
    expect(
      sanitizeNpmResolverEnv({ npm_execpath: "/usr/local/lib/node_modules/npm/bin/npm-cli.js" }).npm_execpath,
    ).toBe("/usr/local/lib/node_modules/npm/bin/npm-cli.js");

    // P2-3: >64-char version strings are clamped so HostRuntimeUpdateStatusFrameSchema always accepts them.
    const verboseVersion = `claude-code-very-verbose-build-string-${"x".repeat(80)}`;
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const updater = new RuntimeUpdater({
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: () => {},
      probeRuntime: async () => healthyProbe(verboseVersion, "npm", "supported"),
      inspectProvenance: () => ({ installMethod: "npm", updateCapability: "supported" }),
      resolveNpmCommand: () => ({ file: "/usr/local/bin/npm", prefixArgs: [] }),
      spawnProcess: vi.fn((() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn),
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req_ver", runtimeId: "claude" });
    expect(frames.length).toBe(3);
    for (const frame of frames) {
      expect(HostRuntimeUpdateStatusFrameSchema.safeParse(frame).success).toBe(true);
    }
  });
});

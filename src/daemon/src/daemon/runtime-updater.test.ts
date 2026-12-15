import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import type { ChildProcess, spawn } from "node:child_process";
import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import {
  RUNTIME_UPDATE_CAPABILITY,
  type HostControlChannel,
  type HostReadyRuntime,
} from "@alook/shared/community-cli-contract";
import { describe, expect, it, vi } from "vitest";
import { AgentRouter } from "../manager/agent-router.js";
import type { AgentProcessManager } from "../manager/index.js";
import { LocalMachineService } from "./local-machine-service.js";
import { resolveAllowlistedUpdateSpawnSpec, RuntimeUpdater } from "./runtime-updater.js";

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

function createFakeChild() {
  const emitter = new EventEmitter();
  const killCalls: Array<string | number | undefined> = [];
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;

  const child = Object.assign(emitter, {
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
    kill(signal?: NodeJS.Signals | number) {
      killCalls.push(signal);
      return true;
    },
  }) as unknown as ChildProcess;

  return {
    child,
    killCalls,
    emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      signalCode = signal;
      emitter.emit("close", code, signal);
    },
  };
}

function healthyProbe(
  version: string,
  installMethod: "npm" | "brew" | "native" | "app_managed" | "unknown",
  updateCapability: "supported" | "manual" | "app_managed",
): BackendProbe<BackendCapabilities> {
  return { status: "healthy", version, capabilities: STUB_CAPS, installMethod, updateCapability };
}

describe("RuntimeUpdater", () => {
  it("runs CLI self-update with shell: false, stdio: ignore, windowsHide: true, cwd: homedir(), and re-probes", async () => {
    const updatedRuntimes: HostReadyRuntime[] = [];
    const spawnCalls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const detectVersions: Array<string | undefined> = [];
    const probes = [healthyProbe("0.126.0", "npm", "supported"), healthyProbe("0.127.0", "npm", "supported")];

    const updater = new RuntimeUpdater({
      platform: "darwin",
      onRuntimeUpdated: (runtime) => updatedRuntimes.push(runtime),
      probeRuntime: async () => probes.shift()!,
      detectInstall: (_id, version) => {
        detectVersions.push(version);
        return { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/codex" };
      },
      spawnProcess: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
        spawnCalls.push({ file, args, options });
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" });

    expect(detectVersions).toEqual(["0.126.0"]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.file).toBe("/usr/local/bin/codex");
    expect(spawnCalls[0]!.args).toEqual(["update"]);
    expect(spawnCalls[0]!.options.shell).toBe(false);
    expect(spawnCalls[0]!.options.stdio).toBe("ignore");
    expect(spawnCalls[0]!.options.windowsHide).toBe(true);
    expect(spawnCalls[0]!.options.cwd).toBe(homedir());
    expect(updatedRuntimes).toEqual([
      { id: "codex-cli", status: "healthy", version: "0.127.0", installMethod: "npm", updateCapability: "supported" },
    ]);
  });

  it("strips AGY_CLI_DISABLE_AUTO_UPDATE from childEnv when running agy update", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "1", agy_cli_disable_auto_update: "true" },
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.5.31", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/agy" }),
      spawnProcess: ((_file: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
        capturedEnv = options.env;
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "agy" });
    expect(capturedEnv).toBeDefined();
    expect(Object.keys(capturedEnv!).some((k) => /^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(k))).toBe(false);
  });

  it("allows only CLI self-update subcommands and rejects manual, non-allowlisted, relative, and Windows shim paths", () => {
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "claude",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" },
        { platform: "darwin" },
      ),
    ).toEqual({ file: "/Users/dev/.local/bin/claude", args: ["update"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "codex-cli",
        { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/codex" },
        { platform: "linux" },
      ),
    ).toEqual({ file: "/usr/local/bin/codex", args: ["update"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "opencode",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.opencode/bin/opencode" },
        { platform: "darwin" },
      ),
    ).toEqual({ file: "/Users/dev/.opencode/bin/opencode", args: ["upgrade"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "claude",
        { installMethod: "native", updateCapability: "supported", executablePath: "C:\\Users\\dev\\.local\\bin\\claude.exe" },
        { platform: "win32" },
      ),
    ).toEqual({ file: "C:\\Users\\dev\\.local\\bin\\claude.exe", args: ["update"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "agy",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/agy" },
        { platform: "darwin" },
      ),
    ).toEqual({ file: "/Users/dev/.local/bin/agy", args: ["update"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "grok",
        { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/grok" },
        { platform: "linux" },
      ),
    ).toEqual({ file: "/usr/local/bin/grok", args: ["update"] });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "cursor",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/cursor-agent" },
        { platform: "darwin" },
      ),
    ).toEqual({ file: "/Users/dev/.local/bin/cursor-agent", args: ["update"] });

    expect(resolveAllowlistedUpdateSpawnSpec("codex-app", { installMethod: "app_managed", updateCapability: "app_managed" }, { platform: "darwin" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("agy", { installMethod: "app_managed", updateCapability: "app_managed" }, { platform: "darwin" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("pi", { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/pi" }, { platform: "darwin" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "brew", updateCapability: "manual", executablePath: "/opt/homebrew/bin/claude" }, { platform: "darwin" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported", executablePath: "relative/claude" }, { platform: "darwin" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported", executablePath: "C:\\Users\\dev\\.local\\bin\\claude.cmd" }, { platform: "win32" })).toBeNull();
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported" }, { platform: "darwin" })).toBeNull();
  });

  it("enforces per-runtime single-flight lock while allowing other runtimes in parallel", async () => {
    const updated: string[] = [];
    let releaseFirst!: () => void;
    const firstChild = createFakeChild();
    let spawnCount = 0;

    const updater = new RuntimeUpdater({
      platform: "darwin",
      onRuntimeUpdated: (r) => updated.push(r.id),
      probeRuntime: async () => healthyProbe("2.0.0", "native", "supported"),
      detectInstall: (id) => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: id === "claude" ? "/Users/dev/.local/bin/claude" : "/Users/dev/.opencode/bin/opencode",
      }),
      spawnProcess: (() => {
        spawnCount += 1;
        if (spawnCount === 1) {
          releaseFirst = () => firstChild.emitClose(0);
          return firstChild.child;
        }
        const other = createFakeChild();
        queueMicrotask(() => other.emitClose(0));
        return other.child;
      }) as unknown as typeof spawn,
    });

    const first = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(spawnCount).toBe(1));

    // Duplicate claude request while in-flight is dropped cleanly without spawning.
    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(spawnCount).toBe(1);

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "opencode" });
    expect(updated).toEqual(["opencode"]);

    releaseFirst();
    await first;
    expect(updated).toEqual(["opencode", "claude"]);
  });

  it("clamps long versions, logs non-zero exit without updating, and reports post-update unhealthy probes", async () => {
    const updated: HostReadyRuntime[] = [];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const probes: BackendProbe<BackendCapabilities>[] = [
      healthyProbe("1.0.0", "native", "supported"),
      healthyProbe(`1.2.0-${"b".repeat(80)}`, "native", "supported"),
      healthyProbe("1.0.0", "native", "supported"),
      { status: "unhealthy", error: { category: "runtime_unavailable", code: "probe_failed", message: "bad", retryable: true }, capabilities: STUB_CAPS },
    ];
    const updater = new RuntimeUpdater({
      platform: "darwin",
      logger,
      onRuntimeUpdated: (r) => updated.push(r),
      probeRuntime: async () => probes.shift()!,
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(updated[0]?.version?.length).toBe(64);

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(updated[1]).toMatchObject({ id: "claude", status: "unhealthy", lastError: "probe_failed" });

    const failUpdater = new RuntimeUpdater({
      platform: "darwin",
      logger,
      onRuntimeUpdated: (r) => updated.push(r),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(1));
        return fake.child;
      }) as unknown as typeof spawn,
    });
    await failUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(updated).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledWith("runtime update failed", { runtimeId: "claude", code: 1, signal: null });
  });

  it("escalates SIGTERM to SIGKILL on both stopSignal abort and hung timeout", async () => {
    const abortController = new AbortController();
    const abortFake = createFakeChild();
    const abortUpdater = new RuntimeUpdater({
      platform: "darwin",
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => abortFake.child) as unknown as typeof spawn,
      stopSignal: abortController.signal,
      killGraceMs: 25,
    });

    const running = abortUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(abortFake.killCalls).toEqual([]));
    abortController.abort();
    await running;
    expect(abortFake.killCalls).toEqual(["SIGTERM"]);
    await vi.waitFor(() => expect(abortFake.killCalls).toEqual(["SIGTERM", "SIGKILL"]));

    const timeoutFake = createFakeChild();
    const timeoutUpdater = new RuntimeUpdater({
      platform: "darwin",
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => timeoutFake.child) as unknown as typeof spawn,
      timeoutMs: 20,
      killGraceMs: 20,
    });

    await timeoutUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(timeoutFake.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("advertises runtime-update-v1 capability and resends ready frame on applyRuntimeProbe", async () => {
    const reportReady = vi.fn().mockResolvedValue(undefined);
    const sendReady = vi.fn();
    const channel: HostControlChannel = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onCommand: () => () => {},
      onOpen: () => () => {},
      reportReady,
      sendReady,
      reportSession: vi.fn(),
      reportSessionError: vi.fn(),
      reportAgentActivity: vi.fn(),
    };
    const machine = new LocalMachineService({
      runtimeReport: [{ id: "claude", status: "healthy", version: "1.0.0", installMethod: "native", updateCapability: "supported" }],
    });
    const router = new AgentRouter({
      channel,
      manager: { snapshot: () => ({ agents: {} }), onEvent: () => () => {}, stopAll: vi.fn() } as unknown as AgentProcessManager,
      machine,
      runtimeReport: machine.listRuntimes(),
      hostname: "dev-mac",
    });

    await router.start();
    expect(reportReady).toHaveBeenCalledTimes(1);
    expect(reportReady.mock.calls[0]![0].capabilities).toContain(RUNTIME_UPDATE_CAPABILITY);

    router.applyRuntimeProbe({ id: "claude", status: "healthy", version: "1.2.0", installMethod: "native", updateCapability: "supported" }, { forceResend: true });
    await vi.waitFor(() => expect(sendReady).toHaveBeenCalledTimes(1));
    expect(sendReady.mock.calls[0]![0].runtimeReport[0].version).toBe("1.2.0");
  });
});

import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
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

const NO_PROXY_DETECT = async () => ({});

function createFakeChild(options: { withPipes?: boolean; pid?: number } = {}) {
  const emitter = new EventEmitter();
  const stdout = options.withPipes ? new PassThrough() : null;
  const stderr = options.withPipes ? new PassThrough() : null;
  const killCalls: Array<string | number | undefined> = [];
  const unref = vi.fn();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;

  const child = Object.assign(emitter, {
    pid: options.pid,
    stdout,
    stderr,
    unref,
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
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
    unref,
    emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
      stdout?.end();
      stderr?.end();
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
  it("runs CLI self-update with shell: false, piped stdout/stderr, windowsHide: true, cwd: homedir(), and re-probes", async () => {
    const updatedRuntimes: HostReadyRuntime[] = [];
    const spawnCalls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const detectVersions: Array<string | undefined> = [];
    const probes = [healthyProbe("0.126.0", "npm", "supported"), healthyProbe("0.127.0", "npm", "supported")];

    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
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
    expect(spawnCalls[0]!.options.detached).toBe(true);
    expect(spawnCalls[0]!.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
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
      detectSystemProxy: NO_PROXY_DETECT,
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

  it("serializes updates across distinct runtimes in FIFO order and dedupes duplicates while running or queued", async () => {
    const events: string[] = [];
    const updated: string[] = [];
    const activeChildren = new Map<string, ReturnType<typeof createFakeChild>>();

    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
      onRuntimeUpdated: (r) => {
        updated.push(r.id);
        events.push(`updated:${r.id}`);
      },
      probeRuntime: async () => healthyProbe("2.0.0", "native", "supported"),
      detectInstall: (id) => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: `/usr/local/bin/${id}`,
      }),
      spawnProcess: ((file: string) => {
        const id = file.split("/").pop()!;
        events.push(`spawn:${id}`);
        const fake = createFakeChild();
        activeChildren.set(id, fake);
        return fake.child;
      }) as unknown as typeof spawn,
    });

    const first = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(activeChildren.has("claude")).toBe(true));

    // Duplicate while running is dropped without spawning.
    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });

    // Queue opencode and codex-cli while claude is still running.
    const second = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "opencode" });
    const third = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" });
    // Duplicate while queued is also dropped without queueing twice.
    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "opencode" });

    expect(events).toEqual(["spawn:claude"]);

    activeChildren.get("claude")!.emitClose(0);
    await first;
    await vi.waitFor(() => expect(activeChildren.has("opencode")).toBe(true));
    expect(events).toEqual(["spawn:claude", "updated:claude", "spawn:opencode"]);

    activeChildren.get("opencode")!.emitClose(0);
    await second;
    await vi.waitFor(() => expect(activeChildren.has("codex-cli")).toBe(true));
    expect(events).toEqual([
      "spawn:claude",
      "updated:claude",
      "spawn:opencode",
      "updated:opencode",
      "spawn:codex-cli",
    ]);

    activeChildren.get("codex-cli")!.emitClose(0);
    await third;
    expect(updated).toEqual(["claude", "opencode", "codex-cli"]);
  });

  it("isolates throwing/failed updates so subsequent queued runtimes still execute", async () => {
    const updated: string[] = [];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const spawnOrder: string[] = [];

    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
      logger,
      onRuntimeUpdated: (r) => updated.push(r.id),
      probeRuntime: async (id) => {
        if (id === "claude") throw new Error("probe boom");
        return healthyProbe("2.0.0", "native", "supported");
      },
      detectInstall: (id) => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: `/usr/local/bin/${id}`,
      }),
      spawnProcess: ((file: string) => {
        const id = file.split("/").pop()!;
        spawnOrder.push(id);
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(id === "opencode" ? 1 : 0));
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await Promise.all([
      updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" }),
      updater.handleCommand({ type: "machine:update_runtime", runtimeId: "opencode" }),
      updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" }),
    ]);

    expect(logger.warn).toHaveBeenCalledWith("runtime update threw", { runtimeId: "claude", error: "Error" });
    expect(logger.warn).toHaveBeenCalledWith("runtime update failed", {
      runtimeId: "opencode",
      code: 1,
      signal: null,
    });
    expect(spawnOrder).toEqual(["opencode", "codex-cli"]);
    expect(updated).toEqual(["codex-cli"]);
  });

  it("bails queued updates immediately without spawning when stopSignal aborts", async () => {
    const abortController = new AbortController();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const spawned: string[] = [];
    const probed: string[] = [];
    const firstChild = createFakeChild();

    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
      logger,
      stopSignal: abortController.signal,
      killGraceMs: 20,
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async (id) => {
        probed.push(id);
        return healthyProbe("1.0.0", "native", "supported");
      },
      detectInstall: (id) => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: `/usr/local/bin/${id}`,
      }),
      spawnProcess: ((file: string) => {
        spawned.push(file);
        return firstChild.child;
      }) as unknown as typeof spawn,
    });

    const first = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(spawned).toEqual(["/usr/local/bin/claude"]));

    const queued = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "opencode" });
    abortController.abort();

    await Promise.all([first, queued]);
    expect(probed).toEqual(["claude"]);
    expect(spawned).toEqual(["/usr/local/bin/claude"]);
    expect(firstChild.killCalls).toEqual(["SIGTERM"]);
    expect(logger.warn).toHaveBeenCalledWith("runtime update cancelled", { runtimeId: "claude" });
    expect(logger.warn).toHaveBeenCalledWith("runtime update cancelled", { runtimeId: "opencode" });
  });

  it("uses a 600_000ms default timeout ceiling before timing out", async () => {
    vi.useFakeTimers();
    try {
      const logger = { info: vi.fn(), warn: vi.fn() };
      const fake = createFakeChild({ withPipes: true });
      const updater = new RuntimeUpdater({
        platform: "darwin",
        env: { PATH: "/usr/local/bin" },
        detectSystemProxy: NO_PROXY_DETECT,
        logger,
        killGraceMs: 50,
        onRuntimeUpdated: vi.fn(),
        probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
        detectInstall: () => ({
          installMethod: "native",
          updateCapability: "supported",
          executablePath: "/Users/dev/.local/bin/claude",
        }),
        spawnProcess: (() => fake.child) as unknown as typeof spawn,
      });

      const run = updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
      await vi.advanceTimersByTimeAsync(150_000);
      expect(fake.killCalls).toEqual([]);

      fake.stderr!.write("downloading 327MB binary...");
      await vi.advanceTimersByTimeAsync(449_999);
      expect(fake.killCalls).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(fake.killCalls).toEqual(["SIGTERM"]);
      expect(logger.warn).toHaveBeenCalledWith("runtime update timed out", {
        runtimeId: "claude",
        timeoutMs: 600_000,
        detail: "downloading 327MB binary...",
      });

      await vi.advanceTimersByTimeAsync(150);
      await run;
      expect(fake.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures bounded drained stdout/stderr, strips ANSI, redacts secrets, prefers stderr, and falls back to stdout", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    let call = 0;

    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
      logger,
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: "/usr/local/bin/codex",
      }),
      spawnProcess: (() => {
        call += 1;
        const fake = createFakeChild({ withPipes: true });
        queueMicrotask(() => {
          if (call === 1) {
            // Write >64 KiB across stdout and stderr to prove continuous draining & bounded tail.
            fake.stdout!.write("noisy stdout ".repeat(6_000));
            fake.stderr!.write("prefix noise ".repeat(6_000));
            fake.stderr!.write(
              "\u001b[31mAuth Bearer eyJhbGciOiJIUzI1NiJ9 via https://alice:s3cr3t@proxy.local:8080 "
              + "x-api-key: topsecret99 sk-ant-1234567890 ghp_abcdef123456 xoxb-99999999-token\n"
              + "npm error ENOTEMPTY: directory not empty\u001b[0m",
            );
          } else {
            fake.stderr!.write("\u001b[32m   \n\t\u001b[0m");
            fake.stdout!.write("\u001b[33m[unauthenticated] login required\u001b[0m\n");
          }
          fake.emitClose(1);
        });
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" });
    const firstWarn = logger.warn.mock.calls.find(([msg]) => msg === "runtime update failed")?.[1] as {
      detail?: string;
    };
    expect(firstWarn.detail).toBeDefined();
    expect(firstWarn.detail!.length).toBeLessThanOrEqual(300);
    expect(firstWarn.detail).toContain("npm error ENOTEMPTY: directory not empty");
    expect(firstWarn.detail).toContain("Bearer [REDACTED]");
    expect(firstWarn.detail).toContain("https://[REDACTED]@proxy.local:8080");
    expect(firstWarn.detail).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(firstWarn.detail).not.toContain("s3cr3t");
    expect(firstWarn.detail).not.toContain("topsecret99");
    expect(firstWarn.detail).not.toContain("sk-ant-1234567890");
    expect(firstWarn.detail).not.toContain("ghp_abcdef123456");
    expect(firstWarn.detail).not.toContain("xoxb-99999999-token");
    expect(firstWarn.detail).not.toContain("\u001b[");

    logger.warn.mockClear();
    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" });
    expect(logger.warn).toHaveBeenCalledWith("runtime update failed", {
      runtimeId: "codex-cli",
      code: 1,
      signal: null,
      detail: "[unauthenticated] login required",
    });
  });

  it("injects system proxy fallback only when explicit proxy env is absent and preserves existing NO_PROXY", async () => {
    const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const detectProxy = vi.fn().mockResolvedValue({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost",
    });

    const spawnRecorder = ((_file: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      capturedEnvs.push(options.env);
      const fake = createFakeChild();
      queueMicrotask(() => fake.emitClose(0));
      return fake.child;
    }) as unknown as typeof spawn;

    const makeUpdater = (env: NodeJS.ProcessEnv, proxyFn: () => Promise<Record<string, string>> = detectProxy) =>
      new RuntimeUpdater({
        platform: "darwin",
        env,
        detectSystemProxy: proxyFn,
        onRuntimeUpdated: vi.fn(),
        probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
        detectInstall: () => ({
          installMethod: "native",
          updateCapability: "supported",
          executablePath: "/Users/dev/.local/bin/claude",
        }),
        spawnProcess: spawnRecorder,
      });

    // 1. No proxy env set -> detects system proxy and preserves existing no_proxy.
    await makeUpdater({ PATH: "/usr/local/bin", no_proxy: "corp.local" }).handleCommand({
      type: "machine:update_runtime",
      runtimeId: "claude",
    });
    expect(detectProxy).toHaveBeenCalledTimes(1);
    expect(capturedEnvs[0]?.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(capturedEnvs[0]?.http_proxy).toBe("http://127.0.0.1:7890");
    expect(capturedEnvs[0]?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(capturedEnvs[0]?.https_proxy).toBe("http://127.0.0.1:7890");
    expect(capturedEnvs[0]?.no_proxy).toBe("corp.local");
    expect(capturedEnvs[0]?.NO_PROXY).toBeUndefined();

    // 2. Explicit proxy env (case-insensitive) -> skips detectSystemProxy completely.
    detectProxy.mockClear();
    await makeUpdater({ PATH: "/usr/local/bin", https_proxy: "http://10.0.0.2:3128" }).handleCommand({
      type: "machine:update_runtime",
      runtimeId: "claude",
    });
    expect(detectProxy).not.toHaveBeenCalled();
    expect(capturedEnvs[1]?.https_proxy).toBe("http://10.0.0.2:3128");
    expect(capturedEnvs[1]?.HTTP_PROXY).toBeUndefined();

    // 3. Rejecting detectSystemProxy fails open and still executes update.
    const failingProxy = vi.fn().mockRejectedValue(new Error("scutil unavailable"));
    await makeUpdater({ PATH: "/usr/local/bin" }, failingProxy).handleCommand({
      type: "machine:update_runtime",
      runtimeId: "claude",
    });
    expect(failingProxy).toHaveBeenCalledTimes(1);
    expect(capturedEnvs).toHaveLength(3);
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
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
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
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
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
    let abortSpawned = false;
    const abortUpdater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => {
        abortSpawned = true;
        return abortFake.child;
      }) as unknown as typeof spawn,
      stopSignal: abortController.signal,
      killGraceMs: 25,
    });

    const running = abortUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(abortSpawned).toBe(true));
    abortController.abort();
    await running;
    expect(abortFake.killCalls).toEqual(["SIGTERM"]);
    await vi.waitFor(() => expect(abortFake.killCalls).toEqual(["SIGTERM", "SIGKILL"]));

    const timeoutFake = createFakeChild();
    const timeoutUpdater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
      detectSystemProxy: NO_PROXY_DETECT,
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

  it("redacts URL query tokens, JSON-quoted creds, Alook tokens, Basic auth, emails, paths, and key prefixes", async () => {
    const payloads = [
      "GET https://dl.example.com?token=eyJsecret1&X-Amz-Signature=deadbeef99&sig=sigval12&key=qkey88 failed token=baretok1 secret=baresec2",
      'body={"api_key": "jsonApiKey99", "access_token": "jsonAccTok77"} err=cmk_alooksecret1 cmt_alooktok2 crk_alookkey3',
      "Basic dXNlcjpwYXNz github_pat_abcdef123456 npm_1234567890ab AIzaSyA1234567890abcdef AKIAIOSFODNN7EXAMPLE alice@corp.example.com /Users/alice/private/key.pem",
    ];
    const details: string[] = [];

    for (const payload of payloads) {
      const logger = { info: vi.fn(), warn: vi.fn() };
      const updater = new RuntimeUpdater({
        platform: "darwin",
        env: { PATH: "/usr/local/bin" },
        detectSystemProxy: NO_PROXY_DETECT,
        logger,
        onRuntimeUpdated: vi.fn(),
        probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
        detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/usr/local/bin/codex" }),
        spawnProcess: (() => {
          const fake = createFakeChild({ withPipes: true });
          queueMicrotask(() => {
            fake.stderr!.write(payload);
            fake.emitClose(1);
          });
          return fake.child;
        }) as unknown as typeof spawn,
      });
      await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "codex-cli" });
      const warn = logger.warn.mock.calls.find(([m]) => m === "runtime update failed")?.[1] as { detail?: string };
      expect(warn?.detail).toBeDefined();
      details.push(warn.detail!);
    }

    const [queryDetail, jsonDetail, miscDetail] = details;
    for (const leaked of ["eyJsecret1", "deadbeef99", "sigval12", "qkey88", "baretok1", "baresec2"]) {
      expect(queryDetail).not.toContain(leaked);
    }
    for (const leaked of ["jsonApiKey99", "jsonAccTok77", "cmk_alooksecret1", "cmt_alooktok2", "crk_alookkey3"]) {
      expect(jsonDetail).not.toContain(leaked);
    }
    for (const leaked of [
      "dXNlcjpwYXNz",
      "github_pat_abcdef123456",
      "npm_1234567890ab",
      "AIzaSyA1234567890abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "alice@corp.example.com",
      "/Users/alice/private/key.pem",
    ]) {
      expect(miscDetail).not.toContain(leaked);
    }
  });

  it("kills POSIX process group (-pid), spawns taskkill /T /F on win32 with detached: false, and destroys pipes on timeout/abort", async () => {
    const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const timeoutFake = createFakeChild({ withPipes: true, pid: 42424 });
      const posixTimeoutUpdater = new RuntimeUpdater({
        platform: "darwin",
        env: { PATH: "/usr/local/bin" },
        detectSystemProxy: NO_PROXY_DETECT,
        onRuntimeUpdated: vi.fn(),
        probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
        detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/usr/local/bin/claude" }),
        spawnProcess: (() => timeoutFake.child) as unknown as typeof spawn,
        timeoutMs: 15,
        killGraceMs: 15,
      });
      await posixTimeoutUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
      expect(processKillSpy).toHaveBeenCalledWith(-42424, "SIGTERM");
      expect(processKillSpy).toHaveBeenCalledWith(-42424, "SIGKILL");
      expect(timeoutFake.stdout!.destroyed).toBe(true);
      expect(timeoutFake.stderr!.destroyed).toBe(true);

      processKillSpy.mockClear();
      processKillSpy.mockImplementationOnce(() => { throw new Error("ESRCH"); });
      const abortController = new AbortController();
      const abortFake = createFakeChild({ withPipes: true, pid: 43434 });
      let abortSpawned = false;
      const posixAbortUpdater = new RuntimeUpdater({
        platform: "darwin",
        env: { PATH: "/usr/local/bin" },
        detectSystemProxy: NO_PROXY_DETECT,
        onRuntimeUpdated: vi.fn(),
        probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
        detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/usr/local/bin/claude" }),
        spawnProcess: (() => { abortSpawned = true; return abortFake.child; }) as unknown as typeof spawn,
        stopSignal: abortController.signal,
        killGraceMs: 15,
      });
      const abortRun = posixAbortUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
      await vi.waitFor(() => expect(abortSpawned).toBe(true));
      abortController.abort();
      await abortRun;
      expect(processKillSpy).toHaveBeenCalledWith(-43434, "SIGTERM");
      expect(abortFake.killCalls).toEqual(["SIGTERM"]);
      expect(abortFake.stdout!.destroyed).toBe(true);
      expect(abortFake.stderr!.destroyed).toBe(true);
    } finally {
      processKillSpy.mockRestore();
    }

    const winSpawns: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const winFake = createFakeChild({ withPipes: true, pid: 5150 });
    const killerFake = createFakeChild();
    const winUpdater = new RuntimeUpdater({
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32" },
      detectSystemProxy: NO_PROXY_DETECT,
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({
        installMethod: "native",
        updateCapability: "supported",
        executablePath: "C:\\Users\\dev\\.local\\bin\\claude.exe",
      }),
      spawnProcess: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
        winSpawns.push({ file, args, options });
        if (file === "taskkill") {
          queueMicrotask(() => killerFake.child.emit("error", new Error("ENOENT")));
          return killerFake.child;
        }
        return winFake.child;
      }) as unknown as typeof spawn,
      timeoutMs: 15,
      killGraceMs: 15,
    });

    await winUpdater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(winSpawns[0]!.options.detached).toBe(false);
    expect(winSpawns[1]).toEqual({
      file: "taskkill",
      args: ["/pid", "5150", "/T", "/F"],
      options: expect.objectContaining({ windowsHide: true, stdio: "ignore", env: expect.any(Object) }),
    });
    expect(killerFake.unref).toHaveBeenCalled();
    expect(winFake.killCalls).toContain("SIGTERM");
    expect(winFake.stdout!.destroyed).toBe(true);
    expect(winFake.stderr!.destroyed).toBe(true);
  });

  it("scrubs Alook secret env vars and npm_config_package from runtime update subprocess env", async () => {
    const fake = createFakeChild({ pid: 4242 });
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const secrets = ["ALOOK_MACHINE_KEY", "alook_machine_key", "ALOOK_ACCESS_CODE", "ALOOK_PROXY_TOKEN_FILE", "ALOOK_LOCAL_BRIDGE_TOKEN_PATH", "npm_config_package", "AGY_CLI_DISABLE_AUTO_UPDATE"];
    const updater = new RuntimeUpdater({
      platform: "darwin",
      env: { PATH: "/usr/bin", ...Object.fromEntries(secrets.map((k) => [k, `val_${k}`])) },
      detectSystemProxy: NO_PROXY_DETECT,
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/usr/local/bin/claude" }),
      spawnProcess: ((_file: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
        capturedEnv = options.env;
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });
    await updater.handleCommand({ type: "machine:update_runtime", runtimeId: "claude" });
    expect(capturedEnv?.CI).toBe("1");
    for (const key of secrets) expect(capturedEnv).not.toHaveProperty(key);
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

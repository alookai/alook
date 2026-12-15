import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import {
  HostRuntimeUpdateStatusFrameSchema,
  RUNTIME_UPDATE_CAPABILITY,
  RUNTIME_UPDATE_ERROR_MESSAGE_MAX,
  type HostControlChannel,
  type HostReadyRuntime,
  type HostRuntimeUpdateStatusFrame,
} from "@alook/shared/community-cli-contract";
import { describe, expect, it, vi } from "vitest";
import { AgentRouter } from "../manager/agent-router.js";
import type { AgentProcessManager } from "../manager/index.js";
import { LocalMachineService } from "./local-machine-service.js";
import {
  resolveAllowlistedUpdateSpawnSpec,
  RuntimeUpdater,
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

function createFakeChild() {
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
    emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      signalCode = signal;
      emitter.emit("close", code, signal);
    },
    emitError(error: Error) {
      emitter.emit("error", error);
    },
  };
}

function healthyProbe(
  version: string,
  installMethod: "npm" | "pnpm" | "brew" | "native" | "app_managed" | "unknown",
  updateCapability: "supported" | "manual" | "app_managed",
): BackendProbe<BackendCapabilities> {
  return { status: "healthy", version, capabilities: STUB_CAPS, installMethod, updateCapability };
}

describe("RuntimeUpdater", () => {
  it("runs CLI self-update with shell: false, windowsHide: true, cwd: homedir(), forwards probed version, and re-probes", async () => {
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const updatedRuntimes: HostReadyRuntime[] = [];
    const spawnCalls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const detectVersions: Array<string | undefined> = [];
    const probes = [healthyProbe("0.126.0", "npm", "supported"), healthyProbe("0.127.0", "npm", "supported")];

    const updater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (frame) => {
        expect(HostRuntimeUpdateStatusFrameSchema.safeParse(frame).success).toBe(true);
        frames.push(frame);
      },
      onRuntimeUpdated: (runtime) => updatedRuntimes.push(runtime),
      getKnownRuntime: () => ({ id: "codex-cli", status: "healthy", version: "0.126.0" }),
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

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req-1", runtimeId: "codex-cli" });

    expect(detectVersions).toEqual(["0.126.0"]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.file).toBe("/usr/local/bin/codex");
    expect(spawnCalls[0]!.args).toEqual(["update"]);
    expect(spawnCalls[0]!.options.shell).toBe(false);
    expect(spawnCalls[0]!.options.windowsHide).toBe(true);
    expect(spawnCalls[0]!.options.cwd).toBe(homedir());
    expect(frames.map((f) => f.status)).toEqual(["queued", "updating", "succeeded"]);
    expect(frames[2]).toMatchObject({ previousVersion: "0.126.0", newVersion: "0.127.0" });
    expect(updatedRuntimes).toEqual([
      { id: "codex-cli", status: "healthy", version: "0.127.0", installMethod: "npm", updateCapability: "supported" },
    ]);
  });

  it("allows only CLI self-update subcommands and rejects manual, non-allowlisted, relative, and Windows shim paths", () => {
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "claude",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" },
        { platform: "darwin" },
      ),
    ).toEqual({ ok: true, spec: { file: "/Users/dev/.local/bin/claude", args: ["update"] } });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "codex-cli",
        { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/codex" },
        { platform: "linux" },
      ),
    ).toEqual({ ok: true, spec: { file: "/usr/local/bin/codex", args: ["update"] } });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "opencode",
        { installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.opencode/bin/opencode" },
        { platform: "darwin" },
      ),
    ).toEqual({ ok: true, spec: { file: "/Users/dev/.opencode/bin/opencode", args: ["upgrade"] } });
    expect(
      resolveAllowlistedUpdateSpawnSpec(
        "claude",
        { installMethod: "native", updateCapability: "supported", executablePath: "C:\\Users\\dev\\.local\\bin\\claude.exe" },
        { platform: "win32" },
      ),
    ).toEqual({ ok: true, spec: { file: "C:\\Users\\dev\\.local\\bin\\claude.exe", args: ["update"] } });

    expect(resolveAllowlistedUpdateSpawnSpec("agy", { installMethod: "app_managed", updateCapability: "app_managed" }, { platform: "darwin" }).ok).toBe(false);
    expect(resolveAllowlistedUpdateSpawnSpec("pi", { installMethod: "npm", updateCapability: "supported", executablePath: "/usr/local/bin/pi" }, { platform: "darwin" }).ok).toBe(false);
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "brew", updateCapability: "manual", executablePath: "/opt/homebrew/bin/claude" }, { platform: "darwin" }).ok).toBe(false);
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported", executablePath: "relative/claude" }, { platform: "darwin" }).ok).toBe(false);
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported", executablePath: "C:\\Users\\dev\\.local\\bin\\claude.cmd" }, { platform: "win32" }).ok).toBe(false);
    expect(resolveAllowlistedUpdateSpawnSpec("claude", { installMethod: "native", updateCapability: "supported" }, { platform: "darwin" }).ok).toBe(false);
  });

  it("enforces per-runtime single-flight lock while allowing other runtimes in parallel", async () => {
    const frames: HostRuntimeUpdateStatusFrame[] = [];
    let releaseFirst!: () => void;
    const firstChild = createFakeChild();
    let spawnCount = 0;

    const updater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: vi.fn(),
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

    const first = updater.handleCommand({ type: "machine:update_runtime", requestId: "req-a", runtimeId: "claude" });
    await vi.waitFor(() => expect(spawnCount).toBe(1));

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req-b", runtimeId: "claude" });
    expect(frames.find((f) => f.requestId === "req-b")).toMatchObject({
      status: "failed",
      errorCode: "update_already_in_progress",
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req-c", runtimeId: "opencode" });
    expect(frames.find((f) => f.requestId === "req-c" && f.status === "succeeded")).toBeDefined();

    releaseFirst();
    await first;
    expect(frames.find((f) => f.requestId === "req-a" && f.status === "succeeded")).toBeDefined();
  });

  it("redacts tokens, credentials, and home paths, clamps versions, and handles post-update unhealthy probe", async () => {
    const redacted = sanitizeRuntimeUpdateError(
      "https://user:pass@registry.example.com authToken=abc Bearer secretToken123 cmk_secret123 /Users/alice/.npmrc sk-abcdef123456",
      "/Users/alice",
    );
    expect(redacted).not.toContain("user:pass");
    expect(redacted).not.toContain("secretToken123");
    expect(redacted).not.toContain("cmk_secret123");
    expect(redacted).not.toContain("sk-abcdef123456");
    expect(redacted).not.toContain("/Users/alice");
    expect(sanitizeRuntimeUpdateError("x".repeat(RUNTIME_UPDATE_ERROR_MESSAGE_MAX + 200)).length).toBeLessThanOrEqual(
      RUNTIME_UPDATE_ERROR_MESSAGE_MAX,
    );

    const clampFrames: HostRuntimeUpdateStatusFrame[] = [];
    const clampUpdated: HostReadyRuntime[] = [];
    const clampProbes = [
      healthyProbe(`1.0.0-${"a".repeat(80)}`, "native", "supported"),
      healthyProbe(`1.2.0-${"b".repeat(80)}`, "native", "supported"),
    ];
    const clampUpdater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (f) => {
        expect(HostRuntimeUpdateStatusFrameSchema.safeParse(f).success).toBe(true);
        clampFrames.push(f);
      },
      onRuntimeUpdated: (r) => clampUpdated.push(r),
      probeRuntime: async () => clampProbes.shift()!,
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });
    await clampUpdater.handleCommand({ type: "machine:update_runtime", requestId: "req-clamp", runtimeId: "claude" });
    expect(clampFrames.at(-1)?.previousVersion?.length).toBe(64);
    expect(clampFrames.at(-1)?.newVersion?.length).toBe(64);
    expect(clampUpdated[0]?.version?.length).toBe(64);

    const frames: HostRuntimeUpdateStatusFrame[] = [];
    const updated: HostReadyRuntime[] = [];
    const probes: BackendProbe<BackendCapabilities>[] = [
      healthyProbe("1.0.0", "native", "supported"),
      { status: "unhealthy", error: { category: "runtime_unavailable", code: "probe_failed", message: "bad", retryable: true }, capabilities: STUB_CAPS },
    ];
    const updater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (f) => frames.push(f),
      onRuntimeUpdated: (r) => updated.push(r),
      probeRuntime: async () => probes.shift()!,
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => {
        const fake = createFakeChild();
        queueMicrotask(() => fake.emitClose(0));
        return fake.child;
      }) as unknown as typeof spawn,
    });

    await updater.handleCommand({ type: "machine:update_runtime", requestId: "req-u", runtimeId: "claude" });
    expect(updated[0]).toMatchObject({ id: "claude", status: "unhealthy", lastError: "probe_failed" });
    expect(frames.at(-1)).toMatchObject({ status: "failed", errorCode: "post_update_probe_failed" });
  });

  it("escalates SIGTERM to SIGKILL on both stopSignal abort and hung timeout", async () => {
    const abortController = new AbortController();
    const abortFrames: HostRuntimeUpdateStatusFrame[] = [];
    const abortFake = createFakeChild();
    const abortUpdater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (f) => abortFrames.push(f),
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => abortFake.child) as unknown as typeof spawn,
      stopSignal: abortController.signal,
      killGraceMs: 25,
    });

    const running = abortUpdater.handleCommand({ type: "machine:update_runtime", requestId: "req-stop", runtimeId: "claude" });
    await vi.waitFor(() => expect(abortFrames.some((f) => f.status === "updating")).toBe(true));
    abortController.abort();
    await running;
    expect(abortFake.killCalls).toEqual(["SIGTERM"]);
    expect(abortFrames.at(-1)).toMatchObject({ status: "failed", errorCode: "update_cancelled" });
    await vi.waitFor(() => expect(abortFake.killCalls).toEqual(["SIGTERM", "SIGKILL"]));

    const timeoutFrames: HostRuntimeUpdateStatusFrame[] = [];
    const timeoutFake = createFakeChild();
    const timeoutUpdater = new RuntimeUpdater({
      platform: "darwin",
      reportStatus: (f) => timeoutFrames.push(f),
      onRuntimeUpdated: vi.fn(),
      probeRuntime: async () => healthyProbe("1.0.0", "native", "supported"),
      detectInstall: () => ({ installMethod: "native", updateCapability: "supported", executablePath: "/Users/dev/.local/bin/claude" }),
      spawnProcess: (() => timeoutFake.child) as unknown as typeof spawn,
      timeoutMs: 20,
      killGraceMs: 20,
    });

    await timeoutUpdater.handleCommand({ type: "machine:update_runtime", requestId: "req-to", runtimeId: "claude" });
    expect(timeoutFake.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    expect(timeoutFrames.at(-1)).toMatchObject({ status: "failed", errorCode: "update_timeout" });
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
      reportRuntimeUpdateStatus: vi.fn(),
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

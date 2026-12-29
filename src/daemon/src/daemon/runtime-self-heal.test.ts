import { describe, expect, it, vi } from "vitest";
import {
  getBuiltinBackendCapabilities,
  type BackendCapabilities,
  type BackendProbe,
} from "@alook/agent-driver";
import type { HostReadyRuntime } from "../server/contract.js";
import { createRuntimeReprobe, createRuntimeSelfHeal } from "./runtime-self-heal.js";

const STUB_CAPS: BackendCapabilities = getBuiltinBackendCapabilities("agy");

const HEALTHY_PROBE: BackendProbe<BackendCapabilities> = {
  status: "healthy",
  version: "1.5.17",
  installMethod: "native",
  updateCapability: "supported",
  capabilities: STUB_CAPS,
};

const UNHEALTHY_PROBE: BackendProbe<BackendCapabilities> = {
  status: "unhealthy",
  error: {
    category: "runtime_unavailable",
    code: "not_on_path",
    message: "not found",
    retryable: true,
  },
  capabilities: STUB_CAPS,
};

describe("createRuntimeSelfHeal", () => {
  it("refreshes PATH and reprobes only the requested unhealthy built-in runtime, applying probe and triggering ready resend", async () => {
    const healthy = new Set<string>(["claude"]);
    const applied: Array<{ runtime: HostReadyRuntime; options?: { forceResend?: boolean } }> = [];
    const refreshPath = vi.fn(async () => true);
    const probeRuntime = vi.fn(async () => HEALTHY_PROBE);

    const ensure = createRuntimeSelfHeal({
      isRuntimeHealthy: (id) => healthy.has(id),
      applyRuntimeProbe: (runtime, options) => {
        applied.push({ runtime, options });
        if (runtime.status === "healthy") healthy.add(runtime.id);
        return true;
      },
      refreshPath,
      probeRuntime,
    });

    // Healthy hot path skips refresh & probe completely.
    expect(await ensure("claude")).toBe(true);
    expect(refreshPath).not.toHaveBeenCalled();
    expect(probeRuntime).not.toHaveBeenCalled();

    // Unknown/non-builtin runtime is ignored without spawning anything.
    expect(await ensure("unknown-runtime")).toBe(false);
    expect(refreshPath).not.toHaveBeenCalled();
    expect(probeRuntime).not.toHaveBeenCalled();

    // Initially unhealthy built-in runtime refreshes PATH, reprobes, and heals.
    expect(await ensure("agy")).toBe(true);
    expect(refreshPath).toHaveBeenCalledTimes(1);
    expect(probeRuntime).toHaveBeenCalledExactlyOnceWith("agy");
    expect(healthy.has("agy")).toBe(true);
    expect(applied).toEqual([
      {
        runtime: {
          id: "agy",
          status: "healthy",
          version: "1.5.17",
          installMethod: "native",
          updateCapability: "supported",
        },
        options: { forceResend: true },
      },
    ]);
  });

  it("deduplicates concurrent wakes for the same runtime and shares one single-flight PATH refresh across different runtimes", async () => {
    const healthy = new Set<string>();
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<boolean>((resolve) => {
      releaseRefresh = () => resolve(true);
    });
    const refreshPath = vi.fn(() => refreshGate);
    const probeRuntime = vi.fn(async () => HEALTHY_PROBE);

    const ensure = createRuntimeSelfHeal({
      isRuntimeHealthy: (id) => healthy.has(id),
      applyRuntimeProbe: (runtime) => {
        if (runtime.status === "healthy") healthy.add(runtime.id);
        return true;
      },
      refreshPath,
      probeRuntime,
    });

    const p1 = ensure("agy");
    const p2 = ensure("agy");
    const p3 = ensure("claude");
    releaseRefresh();

    expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true]);
    expect(refreshPath).toHaveBeenCalledTimes(1);
    expect(probeRuntime).toHaveBeenCalledTimes(2);
    expect(probeRuntime).toHaveBeenCalledWith("agy");
    expect(probeRuntime).toHaveBeenCalledWith("claude");
  });

  it("records per-runtime cooldown after a negative probe and reprobes again after cooldown expires", async () => {
    let nowMs = 10_000;
    const healthy = new Set<string>();
    const refreshPath = vi.fn(async () => false);
    const probeRuntime = vi.fn<() => Promise<BackendProbe<BackendCapabilities>>>()
      .mockResolvedValueOnce(UNHEALTHY_PROBE)
      .mockResolvedValueOnce(HEALTHY_PROBE);

    const ensure = createRuntimeSelfHeal({
      isRuntimeHealthy: (id) => healthy.has(id),
      applyRuntimeProbe: (runtime) => {
        if (runtime.status === "healthy") healthy.add(runtime.id);
        return true;
      },
      refreshPath,
      probeRuntime,
      cooldownMs: 20_000,
      now: () => nowMs,
    });

    expect(await ensure("agy")).toBe(false);
    expect(probeRuntime).toHaveBeenCalledTimes(1);

    // Within cooldown: short-circuits without refreshing or probing.
    nowMs += 19_999;
    expect(await ensure("agy")).toBe(false);
    expect(probeRuntime).toHaveBeenCalledTimes(1);
    expect(refreshPath).toHaveBeenCalledTimes(1);

    // After cooldown expires: reprobes and heals.
    nowMs += 1;
    expect(await ensure("agy")).toBe(true);
    expect(probeRuntime).toHaveBeenCalledTimes(2);
    expect(refreshPath).toHaveBeenCalledTimes(2);
    expect(healthy.has("agy")).toBe(true);
  });

  it("still runs driver probe when PATH refresh fails open and respects stopSignal abort", async () => {
    const healthy = new Set<string>();
    const refreshPath = vi.fn(async () => {
      throw new Error("shell_timeout");
    });
    const probeRuntime = vi.fn(async () => HEALTHY_PROBE);

    const ensure = createRuntimeSelfHeal({
      isRuntimeHealthy: (id) => healthy.has(id),
      applyRuntimeProbe: (runtime) => {
        if (runtime.status === "healthy") healthy.add(runtime.id);
        return true;
      },
      refreshPath,
      probeRuntime,
    });

    expect(await ensure("agy")).toBe(true);
    expect(probeRuntime).toHaveBeenCalledExactlyOnceWith("agy");

    const abort = new AbortController();
    abort.abort();
    const abortedProbe = vi.fn(async () => HEALTHY_PROBE);
    const ensureAborted = createRuntimeSelfHeal({
      isRuntimeHealthy: () => false,
      applyRuntimeProbe: vi.fn(() => true),
      refreshPath: vi.fn(async () => true),
      probeRuntime: abortedProbe,
      stopSignal: abort.signal,
    });
    expect(await ensureAborted("agy")).toBe(false);
    expect(abortedProbe).not.toHaveBeenCalled();
  });
});

describe("createRuntimeReprobe", () => {
  it("coalesces concurrent reprobe calls, refreshes live PATH, batch-applies runtimes, and triggers one coalesced ready resend", async () => {
    let releaseDetect!: () => void;
    const detectGate = new Promise<void>((r) => { releaseDetect = r; });
    const refreshLivePath = vi.fn(async () => true);
    const refreshShellProfile = vi.fn(async () => true);
    const detectAllRuntimes = vi.fn(async () => {
      await detectGate;
      return [
        { id: "opencode", status: "healthy" as const, version: "1.2.3" },
        { id: "claude", status: "unhealthy" as const, lastError: "not_on_path" },
      ];
    });
    const applyRuntimeReport = vi.fn(() => true);

    const reprobe = createRuntimeReprobe({
      platform: "win32",
      refreshLivePath,
      refreshShellProfile,
      detectAllRuntimes,
      applyRuntimeReport,
    });

    const p1 = reprobe();
    const p2 = reprobe();
    await vi.waitFor(() => expect(detectAllRuntimes).toHaveBeenCalledTimes(1));
    releaseDetect();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true, healthyCount: 1, changed: true });
    expect(r2).toEqual({ ok: true, healthyCount: 1, changed: true });
    expect(refreshLivePath).toHaveBeenCalledTimes(1);
    expect(refreshShellProfile).not.toHaveBeenCalled();
    expect(detectAllRuntimes).toHaveBeenCalledTimes(1);
    expect(applyRuntimeReport).toHaveBeenCalledTimes(1);
    expect(applyRuntimeReport).toHaveBeenCalledWith(
      [
        { id: "opencode", status: "healthy", version: "1.2.3" },
        { id: "claude", status: "unhealthy", lastError: "not_on_path" },
      ],
      { forceResend: true },
    );
  });

  it("runs bounded PowerShell $PROFILE fallback ONLY on win32 when 0 healthy runtimes remain, and aborts cleanly on stopSignal", async () => {
    const refreshLivePath = vi.fn(async () => false);
    const refreshShellProfile = vi.fn(async () => true);
    const detectAllRuntimes = vi.fn()
      .mockResolvedValueOnce([{ id: "codex-cli", status: "unhealthy" as const, lastError: "not_installed" }])
      .mockResolvedValueOnce([{ id: "codex-cli", status: "healthy" as const, version: "0.99.0" }]);
    const applyRuntimeReport = vi.fn(() => true);

    const reprobe = createRuntimeReprobe({
      platform: "win32",
      refreshLivePath,
      refreshShellProfile,
      detectAllRuntimes,
      applyRuntimeReport,
    });

    expect(await reprobe()).toEqual({ ok: true, healthyCount: 1, changed: true });
    expect(refreshLivePath).toHaveBeenCalledTimes(1);
    expect(refreshShellProfile).toHaveBeenCalledTimes(1);
    expect(detectAllRuntimes).toHaveBeenCalledTimes(2);

    const stopAbort = new AbortController();
    stopAbort.abort();
    const abortedReprobe = createRuntimeReprobe({
      platform: "win32",
      stopSignal: stopAbort.signal,
      refreshLivePath: vi.fn(async () => true),
      detectAllRuntimes: vi.fn(async () => []),
      applyRuntimeReport: vi.fn(() => false),
    });
    await expect(abortedReprobe()).rejects.toThrow(/daemon stopping/i);

    // Fail-open when refreshLivePath / refreshShellProfile throw, and verify test-mode default refreshers no-op cleanly.
    const throwingReprobe = createRuntimeReprobe({
      platform: "win32",
      refreshLivePath: async () => { throw new Error("reg failed"); },
      refreshShellProfile: async () => { throw new Error("ps failed"); },
      detectAllRuntimes: async () => [{ id: "opencode", status: "unhealthy", lastError: "not_on_path" }],
      applyRuntimeReport: () => false,
    });
    expect(await throwingReprobe()).toEqual({ ok: true, healthyCount: 0, changed: false });

    const defaultRefreshReprobe = createRuntimeReprobe({
      platform: "win32",
      detectAllRuntimes: async () => [{ id: "opencode", status: "unhealthy", lastError: "not_on_path" }],
      applyRuntimeReport: () => false,
    });
    expect(await defaultRefreshReprobe()).toEqual({ ok: true, healthyCount: 0, changed: false });
  });
});

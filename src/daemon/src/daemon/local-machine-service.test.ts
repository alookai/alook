import { describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { LocalMachineService } from "./local-machine-service.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";

const CLAUDE_SUGGESTED_MODELS = {
  updateMode: "unsupported" as const,
  models: [
    { id: "opus", supportedReasoningEfforts: [] },
    { id: "sonnet", supportedReasoningEfforts: [] },
    { id: "haiku", supportedReasoningEfforts: [] },
  ],
};

function assertValidDaemonWaeEvents(events: readonly DaemonOpEvent[]) {
  for (const ev of events) {
    const parsed = parseAnalyticsEvent(ev, {
      clientType: "daemon",
      platform: "linux",
      appVersion: "27.1.101",
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe("daemon.model_discovery");
    expect(parsed?.surface).toBe("discover_models");
    expect(parsed?.errorCode).not.toMatch(/sk-|bearer|\/users\/|\/home\//i);
  }
}

describe("LocalMachineService model discovery error propagation & telemetry", () => {
  it("propagates timeout without poisoning 5m cache or runtime health and lets immediate retry succeed", async () => {
    let clock = 1_000;
    const telemetry: DaemonOpEvent[] = [];
    const discoverModels = vi.fn()
      .mockImplementationOnce(async () => {
        clock += 12_000;
        return {
          status: "healthy" as const,
          version: "1.18.35",
          capabilities: {} as never,
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "timeout" as const,
            code: "opencode_model_probe_timeout",
            message: "Model discovery timed out; retry the request.",
          },
        };
      })
      .mockImplementationOnce(async () => {
        clock += 800;
        return {
          status: "healthy" as const,
          version: "1.18.35",
          capabilities: {} as never,
          reasoning: {
            updateMode: "unsupported" as const,
            models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
          },
        };
      });

    const svc = new LocalMachineService({
      machineId: "cm_1",
      runtimeReport: [{ id: "opencode", status: "healthy", version: "1.18.35" }],
      discoverModels,
      onOpTelemetry: (ev) => telemetry.push(ev),
      now: () => clock,
    });

    const first = await svc.discoverRuntimeModels("opencode", { refresh: false });
    expect(first).toEqual({ status: "timeout" });
    expect(svc.isRuntimeHealthy("opencode")).toBe(true);
    expect(discoverModels).toHaveBeenCalledTimes(1);

    // Immediate non-refresh retry MUST NOT hit a poisoned 5-minute cache.
    clock += 100;
    const second = await svc.discoverRuntimeModels("opencode", { refresh: false });
    expect(second).toMatchObject({
      status: "ok",
      source: "fresh_discovery",
      runtime: {
        id: "opencode",
        reasoning: { models: [{ id: "openai/gpt-5" }] },
      },
    });
    expect(discoverModels).toHaveBeenCalledTimes(2);

    // Third non-refresh call hits the valid cache and emits ZERO duplicate telemetry.
    clock += 100;
    const third = await svc.discoverRuntimeModels("opencode", { refresh: false });
    expect(third).toMatchObject({ status: "ok", source: "cached_report" });
    expect(discoverModels).toHaveBeenCalledTimes(2);

    expect(telemetry).toEqual([
      {
        kind: "operation",
        name: "daemon.model_discovery",
        surface: "discover_models",
        target: "opencode",
        outcome: "timeout",
        errorCode: "opencode_model_probe_timeout",
        durationMs: 12_000,
      },
      {
        kind: "operation",
        name: "daemon.model_discovery",
        surface: "discover_models",
        target: "opencode",
        outcome: "ok",
        durationMs: 800,
      },
    ]);
    assertValidDaemonWaeEvents(telemetry);
  });

  it(
    "enforces parse_empty Lock 3: error on requiresExplicitModel, non-fatal fallback on default-capable runtimes",
    async () => {
    const telemetry: DaemonOpEvent[] = [];
    const discoverModels = vi.fn(async (runtimeId: string) => ({
      status: "healthy" as const,
      version: "1.0.0",
      capabilities: {} as never,
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "parse_empty" as const,
        code: `${runtimeId.replace(/-/g, "_")}_model_catalog_empty`,
        message: "No models were returned by the runtime.",
      },
    }));

    const svc = new LocalMachineService({
      machineId: "cm_1",
      runtimeReport: [
        { id: "opencode", status: "healthy" },
        { id: "cursor-sdk", status: "healthy" },
        { id: "pi-durable", status: "healthy" },
        { id: "codex-cli", status: "healthy" },
        { id: "cursor", status: "healthy" },
        { id: "pi", status: "healthy" },
      ],
      discoverModels,
      onOpTelemetry: (ev) => telemetry.push(ev),
    });

    for (const explicitId of ["opencode", "cursor-sdk", "pi-durable"]) {
      const res = await svc.discoverRuntimeModels(explicitId);
      expect(res).toEqual({
        status: "error",
        code: `${explicitId.replace(/-/g, "_")}_model_catalog_empty`,
        message: "No models were returned by the runtime.",
      });
      expect(svc.isRuntimeHealthy(explicitId)).toBe(true);
    }

    for (const defaultCapableId of ["codex-cli", "cursor", "pi"]) {
      const res = await svc.discoverRuntimeModels(defaultCapableId);
      expect(res).toMatchObject({ status: "ok", source: "fresh_discovery" });
      expect(svc.isRuntimeHealthy(defaultCapableId)).toBe(true);
    }

    expect(telemetry.map((ev) => [ev.target, ev.outcome, ev.errorCode])).toEqual([
      ["opencode", "error", "opencode_model_catalog_empty"],
      ["cursor-sdk", "error", "cursor_sdk_model_catalog_empty"],
      ["pi-durable", "error", "pi_durable_model_catalog_empty"],
      ["codex-cli", "ok", undefined],
      ["cursor", "ok", undefined],
      ["pi", "ok", undefined],
    ]);
    assertValidDaemonWaeEvents(telemetry);
  });

  it(
    "keeps Claude suggestions usable on degraded --help timeout while skipping 5m cache and emitting telemetry",
    async () => {
    const telemetry: DaemonOpEvent[] = [];
    const discoverModels = vi.fn().mockResolvedValue({
      status: "healthy" as const,
      version: "2.1.220",
      capabilities: {} as never,
      reasoning: CLAUDE_SUGGESTED_MODELS,
      modelDiscoveryError: {
        reason: "timeout" as const,
        code: "claude_effort_probe_timeout",
        message: "Model discovery timed out; retry the request.",
      },
    });

    const svc = new LocalMachineService({
      machineId: "cm_1",
      runtimeReport: [{ id: "claude", status: "healthy" }],
      discoverModels,
      onOpTelemetry: (ev) => telemetry.push(ev),
    });

    const first = await svc.discoverRuntimeModels("claude");
    expect(first).toMatchObject({
      status: "ok",
      source: "fresh_discovery",
      runtime: { reasoning: CLAUDE_SUGGESTED_MODELS },
    });
    // Degraded probe must not poison cache so next call can recover --effort.
    const second = await svc.discoverRuntimeModels("claude");
    expect(second).toMatchObject({ status: "ok", source: "fresh_discovery" });
    expect(discoverModels).toHaveBeenCalledTimes(2);
    expect(telemetry).toHaveLength(2);
    expect(telemetry[0]).toMatchObject({
      name: "daemon.model_discovery",
      target: "claude",
      outcome: "timeout",
      errorCode: "claude_effort_probe_timeout",
    });
    assertValidDaemonWaeEvents(telemetry);
  });

  it(
    "emits telemetry once for deduped callers, handles unhealthy/thrown/deadline, and absorbs sink errors",
    async () => {
    vi.useFakeTimers();
    try {
      const telemetry: DaemonOpEvent[] = [];
      let resolveShared!: (value: unknown) => void;
      const discoverModels = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveShared = resolve; }))
        .mockResolvedValueOnce({
          status: "unhealthy" as const,
          error: { category: "runtime_unavailable", code: "sdk_probe_timeout", message: "timed out", retryable: true },
          capabilities: {} as never,
        })
        .mockRejectedValueOnce(new Error("boom"))
        .mockImplementationOnce(() => new Promise(() => {}));

      const svc = new LocalMachineService({
        machineId: "cm_1",
        runtimeReport: [
          { id: "opencode", status: "healthy" },
          { id: "cursor-sdk", status: "healthy" },
          { id: "codex-cli", status: "healthy" },
        ],
        discoverModels,
        discoveryTimeoutMs: 500,
        onOpTelemetry: (ev) => telemetry.push(ev),
      });

      const p1 = svc.discoverRuntimeModels("opencode", { refresh: true });
      const p2 = svc.discoverRuntimeModels("opencode", { refresh: true });
      await Promise.resolve();
      resolveShared({
        status: "healthy",
        capabilities: {},
        reasoning: undefined,
        modelDiscoveryError: {
          reason: "exit_nonzero",
          code: "opencode_model_probe_exit_nonzero",
          message: "Model discovery command exited with an error.",
        },
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({
        status: "error",
        code: "opencode_model_probe_exit_nonzero",
        message: "Model discovery command exited with an error.",
      });
      expect(r2).toEqual(r1);
      expect(telemetry).toHaveLength(1);

      const unhealthyTimeout = await svc.discoverRuntimeModels("cursor-sdk");
      expect(unhealthyTimeout).toEqual({
        status: "error",
        code: "sdk_probe_timeout",
        message: "timed out",
      });
      expect(svc.isRuntimeHealthy("cursor-sdk")).toBe(true);

      await expect(svc.discoverRuntimeModels("codex-cli")).rejects.toThrow("boom");

      const deadlinePromise = svc.discoverRuntimeModels("codex-cli");
      await vi.advanceTimersByTimeAsync(500);
      await expect(deadlinePromise).resolves.toEqual({ status: "timeout" });

      expect(telemetry.map((ev) => [ev.target, ev.outcome, ev.errorCode])).toEqual([
        ["opencode", "error", "opencode_model_probe_exit_nonzero"],
        ["cursor-sdk", "timeout", "sdk_probe_timeout"],
        ["codex-cli", "error", "probe_threw"],
        ["codex-cli", "timeout", "discovery_deadline_timeout"],
      ]);
      assertValidDaemonWaeEvents(telemetry);

      // Throwing telemetry sink never disrupts model discovery.
      const noisySvc = new LocalMachineService({
        machineId: "cm_1",
        runtimeReport: [{ id: "opencode", status: "healthy" }],
        discoverModels: async () => ({
          status: "healthy",
          capabilities: {} as never,
          reasoning: {
            updateMode: "unsupported",
            models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
          },
        }),
        onOpTelemetry: () => { throw new Error("telemetry sink down"); },
      });
      await expect(noisySvc.discoverRuntimeModels("opencode")).resolves.toMatchObject({
        status: "ok",
        source: "fresh_discovery",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

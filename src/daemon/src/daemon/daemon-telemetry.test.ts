import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
  type BuiltinBackendId,
  type ProviderQuotaObservation,
} from "@alook/agent-driver/host";
import { createLogger } from "../logger.js";
import { createDaemonTelemetry } from "./daemon-telemetry.js";

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTelemetry(options: {
  providerQuotaReader: ((backend: BuiltinBackendId) => Promise<ProviderQuotaObservation | null>) & {
    clearAuthBackoff?: (backend?: BuiltinBackendId) => void;
  };
  runtimeIds?: BuiltinBackendId[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-"));
  dirs.push(dir);
  const sendReady = vi.fn();
  const telemetry = createDaemonTelemetry({
    opts: {
      providerQuotaReader: options.providerQuotaReader,
      runtimeReport: (options.runtimeIds ?? ["agy", "claude"]).map((id) => ({ id, status: "healthy" as const })),
    },
    workingDirectoryBase: dir,
    log: createLogger({ header: "test-telemetry" }),
    isStopping: () => false,
    getManager: () => null,
    getChannel: () => ({ sendReady } as never),
    getRouter: () => ({ buildReady: () => ({ type: "ready" }) } as never),
  });
  return { telemetry, sendReady };
}

describe("daemon-telemetry quota auth-failure backoff", () => {
  it("pauses 5-minute quota polling on unauthorized until cooldown expires or a successful turn occurs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };

    const clearAuthBackoff = vi.fn();
    let agyState: ProviderQuotaObservation = unauth;
    const reader = Object.assign(
      vi.fn(async (backend: BuiltinBackendId) => (backend === "agy" ? agyState : available)),
      { clearAuthBackoff },
    );

    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy", "claude"] });
    telemetry.startQuotaRefreshTimer();

    try {
      // Initial poll hits unauthorized for agy and available for claude.
      telemetry.refreshMachineQuotas();
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);
      expect(reader.mock.calls.filter(([b]) => b === "claude")).toHaveLength(1);

      // 5 consecutive 5-minute ticks (25m total) must NOT re-poll agy, while claude continues normally.
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(300_000);
      }
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);
      expect(reader.mock.calls.filter(([b]) => b === "claude")).toHaveLength(6);

      // Explicit refreshMachineQuota (e.g. WS reconnect or failed-turn idle) stays paused during cooldown.
      telemetry.refreshMachineQuota("agy");
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);

      // At 30m cooldown expiry, agy retries once; still unauthorized -> escalates to 60m cooldown.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(2);

      // Another 30m (6 ticks) must stay paused under the 60m step-2 cooldown.
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(300_000);
      }
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(2);

      // A successful turn clears the auth pause and reader backoff immediately.
      agyState = available;
      telemetry.observeSuccessfulTurn("agy");
      expect(clearAuthBackoff).toHaveBeenCalledWith("agy");

      telemetry.refreshMachineQuota("agy");
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(3);
      expect(telemetry.providerQuotaSnapshots()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentBackendId: "agy",
            observation: expect.objectContaining({ status: "available" }),
          }),
        ]),
      );

      // Subsequent 5-minute ticks resume normal polling for agy.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(4);
    } finally {
      telemetry.stopQuotaRefreshTimer();
    }
  });

  it("pauses polling when a live session emits unauthorized rate_limits and resumes after a non-unauthorized observation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const clearAuthBackoff = vi.fn();
    const reader = Object.assign(vi.fn(async () => available), { clearAuthBackoff });
    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy"] });

    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: unauth });
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // Still paused right before 30m expires.
    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0] - 1);
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // A healthy live-session observation clears the pause and reader backoff.
    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: available });
    expect(clearAuthBackoff).toHaveBeenCalledWith("agy");
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale in-flight unauthorized probe that started before a successful turn", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    let resolveInFlight!: (value: ProviderQuotaObservation | null) => void;
    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const reader = vi.fn()
      .mockReturnValueOnce(new Promise<ProviderQuotaObservation | null>((resolve) => { resolveInFlight = resolve; }))
      .mockResolvedValueOnce(available);
    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy"] });

    telemetry.refreshMachineQuota("agy");
    telemetry.observeSuccessfulTurn("agy");
    resolveInFlight(unauth);
    await vi.advanceTimersByTimeAsync(0);

    // Must not stay paused because the successful turn happened after the probe started.
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(2);
  });
});

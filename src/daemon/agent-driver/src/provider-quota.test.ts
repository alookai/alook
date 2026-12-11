import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderQuotaObservation } from "./contract.js";
import {
  createBuiltinProviderQuotaReader,
  readBuiltinProviderQuota,
  supportsBuiltinQuotaPolling,
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
} from "./provider-quota.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("readBuiltinProviderQuota", () => {
  it("maps Claude OAuth usage without exposing credentials in the observation", async () => {
    expect(supportsBuiltinQuotaPolling("claude")).toBe(true);
    expect(supportsBuiltinQuotaPolling("agy")).toBe(true);
    const fetchUsage = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer local-secret-token");
      return Response.json({
        five_hour: { utilization: 82, resets_at: "2026-08-29T05:00:00Z" },
        seven_day: { utilization: 41, resets_at: "2026-09-01T00:00:00Z" },
        seven_day_sonnet: { utilization: 12, resets_at: "2026-09-01T00:00:00Z" },
      });
    });
    const result = await readBuiltinProviderQuota("claude", {
      platform: "linux",
      env: {},
      readCredentialsFile: async () => JSON.stringify({
        claudeAiOauth: { accessToken: "local-secret-token", subscriptionType: "max" },
      }),
      fetchUsage: fetchUsage as typeof fetch,
    });
    expect(result).toMatchObject({
      status: "available",
      planName: "Max",
      freshForSeconds: 300,
      limits: [
        { bucket: { limitId: "five_hour", window: { durationSeconds: 18_000 } }, usedPercent: 82 },
        { bucket: { limitId: "seven_day", window: { durationSeconds: 604_800 } }, usedPercent: 41 },
        { bucket: { limitId: "seven_day_sonnet", model: { id: "claude-sonnet" } }, usedPercent: 12 },
      ],
    });
    expect(result?.sourceEpoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(JSON.stringify(result)).not.toContain("local-secret-token");
  });

  it("returns unsupported for custom Claude providers and non-quota backends", async () => {
    for (const backend of [undefined, "opencode", "antigravity", "toString", "__proto__"]) {
      expect(supportsBuiltinQuotaPolling(backend)).toBe(false);
    }
    const readCredentialsFile = vi.fn(async () => "");
    await expect(readBuiltinProviderQuota("claude", {
      platform: "linux",
      env: { ANTHROPIC_API_KEY: "custom" },
      readCredentialsFile,
    })).resolves.toBeNull();
    await expect(readBuiltinProviderQuota("opencode")).resolves.toBeNull();
    expect(readCredentialsFile).not.toHaveBeenCalled();
  });

  it("changes the opaque source epoch when the local OAuth source changes", async () => {
    let token = "first-token";
    const options = {
      platform: "linux" as const,
      env: {},
      readCredentialsFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      fetchUsage: (async () => Response.json({
        five_hour: { utilization: 1, resets_at: "2026-08-29T05:00:00Z" },
      })) as typeof fetch,
    };
    const first = await readBuiltinProviderQuota("claude", options);
    token = "second-token";
    const second = await readBuiltinProviderQuota("claude", options);
    expect(first?.sourceEpoch).not.toBe(second?.sourceEpoch);
  });

  it("coalesces concurrent agy reads and uses 240s success / 20s failure cache TTLs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    let resolveInFlight!: (value: ProviderQuotaObservation | null) => void;
    const inFlight = new Promise<ProviderQuotaObservation | null>((resolve) => {
      resolveInFlight = resolve;
    });
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const failed: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "A".repeat(22),
      code: "network",
      retryable: true,
    };

    const agyReader = vi.fn()
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader });

    const p1 = readQuota("agy");
    const p2 = readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(1);
    resolveInFlight(available);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(available);
    expect(r2).toEqual(available);

    vi.advanceTimersByTime(120_000);
    const cachedSuccess = await readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(1);
    expect(cachedSuccess).toMatchObject({ status: "available", freshForSeconds: 180 });

    vi.advanceTimersByTime(120_001);
    const failResult = await readQuota("agy");
    expect(agyReader).toHaveBeenCalledTimes(2);
    expect(failResult).toEqual(failed);

    vi.advanceTimersByTime(19_000);
    await expect(readQuota("agy")).resolves.toEqual(failed);
    expect(agyReader).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1_001);
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(3);
  });

  it("backs off unauthorized reads on escalating cooldowns per backend and resets on clearAuthBackoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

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

    const agyReader = vi.fn()
      .mockResolvedValueOnce(unauth)
      .mockResolvedValueOnce(unauth)
      .mockResolvedValueOnce(available);
    const claudeReader = vi.fn().mockResolvedValue(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader, claude: claudeReader });

    // First unauthorized arms step 1 cooldown (30m).
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(1);

    // Repeated 5-min ticks stay cached and do not invoke agy again; claude is unaffected.
    vi.advanceTimersByTime(5 * 60_000);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    await expect(readQuota("claude")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(1);
    expect(claudeReader).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0] - 5 * 60_000 - 1);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(1);

    // After first cooldown elapses, second unauthorized escalates to step 2 (60m).
    vi.advanceTimersByTime(2);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0]);
    await expect(readQuota("agy")).resolves.toEqual(unauth);
    expect(agyReader).toHaveBeenCalledTimes(2);

    // Clearing auth backoff (e.g. after a successful turn) forces an immediate re-probe
    // without disturbing healthy caches of other backends.
    readQuota.clearAuthBackoff("agy");
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(3);
  });

  it("does not re-arm auth backoff when clearAuthBackoff runs while an unauthorized probe is in flight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    let resolveFirst!: (value: ProviderQuotaObservation | null) => void;
    const inFlight = new Promise<ProviderQuotaObservation | null>((resolve) => {
      resolveFirst = resolve;
    });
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
    const agyReader = vi.fn()
      .mockReturnValueOnce(inFlight)
      .mockResolvedValueOnce(available);
    const readQuota = createBuiltinProviderQuotaReader({ agy: agyReader });

    const pending = readQuota("agy");
    readQuota.clearAuthBackoff("agy");
    resolveFirst(unauth);
    await expect(pending).resolves.toEqual(unauth);

    // Next read must re-probe immediately rather than sitting in 30m backoff.
    await expect(readQuota("agy")).resolves.toEqual(available);
    expect(agyReader).toHaveBeenCalledTimes(2);
  });
});

import { describe, expect, it } from "vitest"
import {
  DAILY_TOKEN_USAGE_MAX_BREAKDOWNS,
  DailyUsageSnapshotSchema,
  providerQuotaCapability,
  ProviderQuotaObservationSchema,
  ProviderQuotaSnapshotSchema,
  tokenUsageCapability,
} from "./provider-telemetry"

function quotaLimit() {
  return {
    bucket: {
      limitId: "primary",
      product: { kind: "reported" as const, id: "codex", displayName: "Codex" },
      model: { kind: "reported" as const, id: "gpt-5.3-codex-spark" },
      window: { kind: "rolling" as const, durationSeconds: 18_000, displayName: "5 hour usage limit" },
    },
    usedPercent: 42.5,
    resetsAt: "2026-08-29T01:00:00.000Z",
  }
}

describe("provider telemetry schemas", () => {
  it.each(["claude", "codex-app", "codex-cli", "grok", "cursor", "cursor-sdk", "copilot", "qoder", "agy"])("accepts %s quota identity", (agentBackendId) => {
    expect(ProviderQuotaSnapshotSchema.safeParse({ agentBackendId, observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unauthorized", retryable: false } }).success).toBe(true)
  })

  it("supports agy quota and token usage while keeping legacy antigravity and codex unsupported", () => {
    expect(providerQuotaCapability("agy")).toBe("supported")
    expect(providerQuotaCapability("devin")).toBe("unsupported")
    expect(tokenUsageCapability("devin")).toBe("unsupported")
    expect(providerQuotaCapability("antigravity")).toBe("unsupported")
    expect(providerQuotaCapability("codex")).toBe("unsupported")
    expect(tokenUsageCapability("agy")).toBe("supported")
    expect(tokenUsageCapability("codex")).toBe("unknown")
    expect(ProviderQuotaSnapshotSchema.safeParse({ agentBackendId: "agy", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } }).success).toBe(true)
    expect(ProviderQuotaSnapshotSchema.safeParse({ agentBackendId: "antigravity", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } }).success).toBe(false)
    expect(ProviderQuotaSnapshotSchema.safeParse({ agentBackendId: "codex", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } }).success).toBe(false)
  })

  it("accepts exact zero and unavailable usage without conflating them", () => {
    expect(DailyUsageSnapshotSchema.parse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: {
        input: 0,
        output: 0,
        cache: null,
      },
    })).toEqual(expect.objectContaining({
      metrics: {
        input: 0,
        output: 0,
        cache: null,
      },
    }))
  })

  it("rejects unsafe token values", () => {
    const base = {
      botId: "bot_1",
      day: "2026-08-29",
      metrics: {
        input: Number.MAX_SAFE_INTEGER + 1,
        output: null,
        cache: null,
      },
    }
    expect(DailyUsageSnapshotSchema.safeParse(base).success).toBe(false)
  })

  it("accepts backend/model usage breakdowns and rejects duplicates or invalid models", () => {
    const parsed = DailyUsageSnapshotSchema.parse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: 300, output: 120, cache: 50 },
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 200, output: 80, cache: 50 } },
        { backendId: "codex", model: null, metrics: { input: 100, output: 40, cache: null } },
      ],
    })
    expect(parsed.breakdowns).toHaveLength(2)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: 200, output: 80, cache: 0 },
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 100, output: 40, cache: 0 } },
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 100, output: 40, cache: 0 } },
      ],
    }).success).toBe(false)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: 100, output: 40, cache: 0 },
      breakdowns: [
        { backendId: "claude", model: "has whitespace", metrics: { input: 100, output: 40, cache: 0 } },
      ],
    }).success).toBe(false)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: 100, output: 40, cache: 0 },
      breakdowns: Array.from({ length: DAILY_TOKEN_USAGE_MAX_BREAKDOWNS + 1 }, (_, index) => ({
        backendId: "claude",
        model: `model-${index}`,
        metrics: { input: 1, output: 1, cache: 0 },
      })),
    }).success).toBe(false)
  })

  it("accepts the Spark two-window fixture as two distinct bucket identities", () => {
    const primary = quotaLimit()
    const weekly = {
      ...quotaLimit(),
      bucket: {
        ...quotaLimit().bucket,
        limitId: "secondary",
        window: { kind: "calendar" as const, period: "week" as const, displayName: "Weekly usage limit" },
      },
    }
    expect(ProviderQuotaObservationSchema.safeParse({
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [primary, weekly],
    }).success).toBe(true)
  })

  it("accepts a reported plan without inventing quota limits, but rejects an empty success", () => {
    const value = { status: "available", sourceEpoch: "A".repeat(22), freshForSeconds: 300, limits: [] };
    expect(ProviderQuotaObservationSchema.safeParse({ ...value, planName: "Enterprise" }).success).toBe(true);
    expect(ProviderQuotaObservationSchema.safeParse(value).success).toBe(false);
    expect(ProviderQuotaSnapshotSchema.safeParse({ agentBackendId: "future-unknown", observation: { ...value, planName: "Unknown" } }).success).toBe(false);
  })

  it("validates uncapped non-negative safe-integer activeMs on daily snapshots and breakdowns", () => {
    const thirtySixHoursMs = 36 * 60 * 60 * 1000
    const parsed = DailyUsageSnapshotSchema.parse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: thirtySixHoursMs },
      breakdowns: [
        { backendId: "cursor", model: null, metrics: { input: null, output: null, cache: null, activeMs: thirtySixHoursMs } },
      ],
    })
    expect(parsed.metrics.activeMs).toBe(thirtySixHoursMs)
    expect(parsed.breakdowns?.[0]?.metrics.activeMs).toBe(thirtySixHoursMs)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: 0 },
    }).success).toBe(true)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: Number.MAX_SAFE_INTEGER },
    }).success).toBe(true)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: -1 },
    }).success).toBe(false)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: 1.5 },
    }).success).toBe(false)

    expect(DailyUsageSnapshotSchema.safeParse({
      botId: "bot_1",
      day: "2026-08-29",
      metrics: { input: null, output: null, cache: null, activeMs: 120_000 },
      breakdowns: [
        { backendId: "cursor", model: null, metrics: { input: null, output: null, cache: null, activeMs: -5 } },
      ],
    }).success).toBe(false)
  })

  it("rejects duplicate identities, out-of-range percentages, and labels over 64 UTF-8 bytes", () => {
    const duplicate = quotaLimit()
    expect(ProviderQuotaObservationSchema.safeParse({
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [duplicate, { ...duplicate, usedPercent: 12 }],
    }).success).toBe(false)
    expect(ProviderQuotaObservationSchema.safeParse({
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [{ ...quotaLimit(), usedPercent: 101 }],
    }).success).toBe(false)
    expect(ProviderQuotaObservationSchema.safeParse({
      status: "available",
      sourceEpoch: "A".repeat(22),
      planName: "🙂".repeat(17),
      freshForSeconds: 300,
      limits: [quotaLimit()],
    }).success).toBe(false)
  })
})

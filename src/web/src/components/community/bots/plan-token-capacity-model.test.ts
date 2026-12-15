import { describe, expect, it } from "vitest"
import { estimateBreakdownCostUsd, type DailyQuotaHistoryEntry, type QuotaLimit } from "@alook/shared"
import type { BotSummary, BotUsageDay } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"
import type { BotMachineGroup } from "./bot-list-types"
import {
  canonicalPlanFamily,
  estimatePlanTokenCapacities,
  MIN_DAILY_DELTA_PCT,
  MIN_QUOTA_DELTA_PCT,
} from "./plan-token-capacity-model"

function rollingLimit(
  limitId: string,
  displayName: string,
  durationSeconds: number,
  usedPercent: number,
  resetsAt?: string,
  productId = "claude",
): QuotaLimit {
  return {
    bucket: {
      limitId,
      product: { kind: "reported", id: productId, displayName: productId },
      model: { kind: "not_applicable" },
      window: { kind: "rolling", durationSeconds, displayName },
    },
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function providerWeeklyLimit(usedPercent: number, resetsAt?: string): QuotaLimit {
  return {
    bucket: {
      limitId: "gemini-weekly",
      product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
      model: { kind: "reported", id: "Gemini Models" },
      window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
    },
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function makeBot(id: string, machineId: string, runtime: string, days: BotUsageDay[]): BotSummary {
  return {
    id,
    name: id,
    description: "",
    image: null,
    avatarVersion: 0,
    machineId,
    runtime,
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    usage: { capability: "supported", days },
  }
}

function makeGroup(
  machineId: string,
  quota: MachineBackendQuota[],
  bots: BotSummary[],
): BotMachineGroup {
  return {
    machineId,
    machine: { id: machineId, displayName: machineId, quota } as unknown as MachineSummary,
    bots,
  }
}

function pricedDay(
  day: string,
  backendId: string,
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = 0,
  period: BotUsageDay["period"] = "closed",
): BotUsageDay {
  const cache = cacheRead + cacheWrite
  return {
    day,
    period,
    metrics: { input, output, cache },
    breakdowns: [
      {
        backendId,
        model,
        metrics: { input, output, cache, cacheRead, cacheWrite },
      },
    ],
  }
}

function unpricedDay(
  day: string,
  input: number | null,
  output: number | null,
  cache: number | null,
  period: BotUsageDay["period"] = "closed",
): BotUsageDay {
  return {
    day,
    period,
    metrics: { input, output, cache },
  }
}

describe("plan-token-capacity-model", () => {
  it("normalizes canonical plan families for codex, cursor, and antigravity", () => {
    expect(canonicalPlanFamily("codex")).toBe("codex")
    expect(canonicalPlanFamily("codex-cli")).toBe("codex")
    expect(canonicalPlanFamily("codex-app")).toBe("codex")
    expect(canonicalPlanFamily("cursor")).toBe("cursor")
    expect(canonicalPlanFamily("cursor-sdk")).toBe("cursor")
    expect(canonicalPlanFamily("antigravity")).toBe("agy")
    expect(canonicalPlanFamily("agy")).toBe("agy")
    expect(canonicalPlanFamily("claude")).toBe("claude")
  })

  it("computes weighted average USD and per-day implied USD from consecutive daily quota deltas", () => {
    // claude-sonnet-4-5: $3/M in, $15/M out, $0.30/M cacheRead, $3.75/M cacheWrite
    // Day 2: 3M in ($9) + 0.6M out ($9) + 24M read ($7.2) + 2.4M write ($9) = $34.20 / 15% = $228
    // Day 3: 2M in ($6) + 0.4M out ($6) + 16M read ($4.8) + 1.6M write ($6) = $22.80 / 10% = $228
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 5_000_000, 1_000_000, 40_000_000, 4_000_000),
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 3_000_000, 600_000, 24_000_000, 2_400_000),
      pricedDay("2026-08-03", "claude", "claude-sonnet-4-5", 2_000_000, 400_000, 16_000_000, 1_600_000, "in_progress"),
    ]
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const resetsJitter = "2026-08-08T10:25:00.000Z"
    const history: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T22:00:00.000Z", limits: [rollingLimit("5h", "5-hour", 18_000, 80), rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt)] },
      { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T22:00:00.000Z", limits: [rollingLimit("5h", "5-hour", 18_000, 40), rollingLimit("weekly", "Weekly limit", 604_800, 25, resetsJitter)] },
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-03T19:00:00.000Z", planName: "Max", limits: [rollingLimit("5h", "5-hour", 18_000, 20), rollingLimit("weekly", "Weekly limit", 604_800, 35, resetsAt)] },
      dailyHistory: history,
    }

    const result = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(result).toHaveLength(1)
    const est = result[0]!
    expect(est.status).toBe("ready")
    expect(est.planName).toBe("Max")
    expect(est.windowLabel).toBe("Weekly limit")
    expect(est.machineLabel).toBeNull()
    expect(est.costCoverage).toBe("full")
    expect(est.estimatedUsdPerFullPlan).toBeCloseTo(228, 6)
    expect(est.totalMatchedUsd).toBeCloseTo(57, 6)
    expect(est.totalQuotaDeltaPct).toBe(25)
    expect(est.matchedDays).toBe(2)
    expect(est.latestIsToday).toBe(true)
    expect(est.dailyPoints).toEqual([
      { day: "2026-08-01", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-08-02", quotaDeltaPct: 15, spentUsd: expect.closeTo(34.2, 6), estimatedUsdPerFullPlan: expect.closeTo(228, 6), costCoverage: "full" },
      { day: "2026-08-03", quotaDeltaPct: 10, spentUsd: expect.closeTo(22.8, 6), estimatedUsdPerFullPlan: expect.closeTo(228, 6), costCoverage: "full" },
    ])
  })

  it("excludes unpriced days from dailyPoints and weighted USD average so they never dilute dollars", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    // Day 2 priced: 2M in ($6) + 1M out ($15) = $21 / 10% = $210
    // Day 3 unpriced (no breakdown / unknown model): +10% quota -> MUST NOT dilute $210 down to $105
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 1_000_000, 0, 0),
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 2_000_000, 1_000_000, 0),
      unpricedDay("2026-08-03", 5_000_000, 1_000_000, 10_000_000, "in_progress"),
    ]
    const history: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T21:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt)] },
      { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T21:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt)] },
      { day: "2026-08-03", planName: "Max", observedAt: "2026-08-03T21:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 30, resetsAt)] },
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-03T21:00:00.000Z", planName: "Max", limits: history[2]!.limits },
      dailyHistory: history,
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.matchedDays).toBe(1)
    expect(est!.totalQuotaDeltaPct).toBe(10)
    expect(est!.estimatedUsdPerFullPlan).toBeCloseTo(210, 6)
    expect(est!.costCoverage).toBe("full")
    expect(est!.dailyPoints[1]!.estimatedUsdPerFullPlan).toBeCloseTo(210, 6)
    expect(est!.dailyPoints[2]).toEqual({
      day: "2026-08-03",
      quotaDeltaPct: null,
      spentUsd: null,
      estimatedUsdPerFullPlan: null,
      costCoverage: "none",
    })
  })

  it("skips mid-week account switch days (resetsAt jump, usedPercent drop, or planName change) while keeping valid days before and after", () => {
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 1_000_000, 0, 0),
      // Valid day before switch: +10%, $24 -> $240
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 3_000_000, 1_000_000, 0),
      // Day 3: switched account (different resetsAt) -> skipped
      pricedDay("2026-08-03", "claude", "claude-sonnet-4-5", 1_000_000, 0, 0),
      // Valid day on second account: +20%, $48 -> $240
      pricedDay("2026-08-04", "claude", "claude-sonnet-4-5", 6_000_000, 2_000_000, 0),
      // Day 5: planName change Pro -> Max -> skipped
      pricedDay("2026-08-05", "claude", "claude-sonnet-4-5", 1_000_000, 0, 0),
      // Day 6: quota reset drop (82% -> 12%) -> skipped
      pricedDay("2026-08-06", "claude", "claude-sonnet-4-5", 1_000_000, 0, 0),
      // Valid day after drop: +10%, $24 -> $240
      pricedDay("2026-08-07", "claude", "claude-sonnet-4-5", 3_000_000, 1_000_000, 0, 0, "in_progress"),
    ]
    const accountAReset = "2026-08-08T09:00:00.000Z"
    const accountBReset = "2026-08-10T15:00:00.000Z"
    const accountCReset = "2026-08-13T09:00:00.000Z"
    const history: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Pro", observedAt: "2026-08-01T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, accountAReset)] },
      { day: "2026-08-02", planName: "Pro", observedAt: "2026-08-02T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, accountAReset)] },
      { day: "2026-08-03", planName: "Pro", observedAt: "2026-08-03T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 55, accountBReset)] },
      { day: "2026-08-04", planName: "Pro", observedAt: "2026-08-04T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 75, accountBReset)] },
      { day: "2026-08-05", planName: "Max", observedAt: "2026-08-05T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 82, accountBReset)] },
      { day: "2026-08-06", planName: "Max", observedAt: "2026-08-06T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 12, accountCReset)] },
      { day: "2026-08-07", planName: "Max", observedAt: "2026-08-07T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 22, accountCReset)] },
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-07T22:00:00.000Z", planName: "Max", limits: history.at(-1)!.limits },
      dailyHistory: history,
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.matchedDays).toBe(3)
    expect(est!.totalQuotaDeltaPct).toBe(40)
    expect(est!.totalMatchedUsd).toBeCloseTo(96, 6)
    expect(est!.estimatedUsdPerFullPlan).toBeCloseTo(240, 6)
    expect(est!.planName).toBe("Max")
    expect(est!.dailyPoints.map((point) => [point.day, point.quotaDeltaPct, point.estimatedUsdPerFullPlan === null ? null : Math.round(point.estimatedUsdPerFullPlan)])).toEqual([
      ["2026-08-01", null, null],
      ["2026-08-02", 10, 240],
      ["2026-08-03", null, null],
      ["2026-08-04", 20, 240],
      ["2026-08-05", null, null],
      ["2026-08-06", null, null],
      ["2026-08-07", 10, 240],
    ])
  })

  it("filters sub-1% noise, non-consecutive gaps, and zero-usage days, and works when resetsAt is omitted", () => {
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "agy", "gemini-2.5-pro", 1_000_000, 500_000, 0),
      // Day 2: +0.6% noise (< 1%) -> skipped
      pricedDay("2026-08-02", "agy", "gemini-2.5-pro", 500_000, 100_000, 0),
      // Day 3: +10% -> valid
      pricedDay("2026-08-03", "agy", "gemini-2.5-pro", 2_000_000, 500_000, 0),
      // Day 4: +10% quota, but 0 usage -> skipped
      unpricedDay("2026-08-04", 0, 0, 0),
      // Day 5: missing quota snapshot -> Day 6 is non-consecutive with Day 4 -> skipped
      pricedDay("2026-08-05", "agy", "gemini-2.5-pro", 2_000_000, 500_000, 0),
      pricedDay("2026-08-06", "agy", "gemini-2.5-pro", 2_000_000, 500_000, 0),
      // Day 7: consecutive with Day 6 (+10%) -> valid
      pricedDay("2026-08-07", "agy", "gemini-2.5-pro", 2_000_000, 500_000, 0, 0, "in_progress"),
    ]
    const expectedDayUsd = estimateBreakdownCostUsd(days[2]!.breakdowns![0]!)!.usd
    const history: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", observedAt: "2026-08-01T20:00:00.000Z", limits: [providerWeeklyLimit(10)] },
      { day: "2026-08-02", observedAt: "2026-08-02T20:00:00.000Z", limits: [providerWeeklyLimit(10 + MIN_DAILY_DELTA_PCT - 0.4)] },
      { day: "2026-08-03", observedAt: "2026-08-03T20:00:00.000Z", limits: [providerWeeklyLimit(20.6)] },
      { day: "2026-08-04", observedAt: "2026-08-04T20:00:00.000Z", limits: [providerWeeklyLimit(30.6)] },
      { day: "2026-08-06", observedAt: "2026-08-06T20:00:00.000Z", limits: [providerWeeklyLimit(40.6)] },
      { day: "2026-08-07", observedAt: "2026-08-07T20:00:00.000Z", limits: [providerWeeklyLimit(50.6)] },
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "agy" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-07T20:00:00.000Z", limits: [providerWeeklyLimit(50.6)] },
      dailyHistory: history,
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "agy", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.windowLabel).toBe("Weekly limit")
    expect(est!.matchedDays).toBe(2)
    expect(est!.totalQuotaDeltaPct).toBe(20)
    expect(est!.estimatedUsdPerFullPlan).toBeCloseTo(expectedDayUsd * 10, 6)
    expect(est!.dailyPoints.map((point) => [point.day, point.quotaDeltaPct])).toEqual([
      ["2026-08-01", null],
      ["2026-08-02", null],
      ["2026-08-03", 10],
      ["2026-08-04", null],
      ["2026-08-05", null],
      ["2026-08-06", null],
      ["2026-08-07", 10],
    ])
  })

  it("enforces the 5% minimum quota delta guardrail and reports collecting state honestly", () => {
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 500_000, 100_000, 2_000_000),
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 500_000, 100_000, 2_000_000, 0, "in_progress"),
    ]
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-02T18:00:00.000Z", planName: "Pro", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 1.5 + MIN_QUOTA_DELTA_PCT - 2, resetsAt)] },
      dailyHistory: [
        { day: "2026-08-01", planName: "Pro", observedAt: "2026-08-01T18:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 1.5, resetsAt)] },
        { day: "2026-08-02", planName: "Pro", observedAt: "2026-08-02T18:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 4.5, resetsAt)] },
      ],
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("collecting")
    expect(est!.estimatedUsdPerFullPlan).toBeNull()
    expect(est!.costCoverage).toBe("none")
    expect(est!.totalQuotaDeltaPct).toBe(3)
    expect(est!.matchedDays).toBe(1)
  })

  it("reports ready with costCoverage none when quota delta >= 5% but all recorded usage is unpriced", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      unpricedDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      unpricedDay("2026-08-02", 2_000_000, 400_000, 7_600_000, "in_progress"),
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Max", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt)] },
      dailyHistory: [
        { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt)] },
        { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt)] },
      ],
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.costCoverage).toBe("none")
    expect(est!.estimatedUsdPerFullPlan).toBeNull()
    expect(est!.matchedDays).toBe(0)
    expect(est!.dailyPoints.every((point) => point.estimatedUsdPerFullPlan === null)).toBe(true)
  })

  it("pairs codex-cli and codex-app spend into one deduplicated codex plan per machine and isolates separate machines", () => {
    const resetsAt = "2026-08-08T00:00:00.000Z"
    const m1Days: BotUsageDay[] = [
      pricedDay("2026-08-01", "codex-cli", "gpt-5.3-codex", 1_000_000, 200_000, 3_800_000),
      {
        day: "2026-08-02",
        period: "in_progress",
        metrics: { input: 2_000_000, output: 500_000, cache: 7_500_000 },
        breakdowns: [
          { backendId: "codex-cli", model: "gpt-5.3-codex", metrics: { input: 1_000_000, output: 250_000, cache: 3_750_000, cacheRead: 3_750_000 } },
          { backendId: "codex-app", model: "gpt-5.3-codex", metrics: { input: 1_000_000, output: 250_000, cache: 3_750_000, cacheRead: 3_750_000 } },
        ],
      },
    ]
    const m2Days: BotUsageDay[] = [
      pricedDay("2026-08-01", "codex-cli", "gpt-5.3-codex", 1_000_000, 200_000, 3_800_000),
      pricedDay("2026-08-02", "codex-cli", "gpt-5.3-codex", 4_000_000, 1_000_000, 15_000_000, 0, "in_progress"),
    ]
    const m1History: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Plus", observedAt: "2026-08-01T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt, "codex")] },
      { day: "2026-08-02", planName: "Plus", observedAt: "2026-08-02T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt, "codex")] },
    ]
    const m2History: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Pro", observedAt: "2026-08-01T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt, "codex")] },
      { day: "2026-08-02", planName: "Pro", observedAt: "2026-08-02T20:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt, "codex")] },
    ]
    const m1Quotas: MachineBackendQuota[] = [
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "codex-cli" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Plus", limits: m1History[1]!.limits },
        dailyHistory: m1History,
      },
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "codex-app" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Plus", limits: m1History[1]!.limits },
        dailyHistory: m1History,
      },
    ]
    const m2Quotas: MachineBackendQuota[] = [
      {
        scope: { kind: "machine_backend", machineId: "m2", agentBackendId: "codex-cli" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Pro", limits: m2History[1]!.limits },
        dailyHistory: m2History,
      },
    ]
    const names = (id: string) => (id === "m1" ? "MacBook" : "Linux Box")
    const results = estimatePlanTokenCapacities(
      [
        makeGroup("m1", m1Quotas, [makeBot("b1", "m1", "codex-cli", m1Days)]),
        makeGroup("m2", m2Quotas, [makeBot("b2", "m2", "codex-cli", m2Days)]),
      ],
      names,
    )
    expect(results).toHaveLength(2)
    expect(results[0]!.machineId).toBe("m2")
    expect(results[0]!.machineLabel).toBe("Linux Box")
    expect(results[1]!.machineId).toBe("m1")
    expect(results[1]!.machineLabel).toBe("MacBook")
    expect(results[0]!.estimatedUsdPerFullPlan!).toBeCloseTo(results[1]!.estimatedUsdPerFullPlan! * 2, 6)
  })

  it("skips unsupported/error backends and reports partial pricing coverage for monthly calendar plans", () => {
    const monthlyLimit = (usedPercent: number): QuotaLimit => ({
      bucket: {
        limitId: "monthly",
        product: { kind: "reported", id: "copilot", displayName: "GitHub Copilot" },
        model: { kind: "not_applicable" },
        window: { kind: "calendar", period: "month", displayName: "Monthly limit" },
      },
      usedPercent,
      resetsAt: "2026-09-01T00:00:00.000Z",
    })
    const days: BotUsageDay[] = [
      unpricedDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      {
        day: "2026-08-02",
        period: "in_progress",
        metrics: { input: 2_000_000, output: 400_000, cache: 7_600_000 },
        breakdowns: [
          { backendId: "copilot", model: "claude-sonnet-4-5", metrics: { input: 1_000_000, output: 200_000, cache: 3_800_000, cacheRead: 3_800_000 } },
          { backendId: "copilot", model: "unlisted-custom-model", metrics: { input: 1_000_000, output: 200_000, cache: 3_800_000 } },
        ],
      },
    ]
    const quotas: MachineBackendQuota[] = [
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "pi" },
        capability: "unsupported",
        runtimeState: "healthy",
        snapshot: { status: "pending" },
      },
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "grok" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "error", code: "unavailable" },
      },
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "copilot" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-02T18:00:00.000Z", planName: "Pro", limits: [monthlyLimit(35)] },
        dailyHistory: [
          { day: "2026-08-01", planName: "Pro", observedAt: "2026-08-01T18:00:00.000Z", limits: [monthlyLimit(10)] },
          { day: "2026-08-02", planName: "Pro", observedAt: "2026-08-02T18:00:00.000Z", limits: [monthlyLimit(35)] },
        ],
      },
    ]

    const results = estimatePlanTokenCapacities([makeGroup("m1", quotas, [makeBot("b1", "m1", "copilot", days)])], () => "MacBook")
    expect(results).toHaveLength(1)
    expect(results[0]!.backendId).toBe("copilot")
    expect(results[0]!.status).toBe("ready")
    expect(results[0]!.costCoverage).toBe("partial")
    expect(results[0]!.estimatedUsdPerFullPlan).toBeGreaterThan(0)
    expect(results[0]!.dailyPoints[1]!.costCoverage).toBe("partial")
  })

  it("excludes <= 24h limits (5h/daily rolling, calendar day, provider_defined 5-hour/Daily) with or without resetsAt", () => {
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 1_000_000, 200_000, 3_800_000),
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 2_000_000, 400_000, 7_600_000, 0, "in_progress"),
    ]
    const makePair = (
      backendId: string,
      limitDay1: QuotaLimit,
      limitDay2: QuotaLimit,
    ): MachineBackendQuota => ({
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: backendId },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", limits: [limitDay2] },
      dailyHistory: [
        { day: "2026-08-01", observedAt: "2026-08-01T20:00:00.000Z", limits: [limitDay1] },
        { day: "2026-08-02", observedAt: "2026-08-02T20:00:00.000Z", limits: [limitDay2] },
      ],
    })
    const providerLimit = (id: string, displayName: string, usedPercent: number): QuotaLimit => ({
      bucket: {
        limitId: id,
        product: { kind: "reported", id: "custom", displayName: "Custom" },
        model: { kind: "not_applicable" },
        window: { kind: "provider_defined", id, displayName },
      },
      usedPercent,
    })
    const calendarDaily = (usedPercent: number): QuotaLimit => ({
      bucket: {
        limitId: "cal-daily",
        product: { kind: "reported", id: "cursor", displayName: "Cursor" },
        model: { kind: "not_applicable" },
        window: { kind: "calendar", period: "day", displayName: "Daily limit" },
      },
      usedPercent,
    })

    const quotas: MachineBackendQuota[] = [
      makePair("claude", rollingLimit("5h", "5-hour", 18_000, 10, "2026-08-02T01:00:00.000Z", "claude"), rollingLimit("5h", "5-hour", 18_000, 40, "2026-08-03T01:00:00.000Z", "claude")),
      makePair("codex-cli", rollingLimit("5h", "5-hour", 18_000, 10, undefined, "codex"), rollingLimit("5h", "5-hour", 18_000, 40, undefined, "codex")),
      makePair("cursor", calendarDaily(10), calendarDaily(35)),
      makePair("agy", providerLimit("5h_burst", "5-hour burst", 10), providerLimit("5h_burst", "5-hour burst", 50)),
      makePair("copilot", providerLimit("daily", "Daily", 15), providerLimit("daily", "Daily", 45)),
    ]

    expect(
      estimatePlanTokenCapacities([makeGroup("m1", quotas, [makeBot("b1", "m1", "claude", days)])], () => "MacBook"),
    ).toEqual([])
  })

  it("ignores non-finite usedPercent values and floors collecting delta below 5% (4.95% -> 4.9%)", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 1_000_000, 200_000, 3_800_000),
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 1_000_000, 200_000, 3_800_000),
      pricedDay("2026-08-03", "claude", "claude-sonnet-4-5", 1_000_000, 200_000, 3_800_000, 0, "in_progress"),
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: {
        status: "available",
        observedAt: "2026-08-03T18:00:00.000Z",
        planName: "Pro",
        limits: [rollingLimit("weekly", "Weekly limit", 604_800, 14.95, resetsAt)],
      },
      dailyHistory: [
        { day: "2026-08-01", planName: "Pro", observedAt: "2026-08-01T18:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, Number.NaN, resetsAt)] },
        { day: "2026-08-02", planName: "Pro", observedAt: "2026-08-02T18:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt)] },
        { day: "2026-08-03", planName: "Pro", observedAt: "2026-08-03T18:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 14.95, resetsAt)] },
      ],
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("collecting")
    expect(est!.matchedDays).toBe(1)
    expect(est!.totalQuotaDeltaPct).toBe(4.9)
    expect(est!.totalQuotaDeltaPct).toBeLessThan(MIN_QUOTA_DELTA_PCT)
    expect(est!.estimatedUsdPerFullPlan).toBeNull()
  })

  it("ignores stale live snapshots older than or equal to the latest dailyHistory observation", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      pricedDay("2026-08-01", "claude", "claude-sonnet-4-5", 1_000_000, 200_000, 0),
      // Day 2: 2M in ($6) + 1M out ($15) = $21 / 10% = $210
      pricedDay("2026-08-02", "claude", "claude-sonnet-4-5", 2_000_000, 1_000_000, 0),
      pricedDay("2026-08-03", "claude", "claude-sonnet-4-5", 2_000_000, 1_000_000, 0, 0, "in_progress"),
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: {
        status: "stale",
        observedAt: "2026-08-02T12:00:00.000Z",
        planName: "Pro",
        limits: [rollingLimit("weekly", "Weekly limit", 604_800, 90, resetsAt)],
      },
      dailyHistory: [
        { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10, resetsAt)] },
        { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T22:00:00.000Z", limits: [rollingLimit("weekly", "Weekly limit", 604_800, 20, resetsAt)] },
      ],
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.planName).toBe("Max")
    expect(est!.matchedDays).toBe(1)
    expect(est!.totalQuotaDeltaPct).toBe(10)
    expect(est!.estimatedUsdPerFullPlan).toBeCloseTo(210, 6)
  })

  it("caps dailyPoints and weighted-average aggregation to the trailing 30 contiguous calendar days", () => {
    const days: BotUsageDay[] = []
    const history: DailyQuotaHistoryEntry[] = []
    let expectedWindowUsd = 0
    let expectedWindowDeltaPct = 0
    let expectedMatchedDays = 0
    for (let i = 0; i < 35; i += 1) {
      const day = new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10)
      const cycle = Math.floor(i / 7)
      const dayInCycle = i % 7
      const resetsAt = new Date(Date.UTC(2026, 6, 1 + (cycle + 1) * 7, 9)).toISOString()
      // Days before the trailing 30-day window (i < 5) carry a 50M-output ($750) spike
      // so any leak into the 30d summary would visibly skew the weighted average.
      const output = i < 5 ? 50_000_000 : Math.round(1_000_000 + i * 100_000)
      days.push(pricedDay(day, "claude", "claude-sonnet-4-5", 0, output, 0, 0, i === 34 ? "in_progress" : "closed"))
      history.push({
        day,
        planName: "Max",
        observedAt: `${day}T21:00:00.000Z`,
        limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10 + dayInCycle * 10, resetsAt)],
      })
      if (i >= 5 && dayInCycle > 0) {
        expectedWindowUsd += (output / 1_000_000) * 15
        expectedWindowDeltaPct += 10
        expectedMatchedDays += 1
      }
    }
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: history.at(-1)!.observedAt, planName: "Max", limits: history.at(-1)!.limits },
      dailyHistory: history,
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.dailyPoints).toHaveLength(30)
    expect(est!.dailyPoints[0]!.day).toBe(history[5]!.day)
    expect(est!.dailyPoints.at(-1)!.day).toBe(history[34]!.day)
    // First day inside the 30-day window (i = 5) still pairs against i = 4
    expect(est!.dailyPoints[0]!.estimatedUsdPerFullPlan).toBeCloseTo(225, 6)
    expect(est!.dailyPoints.at(-1)!.estimatedUsdPerFullPlan).toBeCloseTo(660, 6)
    expect(est!.dailyPoints[2]!.estimatedUsdPerFullPlan).toBeNull()
    expect(est!.dailyPoints[2]!.quotaDeltaPct).toBeNull()
    expect(est!.matchedDays).toBe(expectedMatchedDays)
    expect(est!.matchedDays).toBe(26)
    expect(est!.totalQuotaDeltaPct).toBe(expectedWindowDeltaPct)
    expect(est!.totalMatchedUsd).toBeCloseTo(expectedWindowUsd, 6)
    expect(est!.estimatedUsdPerFullPlan).toBeCloseTo(expectedWindowUsd / (expectedWindowDeltaPct / 100), 6)
  })

  it("reports costCoverage none and null estimatedUsdPerFullPlan when priced usage only existed before the trailing 30-day window", () => {
    const days: BotUsageDay[] = []
    const history: DailyQuotaHistoryEntry[] = []
    for (let i = 0; i < 35; i += 1) {
      const day = new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10)
      const cycle = Math.floor(i / 7)
      const dayInCycle = i % 7
      const resetsAt = new Date(Date.UTC(2026, 6, 1 + (cycle + 1) * 7, 9)).toISOString()
      days.push(
        i < 5
          ? pricedDay(day, "claude", "claude-sonnet-4-5", 2_000_000, 1_000_000, 0)
          : unpricedDay(day, 2_000_000, 1_000_000, 0, i === 34 ? "in_progress" : "closed"),
      )
      history.push({
        day,
        planName: "Max",
        observedAt: `${day}T21:00:00.000Z`,
        limits: [rollingLimit("weekly", "Weekly limit", 604_800, 10 + dayInCycle * 10, resetsAt)],
      })
    }
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: history.at(-1)!.observedAt, planName: "Max", limits: history.at(-1)!.limits },
      dailyHistory: history,
    }

    const [est] = estimatePlanTokenCapacities([makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])], () => "MacBook")
    expect(est!.status).toBe("ready")
    expect(est!.costCoverage).toBe("none")
    expect(est!.estimatedUsdPerFullPlan).toBeNull()
    expect(est!.totalMatchedUsd).toBe(0)
    expect(est!.matchedDays).toBe(0)
    expect(est!.dailyPoints).toHaveLength(30)
    expect(est!.dailyPoints.every((point) => point.estimatedUsdPerFullPlan === null)).toBe(true)
  })
})

import { describe, expect, it } from "vitest"
import type { DailyQuotaHistoryEntry, QuotaLimit } from "@alook/shared"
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

function usageDay(
  day: string,
  input: number | null,
  output: number | null,
  cache: number | null,
  breakdowns?: BotUsageDay["breakdowns"],
  period: BotUsageDay["period"] = "closed",
): BotUsageDay {
  return {
    day,
    period,
    metrics: { input, output, cache },
    ...(breakdowns ? { breakdowns } : {}),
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

  it("computes weighted average from consecutive daily quota deltas paired with daily tokens and pricing", () => {
    const days: BotUsageDay[] = [
      // Day 1 baseline (no prior day -> baseline only, not counted in delta sum)
      usageDay("2026-08-01", 5_000_000, 1_000_000, 44_000_000, [{
        backendId: "claude",
        model: "claude-sonnet-4-5",
        metrics: { input: 5_000_000, output: 1_000_000, cache: 44_000_000, cacheRead: 40_000_000, cacheWrite: 4_000_000 },
      }]),
      // Day 2: +15% quota, 30M tokens (3.6M uncached, 26.4M cached)
      usageDay("2026-08-02", 3_000_000, 600_000, 26_400_000, [{
        backendId: "claude",
        model: "claude-sonnet-4-5",
        metrics: { input: 3_000_000, output: 600_000, cache: 26_400_000, cacheRead: 24_000_000, cacheWrite: 2_400_000 },
      }]),
      // Day 3: +10% quota (updated by live snapshot), 20M tokens (2.4M uncached, 17.6M cached)
      usageDay("2026-08-03", 2_000_000, 400_000, 17_600_000, [{
        backendId: "claude",
        model: "claude-sonnet-4-5",
        metrics: { input: 2_000_000, output: 400_000, cache: 17_600_000, cacheRead: 16_000_000, cacheWrite: 1_600_000 },
      }], "in_progress"),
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
    // (30M + 20M) / ((15 + 10) / 100) = 50M / 0.25 = 200M
    expect(est.estimatedTokensPerFullPlan).toBe(200_000_000)
    expect(est.uncachedTokensPerFullPlan).toBe(24_000_000)
    expect(est.cachedTokensPerFullPlan).toBe(176_000_000)
    expect(est.cacheSharePct).toBe(88)
    expect(est.costCoverage).toBe("full")
    expect(est.estimatedUsdPerFullPlan).toBeGreaterThan(0)
    expect(est.totalQuotaDeltaPct).toBe(25)
    expect(est.matchedDays).toBe(2)
  })

  it("skips mid-week account switch days (resetsAt jump, usedPercent drop, or planName change) while keeping valid days before and after", () => {
    const days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 200_000, 8_800_000),
      // Valid day before switch: +10% for 20M tokens
      usageDay("2026-08-02", 2_000_000, 500_000, 17_500_000),
      // Day 3: switched to another account (different resetsAt + jumped to 55%) -> MUST BE SKIPPED
      usageDay("2026-08-03", 1_000_000, 200_000, 8_800_000),
      // Valid day on second account: +20% for 40M tokens
      usageDay("2026-08-04", 4_000_000, 1_000_000, 35_000_000),
      // Day 5: switched planName Pro -> Max with same resetsAt -> MUST BE SKIPPED
      usageDay("2026-08-05", 1_000_000, 200_000, 8_800_000),
      // Day 6: quota reset / account drop (70% -> 12%) -> MUST BE SKIPPED
      usageDay("2026-08-06", 1_000_000, 200_000, 8_800_000),
      // Valid day after drop: +10% for 20M tokens
      usageDay("2026-08-07", 2_000_000, 500_000, 17_500_000, undefined, "in_progress"),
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
    // Only days 08-02 (+10%, 20M), 08-04 (+20%, 40M), 08-07 (+10%, 20M) are valid -> 80M / 40% = 200M
    expect(est!.status).toBe("ready")
    expect(est!.matchedDays).toBe(3)
    expect(est!.totalQuotaDeltaPct).toBe(40)
    expect(est!.totalMatchedTokens).toBe(80_000_000)
    expect(est!.estimatedTokensPerFullPlan).toBe(200_000_000)
    expect(est!.planName).toBe("Max")
  })

  it("filters sub-1% noise, non-consecutive gaps, and zero-token days, and works when resetsAt is omitted", () => {
    const days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 500_000, 8_500_000),
      // Day 2: +0.6% noise (< 1%) -> skipped
      usageDay("2026-08-02", 500_000, 100_000, 4_400_000),
      // Day 3: +10%, 10M tokens -> valid
      usageDay("2026-08-03", 1_000_000, 500_000, 8_500_000),
      // Day 4: +10% quota, but 0 tokens -> skipped
      usageDay("2026-08-04", 0, 0, 0),
      // Day 5: missing quota snapshot -> Day 6 is non-consecutive with Day 4 -> skipped
      usageDay("2026-08-05", 1_000_000, 500_000, 8_500_000),
      usageDay("2026-08-06", 1_000_000, 500_000, 8_500_000),
      // Day 7: consecutive with Day 6 (+10%, 10M tokens) -> valid
      usageDay("2026-08-07", 1_000_000, 500_000, 8_500_000, undefined, "in_progress"),
    ]
    const history: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", observedAt: "2026-08-01T20:00:00.000Z", limits: [providerWeeklyLimit(10)] },
      { day: "2026-08-02", observedAt: "2026-08-02T20:00:00.000Z", limits: [providerWeeklyLimit(10 + MIN_DAILY_DELTA_PCT - 0.4)] },
      { day: "2026-08-03", observedAt: "2026-08-03T20:00:00.000Z", limits: [providerWeeklyLimit(20.6)] },
      { day: "2026-08-04", observedAt: "2026-08-04T20:00:00.000Z", limits: [providerWeeklyLimit(30.6)] },
      // 2026-08-05 omitted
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
    expect(est!.totalMatchedTokens).toBe(20_000_000)
    expect(est!.estimatedTokensPerFullPlan).toBe(100_000_000)
  })

  it("enforces the 5% minimum quota delta guardrail and reports collecting state honestly", () => {
    const days: BotUsageDay[] = [
      usageDay("2026-08-01", 500_000, 100_000, 2_000_000),
      usageDay("2026-08-02", 500_000, 100_000, 2_000_000, undefined, "in_progress"),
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
    expect(est!.estimatedTokensPerFullPlan).toBeNull()
    expect(est!.totalQuotaDeltaPct).toBe(3)
    expect(est!.totalMatchedTokens).toBe(2_600_000)
    expect(est!.matchedDays).toBe(1)
  })

  it("pairs codex-cli and codex-app tokens into one deduplicated codex plan per machine and isolates separate machines", () => {
    const resetsAt = "2026-08-08T00:00:00.000Z"
    const m1Days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 2_000_000, 500_000, 7_500_000, [
        { backendId: "codex-cli", model: "gpt-5.3-codex", metrics: { input: 1_000_000, output: 250_000, cache: 3_750_000 } },
        { backendId: "codex-app", model: "gpt-5.3-codex", metrics: { input: 1_000_000, output: 250_000, cache: 3_750_000 } },
      ], "in_progress"),
    ]
    const m2Days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 4_000_000, 1_000_000, 15_000_000, [
        { backendId: "codex-cli", model: "gpt-5.3-codex", metrics: { input: 4_000_000, output: 1_000_000, cache: 15_000_000 } },
      ], "in_progress"),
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
    expect(results[0]!.estimatedTokensPerFullPlan).toBe(200_000_000)
    expect(results[1]!.machineId).toBe("m1")
    expect(results[1]!.machineLabel).toBe("MacBook")
    expect(results[1]!.estimatedTokensPerFullPlan).toBe(100_000_000)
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
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 2_000_000, 400_000, 7_600_000, [
        { backendId: "copilot", model: "claude-sonnet-4-5", metrics: { input: 1_000_000, output: 200_000, cache: 3_800_000 } },
        { backendId: "copilot", model: "unlisted-custom-model", metrics: { input: 1_000_000, output: 200_000, cache: 3_800_000 } },
      ], "in_progress"),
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
    expect(results[0]!.estimatedTokensPerFullPlan).toBe(40_000_000)
    expect(results[0]!.costCoverage).toBe("partial")
    expect(results[0]!.estimatedUsdPerFullPlan).toBeGreaterThan(0)
  })

  it("excludes <= 24h limits (5h/daily rolling, calendar day, provider_defined 5-hour/Daily) with or without resetsAt", () => {
    const days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 2_000_000, 400_000, 7_600_000, undefined, "in_progress"),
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
      // Rolling 5h with resetsAt
      makePair(
        "claude",
        rollingLimit("5h", "5-hour", 18_000, 10, "2026-08-02T01:00:00.000Z", "claude"),
        rollingLimit("5h", "5-hour", 18_000, 40, "2026-08-03T01:00:00.000Z", "claude"),
      ),
      // Rolling 5h without resetsAt (would otherwise fabricate 30% delta across cycles)
      makePair(
        "codex-cli",
        rollingLimit("5h", "5-hour", 18_000, 10, undefined, "codex"),
        rollingLimit("5h", "5-hour", 18_000, 40, undefined, "codex"),
      ),
      // Calendar daily limit
      makePair("cursor", calendarDaily(10), calendarDaily(35)),
      // Provider-defined 5-hour & Daily limits without resetsAt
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
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-03", 1_000_000, 200_000, 3_800_000, undefined, "in_progress"),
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
    expect(est!.estimatedTokensPerFullPlan).toBeNull()
  })

  it("ignores stale live snapshots older than or equal to the latest dailyHistory observation", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      usageDay("2026-08-01", 1_000_000, 200_000, 3_800_000),
      usageDay("2026-08-02", 2_000_000, 400_000, 7_600_000),
      usageDay("2026-08-03", 2_000_000, 400_000, 7_600_000, undefined, "in_progress"),
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      // Stale snapshot observed before latest dailyHistory entry (2026-08-02T22:00Z): must NOT overwrite or synthesize 08-03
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
    expect(est!.estimatedTokensPerFullPlan).toBe(100_000_000)
  })
})

import { describe, expect, it } from "vitest"
import type { BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import {
  breakdownModelKey,
  computeCacheSharePct,
  formatCompactTokens,
  formatEstimatedCostSummary,
  formatMetricValue,
  formatModelRateLine,
  rollupBotUsage,
  rollupBreakdownsUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  usageDayPresentation,
} from "./bot-token-usage-model"

function day(
  key: string,
  metrics: BotUsageDay["metrics"],
  period: BotUsageDay["period"] = "closed",
): BotUsageDay {
  return { day: key, period, metrics }
}

function makeThirtyDays(overrides: Partial<Record<number, BotUsageDay["metrics"]>> = {}): BotUsageDay[] {
  return Array.from({ length: 30 }, (_, index) => day(
    `2026-08-${String(index + 1).padStart(2, "0")}`,
    overrides[index + 1] ?? { input: null, output: null, cache: null },
    index === 29 ? "in_progress" : "closed",
  ))
}

describe("bot-token-usage-model", () => {
  it("formats compact token numbers cleanly across scales", () => {
    expect(formatCompactTokens(0)).toBe("0")
    expect(formatCompactTokens(842)).toBe("842")
    expect(formatCompactTokens(1_000)).toBe("1K")
    expect(formatCompactTokens(12_450)).toBe("12.5K")
    expect(formatCompactTokens(154_200)).toBe("154K")
    expect(formatCompactTokens(1_250_000)).toBe("1.3M")
    expect(formatCompactTokens(184_200_000)).toBe("184M")
    expect(formatCompactTokens(1_450_000_000)).toBe("1.5B")
    expect(formatMetricValue(null)).toBe("No data")
    expect(formatMetricValue(12_400, "compact")).toBe("12.4K")
  })

  it("preserves exact zero, partial metrics, and all-unavailable days", () => {
    expect(usageDayPresentation(day("2026-08-30", { input: 0, output: 0, cache: 0 }))).toEqual({
      knownTotal: 0,
      unavailable: false,
      input: 0,
      output: 0,
      cache: 0,
    })

    expect(usageDayPresentation(day("2026-08-30", { input: 12, output: 3, cache: null }))).toEqual({
      knownTotal: 15,
      unavailable: false,
      input: 12,
      output: 3,
      cache: 0,
    })

    expect(usageDayPresentation(day("2026-08-30", { input: null, output: null, cache: null }))).toEqual({
      knownTotal: 0,
      unavailable: true,
      input: 0,
      output: 0,
      cache: 0,
    })
  })

  it("slices 7D and 30D windows and computes cache share accurately", () => {
    const usage: BotTokenUsage = {
      capability: "supported",
      days: makeThirtyDays({
        1: { input: 100_000, output: 20_000, cache: 880_000 },
        28: { input: 50_000, output: 10_000, cache: 440_000 },
        30: { input: 100_000, output: 50_000, cache: 850_000 },
      }),
    }

    const thirty = rollupBotUsage(usage, 30)
    expect(thirty.days).toHaveLength(30)
    expect(thirty.total).toBe(2_500_000)
    expect(thirty.todayTotal).toBe(1_000_000)
    expect(thirty.cacheSharePct).toBe(87)
    expect(thirty.busiestDay?.day).toBe("2026-08-01")

    const seven = rollupBotUsage(usage, 7)
    expect(seven.days).toHaveLength(7)
    expect(seven.total).toBe(1_500_000)
    expect(seven.todayTotal).toBe(1_000_000)
    expect(seven.cacheSharePct).toBe(86)
    expect(seven.busiestDay?.day).toBe("2026-08-30")
    expect(computeCacheSharePct(100, 0)).toBeNull()
  })

  it("rolls up collections across bots and ranks machines and bots descending", () => {
    const botA = {
      id: "b1",
      name: "Alli",
      image: null,
      usage: {
        capability: "supported" as const,
        days: makeThirtyDays({
          29: { input: 200_000, output: 50_000, cache: 1_750_000 },
          30: { input: 100_000, output: 20_000, cache: 880_000 },
        }),
      },
    }
    const botB = {
      id: "b2",
      name: "Evan",
      image: null,
      usage: {
        capability: "supported" as const,
        days: makeThirtyDays({
          30: { input: 500_000, output: 100_000, cache: 4_400_000 },
        }),
      },
    }
    const botUnsupported = {
      id: "b3",
      name: "CursorBot",
      image: null,
      usage: { capability: "unsupported" as const, days: [] },
    }

    const total = rollupCollectionUsage([botA, botB, botUnsupported], 7)
    expect(total.supportedBotCount).toBe(2)
    expect(total.total).toBe(8_000_000)
    expect(total.todayTotal).toBe(6_000_000)
    expect(total.byBot.map((b) => [b.name, b.total, b.sharePct])).toEqual([
      ["Evan", 5_000_000, 63],
      ["Alli", 3_000_000, 38],
    ])

    const machines = rollupMachinesUsage(
      [
        { machineId: "m1", bots: [botA] },
        { machineId: "m2", bots: [botB, botUnsupported] },
      ],
      (id) => (id === "m1" ? "MacBook" : "Studio"),
      7,
    )
    expect(machines.map((m) => [m.name, m.botCount, m.total, m.sharePct])).toEqual([
      ["Studio", 1, 5_000_000, 63],
      ["MacBook", 1, 3_000_000, 38],
    ])
  })

  it("rolls up breakdowns by agent and model while tracking unattributed legacy days", () => {
    const daysA = makeThirtyDays({
      29: { input: 100_000, output: 50_000, cache: 850_000 },
      30: { input: 200_000, output: 100_000, cache: 700_000 },
    })
    daysA[29] = {
      ...daysA[29]!,
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 150_000, output: 75_000, cache: 525_000 } },
        { backendId: "codex-cli", model: null, metrics: { input: 50_000, output: 25_000, cache: 175_000 } },
      ],
    }
    const daysB = makeThirtyDays({
      30: { input: 300_000, output: 100_000, cache: 1_600_000 },
    })
    daysB[29] = {
      ...daysB[29]!,
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 300_000, output: 100_000, cache: 1_600_000 } },
      ],
    }

    const botA = { id: "b1", name: "Alli", image: null, usage: { capability: "supported" as const, days: daysA } }
    const botB = { id: "b2", name: "Evan", image: null, usage: { capability: "supported" as const, days: daysB } }

    const botARollup = rollupBotUsage(botA.usage, 7)
    expect(botARollup.breakdowns.map((b) => [b.backendId, b.modelLabel, b.total])).toEqual([
      ["claude", "claude-opus-4-6", 750_000],
      ["codex-cli", "Default model", 250_000],
    ])

    const summary = rollupBreakdownsUsage([botA, botB], 7)
    expect(summary.hasBreakdowns).toBe(true)
    expect(summary.attributedTotal).toBe(3_000_000)
    expect(summary.unattributedTotal).toBe(1_000_000)
    expect(summary.byAgent.map((a) => [a.backendId, a.label, a.botCount, a.modelCount, a.total])).toEqual([
      ["claude", "Claude", 2, 1, 2_750_000],
      ["codex-cli", "Codex CLI", 1, 1, 250_000],
    ])
    expect(summary.byModel.map((m) => [m.key, m.label, m.backendLabel, m.botCount, m.total])).toEqual([
      [breakdownModelKey("claude", "claude-opus-4-6"), "claude-opus-4-6", "Claude", 2, 2_750_000],
      [breakdownModelKey("codex-cli", null), "Default model", "Codex CLI", 1, 250_000],
    ])
  })

  it("computes API-equivalent cost with 4-bucket cache split and honest partial/unpriced coverage", () => {
    const days = makeThirtyDays({
      29: { input: 1_000_000, output: 0, cache: 0 },
      30: { input: 1_000_000, output: 500_000, cache: 1_200_000 },
    })
    days[29] = {
      ...days[29]!,
      breakdowns: [
        {
          backendId: "claude",
          model: "claude-sonnet-4-6",
          metrics: {
            input: 1_000_000,
            output: 500_000,
            cache: 1_200_000,
            cacheRead: 1_000_000,
            cacheWrite: 200_000,
          },
        },
      ],
    }

    const bot = { id: "b1", name: "Alli", image: null, usage: { capability: "supported" as const, days } }
    const collection = rollupCollectionUsage([bot], 7)
    // Day 30 = $11.55, Day 29 has no breakdowns -> partial coverage (~$11.55+)
    expect(collection.estimatedCost.coverage).toBe("partial")
    expect(collection.estimatedCost.usd).toBeCloseTo(11.55, 6)
    expect(formatEstimatedCostSummary(collection.estimatedCost)).toBe("~$11.55+")

    const breakdowns = rollupBreakdownsUsage([bot], 7)
    const sonnet = breakdowns.byModel[0]!
    expect(sonnet.estimatedCost.coverage).toBe("full")
    expect(formatEstimatedCostSummary(sonnet.estimatedCost)).toBe("~$11.55")
    expect(sonnet.pricing).not.toBeNull()
    expect(formatModelRateLine(sonnet.pricing!)).toBe("$3 in · $15 out · $0.3 read · $3.75 write / 1M")
  })
})

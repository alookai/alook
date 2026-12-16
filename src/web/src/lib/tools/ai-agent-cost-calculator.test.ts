import { describe, expect, it } from "vitest"
import {
  DEFAULT_COST_CONFIG,
  TEAM_COST_PRESETS,
  buildCostCalculatorEmbedCode,
  buildCostMarkdownReport,
  calculateAgentCosts,
  decodeCostConfigFromHash,
  encodeCostConfigToHash,
  findMatchingCostPreset,
  formatUsd,
  recommendAlookPlan,
  toggleCliPlan,
} from "./ai-agent-cost-calculator"

describe("ai-agent-cost-calculator", () => {
  it("recommends the right Alook tier by active bots, online machines, and self-hosted preference", () => {
    expect(recommendAlookPlan(1, 1).id).toBe("free")
    expect(recommendAlookPlan(3, 1).id).toBe("free")
    expect(recommendAlookPlan(4, 1).id).toBe("studio")
    expect(recommendAlookPlan(3, 2).id).toBe("studio")
    expect(recommendAlookPlan(10, 5).id).toBe("studio")
    expect(recommendAlookPlan(11, 5).id).toBe("house")
    expect(recommendAlookPlan(10, 6).id).toBe("house")
    expect(recommendAlookPlan(40, 10).id).toBe("house")
    expect(recommendAlookPlan(41, 10).id).toBe("self-hosted")
    expect(recommendAlookPlan(10, 11).id).toBe("self-hosted")
    expect(recommendAlookPlan(2, 1, true).id).toBe("self-hosted")
  })

  it("computes accurate monthly, annual, and savings totals for the default 5-dev startup preset", () => {
    const res = calculateAgentCosts(DEFAULT_COST_CONFIG)
    // 5 devs * ($100 Claude Max + $20 Codex Plus) = $600/mo AI spend
    // Cloud: 5 * $25 seat ($125) + $600 + 20% markup ($120) = $845/mo ($10,140/yr)
    // Alook: 6 bots / 3 machines -> Studio ($20/mo) + $600 = $620/mo ($7,440/yr)
    expect(res.perDevCliSpend).toBe(120)
    expect(res.perDevAiSpend).toBe(120)
    expect(res.teamAiMonthly).toBe(600)
    expect(res.cloudSeatMonthly).toBe(125)
    expect(res.cloudMarkupMonthly).toBe(120)
    expect(res.cloudTotalMonthly).toBe(845)
    expect(res.cloudTotalAnnual).toBe(10140)
    expect(res.recommendedPlan.id).toBe("studio")
    expect(res.alookPlatformMonthly).toBe(20)
    expect(res.alookTotalMonthly).toBe(620)
    expect(res.alookTotalAnnual).toBe(7440)
    expect(res.monthlySavings).toBe(225)
    expect(res.annualSavings).toBe(2700)
    expect(res.selfHostedTotalMonthly).toBe(600)
    expect(res.selfHostedAnnualSavings).toBe(2940)
  })

  it("computes all 4 team presets cleanly without NaN or negative total spend", () => {
    expect(TEAM_COST_PRESETS).toHaveLength(4)
    for (const preset of TEAM_COST_PRESETS) {
      const res = calculateAgentCosts(preset.config)
      expect(Number.isFinite(res.cloudTotalAnnual)).toBe(true)
      expect(Number.isFinite(res.alookTotalAnnual)).toBe(true)
      expect(res.cloudTotalMonthly).toBeGreaterThan(0)
      expect(res.alookTotalMonthly).toBeGreaterThan(0)
    }
  })

  it("replaces same-vendor CLI plans cleanly when toggling", () => {
    expect(toggleCliPlan(["claude-pro", "codex-plus"], "claude-max")).toEqual(["codex-plus", "claude-max"])
    expect(toggleCliPlan(["claude-max", "codex-plus"], "codex-pro")).toEqual(["claude-max", "codex-pro"])
    expect(toggleCliPlan(["claude-max"], "claude-max")).toEqual([])
    expect(toggleCliPlan(["claude-max"], "cursor-pro")).toEqual(["claude-max", "cursor-pro"])
  })

  it("round-trips shareable URL hashes safely and ignores malformed payloads", () => {
    const custom = {
      teammates: 9,
      activeBots: 14,
      machines: 6,
      cliPlans: ["claude-max", "cursor-pro"] as const,
      directApiPerDev: 75,
      cloudSeatPrice: 35,
      cloudMarkupPct: 25,
      preferSelfHosted: true,
    }
    const hash = encodeCostConfigToHash(custom)
    expect(hash.startsWith("#cfg=")).toBe(true)
    expect(decodeCostConfigFromHash(hash)).toEqual(custom)
    expect(decodeCostConfigFromHash("")).toBeNull()
    expect(decodeCostConfigFromHash("#cfg=not_valid_base64!!!")).toBeNull()
    expect(decodeCostConfigFromHash("#other=123")).toBeNull()
    // Rejects JSON array ([]) and primitive payloads cleanly via isRecord guard
    expect(decodeCostConfigFromHash("#cfg=W10")).toBeNull()
    expect(decodeCostConfigFromHash("#cfg=MTIz")).toBeNull()
  })

  it("handles 0, NaN, divide-by-zero, negative savings, and custom preset matching safely", () => {
    const zeroSpend = calculateAgentCosts({
      teammates: 0,
      activeBots: 0,
      machines: 0,
      cliPlans: [],
      directApiPerDev: 0,
      cloudSeatPrice: 0,
      cloudMarkupPct: 0,
      preferSelfHosted: false,
    })
    expect(zeroSpend.cloudTotalMonthly).toBe(0)
    expect(zeroSpend.alookTotalMonthly).toBe(0)
    expect(zeroSpend.savingsPercent).toBe(0)
    expect(zeroSpend.recommendedPlan.id).toBe("free")

    const nanSpend = calculateAgentCosts({
      teammates: Number.NaN,
      activeBots: Number.NaN,
      machines: Number.NaN,
      cliPlans: [],
      directApiPerDev: Number.NaN,
      cloudSeatPrice: Number.NaN,
      cloudMarkupPct: Number.NaN,
      preferSelfHosted: false,
    })
    expect(Number.isFinite(nanSpend.cloudTotalAnnual)).toBe(true)
    expect(Number.isFinite(nanSpend.alookTotalAnnual)).toBe(true)
    expect(nanSpend.savingsPercent).toBe(0)

    // Negative savings when cloud benchmark is $0/seat and 0% markup while Alook Studio ($20/mo) applies
    const negativeSavings = calculateAgentCosts({
      teammates: 2,
      activeBots: 6,
      machines: 2,
      cliPlans: ["claude-pro"],
      directApiPerDev: 0,
      cloudSeatPrice: 0,
      cloudMarkupPct: 0,
      preferSelfHosted: false,
    })
    expect(negativeSavings.recommendedPlan.id).toBe("studio")
    expect(negativeSavings.monthlySavings).toBe(-20)
    expect(negativeSavings.annualSavings).toBe(-240)
    expect(formatUsd(negativeSavings.annualSavings)).toBe("-$240")

    expect(findMatchingCostPreset(DEFAULT_COST_CONFIG)?.id).toBe("startup-5")
    expect(findMatchingCostPreset({ ...DEFAULT_COST_CONFIG, teammates: 7 })).toBeNull()
  })

  it("generates a readable Markdown budget report and ?embed=1 iframe snippet", () => {
    const calc = calculateAgentCosts(DEFAULT_COST_CONFIG)
    const md = buildCostMarkdownReport(DEFAULT_COST_CONFIG, calc)
    expect(md).toContain("# AI Coding Agent Team Budget Estimate")
    expect(md).toContain("| Human workspace seats (5) | $125/mo | $0/mo | $0/mo |")
    expect(md).toContain("| **Total annual** | **$10,140/yr** | **$7,440/yr** | **$7,200/yr** |")
    expect(md).toContain("Alook Studio")

    const embed = buildCostCalculatorEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/ai-agent-cost-calculator?embed=1"')
    expect(embed).toContain("Powered by")
    expect(formatUsd(-1250)).toBe("-$1,250")
  })
})

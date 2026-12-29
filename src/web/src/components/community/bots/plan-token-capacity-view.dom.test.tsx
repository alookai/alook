import { afterEach, describe, expect, it, vi } from "vitest"
import type { DailyQuotaHistoryEntry, QuotaLimit } from "@alook/shared"
import type { BotSummary, BotUsageDay } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"
import { tid } from "@/lib/community/testids"
import { createMatchMediaMock, fireEvent, render, within } from "@/test/react-dom-harness"
import type { BotMachineGroup } from "./bot-list-types"
import { BotTokenUsagePanel } from "./bot-token-usage-chart"
import type { PlanTokenCapacityEstimate } from "./plan-token-capacity-model"
import { formatCycleUnit, PlanTokenCapacityCard } from "./plan-token-capacity-view"

function weeklyLimit(usedPercent: number, resetsAt: string, productId = "claude"): QuotaLimit {
  return {
    bucket: {
      limitId: `${productId}-weekly`,
      product: { kind: "reported", id: productId, displayName: productId },
      model: { kind: "not_applicable" },
      window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly limit" },
    },
    usedPercent,
    resetsAt,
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

function makeGroup(machineId: string, quota: MachineBackendQuota[], bots: BotSummary[]): BotMachineGroup {
  return {
    machineId,
    machine: { id: machineId, displayName: machineId, quota } as unknown as MachineSummary,
    bots,
  }
}

const SAMPLE_MULTI_ESTIMATES: PlanTokenCapacityEstimate[] = [
  {
    key: "m1:claude",
    machineId: "m1",
    machineLabel: null,
    planFamily: "claude",
    backendId: "claude",
    label: "Claude",
    planName: "Max",
    windowLabel: "Weekly limit",
    status: "ready",
    estimatedUsdPerFullPlan: 220,
    costCoverage: "full",
    totalQuotaDeltaPct: 31.4,
    totalMatchedUsd: 69.1,
    matchedDays: 3,
    latestIsToday: true,
    dailyPoints: [
      { day: "2026-12-10", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-12-11", quotaDeltaPct: 10, spentUsd: 24.8, estimatedUsdPerFullPlan: 248, costCoverage: "full" },
      { day: "2026-12-12", quotaDeltaPct: 11.4, spentUsd: 24.4, estimatedUsdPerFullPlan: 214.04, costCoverage: "full" },
      { day: "2026-12-13", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-12-14", quotaDeltaPct: 10, spentUsd: 19.9, estimatedUsdPerFullPlan: 199, costCoverage: "full" },
    ],
  },
  {
    key: "m1:codex",
    machineId: "m1",
    machineLabel: null,
    planFamily: "codex",
    backendId: "codex-cli",
    label: "Codex",
    planName: "Pro",
    windowLabel: "Weekly limit",
    status: "ready",
    estimatedUsdPerFullPlan: 132,
    costCoverage: "full",
    totalQuotaDeltaPct: 21,
    totalMatchedUsd: 27.7,
    matchedDays: 2,
    latestIsToday: true,
    dailyPoints: [
      { day: "2026-12-10", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-12-11", quotaDeltaPct: 11, spentUsd: 15.62, estimatedUsdPerFullPlan: 142, costCoverage: "full" },
      { day: "2026-12-12", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-12-13", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
      { day: "2026-12-14", quotaDeltaPct: 10, spentUsd: 12.1, estimatedUsdPerFullPlan: 121, costCoverage: "full" },
    ],
  },
  {
    key: "m1:agy",
    machineId: "m1",
    machineLabel: null,
    planFamily: "agy",
    backendId: "agy",
    label: "Antigravity CLI",
    planName: null,
    windowLabel: "Weekly limit",
    status: "collecting",
    estimatedUsdPerFullPlan: null,
    costCoverage: "none",
    totalQuotaDeltaPct: 2.4,
    totalMatchedUsd: 0,
    matchedDays: 1,
    dailyPoints: [],
  },
]

describe("PlanTokenCapacityCard", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders nothing when no machine reports supported quota data", () => {
    const group = makeGroup("m1", [], [makeBot("b1", "m1", "claude", [])])
    const { container } = render(<PlanTokenCapacityCard groups={[group]} machineName={() => "MacBook"} />)
    expect(container.firstChild).toBeNull()
  })

  it("unifies 30d avg into top multi-select KPI badges, retires / full plan & token text, and guards last active badge", () => {
    const { getByTestId, queryByTestId } = render(
      <PlanTokenCapacityCard estimates={SAMPLE_MULTI_ESTIMATES} />,
    )

    const card = getByTestId(tid.botPlanCapacity)
    expect(card.textContent).toContain("Plan capacity")
    expect(card.textContent).toContain("What a full plan cycle would cost at pay-as-you-go rates (30-day avg)")
    expect(card.textContent).not.toMatch(/\btokens?\b|\bUncached\b|\bCached\b|\/ full plan/i)

    const claudeBadge = getByTestId(tid.botPlanCapacityAgent("m1:claude"))
    const codexBadge = getByTestId(tid.botPlanCapacityAgent("m1:codex"))
    const agyBadge = getByTestId(tid.botPlanCapacityAgent("m1:agy"))

    // Unified KPI badges carry tier + 30d avg directly inside each badge
    expect(claudeBadge.getAttribute("aria-pressed")).toBe("true")
    expect(claudeBadge.textContent).toContain("Claude")
    expect(claudeBadge.textContent).toContain("Max")
    expect(claudeBadge.textContent).toContain("~$220/wk")

    expect(codexBadge.getAttribute("aria-pressed")).toBe("true")
    expect(codexBadge.textContent).toContain("Codex")
    expect(codexBadge.textContent).toContain("Pro")
    expect(codexBadge.textContent).toContain("~$132/wk")

    expect(agyBadge.getAttribute("aria-pressed")).toBe("false")
    expect(agyBadge.textContent).toContain("Antigravity CLI")
    expect(agyBadge.textContent).toContain("Collecting")
    expect(queryByTestId(tid.botPlanCapacityRow("m1:agy"))).toBeNull()
    expect(getByTestId(tid.botPlanCapacityMeta).textContent).toContain("Comparing 2 agents")
    expect(getByTestId(tid.botPlanCapacityMeta).textContent).toContain("30d avg")

    // 3 horizontal Y-axis gridlines + 2 per-agent dashed 30d avg baselines in multi-select compare mode
    const chartSvg = card.querySelector('[role="group"][aria-label*="estimated value"] svg')!
    expect(chartSvg.querySelectorAll('line[stroke="var(--border)"]')).toHaveLength(3)
    expect(chartSvg.querySelectorAll('line[stroke-dasharray="4 3"]')).toHaveLength(2)

    // Toggle Antigravity ON alongside ready agents -> compact collecting footnote below chart
    fireEvent.click(agyBadge)
    expect(agyBadge.getAttribute("aria-pressed")).toBe("true")
    expect(getByTestId(tid.botPlanCapacityRow("m1:agy")).textContent).toContain(
      "Collecting data · 2.4% of 5% usage needed",
    )
    fireEvent.click(agyBadge)
    expect(agyBadge.getAttribute("aria-pressed")).toBe("false")

    // Deselect Codex -> single-agent Claude provenance + Avg cue + 1 dashed avg baseline
    fireEvent.click(codexBadge)
    expect(codexBadge.getAttribute("aria-pressed")).toBe("false")
    expect(getByTestId(tid.botPlanCapacityMeta).textContent).toContain("Based on 3d · 31% of plan limit")
    expect(getByTestId(tid.botPlanCapacityMeta).textContent).toContain("Avg ~$220/wk")
    const singleChartSvg = card.querySelector('[role="group"][aria-label*="estimated value"] svg')!
    expect(singleChartSvg.querySelectorAll('line[stroke="var(--border)"]')).toHaveLength(3)
    expect(singleChartSvg.querySelectorAll('line[stroke-dasharray="4 3"]')).toHaveLength(1)

    // Clicking last remaining active badge (Claude) is a no-op
    fireEvent.click(claudeBadge)
    expect(claudeBadge.getAttribute("aria-pressed")).toBe("true")
  })

  it("compares active agents on shared hover/focus/click day with cycle units, skips null gaps, and restores summary", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      createMatchMediaMock((query) => query === "(hover: hover) and (pointer: fine)"),
    )

    const { getByTestId, queryByTestId } = render(
      <PlanTokenCapacityCard estimates={SAMPLE_MULTI_ESTIMATES} />,
    )

    const meta = getByTestId(tid.botPlanCapacityMeta)

    expect(queryByTestId(tid.botPlanCapacityDay("2026-12-10"))).toBeNull()
    expect(queryByTestId(tid.botPlanCapacityDay("2026-12-13"))).toBeNull()

    // Shared day 2026-12-11 compares both Claude and Codex on hover
    const dec11 = getByTestId(tid.botPlanCapacityDay("2026-12-11"))
    expect(dec11.getAttribute("aria-label")).toBe("Dec 11: Claude ~$248/wk (10% of limit), Codex ~$142/wk (11% of limit)")
    const chartGroup = dec11.closest('[role="group"]')!
    fireEvent.mouseEnter(dec11)
    expect(meta.textContent).toContain("Claude")
    expect(meta.textContent).toContain("~$248/wk")
    expect(meta.textContent).toContain("(10%)")
    expect(meta.textContent).toContain("Codex")
    expect(meta.textContent).toContain("~$142/wk")
    expect(meta.textContent).toContain("(11%)")
    expect(meta.textContent).not.toMatch(/\+1[01]%|API equiv/i)

    fireEvent.mouseLeave(chartGroup)
    expect(meta.textContent).toContain("Comparing 2 agents")

    // Day 2026-12-12 has data for Claude only (Codex is null gap)
    const dec12 = getByTestId(tid.botPlanCapacityDay("2026-12-12"))
    fireEvent.click(dec12)
    expect(dec12.getAttribute("aria-pressed")).toBe("true")
    expect(meta.textContent).toContain("Claude")
    expect(meta.textContent).toContain("~$214/wk")
    expect(meta.textContent).not.toContain("Codex")

    fireEvent.click(dec12)
    expect(dec12.getAttribute("aria-pressed")).toBe("false")
    expect(meta.textContent).toContain("Comparing 2 agents")

    // Single-agent mode inspection shows plain-English causal readout with cycle unit
    fireEvent.click(getByTestId(tid.botPlanCapacityAgent("m1:codex")))
    const singleMeta = getByTestId(tid.botPlanCapacityMeta)
    const singleDec12 = getByTestId(tid.botPlanCapacityDay("2026-12-12"))
    expect(singleDec12.getAttribute("aria-label")).toBe("Dec 12: ~$214/wk ($24.40 for 11.4% of limit)")
    fireEvent.focus(singleDec12)
    expect(singleMeta.textContent).toContain("Dec 12")
    expect(singleMeta.textContent).toContain("~$214/wk")
    expect(singleMeta.textContent).toContain("($24.40 for 11.4% of limit)")
    expect(singleMeta.textContent).not.toMatch(/\+11\.4%|API equiv/i)
    fireEvent.blur(singleDec12)
    expect(singleMeta.textContent).toContain("Based on 3d · 31% of plan limit")
  })

  it("renders unified non-deselectable KPI chip when 1 agent exists and distinguishes machine labels across machines", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      {
        day: "2026-08-01",
        period: "closed",
        metrics: { input: 1_000_000, output: 0, cache: 0 },
        breakdowns: [{ backendId: "claude", model: "claude-sonnet-4-5", metrics: { input: 1_000_000, output: 0, cache: 0 } }],
      },
      {
        day: "2026-08-02",
        period: "in_progress",
        metrics: { input: 2_000_000, output: 1_000_000, cache: 0 },
        breakdowns: [{ backendId: "claude", model: "claude-sonnet-4-5", metrics: { input: 2_000_000, output: 1_000_000, cache: 0 } }],
      },
    ]
    const mkQuota = (machineId: string): MachineBackendQuota => ({
      scope: { kind: "machine_backend", machineId, agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Max", limits: [weeklyLimit(20, resetsAt, "claude")] },
      dailyHistory: [
        { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T20:00:00.000Z", limits: [weeklyLimit(10, resetsAt, "claude")] },
        { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T20:00:00.000Z", limits: [weeklyLimit(20, resetsAt, "claude")] },
      ],
    })

    const single = render(
      <PlanTokenCapacityCard
        groups={[makeGroup("m1", [mkQuota("m1")], [makeBot("b1", "m1", "claude", days)])]}
        machineName={() => "MacBook Pro"}
      />,
    )
    const singleChip = single.getByTestId(tid.botPlanCapacityAgent("m1:claude"))
    expect(singleChip.getAttribute("aria-pressed")).toBe("true")
    expect(singleChip.textContent).toContain("Claude")
    expect(singleChip.textContent).toContain("~$210/wk")
    fireEvent.click(singleChip)
    expect(singleChip.getAttribute("aria-pressed")).toBe("true")
    single.unmount()

    const multi = render(
      <PlanTokenCapacityCard
        groups={[
          makeGroup("m1", [mkQuota("m1")], [makeBot("b1", "m1", "claude", days)]),
          makeGroup("m2", [mkQuota("m2")], [makeBot("b2", "m2", "claude", days)]),
        ]}
        machineName={(id) => (id === "m1" ? "MacBook Pro" : "Studio Linux")}
      />,
    )
    expect(multi.getByTestId(tid.botPlanCapacityAgent("m1:claude")).textContent).toContain("Claude · MacBook Pro")
    expect(multi.getByTestId(tid.botPlanCapacityAgent("m2:claude")).textContent).toContain("Claude · Studio Linux")
  })

  it("renders Plan capacity as a standalone bottom card below Top usage and omits it when no quota exists", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      {
        day: "2026-08-01",
        period: "closed",
        metrics: { input: 1_000_000, output: 0, cache: 0 },
        breakdowns: [{ backendId: "claude", model: "claude-sonnet-4-5", metrics: { input: 1_000_000, output: 0, cache: 0 } }],
      },
      {
        day: "2026-08-02",
        period: "in_progress",
        metrics: { input: 2_000_000, output: 1_000_000, cache: 0 },
        breakdowns: [{ backendId: "claude", model: "claude-sonnet-4-5", metrics: { input: 2_000_000, output: 1_000_000, cache: 0 } }],
      },
    ]
    const quota: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: "2026-08-02T20:00:00.000Z", planName: "Max", limits: [weeklyLimit(20, resetsAt, "claude")] },
      dailyHistory: [
        { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T20:00:00.000Z", limits: [weeklyLimit(10, resetsAt, "claude")] },
        { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T20:00:00.000Z", limits: [weeklyLimit(20, resetsAt, "claude")] },
      ],
    }

    const withQuota = render(
      <BotTokenUsagePanel
        groups={[makeGroup("m1", [quota], [makeBot("b1", "m1", "claude", days)])]}
        machineName={() => "MacBook"}
        windowDays={30}
        onWindowDaysChange={() => undefined}
      />,
    )

    const cards = withQuota.container.querySelectorAll('[data-shell="cassette"]')
    expect(cards).toHaveLength(3)
    const capacityCard = withQuota.getByTestId(tid.botPlanCapacity)
    expect(cards[0]).toBe(withQuota.getByTestId(tid.botUsageOverview))
    expect(cards[2]).toBe(capacityCard)
    expect(withQuota.getByTestId(tid.botUsageOverviewPeriod(30))).toBeTruthy()
    expect(withQuota.getByTestId(tid.botPlanCapacityAgent("m1:claude")).textContent).toContain("~$210/wk")
    expect(withQuota.getByTestId(tid.botPlanCapacityMeta).textContent).toContain(
      "Based on 1d · 10% of plan limit",
    )
    withQuota.unmount()

    const withoutQuota = render(
      <BotTokenUsagePanel
        groups={[makeGroup("m1", [], [makeBot("b1", "m1", "claude", days)])]}
        machineName={() => "MacBook"}
        windowDays={30}
        onWindowDaysChange={() => undefined}
      />,
    )
    expect(withoutQuota.container.querySelectorAll('[data-shell="cassette"]')).toHaveLength(2)
    expect(withoutQuota.queryByTestId(tid.botPlanCapacity)).toBeNull()
  })

  it("floors collecting progress below 5% (4.95% -> 4.9% / 5%) and renders unpriced fallback honestly when no ready agents exist", () => {
    const { getByTestId } = render(
      <PlanTokenCapacityCard
        estimates={[
          {
            key: "m1:claude",
            machineId: "m1",
            machineLabel: null,
            planFamily: "claude",
            backendId: "claude",
            label: "Claude",
            planName: "Pro",
            windowLabel: "Weekly limit",
            status: "collecting",
            estimatedUsdPerFullPlan: null,
            costCoverage: "none",
            totalQuotaDeltaPct: 4.95,
            totalMatchedUsd: 0,
            matchedDays: 1,
            dailyPoints: [],
          },
          {
            key: "m1:cursor",
            machineId: "m1",
            machineLabel: null,
            planFamily: "cursor",
            backendId: "cursor",
            label: "Cursor",
            planName: "Pro",
            windowLabel: "Monthly limit",
            status: "ready",
            estimatedUsdPerFullPlan: null,
            costCoverage: "none",
            totalQuotaDeltaPct: 22,
            totalMatchedUsd: 0,
            matchedDays: 0,
            dailyPoints: [],
          },
        ]}
      />,
    )
    expect(getByTestId(tid.botPlanCapacityAgent("m1:claude")).textContent).toContain("Collecting")
    expect(getByTestId(tid.botPlanCapacityAgent("m1:cursor")).textContent).toContain("No pricing")

    const collectingPanel = within(getByTestId(tid.botPlanCapacityRow("m1:claude")))
    expect(collectingPanel.getByText("Collecting data · 4.9% of 5% usage needed")).toBeTruthy()

    fireEvent.click(getByTestId(tid.botPlanCapacityAgent("m1:cursor")))
    fireEvent.click(getByTestId(tid.botPlanCapacityAgent("m1:claude")))
    const unpricedPanel = within(getByTestId(tid.botPlanCapacityRow("m1:cursor")))
    expect(unpricedPanel.getByText("Pricing unavailable for the recorded models in this window.")).toBeTruthy()
  })

  it("formats explicit numeric and named cycle units without mislabeling multi-day or multi-week windows, and generates unique SVG linearGradient IDs via useId()", () => {
    expect(formatCycleUnit("Weekly limit")).toBe("/wk")
    expect(formatCycleUnit("7-day limit")).toBe("/wk")
    expect(formatCycleUnit("7d limit")).toBe("/wk")
    expect(formatCycleUnit("30-day limit")).toBe("/mo")
    expect(formatCycleUnit("30d")).toBe("/mo")
    expect(formatCycleUnit("Monthly limit")).toBe("/mo")
    expect(formatCycleUnit("14-day limit")).toBe("/14d")
    expect(formatCycleUnit("2-week limit")).toBe("/2w")
    expect(formatCycleUnit("3-month limit")).toBe("/3mo")
    expect(formatCycleUnit("5-hour limit")).toBe("/5h")
    expect(formatCycleUnit("24-hour limit")).toBe("/day")
    expect(formatCycleUnit("Daily limit")).toBe("/day")
    expect(formatCycleUnit("Hourly limit")).toBe("/hr")
    expect(formatCycleUnit("Session limit")).toBe("/100%")

    const base: PlanTokenCapacityEstimate = {
      ...SAMPLE_MULTI_ESTIMATES[0]!,
      key: "m1:copilot",
      planFamily: "copilot",
      backendId: "copilot",
      label: "Copilot",
      windowLabel: "7-day limit",
    }
    const { container, getAllByTestId } = render(
      <div>
        <PlanTokenCapacityCard estimates={[base]} />
        <PlanTokenCapacityCard estimates={[{ ...base, key: "m2:biweekly", windowLabel: "14-day limit" }]} />
        <PlanTokenCapacityCard estimates={[{ ...base, key: "m3:custom", windowLabel: "Session limit" }]} />
      </div>,
    )
    expect(getAllByTestId(tid.botPlanCapacityAgent("m1:copilot"))[0]!.textContent).toContain("~$220/wk")
    expect(getAllByTestId(tid.botPlanCapacityAgent("m2:biweekly"))[0]!.textContent).toContain("~$220/14d")
    expect(getAllByTestId(tid.botPlanCapacityAgent("m3:custom"))[0]!.textContent).toContain("~$220/100%")

    const gradients = Array.from(container.querySelectorAll("linearGradient"))
    expect(gradients).toHaveLength(3)
    expect(new Set(gradients.map((g) => g.id)).size).toBe(3)
    for (const g of gradients) expect(g.id).toBeTruthy()
  })

  it("splits polylines across null gaps, preserves isolated single-day markers, and colors solo crosshair to the active series tone", () => {
    const gapped: PlanTokenCapacityEstimate = {
      ...SAMPLE_MULTI_ESTIMATES[0]!,
      dailyPoints: [
        { day: "2026-12-08", quotaDeltaPct: 10, spentUsd: 24, estimatedUsdPerFullPlan: 240, costCoverage: "full" },
        { day: "2026-12-09", quotaDeltaPct: 10, spentUsd: 22, estimatedUsdPerFullPlan: 220, costCoverage: "full" },
        { day: "2026-12-10", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
        { day: "2026-12-11", quotaDeltaPct: 10, spentUsd: 21, estimatedUsdPerFullPlan: 210, costCoverage: "full" },
        { day: "2026-12-12", quotaDeltaPct: 10, spentUsd: 20, estimatedUsdPerFullPlan: 200, costCoverage: "full" },
        { day: "2026-12-13", quotaDeltaPct: null, spentUsd: null, estimatedUsdPerFullPlan: null, costCoverage: "none" },
        { day: "2026-12-14", quotaDeltaPct: 10, spentUsd: 19, estimatedUsdPerFullPlan: 190, costCoverage: "full" },
      ],
    }

    const gapView = render(<PlanTokenCapacityCard estimates={[gapped]} />)
    const gapSvg = gapView.getByTestId(tid.botPlanCapacity).querySelector('[role="group"][aria-label*="estimated value"] svg')!
    // Two 2-day runs produce exactly 2 line paths (never bridging null gaps) and 0 line paths for the isolated 1-day point
    expect(gapSvg.querySelectorAll('path[fill="none"]')).toHaveLength(2)
    expect(gapView.queryByTestId(tid.botPlanCapacityDay("2026-12-10"))).toBeNull()
    expect(gapView.queryByTestId(tid.botPlanCapacityDay("2026-12-13"))).toBeNull()
    expect(gapView.getByTestId(tid.botPlanCapacityDay("2026-12-14"))).toBeTruthy()
    gapView.unmount()

    // Selecting Codex solo (emerald tone) should color the active crosshair with Codex's tone, not hardcoded primary
    const soloCodex = render(<PlanTokenCapacityCard estimates={SAMPLE_MULTI_ESTIMATES} />)
    fireEvent.click(soloCodex.getByTestId(tid.botPlanCapacityAgent("m1:claude")))
    expect(soloCodex.getByTestId(tid.botPlanCapacityAgent("m1:codex")).getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(soloCodex.getByTestId(tid.botPlanCapacityDay("2026-12-11")))
    const soloSvg = soloCodex.getByTestId(tid.botPlanCapacity).querySelector('[role="group"][aria-label*="estimated value"] svg')!
    const crosshair = soloSvg.querySelector('line[y1="0"][y2="100"]')
    expect(crosshair).toBeTruthy()
    expect(crosshair!.getAttribute("stroke")).toBe("currentColor")
    expect(crosshair!.getAttribute("class")).toContain("text-emerald-600")
    soloCodex.unmount()

    // Multi-agent day readout omits leading middots so wrapping on 390px 125% never leaves an orphan dot
    const multiView = render(<PlanTokenCapacityCard estimates={SAMPLE_MULTI_ESTIMATES} />)
    fireEvent.click(multiView.getByTestId(tid.botPlanCapacityDay("2026-12-11")))
    const readoutText = multiView.getByTestId(tid.botPlanCapacityMeta).textContent ?? ""
    expect(readoutText).toContain("Claude")
    expect(readoutText).toContain("Codex")
    expect(readoutText).not.toContain("·")
  })

  it("notes partial model price data on a single-agent estimate", () => {
    const partial: PlanTokenCapacityEstimate = {
      ...SAMPLE_MULTI_ESTIMATES[0]!,
      costCoverage: "partial",
    }
    const { getByTestId } = render(<PlanTokenCapacityCard estimates={[partial]} />)
    expect(getByTestId(tid.botPlanCapacityMeta).textContent).toContain(
      "Some models have no price data",
    )
  })
})

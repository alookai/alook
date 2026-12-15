import { describe, expect, it } from "vitest"
import type { DailyQuotaHistoryEntry, QuotaLimit } from "@alook/shared"
import type { BotSummary, BotUsageDay } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"
import { tid } from "@/lib/community/testids"
import { render, within } from "@/test/react-dom-harness"
import type { BotMachineGroup } from "./bot-list-types"
import { BotTokenUsagePanel } from "./bot-token-usage-chart"
import { PlanTokenCapacityCard } from "./plan-token-capacity-view"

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

describe("PlanTokenCapacityCard", () => {
  it("renders nothing when no machine reports supported quota data", () => {
    const group = makeGroup("m1", [], [makeBot("b1", "m1", "claude", [])])
    const { container } = render(<PlanTokenCapacityCard groups={[group]} machineName={() => "MacBook"} />)
    expect(container.firstChild).toBeNull()
  })

  it("renders populated plan estimates alongside collecting state with daily-delta provenance", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      {
        day: "2026-08-01",
        period: "closed",
        metrics: { input: 1_000_000, output: 200_000, cache: 8_800_000 },
      },
      {
        day: "2026-08-02",
        period: "closed",
        metrics: { input: 2_000_000, output: 500_000, cache: 17_500_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-5",
            metrics: { input: 1_800_000, output: 400_000, cache: 15_800_000, cacheRead: 14_000_000, cacheWrite: 1_800_000 },
          },
          {
            backendId: "codex-cli",
            model: "gpt-5.3-codex",
            metrics: { input: 200_000, output: 100_000, cache: 1_700_000 },
          },
        ],
      },
      {
        day: "2026-08-03",
        period: "in_progress",
        metrics: { input: 2_000_000, output: 500_000, cache: 17_500_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-5",
            metrics: { input: 1_800_000, output: 400_000, cache: 15_800_000, cacheRead: 14_000_000, cacheWrite: 1_800_000 },
          },
          {
            backendId: "codex-cli",
            model: "gpt-5.3-codex",
            metrics: { input: 200_000, output: 100_000, cache: 1_700_000 },
          },
        ],
      },
    ]
    const claudeHistory: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-01", planName: "Max", observedAt: "2026-08-01T21:00:00.000Z", limits: [weeklyLimit(10, resetsAt, "claude")] },
      { day: "2026-08-02", planName: "Max", observedAt: "2026-08-02T21:00:00.000Z", limits: [weeklyLimit(20, resetsAt, "claude")] },
      { day: "2026-08-03", planName: "Max", observedAt: "2026-08-03T21:00:00.000Z", limits: [weeklyLimit(30, resetsAt, "claude")] },
    ]
    const codexHistory: DailyQuotaHistoryEntry[] = [
      { day: "2026-08-02", planName: "Plus", observedAt: "2026-08-02T21:00:00.000Z", limits: [weeklyLimit(5, resetsAt, "codex")] },
      { day: "2026-08-03", planName: "Plus", observedAt: "2026-08-03T21:00:00.000Z", limits: [weeklyLimit(7, resetsAt, "codex")] },
    ]
    const quotas: MachineBackendQuota[] = [
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-03T21:00:00.000Z", planName: "Max", limits: claudeHistory[2]!.limits },
        dailyHistory: claudeHistory,
      },
      {
        scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "codex-cli" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "available", observedAt: "2026-08-03T21:00:00.000Z", planName: "Plus", limits: codexHistory[1]!.limits },
        dailyHistory: codexHistory,
      },
    ]

    const { getByTestId } = render(
      <PlanTokenCapacityCard
        groups={[makeGroup("m1", quotas, [makeBot("b1", "m1", "claude", days)])]}
        machineName={() => "MacBook"}
      />,
    )

    const card = getByTestId(tid.botPlanCapacity)
    expect(card.textContent).toContain("Plan capacity")
    expect(card.textContent).toContain("Estimated tokens per full plan")
    const claudeRow = within(getByTestId(tid.botPlanCapacityRow("m1:claude")))
    expect(claudeRow.getByText("Claude")).toBeTruthy()
    expect(claudeRow.getByText("Max")).toBeTruthy()
    expect(claudeRow.getByText("~180M")).toBeTruthy()
    expect(claudeRow.getByText("tokens / full plan")).toBeTruthy()
    expect(claudeRow.getByText("~22M")).toBeTruthy()
    expect(claudeRow.getByText("88%")).toBeTruthy()
    expect(claudeRow.getByText("Based on 2d · 20% quota")).toBeTruthy()
    expect(claudeRow.getByText("API equiv")).toBeTruthy()

    const codexRow = within(getByTestId(tid.botPlanCapacityRow("m1:codex")))
    expect(codexRow.getByText("Codex")).toBeTruthy()
    expect(codexRow.getByText("Plus")).toBeTruthy()
    expect(codexRow.getByText("Collecting")).toBeTruthy()
    expect(codexRow.getByText("Collecting data · 2% / 5% min quota delta")).toBeTruthy()
  })

  it("shows machine labels only when multiple machines share the same plan family", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      { day: "2026-08-01", period: "closed", metrics: { input: 1_000_000, output: 200_000, cache: 3_800_000 } },
      { day: "2026-08-02", period: "in_progress", metrics: { input: 2_000_000, output: 500_000, cache: 7_500_000 } },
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
    const { getByTestId } = render(
      <PlanTokenCapacityCard
        groups={[
          makeGroup("m1", [mkQuota("m1")], [makeBot("b1", "m1", "claude", days)]),
          makeGroup("m2", [mkQuota("m2")], [makeBot("b2", "m2", "claude", days)]),
        ]}
        machineName={(id) => (id === "m1" ? "MacBook Pro" : "Studio Linux")}
      />,
    )
    expect(getByTestId(tid.botPlanCapacityRow("m1:claude")).textContent).toContain("Weekly limit · MacBook Pro")
    expect(getByTestId(tid.botPlanCapacityRow("m2:claude")).textContent).toContain("Weekly limit · Studio Linux")
  })

  it("renders Plan capacity as a standalone bottom card below Top usage and omits it when no quota exists", () => {
    const resetsAt = "2026-08-08T10:00:00.000Z"
    const days: BotUsageDay[] = [
      { day: "2026-08-01", period: "closed", metrics: { input: 1_000_000, output: 200_000, cache: 8_800_000 } },
      { day: "2026-08-02", period: "in_progress", metrics: { input: 2_000_000, output: 400_000, cache: 15_600_000 } },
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
    expect(withQuota.getByTestId(tid.botPlanCapacityRow("m1:claude")).textContent).toContain("~180M")
    expect(withQuota.getByTestId(tid.botPlanCapacityRow("m1:claude")).textContent).toContain("Based on 1d · 10% quota")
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

  it("floors collecting progress below the 5% threshold so 4.95% renders as 4.9% / 5%", () => {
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
            estimatedTokensPerFullPlan: null,
            uncachedTokensPerFullPlan: null,
            cachedTokensPerFullPlan: null,
            cacheSharePct: null,
            estimatedUsdPerFullPlan: null,
            costCoverage: "none",
            totalQuotaDeltaPct: 4.95,
            totalMatchedTokens: 5_000_000,
            matchedDays: 1,
          },
        ]}
      />,
    )
    const row = within(getByTestId(tid.botPlanCapacityRow("m1:claude")))
    expect(row.getByText("Collecting")).toBeTruthy()
    expect(row.getByText("Collecting data · 4.9% / 5% min quota delta")).toBeTruthy()
  })
})

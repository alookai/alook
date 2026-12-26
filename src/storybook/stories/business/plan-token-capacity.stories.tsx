import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent } from "storybook/test"
import { calendarDayKeyDaysAgo, estimateBreakdownCostUsd, type DailyQuotaHistoryEntry, type QuotaLimit } from "@alook/shared"
import { BotTokenUsagePanel } from "@/components/community/bots/bot-token-usage-chart"
import type { UsageWindowDays } from "@/components/community/bots/bot-token-usage-model"
import type { BotMachineGroup } from "@/components/community/bots/bot-list-types"
import { PlanTokenCapacityCard } from "@/components/community/bots/plan-token-capacity-view"
import { HOME_TAB_COLUMN_CLASS } from "@/components/community/home-tab-layout"
import type { BotSummary, BotTokenUsage } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const ANCHOR_DAY = "2026-12-14"
const dayAt = (daysAgo: number) => calendarDayKeyDaysAgo(ANCHOR_DAY, daysAgo)

const CLAUDE_TARGET_USD: Readonly<Record<number, number>> = {
  18: 268,
  17: 258,
  16: 264,
  15: 252,
  14: 244,
  12: 236,
  11: 228,
  10: 234,
  9: 222,
  8: 214,
  7: 210,
  5: 204,
  4: 196,
  3: 200,
  2: 192,
  1: 188,
  0: 185,
}

const CODEX_TARGET_USD: Readonly<Record<number, number>> = {
  18: 124,
  17: 136,
  16: 130,
  15: 144,
  14: 138,
  12: 122,
  10: 128,
  9: 146,
  8: 139,
  7: 126,
  5: 118,
  4: 132,
  3: 142,
  2: 134,
  1: 121,
  0: 129,
}

function rollingWeekly(productId: string, usedPercent: number, resetsAt: string): QuotaLimit {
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

function rollingFiveHour(productId: string, usedPercent: number, resetsAt: string): QuotaLimit {
  return {
    bucket: {
      limitId: `${productId}-5h`,
      product: { kind: "reported", id: productId, displayName: productId },
      model: { kind: "not_applicable" },
      window: { kind: "rolling", durationSeconds: 18_000, displayName: "5-hour" },
    },
    usedPercent,
    resetsAt,
  }
}

function buildRealisticUsage(
  scale: number,
  backend: "claude" | "codex-cli" | "agy",
  idleOffsets: readonly number[] = [],
): BotTokenUsage {
  const model = backend === "claude"
    ? "claude-sonnet-4-5"
    : backend === "codex-cli"
      ? "gpt-5.3-codex"
      : "gemini-2.5-pro"
  const idleSet = new Set(idleOffsets)
  return {
    capability: "supported",
    days: Array.from({ length: 30 }, (_, idx) => {
      const offset = 29 - idx
      const day = dayAt(offset)
      if (offset > 20) {
        return { day, period: "closed" as const, metrics: { input: null, output: null, cache: null } }
      }
      if (idleSet.has(offset)) {
        return { day, period: "closed" as const, metrics: { input: 0, output: 0, cache: 0, activeMs: 0 } }
      }
      const wave = 0.8 + ((offset * 13) % 5) * 0.1
      const input = Math.round(scale * 1_650_000 * wave)
      const output = Math.round(scale * 350_000 * wave)
      const cache = Math.round(scale * 14_200_000 * wave)
      const cacheRead = Math.round(cache * 0.89)
      const cacheWrite = cache - cacheRead
      const activeMs = Math.round((42 + ((offset * 17) % 55)) * 60_000)
      return {
        day,
        period: offset === 0 ? "in_progress" as const : "closed" as const,
        metrics: { input, output, cache, activeMs },
        breakdowns: [
          {
            backendId: backend,
            model,
            metrics: { input, output, cache, cacheRead, cacheWrite, activeMs },
          },
        ],
      }
    }),
  }
}

function usageUsdByDay(usage: BotTokenUsage): Map<string, number> {
  const map = new Map<string, number>()
  for (const day of usage.days) {
    let usd = 0
    for (const entry of day.breakdowns ?? []) {
      const est = estimateBreakdownCostUsd(entry)
      if (est) usd += est.usd
    }
    map.set(day.day, usd)
  }
  return map
}

function buildMultiCycleHistory(
  productId: string,
  planName: string,
  usage: BotTokenUsage,
  targetUsdByOffset: Readonly<Record<number, number>>,
  fallbackStep: number,
): DailyQuotaHistoryEntry[] {
  const cycleResets = [
    `${dayAt(13)}T09:00:00.000Z`,
    `${dayAt(6)}T09:00:00.000Z`,
    `${calendarDayKeyDaysAgo(ANCHOR_DAY, -1)}T09:00:00.000Z`,
  ]
  const usdByDay = usageUsdByDay(usage)
  const out: DailyQuotaHistoryEntry[] = []
  let activeCycle = -1
  let used = 0

  for (let offset = 19; offset >= 0; offset -= 1) {
    const day = dayAt(offset)
    const cycleIdx = offset >= 14 ? 0 : offset >= 7 ? 1 : 2
    if (cycleIdx !== activeCycle) {
      activeCycle = cycleIdx
      used = 9.5 + cycleIdx * 0.8
    } else {
      const targetUsd = targetUsdByOffset[offset]
      const dayUsd = usdByDay.get(day) ?? 0
      const step = targetUsd && dayUsd > 0
        ? Math.max(1.2, Math.round((dayUsd / targetUsd) * 1000) / 10)
        : dayUsd === 0
          ? 0
          : fallbackStep
      used = Math.min(96, Math.round((used + step) * 10) / 10)
    }
    const resetsAt = cycleResets[cycleIdx]!
    out.push({
      day,
      planName,
      observedAt: `${day}T21:15:00.000Z`,
      limits: [
        rollingFiveHour(productId, (offset * 17 + 12) % 72, `${day}T23:55:00.000Z`),
        rollingWeekly(productId, used, resetsAt),
      ],
    })
  }
  return out
}

const CLAUDE_USAGE = buildRealisticUsage(1.25, "claude")
const CODEX_USAGE = buildRealisticUsage(1.02, "codex-cli", [11])
const AGY_USAGE = buildRealisticUsage(0.18, "agy")

const CLAUDE_HISTORY = buildMultiCycleHistory("claude", "Max", CLAUDE_USAGE, CLAUDE_TARGET_USD, 11.4)
const CODEX_HISTORY = buildMultiCycleHistory("codex", "Pro", CODEX_USAGE, CODEX_TARGET_USD, 10.2)
const AGY_COLLECTING_RESET = `${calendarDayKeyDaysAgo(ANCHOR_DAY, -5)}T09:00:00.000Z`

const MAC_QUOTAS: MachineBackendQuota[] = [
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "claude" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: { status: "available", observedAt: `${ANCHOR_DAY}T21:15:00.000Z`, planName: "Max", limits: CLAUDE_HISTORY.at(-1)!.limits },
    dailyHistory: CLAUDE_HISTORY,
  },
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "codex-cli" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: { status: "available", observedAt: `${ANCHOR_DAY}T21:15:00.000Z`, planName: "Pro", limits: CODEX_HISTORY.at(-1)!.limits },
    dailyHistory: CODEX_HISTORY,
  },
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "agy" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: {
      status: "available",
      observedAt: `${ANCHOR_DAY}T21:15:00.000Z`,
      limits: [
        {
          bucket: {
            limitId: "gemini-weekly",
            product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
            model: { kind: "reported", id: "Gemini Models" },
            window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly limit" },
          },
          usedPercent: 3.5,
          resetsAt: AGY_COLLECTING_RESET,
        },
      ],
    },
    dailyHistory: [
      {
        day: dayAt(1),
        observedAt: `${dayAt(1)}T20:00:00.000Z`,
        limits: [
          {
            bucket: {
              limitId: "gemini-weekly",
              product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
              model: { kind: "reported", id: "Gemini Models" },
              window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly limit" },
            },
            usedPercent: 1.1,
            resetsAt: AGY_COLLECTING_RESET,
          },
        ],
      },
      {
        day: ANCHOR_DAY,
        observedAt: `${ANCHOR_DAY}T21:15:00.000Z`,
        limits: [
          {
            bucket: {
              limitId: "gemini-weekly",
              product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
              model: { kind: "reported", id: "Gemini Models" },
              window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly limit" },
            },
            usedPercent: 3.5,
            resetsAt: AGY_COLLECTING_RESET,
          },
        ],
      },
    ],
  },
]

const BOTS: BotSummary[] = [
  {
    id: "bot-evan",
    name: "Evan You",
    description: "Frontend architect",
    image: null,
    avatarVersion: 0,
    machineId: "m-mac",
    runtime: "claude",
    modelName: "claude-sonnet-4-5",
    reasoningEffort: "high",
    runtimeConfigRevision: 2,
    isActive: true,
    presence: "online",
    usage: CLAUDE_USAGE,
  },
  {
    id: "bot-claudette",
    name: "Claudette",
    description: "Reviewer and coordinator",
    image: null,
    avatarVersion: 0,
    machineId: "m-mac",
    runtime: "codex-cli",
    modelName: "gpt-5.3-codex",
    reasoningEffort: "medium",
    runtimeConfigRevision: 1,
    isActive: true,
    presence: "online",
    usage: CODEX_USAGE,
  },
  {
    id: "bot-alli",
    name: "Alli",
    description: "Product designer",
    image: null,
    avatarVersion: 0,
    machineId: "m-mac",
    runtime: "agy",
    modelName: "gemini-2.5-pro",
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    isActive: true,
    presence: "online",
    usage: AGY_USAGE,
  },
]

const SAMPLE_GROUPS: BotMachineGroup[] = [
  {
    machineId: "m-mac",
    machine: {
      id: "m-mac",
      displayName: "Gus's MacBook",
      hostname: "gus-mbp",
      status: "online",
      quota: MAC_QUOTAS,
    } as unknown as MachineSummary,
    bots: BOTS,
  },
]

const machineName = (id: string) => (id === "m-mac" ? "Gus's MacBook" : "Studio Linux")

function UsageTabPreview() {
  const [windowDays, setWindowDays] = useState<UsageWindowDays>(30)
  return (
    <div className="min-h-screen bg-background p-4 sm:p-6">
      <div className={cn(HOME_TAB_COLUMN_CLASS, "flex flex-col gap-4")}>
        <BotTokenUsagePanel
          groups={SAMPLE_GROUPS}
          machineName={machineName}
          windowDays={windowDays}
          onWindowDaysChange={setWindowDays}
        />
      </div>
    </div>
  )
}

function CapacityCardPreview() {
  return (
    <div className="min-h-screen bg-background p-6">
      <div className={cn(HOME_TAB_COLUMN_CLASS, "flex flex-col gap-4")}>
        <PlanTokenCapacityCard groups={SAMPLE_GROUPS} machineName={machineName} />
      </div>
    </div>
  )
}

async function assertBottomCapacityCard(canvasElement: HTMLElement, expectedCards = 3) {
  await document.fonts.ready
  const cards = canvasElement.querySelectorAll<HTMLElement>('[data-shell="cassette"]')
  await expect(cards.length).toBe(expectedCards)
  const card = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.botPlanCapacity}"]`)
  await expect(card).not.toBeNull()
  await expect(cards[cards.length - 1]).toBe(card)
  await expect(card!.scrollWidth).toBeLessThanOrEqual(card!.clientWidth + 1)

  // USD-only UI & retired "/ full plan": no token labels or "/ full plan" anywhere inside Plan capacity card
  await expect(card!.textContent ?? "").not.toMatch(/\btokens?\b|\bUncached\b|\bCached\b|\/ full plan/i)

  const switcher = card!.querySelector<HTMLElement>(`[data-testid="${tid.botPlanCapacitySwitcher}"]`)
  const claudeBadge = card!.querySelector<HTMLButtonElement>(`[data-testid="${tid.botPlanCapacityAgent("m-mac:claude")}"]`)
  const codexBadge = card!.querySelector<HTMLButtonElement>(`[data-testid="${tid.botPlanCapacityAgent("m-mac:codex")}"]`)
  const agyBadge = card!.querySelector<HTMLButtonElement>(`[data-testid="${tid.botPlanCapacityAgent("m-mac:agy")}"]`)
  const metaLine = card!.querySelector<HTMLElement>(`[data-testid="${tid.botPlanCapacityMeta}"]`)
  await expect(switcher).not.toBeNull()
  await expect(claudeBadge).not.toBeNull()
  await expect(codexBadge).not.toBeNull()
  await expect(agyBadge).not.toBeNull()
  await expect(metaLine).not.toBeNull()

  // Default: unified KPI badges show 30d avg directly inside badges; Claude + Codex ON, Antigravity OFF
  await expect(claudeBadge!.getAttribute("aria-pressed")).toBe("true")
  await expect(claudeBadge!.textContent).toContain("/wk")
  await expect(codexBadge!.getAttribute("aria-pressed")).toBe("true")
  await expect(codexBadge!.textContent).toContain("/wk")
  await expect(agyBadge!.getAttribute("aria-pressed")).toBe("false")
  await expect(agyBadge!.textContent).toContain("Collecting")

  const docPos = (el: Element) => {
    const r = el.getBoundingClientRect()
    return { x: r.x + window.scrollX, y: r.y + window.scrollY }
  }
  const switcherBefore = docPos(switcher!)

  // Shared day inspection compares BOTH agents with /wk cycle units and <= 0.5px height shift
  const inspectDay = dayAt(3)
  const dayButton = card!.querySelector<HTMLButtonElement>(`[data-testid="${tid.botPlanCapacityDay(inspectDay)}"]`)
  await expect(dayButton).not.toBeNull()

  const heightBefore = card!.getBoundingClientRect().height
  await userEvent.click(dayButton!)
  await expect(metaLine!.textContent).toContain("Claude")
  await expect(metaLine!.textContent).toContain("Codex")
  await expect(metaLine!.textContent).toContain("/wk")
  await expect(metaLine!.textContent ?? "").not.toMatch(/\+\d|API equiv/i)
  const heightDuring = card!.getBoundingClientRect().height
  await expect(Math.abs(heightDuring - heightBefore)).toBeLessThanOrEqual(0.5)

  await userEvent.click(dayButton!)
  await expect(metaLine!.textContent).toContain("Comparing 2 agents")
  const heightAfter = card!.getBoundingClientRect().height
  await expect(Math.abs(heightAfter - heightBefore)).toBeLessThanOrEqual(0.5)

  // Toggle Collecting agent ON alongside ready agents -> coordinate-locked badge row
  await userEvent.click(agyBadge!)
  await expect(agyBadge!.getAttribute("aria-pressed")).toBe("true")
  await expect(card!.textContent).toContain("Collecting data ·")
  const switcherWithAgy = docPos(switcher!)
  await expect(Math.abs(switcherWithAgy.x - switcherBefore.x)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(switcherWithAgy.y - switcherBefore.y)).toBeLessThanOrEqual(0.5)
  await userEvent.click(agyBadge!)
  await expect(agyBadge!.getAttribute("aria-pressed")).toBe("false")

  // Deselect Codex -> single-agent Claude mode keeps exact card height (<= 0.5px) & coordinate-locked badges
  await userEvent.click(codexBadge!)
  await expect(codexBadge!.getAttribute("aria-pressed")).toBe("false")
  await expect(claudeBadge!.getAttribute("aria-pressed")).toBe("true")
  const heightSingle = card!.getBoundingClientRect().height
  await expect(Math.abs(heightSingle - heightBefore)).toBeLessThanOrEqual(0.5)
  const switcherSingle = docPos(switcher!)
  await expect(Math.abs(switcherSingle.x - switcherBefore.x)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(switcherSingle.y - switcherBefore.y)).toBeLessThanOrEqual(0.5)

  // Single-agent day inspection shows plain-English causal readout with <= 0.5px height shift
  const singleMetaLine = card!.querySelector<HTMLElement>(`[data-testid="${tid.botPlanCapacityMeta}"]`)
  const singleDayButton = card!.querySelector<HTMLButtonElement>(`[data-testid="${tid.botPlanCapacityDay(inspectDay)}"]`)
  await expect(singleMetaLine).not.toBeNull()
  await expect(singleDayButton).not.toBeNull()
  await userEvent.click(singleDayButton!)
  await expect(singleMetaLine!.textContent ?? "").toMatch(/\/wk\s*\(\$[\d,.]+\+? for [\d.]+% of limit\)/)
  await expect(singleMetaLine!.textContent ?? "").not.toMatch(/\+\d|API equiv/i)
  const heightSingleInspect = card!.getBoundingClientRect().height
  await expect(Math.abs(heightSingleInspect - heightBefore)).toBeLessThanOrEqual(0.5)
  await userEvent.click(singleDayButton!)

  // Clicking last remaining active badge (Claude) is a no-op
  await userEvent.click(claudeBadge!)
  await expect(claudeBadge!.getAttribute("aria-pressed")).toBe("true")

  // Restore default Claude + Codex comparison state
  await userEvent.click(codexBadge!)
  await expect(codexBadge!.getAttribute("aria-pressed")).toBe("true")
  codexBadge!.blur()
}

const meta = {
  title: "Web/Business/Plan token capacity",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

export const UsageTabLight: Story = {
  render: () => <UsageTabPreview />,
  play: async ({ canvasElement }) => {
    await assertBottomCapacityCard(canvasElement)
  },
}

export const UsageTabDark: Story = {
  globals: { theme: "dark" },
  render: () => <UsageTabPreview />,
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await assertBottomCapacityCard(canvasElement)
  },
}

export const CapacityCardOnly: Story = {
  render: () => <CapacityCardPreview />,
  play: async ({ canvasElement }) => {
    await assertBottomCapacityCard(canvasElement, 1)
  },
}

export const MobileLight: Story = {
  parameters: { viewport: { defaultViewport: "mobile1" } },
  render: () => <UsageTabPreview />,
  play: async ({ canvasElement }) => {
    await assertBottomCapacityCard(canvasElement)
  },
}

export const MobileDark: Story = {
  globals: { theme: "dark" },
  parameters: { viewport: { defaultViewport: "mobile1" } },
  render: () => <UsageTabPreview />,
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await assertBottomCapacityCard(canvasElement)
  },
}

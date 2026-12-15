import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect } from "storybook/test"
import { calendarDayKeyDaysAgo, type DailyQuotaHistoryEntry, type QuotaLimit } from "@alook/shared"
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

function buildRealisticUsage(scale: number, backend: "claude" | "codex-cli" | "agy"): BotTokenUsage {
  const model = backend === "claude"
    ? "claude-sonnet-4-5"
    : backend === "codex-cli"
      ? "gpt-5.3-codex"
      : "gemini-2.5-pro"
  return {
    capability: "supported",
    days: Array.from({ length: 30 }, (_, idx) => {
      const offset = 29 - idx
      const day = dayAt(offset)
      if (offset > 20) {
        return { day, period: "closed" as const, metrics: { input: null, output: null, cache: null } }
      }
      if (offset === 11) {
        return { day, period: "closed" as const, metrics: { input: 0, output: 0, cache: 0, activeMs: 0 } }
      }
      const wave = 0.78 + ((offset * 13) % 5) * 0.11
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

function buildMultiCycleHistory(
  productId: string,
  planName: string,
  dailyStep: number,
): DailyQuotaHistoryEntry[] {
  const cycleResets = [
    `${dayAt(13)}T09:00:00.000Z`,
    `${dayAt(6)}T09:00:00.000Z`,
    `${calendarDayKeyDaysAgo(ANCHOR_DAY, -1)}T09:00:00.000Z`,
  ]
  const out: DailyQuotaHistoryEntry[] = []
  for (let offset = 19; offset >= 0; offset -= 1) {
    const day = dayAt(offset)
    const cycleIdx = offset >= 14 ? 0 : offset >= 7 ? 1 : 2
    const dayInCycle = cycleIdx === 0 ? 19 - offset : cycleIdx === 1 ? 13 - offset : 6 - offset
    const used = Math.min(96, Math.round((dayInCycle + 1) * dailyStep * 10) / 10)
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

const CLAUDE_HISTORY = buildMultiCycleHistory("claude", "Max", 11.4)
const CODEX_HISTORY = buildMultiCycleHistory("codex", "Pro", 10.2)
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
    usage: buildRealisticUsage(1.35, "claude"),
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
    usage: buildRealisticUsage(0.95, "codex-cli"),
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
    usage: buildRealisticUsage(0.18, "agy"),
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

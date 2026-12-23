"use client"

import { useState } from "react"
import {
  calendarDayKeyDaysAgo,
  estimateBreakdownCostUsd,
  type DailyQuotaHistoryEntry,
  type QuotaLimit,
} from "@alook/shared"
import { BarChart3, Bot } from "@/components/icons/lucide"
import type { BotMachineGroup } from "@/components/community/bots/bot-list-types"
import { BotTokenUsagePanel } from "@/components/community/bots/bot-token-usage-chart"
import type { UsageWindowDays } from "@/components/community/bots/bot-token-usage-model"
import { PlanTokenCapacityCard } from "@/components/community/bots/plan-token-capacity-view"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotSummary, BotTokenUsage } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"

const ANCHOR_DAY = "2026-12-23"
const dayAt = (daysAgo: number) => calendarDayKeyDaysAgo(ANCHOR_DAY, daysAgo)

const CLAUDE_TARGET_USD: Readonly<Record<number, number>> = {
  18: 268, 17: 258, 16: 264, 15: 252, 14: 244, 12: 236, 11: 228, 10: 234,
  9: 222, 8: 214, 7: 210, 5: 204, 4: 196, 3: 200, 2: 192, 1: 188, 0: 185,
}
const CODEX_TARGET_USD: Readonly<Record<number, number>> = {
  18: 124, 17: 136, 16: 130, 15: 144, 14: 138, 12: 122, 10: 128, 9: 146,
  8: 139, 7: 126, 5: 118, 4: 132, 3: 142, 2: 134, 1: 121, 0: 129,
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
  const model = backend === "claude" ? "claude-opus-4-6" : backend === "codex-cli" ? "gpt-5.4" : "gemini-2.5-pro"
  const idleSet = new Set(idleOffsets)
  return {
    capability: "supported",
    days: Array.from({ length: 30 }, (_, idx) => {
      const offset = 29 - idx
      const day = dayAt(offset)
      if (offset > 20) return { day, period: "closed" as const, metrics: { input: null, output: null, cache: null } }
      if (idleSet.has(offset)) return { day, period: "closed" as const, metrics: { input: 0, output: 0, cache: 0, activeMs: 0 } }
      const wave = 0.78 + ((offset * 13) % 6) * 0.11
      const input = Math.round(scale * 1_650_000 * wave)
      const output = Math.round(scale * 360_000 * wave)
      const cache = Math.round(scale * 14_200_000 * wave)
      const cacheRead = Math.round(cache * 0.89)
      const cacheWrite = cache - cacheRead
      const activeMs = Math.round((46 + ((offset * 17) % 58)) * 60_000)
      return {
        day,
        period: offset === 0 ? "in_progress" as const : "closed" as const,
        metrics: { input, output, cache, activeMs },
        breakdowns: [{ backendId: backend, model, metrics: { input, output, cache, cacheRead, cacheWrite, activeMs } }],
      }
    }),
  }
}

function buildHistory(
  productId: string,
  planName: string,
  usage: BotTokenUsage,
  targetUsd: Readonly<Record<number, number>>,
  fallbackStep: number,
): DailyQuotaHistoryEntry[] {
  const cycleResets = [
    `${dayAt(13)}T09:00:00.000Z`,
    `${dayAt(6)}T09:00:00.000Z`,
    `${calendarDayKeyDaysAgo(ANCHOR_DAY, -1)}T09:00:00.000Z`,
  ]
  const usdByDay = new Map<string, number>()
  for (const d of usage.days) {
    let u = 0
    for (const b of d.breakdowns ?? []) {
      const est = estimateBreakdownCostUsd(b)
      if (est) u += est.usd
    }
    usdByDay.set(d.day, u)
  }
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
      const target = targetUsd[offset]
      const dayUsd = usdByDay.get(day) ?? 0
      const step = target && dayUsd > 0
        ? Math.max(1.2, Math.round((dayUsd / target) * 1000) / 10)
        : dayUsd === 0
          ? 0
          : fallbackStep
      used = Math.min(96, Math.round((used + step) * 10) / 10)
    }
    out.push({
      day,
      planName,
      observedAt: `${day}T21:15:00.000Z`,
      limits: [
        rollingFiveHour(productId, (offset * 17 + 12) % 72, `${day}T23:55:00.000Z`),
        rollingWeekly(productId, used, cycleResets[cycleIdx]!),
      ],
    })
  }
  return out
}

function buildUsageGroups(): BotMachineGroup[] {
  const claudeUsage = buildRealisticUsage(1.25, "claude")
  const codexUsage = buildRealisticUsage(0.95, "codex-cli", [11])
  const agyUsage = buildRealisticUsage(0.32, "agy")
  const claudeHistory = buildHistory("claude", "Max", claudeUsage, CLAUDE_TARGET_USD, 11.4)
  const codexHistory = buildHistory("codex", "Pro", codexUsage, CODEX_TARGET_USD, 10.2)
  const quotas: MachineBackendQuota[] = [
    {
      scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: `${ANCHOR_DAY}T21:15:00.000Z`, planName: "Max", limits: claudeHistory.at(-1)!.limits },
      dailyHistory: claudeHistory,
    },
    {
      scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "codex-cli" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "available", observedAt: `${ANCHOR_DAY}T21:15:00.000Z`, planName: "Pro", limits: codexHistory.at(-1)!.limits },
      dailyHistory: codexHistory,
    },
  ]
  const bots: BotSummary[] = [
    { id: "bot-alli", name: "Alli", description: "Frontend & UI", image: "avatar:beam:Alli", avatarVersion: 0, machineId: "m-mac", runtime: "claude", modelName: "opus-latest", reasoningEffort: "high", runtimeConfigRevision: 2, isActive: true, presence: "online", usage: claudeUsage },
    { id: "bot-claudette", name: "Claudette", description: "Code reviewer", image: "avatar:beam:Claudette", avatarVersion: 0, machineId: "m-mac", runtime: "codex-cli", modelName: "codex-latest", reasoningEffort: "medium", runtimeConfigRevision: 1, isActive: true, presence: "online", usage: codexUsage },
    { id: "bot-austina", name: "Austina", description: "Research & docs", image: "avatar:beam:Austina", avatarVersion: 0, machineId: "m-mac", runtime: "agy", modelName: "gemini-latest", reasoningEffort: null, runtimeConfigRevision: 1, isActive: true, presence: "online", usage: agyUsage },
  ]
  return [
    {
      machineId: "m-mac",
      machine: { id: "m-mac", displayName: "Gus’s MacBook Pro", hostname: "gus-mbp", status: "online", quota: quotas } as unknown as MachineSummary,
      bots,
    },
  ]
}

export function UsageCapture() {
  const [usageGroups] = useState(() => buildUsageGroups())
  const [windowDays, setWindowDays] = useState<UsageWindowDays>(30)

  return (
    <>
      <section id="capture-usage" className="feature-canvas usage-canvas capture-static">
        <div className="tn-window usage-window">
          <div className="flex size-full flex-col bg-background px-7 py-5">
            <header className="mb-3 flex items-center justify-between gap-4">
              <div>
                <div className="font-heading text-xl font-semibold leading-tight tracking-tight text-foreground">
                  My Bots · Usage
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Track tokens, active time, estimated spend, and plan capacity across every local harness.
                </p>
              </div>
              <Tabs value="usage" className="shrink-0">
                <TabsList aria-label="My Bots sections" className="w-fit shrink-0">
                  <TabsTrigger value="manage" className="min-h-8 px-3 text-xs">
                    <Bot aria-hidden="true" className="size-3.5" />Manage
                  </TabsTrigger>
                  <TabsTrigger value="usage" className="min-h-8 px-3 text-xs">
                    <BarChart3 aria-hidden="true" className="size-3.5" />Usage
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </header>
            <div className="usage-panel-scale flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              <BotTokenUsagePanel
                groups={usageGroups}
                machineName={() => "Gus’s MacBook Pro"}
                windowDays={windowDays}
                onWindowDaysChange={setWindowDays}
              />
            </div>
          </div>
        </div>

        <div className="tn-sticker usage-capacity-card">
          <div className="usage-cap-scale">
            <PlanTokenCapacityCard groups={usageGroups} machineName={() => "Gus’s MacBook Pro"} />
          </div>
        </div>
      </section>

      <style jsx global>{`
        .usage-window {
          position: absolute;
          top: 26px;
          left: 30px;
          width: 860px;
          height: 662px;
        }

        .usage-panel-scale {
          zoom: 0.88;
        }

        .usage-capacity-card {
          position: absolute;
          z-index: 4;
          right: 26px;
          bottom: 26px;
          width: 496px;
          padding: 8px;
          transform: rotate(1.1deg);
        }

        .usage-capacity-card [data-shell="cassette"] {
          border: 0 !important;
          box-shadow: none !important;
        }

        .usage-cap-scale {
          zoom: 0.88;
        }
      `}</style>
    </>
  )
}

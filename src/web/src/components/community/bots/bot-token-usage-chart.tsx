"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMemo, type ReactNode } from "react"
import { isPresenceOnline } from "@alook/shared"
import { Activity, BarChart3, Bot as BotIcon, Brain, ChevronLeft, ChevronRight, Monitor, Terminal } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { BotSummary } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import { PlanTokenCapacityCard } from "./plan-token-capacity-view"
import {
  formatActiveDuration,
  formatCompactTokens,
  formatEstimatedCostSummary,
  formatModelRateLine,
  rollupBotUsage,
  rollupBreakdownsUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  sortBotUsageByActiveTime,
  type EstimatedCostSummary,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"
import { InteractiveUsageChart, type UsageChartSeriesSummary } from "./bot-token-usage-series-chart"

const LEADERBOARD_PAGE_SIZE = 5
const METER_BLOCKS = 10

type BoardTab = "bot" | "machine" | "agent" | "model"

const BOARD_TABS: ReadonlyArray<{
  value: BoardTab
  label: string
  columnLabel: string
  countUnit: string
  icon: typeof BotIcon
}> = [
  { value: "bot", label: "By bot", columnLabel: "Bot", countUnit: "bots", icon: BotIcon },
  { value: "machine", label: "By machine", columnLabel: "Machine", countUnit: "machines", icon: Monitor },
  { value: "agent", label: "By agent", columnLabel: "Agent", countUnit: "agents", icon: Terminal },
  { value: "model", label: "By model", columnLabel: "Model", countUnit: "models", icon: Brain },
]

function pluralCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

function modelLogoProvider(model: string | null, backendId: string): string {
  if (model) {
    const normalized = model.toLowerCase()
    if (/(^|[/:_-])(claude|anthropic|opus|sonnet|haiku)/.test(normalized)) return "claude"
    if (/(^|[/:_-])(gpt|openai|o1|o3|o4|codex)/.test(normalized)) return "openai"
    if (/(^|[/:_-])gemini/.test(normalized)) return "gemini"
    if (/(^|[/:_-])grok/.test(normalized)) return "grok"
    if (/(^|[/:_-])(kimi|moonshot)/.test(normalized)) return "kimi"
  }
  return backendId
}

function formatOrdinalRank(rank: number): string {
  const mod100 = rank % 100
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`
  const mod10 = rank % 10
  if (mod10 === 1) return `${rank}st`
  if (mod10 === 2) return `${rank}nd`
  if (mod10 === 3) return `${rank}rd`
  return `${rank}th`
}

const RANK_BADGE_VARIANTS = { 1: "default", 2: "secondary", 3: "outline" } as const

function RankBadge({ rank }: { rank: number }) {
  const label = formatOrdinalRank(rank)
  const variant = RANK_BADGE_VARIANTS[rank as keyof typeof RANK_BADGE_VARIANTS]
  if (variant) {
    return (
      <Badge variant={variant} className={cn("w-10 justify-center px-1.5 font-mono tabular-nums", rank === 3 && "text-muted-foreground")}>
        {label}
      </Badge>
    )
  }
  return (
    <span className="inline-flex w-10 shrink-0 items-center justify-center font-mono text-xs tabular-nums text-muted-foreground">
      {label}
    </span>
  )
}

function RetroStepMeter({ value, peak, rank }: { value: number; peak: number; rank: number }) {
  const filled = peak > 0 && value > 0
    ? Math.max(1, Math.round((value / peak) * METER_BLOCKS))
    : 0
  const fillClass = rank === 1
    ? "bg-primary"
    : rank <= 3
      ? "bg-primary/65"
      : "bg-foreground/30"
  return (
    <span aria-hidden className="hidden items-center gap-0.5 sm:inline-flex">
      {Array.from({ length: METER_BLOCKS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "h-2.5 w-2 rounded-xs transition-colors motion-reduce:transition-none",
            index < filled ? fillClass : "bg-muted",
          )}
        />
      ))}
    </span>
  )
}

function DetailMetricTabs({
  value,
  onChange,
  metricTestId = tid.botUsageDetailMetric,
}: {
  value: UsageMetricMode
  onChange: (next: UsageMetricMode) => void
  metricTestId?: (metric: UsageMetricMode) => string
}) {
  return (
    <Tabs value={value} onValueChange={(next) => { if (next === "tokens" || next === "active_time") onChange(next) }}>
      <TabsList className="h-auto w-fit shrink-0 p-0.5">
        <TabsTrigger value="tokens" data-testid={metricTestId("tokens")} className="min-h-10 px-3 text-xs sm:min-h-7 sm:px-2.5">
          Tokens
        </TabsTrigger>
        <TabsTrigger value="active_time" data-testid={metricTestId("active_time")} className="min-h-10 px-3 text-xs sm:min-h-7 sm:px-2.5">
          Agent time
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

function UsageMetricCell({
  variant,
  metricMode = "tokens",
  total,
  activeMs = 0,
  activeSharePct,
  cost,
  unpricedLabel,
}: {
  variant: "leaderboard" | "dialog"
  metricMode?: UsageMetricMode
  total: number
  activeMs?: number
  activeSharePct?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
}) {
  const isActiveMode = metricMode === "active_time"
  const isLeaderboard = variant === "leaderboard"
  const primaryLabel = isActiveMode ? formatActiveDuration(activeMs) : formatCompactTokens(total)
  const secondaryLabel = isActiveMode
    ? (total > 0 ? `${formatCompactTokens(total)} tok` : (activeSharePct && activeSharePct > 0 ? `${activeSharePct}%` : null))
    : (formatEstimatedCostSummary(cost) ?? unpricedLabel ?? (isLeaderboard && total === 0 && activeMs > 0 ? formatActiveDuration(activeMs) : null))

  const stack = (
    <span className={cn("flex flex-col items-end leading-tight", !isLeaderboard && "w-20 shrink-0")}>
      <span className={cn(
        "whitespace-nowrap font-mono font-semibold tabular-nums",
        isLeaderboard
          ? cn("text-sm", isActiveMode && activeMs <= 0 ? "text-muted-foreground" : "text-foreground")
          : "text-xs text-foreground",
      )}>
        {primaryLabel}
      </span>
      {secondaryLabel && (
        <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
          {secondaryLabel}
        </span>
      )}
    </span>
  )

  if (!isLeaderboard) return stack
  return (
    <span className="flex shrink-0 items-center justify-end gap-1.5">
      {stack}
      <ChevronRight className="size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5" />
    </span>
  )
}

function useScopedAtom<T>(scope: string, defaultValue: T) {
  const [selection, setSelection] = useAtom(
    useCreateAtom<{ scope: string; value: T } | null>(null),
  )
  const value = selection?.scope === scope ? selection.value : defaultValue
  const setValue = (next: T) => {
    setSelection(next === null ? null : { scope, value: next })
  }
  return [value, setValue] as const
}

function ProviderBadgeIcon({ provider, size = "sm" }: { provider: string; size?: "sm" | "md" }) {
  return (
    <span className={cn(
      "grid shrink-0 place-items-center rounded-md bg-secondary text-foreground",
      size === "md" ? "size-7" : "size-6",
    )}>
      <ProviderLogo provider={provider} className={size === "md" ? "size-4" : "size-3.5"} />
    </span>
  )
}

type RankedDetailRow = {
  key: string
  label: string
  icon: ReactNode
  total: number
  cost: EstimatedCostSummary
  onSelect: () => void
}

function UsageDetailDialogShell({
  testId,
  title,
  titleClassName,
  description,
  headerExtra,
  beforeScroll,
  onClose,
  children,
}: {
  testId: string
  title: ReactNode
  titleClassName?: string
  description: string
  headerExtra?: ReactNode
  beforeScroll?: ReactNode
  onClose: () => void
  children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent data-testid={testId} className="flex min-w-0 flex-col gap-4 overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle className={cn("pr-6 text-balance", titleClassName)}>
            {title}
          </DialogTitle>
          <DialogDescription className="text-pretty">{description}</DialogDescription>
          {headerExtra}
        </DialogHeader>

        {beforeScroll}

        <ScrollArea
          className="flex min-h-0 flex-1 flex-col rounded-none"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
          contentClassName="flex min-w-0 flex-col gap-4"
        >
          {children}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}

function UsageDetailRankedRows({ heading, rows }: { heading: string; rows: RankedDetailRow[] }) {
  if (rows.length === 0) return null
  const peak = rows.reduce((max, row) => Math.max(max, row.total), 0)
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
      <span className="text-xs font-medium text-muted-foreground">{heading}</span>
      <div className="flex min-w-0 flex-col">
        {rows.map((item, idx) => (
          <button
            key={item.key}
            type="button"
            onClick={item.onSelect}
            className="group flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-10"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="w-7 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                {formatOrdinalRank(idx + 1)}
              </span>
              {item.icon}
              <span title={item.label} className="truncate text-sm font-medium text-foreground">
                {item.label}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <RetroStepMeter value={item.total} peak={peak} rank={idx + 1} />
              <UsageMetricCell variant="dialog" total={item.total} cost={item.cost} />
              <ChevronRight className="size-3.5 text-muted-foreground" />
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

function TokenSeriesDetailDialog({
  scopeKey,
  windowDays,
  series,
  ariaLabel,
  listHeading,
  rows,
  ...shellProps
}: Omit<Parameters<typeof UsageDetailDialogShell>[0], "beforeScroll" | "children"> & {
  scopeKey: string
  windowDays: UsageWindowDays
  series: UsageChartSeriesSummary
  ariaLabel: string
  listHeading: string
  rows: RankedDetailRow[]
}) {
  const [selectedDayKey, setSelectedDayKey] = useScopedAtom<string | null>(`${scopeKey}:${windowDays}`, null)
  return (
    <UsageDetailDialogShell {...shellProps}>
      <InteractiveUsageChart
        series={series}
        windowDays={windowDays}
        selectedDayKey={selectedDayKey}
        onSelectDay={setSelectedDayKey}
        showPeriodLabel={false}
        heightClass="h-20"
        ariaLabel={ariaLabel}
      />
      <UsageDetailRankedRows heading={listHeading} rows={rows} />
    </UsageDetailDialogShell>
  )
}

function BotUsageDetailDialog({
  bot,
  machineLabel,
  windowDays,
  initialMetricMode,
  onClose,
}: {
  bot: BotSummary
  machineLabel: string | null
  windowDays: UsageWindowDays
  initialMetricMode?: UsageMetricMode
  onClose: () => void
}) {
  const rollup = useMemo(() => rollupBotUsage(bot.usage, windowDays), [bot.usage, windowDays])
  const defaultMode: UsageMetricMode = initialMetricMode ?? (!rollup.hasKnownData && rollup.hasActiveTimeData ? "active_time" : "tokens")
  const [metricMode, setMetricMode] = useScopedAtom<UsageMetricMode>(`${bot.id}:${windowDays}:${initialMetricMode ?? "auto"}`, defaultMode)
  const [selectedDayKey, setSelectedDayKey] = useScopedAtom<string | null>(`${bot.id}:${windowDays}:${metricMode}`, null)

  const rawDaysByKey = useMemo(
    () => new Map(rollup.days.map((day) => [day.day, day])),
    [rollup.days],
  )
  const chartSeries: UsageChartSeriesSummary = useMemo(
    () => ({ ...rollup, days: rollup.aggregatedDays }),
    [rollup],
  )
  const sortedBreakdowns = useMemo(() => {
    if (metricMode !== "active_time") return rollup.breakdowns
    return [...rollup.breakdowns].sort(
      (a, b) => b.activeMs - a.activeMs || b.total - a.total || a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""),
    )
  }, [metricMode, rollup.breakdowns])

  const dialogDescription = [machineLabel, `Last ${windowDays} days`].filter(Boolean).join(" · ")
  const isActiveMode = metricMode === "active_time"

  return (
    <UsageDetailDialogShell
      testId={tid.botUsageDialog(bot.id)}
      title={`${bot.name} · ${isActiveMode ? "Agent time" : "Token usage"}`}
      description={dialogDescription}
      beforeScroll={<DetailMetricTabs value={metricMode} onChange={setMetricMode} />}
      onClose={onClose}
    >
      <InteractiveUsageChart
        series={chartSeries}
        windowDays={windowDays}
        metricMode={metricMode}
        showActiveTime
        activePillDisplay="daily_avg"
        selectedDayKey={selectedDayKey}
        onSelectDay={setSelectedDayKey}
        showPeriodLabel={false}
        heightClass="h-24"
        barTestId={(day) => tid.botUsageDialogDay(bot.id, day)}
        summaryTestId={tid.botUsageDialogSummary(bot.id)}
        rawDaysByKey={rawDaysByKey}
        ariaLabel={isActiveMode
          ? `Daily agent time for ${bot.name} over the last ${windowDays} days`
          : `Daily token usage for ${bot.name} over the last ${windowDays} days`}
      />

      {sortedBreakdowns.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
          <span className="text-xs font-medium text-muted-foreground">
            By agent and model
          </span>
          <div className="flex min-w-0 flex-col divide-y divide-dashed divide-border/70">
            {sortedBreakdowns.map((entry) => (
              <div key={entry.key} className="flex min-w-0 items-center justify-between gap-2 py-1.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <ProviderBadgeIcon provider={modelLogoProvider(entry.model, entry.backendId)} />
                  <span className="truncate font-medium text-foreground" title={entry.modelLabel}>
                    {entry.modelLabel}
                  </span>
                  <Badge variant="secondary" className="hidden shrink-0 font-normal sm:inline-flex">
                    {entry.backendLabel}
                  </Badge>
                </div>
                <UsageMetricCell
                  variant="dialog"
                  metricMode={metricMode}
                  total={entry.total}
                  activeMs={entry.activeMs}
                  activeSharePct={entry.activeSharePct}
                  cost={entry.estimatedCost}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </UsageDetailDialogShell>
  )
}

function botRankDetailRows(
  rows: Array<{ id: string; name: string; image: string | null; total: number; estimatedCost: EstimatedCostSummary }>,
  onSelectBot: (botId: string) => void,
): RankedDetailRow[] {
  return rows.map((item) => ({
    key: item.id,
    label: item.name,
    icon: <AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={24} />,
    total: item.total,
    cost: item.estimatedCost,
    onSelect: () => onSelectBot(item.id),
  }))
}

function MachineUsageDetailDialog({
  group,
  machineLabel,
  windowDays,
  onSelectBot,
  onClose,
}: {
  group: BotMachineGroup | null
  machineLabel: string
  windowDays: UsageWindowDays
  onSelectBot: (botId: string) => void
  onClose: () => void
}) {
  const rollup = useMemo(
    () => rollupCollectionUsage(group?.bots ?? [], windowDays),
    [group?.bots, windowDays],
  )
  if (!group) return null
  return (
    <TokenSeriesDetailDialog
      scopeKey={group.machineId}
      testId={tid.machineTokenUsageDetail(group.machineId)}
      title={`${machineLabel} · Token usage`}
      description={`Last ${windowDays} days · ${pluralCount(rollup.supportedBotCount, "bot")}`}
      windowDays={windowDays}
      series={rollup}
      ariaLabel={`Daily token usage for ${machineLabel} over the last ${windowDays} days`}
      listHeading="Bots on this machine"
      rows={botRankDetailRows(rollup.byBot, onSelectBot)}
      onClose={onClose}
    />
  )
}

function LeaderboardRowButton({
  testId,
  rank,
  icon,
  title,
  subtitle,
  metricMode = "tokens",
  total,
  peak,
  activeMs,
  activeSharePct,
  cost,
  unpricedLabel,
  onClick,
}: {
  testId: string
  rank: number
  icon: ReactNode
  title: ReactNode
  subtitle?: string | null
  metricMode?: UsageMetricMode
  total: number
  peak: number
  activeMs?: number
  activeSharePct?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
    >
      <RankBadge rank={rank} />
      <span className="flex min-w-0 items-center gap-2">
        {icon}
        <span className="flex min-w-0 flex-col gap-0.5">
          {typeof title === "string"
            ? <span title={title} className="truncate text-sm font-medium leading-tight text-foreground">{title}</span>
            : title}
          {subtitle && (
            <span className="truncate text-xs leading-tight text-muted-foreground">
              {subtitle}
            </span>
          )}
        </span>
      </span>
      <RetroStepMeter value={metricMode === "active_time" ? (activeMs ?? 0) : total} peak={peak} rank={rank} />
      <UsageMetricCell
        variant="leaderboard"
        metricMode={metricMode}
        total={total}
        activeMs={activeMs}
        activeSharePct={activeSharePct}
        cost={cost}
        unpricedLabel={unpricedLabel}
      />
    </button>
  )
}

export { BotTokenUsageSkeleton } from "./bot-token-usage-skeleton"

export function BotTokenUsagePanel({
  groups,
  machineName,
  windowDays,
  onWindowDaysChange,
}: {
  groups: BotMachineGroup[]
  machineName: (machineId: string) => string
  windowDays: UsageWindowDays
  onWindowDaysChange: (days: UsageWindowDays) => void
}) {
  const allBots = useMemo(() => groups.flatMap((group) => group.bots), [groups])
  const rollup = useMemo(() => rollupCollectionUsage(allBots, windowDays), [allBots, windowDays])
  const machines = useMemo(
    () => rollupMachinesUsage(groups, machineName, windowDays),
    [groups, machineName, windowDays],
  )
  const breakdowns = useMemo(
    () => rollupBreakdownsUsage(allBots, windowDays),
    [allBots, windowDays],
  )
  const machineLabelByBotId = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of groups) {
      const label = machineName(group.machineId)
      for (const bot of group.bots) map.set(bot.id, label)
    }
    return map
  }, [groups, machineName])
  const groupById = useMemo(
    () => new Map(groups.map((group) => [group.machineId, group])),
    [groups],
  )

  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom<string | null>(null))
  const [boardTab, setBoardTab] = useAtom(useCreateAtom<BoardTab>("bot"))
  const [botMetricMode, setBotMetricMode] = useAtom(useCreateAtom<UsageMetricMode>("tokens"))
  const [page, setPage] = useAtom(useCreateAtom(1))
  const [selectedBotTarget, setSelectedBotTarget] = useAtom(useCreateAtom<{ id: string; metric?: UsageMetricMode } | null>(null))
  const [selectedMachineId, setSelectedMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedAgentId, setSelectedAgentId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedModelKey, setSelectedModelKey] = useAtom(useCreateAtom<string | null>(null))

  const effectiveSelectedDayKey =
    selectedDayKey && rollup.days.some((day) => day.day === selectedDayKey)
      ? selectedDayKey
      : null

  const selectedBot = selectedBotTarget ? allBots.find((bot) => bot.id === selectedBotTarget.id) ?? null : null
  const selectedGroup = selectedMachineId ? groupById.get(selectedMachineId) ?? null : null
  const selectedAgent = selectedAgentId
    ? breakdowns.byAgent.find((entry) => entry.backendId === selectedAgentId) ?? null
    : null
  const selectedModel = selectedModelKey
    ? breakdowns.byModel.find((entry) => entry.key === selectedModelKey) ?? null
    : null
  const isBotActiveTimeBoard = boardTab === "bot" && botMetricMode === "active_time"
  const rankedBots = useMemo(
    () => (isBotActiveTimeBoard ? sortBotUsageByActiveTime(rollup.byBot) : rollup.byBot),
    [isBotActiveTimeBoard, rollup.byBot],
  )

  if (rollup.supportedBotCount === 0) {
    return (
      <Card
        data-shell="cassette"
        data-testid={tid.botUsagePanel}
        className="flex flex-col items-center justify-center gap-2 p-8 text-center"
      >
        <BarChart3 className="size-5 text-muted-foreground" />
        <h2 className="text-balance text-base font-semibold text-foreground">No usage yet</h2>
        <p className="max-w-sm text-pretty text-xs text-muted-foreground">
          Usage shows up here once your bots start chatting.
        </p>
      </Card>
    )
  }

  const showEmptyBoard = (isBotActiveTimeBoard && rollup.totalActiveMs <= 0)
    || (boardTab === "agent" && breakdowns.byAgent.length === 0)
    || (boardTab === "model" && breakdowns.byModel.length === 0)
  const activeRowsCount = showEmptyBoard
    ? 0
    : {
        bot: rankedBots.length,
        machine: machines.length,
        agent: breakdowns.byAgent.length,
        model: breakdowns.byModel.length,
      }[boardTab]
  const totalPages = Math.max(1, Math.ceil(activeRowsCount / LEADERBOARD_PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const startIndex = (safePage - 1) * LEADERBOARD_PAGE_SIZE
  const endIndex = startIndex + LEADERBOARD_PAGE_SIZE
  const visibleBots = rankedBots.slice(startIndex, endIndex)
  const visibleMachines = machines.slice(startIndex, endIndex)
  const visibleAgents = breakdowns.byAgent.slice(startIndex, endIndex)
  const visibleModels = breakdowns.byModel.slice(startIndex, endIndex)
  const peakBotValue = isBotActiveTimeBoard ? (rankedBots[0]?.activeMs ?? 0) : (rankedBots[0]?.total ?? 0)
  const peakMachineTotal = machines[0]?.total ?? 0
  const peakAgentTotal = breakdowns.byAgent[0]?.total ?? 0
  const peakModelTotal = breakdowns.byModel[0]?.total ?? 0
  const activeBoardMeta = BOARD_TABS.find((tab) => tab.value === boardTab)!

  return (
    <div data-testid={tid.botUsagePanel} className="flex flex-col gap-4">
      <Card data-shell="cassette" data-testid={tid.botUsageOverview} className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              Total usage
            </h2>
            <span className="text-xs text-muted-foreground">
              {pluralCount(machines.length, "machine")} · {pluralCount(rollup.supportedBotCount, "bot")}
            </span>
          </div>
          <Tabs
            value={String(windowDays)}
            onValueChange={(value) => {
              if (value === "7" || value === "30") onWindowDaysChange(Number(value) as UsageWindowDays)
            }}
          >
            <TabsList className="h-auto shrink-0 p-0.5">
              {([7, 30] as const).map((days) => (
                <TabsTrigger
                  key={days}
                  value={String(days)}
                  data-testid={tid.botUsageOverviewPeriod(days)}
                  className="min-h-11 px-3 text-xs sm:min-h-7 sm:px-2.5"
                >
                  {days}d
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        <InteractiveUsageChart
          series={rollup}
          windowDays={windowDays}
          selectedDayKey={effectiveSelectedDayKey}
          onSelectDay={setSelectedDayKey}
          heightClass="h-24"
          barTestId={tid.botUsageOverviewDay}
          summaryTestId={tid.botUsageOverviewSummary}
          ariaLabel={`Total token usage over the last ${windowDays} days`}
        />
      </Card>

      <Card data-shell="cassette" className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              Top usage
            </h2>
            <span className="text-xs text-muted-foreground">
              Last {windowDays} days · Select a row for daily details
            </span>
          </div>

          <Tabs
            value={boardTab}
            onValueChange={(value) => {
              if (value === "bot" || value === "machine" || value === "agent" || value === "model") {
                setBoardTab(value)
                setPage(1)
              }
            }}
            className="w-full sm:w-auto"
          >
            <TabsList className="grid h-auto w-full shrink-0 grid-cols-4 p-0.5 sm:inline-flex sm:w-auto">
              {BOARD_TABS.map(({ value, label, icon: Icon }) => (
                <TabsTrigger key={value} value={value} className="min-h-10 gap-1.5 px-1.5 text-xs sm:min-h-8 sm:px-2.5">
                  <Icon aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        {boardTab === "bot" && (
          <DetailMetricTabs
            value={botMetricMode}
            onChange={(next) => {
              setBotMetricMode(next)
              setPage(1)
            }}
            metricTestId={tid.botUsageLeaderboardMetric}
          />
        )}

        {showEmptyBoard ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-center">
            <span className="grid size-8 place-items-center rounded-md bg-secondary text-muted-foreground">
              {boardTab === "bot" ? <Activity className="size-4" /> : boardTab === "agent" ? <Terminal className="size-4" /> : <Brain className="size-4" />}
            </span>
            <p className="text-sm font-medium text-foreground">
              {boardTab === "bot"
                ? "No agent time recorded yet"
                : boardTab === "agent"
                  ? "No agent breakdown recorded yet"
                  : "No model breakdown recorded yet"}
            </p>
            <p className="max-w-sm text-pretty text-xs text-muted-foreground">
              {boardTab === "bot"
                ? "Agent time counts cumulative active work across your bots and clones."
                : "New usage will be grouped by agent and model as your bots run on an updated daemon."}
            </p>
          </div>
        ) : (
        <div className="flex flex-col">
          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 border-b border-dashed border-border pb-2 text-xs font-medium text-muted-foreground sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
            <span>Rank</span>
            <span>{activeBoardMeta.columnLabel}</span>
            <span className="hidden text-right sm:block">Share</span>
            <span className="text-right">{isBotActiveTimeBoard ? "Agent time" : "Tokens"}</span>
          </div>

          <div className="-mx-2 flex flex-col divide-y divide-dashed divide-border/70">
            {boardTab === "bot" ? (
              visibleBots.map((item, idx) => (
                <LeaderboardRowButton
                  key={item.id}
                  testId={tid.botUsageTrigger(item.id)}
                  rank={startIndex + idx + 1}
                  icon={<AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={28} />}
                  title={item.name}
                  subtitle={machineLabelByBotId.get(item.id)}
                  metricMode={isBotActiveTimeBoard ? "active_time" : "tokens"}
                  total={item.total}
                  peak={peakBotValue}
                  activeMs={item.activeMs}
                  activeSharePct={item.activeSharePct}
                  cost={item.estimatedCost}
                  onClick={() => setSelectedBotTarget({ id: item.id, metric: isBotActiveTimeBoard ? "active_time" : undefined })}
                />
              ))
            ) : boardTab === "machine" ? (
              visibleMachines.map((item, idx) => {
                const group = groupById.get(item.machineId)
                const hasStatus = group?.machine?.status !== undefined
                const online = isPresenceOnline(group?.machine?.status)
                const statusLabel = hasStatus ? (online ? "Online" : "Offline") : null
                return (
                  <LeaderboardRowButton
                    key={item.machineId}
                    testId={tid.machineTokenUsage(item.machineId)}
                    rank={startIndex + idx + 1}
                    icon={(
                      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground">
                        <Monitor className="size-3.5" />
                      </span>
                    )}
                    title={(
                      <span className="flex min-w-0 items-center gap-2">
                        <span title={item.name} className="truncate text-sm font-medium leading-tight text-foreground">
                          {item.name}
                        </span>
                        <span
                          aria-hidden
                          className={cn(
                            "inline-block size-1.5 shrink-0 rounded-full",
                            !hasStatus ? "bg-muted-foreground" : online ? "bg-status-online" : "bg-status-offline",
                          )}
                        />
                      </span>
                    )}
                    subtitle={[statusLabel, pluralCount(item.botCount, "bot")].filter(Boolean).join(" · ")}
                    total={item.total}
                    peak={peakMachineTotal}
                    cost={item.estimatedCost}
                    onClick={() => setSelectedMachineId(item.machineId)}
                  />
                )
              })
            ) : boardTab === "agent" ? (
              visibleAgents.map((item, idx) => (
                <LeaderboardRowButton
                  key={item.backendId}
                  testId={tid.botUsageAgent(item.backendId)}
                  rank={startIndex + idx + 1}
                  icon={<ProviderBadgeIcon provider={item.backendId} size="md" />}
                  title={item.label}
                  subtitle={`${pluralCount(item.modelCount, "model")} · ${pluralCount(item.botCount, "bot")}`}
                  total={item.total}
                  peak={peakAgentTotal}
                  cost={item.estimatedCost}
                  onClick={() => setSelectedAgentId(item.backendId)}
                />
              ))
            ) : (
              visibleModels.map((item, idx) => (
                <LeaderboardRowButton
                  key={item.key}
                  testId={tid.botUsageModel(item.key)}
                  rank={startIndex + idx + 1}
                  icon={<ProviderBadgeIcon provider={modelLogoProvider(item.model, item.backendId)} size="md" />}
                  title={item.label}
                  subtitle={`${item.backendLabel} · ${pluralCount(item.botCount, "bot")}`}
                  total={item.total}
                  peak={peakModelTotal}
                  cost={item.estimatedCost}
                  unpricedLabel={item.pricing ? undefined : "Unpriced"}
                  onClick={() => setSelectedModelKey(item.key)}
                />
              ))
            )}
          </div>
          {(boardTab === "agent" || boardTab === "model") && breakdowns.unattributedTotal > 0 && (
            <p className="mt-2 border-t border-dashed border-border/70 pt-2 text-xs text-muted-foreground">
              {formatCompactTokens(breakdowns.unattributedTotal)} tokens from earlier days have no agent/model breakdown.
            </p>
          )}
        </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 border-t border-dashed border-border pt-4">
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              Page {safePage} / {totalPages}
              <span className="hidden sm:inline">
                {" "}· {activeRowsCount} {activeBoardMeta.countUnit}
              </span>
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
                className="min-h-11 gap-1 px-3 text-xs sm:min-h-8 sm:px-2.5"
              >
                <ChevronLeft className="size-3.5" />
                Prev
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={safePage >= totalPages}
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                className="min-h-11 gap-1 px-3 text-xs sm:min-h-8 sm:px-2.5"
              >
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      <PlanTokenCapacityCard groups={groups} machineName={machineName} />

      {selectedBot && (
        <BotUsageDetailDialog
          bot={selectedBot}
          machineLabel={machineLabelByBotId.get(selectedBot.id) ?? null}
          windowDays={windowDays}
          initialMetricMode={selectedBotTarget?.metric}
          onClose={() => setSelectedBotTarget(null)}
        />
      )}

      <MachineUsageDetailDialog
        group={selectedGroup}
        machineLabel={selectedGroup ? machineName(selectedGroup.machineId) : ""}
        windowDays={windowDays}
        onSelectBot={(botId) => {
          setSelectedMachineId(null)
          setSelectedBotTarget({ id: botId })
        }}
        onClose={() => setSelectedMachineId(null)}
      />

      {selectedAgent && (
        <TokenSeriesDetailDialog
          scopeKey={selectedAgent.backendId}
          testId={tid.botUsageAgentDetail(selectedAgent.backendId)}
          titleClassName="flex items-center gap-2"
          title={<><ProviderBadgeIcon provider={selectedAgent.backendId} /><span className="truncate">{selectedAgent.label} · Token usage</span></>}
          description={`Last ${windowDays} days · ${pluralCount(selectedAgent.modelCount, "model")} · ${pluralCount(selectedAgent.botCount, "bot")}`}
          windowDays={windowDays}
          series={selectedAgent}
          ariaLabel={`Daily token usage for ${selectedAgent.label} over the last ${windowDays} days`}
          listHeading="Models used"
          rows={selectedAgent.byModel.map((item) => ({
            key: item.key,
            label: item.label,
            icon: <ProviderBadgeIcon provider={modelLogoProvider(item.model, selectedAgent.backendId)} />,
            total: item.total,
            cost: item.estimatedCost,
            onSelect: () => {
              setSelectedAgentId(null)
              setSelectedModelKey(item.key)
            },
          }))}
          onClose={() => setSelectedAgentId(null)}
        />
      )}

      {selectedModel && (
        <TokenSeriesDetailDialog
          scopeKey={selectedModel.key}
          testId={tid.botUsageModelDetail(selectedModel.key)}
          titleClassName="flex items-center gap-2"
          title={<><ProviderBadgeIcon provider={modelLogoProvider(selectedModel.model, selectedModel.backendId)} /><span className="truncate">{selectedModel.label}</span></>}
          description={`Token usage · ${selectedModel.backendLabel} · Last ${windowDays} days · ${pluralCount(selectedModel.botCount, "bot")}`}
          headerExtra={(
            <p className="font-mono text-xs text-muted-foreground">
              {selectedModel.pricing ? `API list rate: ${formatModelRateLine(selectedModel.pricing)}` : "No public API list rate mapped"}
            </p>
          )}
          windowDays={windowDays}
          series={selectedModel}
          ariaLabel={`Daily token usage for ${selectedModel.label} over the last ${windowDays} days`}
          listHeading="Bots using this model"
          rows={botRankDetailRows(selectedModel.byBot, (botId) => {
            setSelectedModelKey(null)
            setSelectedBotTarget({ id: botId })
          })}
          onClose={() => setSelectedModelKey(null)}
        />
      )}
    </div>
  )
}

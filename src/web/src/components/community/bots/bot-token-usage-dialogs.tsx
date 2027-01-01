"use client"

import * as m from "#paraglide/messages"
import {
  community_bots_token_usage_by_agent_model,
} from "#paraglide/messages/community_bots_token_usage_by_agent_model"
import { community_bots_token_usage_last_days } from "#paraglide/messages/community_bots_token_usage_last_days"
import { community_bots_token_usage_payg_rate } from "#paraglide/messages/community_bots_token_usage_payg_rate"
import {
  community_bots_token_usage_payg_unavailable,
} from "#paraglide/messages/community_bots_token_usage_payg_unavailable"
import { tools_cost_usage_card_title } from "#paraglide/messages/tools_cost_usage_card_title"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMemo, type ReactNode } from "react"
import { ChevronRight } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { BotSummary } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import {
  formatModelRateLine,
  rollupBotUsage,
  rollupCollectionUsage,
  type BreakdownUsageRollup,
  type EstimatedCostSummary,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"
import { InteractiveUsageChart, type UsageChartSeriesSummary } from "./bot-token-usage-series-chart"
import {
  DetailMetricTabs,
  ProviderBadgeIcon,
  RetroStepMeter,
  UsageMetricCell,
  formatOrdinalRank,
  modelLogoProvider,
} from "./bot-token-usage-ui"

const formatBotCount = (count: number) =>
  count === 1 ? m.community_billing_cap_unit_bot_one() : m.community_billing_cap_unit_bot_other({ count })

const formatModelCount = (count: number) =>
  count === 1 ? m.community_bots_usage_count_model_one() : m.community_bots_usage_count_model_other({ count })

type RankedDetailRow = {
  key: string
  label: string
  icon: ReactNode
  total: number
  cost: EstimatedCostSummary
  onSelect: () => void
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
          <DialogDescription>{description}</DialogDescription>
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
    <div className="flex min-w-0 flex-col gap-2 pt-2">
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

  const dialogDescription = [
    machineLabel,
    community_bots_token_usage_last_days({ days: windowDays }),
  ].filter(Boolean).join(" · ")
  const isActiveMode = metricMode === "active_time"

  return (
    <UsageDetailDialogShell
      testId={tid.botUsageDialog(bot.id)}
      title={`${bot.name} · ${
        isActiveMode ? m.community_bots_token_usage_active_time() : tools_cost_usage_card_title()
      }`}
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
          ? m.community_bots_usage_daily_active_aria({ name: bot.name, days: windowDays })
          : m.community_bots_usage_daily_tokens_aria({ name: bot.name, days: windowDays })}
      />

      {sortedBreakdowns.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2 pt-2">
          <span className="text-xs font-medium text-muted-foreground">
            {community_bots_token_usage_by_agent_model()}
          </span>
          <div className="flex min-w-0 flex-col gap-1">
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
      title={`${machineLabel} · ${tools_cost_usage_card_title()}`}
      description={m.community_bots_usage_machine_subtitle({
        period: community_bots_token_usage_last_days({ days: windowDays }),
        bots: formatBotCount(rollup.supportedBotCount),
      })}
      windowDays={windowDays}
      series={rollup}
      ariaLabel={m.community_bots_usage_daily_tokens_aria({
        name: machineLabel,
        days: windowDays,
      })}
      listHeading={m.community_bots_usage_machine_bots_heading()}
      rows={botRankDetailRows(rollup.byBot, onSelectBot)}
      onClose={onClose}
    />
  )
}

export type UsageDetailTarget =
  | { kind: "bot"; id: string; metric?: UsageMetricMode }
  | { kind: "machine"; machineId: string }
  | { kind: "agent"; backendId: string }
  | { kind: "model"; modelKey: string }
  | null

export function BotUsageDetailDialogs({
  target,
  onTargetChange,
  allBots,
  machineLabelByBotId,
  groupById,
  machineName,
  breakdowns,
  windowDays,
}: {
  target: UsageDetailTarget
  onTargetChange: (next: UsageDetailTarget) => void
  allBots: BotSummary[]
  machineLabelByBotId: Map<string, string>
  groupById: Map<string, BotMachineGroup>
  machineName: (machineId: string) => string
  breakdowns: BreakdownUsageRollup
  windowDays: UsageWindowDays
}) {
  const close = () => onTargetChange(null)
  const openBot = (id: string) => onTargetChange({ kind: "bot", id })

  if (target?.kind === "bot") {
    const bot = allBots.find((item) => item.id === target.id)
    if (!bot) return null
    return (
      <BotUsageDetailDialog
        bot={bot}
        machineLabel={machineLabelByBotId.get(bot.id) ?? null}
        windowDays={windowDays}
        initialMetricMode={target.metric}
        onClose={close}
      />
    )
  }

  if (target?.kind === "machine") {
    const group = groupById.get(target.machineId) ?? null
    return (
      <MachineUsageDetailDialog
        group={group}
        machineLabel={group ? machineName(group.machineId) : ""}
        windowDays={windowDays}
        onSelectBot={openBot}
        onClose={close}
      />
    )
  }

  if (target?.kind === "agent") {
    const agent = breakdowns.byAgent.find((entry) => entry.backendId === target.backendId)
    if (!agent) return null
    return (
      <TokenSeriesDetailDialog
        scopeKey={agent.backendId}
        testId={tid.botUsageAgentDetail(agent.backendId)}
        titleClassName="flex items-center gap-2"
        title={(
          <>
            <ProviderBadgeIcon provider={agent.backendId} />
            <span className="truncate">{`${agent.label} · ${tools_cost_usage_card_title()}`}</span>
          </>
        )}
        description={m.community_bots_usage_agent_subtitle({
          period: community_bots_token_usage_last_days({ days: windowDays }),
          models: formatModelCount(agent.modelCount),
          bots: formatBotCount(agent.botCount),
        })}
        windowDays={windowDays}
        series={agent}
        ariaLabel={m.community_bots_usage_daily_tokens_aria({
          name: agent.label,
          days: windowDays,
        })}
        listHeading={m.community_bots_usage_agent_models_heading()}
        rows={agent.byModel.map((item) => ({
          key: item.key,
          label: item.label,
          icon: <ProviderBadgeIcon provider={modelLogoProvider(item.model, agent.backendId)} />,
          total: item.total,
          cost: item.estimatedCost,
          onSelect: () => onTargetChange({ kind: "model", modelKey: item.key }),
        }))}
        onClose={close}
      />
    )
  }

  if (target?.kind === "model") {
    const model = breakdowns.byModel.find((entry) => entry.key === target.modelKey)
    if (!model) return null
    return (
      <TokenSeriesDetailDialog
        scopeKey={model.key}
        testId={tid.botUsageModelDetail(model.key)}
        titleClassName="flex items-center gap-2"
        title={<><ProviderBadgeIcon provider={modelLogoProvider(model.model, model.backendId)} /><span className="truncate">{model.label}</span></>}
        description={m.community_bots_usage_model_subtitle({
          usage: tools_cost_usage_card_title(),
          provider: model.backendLabel,
          period: community_bots_token_usage_last_days({ days: windowDays }),
          bots: formatBotCount(model.botCount),
        })}
        headerExtra={(
          <p className="font-mono text-xs text-muted-foreground">
            {model.pricing
              ? community_bots_token_usage_payg_rate({ rate: formatModelRateLine(model.pricing) })
              : community_bots_token_usage_payg_unavailable()}
          </p>
        )}
        windowDays={windowDays}
        series={model}
        ariaLabel={m.community_bots_usage_daily_tokens_aria({
          name: model.label,
          days: windowDays,
        })}
        listHeading={m.community_bots_usage_model_bots_heading()}
        rows={botRankDetailRows(model.byBot, openBot)}
        onClose={close}
      />
    )
  }

  return null
}

"use client"

import * as m from "#paraglide/messages"
import { common_action_next } from "#paraglide/messages/common_action_next"
import { community_bots_token_usage_active_time } from "#paraglide/messages/community_bots_token_usage_active_time"
import { community_bots_token_usage_by_agent } from "#paraglide/messages/community_bots_token_usage_by_agent"
import { community_bots_token_usage_by_bot } from "#paraglide/messages/community_bots_token_usage_by_bot"
import { community_bots_token_usage_by_machine } from "#paraglide/messages/community_bots_token_usage_by_machine"
import { community_bots_token_usage_by_model } from "#paraglide/messages/community_bots_token_usage_by_model"
import { community_bots_token_usage_empty_active } from "#paraglide/messages/community_bots_token_usage_empty_active"
import {
  community_bots_token_usage_empty_active_desc,
} from "#paraglide/messages/community_bots_token_usage_empty_active_desc"
import { community_bots_token_usage_empty_agent } from "#paraglide/messages/community_bots_token_usage_empty_agent"
import { community_bots_token_usage_empty_body } from "#paraglide/messages/community_bots_token_usage_empty_body"
import {
  community_bots_token_usage_empty_breakdown_desc,
} from "#paraglide/messages/community_bots_token_usage_empty_breakdown_desc"
import { community_bots_token_usage_empty_model } from "#paraglide/messages/community_bots_token_usage_empty_model"
import { community_bots_token_usage_empty_title } from "#paraglide/messages/community_bots_token_usage_empty_title"
import { community_bots_token_usage_page } from "#paraglide/messages/community_bots_token_usage_page"
import { community_bots_token_usage_prev } from "#paraglide/messages/community_bots_token_usage_prev"
import { community_bots_token_usage_top_subtitle } from "#paraglide/messages/community_bots_token_usage_top_subtitle"
import { community_bots_token_usage_top_title } from "#paraglide/messages/community_bots_token_usage_top_title"
import { community_bots_token_usage_total_title } from "#paraglide/messages/community_bots_token_usage_total_title"
import { community_bots_token_usage_unattributed } from "#paraglide/messages/community_bots_token_usage_unattributed"
import { tools_cost_usage_col_rank } from "#paraglide/messages/tools_cost_usage_col_rank"
import { tools_cost_usage_col_share } from "#paraglide/messages/tools_cost_usage_col_share"
import { tools_cost_usage_col_tokens } from "#paraglide/messages/tools_cost_usage_col_tokens"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMemo } from "react"
import { isPresenceOnline } from "@alook/shared"
import { Activity, BarChart3, Bot as BotIcon, Brain, ChevronLeft, ChevronRight, Monitor, Terminal } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import { PlanTokenCapacityCard } from "./plan-token-capacity-view"
import {
  formatCompactTokens,
  rollupBreakdownsUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  sortBotUsageByActiveTime,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"
import { InteractiveUsageChart } from "./bot-token-usage-series-chart"
import {
  DetailMetricTabs,
  LeaderboardRowButton,
  ProviderBadgeIcon,
  modelLogoProvider,
} from "./bot-token-usage-ui"
import { BotUsageDetailDialogs, type UsageDetailTarget } from "./bot-token-usage-dialogs"

const LEADERBOARD_PAGE_SIZE = 5

type BoardTab = "bot" | "machine" | "agent" | "model"

const formatBotCount = (count: number) =>
  count === 1 ? m.community_billing_cap_unit_bot_one() : m.community_billing_cap_unit_bot_other({ count })

const formatMachineCount = (count: number) =>
  count === 1
    ? m.community_billing_cap_unit_machine_one()
    : m.community_billing_cap_unit_machine_other({ count })

const formatAgentCount = (count: number) =>
  count === 1 ? m.community_bots_usage_count_agent_one() : m.community_bots_usage_count_agent_other({ count })

const formatModelCount = (count: number) =>
  count === 1 ? m.community_bots_usage_count_model_one() : m.community_bots_usage_count_model_other({ count })

const BOARD_TABS: ReadonlyArray<{
  value: BoardTab
  readonly label: string
  readonly columnLabel: string
  formatCount: (count: number) => string
  icon: typeof BotIcon
}> = [
  {
    value: "bot",
    get label() { return community_bots_token_usage_by_bot() },
    get columnLabel() { return m.community_bots_privacy_bot_label() },
    formatCount: formatBotCount,
    icon: BotIcon,
  },
  {
    value: "machine",
    get label() { return community_bots_token_usage_by_machine() },
    get columnLabel() { return m.community_bots_machine_label() },
    formatCount: formatMachineCount,
    icon: Monitor,
  },
  {
    value: "agent",
    get label() { return community_bots_token_usage_by_agent() },
    get columnLabel() { return m.agents_hub_dir_heading_accent() },
    formatCount: formatAgentCount,
    icon: Terminal,
  },
  {
    value: "model",
    get label() { return community_bots_token_usage_by_model() },
    get columnLabel() { return m.tools_codex_model_label() },
    formatCount: formatModelCount,
    icon: Brain,
  },
]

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
  const [detailTarget, setDetailTarget] = useAtom(useCreateAtom<UsageDetailTarget>(null))

  const effectiveSelectedDayKey =
    selectedDayKey && rollup.days.some((day) => day.day === selectedDayKey)
      ? selectedDayKey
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
        <h2 className="text-balance text-base font-semibold text-foreground">
          {community_bots_token_usage_empty_title()}
        </h2>
        <p className="max-w-sm text-xs text-muted-foreground">
          {community_bots_token_usage_empty_body()}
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
  const pageOf = <T,>(items: readonly T[]) => items.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const peakBotValue = isBotActiveTimeBoard ? (rankedBots[0]?.activeMs ?? 0) : (rankedBots[0]?.total ?? 0)
  const activeBoardMeta = BOARD_TABS.find((tab) => tab.value === boardTab)!

  return (
    <div data-testid={tid.botUsagePanel} className="flex flex-col gap-4">
      <Card data-shell="cassette" data-testid={tid.botUsageOverview} className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              {community_bots_token_usage_total_title()}
            </h2>
            <span className="text-xs text-muted-foreground">
              {formatMachineCount(machines.length)} · {formatBotCount(rollup.supportedBotCount)}
            </span>
          </div>
          <Tabs
            value={String(windowDays)}
            onValueChange={(value) => {
              if (value === "7" || value === "30") onWindowDaysChange(Number(value) as UsageWindowDays)
            }}
          >
            <TabsList size="sm" className="shrink-0">
              {([7, 30] as const).map((days) => (
                <TabsTrigger
                  key={days}
                  value={String(days)}
                  data-testid={tid.botUsageOverviewPeriod(days)}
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
          ariaLabel={m.community_bots_usage_total_aria({ days: windowDays })}
        />
      </Card>

      <Card data-shell="cassette" className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              {community_bots_token_usage_top_title()}
            </h2>
            <span className="text-xs text-muted-foreground">
              {community_bots_token_usage_top_subtitle({ days: windowDays })}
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
            <div
              data-slot="bot-usage-tabs-scroller"
              className={cn(
                "max-w-full max-sm:-my-2 max-sm:py-2 max-sm:overflow-x-auto",
                "max-sm:overscroll-x-contain max-sm:scroll-fade-x max-sm:scroll-fade-4",
                "max-sm:scroll-px-3 scrollbar-none",
              )}
            >
              <TabsList size="sm" className="w-max max-w-none flex-nowrap sm:inline-flex sm:w-auto">
                {BOARD_TABS.map(({ value, label, icon: Icon }) => (
                  <TabsTrigger key={value} value={value}>
                    <Icon aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                    {label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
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
                ? community_bots_token_usage_empty_active()
                : boardTab === "agent"
                  ? community_bots_token_usage_empty_agent()
                  : community_bots_token_usage_empty_model()}
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
              {boardTab === "bot"
                ? community_bots_token_usage_empty_active_desc()
                : community_bots_token_usage_empty_breakdown_desc()}
            </p>
          </div>
        ) : (
        <div className="flex flex-col">
          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 pb-2 text-xs font-medium text-muted-foreground sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
            <span>{tools_cost_usage_col_rank()}</span>
            <span>{activeBoardMeta.columnLabel}</span>
            <span className="hidden text-right sm:block">{tools_cost_usage_col_share()}</span>
            <span className="text-right">
              {isBotActiveTimeBoard
                ? community_bots_token_usage_active_time()
                : tools_cost_usage_col_tokens()}
            </span>
          </div>

          <div className="-mx-2 flex flex-col gap-1">
            {boardTab === "bot" ? (
              pageOf(rankedBots).map((item, idx) => (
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
                  onClick={() => setDetailTarget({ kind: "bot", id: item.id, metric: isBotActiveTimeBoard ? "active_time" : undefined })}
                />
              ))
            ) : boardTab === "machine" ? (
              pageOf(machines).map((item, idx) => {
                const group = groupById.get(item.machineId)
                const hasStatus = group?.machine?.status !== undefined
                const online = isPresenceOnline(group?.machine?.status)
                const statusLabel = hasStatus
                  ? (online
                      ? m.common_status_online()
                      : m.community_shell_daemon_update_status_offline())
                  : null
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
                        <span title={item.name} className="truncate text-sm font-medium leading-snug text-foreground">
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
                    subtitle={[statusLabel, formatBotCount(item.botCount)].filter(Boolean).join(" · ")}
                    total={item.total}
                    peak={machines[0]?.total ?? 0}
                    cost={item.estimatedCost}
                    onClick={() => setDetailTarget({ kind: "machine", machineId: item.machineId })}
                  />
                )
              })
            ) : boardTab === "agent" ? (
              pageOf(breakdowns.byAgent).map((item, idx) => (
                <LeaderboardRowButton
                  key={item.backendId}
                  testId={tid.botUsageAgent(item.backendId)}
                  rank={startIndex + idx + 1}
                  icon={<ProviderBadgeIcon provider={item.backendId} size="md" />}
                  title={item.label}
                  subtitle={`${formatModelCount(item.modelCount)} · ${formatBotCount(item.botCount)}`}
                  total={item.total}
                  peak={breakdowns.byAgent[0]?.total ?? 0}
                  cost={item.estimatedCost}
                  onClick={() => setDetailTarget({ kind: "agent", backendId: item.backendId })}
                />
              ))
            ) : (
              pageOf(breakdowns.byModel).map((item, idx) => (
                <LeaderboardRowButton
                  key={item.key}
                  testId={tid.botUsageModel(item.key)}
                  rank={startIndex + idx + 1}
                  icon={<ProviderBadgeIcon provider={modelLogoProvider(item.model, item.backendId)} size="md" />}
                  title={item.label}
                  subtitle={`${item.backendLabel} · ${formatBotCount(item.botCount)}`}
                  total={item.total}
                  peak={breakdowns.byModel[0]?.total ?? 0}
                  cost={item.estimatedCost}
                  unpricedLabel={item.pricing ? undefined : m.community_bots_usage_unpriced()}
                  onClick={() => setDetailTarget({ kind: "model", modelKey: item.key })}
                />
              ))
            )}
          </div>
          {(boardTab === "agent" || boardTab === "model") && breakdowns.unattributedTotal > 0 && (
            <p className="mt-3 text-xs text-muted-foreground">
              {community_bots_token_usage_unattributed({
                tokens: formatCompactTokens(breakdowns.unattributedTotal),
              })}
            </p>
          )}
        </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 pt-2">
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              {community_bots_token_usage_page({ page: safePage, total: totalPages })}
              <span className="hidden sm:inline">
                {` · ${activeBoardMeta.formatCount(activeRowsCount)}`}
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
                <span>{community_bots_token_usage_prev()}</span>
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={safePage >= totalPages}
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                className="min-h-11 gap-1 px-3 text-xs sm:min-h-8 sm:px-2.5"
              >
                <span>{common_action_next()}</span>
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      <PlanTokenCapacityCard groups={groups} machineName={machineName} />

      <BotUsageDetailDialogs
        target={detailTarget}
        onTargetChange={setDetailTarget}
        allBots={allBots}
        machineLabelByBotId={machineLabelByBotId}
        groupById={groupById}
        machineName={machineName}
        breakdowns={breakdowns}
        windowDays={windowDays}
      />
    </div>
  )
}

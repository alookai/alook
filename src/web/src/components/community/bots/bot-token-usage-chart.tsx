"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useMemo } from "react"
import { BarChart3, ChevronDown } from "@/components/icons/lucide"
import { Card } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useBreakpoint } from "@/hooks/use-mobile"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import {
  computeCacheSharePct,
  formatCompactTokens,
  formatExactTokens,
  formatMetricValue,
  formatUsageDayLabel,
  rollupBotUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  usageDayPresentation,
  type AggregatedUsageDay,
  type UsageWindowDays,
} from "./bot-token-usage-model"

const SERIES = [
  { key: "output" as const, label: "Output", barClass: "bg-primary" },
  { key: "input" as const, label: "New input", barClass: "bg-primary/55" },
  { key: "cache" as const, label: "Cached", barClass: "bg-foreground/20" },
]

function barHeightPercent(value: number, peak: number): number {
  if (value <= 0 || peak <= 0) return 0
  return Math.max(8, Math.round((value / peak) * 100))
}

function accessibleDayLabel(day: BotUsageDay): string {
  const presentation = usageDayPresentation(day)
  const label = formatUsageDayLabel(day.day)
  if (presentation.unavailable) return `${label}. Not reported`
  return [
    label,
    `Total ${formatCompactTokens(presentation.knownTotal)}`,
    `Output ${formatMetricValue(day.metrics.output)}`,
    `New input ${formatMetricValue(day.metrics.input)}`,
    `Cached ${formatMetricValue(day.metrics.cache)}`,
  ].join(". ")
}

function formatSummaryTotal(total: number): string {
  const compact = formatCompactTokens(total)
  const exact = formatExactTokens(total)
  return compact === exact ? compact : `${compact} (${exact})`
}

function TokenMixShareBar({
  input,
  output,
  cache,
}: {
  input: number
  output: number
  cache: number
}) {
  const total = input + output + cache
  if (total <= 0) return null

  const segments = [
    { key: "output", label: "Output", value: output, barClass: "bg-primary" },
    { key: "input", label: "New input", value: input, barClass: "bg-primary/55" },
    { key: "cache", label: "Cached", value: cache, barClass: "bg-foreground/20" },
  ].filter((segment) => segment.value > 0)

  const cacheShare = computeCacheSharePct(total, cache)

  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60">
        {segments.map((segment) => (
          <div
            key={segment.key}
            className={cn("h-full min-w-1 first:rounded-l-full last:rounded-r-full", segment.barClass)}
            style={{ flex: `${segment.value} 1 0` }}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {segments.map((segment) => (
          <span key={segment.key} className="inline-flex items-center gap-1.5">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", segment.barClass)} />
            <span>{segment.label}</span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {formatCompactTokens(segment.value)}
            </span>
            {segment.key === "cache" && cacheShare !== null && (
              <span className="text-muted-foreground">({cacheShare}%)</span>
            )}
          </span>
        ))}
      </div>
    </div>
  )
}

function TokenStackedBarChart({
  days,
  selectedDayKey,
  onSelectDay,
  heightClass = "h-24",
  barTestId,
  summaryTestId,
  rawDaysByKey,
  ariaLabel,
}: {
  days: AggregatedUsageDay[]
  selectedDayKey: string
  onSelectDay: (day: string) => void
  heightClass?: string
  barTestId?: (day: string) => string
  summaryTestId?: string
  rawDaysByKey?: Map<string, BotUsageDay>
  ariaLabel: string
}) {
  const peak = useMemo(
    () => days.reduce((max, day) => Math.max(max, day.total), 0),
    [days],
  )
  const selected = days.find((day) => day.day === selectedDayKey) ?? days.at(-1)
  const rawSelected = selected ? rawDaysByKey?.get(selected.day) : undefined
  const firstDay = days[0]
  const lastDay = days.at(-1)

  if (days.length === 0) return null

  const selectedCachePct = selected ? computeCacheSharePct(selected.total, selected.cache) : null

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        role="group"
        aria-label={ariaLabel}
        className={cn("flex w-full items-end gap-0.5 border-b border-border/70 pb-1.5", heightClass)}
      >
        {days.map((day) => {
          const isSelected = day.day === selected?.day
          const hPct = barHeightPercent(day.total, peak)
          const outputPct = day.total > 0 ? (day.output / day.total) * 100 : 0
          const inputPct = day.total > 0 ? (day.input / day.total) * 100 : 0
          const cachePct = day.total > 0 ? (day.cache / day.total) * 100 : 0
          const label = day.unavailable
            ? `${formatUsageDayLabel(day.day)}: Not reported`
            : `${formatUsageDayLabel(day.day)}: ${formatCompactTokens(day.total)} tokens`

          return (
            <button
              key={day.day}
              type="button"
              aria-label={label}
              aria-pressed={isSelected}
              data-testid={barTestId?.(day.day)}
              onClick={() => onSelectDay(day.day)}
              onMouseEnter={() => onSelectDay(day.day)}
              className={cn(
                "group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-xs px-px outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-ring",
                isSelected ? "opacity-100" : "opacity-65 hover:opacity-95",
              )}
            >
              {hPct > 0 ? (
                <span
                  className="flex w-full flex-col justify-end overflow-hidden rounded-t-xs"
                  style={{ height: `${hPct}%` }}
                >
                  {cachePct > 0 && (
                    <span
                      className={cn(
                        "w-full transition-colors",
                        isSelected ? "bg-foreground/30" : "bg-foreground/20",
                      )}
                      style={{ height: `${cachePct}%` }}
                    />
                  )}
                  {inputPct > 0 && (
                    <span className="w-full bg-primary/55" style={{ height: `${inputPct}%` }} />
                  )}
                  {outputPct > 0 && (
                    <span className="w-full bg-primary" style={{ height: `${outputPct}%` }} />
                  )}
                </span>
              ) : (
                <span className="h-0.5 w-full rounded-full bg-muted-foreground/25" />
              )}
              {isSelected && (
                <span aria-hidden className="pointer-events-none absolute inset-x-0.5 -bottom-1.5 h-0.5 rounded-full bg-foreground" />
              )}
            </button>
          )
        })}
      </div>

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{firstDay ? formatUsageDayLabel(firstDay.day) : ""}</span>
        <span>{lastDay ? (lastDay.period === "in_progress" ? "Today" : formatUsageDayLabel(lastDay.day)) : ""}</span>
      </div>

      {selected && (
        <div
          aria-live="polite"
          data-testid={summaryTestId}
          className="flex flex-col gap-1.5 rounded-md bg-muted/50 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium text-foreground">
              {formatUsageDayLabel(selected.day)}
              {selected.period === "in_progress" && (
                <span className="ml-1.5 font-normal text-muted-foreground">Today</span>
              )}
            </span>
            <span className={selected.unavailable ? "text-muted-foreground" : "font-mono font-medium tabular-nums text-foreground"}>
              {selected.unavailable
                ? "Not reported"
                : formatSummaryTotal(selected.total)}
            </span>
          </div>
          {rawSelected ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span>
                Output <span className={rawSelected.metrics.output === null ? "text-muted-foreground" : "font-mono tabular-nums text-foreground"}>{formatMetricValue(rawSelected.metrics.output, "compact")}</span>
              </span>
              <span>
                New input <span className={rawSelected.metrics.input === null ? "text-muted-foreground" : "font-mono tabular-nums text-foreground"}>{formatMetricValue(rawSelected.metrics.input, "compact")}</span>
              </span>
              <span>
                Cached <span className={rawSelected.metrics.cache === null ? "text-muted-foreground" : "font-mono tabular-nums text-foreground"}>{formatMetricValue(rawSelected.metrics.cache, "compact")}</span>
                {selectedCachePct !== null && ` (${selectedCachePct}%)`}
              </span>
            </div>
          ) : selected.unavailable ? (
            <span className="text-xs text-muted-foreground">No usage reported on this day.</span>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span>
                Output <span className="font-mono tabular-nums text-foreground">{formatCompactTokens(selected.output)}</span>
              </span>
              <span>
                New input <span className="font-mono tabular-nums text-foreground">{formatCompactTokens(selected.input)}</span>
              </span>
              <span>
                Cached <span className="font-mono tabular-nums text-foreground">{formatCompactTokens(selected.cache)}</span>
                {selectedCachePct !== null && ` (${selectedCachePct}%)`}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function TokenRankingList({
  rows,
  emptyLabel = "No usage recorded in this period.",
}: {
  rows: Array<{
    key: string
    label: string
    sub?: string
    total: number
    sharePct: number
  }>
  emptyLabel?: string
}) {
  if (rows.length === 0) {
    return <p className="py-2 text-xs text-muted-foreground">{emptyLabel}</p>
  }
  const peak = rows.reduce((max, row) => Math.max(max, row.total), 0)
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row) => {
        const widthPct = peak > 0 ? Math.max(row.total > 0 ? 4 : 0, Math.round((row.total / peak) * 100)) : 0
        return (
          <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_minmax(3.5rem,1.2fr)_auto] items-center gap-3 text-xs">
            <div className="min-w-0">
              <div className="truncate font-medium text-foreground">{row.label}</div>
              {row.sub && <div className="truncate text-xs text-muted-foreground">{row.sub}</div>}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-200"
                style={{ width: `${widthPct}%` }}
              />
            </div>
            <div className="text-right font-mono tabular-nums text-foreground">
              {formatCompactTokens(row.total)}
              {row.total > 0 && (
                <span className="ml-1 text-xs text-muted-foreground">{row.sharePct}%</span>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function BotDayTooltipContent({ day }: { day: BotUsageDay }) {
  const presentation = usageDayPresentation(day)
  const cacheShare = computeCacheSharePct(presentation.knownTotal, presentation.cache)
  return (
    <span className="flex min-w-44 flex-col gap-1">
      <span className="flex items-center justify-between gap-4 font-medium">
        <span>{formatUsageDayLabel(day.day)}</span>
        <span className="font-mono tabular-nums">
          {presentation.unavailable ? "Not reported" : formatCompactTokens(presentation.knownTotal)}
        </span>
      </span>
      {SERIES.map((series) => (
        <span key={series.key} className="flex items-center justify-between gap-4 text-xs">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className={cn("size-1.5 rounded-xs", series.barClass)} />
            <span>{series.label}</span>
          </span>
          <span className="font-mono tabular-nums">
            {formatMetricValue(day.metrics[series.key])}
            {series.key === "cache" && cacheShare !== null && ` (${cacheShare}%)`}
          </span>
        </span>
      ))}
    </span>
  )
}

function BotSparkBars({
  botId,
  days,
  peak,
  interactive,
  ariaLabel,
}: {
  botId: string
  days: BotUsageDay[]
  peak: number
  interactive: boolean
  ariaLabel: string
}) {
  return (
    <span
      role={interactive ? "img" : undefined}
      aria-label={interactive ? ariaLabel : undefined}
      aria-hidden={interactive ? undefined : true}
      data-testid={tid.botUsage(botId)}
      className="flex h-7 w-24 items-end gap-0.5 sm:w-28"
    >
      {days.map((day) => {
        const presentation = usageDayPresentation(day)
        const hPct = barHeightPercent(presentation.knownTotal, peak)
        const isPeak = peak > 0 && presentation.knownTotal === peak
        const bar = (
          <span
            key={day.day}
            aria-label={interactive ? accessibleDayLabel(day) : undefined}
            data-testid={tid.botUsageDay(botId, day.day)}
            className="flex h-full min-w-0 flex-1 items-end"
          >
            {hPct > 0 ? (
              <span
                className={cn(
                  "w-full rounded-t-xs transition-colors",
                  isPeak ? "bg-primary" : "bg-primary/55",
                )}
                style={{ height: `${hPct}%` }}
              />
            ) : (
              <span className="h-0.5 w-full rounded-full bg-muted-foreground/20" />
            )}
          </span>
        )
        if (!interactive) return bar
        return (
          <Tooltip key={day.day}>
            <TooltipTrigger render={bar} />
            <TooltipContent className="items-start">
              <BotDayTooltipContent day={day} />
            </TooltipContent>
          </Tooltip>
        )
      })}
    </span>
  )
}

export function BotTokenUsageHeatmap({
  botId,
  botName,
  usage,
  windowDays = 30,
  className,
}: {
  botId: string
  botName?: string
  usage?: BotTokenUsage
  windowDays?: UsageWindowDays
  className?: string
}) {
  const breakpoint = useBreakpoint()
  const rollup = useMemo(() => rollupBotUsage(usage, windowDays), [usage, windowDays])
  const newestDay = rollup.days.at(-1)
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom(newestDay?.day ?? ""))

  useEffect(() => {
    if (!newestDay || rollup.days.some((day) => day.day === selectedDayKey)) return
    setSelectedDayKey(newestDay.day)
  }, [newestDay, rollup.days, selectedDayKey, setSelectedDayKey])

  const rawDaysByKey = useMemo(
    () => new Map(rollup.days.map((day) => [day.day, day])),
    [rollup.days],
  )

  if (!usage || usage.capability !== "supported") return null

  const totalLabel = rollup.hasKnownData ? formatCompactTokens(rollup.total) : "—"
  const subLabel = rollup.total > 0 && rollup.cacheSharePct !== null
    ? `${windowDays}d · ${rollup.cacheSharePct}% cached`
    : rollup.hasKnownData
      ? `${windowDays}d · 0 tokens`
      : `${windowDays}d · no data`
  const ariaLabel = `Token usage over the last ${windowDays} days: ${formatExactTokens(rollup.total)} tokens total`

  const dialogDescription = rollup.cacheSharePct !== null
    ? `Last ${windowDays} days · ${rollup.cacheSharePct}% came from cached context. Tap any bar to inspect a day.`
    : `Last ${windowDays} days. Tap any bar to inspect daily input, output, and cached tokens.`

  const dialog = (
    <DialogContent data-testid={tid.botUsageDialog(botId)} className="gap-4">
      <DialogHeader>
        <DialogTitle>{botName ? `${botName} · Token usage` : "Token usage"}</DialogTitle>
        <DialogDescription>{dialogDescription}</DialogDescription>
      </DialogHeader>

      <div className="grid grid-cols-3 gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">{windowDays}d total</div>
          <div className="truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {totalLabel}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">Today</div>
          <div className="truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {rollup.todayTotal === null ? "—" : formatCompactTokens(rollup.todayTotal)}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-xs text-muted-foreground">Cached</div>
          <div className="truncate font-mono text-base font-semibold tabular-nums text-foreground">
            {rollup.cacheSharePct === null ? "—" : `${rollup.cacheSharePct}%`}
          </div>
        </div>
      </div>

      <TokenStackedBarChart
        days={rollup.aggregatedDays}
        selectedDayKey={selectedDayKey}
        onSelectDay={setSelectedDayKey}
        heightClass="h-28"
        barTestId={(day) => tid.botUsageDialogDay(botId, day)}
        summaryTestId={tid.botUsageDialogSummary(botId)}
        rawDaysByKey={rawDaysByKey}
        ariaLabel={`Daily token usage over the last ${windowDays} days`}
      />

      <TokenMixShareBar input={rollup.input} output={rollup.output} cache={rollup.cache} />
    </DialogContent>
  )

  if (breakpoint === "mobile") {
    return (
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen && newestDay) setSelectedDayKey(newestDay.day)
          setOpen(nextOpen)
        }}
      >
        <DialogTrigger
          render={
            <button
              type="button"
              aria-label="Open token usage details"
              aria-haspopup="dialog"
              data-testid={tid.botUsageTrigger(botId)}
              className={cn(
                "flex min-h-11 items-center gap-3 rounded-md px-1.5 py-1 text-left outline-none active:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                className,
              )}
            />
          }
        >
          <span className="flex shrink-0 flex-col">
            <span className="font-mono text-sm font-medium leading-tight tabular-nums text-foreground">
              {totalLabel}
            </span>
            <span className="whitespace-nowrap text-xs leading-tight text-muted-foreground">{subLabel}</span>
          </span>
          <BotSparkBars
            botId={botId}
            days={rollup.days}
            peak={rollup.peakDayTotal}
            interactive={false}
            ariaLabel={ariaLabel}
          />
        </DialogTrigger>
        {dialog}
      </Dialog>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen && newestDay) setSelectedDayKey(newestDay.day)
        setOpen(nextOpen)
      }}
    >
      <div className={cn("flex items-center gap-3", className)}>
        <DialogTrigger
          render={
            <button
              type="button"
              aria-label="Open token usage details"
              aria-haspopup="dialog"
              data-testid={tid.botUsageTrigger(botId)}
              className="flex flex-col items-end rounded-md px-1.5 py-1 text-right transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            />
          }
        >
          <span className="font-mono text-sm font-medium leading-tight tabular-nums text-foreground">
            {totalLabel}
          </span>
          <span className="whitespace-nowrap text-xs leading-tight text-muted-foreground">{subLabel}</span>
        </DialogTrigger>
        <BotSparkBars
          botId={botId}
          days={rollup.days}
          peak={rollup.peakDayTotal}
          interactive
          ariaLabel={ariaLabel}
        />
      </div>
      {dialog}
    </Dialog>
  )
}

export function MachineTokenUsageSummary({
  machineId,
  machineName,
  bots,
  windowDays = 30,
}: {
  machineId: string
  machineName: string
  bots: Pick<BotSummary, "id" | "name" | "image" | "usage">[]
  windowDays?: UsageWindowDays
}) {
  const rollup = useMemo(() => rollupCollectionUsage(bots, windowDays), [bots, windowDays])
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const newestDay = rollup.days.at(-1)
  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom(newestDay?.day ?? ""))

  useEffect(() => {
    if (!newestDay || rollup.days.some((day) => day.day === selectedDayKey)) return
    setSelectedDayKey(newestDay.day)
  }, [newestDay, rollup.days, selectedDayKey, setSelectedDayKey])

  if (rollup.supportedBotCount === 0) return null

  const totalText = rollup.hasKnownData ? formatCompactTokens(rollup.total) : "No usage yet"
  const triggerAria = rollup.hasKnownData
    ? `${machineName} token usage over ${windowDays} days: ${formatExactTokens(rollup.total)} tokens`
    : `${machineName} token usage over ${windowDays} days: no usage yet`

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen && newestDay) setSelectedDayKey(newestDay.day)
        setOpen(nextOpen)
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-expanded={open}
            aria-label={triggerAria}
            data-testid={tid.machineTokenUsage(machineId)}
            className="group flex min-h-11 max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7 sm:py-1"
          >
            <BarChart3 className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 text-foreground/70">Tokens {windowDays}d</span>
            <span aria-hidden className="shrink-0 text-border">·</span>
            <span className="font-mono font-medium tabular-nums text-foreground/90">
              {totalText}
            </span>
            {rollup.cacheSharePct !== null && (
              <>
                <span aria-hidden className="shrink-0 text-border">·</span>
                <span className="shrink-0">{rollup.cacheSharePct}% cached</span>
              </>
            )}
            <ChevronDown className="size-3 shrink-0 transition-transform group-data-popup-open:rotate-180" />
          </button>
        }
      />
      <PopoverContent
        align="start"
        className="w-80 max-w-[calc(100vw-1rem)] p-4"
        data-testid={tid.machineTokenUsageDetail(machineId)}
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              <h3 className="truncate text-sm font-medium text-foreground">{machineName}</h3>
              <p className="text-xs text-muted-foreground">
                Last {windowDays} days · {rollup.supportedBotCount} {rollup.supportedBotCount === 1 ? "bot" : "bots"}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <div className="font-mono text-lg font-semibold leading-none tabular-nums text-foreground">
                {rollup.hasKnownData ? formatCompactTokens(rollup.total) : "—"}
              </div>
              {rollup.todayTotal !== null && (
                <div className="mt-1 text-xs text-muted-foreground">
                  Today <span className="font-mono tabular-nums text-foreground">{formatCompactTokens(rollup.todayTotal)}</span>
                </div>
              )}
            </div>
          </div>

          <TokenStackedBarChart
            days={rollup.days}
            selectedDayKey={selectedDayKey}
            onSelectDay={setSelectedDayKey}
            heightClass="h-20"
            ariaLabel={`${machineName} daily token usage`}
          />

          <TokenMixShareBar input={rollup.input} output={rollup.output} cache={rollup.cache} />

          {rollup.byBot.length > 0 && (
            <div className="flex flex-col gap-2 border-t border-border/70 pt-3">
              <span className="text-xs font-medium text-muted-foreground">By bot</span>
              <TokenRankingList
                rows={rollup.byBot.map((item) => ({
                  key: item.id,
                  label: item.name,
                  sub: item.cacheSharePct !== null ? `${item.cacheSharePct}% cached` : undefined,
                  total: item.total,
                  sharePct: item.sharePct,
                }))}
              />
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function BotTokenUsageOverviewCard({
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
  const newestDay = rollup.days.at(-1)
  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom(newestDay?.day ?? ""))
  const [breakdownOpen, setBreakdownOpen] = useAtom(useCreateAtom(false))
  const [breakdownTab, setBreakdownTab] = useAtom(useCreateAtom<"machine" | "bot">("machine"))

  useEffect(() => {
    if (!newestDay || rollup.days.some((day) => day.day === selectedDayKey)) return
    setSelectedDayKey(newestDay.day)
  }, [newestDay, rollup.days, selectedDayKey, setSelectedDayKey])

  if (rollup.supportedBotCount === 0) return null

  const showBreakdown = machines.length > 1 || rollup.byBot.length > 1
  const activeTab = machines.length <= 1 && breakdownTab === "machine" ? "bot" : breakdownTab

  return (
    <Card data-shell="cassette" data-testid={tid.botUsageOverview} className="flex flex-col gap-4 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-sm font-medium leading-tight text-foreground">Token usage</h2>
          <span className="text-xs text-muted-foreground">
            {machines.length} {machines.length === 1 ? "machine" : "machines"} · {rollup.supportedBotCount} {rollup.supportedBotCount === 1 ? "bot" : "bots"}
          </span>
        </div>
        <Tabs
          value={String(windowDays)}
          onValueChange={(value) => {
            if (value === "7" || value === "30") onWindowDaysChange(Number(value) as UsageWindowDays)
          }}
        >
          <TabsList className="h-7 shrink-0 p-0.5">
            <TabsTrigger
              value="7"
              data-testid={tid.botUsageOverviewPeriod(7)}
              className="px-2.5 text-xs"
            >
              7D
            </TabsTrigger>
            <TabsTrigger
              value="30"
              data-testid={tid.botUsageOverviewPeriod(30)}
              className="px-2.5 text-xs"
            >
              30D
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,12.5rem)_minmax(0,1fr)] sm:items-start">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">
            Last {windowDays} days total
          </span>
          <span className="font-mono text-3xl font-semibold leading-none tracking-tight tabular-nums text-foreground">
            {rollup.hasKnownData ? formatCompactTokens(rollup.total) : "—"}
          </span>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span>
              Today <span className="font-mono tabular-nums text-foreground">{rollup.todayTotal === null ? "—" : formatCompactTokens(rollup.todayTotal)}</span>
            </span>
            <span aria-hidden className="text-border">·</span>
            <span>
              Avg <span className="font-mono tabular-nums text-foreground">{rollup.hasKnownData ? `${formatCompactTokens(rollup.dailyAvg)}/d` : "—"}</span>
            </span>
          </div>
          {rollup.cacheSharePct !== null && (
            <p className="text-xs text-muted-foreground">
              {rollup.cacheSharePct}% from cached context
            </p>
          )}
        </div>

        <TokenStackedBarChart
          days={rollup.days}
          selectedDayKey={selectedDayKey}
          onSelectDay={setSelectedDayKey}
          heightClass="h-24"
          barTestId={tid.botUsageOverviewDay}
          summaryTestId={tid.botUsageOverviewSummary}
          ariaLabel={`Total token usage over the last ${windowDays} days`}
        />
      </div>

      <TokenMixShareBar input={rollup.input} output={rollup.output} cache={rollup.cache} />

      {showBreakdown && (
        <div className="border-t border-border/70 pt-3">
          <button
            type="button"
            aria-expanded={breakdownOpen}
            onClick={() => setBreakdownOpen((current) => !current)}
            className="flex min-h-8 items-center gap-1.5 rounded-md text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <ChevronDown className={cn("size-3.5 transition-transform", breakdownOpen ? "" : "-rotate-90")} />
            <span>Breakdown by {machines.length > 1 ? "machine & bot" : "bot"}</span>
          </button>

          {breakdownOpen && (
            <div className="mt-3 flex flex-col gap-3">
              {machines.length > 1 && (
                <Tabs
                  value={activeTab}
                  onValueChange={(value) => {
                    if (value === "machine" || value === "bot") setBreakdownTab(value)
                  }}
                >
                  <TabsList className="h-7 p-0.5">
                    <TabsTrigger value="machine" className="px-2.5 text-xs">
                      By machine
                    </TabsTrigger>
                    <TabsTrigger value="bot" className="px-2.5 text-xs">
                      By bot
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              {activeTab === "machine" && machines.length > 1 ? (
                <TokenRankingList
                  rows={machines.map((item) => ({
                    key: item.machineId,
                    label: item.name,
                    sub: [
                      `${item.botCount} ${item.botCount === 1 ? "bot" : "bots"}`,
                      item.cacheSharePct !== null ? `${item.cacheSharePct}% cached` : null,
                    ].filter(Boolean).join(" · "),
                    total: item.total,
                    sharePct: item.sharePct,
                  }))}
                />
              ) : (
                <TokenRankingList
                  rows={rollup.byBot.map((item) => ({
                    key: item.id,
                    label: item.name,
                    sub: item.cacheSharePct !== null ? `${item.cacheSharePct}% cached` : undefined,
                    total: item.total,
                    sharePct: item.sharePct,
                  }))}
                />
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  )
}

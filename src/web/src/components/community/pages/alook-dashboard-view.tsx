"use client"

import { useMemo, useState } from "react"
import {
  ChevronDown, ChevronUpIcon, ListChevronsUpDown, MinusIcon,
  RefreshCw, Search, TrendingDown, TrendingUp,
} from "@/components/icons/lucide"
import tn from "@/components/brand/technostalgia-community"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  DASHBOARD_FILTER_ALL, computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, filterDashboardDatasets, formatDashboardValue, getDashboardFilterOptions,
  initialDashboardFilters, isNumericDashboardColumn,
  type CellValue, type DashboardContent, type DashboardDataset,
  type DashboardMetricWidget, type DashboardTableWidget, type DashboardWidget,
} from "@alook/shared/dashboard"
import { cn } from "@/lib/utils"
import { DashboardChartBody, DashboardProgressList, DashboardProvenance } from "./alook-dashboard-charts"

const WIDE_SPANS = [
  "", "@3xl:col-span-1", "@3xl:col-span-2", "@3xl:col-span-3", "@3xl:col-span-4", "@3xl:col-span-5",
  "@3xl:col-span-6", "@3xl:col-span-7", "@3xl:col-span-8", "@3xl:col-span-9", "@3xl:col-span-10",
  "@3xl:col-span-11", "@3xl:col-span-12",
] as const

function spanFor(w: DashboardWidget): string {
  const base = w.type === "metric" ? "col-span-6" : "col-span-12"
  return `${base} ${WIDE_SPANS[defaultDashboardWidgetSpan(w)] ?? "@3xl:col-span-12"}`
}

const KICKERS: Record<string, string> = {
  area: "Area · Trend", line: "Line · Trend", pie: "Donut · Share",
  progress: "Progress · Targets", table: "Table · Sortable", text: "Note",
}

function widgetKicker(w: DashboardWidget): string {
  if (w.type === "bar") return w.stacked ? "Bar · Stacked" : w.horizontal ? "Bar · Ranked" : "Bar · Grouped"
  return KICKERS[w.type] ?? "Note"
}

function splitAccentTitle(title: string): [string, string] {
  const parts = title.trim().split(/\s+/)
  return parts.length <= 1 ? ["", title] : [`${parts.slice(0, -1).join(" ")} `, parts[parts.length - 1]!]
}

function MetricCard({
  widget,
  dataset,
  rows,
}: {
  widget: DashboardMetricWidget
  dataset: DashboardDataset
  rows: readonly CellValue[][]
}) {
  const m = useMemo(() => computeMetricWidget(widget, dataset, rows), [widget, dataset, rows])
  const tone = m.positive === true
    ? "text-(--approval-pass)"
    : m.positive === false ? "text-destructive" : "text-muted-foreground"
  const Icon = m.direction === "up" ? TrendingUp : m.direction === "down" ? TrendingDown : MinusIcon
  return (
    <Card size="sm" className="h-full justify-between gap-3 py-4">
      <CardHeader className="px-4">
        <p className="truncate font-mono text-xs text-muted-foreground">{widget.title ?? widget.value}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5 px-4">
        <span className="truncate font-mono text-2xl font-bold leading-none tracking-tight tabular-nums text-foreground sm:text-3xl">
          {m.formattedValue}
        </span>
        {m.deltaText ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Badge variant="outline" className="font-mono text-xs tabular-nums">
              <span className={cn("inline-flex items-center gap-1", tone)}>
                <Icon className="size-3 shrink-0" aria-hidden="true" />
                <span>{m.deltaText}</span>
              </span>
            </Badge>
            {widget.changeLabel ? <span className="truncate font-mono text-xs text-muted-foreground">{widget.changeLabel}</span> : null}
          </div>
        ) : widget.caption ? <span className="truncate text-xs text-muted-foreground">{widget.caption}</span> : null}
      </CardContent>
    </Card>
  )
}

const MAX_CLIENT_TABLE_CELLS = 10_000

function TableCardBody({
  widget,
  dataset,
  rows,
  maxRows,
}: {
  widget: DashboardTableWidget
  dataset: DashboardDataset
  rows: readonly CellValue[][]
  maxRows: number
}) {
  const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" } | null>(null)
  const computed = useMemo(() => computeTableWidget(widget, dataset, rows, sort), [widget, dataset, rows, sort])
  const visibleRows = computed.rows.slice(0, maxRows)
  const truncated = visibleRows.length < computed.rows.length
  const activeSort = sort ?? (widget.sortBy ? { key: widget.sortBy.key, direction: widget.sortBy.direction ?? "desc" } : null)
  const toggleSort = (key: string) => setSort((prev) => {
    const cur = prev ?? activeSort
    return { key, direction: cur?.key === key && cur.direction === "desc" ? "asc" : "desc" }
  })
  return (
    <div className="flex flex-col gap-2">
      <Table
        orientation="both" viewportClassName="max-h-95" className="text-xs"
        containerClassName="rounded-xl border border-border bg-background/60"
      >
        <TableHeader className="sticky top-0 z-10 bg-(--tn-surface-2)">
          <TableRow className="hover:bg-transparent">
            {computed.columns.map((col, colIdx) => {
              const num = isNumericDashboardColumn(col.type)
              const sorted = activeSort?.key === col.key
              const SortIcon = !sorted ? ListChevronsUpDown : activeSort.direction === "asc" ? ChevronUpIcon : ChevronDown
              const btnCls = cn(
                "inline-flex items-center gap-1 rounded-sm font-mono text-xs font-medium text-muted-foreground",
                "transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                num && "flex-row-reverse",
              )
              return (
                <TableHead
                  key={`${col.key}-${colIdx}`}
                  className={cn("h-9 px-3 font-mono text-xs text-muted-foreground", num && "text-right")}
                >
                  <button type="button" onClick={() => toggleSort(col.key)} className={btnCls}>
                    <span>{col.label}</span>
                    <SortIcon className={cn("size-3 shrink-0", sorted ? "text-foreground" : "opacity-45")} aria-hidden="true" />
                  </button>
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {!visibleRows.length ? (
            <TableRow>
              <TableCell
                colSpan={Math.max(computed.columns.length, 1)}
                className="py-8 text-center font-mono text-xs text-muted-foreground"
              >
                {truncated ? `Showing 0 of ${computed.rows.length} rows` : "No matching rows"}
              </TableCell>
            </TableRow>
          ) : visibleRows.map((row, rIdx) => (
            <TableRow key={rIdx}>
              {computed.columns.map((col, colIdx) => (
                <TableCell
                  key={`${col.key}-${colIdx}`}
                  className={cn("px-3 py-2.5", isNumericDashboardColumn(col.type) && "text-right font-mono tabular-nums")}
                >
                  {formatDashboardValue(row[col.index], { format: col.type, currency: col.currency, unit: col.unit })}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {truncated && visibleRows.length > 0 ? (
        <p className="font-mono text-xs text-muted-foreground">Showing {visibleRows.length} of {computed.rows.length} rows</p>
      ) : null}
    </div>
  )
}

export type DashboardFilterChangeKind = "tabs" | "select" | "search" | "clear"

interface DashboardViewProps {
  title: string
  content: DashboardContent
  schemaKey?: string
  liveUpdatedLabel?: string
  refreshing?: boolean
  onRefresh?: () => void
  onFilterChange?: (kind: DashboardFilterChangeKind) => void
}

function takeTableMaxRows(
  widget: DashboardTableWidget,
  ds: DashboardDataset,
  rowCount: number,
  budget: { tableCells: number },
): number {
  const keys = widget.columns?.length
    ? [...new Set(widget.columns)].filter((k) => ds.columns.some((c) => c.key === k))
    : ds.columns.map((c) => c.key)
  const colCount = Math.max(1, keys.length)
  const allowed = Math.min(widget.limit ?? 200, 500, rowCount, Math.floor(budget.tableCells / colCount))
  budget.tableCells = Math.max(0, budget.tableCells - allowed * colCount)
  return allowed
}

function DashboardBody({
  title, content, liveUpdatedLabel, refreshing, onRefresh, onFilterChange,
}: Omit<DashboardViewProps, "schemaKey">) {
  const defaults = useMemo(() => initialDashboardFilters(content.filters), [content.filters])
  const [filterState, setFilterState] = useState<Record<string, string>>(defaults)
  const filterOptions = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const f of content.filters ?? []) {
      if (f.type !== "search") map.set(f.id, getDashboardFilterOptions(content.datasets, f.field))
    }
    return map
  }, [content.datasets, content.filters])
  const filteredDatasets = useMemo(
    () => filterDashboardDatasets(content.datasets, content.filters, filterState),
    [content.datasets, content.filters, filterState],
  )
  const hasActiveFilters = (content.filters ?? []).some((f) => {
    const cur = Object.hasOwn(filterState, f.id) ? filterState[f.id]! : ""
    const def = Object.hasOwn(defaults, f.id) ? defaults[f.id]! : ""
    return cur !== def
  })
  const freshness = liveUpdatedLabel ?? Object.values(content.datasets).find((d) => d.asOf)?.asOf
  const [titleLead, titleAccent] = splitAccentTitle(title)
  const updateFilter = (id: string, val: string, kind: DashboardFilterChangeKind) => {
    setFilterState((prev) => ({ ...prev, [id]: val }))
    onFilterChange?.(kind)
  }
  const clearFilters = () => {
    setFilterState(defaults)
    onFilterChange?.("clear")
  }
  const cellBudget = { tableCells: MAX_CLIENT_TABLE_CELLS }

  return (
    <div className={cn("@container w-full min-w-0 text-foreground", tn.grid)}>
      <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-6 px-4 py-6 sm:gap-7 sm:px-8 sm:py-9">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex min-w-0 flex-col items-start gap-2.5">
            {freshness ? (
              <Badge variant="default" className="font-mono text-xs tabular-nums">
                <span className="size-1.5 shrink-0 rounded-full bg-(--status-online)" aria-hidden="true" />
                <span>Live · {freshness}</span>
              </Badge>
            ) : null}
            <h1 className="font-heading text-3xl font-extrabold leading-none tracking-tight text-foreground sm:text-4xl">
              {titleLead ? <span>{titleLead}</span> : null}
              <span className="font-brand text-4xl font-bold tracking-normal text-primary sm:text-5xl">{titleAccent}</span>
            </h1>
            {content.description ? (
              <p className="max-w-[60ch] text-sm leading-relaxed text-muted-foreground sm:text-base">{content.description}</p>
            ) : null}
          </div>
          {content.refresh && onRefresh ? (
            <Button type="button" variant="default" size="sm" disabled={refreshing} onClick={onRefresh} className="h-11 shrink-0 sm:h-9">
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} aria-hidden="true" />
              <span>{content.refresh.label ?? "Refresh"}</span>
            </Button>
          ) : null}
        </header>
        {content.filters?.length ? (
          <div className="flex flex-wrap items-center gap-3" role="search" aria-label="Dashboard filters">
            {content.filters.map((f) => {
              const val = Object.hasOwn(filterState, f.id)
                ? filterState[f.id]!
                : (f.type === "search" ? "" : DASHBOARD_FILTER_ALL)
              if (f.type === "search") {
                return (
                  <div key={f.id} className="relative min-w-0 flex-1 basis-48 sm:max-w-64">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      value={val} onChange={(e) => updateFilter(f.id, e.target.value, "search")}
                      placeholder={f.label} aria-label={f.label} className="h-11 pl-8 sm:h-9"
                    />
                  </div>
                )
              }
              const options = filterOptions.get(f.id) ?? []
              const onFilterPick = (kind: "tabs" | "select") => (next: unknown) =>
                updateFilter(f.id, String(next ?? DASHBOARD_FILTER_ALL), kind)
              return options.length <= 4 ? (
                <Tabs key={f.id} value={val} onValueChange={onFilterPick("tabs")} className="max-w-full">
                  <TabsList aria-label={f.label}>
                    <TabsTrigger value={DASHBOARD_FILTER_ALL}>All</TabsTrigger>
                    {options.map((opt) => <TabsTrigger key={opt} value={opt}>{opt}</TabsTrigger>)}
                  </TabsList>
                </Tabs>
              ) : (
                <Select key={f.id} value={val} onValueChange={onFilterPick("select")}>
                  <SelectTrigger aria-label={f.label} className="min-w-36 data-[size=default]:h-11 sm:data-[size=default]:h-9">
                    <SelectValue>{`${f.label}: ${val === DASHBOARD_FILTER_ALL ? "All" : val}`}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DASHBOARD_FILTER_ALL}>All</SelectItem>
                    {options.map((opt) => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
                  </SelectContent>
                </Select>
              )
            })}
            {hasActiveFilters ? (
              <Button type="button" variant="ghost" size="sm" onClick={clearFilters} className="h-11 text-muted-foreground sm:h-9">
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="grid grid-cols-12 gap-4 sm:gap-5">
          {content.widgets.map((widget) => {
            const cls = cn("min-w-0", spanFor(widget))
            if (widget.type === "text") {
              return (
                <div key={widget.id} className={cls}>
                  <Card className={cn("gap-2.5 bg-(--tn-surface-2) py-5", tn.paper)}>
                    <CardHeader className="px-5">
                      <span className="font-brand text-xl font-bold leading-none text-primary">Takeaway</span>
                      {widget.title ? <CardTitle className="text-base">{widget.title}</CardTitle> : null}
                    </CardHeader>
                    <CardContent className="px-5">
                      <p className="max-w-[65ch] text-sm leading-relaxed text-foreground/90">{widget.text}</p>
                    </CardContent>
                  </Card>
                </div>
              )
            }
            if (!Object.hasOwn(content.datasets, widget.dataset)) return null
            const ds = content.datasets[widget.dataset]!
            const rows = Object.hasOwn(filteredDatasets, widget.dataset) ? filteredDatasets[widget.dataset]! : ds.rows
            if (widget.type === "metric") {
              return <div key={widget.id} className={cls}><MetricCard widget={widget} dataset={ds} rows={rows} /></div>
            }
            const tableMaxRows = widget.type === "table" ? takeTableMaxRows(widget, ds, rows.length, cellBudget) : 0
            const body = widget.type === "progress"
              ? <DashboardProgressList items={computeProgressWidget(widget, ds, rows)} />
              : widget.type === "table"
                ? <TableCardBody widget={widget} dataset={ds} rows={rows} maxRows={tableMaxRows} />
                : <DashboardChartBody widget={widget} data={computeChartWidget(widget, ds, rows)} />
            return (
              <div key={widget.id} className={cls}>
                <Card className="h-full gap-4 py-5 has-data-[slot=card-footer]:pb-0">
                  <CardHeader className="px-5">
                    <p className="font-mono text-xs text-muted-foreground">{widgetKicker(widget)}</p>
                    {widget.title ? <CardTitle className="text-base">{widget.title}</CardTitle> : null}
                    {widget.caption ? <CardDescription className="text-xs">{widget.caption}</CardDescription> : null}
                  </CardHeader>
                  <CardContent className="flex-1 px-5">{body}</CardContent>
                  {ds.sources?.length || ds.asOf ? (
                    <CardFooter className="bg-muted/35 px-5 py-3">
                      <DashboardProvenance sources={ds.sources} asOf={ds.asOf} />
                    </CardFooter>
                  ) : null}
                </Card>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

export function AlookDashboardView({ schemaKey, ...rest }: DashboardViewProps) {
  const key = schemaKey ?? (rest.content.filters ?? [])
    .map((f) => `${f.id}:${f.field}:${f.type ?? "select"}:${f.default ?? ""}`).join("|")
  return <DashboardBody key={key} {...rest} />
}

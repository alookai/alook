"use client"

import { useMemo, useState } from "react"
import { ChevronDown, ChevronUpIcon, ListChevronsUpDown, MinusIcon, RefreshCw, Search, TrendingDown, TrendingUp } from "@/components/icons/lucide"
import tn from "@/components/brand/technostalgia-community"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  computeChartWidget,
  computeMetricWidget,
  computeProgressWidget,
  computeTableWidget,
  filterDashboardRows,
  formatDashboardValue,
  getDashboardFilterOptions,
  initialDashboardFilters,
  type CellValue,
  type DashboardContent,
  type DashboardDataset,
  type DashboardMetricWidget,
  type DashboardTableWidget,
  type DashboardWidget,
} from "@alook/shared/dashboard"
import { cn } from "@/lib/utils"
import { DashboardChartBody, DashboardProgressList, DashboardProvenance } from "./alook-dashboard-charts"

const WIDE_SPANS = [
  "", "@3xl:col-span-1", "@3xl:col-span-2", "@3xl:col-span-3", "@3xl:col-span-4", "@3xl:col-span-5", "@3xl:col-span-6",
  "@3xl:col-span-7", "@3xl:col-span-8", "@3xl:col-span-9", "@3xl:col-span-10", "@3xl:col-span-11", "@3xl:col-span-12",
] as const

const spanFor = (w: DashboardWidget) =>
  `${w.type === "metric" ? "col-span-6" : "col-span-12"} ${WIDE_SPANS[w.span ?? (w.type === "metric" ? 3 : w.type === "table" || w.type === "text" ? 12 : 6)] ?? "@3xl:col-span-12"}`

const widgetKicker = (w: DashboardWidget) =>
  w.type === "bar" ? (w.stacked ? "Bar · Stacked" : w.horizontal ? "Bar · Ranked" : "Bar · Grouped")
    : w.type === "area" ? "Area · Trend"
      : w.type === "line" ? "Line · Trend"
        : w.type === "pie" ? "Donut · Share"
          : w.type === "progress" ? "Progress · Targets"
            : w.type === "table" ? "Table · Sortable" : "Note"

function splitAccentTitle(title: string): [string, string] {
  const parts = title.trim().split(/\s+/)
  if (parts.length <= 1) return ["", title]
  const last = parts.pop()!
  return [`${parts.join(" ")} `, last]
}

function MetricCard({ widget, dataset, rows }: { widget: DashboardMetricWidget; dataset: DashboardDataset; rows: readonly CellValue[][] }) {
  const m = useMemo(() => computeMetricWidget(widget, dataset, rows), [widget, dataset, rows])
  const tone = m.positive === true ? "text-(--approval-pass)" : m.positive === false ? "text-destructive" : "text-muted-foreground"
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
            {m.changeLabel ? <span className="truncate font-mono text-xs text-muted-foreground">{m.changeLabel}</span> : null}
          </div>
        ) : widget.caption ? <span className="truncate text-xs text-muted-foreground">{widget.caption}</span> : null}
      </CardContent>
    </Card>
  )
}

function TableCardBody({ widget, dataset, rows }: { widget: DashboardTableWidget; dataset: DashboardDataset; rows: readonly CellValue[][] }) {
  const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" } | null>(null)
  const computed = useMemo(() => computeTableWidget(widget, dataset, rows, sort), [widget, dataset, rows, sort])
  const activeSort = sort ?? (widget.sortBy ? { key: widget.sortBy.key, direction: widget.sortBy.direction ?? "desc" } : null)
  const toggleSort = (key: string) => setSort((prev) => {
    const cur = prev ?? activeSort
    return { key, direction: cur?.key === key && cur.direction === "desc" ? "asc" : "desc" }
  })

  return (
    <ScrollArea orientation="both" className="max-h-95 rounded-xl border border-border bg-background/60">
      <Table className="text-xs">
        <TableHeader className="sticky top-0 z-10 bg-(--tn-surface-2)">
          <TableRow className="hover:bg-transparent">
            {computed.columns.map((col) => {
              const num = col.type === "number" || col.type === "currency" || col.type === "percent"
              const sorted = activeSort?.key === col.key
              const SortIcon = !sorted ? ListChevronsUpDown : activeSort.direction === "asc" ? ChevronUpIcon : ChevronDown
              return (
                <TableHead key={col.key} className={cn("h-9 px-3 font-mono text-xs text-muted-foreground", num && "text-right")}>
                  <button
                    type="button"
                    onClick={() => toggleSort(col.key)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm font-mono text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      num && "flex-row-reverse",
                    )}
                  >
                    <span>{col.label}</span>
                    <SortIcon className={cn("size-3 shrink-0", sorted ? "text-foreground" : "opacity-45")} aria-hidden="true" />
                  </button>
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {!computed.rows.length ? (
            <TableRow>
              <TableCell colSpan={Math.max(computed.columns.length, 1)} className="py-8 text-center font-mono text-xs text-muted-foreground">No matching rows</TableCell>
            </TableRow>
          ) : computed.rows.map((row, rIdx) => (
            <TableRow key={rIdx}>
              {computed.columns.map((col) => {
                const num = col.type === "number" || col.type === "currency" || col.type === "percent"
                return (
                  <TableCell key={col.key} className={cn("px-3 py-2.5", num && "text-right font-mono tabular-nums")}>
                    {formatDashboardValue(row[col.index], { format: col.type, currency: col.currency, unit: col.unit })}
                  </TableCell>
                )
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ScrollArea>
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

function DashboardBody({ title, content, liveUpdatedLabel, refreshing, onRefresh, onFilterChange }: Omit<DashboardViewProps, "schemaKey">) {
  const defaults = useMemo(() => initialDashboardFilters(content.filters), [content.filters])
  const [filterState, setFilterState] = useState<Record<string, string>>(defaults)
  const filterOptions = useMemo(() => Object.fromEntries(
    (content.filters ?? []).filter((f) => f.type !== "search").map((f) => [f.id, getDashboardFilterOptions(content.datasets, f.field)]),
  ), [content.datasets, content.filters])
  const filteredDatasets = useMemo(() => Object.fromEntries(
    Object.entries(content.datasets).map(([k, ds]) => [k, filterDashboardRows(ds, content.filters, filterState)]),
  ), [content.datasets, content.filters, filterState])

  const hasActiveFilters = (content.filters ?? []).some((f) => (filterState[f.id] ?? "") !== (defaults[f.id] ?? ""))
  const freshness = liveUpdatedLabel ?? Object.values(content.datasets).find((d) => d.asOf)?.asOf
  const [titleLead, titleAccent] = splitAccentTitle(title)
  const updateFilter = (id: string, val: string, kind: DashboardFilterChangeKind) => {
    setFilterState((prev) => ({ ...prev, [id]: val }))
    onFilterChange?.(kind)
  }
  const resetFilters = () => {
    setFilterState(defaults)
    onFilterChange?.("clear")
  }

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
              {titleLead}
              <span className="font-brand text-4xl font-bold tracking-normal text-primary sm:text-5xl">{titleAccent}</span>
            </h1>
            {content.description ? <p className="max-w-[60ch] text-sm leading-relaxed text-muted-foreground sm:text-base">{content.description}</p> : null}
          </div>
          {content.refresh && onRefresh ? (
            <div className="shrink-0">
              <Button type="button" variant="default" size="sm" disabled={refreshing} onClick={onRefresh} className="h-11 sm:h-9">
                <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} aria-hidden="true" />
                <span>{content.refresh.label ?? "Refresh"}</span>
              </Button>
            </div>
          ) : null}
        </header>

        {content.filters?.length ? (
          <div className="flex flex-wrap items-center gap-3" role="search" aria-label="Dashboard filters">
            {content.filters.map((f) => {
              const val = filterState[f.id] ?? (f.type === "search" ? "" : "all")
              if (f.type === "search") {
                return (
                  <div key={f.id} className="relative min-w-0 flex-1 basis-48 sm:max-w-64">
                    <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <Input value={val} onChange={(e) => updateFilter(f.id, e.target.value, "search")} placeholder={f.label} aria-label={f.label} className="h-11 pl-8 sm:h-9" />
                  </div>
                )
              }
              const options = filterOptions[f.id] ?? []
              if (options.length <= 4) {
                return (
                  <Tabs key={f.id} value={val} onValueChange={(next) => updateFilter(f.id, String(next ?? "all"), "tabs")} className="max-w-full">
                    <TabsList aria-label={f.label}>
                      <TabsTrigger value="all">All</TabsTrigger>
                      {options.map((opt) => <TabsTrigger key={opt} value={opt}>{opt}</TabsTrigger>)}
                    </TabsList>
                  </Tabs>
                )
              }
              return (
                <Select key={f.id} value={val} onValueChange={(next) => updateFilter(f.id, String(next ?? "all"), "select")}>
                  <SelectTrigger aria-label={f.label} className="min-w-36 data-[size=default]:h-11 sm:data-[size=default]:h-9">
                    <SelectValue>{`${f.label}: ${val === "all" ? "All" : val}`}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All</SelectItem>
                    {options.map((opt) => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
                  </SelectContent>
                </Select>
              )
            })}
            {hasActiveFilters ? (
              <Button type="button" variant="ghost" size="sm" onClick={resetFilters} className="h-11 text-muted-foreground sm:h-9">
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-12 gap-4 sm:gap-5">
          {content.widgets.map((widget) => {
            const span = spanFor(widget)
            if (widget.type === "text") {
              return (
                <div key={widget.id} className={cn("min-w-0", span)}>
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
            const ds = content.datasets[widget.dataset]
            if (!ds) return null
            const rows = filteredDatasets[widget.dataset] ?? ds.rows
            if (widget.type === "metric") return <div key={widget.id} className={cn("min-w-0", span)}><MetricCard widget={widget} dataset={ds} rows={rows} /></div>
            return (
              <div key={widget.id} className={cn("min-w-0", span)}>
                <Card className="h-full gap-4 py-5 has-data-[slot=card-footer]:pb-0">
                  <CardHeader className="px-5">
                    <p className="font-mono text-xs text-muted-foreground">{widgetKicker(widget)}</p>
                    {widget.title ? <CardTitle className="text-base">{widget.title}</CardTitle> : null}
                    {widget.caption ? <CardDescription className="text-xs">{widget.caption}</CardDescription> : null}
                  </CardHeader>
                  <CardContent className="flex-1 px-5">
                    {widget.type === "progress" ? (
                      <DashboardProgressList items={computeProgressWidget(widget, ds, rows).items} />
                    ) : widget.type === "table" ? (
                      <TableCardBody widget={widget} dataset={ds} rows={rows} />
                    ) : (
                      <DashboardChartBody widget={widget} data={computeChartWidget(widget, ds, rows)} />
                    )}
                  </CardContent>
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
  const key = schemaKey ?? (rest.content.filters ?? []).map((f) => `${f.id}:${f.field}:${f.type ?? "select"}:${f.default ?? ""}`).join("|")
  return <DashboardBody key={key} {...rest} />
}

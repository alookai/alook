"use client"

import { useMemo, useState } from "react"
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Label, Line, LineChart, Pie, PieChart, XAxis, YAxis } from "recharts"
import { ChevronDown, ChevronUpIcon, ListChevronsUpDown, MinusIcon, Search, TrendingDown, TrendingUp } from "@/components/icons/lucide"
import tn from "@/components/brand/technostalgia-community"
import { MessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Input } from "@/components/ui/input"
import { Progress, ProgressLabel } from "@/components/ui/progress"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  DASHBOARD_FILTER_ALL, computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, filterDashboardDatasets, formatDashboardValue, getDashboardFilterOptions,
  initialDashboardFilters, isNumericDashboardColumn, safeHttpUrl,
  type CellValue, type ComputedChartData, type ComputedProgressItem, type DashboardChartWidget,
  type DashboardContent, type DashboardDataset, type DashboardMetricWidget, type DashboardSource,
  type DashboardSpan, type DashboardTableWidget, type DashboardWidget,
} from "@alook/shared/dashboard"
import { cn } from "@/lib/utils"

const SPAN_CLASS: Record<DashboardSpan, string> = {
  3: "@3xl:col-span-3",
  4: "@3xl:col-span-4",
  6: "@3xl:col-span-6",
  12: "@3xl:col-span-12",
}
const TOKENS = ["var(--tn-blue)", "var(--tn-sage)", "var(--tn-amber)", "var(--tn-rose)", "var(--tn-muted)"] as const
const colorAt = (i: number) => TOKENS[i % TOKENS.length]!
const MAX_CLIENT_TABLE_CELLS = 10_000
const KICKERS: Record<string, string> = {
  bar: "Bar · Chart", area: "Area · Trend", line: "Line · Trend",
  pie: "Donut · Share", progress: "Progress · Targets", table: "Table · Sortable", text: "Note",
}

function spanFor(w: DashboardWidget): string {
  return `${w.type === "metric" ? "col-span-6" : "col-span-12"} ${SPAN_CLASS[defaultDashboardWidgetSpan(w)]}`
}

function splitAccentTitle(title: string): [string, string] {
  const parts = title.trim().split(/\s+/)
  return parts.length <= 1 ? ["", title] : [`${parts.slice(0, -1).join(" ")} `, parts[parts.length - 1]!]
}

const tooltipRow = (label: string, formatted: string) => (
  <div className="flex flex-1 items-center justify-between gap-3">
    <span className="text-muted-foreground">{label}</span>
    <span className="font-mono font-semibold tabular-nums text-foreground">{formatted}</span>
  </div>
)

function DashboardProvenance({ sources, asOf }: { sources?: readonly DashboardSource[]; asOf?: string }) {
  if (!sources?.length && !asOf) return null
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground">
      {sources?.length ? (
        <span>
          <span>Source: </span>
          {sources.map((src, i) => {
            const href = safeHttpUrl(src.url)
            return (
              <span key={`${src.label}-${i}`}>
                {i > 0 ? <span>, </span> : null}
                {href ? (
                  <MessageExternalLink
                    href={href} target="_blank" rel="noopener noreferrer"
                    className="underline decoration-border underline-offset-2 hover:text-foreground"
                  >
                    {src.label}
                  </MessageExternalLink>
                ) : <span>{src.label}</span>}
              </span>
            )
          })}
        </span>
      ) : null}
      {sources?.length && asOf ? <span aria-hidden="true">·</span> : null}
      {asOf ? <span>As of {asOf}</span> : null}
    </div>
  )
}

function PieDonutChart({ data }: { data: ComputedChartData }) {
  const { slices, total, config } = useMemo(() => {
    const vals = data.series[0]?.values ?? []
    const items = data.categories.map((name, i) => {
      const raw = vals[i] ?? 0
      return { key: `p${i}`, name, value: Number.isFinite(raw) && raw > 0 ? raw : 0, fill: colorAt(i) }
    })
    let sum = 0
    for (const s of items) sum += s.value
    const cfg: ChartConfig = {}
    for (const s of items) cfg[s.key] = { label: s.name, color: s.fill }
    return { slices: items, total: Number.isFinite(sum) ? sum : 0, config: cfg }
  }, [data])
  const fmt = (v: number) => formatDashboardValue(v, { ...data.format, compact: true })
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row">
      <ChartContainer config={config} className="mx-auto aspect-square size-49 shrink-0">
        <PieChart>
          <ChartTooltip
            cursor={false}
            content={<ChartTooltipContent hideLabel formatter={(v, n) => tooltipRow(String(n), fmt(Number(v)))} />}
          />
          <Pie
            data={slices} dataKey="value" nameKey="name" innerRadius={56} outerRadius={80}
            paddingAngle={3} cornerRadius={4} strokeWidth={0} isAnimationActive={false}
          >
            <Label content={({ viewBox }) => (!viewBox || !("cx" in viewBox) || !("cy" in viewBox) ? null : (
              <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
                <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) - 4} className="fill-foreground font-mono text-lg font-bold tabular-nums">
                  {fmt(total)}
                </tspan>
                <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) + 14} className="fill-muted-foreground text-xs">Total</tspan>
              </text>
            ))} />
          </Pie>
        </PieChart>
      </ChartContainer>
      <ul className="grid w-full min-w-0 flex-1 gap-2.5">
        {slices.map((s) => {
          const rawPct = total > 0 ? (s.value / total) * 100 : 0
          const pct = Number.isFinite(rawPct) ? Math.round(rawPct) : 0
          return (
            <li key={s.key} className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.fill }} aria-hidden="true" />
                <span className="truncate font-medium text-foreground">{s.name}</span>
              </span>
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                <span className="text-foreground">{fmt(s.value)}</span>
                <span> · {pct}%</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function DashboardChartBody({ widget, data }: { widget: DashboardChartWidget; data: ComputedChartData }) {
  const { rows, config, seriesKeys } = useMemo(() => {
    const keys = data.series.map((s, i) => ({ safe: `s${i}`, label: s.label, color: colorAt(i) }))
    const list = data.categories.map((category, ci) => {
      const row: Record<string, string | number> = { category }
      for (let si = 0; si < data.series.length; si += 1) {
        const raw = data.series[si]!.values[ci]
        row[`s${si}`] = typeof raw === "number" && Number.isFinite(raw) ? raw : 0
      }
      return row
    })
    const cfg: ChartConfig = {}
    for (const k of keys) cfg[k.safe] = { label: k.label, color: k.color }
    return { rows: list, config: cfg, seriesKeys: keys }
  }, [data])
  if (!data.categories.length) {
    return <p className="py-10 text-center font-mono text-xs text-muted-foreground">No matching data</p>
  }
  if (widget.type === "pie") return <PieDonutChart data={data} />

  const fmtTick = (v: unknown) => formatDashboardValue(Number(v), { ...data.format, compact: true })
  const sharedAxes = (
    <>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="category" tickLine={false} axisLine={false} tickMargin={8} />
      <YAxis tickLine={false} axisLine={false} width={52} tickFormatter={fmtTick} />
      <ChartTooltip
        content={<ChartTooltipContent formatter={(v, n) => tooltipRow(String(config[String(n)]?.label ?? n), fmtTick(v))} />}
      />
    </>
  )
  const strokeProps = (safe: string, color: string) => ({
    type: "monotone" as const, dataKey: safe, stroke: color, strokeWidth: 2.25,
    dot: { r: 3.5, fill: color, stroke: "var(--tn-surface)", strokeWidth: 1.5 }, activeDot: { r: 5 }, isAnimationActive: false,
  })
  const margin = { top: 8, right: 10, left: 0, bottom: 0 }

  return (
    <div className="flex flex-col gap-3">
      <ChartContainer config={config} className="h-59 w-full font-mono">
        {widget.type === "bar" ? (
          <BarChart data={rows} margin={margin}>
            {sharedAxes}
            {seriesKeys.map((s, si) => (
              <Bar
                key={s.safe} dataKey={s.safe} fill={s.color} stackId={widget.stacked ? "a" : undefined}
                radius={!widget.stacked || si === seriesKeys.length - 1 ? [6, 6, 0, 0] : [0, 0, 0, 0]}
                maxBarSize={42} isAnimationActive={false}
              />
            ))}
          </BarChart>
        ) : widget.type === "area" ? (
          <AreaChart data={rows} margin={margin}>
            {sharedAxes}
            {seriesKeys.map((s) => (
              <Area
                key={s.safe} {...strokeProps(s.safe, s.color)}
                stackId={widget.stacked ? "a" : undefined} fill={s.color} fillOpacity={0.2}
              />
            ))}
          </AreaChart>
        ) : (
          <LineChart data={rows} margin={margin}>
            {sharedAxes}
            {seriesKeys.map((s) => <Line key={s.safe} {...strokeProps(s.safe, s.color)} />)}
          </LineChart>
        )}
      </ChartContainer>
      {seriesKeys.length > 1 ? (
        <ul className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
          {seriesKeys.map((s) => (
            <li key={s.safe} className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span className="size-2 shrink-0 rounded-xs" style={{ backgroundColor: s.color }} aria-hidden="true" />
              <span>{s.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function DashboardProgressList({ items }: { items: readonly ComputedProgressItem[] }) {
  if (!items.length) return <p className="py-8 text-center font-mono text-xs text-muted-foreground">No matching data</p>
  return (
    <div className="flex flex-col gap-4">
      {items.map((item) => {
        const pct = Math.round(item.ratio * 100)
        const met = item.ratio >= 1
        return (
          <Progress key={item.label} value={Math.min(pct, 100)} indicatorClassName={met ? "bg-(--tn-sage)" : "bg-(--tn-blue)"}>
            <ProgressLabel className="truncate text-xs font-semibold text-foreground">{item.label}</ProgressLabel>
            <div className="ml-auto flex items-center gap-2">
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                <span className="text-foreground">{item.formattedValue}</span>
                <span> / {item.formattedTarget}</span>
              </span>
              <Badge variant={met ? "default" : "secondary"} className="font-mono text-xs tabular-nums">{pct}%</Badge>
            </div>
          </Progress>
        )
      })}
    </div>
  )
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
                  {formatDashboardValue(row[col.index], {
                    format: col.type, currency: col.currency, decimals: col.decimals, unit: col.unit,
                  })}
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
  updatedLabel?: string
  onFilterChange?: (kind: DashboardFilterChangeKind) => void
}

function DashboardBody({ title, content, updatedLabel, onFilterChange }: Omit<DashboardViewProps, "schemaKey">) {
  const defaults = useMemo(() => initialDashboardFilters(content.filters), [content.filters])
  const [filterState, setFilterState] = useState<Record<string, string>>(defaults)
  const filterOptions = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const f of content.filters ?? []) {
      if (f.type !== "search" && f.field) map.set(f.id, getDashboardFilterOptions(content.datasets, f.field))
    }
    return map
  }, [content.datasets, content.filters])
  const filteredDatasets = useMemo(
    () => filterDashboardDatasets(content.datasets, content.filters, filterState),
    [content.datasets, content.filters, filterState],
  )
  const hasActiveFilters = (content.filters ?? []).some((f) => (filterState[f.id] ?? "") !== (defaults[f.id] ?? ""))
  const freshness = updatedLabel ?? Object.values(content.datasets).find((d) => d.asOf)?.asOf
  const [titleLead, titleAccent] = splitAccentTitle(title)
  const updateFilter = (id: string, val: string, kind: DashboardFilterChangeKind) => {
    setFilterState((prev) => ({ ...prev, [id]: val }))
    onFilterChange?.(kind)
  }
  const clearFilters = () => {
    setFilterState(defaults)
    onFilterChange?.("clear")
  }
  const tableRowLimits = useMemo(() => {
    const limits = new Map<string, number>()
    let remaining = MAX_CLIENT_TABLE_CELLS
    for (const w of content.widgets) {
      if (w.type !== "table" || !Object.hasOwn(content.datasets, w.dataset)) continue
      const ds = content.datasets[w.dataset]!
      const rowCount = Object.hasOwn(filteredDatasets, w.dataset) ? filteredDatasets[w.dataset]!.length : ds.rows.length
      const colCount = Math.max(1, w.columns?.length ? w.columns.length : ds.columns.length)
      const allowed = Math.min(100, rowCount, Math.floor(remaining / colCount))
      limits.set(w.id, allowed)
      remaining = Math.max(0, remaining - allowed * colCount)
    }
    return limits
  }, [content.datasets, content.widgets, filteredDatasets])

  return (
    <div className={cn("@container w-full min-w-0 text-foreground", tn.grid)}>
      <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-6 px-4 py-6 sm:gap-7 sm:px-8 sm:py-9">
        <header className="flex min-w-0 flex-col items-start gap-2.5">
          {freshness ? (
            <Badge variant="default" className="font-mono text-xs tabular-nums">
              <span className="size-1.5 shrink-0 rounded-full bg-(--status-online)" aria-hidden="true" />
              <span>Updated · {freshness}</span>
            </Badge>
          ) : null}
          <h1 className="font-heading text-3xl font-extrabold leading-none tracking-tight text-foreground sm:text-4xl">
            {titleLead ? <span>{titleLead}</span> : null}
            <span className="font-brand text-4xl font-bold tracking-normal text-primary sm:text-5xl">{titleAccent}</span>
          </h1>
          {content.description ? (
            <p className="max-w-[60ch] text-sm leading-relaxed text-muted-foreground sm:text-base">{content.description}</p>
          ) : null}
        </header>
        {content.filters?.length ? (
          <div className="flex flex-wrap items-center gap-3" role="search" aria-label="Dashboard filters">
            {content.filters.map((f) => {
              const val = filterState[f.id] ?? (f.type === "search" ? "" : DASHBOARD_FILTER_ALL)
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
            const body = widget.type === "progress"
              ? <DashboardProgressList items={computeProgressWidget(widget, ds, rows)} />
              : widget.type === "table"
                ? <TableCardBody widget={widget} dataset={ds} rows={rows} maxRows={tableRowLimits.get(widget.id) ?? 0} />
                : <DashboardChartBody widget={widget} data={computeChartWidget(widget, ds, rows)} />
            return (
              <div key={widget.id} className={cls}>
                <Card className="h-full gap-4 py-5 has-data-[slot=card-footer]:pb-0">
                  <CardHeader className="px-5">
                    <p className="font-mono text-xs text-muted-foreground">{KICKERS[widget.type] ?? "Note"}</p>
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
    .map((f) => `${f.id}:${f.field ?? ""}:${f.type ?? "select"}:${f.default ?? ""}`).join("|")
  return <DashboardBody key={key} {...rest} />
}

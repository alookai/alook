"use client"

import * as i18n from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { community_pages_dashboard_as_of } from "#paraglide/messages/community_pages_dashboard_as_of"
import { community_pages_dashboard_clear_filters } from "#paraglide/messages/community_pages_dashboard_clear_filters"
import { community_pages_dashboard_filters_aria } from "#paraglide/messages/community_pages_dashboard_filters_aria"
import {
  community_pages_dashboard_format_error_desc,
} from "#paraglide/messages/community_pages_dashboard_format_error_desc"
import { community_pages_dashboard_no_matching_data } from "#paraglide/messages/community_pages_dashboard_no_matching_data"
import { community_pages_dashboard_note } from "#paraglide/messages/community_pages_dashboard_note"
import {
  community_pages_dashboard_open_error_title,
} from "#paraglide/messages/community_pages_dashboard_open_error_title"
import { community_pages_dashboard_showing_rows } from "#paraglide/messages/community_pages_dashboard_showing_rows"
import {
  community_pages_dashboard_table_no_rows,
} from "#paraglide/messages/community_pages_dashboard_table_no_rows"
import {
  community_pages_dashboard_table_showing_zero,
} from "#paraglide/messages/community_pages_dashboard_table_showing_zero"
import { community_pages_dashboard_takeaway } from "#paraglide/messages/community_pages_dashboard_takeaway"
import { community_pages_dashboard_total } from "#paraglide/messages/community_pages_dashboard_total"
import { community_pages_dashboard_updated } from "#paraglide/messages/community_pages_dashboard_updated"
import { community_pages_opening_dashboard } from "#paraglide/messages/community_pages_opening_dashboard"
import { useMemo, useState } from "react"
import type { Element as HastElement, ElementContent as HastElementContent } from "hast"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import remarkGfm from "remark-gfm"
import type { Components as StreamdownComponents } from "streamdown/core"
import type { PluggableList } from "unified"
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Label, Line, LineChart, Pie, PieChart, XAxis, YAxis } from "recharts"
import { ChevronDown, ChevronUpIcon, ListChevronsUpDown, MinusIcon, Search, TrendingDown, TrendingUp } from "@/components/icons/lucide"
import tn from "@/components/brand/technostalgia-community"
import { LazyMermaidDiagramBlock } from "@/components/community/messages/markdown/mermaid-diagram-block-lazy"
import { MessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { CachedStaticMarkdownBlock } from "@/components/community/messages/markdown/static-markdown-cache"
import { ArtifactErrorState, PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Input } from "@/components/ui/input"
import { Progress, ProgressLabel } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  DASHBOARD_FILTER_ALL, computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, filterDashboardDatasets, formatDashboardValue,
  getDashboardFilterOptions, isNumericDashboardColumn, parseDashboardContent,
  type CellValue, type ComputedChartData, type DashboardChartWidget,
  type DashboardContent, type DashboardDataset, type DashboardMetricWidget, type DashboardSpan,
  type DashboardTableWidget,
} from "@alook/shared/dashboard"
import { isSafeDocUrl } from "@alook/shared/doc-markdown-ast"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useTrackEmptyStateShown } from "@/hooks/community/use-empty-state-telemetry"
import { cjk } from "@/lib/streamdown-cjk"
import { cn } from "@/lib/utils"
import docStyles from "./alook-doc-editorial.module.css"

const SPAN_CLASS: Record<DashboardSpan, string> = {
  3: "@3xl:col-span-3", 4: "@3xl:col-span-4", 6: "@3xl:col-span-6", 12: "@3xl:col-span-12",
}
const TOKENS = ["var(--tn-blue)", "var(--tn-sage)", "var(--tn-orange)", "var(--tn-rose)", "var(--tn-muted)"] as const
const colorAt = (i: number) => TOKENS[i % TOKENS.length]!
const MAX_CLIENT_TABLE_CELLS = 10_000
function getDashboardWidgetKicker(type: string): string {
  switch (type) {
    case "bar": return i18n.community_pages_dashboard_kicker_bar()
    case "area": return i18n.community_pages_dashboard_kicker_area()
    case "line": return i18n.community_pages_dashboard_kicker_line()
    case "pie": return i18n.community_pages_dashboard_kicker_pie()
    case "progress": return i18n.community_pages_dashboard_kicker_progress()
    case "table": return i18n.community_pages_dashboard_kicker_table()
    default: return community_pages_dashboard_note()
  }
}

function formatLocalizedDashboardValue(
  value: CellValue | undefined, col?: Parameters<typeof formatDashboardValue>[1], compact = false,
): string {
  return typeof value === "boolean"
    ? (value ? i18n.community_pages_dashboard_bool_yes() : i18n.community_pages_dashboard_bool_no())
    : formatDashboardValue(value, col, compact)
}

function formatLocalizedDashboardUpdated(updatedAt?: string | null): string | undefined {
  if (!updatedAt) return undefined
  const ms = Date.parse(updatedAt)
  if (!Number.isFinite(ms)) return updatedAt
  return `${new Intl.DateTimeFormat(getLocale(), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
  }).format(new Date(ms))} UTC`
}

const DASHBOARD_POLL_MS = 10_000
export const isTerminalDashboardStatus = (status?: number) =>
  status === 401 || status === 403 || status === 404 || status === 410
export function dashboardPollInterval(error: unknown): number | false {
  const status = (error as { status?: number } | null)?.status
  return isTerminalDashboardStatus(status) ? false : status === 429 ? 30_000 : DASHBOARD_POLL_MS
}

const makeChartConfig = (entries: ReadonlyArray<{ key: string; label: string; color: string }>): ChartConfig =>
  Object.fromEntries(entries.map((e) => [e.key, { label: e.label, color: e.color }]))

const tipRow = (label: string, formatted: string) => (
  <div className="flex flex-1 items-center justify-between gap-3">
    <span className="text-muted-foreground">{label}</span>
    <span className="font-mono font-semibold tabular-nums text-foreground">{formatted}</span>
  </div>
)

const SAFE_HTTP_SCHEME_RE = /^https?:\/\//i
const SAFE_EXTERNAL_SCHEME_RE = /^(https?:\/\/|mailto:)/i
const DASHBOARD_MD_REMARK_PLUGINS: PluggableList = [
  ...cjk.remarkPluginsBefore,
  [remarkGfm, { singleTilde: false }],
  ...cjk.remarkPluginsAfter,
]
const DASHBOARD_MD_REHYPE_PLUGINS: PluggableList = [[rehypeSanitize, defaultSchema]]
const SCROLL_FADE_VIEWPORT = "overscroll-x-contain scroll-fade-x scroll-fade-4"

function extractCodeLanguage(node?: HastElement): string {
  const codeChild = node?.children?.find(
    (child): child is HastElement => child.type === "element" && child.tagName === "code",
  )
  const rawClasses = codeChild?.properties?.className
  const classes = Array.isArray(rawClasses) ? rawClasses : []
  const langClass = classes.find((cls): cls is string => typeof cls === "string" && cls.startsWith("language-"))
  return langClass ? langClass.slice("language-".length).trim() : ""
}

function extractHastText(nodes: readonly HastElementContent[] | undefined): string {
  if (!nodes || nodes.length === 0) return ""
  let out = ""
  for (const child of nodes) {
    if (child.type === "text") out += child.value
    else if (child.type === "element") out += extractHastText(child.children)
  }
  return out
}

function extractCodeBlockText(node?: HastElement): string {
  const codeChild = node?.children?.find(
    (child): child is HastElement => child.type === "element" && child.tagName === "code",
  )
  return extractHastText(codeChild?.children ?? node?.children)
}

const DASHBOARD_MD_COMPONENTS: StreamdownComponents = {
  a: ({ href, children }) => {
    const trimmed = typeof href === "string" ? href.trim() : ""
    if (!trimmed || !SAFE_EXTERNAL_SCHEME_RE.test(trimmed) || !isSafeDocUrl(trimmed, true)) {
      return <>{children}</>
    }
    const normalized = trimmed.replace(SAFE_EXTERNAL_SCHEME_RE, (scheme) => scheme.toLowerCase())
    if (SAFE_HTTP_SCHEME_RE.test(normalized)) {
      return (
        <MessageExternalLink href={normalized} target="_blank" rel="noopener noreferrer">
          {children}
        </MessageExternalLink>
      )
    }
    return <MessageExternalLink href={normalized}>{children}</MessageExternalLink>
  },
  img: ({ src, alt }) => {
    const trimmed = typeof src === "string" ? src.trim() : ""
    const altText = typeof alt === "string" ? alt : ""
    if (!SAFE_HTTP_SCHEME_RE.test(trimmed) || !isSafeDocUrl(trimmed, false)) {
      return altText ? <>{altText}</> : null
    }
    const normalized = trimmed.replace(SAFE_HTTP_SCHEME_RE, (scheme) => scheme.toLowerCase())
    return (
      <img
        src={normalized}
        alt={altText}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
      />
    )
  },
  hr: () => <Separator className="my-3.5" />,
  pre: ({ node, children }) => {
    const language = extractCodeLanguage(node)
    if (language.toLowerCase() === "mermaid") {
      const code = extractCodeBlockText(node)
      if (code.trim().length > 0) {
        return <LazyMermaidDiagramBlock chart={code} surface="dashboard" showActions compact />
      }
    }
    return (
      <div className={docStyles.codeBlock}>
        {language ? <div className={docStyles.compactCodeLang}>{language}</div> : null}
        <ScrollArea orientation="horizontal" viewportClassName={SCROLL_FADE_VIEWPORT}>
          <pre>{children}</pre>
        </ScrollArea>
      </div>
    )
  },
  table: ({ children }) => (
    <div className={docStyles.tableScroll}>
      <ScrollArea orientation="horizontal" viewportClassName={SCROLL_FADE_VIEWPORT}>
        <table>{children}</table>
      </ScrollArea>
    </div>
  ),
}

function DashboardTextBody({ text }: { text: string }) {
  return (
    <div className={`${docStyles.prose} ${docStyles.compactProse}`} data-dashboard-markdown="true">
      <CachedStaticMarkdownBlock
        content={text}
        shouldParseIncompleteMarkdown={false}
        shouldNormalizeHtmlIndentation={false}
        index={0}
        isIncomplete={false}
        remarkPlugins={DASHBOARD_MD_REMARK_PLUGINS}
        rehypePlugins={DASHBOARD_MD_REHYPE_PLUGINS}
        components={DASHBOARD_MD_COMPONENTS}
      />
    </div>
  )
}

function PieDonutChart({ data }: { data: ComputedChartData }) {
  const { slices, total, config } = useMemo(() => {
    const vals = data.series[0]?.values ?? []
    const items = data.categories.map((label, i) => {
      const raw = vals[i] ?? 0
      const color = colorAt(i)
      return { key: `p${i}`, label, value: Number.isFinite(raw) && raw > 0 ? raw : 0, color, fill: color }
    })
    let sum = 0
    for (const s of items) sum += s.value
    return { slices: items, total: Number.isFinite(sum) ? sum : 0, config: makeChartConfig(items) }
  }, [data])
  const fmt = (v: number) => formatDashboardValue(v, data.col, true)
  return (
    <div className="flex flex-col items-center gap-4 @md:flex-row">
      <ChartContainer config={config} className="mx-auto aspect-square size-49 shrink-0">
        <PieChart>
          <ChartTooltip
            cursor={false}
            content={<ChartTooltipContent hideLabel formatter={(v, n) => tipRow(String(n), fmt(Number(v)))} />}
          />
          <Pie
            data={slices} dataKey="value" nameKey="label" innerRadius={56} outerRadius={80}
            paddingAngle={3} cornerRadius={4} strokeWidth={0} isAnimationActive={false}
          >
            <Label content={({ viewBox }) => (!viewBox || !("cx" in viewBox) || !("cy" in viewBox) ? null : (
              <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
                <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) - 4} className="fill-foreground font-mono text-lg font-bold">
                  {fmt(total)}
                </tspan>
                <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) + 14} className="fill-muted-foreground text-xs">
                  {community_pages_dashboard_total()}
                </tspan>
              </text>
            ))} />
          </Pie>
        </PieChart>
      </ChartContainer>
      <ul className="grid w-full min-w-0 flex-1 gap-2.5">
        {slices.map((s) => (
          <li key={s.key} className="flex min-w-0 items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-2">
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} aria-hidden="true" />
              <span className="truncate font-medium text-foreground">{s.label}</span>
            </span>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              <span className="text-foreground">{fmt(s.value)}</span>
              <span> · {total > 0 && Number.isFinite((s.value / total) * 100) ? Math.round((s.value / total) * 100) : 0}%</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CartesianChartBody({ widget, data }: { widget: DashboardChartWidget; data: ComputedChartData }) {
  const { rows, config, keys } = useMemo(() => {
    const seriesKeys = data.series.map((s, i) => ({ key: `s${i}`, label: s.label, color: colorAt(i) }))
    const list = data.categories.map((category, ci) => {
      const row: Record<string, string | number> = { category }
      for (let si = 0; si < data.series.length; si += 1) {
        const raw = data.series[si]!.values[ci]
        row[`s${si}`] = typeof raw === "number" && Number.isFinite(raw) ? raw : 0
      }
      return row
    })
    return { rows: list, config: makeChartConfig(seriesKeys), keys: seriesKeys }
  }, [data])
  const fmtTick = (v: unknown) => formatDashboardValue(Number(v), data.col, true)
  const axes = (
    <>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="category" tickLine={false} axisLine={false} tickMargin={8} />
      <YAxis tickLine={false} axisLine={false} width={52} tickFormatter={fmtTick} />
      <ChartTooltip
        content={<ChartTooltipContent formatter={(v, n) => tipRow(String(config[String(n)]?.label ?? n), fmtTick(v))} />}
      />
    </>
  )
  const stroke = (key: string, color: string) => ({
    type: "monotone" as const, dataKey: key, stroke: color, strokeWidth: 2.25,
    dot: { r: 3.5, fill: color, stroke: "var(--tn-surface)", strokeWidth: 1.5 }, activeDot: { r: 5 }, isAnimationActive: false,
  })
  const margin = { top: 8, right: 10, left: 0, bottom: 0 }
  return (
    <div className="flex flex-col gap-3">
      <ChartContainer config={config} className="h-59 w-full font-mono">
        {widget.type === "bar" ? (
          <BarChart data={rows} margin={margin}>
            {axes}
            {keys.map((s, si) => (
              <Bar
                key={s.key} dataKey={s.key} fill={s.color} stackId={widget.stacked ? "a" : undefined}
                radius={!widget.stacked || si === keys.length - 1 ? [6, 6, 0, 0] : [0, 0, 0, 0]}
                maxBarSize={42} isAnimationActive={false}
              />
            ))}
          </BarChart>
        ) : widget.type === "area" ? (
          <AreaChart data={rows} margin={margin}>
            {axes}
            {keys.map((s) => (
              <Area key={s.key} {...stroke(s.key, s.color)} stackId={widget.stacked ? "a" : undefined} fill={s.color} fillOpacity={0.2} />
            ))}
          </AreaChart>
        ) : (
          <LineChart data={rows} margin={margin}>
            {axes}
            {keys.map((s) => <Line key={s.key} {...stroke(s.key, s.color)} />)}
          </LineChart>
        )}
      </ChartContainer>
      {keys.length > 1 ? (
        <ul className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
          {keys.map((s) => (
            <li key={s.key} className="inline-flex items-center gap-1.5 text-muted-foreground">
              <span className="size-2 shrink-0 rounded-xs" style={{ backgroundColor: s.color }} aria-hidden="true" />
              <span>{s.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function MetricCard({ widget, dataset, rows }: { widget: DashboardMetricWidget; dataset: DashboardDataset; rows: readonly CellValue[][] }) {
  const m = useMemo(() => computeMetricWidget(widget, dataset, rows), [widget, dataset, rows])
  const tone = m.positive === true ? "text-(--approval-pass)" : m.positive === false ? "text-destructive" : "text-muted-foreground"
  const Icon = m.direction === "up" ? TrendingUp : m.direction === "down" ? TrendingDown : MinusIcon
  return (
    <Card size="sm" className="@container h-full justify-between gap-3 py-4">
      <CardHeader className="px-4">
        <p className="truncate font-mono text-xs text-muted-foreground">{widget.title ?? widget.value}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5 px-4">
        <span className={cn(
          "truncate font-mono text-xl font-bold leading-snug tracking-tight",
          "tabular-nums text-foreground @3xs:text-2xl @2xs:text-3xl",
        )}>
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
  widget, dataset, rows, maxRows,
}: {
  widget: DashboardTableWidget; dataset: DashboardDataset; rows: readonly CellValue[][]; maxRows: number
}) {
  const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" } | null>(null)
  const computed = useMemo(() => computeTableWidget(widget, dataset, rows, sort), [widget, dataset, rows, sort])
  const visible = computed.rows.slice(0, maxRows)
  const truncated = visible.length < computed.rows.length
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
              return (
                <TableHead
                  key={`${col.key}-${colIdx}`}
                  className={cn("h-9 px-3 font-mono text-xs text-muted-foreground", num && "text-right")}
                >
                  <button
                    type="button" onClick={() => toggleSort(col.key)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm font-mono text-xs font-medium text-muted-foreground",
                      "hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
          {!visible.length ? (
            <TableRow>
              <TableCell
                colSpan={Math.max(computed.columns.length, 1)}
                className="py-8 text-center font-mono text-xs text-muted-foreground"
              >
                {truncated
                  ? community_pages_dashboard_table_showing_zero({ total: String(computed.rows.length) })
                  : community_pages_dashboard_table_no_rows()}
              </TableCell>
            </TableRow>
          ) : visible.map((row, rIdx) => (
            <TableRow key={rIdx}>
              {computed.columns.map((col, colIdx) => (
                <TableCell
                  key={`${col.key}-${colIdx}`}
                  className={cn("px-3 py-2.5", isNumericDashboardColumn(col.type) && "text-right font-mono tabular-nums")}
                >
                  {formatLocalizedDashboardValue(row[col.index], col)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {truncated && visible.length > 0 ? (
        <p className="font-mono text-xs text-muted-foreground">
          {community_pages_dashboard_showing_rows({
            visible: String(visible.length),
            total: String(computed.rows.length),
          })}
        </p>
      ) : null}
    </div>
  )
}

export type DashboardFilterChangeKind = "tabs" | "select" | "search" | "clear"

interface DashboardViewProps {
  title: string
  content: DashboardContent
  dashboardId?: string
  updatedLabel?: string
  hasCornerActions?: boolean
  onFilterChange?: (kind: DashboardFilterChangeKind) => void
}

function DashboardBody({
  title,
  content,
  updatedLabel,
  hasCornerActions = false,
  onFilterChange,
}: Omit<DashboardViewProps, "dashboardId">) {
  const [filterState, setFilterState] = useState<Record<string, string>>({})
  const filterOptions = useMemo(() => new Map(
    (content.filters ?? [])
      .filter((f) => f.type !== "search" && f.field)
      .map((f) => [f.id, getDashboardFilterOptions(content.datasets, f.field!)]),
  ), [content.datasets, content.filters])
  const filteredDatasets = useMemo(
    () => filterDashboardDatasets(content.datasets, content.filters, filterState),
    [content.datasets, content.filters, filterState],
  )
  const hasActiveFilters = Object.values(filterState).some((v) => v && v !== DASHBOARD_FILTER_ALL)
  const freshness = updatedLabel ?? Object.values(content.datasets).find((d) => d.asOf)?.asOf
  const words = title.trim().split(/\s+/)
  const [titleLead, titleAccent] = words.length <= 1 ? ["", title] : [`${words.slice(0, -1).join(" ")} `, words[words.length - 1]!]
  useBrandCjkFont(titleAccent)
  const updateFilter = (id: string, val: string, kind: DashboardFilterChangeKind) => {
    setFilterState((prev) => ({ ...prev, [id]: val }))
    onFilterChange?.(kind)
  }
  const tableRowLimits = useMemo(() => {
    const limits = new Map<string, number>()
    let left = MAX_CLIENT_TABLE_CELLS
    for (const w of content.widgets) {
      if (w.type !== "table" || !Object.hasOwn(content.datasets, w.dataset)) continue
      const ds = content.datasets[w.dataset]!
      const cols = Math.max(1, w.columns?.length || ds.columns.length)
      const rowsLen = Object.hasOwn(filteredDatasets, w.dataset) ? filteredDatasets[w.dataset]!.length : ds.rows.length
      const allowed = Math.min(50, rowsLen, Math.floor(left / cols))
      limits.set(w.id, allowed)
      left = Math.max(0, left - allowed * cols)
    }
    return limits
  }, [content.datasets, content.widgets, filteredDatasets])
  const hasEmptyWidget = useMemo(
    () => content.widgets.some((widget) => {
      if (widget.type === "text" || widget.type === "metric") return false
      if (!Object.hasOwn(content.datasets, widget.dataset)) return false
      const ds = content.datasets[widget.dataset]!
      const rows = Object.hasOwn(filteredDatasets, widget.dataset)
        ? filteredDatasets[widget.dataset]!
        : ds.rows
      if (widget.type === "progress" || widget.type === "table") return rows.length === 0
      return computeChartWidget(widget, ds, rows).categories.length === 0
    }),
    [content.datasets, content.widgets, filteredDatasets],
  )
  useTrackEmptyStateShown("pages", "dashboard_no_data", hasEmptyWidget)

  return (
    <div className={cn("@container w-full min-w-0 text-foreground", tn.grid)}>
      <div
        className={cn(
          "mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-6 px-4 pb-6 @xl:gap-7 @xl:px-8 @xl:pb-9",
          hasCornerActions ? "pt-20 sm:pt-18 @xl:pt-18" : "pt-6 @xl:pt-9",
        )}
      >
        <header className="flex min-w-0 flex-col items-start gap-2.5">
          {freshness ? (
            <Badge variant="default" className="max-w-full min-w-0 font-mono text-xs tabular-nums">
              <span className="size-1.5 shrink-0 rounded-full bg-(--status-online)" aria-hidden="true" />
              <span className="truncate leading-snug">{community_pages_dashboard_updated({ freshness })}</span>
            </Badge>
          ) : null}
          <h1 className={cn(
            "font-heading text-2xl font-extrabold leading-tight tracking-tight text-foreground",
            "@md:text-3xl @xl:text-4xl",
          )}>
            {titleLead ? <span>{titleLead}</span> : null}
            <span className={cn(
              "font-brand text-3xl font-bold tracking-normal text-primary",
              "@md:text-4xl @xl:text-5xl",
            )}>
              {titleAccent}
            </span>
          </h1>
          {content.description ? (
            <p className="max-w-[60ch] text-sm leading-relaxed text-muted-foreground @xl:text-base">{content.description}</p>
          ) : null}
        </header>
        {content.filters?.length ? (
          <div
            className="flex flex-wrap items-center gap-3"
            role="search"
            aria-label={community_pages_dashboard_filters_aria()}
          >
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
              const opts = filterOptions.get(f.id) ?? []
              const onPick = (k: "tabs" | "select") => (v: unknown) => updateFilter(f.id, String(v ?? DASHBOARD_FILTER_ALL), k)
              return opts.length <= 4 ? (
                <Tabs key={f.id} value={val} onValueChange={onPick("tabs")} className="max-w-full">
                  <TabsList scrollable aria-label={f.label}>
                    <TabsTrigger value={DASHBOARD_FILTER_ALL}>{common_filter_all()}</TabsTrigger>
                    {opts.map((o) => <TabsTrigger key={o} value={o}>{o}</TabsTrigger>)}
                  </TabsList>
                </Tabs>
              ) : (
                <Select key={f.id} value={val} onValueChange={onPick("select")}>
                  <SelectTrigger aria-label={f.label} className="min-w-36 data-[size=default]:h-9">
                    <SelectValue>
                      {`${f.label}: ${val === DASHBOARD_FILTER_ALL ? common_filter_all() : val}`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DASHBOARD_FILTER_ALL}>{common_filter_all()}</SelectItem>
                    {opts.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
                  </SelectContent>
                </Select>
              )
            })}
            {hasActiveFilters ? (
              <Button
                type="button" variant="ghost" size="lg"
                onClick={() => {
                  setFilterState({})
                  onFilterChange?.("clear")
                }}
                className="text-muted-foreground"
              >
                {community_pages_dashboard_clear_filters()}
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="grid grid-cols-12 gap-4 @xl:gap-5">
          {content.widgets.map((widget) => {
            const span = SPAN_CLASS[defaultDashboardWidgetSpan(widget)]
            const cls = cn("min-w-0", widget.type === "metric" ? "col-span-6" : "col-span-12", span)
            if (widget.type === "text") {
              return (
                <div key={widget.id} className={cls}>
                  <Card className={cn("gap-2.5 bg-(--tn-surface-2) py-5", tn.paper)}>
                    <CardHeader className="px-5">
                      <span className="font-brand text-xl font-bold leading-none text-primary">
                        {community_pages_dashboard_takeaway()}
                      </span>
                      {widget.title ? <CardTitle className="text-base">{widget.title}</CardTitle> : null}
                    </CardHeader>
                    <CardContent className="min-w-0 px-5">
                      <DashboardTextBody text={widget.text} />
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
            const chartData = widget.type === "progress" || widget.type === "table" ? null : computeChartWidget(widget, ds, rows)
            const body = widget.type === "progress" ? (
              <div className="flex flex-col gap-4">
                {computeProgressWidget(widget, ds, rows).map((item) => {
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
                {!rows.length ? (
                  <p className="py-8 text-center font-mono text-xs text-muted-foreground">
                    {community_pages_dashboard_no_matching_data()}
                  </p>
                ) : null}
              </div>
            ) : widget.type === "table" ? (
              <TableCardBody widget={widget} dataset={ds} rows={rows} maxRows={tableRowLimits.get(widget.id) ?? 0} />
            ) : !chartData?.categories.length ? (
              <p className="py-10 text-center font-mono text-xs text-muted-foreground">
                {community_pages_dashboard_no_matching_data()}
              </p>
            ) : widget.type === "pie" ? (
              <PieDonutChart data={chartData} />
            ) : (
              <CartesianChartBody widget={widget} data={chartData} />
            )
            return (
              <div key={widget.id} className={cls}>
                <Card className="@container h-full gap-4 py-5 has-data-[slot=card-footer]:pb-0">
                  <CardHeader className="px-5">
                    <p className="font-mono text-xs text-muted-foreground">
                      {getDashboardWidgetKicker(widget.type)}
                    </p>
                    {widget.title ? <CardTitle className="text-base">{widget.title}</CardTitle> : null}
                    {widget.caption ? <CardDescription className="text-xs">{widget.caption}</CardDescription> : null}
                  </CardHeader>
                  <CardContent className="flex-1 px-5">{body}</CardContent>
                  {ds.asOf ? (
                    <CardFooter className="bg-muted/35 px-5 py-3 font-mono text-xs text-muted-foreground">
                      {community_pages_dashboard_as_of({ date: ds.asOf })}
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

export function AlookDashboardView({ dashboardId, ...rest }: DashboardViewProps) {
  const sig = `${dashboardId ?? ""}|${(rest.content.filters ?? []).map((f) => `${f.id}:${f.field ?? ""}:${f.type ?? "select"}`).join("|")}`
  return <DashboardBody key={sig} {...rest} />
}

export function DashboardSurfaceState({
  loading, loadingTestId, fetchError, data, dashboardId, hasCornerActions = false, onFilterChange, onRetry, onClose, renderView,
}: {
  loading: boolean
  loadingTestId?: string
  fetchError: Parameters<typeof ArtifactErrorState>[0]["error"] | null
  data: { title: string; markdown: string; updatedAt?: string } | null
  dashboardId?: string
  hasCornerActions?: boolean
  onFilterChange?: (kind: DashboardFilterChangeKind) => void
  onRetry: () => void
  onClose?: () => void
  renderView?: (node: React.ReactNode) => React.ReactNode
}) {
  const parsed = useMemo(() => (data ? parseDashboardContent(data.markdown) : null), [data])
  if (loading && !data) {
    return (
      <PageLoadingOverlay
        compact
        label={community_pages_opening_dashboard()}
        testId={loadingTestId}
      />
    )
  }
  if (fetchError) return <ArtifactErrorState error={fetchError} onRetry={onRetry} onClose={onClose} />
  if (!data || !parsed) return null
  if (!parsed.ok) {
    return (
      <ArtifactErrorState
        error={{
          kind: "error",
          title: community_pages_dashboard_open_error_title(),
          description: community_pages_dashboard_format_error_desc(),
          retryable: true,
        }}
        onRetry={onRetry}
        onClose={onClose}
      />
    )
  }
  const view = (
    <AlookDashboardView
      title={data.title} content={parsed.data} dashboardId={dashboardId}
      updatedLabel={formatLocalizedDashboardUpdated(data.updatedAt)}
      hasCornerActions={hasCornerActions} onFilterChange={onFilterChange}
    />
  )
  return renderView ? renderView(view) : view
}

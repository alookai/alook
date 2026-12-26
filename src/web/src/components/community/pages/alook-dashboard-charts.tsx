"use client"

import { useId, useMemo } from "react"
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Label,
  Line, LineChart, Pie, PieChart, XAxis, YAxis,
} from "recharts"
import {
  formatDashboardValue, safeHttpUrl,
  type ComputedChartData, type ComputedProgressItem, type DashboardChartWidget, type DashboardSource,
} from "@alook/shared/dashboard"
import { MessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { Badge } from "@/components/ui/badge"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Progress, ProgressLabel } from "@/components/ui/progress"

const TOKENS = ["var(--tn-blue)", "var(--tn-sage)", "var(--tn-amber)", "var(--tn-rose)", "var(--tn-muted)"] as const
const colorAt = (i: number) => TOKENS[i % TOKENS.length]!
const tooltipRow = (label: string, formatted: string) => (
  <div className="flex flex-1 items-center justify-between gap-3">
    <span className="text-muted-foreground">{label}</span>
    <span className="font-mono font-semibold tabular-nums text-foreground">{formatted}</span>
  </div>
)

export function DashboardProvenance({ sources, asOf }: { sources?: readonly DashboardSource[]; asOf?: string }) {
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
      const value = Number.isFinite(raw) && raw > 0 ? raw : 0
      return { key: `p${i}`, name, value, fill: colorAt(i) }
    })
    let sum = 0
    for (const s of items) sum += s.value
    const safeTotal = Number.isFinite(sum) ? sum : 0
    const cfg: ChartConfig = {}
    for (const s of items) cfg[s.key] = { label: s.name, color: s.fill }
    return { slices: items, total: safeTotal, config: cfg }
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

export function DashboardChartBody({ widget, data }: { widget: DashboardChartWidget; data: ComputedChartData }) {
  const gradId = useId().replace(/:/g, "")
  const { rows, config, seriesKeys } = useMemo(() => {
    const keys = data.series.map((s, i) => ({ safe: `s${i}`, label: s.label, color: colorAt(i) }))
    const list: Array<Record<string, string | number>> = []
    for (let ci = 0; ci < data.categories.length; ci += 1) {
      const row: Record<string, string | number> = { category: data.categories[ci]! }
      for (let si = 0; si < data.series.length; si += 1) {
        const raw = data.series[si]!.values[ci]
        row[`s${si}`] = typeof raw === "number" && Number.isFinite(raw) ? raw : 0
      }
      list.push(row)
    }
    const cfg: ChartConfig = {}
    for (const k of keys) cfg[k.safe] = { label: k.label, color: k.color }
    return { rows: list, config: cfg, seriesKeys: keys }
  }, [data])
  if (!data.categories.length) {
    return <p className="py-10 text-center font-mono text-xs text-muted-foreground">No matching data</p>
  }
  if (widget.type === "pie") return <PieDonutChart data={data} />

  const fmtTick = (v: unknown) => formatDashboardValue(Number(v), { ...data.format, compact: true })
  const tooltip = (
    <ChartTooltip content={<ChartTooltipContent formatter={(v, n) => tooltipRow(String(config[String(n)]?.label ?? n), fmtTick(v))} />} />
  )
  const axes = (yWidth = 48) => (
    <>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="category" tickLine={false} axisLine={false} tickMargin={8} />
      <YAxis tickLine={false} axisLine={false} width={yWidth} tickFormatter={fmtTick} />
      {tooltip}
    </>
  )
  const lineProps = (safe: string, color: string) => ({
    type: "monotone" as const, dataKey: safe, stroke: color, strokeWidth: 2.25,
    dot: { r: 3.5, fill: color, stroke: "var(--tn-surface)", strokeWidth: 1.5 }, activeDot: { r: 5 }, isAnimationActive: false,
  })
  const margin = { top: 8, right: 10, left: 0, bottom: 0 }

  return (
    <div className="flex flex-col gap-3">
      <ChartContainer config={config} className="h-59 w-full font-mono">
        {widget.type === "bar" ? (
          <BarChart data={rows} layout={widget.horizontal ? "vertical" : "horizontal"} margin={margin}>
            {widget.horizontal ? (
              <>
                <CartesianGrid vertical horizontal={false} strokeDasharray="3 3" />
                <XAxis type="number" tickLine={false} axisLine={false} tickFormatter={fmtTick} />
                <YAxis type="category" dataKey="category" tickLine={false} axisLine={false} width={84} />
                {tooltip}
              </>
            ) : axes(52)}
            {seriesKeys.map((s, si) => {
              const top = !widget.stacked || si === seriesKeys.length - 1
              const radius: [number, number, number, number] = !top
                ? [0, 0, 0, 0] : widget.horizontal ? [0, 6, 6, 0] : [6, 6, 0, 0]
              return (
                <Bar
                  key={s.safe} dataKey={s.safe} fill={s.color} stackId={widget.stacked ? "a" : undefined}
                  radius={radius} maxBarSize={42} isAnimationActive={false}
                />
              )
            })}
          </BarChart>
        ) : widget.type === "area" ? (
          <AreaChart data={rows} margin={margin}>
            <defs>
              {seriesKeys.map((s) => (
                <linearGradient key={s.safe} id={`${gradId}-${s.safe}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={s.color} stopOpacity={0.32} />
                  <stop offset="95%" stopColor={s.color} stopOpacity={0.02} />
                </linearGradient>
              ))}
            </defs>
            {axes()}
            {seriesKeys.map((s) => (
              <Area
                key={s.safe} {...lineProps(s.safe, s.color)}
                stackId={widget.stacked ? "a" : undefined} fill={`url(#${gradId}-${s.safe})`}
              />
            ))}
          </AreaChart>
        ) : (
          <LineChart data={rows} margin={margin}>
            {axes()}
            {seriesKeys.map((s) => <Line key={s.safe} {...lineProps(s.safe, s.color)} />)}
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

export function DashboardProgressList({ items }: { items: readonly ComputedProgressItem[] }) {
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

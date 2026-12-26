"use client"

import { useId, useMemo } from "react"
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Label, Line, LineChart, Pie, PieChart, XAxis, YAxis } from "recharts"
import {
  formatDashboardValue,
  type ComputedChartData,
  type ComputedProgressItem,
  type DashboardChartWidget,
  type DashboardSource,
} from "@alook/shared/dashboard"
import { Badge } from "@/components/ui/badge"
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Progress, ProgressLabel } from "@/components/ui/progress"
import { cn } from "@/lib/utils"

const SERIES_TOKENS = ["var(--tn-blue)", "var(--tn-sage)", "var(--tn-amber)", "var(--tn-rose)", "var(--tn-muted)"] as const
const seriesColor = (i: number) => SERIES_TOKENS[i % SERIES_TOKENS.length]!

function renderTooltipRow(label: string, formatted: string) {
  return (
    <div className="flex flex-1 items-center justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono font-semibold tabular-nums text-foreground">{formatted}</span>
    </div>
  )
}

export function DashboardProvenance({ sources, asOf }: { sources?: readonly DashboardSource[]; asOf?: string }) {
  if (!sources?.length && !asOf) return null
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground">
      {sources?.length ? (
        <span>
          Source:{" "}
          {sources.map((src, i) => (
            <span key={`${src.label}-${i}`}>
              {i > 0 ? ", " : null}
              {src.url && /^https?:\/\//i.test(src.url) ? (
                <a href={src.url} target="_blank" rel="noreferrer noopener" className="underline decoration-border underline-offset-2 hover:text-foreground">
                  {src.label}
                </a>
              ) : src.label}
            </span>
          ))}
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
    const items = data.categories.map((name, i) => ({
      key: `p${i}`,
      name,
      value: Math.max(0, vals[i] ?? 0),
      fill: `var(--color-p${i})`,
      color: seriesColor(i),
    }))
    const cfg: ChartConfig = Object.fromEntries(items.map((s) => [s.key, { label: s.name, color: s.color }]))
    return { slices: items, total: items.reduce((a, s) => a + s.value, 0), config: cfg }
  }, [data])
  const fmt = (v: number) => formatDashboardValue(v, { ...data.format, compact: true })

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row">
      <ChartContainer config={config} className="mx-auto aspect-square size-49 shrink-0">
        <PieChart>
          <ChartTooltip cursor={false} content={<ChartTooltipContent hideLabel formatter={(v, n) => renderTooltipRow(String(n), fmt(Number(v)))} />} />
          <Pie data={slices} dataKey="value" nameKey="name" innerRadius={56} outerRadius={80} paddingAngle={3} cornerRadius={4} strokeWidth={0} isAnimationActive={false}>
            <Label content={({ viewBox }) => {
              if (!viewBox || !("cx" in viewBox) || !("cy" in viewBox)) return null
              return (
                <text x={viewBox.cx} y={viewBox.cy} textAnchor="middle" dominantBaseline="middle">
                  <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) - 4} className="fill-foreground font-mono text-lg font-bold tabular-nums">{fmt(total)}</tspan>
                  <tspan x={viewBox.cx} y={(viewBox.cy ?? 0) + 14} className="fill-muted-foreground text-xs">Total</tspan>
                </text>
              )
            }} />
          </Pie>
        </PieChart>
      </ChartContainer>
      <ul className="grid w-full min-w-0 flex-1 gap-2.5">
        {slices.map((s) => (
          <li key={s.key} className="flex min-w-0 items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-2">
              <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} aria-hidden="true" />
              <span className="truncate font-medium text-foreground">{s.name}</span>
            </span>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              <span className="text-foreground">{fmt(s.value)}</span> · {total > 0 ? Math.round((s.value / total) * 100) : 0}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function DashboardChartBody({ widget, data }: { widget: DashboardChartWidget; data: ComputedChartData }) {
  const gradId = useId().replace(/:/g, "")
  const { rows, config, seriesKeys } = useMemo(() => {
    const keys = data.series.map((s, i) => ({ safe: `s${i}`, label: s.label, color: seriesColor(i) }))
    const cfg: ChartConfig = Object.fromEntries(keys.map((k) => [k.safe, { label: k.label, color: k.color }]))
    const list = data.categories.map((category, ci) => {
      const entry: Record<string, string | number> = { category }
      data.series.forEach((s, si) => { entry[`s${si}`] = s.values[ci] ?? 0 })
      return entry
    })
    return { rows: list, config: cfg, seriesKeys: keys }
  }, [data])

  if (!data.categories.length) return <p className="py-10 text-center font-mono text-xs text-muted-foreground">No matching data</p>
  if (widget.type === "pie") return <PieDonutChart data={data} />

  const fmtTick = (v: unknown) => formatDashboardValue(Number(v), { ...data.format, compact: true })
  const tooltip = <ChartTooltip content={<ChartTooltipContent formatter={(v, n) => renderTooltipRow(String(config[String(n)]?.label ?? n), fmtTick(v))} />} />
  const legend = seriesKeys.length > 1 ? <ChartLegend content={<ChartLegendContent />} /> : null
  const xyAxes = (
    <>
      <CartesianGrid vertical={false} strokeDasharray="3 3" />
      <XAxis dataKey="category" tickLine={false} axisLine={false} tickMargin={8} />
      <YAxis tickLine={false} axisLine={false} width={48} tickFormatter={fmtTick} />
      {tooltip}
      {legend}
    </>
  )
  const dotFor = (safe: string) => ({ r: 3.5, fill: `var(--color-${safe})`, stroke: "var(--tn-surface)", strokeWidth: 1.5 })

  return (
    <ChartContainer config={config} className="h-59 w-full font-mono">
      {widget.type === "bar" ? (
        <BarChart data={rows} layout={widget.horizontal ? "vertical" : "horizontal"} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={Boolean(widget.horizontal)} horizontal={!widget.horizontal} strokeDasharray="3 3" />
          {widget.horizontal ? (
            <>
              <XAxis type="number" tickLine={false} axisLine={false} tickFormatter={fmtTick} />
              <YAxis type="category" dataKey="category" tickLine={false} axisLine={false} width={84} />
            </>
          ) : (
            <>
              <XAxis dataKey="category" tickLine={false} axisLine={false} tickMargin={8} />
              <YAxis tickLine={false} axisLine={false} width={52} tickFormatter={fmtTick} />
            </>
          )}
          {tooltip}
          {legend}
          {seriesKeys.map((s, si) => {
            const top = !widget.stacked || si === seriesKeys.length - 1
            const radius: [number, number, number, number] = widget.horizontal ? (top ? [0, 6, 6, 0] : [0, 0, 0, 0]) : (top ? [6, 6, 0, 0] : [0, 0, 0, 0])
            return <Bar key={s.safe} dataKey={s.safe} fill={`var(--color-${s.safe})`} stackId={widget.stacked ? "a" : undefined} radius={radius} maxBarSize={42} isAnimationActive={false} />
          })}
        </BarChart>
      ) : widget.type === "area" ? (
        <AreaChart data={rows} margin={{ top: 8, right: 10, left: 0, bottom: 0 }}>
          <defs>
            {seriesKeys.map((s) => (
              <linearGradient key={s.safe} id={`${gradId}-${s.safe}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={`var(--color-${s.safe})`} stopOpacity={0.32} />
                <stop offset="95%" stopColor={`var(--color-${s.safe})`} stopOpacity={0.02} />
              </linearGradient>
            ))}
          </defs>
          {xyAxes}
          {seriesKeys.map((s) => (
            <Area key={s.safe} type="monotone" dataKey={s.safe} stroke={`var(--color-${s.safe})`} fill={`url(#${gradId}-${s.safe})`} strokeWidth={2.25} dot={dotFor(s.safe)} activeDot={{ r: 5 }} isAnimationActive={false} />
          ))}
        </AreaChart>
      ) : (
        <LineChart data={rows} margin={{ top: 8, right: 10, left: 0, bottom: 0 }}>
          {xyAxes}
          {seriesKeys.map((s) => (
            <Line key={s.safe} type="monotone" dataKey={s.safe} stroke={`var(--color-${s.safe})`} strokeWidth={2.25} dot={dotFor(s.safe)} activeDot={{ r: 5 }} isAnimationActive={false} />
          ))}
        </LineChart>
      )}
    </ChartContainer>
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
          <Progress
            key={item.label}
            value={Math.min(pct, 100)}
            className={cn(
              "gap-2 **:data-[slot=progress-track]:h-2.5 **:data-[slot=progress-track]:shadow-(--tn-recessed-shadow) **:data-[slot=progress-indicator]:rounded-full",
              met ? "**:data-[slot=progress-indicator]:bg-(--tn-sage)" : "**:data-[slot=progress-indicator]:bg-(--tn-blue)",
            )}
          >
            <ProgressLabel className="truncate text-xs font-semibold text-foreground">{item.label}</ProgressLabel>
            <div className="ml-auto flex items-center gap-2">
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                <span className="text-foreground">{item.formattedValue}</span> / {item.formattedTarget}
              </span>
              <Badge variant={met ? "default" : "secondary"} className="font-mono text-xs tabular-nums">{pct}%</Badge>
            </div>
          </Progress>
        )
      })}
    </div>
  )
}

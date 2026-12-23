"use client"

import { createElement, Fragment, type ReactNode } from "react"
import { AlertTriangle, CheckCircle2, ChevronRight, Info, OctagonAlert } from "lucide-react"
import { isSafeSvgAttrValue, SAFE_SVG_ATTRS, SAFE_SVG_TAGS } from "@alook/shared/genui-parser"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import { isGenUiElement, type GenUiElementNode } from "@/lib/community/genui/evaluator"

type Tone = "neutral" | "info" | "primary" | "success" | "warning" | "danger"

const GAP_CLS: Record<string, string> = { xs: "gap-1.5", sm: "gap-2", md: "gap-3", lg: "gap-4" }
const BADGE_TONE_CLS: Record<string, string> = {
  neutral: "border-border bg-muted text-muted-foreground",
  primary: "border-[color-mix(in_oklab,var(--primary)_28%,transparent)] bg-[color-mix(in_oklab,var(--primary)_13%,var(--card))] text-(--link) dark:border-[color-mix(in_oklab,var(--primary)_38%,transparent)] dark:bg-[color-mix(in_oklab,var(--primary)_20%,var(--card))] dark:text-[color-mix(in_oklab,var(--primary)_38%,var(--foreground))]",
  success: "border-[color-mix(in_oklab,var(--approval-pass)_28%,transparent)] bg-[color-mix(in_oklab,var(--approval-pass)_13%,var(--card))] text-[color-mix(in_oklab,var(--approval-pass)_86%,var(--foreground))] dark:border-[color-mix(in_oklab,var(--approval-pass)_34%,transparent)] dark:bg-[color-mix(in_oklab,var(--approval-pass)_18%,var(--card))] dark:text-[color-mix(in_oklab,var(--approval-pass)_82%,var(--foreground))]",
  warning: "border-[color-mix(in_oklab,var(--warning)_30%,transparent)] bg-[color-mix(in_oklab,var(--warning)_14%,var(--card))] text-[color-mix(in_oklab,var(--warning)_82%,var(--foreground))] dark:border-[color-mix(in_oklab,var(--warning)_34%,transparent)] dark:bg-[color-mix(in_oklab,var(--warning)_18%,var(--card))] dark:text-[color-mix(in_oklab,var(--warning)_75%,var(--foreground))]",
  danger: "border-[color-mix(in_oklab,var(--destructive)_28%,transparent)] bg-[color-mix(in_oklab,var(--destructive)_11%,var(--card))] text-destructive dark:border-[color-mix(in_oklab,var(--destructive)_36%,transparent)] dark:bg-[color-mix(in_oklab,var(--destructive)_18%,var(--card))] dark:text-[color-mix(in_oklab,var(--destructive)_72%,var(--foreground))]",
}
const BAR_TONE_CLS: Record<string, string> = { primary: "bg-primary", success: "bg-(--approval-pass)", warning: "bg-warning", danger: "bg-destructive" }
const TEXT_TONE_CLS: Record<string, string> = {
  default: "text-foreground", muted: "text-muted-foreground", primary: "text-(--link)",
  success: "text-[color-mix(in_oklab,var(--approval-pass)_86%,var(--foreground))] dark:text-[color-mix(in_oklab,var(--approval-pass)_82%,var(--foreground))]",
  warning: "text-[color-mix(in_oklab,var(--warning)_82%,var(--foreground))] dark:text-[color-mix(in_oklab,var(--warning)_75%,var(--foreground))]",
  danger: "text-destructive dark:text-[color-mix(in_oklab,var(--destructive)_72%,var(--foreground))]",
}
const ALERT_TONE_CLS: Record<string, string> = {
  info: "border-border text-foreground",
  success: "border-[color-mix(in_oklab,var(--approval-pass)_30%,transparent)] bg-[color-mix(in_oklab,var(--approval-pass)_11%,var(--card))] text-foreground",
  warning: "border-[color-mix(in_oklab,var(--warning)_35%,transparent)] bg-[color-mix(in_oklab,var(--warning)_13%,var(--card))] text-foreground",
  danger: "border-[color-mix(in_oklab,var(--destructive)_35%,transparent)] bg-[color-mix(in_oklab,var(--destructive)_11%,var(--card))] text-foreground",
}
const HTML_SIMPLE_ALIASES: Record<string, { tag: string; className: string }> = {
  p: { tag: "p", className: "m-0 min-w-0 text-sm leading-relaxed text-foreground" },
  strong: { tag: "strong", className: "font-semibold text-foreground" },
  b: { tag: "strong", className: "font-semibold text-foreground" },
  em: { tag: "em", className: "italic" },
  i: { tag: "em", className: "italic" },
  ul: { tag: "ul", className: "m-0 list-disc space-y-1 pl-5 text-sm text-foreground" },
  ol: { tag: "ol", className: "m-0 list-decimal space-y-1 pl-5 text-sm text-foreground" },
  li: { tag: "li", className: "leading-relaxed" },
  code: { tag: "code", className: "rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground" },
}

const asString = (v: unknown, fb = ""): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fb)
const asNumber = (v: unknown, fb: number): number => { const n = typeof v === "number" ? v : Number(v); return Number.isFinite(n) ? n : fb }

function normalizeOptions(raw: unknown): Array<{ value: string; label: string }> {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (typeof entry === "string" || typeof entry === "number") { const s = String(entry); return [{ value: s, label: s }] }
    if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>
      const value = asString(obj.value ?? obj.id), label = asString(obj.label ?? obj.value ?? obj.id)
      if (value || label) return [{ value: value || label, label: label || value }]
    }
    return []
  })
}

function flattenElements(nodes: unknown[]): GenUiElementNode[] {
  const out: GenUiElementNode[] = []
  for (const item of nodes) {
    if (Array.isArray(item)) out.push(...flattenElements(item))
    else if (isGenUiElement(item)) out.push(item)
  }
  return out
}

function normalizeSvgAttrKey(key: string): string {
  if (key.startsWith("aria-") || key === "role") return key
  return key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
}

function extractSafeSvgStyle(raw: unknown, out: Record<string, unknown>): void {
  const apply = (rawKey: string, val: unknown) => {
    const k = normalizeSvgAttrKey(rawKey.trim())
    if (!SAFE_SVG_ATTRS.has(k) || val === null || val === undefined || typeof val === "function") return
    const s = String(val).trim()
    if (!s || !isSafeSvgAttrValue(s)) return
    if (out[k] === undefined) out[k] = s
  }
  if (typeof raw === "string") {
    for (const part of raw.split(";")) {
      const idx = part.indexOf(":")
      if (idx > 0) apply(part.slice(0, idx), part.slice(idx + 1))
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) apply(k, v)
  }
}

function sanitizeSvgProps(tag: string, props: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = tag === "svg" ? { className: "block max-w-full h-auto" } : {}
  for (const [rawKey, v] of Object.entries(props)) {
    if (rawKey === "style") {
      extractSafeSvgStyle(v, safe)
      continue
    }
    const k = normalizeSvgAttrKey(rawKey)
    if (!SAFE_SVG_ATTRS.has(k) || v === null || v === undefined || typeof v === "function") continue
    if (typeof v === "string" && !isSafeSvgAttrValue(v)) continue
    safe[k] = typeof v === "number" || typeof v === "string" ? v : String(v)
  }
  return safe
}

function resolveGap(raw: unknown, fallback: string): { className?: string; style?: { gap: number } } {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { style: { gap: Math.max(0, Math.min(32, Math.round(raw))) } }
  }
  return { className: GAP_CLS[asString(raw, fallback)] ?? GAP_CLS[fallback] }
}

function ProgressBar({ value, max = 100, tone = "primary" }: { value: number; max?: number; tone?: string }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  return (
    <div role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={max} className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div className={cn("h-full rounded-full", BAR_TONE_CLS[tone] ?? BAR_TONE_CLS.primary)} style={{ width: `${pct}%` }} />
    </div>
  )
}

function renderAlertIcon(tone: Tone) {
  if (tone === "success") return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-(--approval-pass)" aria-hidden="true" />
  if (tone === "warning") return <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
  if (tone === "danger") return <OctagonAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
  return <Info className="mt-0.5 size-4 shrink-0 text-(--link)" aria-hidden="true" />
}

export function renderGenUiNode(node: unknown, key?: string | number): ReactNode {
  if (node === null || node === undefined || typeof node === "boolean") return null
  if (typeof node === "string" || typeof node === "number") return node
  if (Array.isArray(node)) return node.map((item, i) => <Fragment key={i}>{renderGenUiNode(item, i)}</Fragment>)
  if (!isGenUiElement(node)) return String(node)

  const { tag, props, children } = node
  const renderKids = () => children.map((c, i) => <Fragment key={i}>{renderGenUiNode(c, i)}</Fragment>)

  if (SAFE_SVG_TAGS.has(tag)) {
    return createElement(tag, { key, ...sanitizeSvgProps(tag, props) }, renderKids())
  }
  const alias = HTML_SIMPLE_ALIASES[tag]
  if (alias) {
    return createElement(alias.tag, { key, className: alias.className }, renderKids())
  }

  switch (tag) {
    case "Fragment": return <Fragment key={key}>{renderKids()}</Fragment>
    case "hr": case "Separator": return <Separator key={key} />
    case "br": return <br key={key} />
    case "div": case "section": case "Column": {
      const gap = resolveGap(props.gap, "md")
      const align = props.align === "start"
        ? "items-start"
        : props.align === "center"
          ? "items-center"
          : props.align === "end"
            ? "items-end"
            : "items-stretch"
      return <div key={key} className={cn("flex min-w-0 flex-col", gap.className, align)} style={gap.style}>{renderKids()}</div>
    }
    case "Row": {
      const gap = resolveGap(props.gap, "sm")
      const justify = props.justify === "between" ? "justify-between" : props.justify === "end" ? "justify-end" : props.justify === "center" ? "justify-center" : "justify-start"
      return <div key={key} className={cn("flex min-w-0 flex-wrap items-center", gap.className, justify)} style={gap.style}>{renderKids()}</div>
    }
    case "Grid": {
      const cols = Math.max(1, Math.min(4, Math.round(asNumber(props.cols, 2))))
      const minPx = cols === 1 ? 9999 : cols === 2 ? 220 : 128
      const gap = resolveGap(props.gap, "md")
      return (
        <div
          key={key}
          className={cn("grid min-w-0 *:min-w-0", gap.className)}
          style={{
            gridTemplateColumns: cols === 1 ? "minmax(0, 1fr)" : `repeat(auto-fit, minmax(min(100%, ${minPx}px), 1fr))`,
            ...gap.style,
          }}
        >
          {renderKids()}
        </div>
      )
    }
    case "Card": {
      const title = asString(props.title), subtitle = asString(props.subtitle)
      if (props.tone === "subtle") {
        return (
          <div key={key} className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/80 p-4 text-foreground" style={{ background: "var(--surface-recessed)" }}>
            {(title || subtitle) && (
              <div className="flex min-w-0 flex-col gap-0.5">
                {title && <div className="text-sm font-semibold tracking-tight text-foreground">{title}</div>}
                {subtitle && <div className="text-xs text-muted-foreground">{subtitle}</div>}
              </div>
            )}
            <div className="flex min-w-0 flex-col gap-3">{renderKids()}</div>
          </div>
        )
      }
      return (
        <Card key={key} size="sm" className="min-w-0 gap-3 py-4">
          {(title || subtitle) && (
            <CardHeader className="px-4 pb-0">
              {title && <CardTitle className="text-base">{title}</CardTitle>}
              {subtitle && <CardDescription className="text-xs">{subtitle}</CardDescription>}
            </CardHeader>
          )}
          <CardContent className="flex min-w-0 flex-col gap-3 px-4">{renderKids()}</CardContent>
        </Card>
      )
    }
    case "Heading": {
      const level = Math.max(1, Math.min(4, Math.round(asNumber(props.level, 3))))
      const cls = level === 1 ? "text-lg font-semibold tracking-tight" : level === 2 ? "text-base font-semibold tracking-tight" : level === 3 ? "text-sm font-semibold tracking-tight" : "text-xs font-semibold tracking-tight text-muted-foreground"
      return <div key={key} role="heading" aria-level={level} className={cn("min-w-0 text-foreground", cls)}>{renderKids()}</div>
    }
    case "span": case "Text": {
      const tone = TEXT_TONE_CLS[asString(props.tone, "default")] ?? TEXT_TONE_CLS.default
      const size = props.size === "xs" ? "text-xs" : props.size === "lg" ? "text-base" : "text-sm"
      const weight = props.weight === "bold" ? "font-bold" : props.weight === "semibold" ? "font-semibold" : props.weight === "medium" ? "font-medium" : "font-normal"
      return <span key={key} className={cn("min-w-0 leading-relaxed", tone, size, weight, Boolean(props.tabular) && "tabular-nums", Boolean(props.mono) && "font-mono tabular-nums")}>{renderKids()}</span>
    }
    case "Badge": {
      const tone = asString(props.tone ?? props.variant, "neutral")
      return <span key={key} data-genui-badge={tone} className={cn("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap", BADGE_TONE_CLS[tone] ?? BADGE_TONE_CLS.neutral)}>{renderKids()}</span>
    }
    case "Stat": {
      const label = asString(props.label), value = asString(props.value), caption = asString(props.caption)
      return (
        <div key={key} className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card p-3 sm:p-3.5 text-card-foreground">
          {label && <span className="truncate text-xs font-medium text-muted-foreground">{label}</span>}
          <span className="text-xl sm:text-2xl font-bold tracking-tight tabular-nums text-foreground">{value}</span>
          {props.progress !== undefined && props.progress !== null && <div className="mt-1"><ProgressBar value={asNumber(props.progress, 0)} max={asNumber(props.max, 100)} tone={asString(props.tone, "primary")} /></div>}
          {caption && <span className="text-xs text-muted-foreground">{caption}</span>}
        </div>
      )
    }
    case "Progress": return <ProgressBar key={key} value={asNumber(props.value, 0)} max={asNumber(props.max, 100)} tone={asString(props.tone, "primary")} />
    case "Alert": {
      const tone = asString(props.tone, "info") as Tone, title = asString(props.title)
      return (
        <div key={key} role="status" className={cn("flex min-w-0 items-start gap-2.5 rounded-xl border px-3.5 py-3 text-sm", ALERT_TONE_CLS[tone] ?? ALERT_TONE_CLS.info)} style={tone === "info" ? { background: "var(--surface-recessed)" } : undefined}>
          {renderAlertIcon(tone)}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {title && <div className="font-semibold text-foreground">{title}</div>}
            <div className="text-xs leading-relaxed text-muted-foreground">{renderKids()}</div>
          </div>
        </div>
      )
    }
    case "Code":
      if (props.inline) return <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">{renderKids()}</code>
      return <pre key={key} className="m-0 max-w-full overflow-x-auto scrollbar-none rounded-xl border border-border px-3.5 py-3 font-mono text-xs leading-relaxed text-foreground" style={{ background: "var(--surface-recessed)" }}><code>{renderKids()}</code></pre>
    case "Details":
      return (
        <details key={key} open={Boolean(props.defaultOpen)} className="group/details rounded-xl border border-border bg-card px-3.5 py-2.5">
          <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-lg text-sm font-semibold text-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-open/details:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
            <span>{asString(props.title, "Details")}</span>
          </summary>
          <div className="mt-2.5 flex min-w-0 flex-col gap-2 text-sm">{renderKids()}</div>
        </details>
      )
    case "Table": {
      const rows = flattenElements(children).filter((el) => el.tag === "TableRow" || el.tag === "Table.Row")
      const headerRows = rows.filter((r) => Boolean(r.props.header)), bodyRows = rows.filter((r) => !r.props.header)
      const renderRow = (row: GenUiElementNode, idx: number, isHeader: boolean) => (
        <tr key={idx} className={isHeader ? "bg-muted/65" : "border-t border-border/80"}>
          {flattenElements(row.children).filter((c) => c.tag === "TableCell" || c.tag === "Table.Cell").map((cell, ci) => {
            const align = cell.props.align === "right" ? "right" : cell.props.align === "center" ? "center" : "left"
            const cls = cn("px-3 py-2 align-top", Boolean(cell.props.mono) && "font-mono tabular-nums", isHeader ? "text-xs font-semibold text-muted-foreground" : "text-sm text-foreground")
            const content = cell.children.map((c, j) => <Fragment key={j}>{renderGenUiNode(c, j)}</Fragment>)
            return createElement(isHeader ? "th" : "td", { key: ci, className: cls, style: { textAlign: align, border: 0 } }, content)
          })}
        </tr>
      )
      return (
        <div key={key} className="w-full max-w-full overflow-x-auto scrollbar-none rounded-xl border border-border bg-card">
          <table className="w-full border-collapse text-sm tabular-nums">
            {headerRows.length > 0 && <thead>{headerRows.map((r, i) => renderRow(r, i, true))}</thead>}
            <tbody>{bodyRows.map((r, i) => renderRow(r, i, false))}</tbody>
          </table>
        </div>
      )
    }
    case "BarChart": {
      const data = Array.isArray(props.data) ? (props.data as Array<Record<string, unknown>>) : []
      const xKey = asString(props.xKey, "label"), yKey = asString(props.yKey, "value")
      const label = asString(props.label), prefix = asString(props.valuePrefix), suffix = asString(props.valueSuffix), tone = asString(props.tone, "primary")
      const values = data.map((row) => Math.max(0, asNumber(row?.[yKey], 0)))
      const maxVal = Math.max(1, ...values)
      return (
        <div key={key} className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5">
          {label && <div className="text-xs font-semibold text-muted-foreground">{label}</div>}
          <div className="flex min-w-0 flex-col gap-2">
            {data.map((row, idx) => {
              const val = values[idx] ?? 0
              return (
                <div key={idx} className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="truncate font-medium text-foreground">{asString(row?.[xKey], `#${idx + 1}`)}</span>
                    <span className="shrink-0 font-mono font-semibold tabular-nums text-foreground">{prefix}{val.toLocaleString()}{suffix}</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div className={cn("h-full rounded-full", BAR_TONE_CLS[tone] ?? BAR_TONE_CLS.primary)} style={{ width: `${Math.max(2, Math.min(100, (val / maxVal) * 100))}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )
    }
    case "Button": {
      const raw = asString(props.variant, "secondary")
      const variant = raw === "primary" ? "default" : raw === "outline" || raw === "ghost" || raw === "destructive" ? raw : "secondary"
      return <Button key={key} type="button" variant={variant} size={props.size === "sm" ? "sm" : "default"} disabled={Boolean(props.disabled)} onClick={typeof props.onClick === "function" ? (props.onClick as () => void) : undefined}>{renderKids()}</Button>
    }
    case "Slider": {
      const label = asString(props.label), min = asNumber(props.min, 0), max = asNumber(props.max, 100), step = asNumber(props.step, 1)
      const value = Math.max(min, Math.min(max, asNumber(props.value, min))), unit = asString(props.unit)
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: number) => void) : undefined
      return (
        <div key={key} className="flex min-w-0 flex-col gap-1.5">
          {label && <div className="flex items-baseline justify-between gap-2 text-sm"><span className="font-medium text-foreground">{label}</span><span className="font-mono text-xs font-semibold tabular-nums text-foreground">{value.toLocaleString()}{unit}</span></div>}
          <Slider value={value} min={min} max={max} step={step} disabled={Boolean(props.disabled)} aria-label={label || "Slider"} onValueChange={(next) => { const n = Array.isArray(next) ? Number(next[0]) : Number(next); if (Number.isFinite(n)) onChange?.(n) }}>
            <SliderControl><SliderTrack><SliderRange /></SliderTrack><SliderThumb /></SliderControl>
          </Slider>
        </div>
      )
    }
    case "Switch":
    case "Checkbox": {
      const label = asString(props.label)
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: boolean) => void) : undefined
      return (
        <label key={key} className="inline-flex min-h-9 cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground select-none">
          {tag === "Switch"
            ? <Switch checked={Boolean(props.checked)} disabled={Boolean(props.disabled)} onCheckedChange={(next) => onChange?.(Boolean(next))} />
            : <Checkbox checked={Boolean(props.checked)} disabled={Boolean(props.disabled)} onCheckedChange={(next) => onChange?.(Boolean(next))} />}
          {label && <span>{label}</span>}
        </label>
      )
    }
    case "SegmentedControl": {
      const options = normalizeOptions(props.options), value = asString(props.value, options[0]?.value ?? "")
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: string) => void) : undefined
      return (
        <Tabs key={key} value={value} onValueChange={(next) => { if (typeof next === "string") onChange?.(next) }} className="max-w-full min-w-0">
          <TabsList className="max-w-full flex-nowrap overflow-x-auto scrollbar-none">
            {options.map((opt) => <TabsTrigger key={opt.value} value={opt.value}>{opt.label}</TabsTrigger>)}
          </TabsList>
        </Tabs>
      )
    }
    case "Tabs": {
      const tabEls = flattenElements(children).filter((el) => el.tag === "Tab")
      const firstVal = tabEls[0] ? asString(tabEls[0].props.value ?? tabEls[0].props.label, "tab-0") : ""
      const isControlled = props.value !== undefined && props.value !== null
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: string) => void) : undefined
      return (
        <Tabs key={key} value={isControlled ? asString(props.value) : undefined} defaultValue={isControlled ? undefined : asString(props.defaultValue, firstVal)} onValueChange={(next) => { if (typeof next === "string") onChange?.(next) }} className="max-w-full min-w-0">
          <TabsList className="max-w-full flex-nowrap overflow-x-auto scrollbar-none">
            {tabEls.map((tab, idx) => { const v = asString(tab.props.value ?? tab.props.label, `tab-${idx}`); return <TabsTrigger key={v} value={v}>{asString(tab.props.label ?? tab.props.value, `Tab ${idx + 1}`)}</TabsTrigger> })}
          </TabsList>
          {tabEls.map((tab, idx) => { const v = asString(tab.props.value ?? tab.props.label, `tab-${idx}`); return <TabsContent key={v} value={v} className="flex min-w-0 flex-col gap-3 pt-1">{tab.children.map((c, j) => <Fragment key={j}>{renderGenUiNode(c, j)}</Fragment>)}</TabsContent> })}
        </Tabs>
      )
    }
    case "Select": {
      const label = asString(props.label), options = normalizeOptions(props.options), value = asString(props.value, options[0]?.value ?? ""), placeholder = asString(props.placeholder, "Select…")
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: string) => void) : undefined
      return (
        <div key={key} className="flex min-w-0 flex-col gap-1">
          {label && <span className="text-xs font-medium text-muted-foreground">{label}</span>}
          <Select value={value} disabled={Boolean(props.disabled)} onValueChange={(next) => { if (typeof next === "string") onChange?.(next) }}>
            <SelectTrigger className="w-full sm:w-auto sm:min-w-36" aria-label={label || placeholder}><SelectValue placeholder={placeholder}>{options.find((o) => o.value === value)?.label ?? placeholder}</SelectValue></SelectTrigger>
            <SelectContent>{options.map((opt) => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      )
    }
    case "Input": {
      const label = asString(props.label), placeholder = asString(props.placeholder), rawType = asString(props.type, "text")
      const type = rawType === "number" || rawType === "email" || rawType === "search" || rawType === "url" ? rawType : "text"
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: string) => void) : undefined
      return (
        <div key={key} className="flex min-w-0 flex-col gap-1">
          {label && <span className="text-xs font-medium text-muted-foreground">{label}</span>}
          <Input type={type} value={asString(props.value)} placeholder={placeholder} disabled={Boolean(props.disabled)} aria-label={label || placeholder || "Input"} onChange={(e) => onChange?.(e.target.value)} className="min-w-0" />
        </div>
      )
    }
    default:
      return <div key={key} role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">Unknown GenUI component: <code className="font-mono">&lt;{tag}&gt;</code></div>
  }
}

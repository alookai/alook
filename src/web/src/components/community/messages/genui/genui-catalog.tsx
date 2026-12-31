"use client"

import {
  community_messages_genui_select_placeholder,
} from "#paraglide/messages/community_messages_genui_select_placeholder"
import { seo_md_agent_table_details } from "#paraglide/messages/seo_md_agent_table_details"
import { community_messages_genui_input_aria } from "#paraglide/messages/community_messages_genui_input_aria"
import { community_messages_genui_partial_error } from "#paraglide/messages/community_messages_genui_partial_error"
import { community_messages_genui_progress_aria } from "#paraglide/messages/community_messages_genui_progress_aria"
import { community_messages_genui_slider_aria } from "#paraglide/messages/community_messages_genui_slider_aria"
import { getLocale } from "#paraglide/runtime"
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
import {
  isGenUiElement,
  MAX_RENDER_NODES,
  type GenUiElementNode,
} from "@alook/shared/genui-evaluator"

const GAP_CLS: Record<string, string> = { xs: "gap-1.5", sm: "gap-2", md: "gap-3", lg: "gap-4" }
const ALIGN_CLS: Record<string, string> = { start: "items-start", center: "items-center", end: "items-end" }
const JUSTIFY_CLS: Record<string, string> = { between: "justify-between", end: "justify-end", center: "justify-center" }
const HEADING_CLS = ["text-lg font-semibold tracking-tight", "text-base font-semibold tracking-tight", "text-sm font-semibold tracking-tight", "text-xs font-semibold tracking-tight text-muted-foreground"]
const TEXT_SIZE_CLS: Record<string, string> = { xs: "text-xs", lg: "text-base" }
const TEXT_WEIGHT_CLS: Record<string, string> = { bold: "font-bold", semibold: "font-semibold", medium: "font-medium" }
const BAR_TONE_CLS: Record<string, string> = { primary: "bg-primary", success: "bg-approval-pass", warning: "bg-warning", danger: "bg-destructive" }
const TEXT_TONE_CLS: Record<string, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  primary: "text-(--link)",
  success: "text-approval-pass",
  warning: "text-warning",
  danger: "text-destructive",
}
const BADGE_TONE_CLS: Record<string, string> = {
  neutral: "border-border bg-muted text-muted-foreground",
  primary: "border-primary/30 bg-primary/15 text-(--link)",
  success: "border-approval-pass/30 bg-approval-pass/15 text-approval-pass",
  warning: "border-warning/35 bg-warning/15 text-warning",
  danger: "border-destructive/30 bg-destructive/12 text-destructive",
}
const ALERT_TONE_CLS: Record<string, string> = {
  info: "border-border text-foreground",
  success: "border-approval-pass/30 bg-approval-pass/12 text-foreground",
  warning: "border-warning/35 bg-warning/12 text-foreground",
  danger: "border-destructive/30 bg-destructive/12 text-foreground",
}
const HTML_ALIASES: Record<string, { tag: string; className: string }> = {
  p: { tag: "p", className: "m-0 min-w-0 text-sm leading-relaxed text-foreground" },
  strong: { tag: "strong", className: "font-semibold text-foreground" },
  em: { tag: "em", className: "italic" },
  ul: { tag: "ul", className: "m-0 list-disc space-y-1 pl-5 text-sm text-foreground" },
  ol: { tag: "ol", className: "m-0 list-decimal space-y-1 pl-5 text-sm text-foreground" },
  li: { tag: "li", className: "leading-relaxed" },
  code: { tag: "code", className: "rounded bg-muted px-1.5 py-0.5 font-mono text-[0.875em] text-foreground" },
}
const SVG_URL_ID_RE = /url\(\s*['"]?#([A-Za-z_][A-Za-z0-9_.:-]*)['"]?\s*\)/gi

const asString = (v: unknown, fb = ""): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fb

const asNumber = (v: unknown, fb: number): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : fb
  if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : fb }
  return fb
}

function normalizeOptions(raw: unknown): Array<{ value: string; label: string }> {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (typeof entry === "string" || typeof entry === "number") return [{ value: String(entry), label: String(entry) }]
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

function sanitizeSvgProps(tag: string, props: Record<string, unknown>, svgPrefix: string): Record<string, unknown> {
  const safe: Record<string, unknown> = tag === "svg" ? { className: "block max-w-full max-h-120 h-auto" } : {}
  for (const [rawKey, v] of Object.entries(props)) {
    const k = rawKey.startsWith("aria-") || rawKey === "role" ? rawKey : rawKey.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
    if (!SAFE_SVG_ATTRS.has(k)) continue
    if (typeof v === "number") { if (Number.isFinite(v)) safe[k] = v; continue }
    if (typeof v !== "string" || !isSafeSvgAttrValue(v)) continue
    safe[k] = k === "id" && svgPrefix
      ? `${svgPrefix}_${v}`
      : svgPrefix && v.includes("#") ? v.replace(SVG_URL_ID_RE, `url(#${svgPrefix}_$1)`) : v
  }
  return safe
}

function resolveGap(raw: unknown, fallback: string): { className?: string; style?: { gap: number } } {
  return typeof raw === "number" && Number.isFinite(raw)
    ? { style: { gap: Math.max(0, Math.min(32, Math.round(raw))) } }
    : { className: GAP_CLS[asString(raw, fallback)] ?? GAP_CLS[fallback] }
}

function ProgressBar({ value, max = 100, tone = "primary", label }: {
  value: number
  max?: number
  tone?: string
  label?: string
}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  return (
    <div
      role="progressbar"
      aria-label={label || community_messages_genui_progress_aria()}
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={max}
      className="h-2 w-full overflow-hidden rounded-full bg-muted"
    >
      <div className={cn("h-full rounded-full", BAR_TONE_CLS[tone] ?? BAR_TONE_CLS.primary)} style={{ width: `${pct}%` }} />
    </div>
  )
}

function AlertIcon({ tone }: { tone: string }) {
  if (tone === "success") return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-approval-pass" aria-hidden="true" />
  if (tone === "warning") return <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
  if (tone === "danger") return <OctagonAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
  return <Info className="mt-0.5 size-4 shrink-0 text-(--link)" aria-hidden="true" />
}

function FieldShell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label && <span className="text-xs font-medium text-muted-foreground">{label}</span>}
      {children}
    </div>
  )
}

export interface GenUiRenderOptions {
  disableSubmitButtons?: boolean
}

export function renderGenUiNode(
  node: unknown,
  svgPrefix = "",
  key?: string | number,
  budget: { count: number } = { count: 0 },
  options?: GenUiRenderOptions,
): ReactNode {
  if (node === null || node === undefined || typeof node === "boolean") return null
  budget.count += 1
  if (budget.count > MAX_RENDER_NODES) return null
  if (typeof node === "string" || typeof node === "number") return node
  if (Array.isArray(node)) {
    return node.map((item, i) => (
      <Fragment key={i}>{renderGenUiNode(item, svgPrefix, i, budget, options)}</Fragment>
    ))
  }
  if (!isGenUiElement(node)) return null

  const { tag, props, children } = node
  const renderKids = () => children.map((c, i) => (
    <Fragment key={i}>{renderGenUiNode(c, svgPrefix, i, budget, options)}</Fragment>
  ))
  const strHandler = (fn: unknown) => (typeof fn === "function" ? (next: unknown) => { if (typeof next === "string") (fn as (v: string) => void)(next) } : undefined)

  if (SAFE_SVG_TAGS.has(tag)) return createElement(tag, { key, ...sanitizeSvgProps(tag, props, svgPrefix) }, renderKids())
  const alias = HTML_ALIASES[tag]
  if (alias) return createElement(alias.tag, { key, className: alias.className }, renderKids())

  switch (tag) {
    case "Fragment": return <Fragment key={key}>{renderKids()}</Fragment>
    case "hr": case "Separator": return <Separator key={key} />
    case "br": return <br key={key} />
    case "div": case "section": case "Column": {
      const gap = resolveGap(props.gap, "md")
      return <div key={key} className={cn("flex min-w-0 flex-col", gap.className, ALIGN_CLS[asString(props.align)] ?? "items-stretch")} style={gap.style}>{renderKids()}</div>
    }
    case "Row": {
      const gap = resolveGap(props.gap, "sm")
      return <div key={key} className={cn("flex min-w-0 flex-wrap items-center", gap.className, JUSTIFY_CLS[asString(props.justify)] ?? "justify-start")} style={gap.style}>{renderKids()}</div>
    }
    case "Grid": {
      const cols = Math.max(1, Math.min(4, Math.round(asNumber(props.cols, 2)))), gap = resolveGap(props.gap, "md")
      return (
        <div key={key} className={cn("grid min-w-0 *:min-w-0", gap.className)} style={{ gridTemplateColumns: cols === 1 ? "minmax(0, 1fr)" : `repeat(auto-fit, minmax(min(100%, ${cols === 2 ? 220 : 128}px), 1fr))`, ...gap.style }}>
          {renderKids()}
        </div>
      )
    }
    case "Card": {
      const title = asString(props.title), subtitle = asString(props.subtitle)
      if (props.tone === "subtle") {
        return (
          <div
            key={key}
            className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/80 p-4 text-foreground"
            style={{ background: "var(--surface-recessed)" }}
          >
            {(title || subtitle) && (
              <div className="flex min-w-0 flex-col gap-0.5">
                {title && <div className="text-sm font-semibold tracking-tight text-foreground">{title}</div>}
                {subtitle && <div className="text-xs text-muted-foreground">{subtitle}</div>}
              </div>
            )}
            {children.length > 0 && <div className="flex min-w-0 flex-col gap-3">{renderKids()}</div>}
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
          {children.length > 0 && (
            <CardContent className="flex min-w-0 flex-col gap-3 px-4">{renderKids()}</CardContent>
          )}
        </Card>
      )
    }
    case "Heading": {
      const level = Math.max(1, Math.min(4, Math.round(asNumber(props.level, 3))))
      return <div key={key} role="heading" aria-level={level} className={cn("min-w-0 text-foreground", HEADING_CLS[level - 1])}>{renderKids()}</div>
    }
    case "span": case "Text":
      return <span key={key} className={cn("min-w-0 leading-relaxed", TEXT_TONE_CLS[asString(props.tone, "default")] ?? TEXT_TONE_CLS.default, TEXT_SIZE_CLS[asString(props.size)] ?? "text-sm", TEXT_WEIGHT_CLS[asString(props.weight)] ?? "font-normal", Boolean(props.tabular) && "tabular-nums", Boolean(props.mono) && "font-mono tabular-nums")}>{renderKids()}</span>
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
          {props.progress !== undefined && props.progress !== null && (
            <div className="mt-1">
              <ProgressBar
                value={asNumber(props.progress, 0)}
                max={asNumber(props.max, 100)}
                tone={asString(props.tone, "primary")}
                label={label || community_messages_genui_progress_aria()}
              />
            </div>
          )}
          {caption && <span className="text-xs text-muted-foreground">{caption}</span>}
        </div>
      )
    }
    case "Progress":
      return (
        <ProgressBar
          key={key}
          value={asNumber(props.value, 0)}
          max={asNumber(props.max, 100)}
          tone={asString(props.tone, "primary")}
          label={asString(props.label, community_messages_genui_progress_aria())}
        />
      )
    case "Alert": {
      const tone = asString(props.tone, "info"), title = asString(props.title)
      return (
        <div key={key} role="status" className={cn("flex min-w-0 items-start gap-2.5 rounded-xl border px-3.5 py-3 text-sm", ALERT_TONE_CLS[tone] ?? ALERT_TONE_CLS.info)} style={tone === "info" ? { background: "var(--surface-recessed)" } : undefined}>
          <AlertIcon tone={tone} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">{title && <div className="font-semibold text-foreground">{title}</div>}<div className="text-xs leading-relaxed text-muted-foreground">{renderKids()}</div></div>
        </div>
      )
    }
    case "Code":
      return props.inline
        ? <code key={key} className={HTML_ALIASES.code.className}>{renderKids()}</code>
        : <pre key={key} className="m-0 max-w-full overflow-x-auto scrollbar-none rounded-xl border border-border px-3.5 py-3 font-mono text-xs leading-relaxed text-foreground" style={{ background: "var(--surface-recessed)" }}><code>{renderKids()}</code></pre>
    case "Details":
      return (
        <details key={key} open={Boolean(props.defaultOpen)} className="group/details rounded-xl border border-border bg-card px-3.5 py-2.5">
          <summary className="flex min-h-11 sm:min-h-9 cursor-pointer list-none items-center gap-2 rounded-lg text-sm font-semibold text-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-open/details:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
            <span>{asString(props.title, seo_md_agent_table_details())}</span>
          </summary>
          <div className="mt-2.5 flex min-w-0 flex-col gap-2 text-sm">{renderKids()}</div>
        </details>
      )
    case "Table": {
      const rows = flattenElements(children).filter((el) => el.tag === "TableRow")
      const renderRow = (row: GenUiElementNode, idx: number, isHeader: boolean) => (
        <tr key={idx} className={isHeader ? "bg-muted/65" : "border-t border-border/80"}>
          {flattenElements(row.children).filter((c) => c.tag === "TableCell").map((cell, ci) => {
            const align = cell.props.align === "right" ? "right" : cell.props.align === "center" ? "center" : "left"
            const cls = cn("px-3 py-2 align-top", Boolean(cell.props.mono) && "font-mono tabular-nums", isHeader ? "text-xs font-semibold text-muted-foreground" : "text-sm text-foreground")
            const cellKids = cell.children.map((c, j) => (
              <Fragment key={j}>{renderGenUiNode(c, svgPrefix, j, budget, options)}</Fragment>
            ))
            return createElement(
              isHeader ? "th" : "td",
              { key: ci, className: cls, style: { textAlign: align, border: 0 } },
              cellKids,
            )
          })}
        </tr>
      )
      const headerRows = rows.filter((r) => Boolean(r.props.header)), bodyRows = rows.filter((r) => !r.props.header)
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
      const values = data.map((row) => Math.max(0, asNumber(row?.[yKey], 0))), maxVal = Math.max(1, ...values)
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
                    <span className="shrink-0 font-mono font-semibold tabular-nums text-foreground">
                      {prefix}{val.toLocaleString(getLocale())}{suffix}
                    </span>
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
      const variant = raw === "primary"
        ? "default"
        : raw === "outline" || raw === "ghost" || raw === "destructive"
          ? raw
          : "secondary"
      const disabled = Boolean(props.disabled)
        || Boolean(options?.disableSubmitButtons && node.sendReplyButton)
      const onClick = typeof props.onClick === "function" ? (props.onClick as () => void) : undefined
      return (
        <Button
          key={key}
          type="button"
          variant={variant}
          size={props.size === "sm" ? "sm" : "default"}
          disabled={disabled}
          onClick={onClick}
        >
          {renderKids()}
        </Button>
      )
    }
    case "Slider": {
      const label = asString(props.label), min = asNumber(props.min, 0), max = asNumber(props.max, 100), step = asNumber(props.step, 1)
      const value = Math.max(min, Math.min(max, asNumber(props.value, min))), unit = asString(props.unit)
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: number) => void) : undefined
      return (
        <div key={key} className="flex min-w-0 flex-col gap-1.5">
          {label && (
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <span className="font-medium text-foreground">{label}</span>
              <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                {value.toLocaleString(getLocale())}{unit}
              </span>
            </div>
          )}
          <Slider
            value={value}
            min={min}
            max={max}
            step={step}
            disabled={Boolean(props.disabled)}
            onValueChange={(next) => {
              const n = Array.isArray(next) ? Number(next[0]) : Number(next)
              if (Number.isFinite(n)) onChange?.(n)
            }}
          >
            <SliderControl>
              <SliderTrack><SliderRange /></SliderTrack>
              <SliderThumb aria-label={label || community_messages_genui_slider_aria()} />
            </SliderControl>
          </Slider>
        </div>
      )
    }
    case "Switch":
    case "Checkbox": {
      const label = asString(props.label), onChange = typeof props.onChange === "function" ? (props.onChange as (v: boolean) => void) : undefined
      return (
        <label key={key} className="inline-flex min-h-11 sm:min-h-9 cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground select-none">
          {tag === "Switch"
            ? <Switch checked={Boolean(props.checked)} disabled={Boolean(props.disabled)} onCheckedChange={(next) => onChange?.(Boolean(next))} />
            : <Checkbox checked={Boolean(props.checked)} disabled={Boolean(props.disabled)} onCheckedChange={(next) => onChange?.(Boolean(next))} />}
          {label && <span>{label}</span>}
        </label>
      )
    }
    case "SegmentedControl":
    case "Tabs": {
      const isSeg = tag === "SegmentedControl"
      const tabEls = isSeg ? [] : flattenElements(children).filter((el) => el.tag === "Tab")
      const items: Array<{ value: string; label: string; children?: unknown[] }> = isSeg
        ? normalizeOptions(props.options)
        : tabEls.map((tab, idx) => ({ value: asString(tab.props.value ?? tab.props.label, `tab-${idx}`), label: asString(tab.props.label ?? tab.props.value, `Tab ${idx + 1}`), children: tab.children }))
      const firstVal = items[0]?.value ?? ""
      const isControlled = isSeg || (props.value !== undefined && props.value !== null)
      return (
        <Tabs key={key} value={isControlled ? asString(props.value, firstVal) : undefined} defaultValue={isControlled ? undefined : asString(props.defaultValue, firstVal)} onValueChange={strHandler(props.onChange)} className="max-w-full min-w-0">
          <div className="max-w-full overflow-x-auto scrollbar-none py-2 -my-2">
            <TabsList className="w-max max-w-none flex-nowrap">
              {items.map((opt) => <TabsTrigger key={opt.value} value={opt.value}>{opt.label}</TabsTrigger>)}
            </TabsList>
          </div>
          {!isSeg && items.map((tab) => (
            <TabsContent key={tab.value} value={tab.value} className="flex min-w-0 flex-col gap-3 pt-1">
              {(tab.children ?? []).map((c, j) => (
                <Fragment key={j}>{renderGenUiNode(c, svgPrefix, j, budget, options)}</Fragment>
              ))}
            </TabsContent>
          ))}
        </Tabs>
      )
    }
    case "Select": {
      const label = asString(props.label)
      const options = normalizeOptions(props.options)
      const value = asString(props.value, options[0]?.value ?? "")
      const placeholder = asString(props.placeholder, community_messages_genui_select_placeholder())
      return (
        <FieldShell key={key} label={label}>
          <Select value={value} disabled={Boolean(props.disabled)} onValueChange={strHandler(props.onChange)}>
            <SelectTrigger className="w-full max-sm:data-[size=default]:h-10 sm:w-auto sm:min-w-36" aria-label={label || placeholder}><SelectValue placeholder={placeholder}>{options.find((o) => o.value === value)?.label ?? placeholder}</SelectValue></SelectTrigger>
            <SelectContent>{options.map((opt) => <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}</SelectContent>
          </Select>
        </FieldShell>
      )
    }
    case "Input": {
      const label = asString(props.label), placeholder = asString(props.placeholder), rawType = asString(props.type, "text")
      const type = rawType === "number" || rawType === "email" || rawType === "search" || rawType === "url" ? rawType : "text"
      const onChange = typeof props.onChange === "function" ? (props.onChange as (v: string) => void) : undefined
      return (
        <FieldShell key={key} label={label}>
          <Input
            type={type}
            value={asString(props.value)}
            placeholder={placeholder}
            disabled={Boolean(props.disabled)}
            aria-label={label || placeholder || community_messages_genui_input_aria()}
            onChange={(e) => onChange?.(e.target.value)}
            className="min-w-0 max-sm:h-10"
          />
        </FieldShell>
      )
    }
    default:
      return (
        <div
          key={key}
          role="alert"
          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
        >
          {community_messages_genui_partial_error()}
        </div>
      )
  }
}

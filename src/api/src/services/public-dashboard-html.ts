import { escapeHtmlText as esc } from "@alook/shared/doc-markdown-ast"
import {
  computeChartWidget,
  computeMetricWidget,
  computeProgressWidget,
  computeTableWidget,
  defaultDashboardWidgetSpan,
  filterDashboardDatasets,
  formatDashboardValue,
  initialDashboardFilters,
  isNumericDashboardColumn,
  safeHttpUrl,
  type CellValue,
  type DashboardContent,
  type DashboardDataset,
  type DashboardSource,
  type DashboardWidget,
} from "@alook/shared/dashboard"

interface PublicDashboardHtmlInput {
  title: string
  content: DashboardContent
  updatedAt?: string
  etag?: string
}

const MAX_SSR_BARS = 24
const MAX_SSR_TABLE_ROWS = 100
const MAX_SSR_TABLE_CELLS = 4_000
const MAX_SSR_HTML_CHARS = 512 * 1024
const TRUNCATION_NOTE = '<p class="dash-empty">Dashboard output truncated to fit public view.</p>'

const PUBLIC_DASHBOARD_CSP = [
  "default-src 'none'", "style-src 'unsafe-inline'", "img-src data:",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ")

const PALETTE = [
  "var(--accent-1)", "var(--accent-2)", "var(--accent-3)", "var(--accent-4)", "var(--accent-5)",
] as const

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #faf6ee; --surface: #fffdf8; --well: #f3ecdf; --ink: #1f1a15; --muted: #5a5041;
  --line: rgba(31, 26, 21, 0.14); --positive: #15803d; --negative: #b91c1c;
  --accent-1: #2d5bff; --accent-2: #0f766e; --accent-3: #d97706; --accent-4: #7c3aed; --accent-5: #db2777;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0a0b10; --surface: #141822; --well: #10141f; --ink: #eceef4; --muted: #9aa0ad;
    --line: rgba(255, 255, 255, 0.12); --positive: #4ade80; --negative: #f87171;
    --accent-1: #6d92ff; --accent-2: #2dd4bf; --accent-3: #fbbf24; --accent-4: #a78bfa; --accent-5: #f472b6;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.5 system-ui, sans-serif; }
.dash-shell { max-width: 1120px; margin: 0 auto; padding: 28px 20px 56px; }
.dash-header { margin-bottom: 22px; display: flex; flex-direction: column; gap: 8px; }
.dash-pill, .dash-delta {
  display: inline-flex; align-items: center; gap: 6px; border-radius: 999px;
  border: 1px solid var(--line); font: 600 12px/1.2 ui-monospace, monospace;
}
.dash-pill { width: fit-content; padding: 3px 10px; background: var(--surface); color: var(--muted); }
.dash-delta { padding: 2px 8px; }
.dash-dot { width: 6px; height: 6px; border-radius: 999px; background: var(--positive); }
h1 { margin: 0; font-size: clamp(1.6rem, 3vw, 2.1rem); line-height: 1.15; }
.dash-desc, .dash-caption, .dash-empty { margin: 0; color: var(--muted); }
.dash-caption, .dash-empty { font-size: 0.82rem; }
.dash-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 16px; }
.dash-card {
  grid-column: span 12; background: var(--surface); border: 1px solid var(--line);
  border-radius: 14px; display: flex; flex-direction: column; overflow: hidden;
}
.dash-card.dash-metric { grid-column: span 6; }
@media (min-width: 768px) {
  .dash-card { grid-column: span var(--card-span, 6); }
  .dash-card.dash-metric { grid-column: span var(--card-span, 3); }
}
.dash-card-head { padding: 14px 18px 6px; }
.dash-card-body { padding: 6px 18px 16px; flex: 1; }
.dash-card-foot {
  padding: 9px 18px; border-top: 1px solid var(--line); background: var(--well);
  font: 11px/1.4 ui-monospace, monospace; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px 14px;
}
.dash-card-foot a { color: var(--accent-1); text-decoration: none; }
.dash-kicker { margin: 0 0 3px; font: 500 11px ui-monospace, monospace; color: var(--muted); text-transform: uppercase; }
.dash-card-title { margin: 0; font-size: 1rem; font-weight: 600; }
.dash-kpi {
  font: 700 clamp(1.4rem, 2.5vw, 1.9rem)/1.1 ui-monospace, monospace;
  font-variant-numeric: tabular-nums; margin: 4px 0 8px;
}
.dash-delta.pos { color: var(--positive); }
.dash-delta.neg { color: var(--negative); }
.dash-delta.flat { color: var(--muted); }
.dash-change { margin-left: 8px; font: 12px ui-monospace, monospace; color: var(--muted); }
.dash-bars, .dash-bar-row { display: flex; flex-direction: column; }
.dash-bars { gap: 9px; }
.dash-bar-row { gap: 3px; }
.dash-bar-top { display: flex; justify-content: space-between; gap: 12px; font-size: 0.82rem; }
.dash-bar-val { font: 500 12px ui-monospace, monospace; font-variant-numeric: tabular-nums; color: var(--muted); }
.dash-track { height: 8px; border-radius: 999px; background: var(--well); overflow: hidden; display: flex; }
.dash-fill { height: 100%; }
.dash-legend { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 8px; font-size: 0.78rem; color: var(--muted); }
.dash-legend-item { display: inline-flex; align-items: center; gap: 5px; }
.dash-legend-dot { width: 8px; height: 8px; border-radius: 2px; }
.dash-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 0.82rem; font-variant-numeric: tabular-nums; }
th, td { padding: 7px 10px; text-align: left; border-bottom: 1px solid var(--line); }
th { background: var(--well); font: 600 11px ui-monospace, monospace; color: var(--muted); }
tbody tr:last-child td { border-bottom: 0; }
.dash-num { text-align: right; font-family: ui-monospace, monospace; }
.dash-note { margin: 0; white-space: pre-wrap; }
`.trim()

function fillSpan(pct: number, bg: string): string {
  const safePct = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0
  return `<span class="dash-fill" style="width:${safePct.toFixed(1)}%;background:${bg}"></span>`
}

function barRow(label: string, value: string, track: string): string {
  return `<div class="dash-bar-row"><div class="dash-bar-top"><span>${esc(label)}</span>`
    + `<span class="dash-bar-val">${esc(value)}</span></div><div class="dash-track">${track}</div></div>`
}

function renderProvenance(sources?: readonly DashboardSource[], asOf?: string): string {
  if (!sources?.length && !asOf) return ""
  const parts = asOf ? [`<span>As of ${esc(asOf)}</span>`] : []
  if (sources?.length) {
    const links = sources.map((src) => {
      const href = safeHttpUrl(src.url)
      return href
        ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(src.label)}</a>`
        : `<span>${esc(src.label)}</span>`
    })
    parts.push(`<span>Sources: ${links.join(", ")}</span>`)
  }
  return `<footer class="dash-card-foot">${parts.join("")}</footer>`
}

type DataWidget = Exclude<DashboardWidget, { type: "metric" | "text" }>
type RenderBudget = { tableCells: number; htmlChars: number; truncated: boolean }

const numCls = (type?: string) => (isNumericDashboardColumn(type) ? ' class="dash-num"' : "")

function renderDataBody(
  w: DataWidget,
  ds: DashboardDataset,
  rows: readonly CellValue[][],
  budget: RenderBudget,
): string {
  if (w.type === "progress") {
    const items = computeProgressWidget(w, ds, rows).slice(0, MAX_SSR_BARS)
    if (!items.length) return `<p class="dash-empty">No targets</p>`
    return `<div class="dash-bars">${items.map((it) =>
      barRow(it.label, `${it.formattedValue} / ${it.formattedTarget}`, fillSpan(it.ratio * 100, "var(--accent-1)")),
    ).join("")}</div>`
  }
  if (w.type === "table") {
    const { columns, rows: computedRows } = computeTableWidget(w, ds, rows)
    if (!columns.length) return `<p class="dash-empty">No columns</p>`
    const maxRows = Math.min(MAX_SSR_TABLE_ROWS, Math.max(0, Math.floor(budget.tableCells / columns.length)))
    const head = columns.map((c) => `<th${numCls(c.type)}>${esc(c.label)}</th>`).join("")
    const rowHtmls: string[] = []
    let usedChars = head.length + 512
    for (const row of computedRows.slice(0, maxRows)) {
      const tr = `<tr>${columns.map((c) => {
        const v = formatDashboardValue(row[c.index], { format: c.type, currency: c.currency, unit: c.unit })
        return `<td${numCls(c.type)}>${esc(v)}</td>`
      }).join("")}</tr>`
      if (usedChars + tr.length > budget.htmlChars) {
        budget.truncated = true
        break
      }
      rowHtmls.push(tr)
      usedChars += tr.length
    }
    budget.tableCells = Math.max(0, budget.tableCells - rowHtmls.length * columns.length)
    const msg = rowHtmls.length < computedRows.length
      ? (rowHtmls.length ? `Showing ${rowHtmls.length} of ${computedRows.length} rows` : "Table truncated to fit display limit")
      : (!rowHtmls.length ? "No matching rows" : "")
    const note = msg ? `<tr><td colspan="${columns.length}" class="dash-empty">${msg}</td></tr>` : ""
    return `<div class="dash-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rowHtmls.join("")}${note}</tbody></table></div>`
  }
  const { categories, series, format } = computeChartWidget(w, ds, rows)
  if (!categories.length || !series.length) return `<p class="dash-empty">No data available</p>`
  const totals = categories.map((_, i) => series.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0))
  const isStacked = (w.type === "bar" || w.type === "area") && Boolean(w.stacked)
  let maxVal = 1
  if (isStacked) for (const total of totals) maxVal = Math.max(maxVal, total)
  else for (const s of series) for (const val of s.values) maxVal = Math.max(maxVal, Math.abs(val))
  const pieTotal = totals.reduce((a, b) => a + b, 0)
  const denom = w.type === "pie" ? Math.max(1, pieTotal) : maxVal
  const legend = series.length > 1
    ? `<div class="dash-legend">${series.map((s, i) =>
        `<span class="dash-legend-item"><span class="dash-legend-dot" style="background:${PALETTE[i % 5]}"></span>`
        + `${esc(s.label)}</span>`,
      ).join("")}</div>`
    : ""
  const fmt = { ...format, compact: true }
  const bars = categories.slice(0, MAX_SSR_BARS).map((cat, i) => barRow(
    cat,
    series.map((s) => formatDashboardValue(s.values[i] ?? 0, fmt)).join(" · "),
    series.map((s, si) => fillSpan((Math.max(0, s.values[i] ?? 0) / denom) * 100, PALETTE[si % 5]!)).join(""),
  ))
  return `${legend}<div class="dash-bars">${bars.join("")}</div>`
}

function renderWidget(
  w: DashboardWidget,
  content: DashboardContent,
  filtered: Record<string, CellValue[][]>,
  budget: RenderBudget,
): string {
  const span = defaultDashboardWidgetSpan(w)
  const card = (kicker: string, body: string, opts: { cls?: string; head?: string; foot?: string } = {}) =>
    `<section class="dash-card${opts.cls ?? ""}" style="--card-span:${span}"><div class="dash-card-head">`
    + `<p class="dash-kicker">${esc(kicker)}</p>${opts.head ?? ""}</div>`
    + `<div class="dash-card-body">${body}</div>${opts.foot ?? ""}</section>`
  if (w.type === "text") {
    return card("Takeaway", `<p class="dash-note">${esc(w.text)}</p>`, {
      head: w.title ? `<h2 class="dash-card-title">${esc(w.title)}</h2>` : "",
    })
  }
  if (!Object.hasOwn(content.datasets, w.dataset)) return ""
  const ds = content.datasets[w.dataset]!
  const rows = Object.hasOwn(filtered, w.dataset) ? filtered[w.dataset]! : ds.rows
  if (w.type === "metric") {
    const m = computeMetricWidget(w, ds, rows)
    const tone = m.positive === true ? "pos" : m.positive === false ? "neg" : "flat"
    const cg = w.changeLabel ? `<span class="dash-change">${esc(w.changeLabel)}</span>` : ""
    const sub = m.deltaText
      ? `<div><span class="dash-delta ${tone}">${esc(m.deltaText)}</span>${cg}</div>`
      : w.caption ? `<p class="dash-caption">${esc(w.caption)}</p>` : ""
    return card(w.title ?? w.value, `<div class="dash-kpi">${esc(m.formattedValue)}</div>${sub}`, { cls: " dash-metric" })
  }
  const h2 = w.title ? `<h2 class="dash-card-title">${esc(w.title)}</h2>` : ""
  const cap = w.caption ? `<p class="dash-caption">${esc(w.caption)}</p>` : ""
  return card(w.type, renderDataBody(w, ds, rows, budget), { head: `${h2}${cap}`, foot: renderProvenance(ds.sources, ds.asOf) })
}

export function renderPublicDashboardResponse(input: PublicDashboardHtmlInput): Response {
  const initFilters = initialDashboardFilters(input.content.filters)
  const filtered = filterDashboardDatasets(input.content.datasets, input.content.filters, initFilters)
  const title = esc(input.title)
  const updated = input.updatedAt ?? Object.values(input.content.datasets).find((d) => d.asOf)?.asOf
  const pill = updated
    ? `<span class="dash-pill"><span class="dash-dot" aria-hidden="true"></span>Live · ${esc(updated)}</span>`
    : `<span class="dash-pill">Alook Dashboard</span>`
  const desc = input.content.description ? `<p class="dash-desc">${esc(input.content.description)}</p>` : ""
  const headHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">`
    + `<title>${title} · Alook</title><style>${CSS}</style></head><body><main class="dash-shell">`
    + `<header class="dash-header">${pill}<h1>${title}</h1>${desc}</header><div class="dash-grid">`
  const budget: RenderBudget = {
    tableCells: MAX_SSR_TABLE_CELLS,
    htmlChars: Math.max(0, MAX_SSR_HTML_CHARS - headHtml.length - TRUNCATION_NOTE.length - 32),
    truncated: false,
  }
  const widgetHtmls: string[] = []
  for (const w of input.content.widgets) {
    const rendered = renderWidget(w, input.content, filtered, budget)
    if (!rendered) continue
    if (rendered.length > budget.htmlChars) {
      budget.truncated = true
      break
    }
    widgetHtmls.push(rendered)
    budget.htmlChars -= rendered.length
  }
  const html = `${headHtml}${widgetHtmls.join("")}</div>${budget.truncated ? TRUNCATION_NOTE : ""}</main></body></html>`
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": PUBLIC_DASHBOARD_CSP,
      ...(input.etag ? { ETag: `"${input.etag}"` } : {}),
    },
  })
}

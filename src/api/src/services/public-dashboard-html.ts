import { escapeHtmlText as esc } from "@alook/shared/doc-markdown-ast"
import {
  computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  defaultDashboardWidgetSpan, filterDashboardDatasets, formatDashboardValue,
  initialDashboardFilters, isNumericDashboardColumn, safeHttpUrl,
  type CellValue, type DashboardContent, type DashboardDataset, type DashboardSource, type DashboardWidget,
} from "@alook/shared/dashboard"

interface PublicDashboardHtmlInput {
  title: string
  content: DashboardContent
  updatedAt?: string
  etag?: string
}

const PUBLIC_DASHBOARD_CSP = [
  "default-src 'none'", "style-src 'unsafe-inline'", "img-src data:",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ")

const PALETTE = ["var(--a1)", "var(--a2)", "var(--a3)", "var(--a4)", "var(--a5)"] as const

const CSS = `
:root{color-scheme:light dark;--bg:#faf6ee;--sf:#fffdf8;--wl:#f3ecdf;--ink:#1f1a15;--mt:#5a5041;
--ln:rgba(31,26,21,.14);--ok:#15803d;--no:#b91c1c;--a1:#2d5bff;--a2:#0f766e;--a3:#d97706;--a4:#7c3aed;--a5:#db2777}
@media(prefers-color-scheme:dark){:root{--bg:#0a0b10;--sf:#141822;--wl:#10141f;--ink:#eceef4;--mt:#9aa0ad;
--ln:rgba(255,255,255,.12);--ok:#4ade80;--no:#f87171;--a1:#6d92ff;--a2:#2dd4bf;--a3:#fbbf24;--a4:#a78bfa;--a5:#f472b6}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,sans-serif}
.dash-shell{max-width:1120px;margin:0 auto;padding:28px 20px 56px}
.dash-header{margin-bottom:22px;display:flex;flex-direction:column;gap:8px}
.dash-pill,.dash-delta{display:inline-flex;align-items:center;gap:6px;border-radius:999px;
border:1px solid var(--ln);font:600 12px/1.2 ui-monospace,monospace}
.dash-pill{width:fit-content;padding:3px 10px;background:var(--sf);color:var(--mt)}
.dash-delta{padding:2px 8px}.dash-dot{width:6px;height:6px;border-radius:999px;background:var(--ok)}
h1{margin:0;font-size:clamp(1.6rem,3vw,2.1rem);line-height:1.15}.dash-desc,.dash-caption,.dash-empty{margin:0;color:var(--mt)}
.dash-caption,.dash-empty{font-size:.82rem}.dash-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px}
.dash-card{grid-column:span 12;background:var(--sf);border:1px solid var(--ln);border-radius:14px;
display:flex;flex-direction:column;overflow:hidden}.dash-card.dash-metric{grid-column:span 6}
@media(min-width:768px){.dash-card{grid-column:span var(--sp,6)}.dash-card.dash-metric{grid-column:span var(--sp,3)}}
.dash-card-head{padding:14px 18px 6px}.dash-card-body{padding:6px 18px 16px;flex:1}
.dash-card-foot{padding:9px 18px;border-top:1px solid var(--ln);background:var(--wl);
font:11px/1.4 ui-monospace,monospace;color:var(--mt);display:flex;flex-wrap:wrap;gap:6px 14px}
.dash-card-foot a{color:var(--a1);text-decoration:none}
.dash-kicker{margin:0 0 3px;font:500 11px ui-monospace,monospace;color:var(--mt);text-transform:uppercase}
.dash-card-title{margin:0;font-size:1rem;font-weight:600}
.dash-kpi{font:700 clamp(1.4rem,2.5vw,1.9rem)/1.1 ui-monospace,monospace;font-variant-numeric:tabular-nums;margin:4px 0 8px}
.dash-delta.pos{color:var(--ok)}.dash-delta.neg{color:var(--no)}.dash-delta.flat{color:var(--mt)}
.dash-change{margin-left:8px;font:12px ui-monospace,monospace;color:var(--mt)}
.dash-bars,.dash-bar-row{display:flex;flex-direction:column}.dash-bars{gap:9px}.dash-bar-row{gap:3px}
.dash-bar-top{display:flex;justify-content:space-between;gap:12px;font-size:.82rem}
.dash-bar-val{font:500 12px ui-monospace,monospace;font-variant-numeric:tabular-nums;color:var(--mt)}
.dash-track{height:8px;border-radius:999px;background:var(--wl);overflow:hidden;display:flex}.dash-fill{height:100%}
.dash-legend{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px;font-size:.78rem;color:var(--mt)}
.dash-legend-item{display:inline-flex;align-items:center;gap:5px}.dash-legend-dot{width:8px;height:8px;border-radius:2px}
.dash-table-wrap{overflow-x:auto;border:1px solid var(--ln);border-radius:10px}
table{width:100%;border-collapse:collapse;font-size:.82rem;font-variant-numeric:tabular-nums}
th,td{padding:7px 10px;text-align:left;border-bottom:1px solid var(--ln)}tbody tr:last-child td{border-bottom:0}
th{background:var(--wl);font:600 11px ui-monospace,monospace;color:var(--mt)}
.dash-num{text-align:right;font-family:ui-monospace,monospace}.dash-note{margin:0;white-space:pre-wrap}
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

function renderDataBody(w: DataWidget, ds: DashboardDataset, rows: readonly CellValue[][]): string {
  if (w.type === "progress") {
    const { items } = computeProgressWidget(w, ds, rows)
    if (!items.length) return `<p class="dash-empty">No targets</p>`
    return `<div class="dash-bars">${items.map((it) =>
      barRow(it.label, `${it.formattedValue} / ${it.formattedTarget}`, fillSpan(it.ratio * 100, "var(--a1)")),
    ).join("")}</div>`
  }
  if (w.type === "table") {
    const { columns, rows: tableRows } = computeTableWidget(w, ds, rows)
    if (!columns.length) return `<p class="dash-empty">No columns</p>`
    const head = columns
      .map((c) => `<th${isNumericDashboardColumn(c.type) ? ' class="dash-num"' : ""}>${esc(c.label)}</th>`)
      .join("")
    const body = tableRows.length
      ? tableRows.map((row) => `<tr>${columns.map((c) => {
          const v = formatDashboardValue(row[c.index], { format: c.type, currency: c.currency, unit: c.unit })
          return `<td${isNumericDashboardColumn(c.type) ? ' class="dash-num"' : ""}>${esc(v)}</td>`
        }).join("")}</tr>`).join("")
      : `<tr><td colspan="${columns.length}">No matching rows</td></tr>`
    return `<div class="dash-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
  }
  const { categories, series, format } = computeChartWidget(w, ds, rows)
  if (!categories.length || !series.length) return `<p class="dash-empty">No data available</p>`
  const totals = categories.map((_, i) => series.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0))
  const isStacked = (w.type === "bar" || w.type === "area") && Boolean(w.stacked)
  let maxVal = 1
  if (isStacked) {
    for (const total of totals) if (total > maxVal) maxVal = total
  } else {
    for (const s of series) for (const val of s.values) if (Math.abs(val) > maxVal) maxVal = Math.abs(val)
  }
  let pieTotal = 0
  for (const total of totals) pieTotal += total
  const denom = w.type === "pie" ? Math.max(1, pieTotal) : maxVal
  const legend = series.length > 1
    ? `<div class="dash-legend">${series.map((s, i) =>
        `<span class="dash-legend-item"><span class="dash-legend-dot"`
        + ` style="background:${PALETTE[i % 5]}"></span>${esc(s.label)}</span>`,
      ).join("")}</div>`
    : ""
  const fmt = { ...format, compact: true }
  const bars = categories.slice(0, 24).map((cat, i) => barRow(
    cat,
    series.map((s) => formatDashboardValue(s.values[i] ?? 0, fmt)).join(" · "),
    series.map((s, si) => fillSpan((Math.max(0, s.values[i] ?? 0) / denom) * 100, PALETTE[si % 5]!)).join(""),
  ))
  return `${legend}<div class="dash-bars">${bars.join("")}</div>`
}

function renderWidget(w: DashboardWidget, content: DashboardContent, filtered: Record<string, CellValue[][]>): string {
  const span = defaultDashboardWidgetSpan(w)
  const card = (kicker: string, body: string, opts: { cls?: string; head?: string; foot?: string } = {}) =>
    `<section class="dash-card${opts.cls ?? ""}" style="--sp:${span}"><div class="dash-card-head">`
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
    const cg = m.changeLabel ? `<span class="dash-change">${esc(m.changeLabel)}</span>` : ""
    const sub = m.deltaText
      ? `<div><span class="dash-delta ${tone}">${esc(m.deltaText)}</span>${cg}</div>`
      : w.caption ? `<p class="dash-caption">${esc(w.caption)}</p>` : ""
    return card(w.title ?? w.value, `<div class="dash-kpi">${esc(m.formattedValue)}</div>${sub}`, { cls: " dash-metric" })
  }
  const h2 = w.title ? `<h2 class="dash-card-title">${esc(w.title)}</h2>` : ""
  const cap = w.caption ? `<p class="dash-caption">${esc(w.caption)}</p>` : ""
  return card(w.type, renderDataBody(w, ds, rows), { head: `${h2}${cap}`, foot: renderProvenance(ds.sources, ds.asOf) })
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
  const widgets = input.content.widgets.map((w) => renderWidget(w, input.content, filtered)).join("")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">`
    + `<title>${title} · Alook</title><style>${CSS}</style></head><body><main class="dash-shell">`
    + `<header class="dash-header">${pill}<h1>${title}</h1>${desc}</header>`
    + `<div class="dash-grid">${widgets}</div></main></body></html>`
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

import { escapeHtmlText as esc } from "@alook/shared/doc-markdown-ast"
import {
  computeChartWidget, computeMetricWidget, computeProgressWidget, computeTableWidget,
  filterDashboardRows, formatDashboardValue, initialDashboardFilters,
  type CellValue, type DashboardContent, type DashboardDataset, type DashboardSource, type DashboardWidget,
} from "@alook/shared/dashboard"

export interface ApiPublicDashboardHtmlInput {
  title: string
  content: DashboardContent
  updatedAt?: string
  etag?: string
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'"
const PALETTE = ["var(--a1)", "var(--a2)", "var(--a3)", "var(--a4)", "var(--a5)"] as const
const CSS = [
  ":root{color-scheme:light dark;--bg:#faf6ee;--sf:#fffdf8;--wl:#f3ecdf;--ink:#1f1a15;--mt:#5a5041;",
  "--ln:rgba(31,26,21,.14);--a1:#2d5bff;--a2:#0f766e;--a3:#d97706;--a4:#7c3aed;--a5:#db2777;--ok:#15803d;--no:#b91c1c}",
  "@media(prefers-color-scheme:dark){:root{--bg:#0a0b10;--sf:#141822;--wl:#10141f;--ink:#eceef4;--mt:#9aa0ad;",
  "--ln:rgba(255,255,255,.12);--a1:#6d92ff;--a2:#2dd4bf;--a3:#fbbf24;",
  "--a4:#a78bfa;--a5:#f472b6;--ok:#4ade80;--no:#f87171}}",
  "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,sans-serif}",
  ".sh{max-width:1120px;margin:0 auto;padding:28px 20px 56px}",
  ".hd{margin-bottom:22px;display:flex;flex-direction:column;gap:8px}",
  ".pl,.dl{display:inline-flex;align-items:center;gap:6px;border-radius:999px;border:1px solid var(--ln);",
  "font:600 12px/1.2 ui-monospace,monospace}",
  ".pl{width:fit-content;padding:3px 10px;background:var(--sf);color:var(--mt)}",
  ".dl{padding:2px 8px}.dt{width:6px;height:6px;border-radius:999px;background:var(--ok)}",
  "h1{margin:0;font-size:clamp(1.6rem,3vw,2.1rem);line-height:1.15}.ds,.cc,.em{margin:0;color:var(--mt)}",
  ".cc,.em{font-size:.82rem}.gr{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px}",
  ".cd{grid-column:span 12;background:var(--sf);border:1px solid var(--ln);border-radius:14px;",
  "display:flex;flex-direction:column;overflow:hidden}.cd.wm{grid-column:span 6}",
  "@media(min-width:768px){.cd{grid-column:span var(--sp,6)}.cd.wm{grid-column:span var(--sp,3)}}",
  ".ch{padding:14px 18px 6px}.cb{padding:6px 18px 16px;flex:1}.cf{padding:9px 18px;border-top:1px solid var(--ln);",
  "background:var(--wl);font:11px/1.4 ui-monospace,monospace;color:var(--mt);display:flex;flex-wrap:wrap;gap:6px 14px}",
  ".cf a{color:var(--a1);text-decoration:none}.kk{margin:0 0 3px;font:500 11px ui-monospace,monospace;",
  "color:var(--mt);text-transform:uppercase}.ct{margin:0;font-size:1rem;font-weight:600}",
  ".kp{font:700 clamp(1.4rem,2.5vw,1.9rem)/1.1 ui-monospace,monospace;",
  "font-variant-numeric:tabular-nums;margin:4px 0 8px}",
  ".dl.pos{color:var(--ok)}.dl.neg{color:var(--no)}.dl.flat{color:var(--mt)}",
  ".cg{margin-left:8px;font:12px ui-monospace,monospace;color:var(--mt)}.bs,.br{display:flex;flex-direction:column}",
  ".bs{gap:9px}.br{gap:3px}.bt{display:flex;justify-content:space-between;gap:12px;font-size:.82rem}",
  ".bv{font:500 12px ui-monospace,monospace;font-variant-numeric:tabular-nums;color:var(--mt)}",
  ".tr{height:8px;border-radius:999px;background:var(--wl);overflow:hidden;display:flex}.fl{height:100%}",
  ".lg{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px;font-size:.78rem;color:var(--mt)}",
  ".li{display:inline-flex;align-items:center;gap:5px}.ld{width:8px;height:8px;border-radius:2px}",
  ".tw{overflow-x:auto;border:1px solid var(--ln);border-radius:10px}",
  "table{width:100%;border-collapse:collapse;font-size:.82rem;font-variant-numeric:tabular-nums}",
  "th,td{padding:7px 10px;text-align:left;border-bottom:1px solid var(--ln)}tbody tr:last-child td{border-bottom:0}",
  "th{background:var(--wl);font:600 11px ui-monospace,monospace;color:var(--mt)}",
  ".nm{text-align:right;font-family:ui-monospace,monospace}.nt{margin:0;white-space:pre-wrap}",
].join("")

const safeUrl = (raw?: string): string | null => {
  if (!raw) return null
  try {
    const u = new URL(raw)
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null
  } catch {
    return null
  }
}
const isNum = (t?: string) => t === "number" || t === "currency" || t === "percent"
const spanOf = (w: DashboardWidget) =>
  w.span ?? (w.type === "metric" ? 3 : w.type === "table" || w.type === "text" ? 12 : 6)
const fillSpan = (pct: number, bg: string) =>
  `<span class="fl" style="width:${Math.min(100, Math.max(0, pct)).toFixed(1)}%;background:${bg}"></span>`
const barRow = (label: string, value: string, track: string) =>
  `<div class="br"><div class="bt"><span>${esc(label)}</span><span class="bv">${esc(value)}</span></div>`
  + `<div class="tr">${track}</div></div>`

function renderProvenance(sources?: readonly DashboardSource[], asOf?: string): string {
  if (!sources?.length && !asOf) return ""
  const parts = asOf ? [`<span>As of ${esc(asOf)}</span>`] : []
  if (sources?.length) {
    const links = sources.map((s) => {
      const href = safeUrl(s.url)
      return href
        ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(s.label)}</a>`
        : `<span>${esc(s.label)}</span>`
    })
    parts.push(`<span>Sources: ${links.join(", ")}</span>`)
  }
  return `<footer class="cf">${parts.join("")}</footer>`
}

type DataWidget = Exclude<DashboardWidget, { type: "metric" | "text" }>

function renderDataBody(w: DataWidget, ds: DashboardDataset, rows: readonly CellValue[][]): string {
  if (w.type === "progress") {
    const { items } = computeProgressWidget(w, ds, rows)
    if (!items.length) return `<p class="em">No targets</p>`
    return `<div class="bs">${items.map((it) =>
      barRow(it.label, `${it.formattedValue} / ${it.formattedTarget}`, fillSpan(it.ratio * 100, "var(--a1)")),
    ).join("")}</div>`
  }
  if (w.type === "table") {
    const { columns, rows: tableRows } = computeTableWidget(w, ds, rows)
    if (!columns.length) return `<p class="em">No columns</p>`
    const head = columns.map((c) => `<th${isNum(c.type) ? ' class="nm"' : ""}>${esc(c.label)}</th>`).join("")
    const body = tableRows.length
      ? tableRows.map((r) => `<tr>${columns.map((c) => {
          const v = formatDashboardValue(r[c.index], { format: c.type, currency: c.currency, unit: c.unit })
          return `<td${isNum(c.type) ? ' class="nm"' : ""}>${esc(v)}</td>`
        }).join("")}</tr>`).join("")
      : `<tr><td colspan="${columns.length}">No matching rows</td></tr>`
    return `<div class="tw"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
  }
  const { categories, series, format } = computeChartWidget(w, ds, rows)
  if (!categories.length || !series.length) return `<p class="em">No data available</p>`
  const totals = categories.map((_, i) => series.reduce((a, s) => a + Math.max(0, s.values[i] ?? 0), 0))
  const maxVal = Math.max(1, ...(w.stacked ? totals : series.flatMap((s) => s.values.map(Math.abs))))
  const denom = w.type === "pie" ? Math.max(1, totals.reduce((a, b) => a + b, 0)) : maxVal
  const legend = series.length > 1
    ? `<div class="lg">${series.map((s, i) =>
        `<span class="li"><span class="ld" style="background:${PALETTE[i % 5]}"></span>${esc(s.label)}</span>`,
      ).join("")}</div>`
    : ""
  const fmt = { ...format, compact: true }
  const bars = categories.slice(0, 24).map((cat, i) => barRow(
    cat,
    series.map((s) => formatDashboardValue(s.values[i] ?? 0, fmt)).join(" · "),
    series.map((s, si) => fillSpan((Math.max(0, s.values[i] ?? 0) / denom) * 100, PALETTE[si % 5]!)).join(""),
  ))
  return `${legend}<div class="bs">${bars.join("")}</div>`
}

function renderWidget(
  w: DashboardWidget,
  content: DashboardContent,
  filtered: Record<string, CellValue[][]>,
): string {
  const card = (kicker: string, body: string, opts: { cls?: string; head?: string; foot?: string } = {}) =>
    `<section class="cd${opts.cls ?? ""}" style="--sp:${spanOf(w)}"><div class="ch">`
    + `<p class="kk">${esc(kicker)}</p>${opts.head ?? ""}</div>`
    + `<div class="cb">${body}</div>${opts.foot ?? ""}</section>`
  if (w.type === "text") {
    return card("Takeaway", `<p class="nt">${esc(w.text)}</p>`, {
      head: w.title ? `<h2 class="ct">${esc(w.title)}</h2>` : "",
    })
  }
  const ds = content.datasets[w.dataset]
  if (!ds) return ""
  const rows = filtered[w.dataset] ?? ds.rows
  if (w.type === "metric") {
    const m = computeMetricWidget(w, ds, rows)
    const tone = m.positive === true ? "pos" : m.positive === false ? "neg" : "flat"
    const cg = m.changeLabel ? `<span class="cg">${esc(m.changeLabel)}</span>` : ""
    const sub = m.deltaText
      ? `<div><span class="dl ${tone}">${esc(m.deltaText)}</span>${cg}</div>`
      : w.caption ? `<p class="cc">${esc(w.caption)}</p>` : ""
    return card(w.title ?? w.value, `<div class="kp">${esc(m.formattedValue)}</div>${sub}`, { cls: " wm" })
  }
  const h2 = w.title ? `<h2 class="ct">${esc(w.title)}</h2>` : ""
  const cap = w.caption ? `<p class="cc">${esc(w.caption)}</p>` : ""
  return card(w.type, renderDataBody(w, ds, rows), { head: `${h2}${cap}`, foot: renderProvenance(ds.sources, ds.asOf) })
}

export function renderPublicDashboardResponse(input: ApiPublicDashboardHtmlInput): Response {
  const initFilters = initialDashboardFilters(input.content.filters)
  const filtered = Object.fromEntries(
    Object.entries(input.content.datasets).map(([k, ds]) => [
      k,
      filterDashboardRows(ds, input.content.filters, initFilters),
    ]),
  )
  const title = esc(input.title)
  const updated = input.updatedAt ?? Object.values(input.content.datasets).find((d) => d.asOf)?.asOf
  const pill = updated
    ? `<span class="pl"><span class="dt" aria-hidden="true"></span>Live · ${esc(updated)}</span>`
    : `<span class="pl">Alook Dashboard</span>`
  const desc = input.content.description ? `<p class="ds">${esc(input.content.description)}</p>` : ""
  const widgets = input.content.widgets.map((w) => renderWidget(w, input.content, filtered)).join("")
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">`
    + `<title>${title} · Alook</title><style>${CSS}</style></head><body><main class="sh">`
    + `<header class="hd">${pill}<h1>${title}</h1>${desc}</header>`
    + `<div class="gr">${widgets}</div></main></body></html>`
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": CSP,
      ...(input.etag ? { ETag: `"${input.etag}"` } : {}),
    },
  })
}

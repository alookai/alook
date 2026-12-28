import { z } from "zod";
import { ALOOK_DOC_EXCERPT_MAX_CHARS } from "./page";

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const LIM = { ds: 20, cols: 50, rows: 5_000, widgets: 40, filters: 12, series: 20, cats: 200, opts: 200, tbl: 50 } as const;
const COLLATOR = new Intl.Collator("en-US");
export const DASHBOARD_FILTER_ALL = "\u0000__all__";

const str = (max: number) => z.string().trim().min(1).max(max);
const safeKey = str(64).refine((k) => !FORBIDDEN.has(k), { error: "Forbidden key" });
const labelStr = str(160);
const ccy = z.string().trim().regex(/^[A-Za-z]{3}$/, "Currency must be a 3-letter ISO code")
  .transform((c) => c.toUpperCase()).optional();
const ColType = z.enum(["text", "number", "currency", "percent", "boolean"]);
const SpanSchema = z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(12)]);
const CellSchema = z.union([z.string().max(1_000), z.number(), z.boolean(), z.null()]);
export type CellValue = z.infer<typeof CellSchema>;

function checkUnique(ctx: z.RefinementCtx, items: readonly string[], path: (string | number)[], label: string, field?: string) {
  const seen = new Set<string>();
  for (const [i, value] of items.entries()) {
    if (seen.has(value)) {
      ctx.addIssue({ code: "custom", path: field ? [...path, i, field] : [...path, i], message: `Duplicate ${label} "${value}"` });
      return;
    }
    seen.add(value);
  }
}

const DatasetSchema = z.strictObject({
  columns: z.array(z.strictObject({
    key: safeKey, label: labelStr, type: ColType.optional(), currency: ccy, unit: str(24).optional(),
  })).min(1).max(LIM.cols),
  rows: z.array(z.array(CellSchema).max(LIM.cols)).max(LIM.rows),
  asOf: str(100).optional(),
}).superRefine((ds, ctx) => checkUnique(ctx, ds.columns.map((c) => c.key), ["columns"], "column key", "key"));

const FilterSchema = z.strictObject({
  id: safeKey, label: labelStr, type: z.enum(["select", "search"]).optional(), field: safeKey.optional(),
}).superRefine((f, ctx) => {
  if (f.type !== "search" && !f.field) ctx.addIssue({ code: "custom", path: ["field"], message: 'Select filter requires "field"' });
});

export type DashboardDataset = z.infer<typeof DatasetSchema>;
type DashboardColumn = DashboardDataset["columns"][number];
export type DashboardSpan = z.infer<typeof SpanSchema>;

const baseW = { id: safeKey, title: labelStr.optional(), caption: str(300).optional(), span: SpanSchema.optional() };
const dsW = { ...baseW, dataset: safeKey, aggregate: z.enum(["sum", "avg", "count"]).optional() };

const WidgetSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...dsW, type: z.literal("metric"), value: safeKey, compareBy: safeKey.optional(),
    changeLabel: labelStr.optional(), higherIsBetter: z.boolean().optional(),
  }),
  z.strictObject({
    ...dsW, type: z.enum(["bar", "area", "line", "pie"]),
    x: safeKey, y: z.array(safeKey).min(1).max(LIM.series), seriesBy: safeKey.optional(), stacked: z.boolean().optional(),
  }),
  z.strictObject({ ...dsW, type: z.literal("progress"), x: safeKey, value: safeKey, target: safeKey }),
  z.strictObject({
    ...baseW, type: z.literal("table"), dataset: safeKey, columns: z.array(safeKey).max(LIM.cols).optional(),
    sortBy: z.strictObject({ key: safeKey, direction: z.enum(["asc", "desc"]).optional() }).optional(),
  }),
  z.strictObject({ ...baseW, type: z.literal("text"), text: str(8_000) }),
]);
export type DashboardWidget = z.infer<typeof WidgetSchema>;

const ContentSchema = z.strictObject({
  description: str(1_000).optional(),
  datasets: z.record(safeKey, DatasetSchema),
  filters: z.array(FilterSchema).max(LIM.filters).optional(),
  widgets: z.array(WidgetSchema).min(1).max(LIM.widgets),
}).superRefine((data, ctx) => {
  if (Object.keys(data.datasets).length > LIM.ds) {
    ctx.addIssue({ code: "custom", path: ["datasets"], message: `At most ${LIM.ds} datasets are allowed` });
  }
  checkUnique(ctx, (data.filters ?? []).map((f) => f.id), ["filters"], "filter id", "id");
  checkUnique(ctx, data.widgets.map((w) => w.id), ["widgets"], "widget id", "id");
  for (const [i, w] of data.widgets.entries()) {
    if ("dataset" in w && !Object.hasOwn(data.datasets, w.dataset)) {
      ctx.addIssue({ code: "custom", path: ["widgets", i, "dataset"], message: `Unknown dataset "${w.dataset}"` });
    }
    if ("y" in w) checkUnique(ctx, w.y, ["widgets", i, "y"], "chart y key");
    if (w.type === "table" && w.columns) checkUnique(ctx, w.columns, ["widgets", i, "columns"], "table column");
  }
});

export type DashboardContent = z.infer<typeof ContentSchema>;
export type DashboardMetricWidget = Extract<DashboardWidget, { type: "metric" }>;
export type DashboardChartWidget = Extract<DashboardWidget, { type: "bar" | "line" | "area" | "pie" }>;
export type DashboardTableWidget = Extract<DashboardWidget, { type: "table" }>;

export const isNumericDashboardColumn = (type?: string) => type === "number" || type === "currency" || type === "percent";
export const defaultDashboardWidgetSpan = (w: DashboardWidget): DashboardSpan =>
  w.span ?? (w.type === "metric" ? 3 : w.type === "table" || w.type === "text" ? 12 : 6);

const DASHBOARD_UPDATED_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
});
const MAX_DASHBOARD_NUMBER_FORMATTERS = 64;
const dashboardNumberFormatters = new Map<string, Intl.NumberFormat>();

function getDashboardNumberFormatter(
  currency: string | undefined,
  useCompact: boolean,
  maxFrac: number,
): Intl.NumberFormat {
  const key = `${currency === undefined ? "-" : `c:${currency}`}|${useCompact ? 1 : 0}|${maxFrac}`;
  const cached = dashboardNumberFormatters.get(key);
  if (cached) {
    dashboardNumberFormatters.delete(key);
    dashboardNumberFormatters.set(key, cached);
    return cached;
  }
  const formatter = new Intl.NumberFormat("en-US", {
    ...(currency !== undefined ? { style: "currency" as const, currency } : {}),
    notation: useCompact ? "compact" : "standard",
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFrac,
  });
  if (dashboardNumberFormatters.size >= MAX_DASHBOARD_NUMBER_FORMATTERS) {
    const oldest = dashboardNumberFormatters.keys().next().value;
    if (oldest !== undefined) dashboardNumberFormatters.delete(oldest);
  }
  dashboardNumberFormatters.set(key, formatter);
  return formatter;
}

export function formatDashboardUpdated(updatedAt?: string | null): string | undefined {
  if (!updatedAt) return undefined;
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return updatedAt;
  return `${DASHBOARD_UPDATED_FMT.format(new Date(ms))} UTC`;
}

export function parseDashboardContent(raw: string): { ok: true; data: DashboardContent } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Dashboard file is not valid JSON." };
  }
  const ds = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>).datasets : null;
  const bad = ds && typeof ds === "object" && !Array.isArray(ds) ? Object.keys(ds).find((k) => FORBIDDEN.has(k.trim())) : undefined;
  if (bad) return { ok: false, error: `datasets.${bad.trim()}: Forbidden dataset key "${bad.trim()}"` };
  const parsed = ContentSchema.safeParse(json);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  return { ok: false, error: `${issue?.path?.length ? `${issue.path.join(".")}: ` : ""}${issue?.message ?? "Invalid dashboard schema."}` };
}

const colIdx = (ds: DashboardDataset, key: string) => ds.columns.findIndex((c) => c.key === key);

function aggCol(rows: readonly CellValue[][], idx: number, agg: "sum" | "avg" | "count" = "sum"): number {
  let count = 0;
  let sum = 0;
  for (const row of rows) {
    const v = row[idx];
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    if (Number.isFinite(n)) {
      count += 1;
      sum += n;
    }
  }
  return !count ? 0 : agg === "count" ? count : agg === "avg" ? sum / count : sum;
}

function groupRows(rows: readonly CellValue[][], idx: number): Map<string, CellValue[][]> {
  const map = new Map<string, CellValue[][]>();
  for (const row of rows) {
    const k = String(row[idx] ?? "");
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

export function formatDashboardValue(value: CellValue | undefined, col?: Partial<DashboardColumn>, compact = false): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value !== "number" || !Number.isFinite(value)) return typeof value === "number" ? "—" : String(value);
  const n = Object.is(value, -0) ? 0 : value;
  if (col?.type === "percent") return `${n.toFixed(1)}%`;
  const useCompact = Boolean(compact && Math.abs(n) >= 10_000);
  const maxFrac = useCompact ? 1 : (n === 0 || Number.isInteger(n) || Math.abs(n) >= 100 ? 0 : 1);
  const currency = col?.type === "currency" ? (col.currency ?? "USD") : undefined;
  let out: string;
  try {
    out = getDashboardNumberFormatter(currency, useCompact, maxFrac).format(n);
  } catch {
    out = n.toFixed(maxFrac);
  }
  if (!col?.unit) return out;
  const sep = /^[\s%°'"′″‰℃℉/×]|^x$/i.test(col.unit) ? "" : "\u00A0";
  return `${out}${sep}${col.unit}`;
}

export function getDashboardFilterOptions(datasets: Record<string, DashboardDataset>, field: string): string[] {
  const set = new Set<string>();
  for (const ds of Object.values(datasets)) {
    const idx = colIdx(ds, field);
    if (idx < 0) continue;
    for (const row of ds.rows) {
      if (row[idx] !== null && row[idx] !== undefined && String(row[idx]).trim()) set.add(String(row[idx]));
    }
  }
  return [...set].sort((a, b) => COLLATOR.compare(a, b)).slice(0, LIM.opts);
}

export function filterDashboardDatasets(
  datasets: Record<string, DashboardDataset>,
  filters: DashboardContent["filters"],
  state: Record<string, string>,
): Record<string, CellValue[][]> {
  return Object.fromEntries(Object.entries(datasets).map(([k, ds]) => {
    const active = (filters ?? []).flatMap((f) => {
      const raw = Object.hasOwn(state, f.id) ? state[f.id]! : "";
      if (f.type === "search") return raw.trim() ? [{ search: true, val: raw.trim().toLowerCase(), idx: -1 }] : [];
      const idx = f.field && raw && raw !== DASHBOARD_FILTER_ALL ? colIdx(ds, f.field) : -1;
      return idx >= 0 ? [{ search: false, val: raw, idx }] : [];
    });
    const rows = !active.length
      ? ds.rows
      : ds.rows.filter((row) => active.every(({ search, val, idx }) =>
        search ? row.some((c) => c !== null && String(c).toLowerCase().includes(val)) : String(row[idx] ?? "") === val,
      ));
    return [k, rows];
  }));
}

export function computeMetricWidget(w: DashboardMetricWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const vIdx = colIdx(ds, w.value);
  const col = ds.columns[vIdx];
  const agg = w.aggregate ?? "sum";
  const cIdx = w.compareBy ? colIdx(ds, w.compareBy) : -1;
  const groups = cIdx >= 0 ? [...groupRows(rows, cIdx).values()] : [];
  const prev = groups.length >= 2 ? aggCol(groups[groups.length - 2]!, vIdx, agg) : null;
  const value = aggCol(groups.length ? groups[groups.length - 1]! : rows, vIdx, agg);
  const delta = prev !== null && Number.isFinite(value - prev) ? value - prev : null;
  const pct = delta !== null && prev && Number.isFinite((delta / Math.abs(prev)) * 100) ? (delta / Math.abs(prev)) * 100 : null;
  const direction: "up" | "down" | "flat" = delta === null || Math.abs(delta) < 1e-9 ? "flat" : delta > 0 ? "up" : "down";
  const positive = direction === "flat" ? undefined : (w.higherIsBetter ?? true) ? direction === "up" : direction === "down";
  const sign = delta !== null && delta > 0 ? "+" : "";
  const deltaText = delta === null ? null : col?.type === "percent"
    ? `${sign}${delta.toFixed(1)}pp`
    : pct !== null ? `${sign}${pct.toFixed(1)}%` : `${sign}${formatDashboardValue(delta, col, true)}`;
  return { formattedValue: formatDashboardValue(value, col, true), deltaText, direction, positive };
}

export function computeChartWidget(w: DashboardChartWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const [xIdx, y0Idx, agg] = [colIdx(ds, w.x), colIdx(ds, w.y[0]!), w.aggregate ?? "sum"];
  const byX = groupRows(rows, xIdx);
  const categories = [...byX.keys()].slice(0, LIM.cats);
  const series = w.seriesBy
    ? [...groupRows(rows, colIdx(ds, w.seriesBy)).entries()].slice(0, LIM.series).map(([label, sRows]) => {
      const sByX = groupRows(sRows, xIdx);
      return { label, values: categories.map((c) => aggCol(sByX.get(c) ?? [], y0Idx, agg)) };
    })
    : w.y.slice(0, LIM.series).map((yKey) => {
      const yIdx = colIdx(ds, yKey);
      return { label: ds.columns[yIdx]?.label ?? yKey, values: categories.map((c) => aggCol(byX.get(c) ?? [], yIdx, agg)) };
    });
  return { categories, series, col: ds.columns[y0Idx] };
}
export type ComputedChartData = ReturnType<typeof computeChartWidget>;

export function computeProgressWidget(
  w: Extract<DashboardWidget, { type: "progress" }>,
  ds: DashboardDataset,
  rows: readonly CellValue[][],
) {
  const [xIdx, vIdx, tIdx, agg] = [colIdx(ds, w.x), colIdx(ds, w.value), colIdx(ds, w.target), w.aggregate ?? "sum"];
  const col = ds.columns[vIdx];
  return [...groupRows(rows, xIdx).entries()].slice(0, LIM.cats).map(([label, grp]) => {
    const [val, tgt] = [aggCol(grp, vIdx, agg), aggCol(grp, tIdx, agg)];
    const ratio = Number.isFinite(val) && Number.isFinite(tgt) && tgt > 0 && Number.isFinite(val / tgt)
      ? Math.min(Math.max(val / tgt, 0), 1.5) : 0;
    return { label, ratio, formattedValue: formatDashboardValue(val, col, true), formattedTarget: formatDashboardValue(tgt, col, true) };
  });
}

export function computeTableWidget(
  w: DashboardTableWidget,
  ds: DashboardDataset,
  rows: readonly CellValue[][],
  sortOverride?: { key: string; direction: "asc" | "desc" } | null,
) {
  const columns = [...new Set(w.columns?.length ? w.columns : ds.columns.map((c) => c.key))]
    .map((k) => ({ ...ds.columns[colIdx(ds, k)]!, index: colIdx(ds, k) })).filter((c) => c.index >= 0);
  const sort = sortOverride ?? (w.sortBy ? { key: w.sortBy.key, direction: w.sortBy.direction ?? "desc" } : null);
  const sIdx = sort ? colIdx(ds, sort.key) : -1;
  const sorted = [...rows];
  if (sort && sIdx >= 0) {
    const dir = sort.direction === "asc" ? 1 : -1;
    sorted.sort((a, b) => {
      const [av, bv] = [a[sIdx], b[sIdx]];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return (typeof av === "number" && typeof bv === "number" ? av - bv : COLLATOR.compare(String(av), String(bv))) * dir;
    });
  }
  return { columns, rows: sorted.slice(0, LIM.tbl) };
}

const GLYPHS: Record<string, ["up" | "down" | "flat", boolean | undefined]> = {
  "▲": ["up", true], "△": ["up", false], "▽": ["down", true], "▼": ["down", false], "•": ["flat", undefined],
};

export function encodeDashboardCardExcerpt(content: DashboardContent, maxChars = ALOOK_DOC_EXCERPT_MAX_CHARS): string | undefined {
  const parts: string[] = [];
  for (const w of content.widgets.filter((x): x is DashboardMetricWidget => x.type === "metric").slice(0, 4)) {
    if (!Object.hasOwn(content.datasets, w.dataset)) continue;
    const m = computeMetricWidget(w, content.datasets[w.dataset]!, content.datasets[w.dataset]!.rows);
    const g = m.direction === "up" ? (m.positive === false ? "△" : "▲")
      : m.direction === "down" ? (m.positive === true ? "▽" : "▼") : "•";
    const lbl = (w.title ?? w.value).replace(/[·:]/g, " ").trim().slice(0, 24);
    const seg = `${lbl}: ${m.formattedValue}${m.deltaText ? ` ${g}${m.deltaText}` : ""}`;
    if ((parts.length ? `${parts.join(" · ")} · ${seg}` : seg).length > maxChars) break;
    parts.push(seg);
  }
  if (parts.length) return parts.join(" · ");
  const fb = content.description?.trim();
  return !fb ? undefined : fb.length <= maxChars ? fb : `${fb.slice(0, maxChars - 1).trimEnd()}…`;
}

type CardKpi = {
  label: string; formattedValue: string; deltaText?: string; deltaDirection?: "up" | "down" | "flat"; positive?: boolean;
};

export function parseDashboardCardExcerpt(excerpt?: string): CardKpi[] {
  if (!excerpt) return [];
  const items: CardKpi[] = [];
  for (const raw of excerpt.split(" · ")) {
    const colon = raw.indexOf(":");
    if (colon <= 0) continue;
    const [label, rest] = [raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()];
    if (!label || !rest) continue;
    const sp = rest.lastIndexOf(" ");
    const tail = sp > 0 ? rest.slice(sp + 1) : "";
    const meta = tail.length > 1 ? GLYPHS[tail[0]!] : undefined;
    items.push(meta
      ? { label, formattedValue: rest.slice(0, sp).trim(), deltaText: tail.slice(1), deltaDirection: meta[0], positive: meta[1] }
      : { label, formattedValue: rest });
    if (items.length === 4) break;
  }
  return items;
}

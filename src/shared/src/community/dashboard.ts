import { z } from "zod";
import { ALOOK_DOC_EXCERPT_MAX_CHARS } from "./page";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LIMITS = {
  datasets: 20, cols: 50, rows: 5_000, widgets: 40, filters: 12,
  sources: 20, series: 20, categories: 200, filterOptions: 200, tableMaxRows: 100,
} as const;
const TABLE_COLLATOR = new Intl.Collator("en-US");

export const DASHBOARD_FILTER_ALL = "\u0000__all__";

export function safeHttpUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

const str = (max: number) => z.string().trim().min(1).max(max);
const safeKey = str(64).refine((k) => !FORBIDDEN_KEYS.has(k), { error: "Forbidden key" });
const labelStr = str(160);
const ccy = z.string().trim().regex(/^[A-Za-z]{3}$/, "Currency must be a 3-letter ISO code").transform((c) => c.toUpperCase()).optional();
const httpUrl = str(2_048).refine((raw) => safeHttpUrl(raw) !== null, { error: "URL must use http or https" });
const ColType = z.enum(["text", "number", "currency", "percent", "boolean"]);
const AggType = z.enum(["sum", "avg", "count"]);
const SpanSchema = z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(12)]);
const CellValueSchema = z.union([z.string().max(1_000), z.number(), z.boolean(), z.null()]);
export type CellValue = z.infer<typeof CellValueSchema>;

function findDuplicate(items: readonly string[]): { index: number; value: string } | null {
  const seen = new Set<string>();
  for (const [index, value] of items.entries()) {
    if (seen.has(value)) return { index, value };
    seen.add(value);
  }
  return null;
}

const DashboardDatasetSchema = z.strictObject({
  columns: z.array(z.strictObject({
    key: safeKey, label: labelStr, type: ColType.optional(), currency: ccy,
    decimals: z.number().int().min(0).max(4).optional(), unit: str(24).optional(),
  })).min(1).max(LIMITS.cols),
  rows: z.array(z.array(CellValueSchema).max(LIMITS.cols)).max(LIMITS.rows),
  sources: z.array(z.strictObject({ label: labelStr, url: httpUrl.optional() })).max(LIMITS.sources).optional(),
  asOf: str(100).optional(),
}).superRefine((ds, ctx) => {
  const dup = findDuplicate(ds.columns.map((c) => c.key));
  if (dup) ctx.addIssue({ code: "custom", path: ["columns", dup.index, "key"], message: `Duplicate column key "${dup.value}"` });
});

const DashboardFilterSchema = z.strictObject({
  id: safeKey, label: labelStr, type: z.enum(["select", "search"]).optional(),
  field: safeKey.optional(), default: z.string().max(160).optional(),
}).superRefine((f, ctx) => {
  if (f.type !== "search" && !f.field) ctx.addIssue({ code: "custom", path: ["field"], message: 'Select filter requires "field"' });
});

export type DashboardDataset = z.infer<typeof DashboardDatasetSchema>;
type DashboardColumn = DashboardDataset["columns"][number];
export type DashboardSource = NonNullable<DashboardDataset["sources"]>[number];
type DashboardFilter = z.infer<typeof DashboardFilterSchema>;
export type DashboardSpan = z.infer<typeof SpanSchema>;

const baseW = { id: safeKey, title: labelStr.optional(), caption: str(300).optional(), span: SpanSchema.optional() };
const dsW = { ...baseW, dataset: safeKey, aggregate: AggType.optional() };

const DashboardWidgetSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...dsW, type: z.literal("metric"), value: safeKey, compareBy: safeKey.optional(),
    changeLabel: labelStr.optional(), higherIsBetter: z.boolean().optional(),
  }),
  z.strictObject({
    ...dsW, type: z.enum(["bar", "area", "line", "pie"]),
    x: safeKey, y: z.array(safeKey).min(1).max(LIMITS.series), seriesBy: safeKey.optional(), stacked: z.boolean().optional(),
  }),
  z.strictObject({ ...dsW, type: z.literal("progress"), x: safeKey, value: safeKey, target: safeKey }),
  z.strictObject({
    ...baseW, type: z.literal("table"), dataset: safeKey, columns: z.array(safeKey).max(LIMITS.cols).optional(),
    sortBy: z.strictObject({ key: safeKey, direction: z.enum(["asc", "desc"]).optional() }).optional(),
  }),
  z.strictObject({ ...baseW, type: z.literal("text"), text: str(8_000) }),
]);
export type DashboardWidget = z.infer<typeof DashboardWidgetSchema>;

const DashboardContentSchema = z.strictObject({
  description: str(1_000).optional(),
  datasets: z.record(safeKey, DashboardDatasetSchema),
  filters: z.array(DashboardFilterSchema).max(LIMITS.filters).optional(),
  widgets: z.array(DashboardWidgetSchema).min(1).max(LIMITS.widgets),
}).superRefine((data, ctx) => {
  if (Object.keys(data.datasets).length > LIMITS.datasets) {
    ctx.addIssue({ code: "custom", path: ["datasets"], message: `At most ${LIMITS.datasets} datasets are allowed` });
  }
  const addDup = (dup: { index: number; value: string } | null, path: (string | number)[], label: string) => {
    if (dup) ctx.addIssue({ code: "custom", path: [...path, dup.index], message: `Duplicate ${label} "${dup.value}"` });
  };
  const dupF = findDuplicate((data.filters ?? []).map((f) => f.id));
  if (dupF) ctx.addIssue({ code: "custom", path: ["filters", dupF.index, "id"], message: `Duplicate filter id "${dupF.value}"` });
  const dupW = findDuplicate(data.widgets.map((w) => w.id));
  if (dupW) ctx.addIssue({ code: "custom", path: ["widgets", dupW.index, "id"], message: `Duplicate widget id "${dupW.value}"` });
  for (const [i, w] of data.widgets.entries()) {
    if ("dataset" in w && !Object.hasOwn(data.datasets, w.dataset)) {
      ctx.addIssue({ code: "custom", path: ["widgets", i, "dataset"], message: `Unknown dataset "${w.dataset}"` });
    }
    if ("y" in w) addDup(findDuplicate(w.y), ["widgets", i, "y"], "chart y key");
    if (w.type === "table" && w.columns) addDup(findDuplicate(w.columns), ["widgets", i, "columns"], "table column");
  }
});

export type DashboardContent = z.infer<typeof DashboardContentSchema>;
export type DashboardMetricWidget = Extract<DashboardWidget, { type: "metric" }>;
export type DashboardChartWidget = Extract<DashboardWidget, { type: "bar" | "line" | "area" | "pie" }>;
type DashboardProgressWidget = Extract<DashboardWidget, { type: "progress" }>;
export type DashboardTableWidget = Extract<DashboardWidget, { type: "table" }>;
type DashboardFormatOptions = { format?: z.infer<typeof ColType>; currency?: string; decimals?: number; unit?: string; compact?: boolean };

export const isNumericDashboardColumn = (type?: string) => type === "number" || type === "currency" || type === "percent";
export const defaultDashboardWidgetSpan = (w: DashboardWidget): DashboardSpan =>
  w.span ?? (w.type === "metric" ? 3 : w.type === "table" || w.type === "text" ? 12 : 6);

export function formatDashboardUpdated(updatedAt?: string | null): string | undefined {
  if (!updatedAt) return undefined;
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return updatedAt;
  const fmt = new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
  });
  return `${fmt.format(new Date(ms))} UTC`;
}

export function parseDashboardContent(raw: string): { ok: true; data: DashboardContent } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Dashboard file is not valid JSON." };
  }
  const datasets = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>).datasets : null;
  if (datasets && typeof datasets === "object" && !Array.isArray(datasets)) {
    const badKey = Object.keys(datasets).find((k) => FORBIDDEN_KEYS.has(k.trim()));
    if (badKey) return { ok: false, error: `datasets.${badKey.trim()}: Forbidden dataset key "${badKey.trim()}"` };
  }
  const parsed = DashboardContentSchema.safeParse(json);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  const prefix = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
  return { ok: false, error: `${prefix}${issue?.message ?? "Invalid dashboard schema."}` };
}

const colIdx = (ds: DashboardDataset, key: string) => ds.columns.findIndex((c) => c.key === key);
const colFmt = (col?: DashboardColumn): DashboardFormatOptions => ({
  format: col?.type ?? "number", currency: col?.currency, decimals: col?.decimals, unit: col?.unit,
});

function aggCol(rows: readonly CellValue[][], idx: number, agg: z.infer<typeof AggType> = "sum"): number {
  let count = 0;
  let sum = 0;
  for (const row of rows) {
    const raw = row[idx];
    const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(num)) continue;
    count += 1;
    sum += num;
  }
  return !count ? 0 : agg === "count" ? count : agg === "avg" ? sum / count : sum;
}

function groupRows(rows: readonly CellValue[][], idx: number): Map<string, CellValue[][]> {
  const map = new Map<string, CellValue[][]>();
  for (const row of rows) {
    const key = String(row[idx] ?? "");
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

export function formatDashboardValue(value: CellValue | undefined, opts: DashboardFormatOptions = {}): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value !== "number" || !Number.isFinite(value)) return typeof value === "number" ? "—" : String(value);
  const normalized = Object.is(value, -0) ? 0 : value;
  const fmt = opts.format ?? "number";
  if (fmt === "percent") {
    const scaled = Math.abs(normalized) <= 1 && normalized !== 0 ? normalized * 100 : normalized;
    return `${scaled.toFixed(opts.decimals ?? 1)}%`;
  }
  const compact = Boolean(opts.compact && Math.abs(normalized) >= 10_000);
  const defaultMaxFrac = normalized === 0 || Number.isInteger(normalized) || Math.abs(normalized) >= 100 ? 0 : 1;
  const maxFrac = compact ? 1 : (opts.decimals ?? defaultMaxFrac);
  const minFrac = compact ? 0 : Math.min(opts.decimals ?? 0, maxFrac);
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat("en-US", {
      ...(fmt === "currency" ? { style: "currency" as const, currency: opts.currency ?? "USD" } : {}),
      notation: compact ? "compact" : "standard",
      minimumFractionDigits: minFrac,
      maximumFractionDigits: maxFrac,
    }).format(normalized);
  } catch {
    formatted = normalized.toFixed(maxFrac);
  }
  return opts.unit ? `${formatted}${opts.unit}` : formatted;
}

const fmtCompact = (v: number, fmt: DashboardFormatOptions) => formatDashboardValue(v, { ...fmt, compact: true });

export function initialDashboardFilters(filters?: readonly DashboardFilter[]): Record<string, string> {
  return Object.fromEntries(
    (filters ?? []).map((f) => [f.id, f.type === "search" ? (f.default ?? "") : (f.default ?? DASHBOARD_FILTER_ALL)]),
  );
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
  return [...set].sort((a, b) => TABLE_COLLATOR.compare(a, b)).slice(0, LIMITS.filterOptions);
}

function filterDashboardRows(
  ds: DashboardDataset,
  filters: readonly DashboardFilter[] | undefined,
  state: Record<string, string>,
): CellValue[][] {
  const active: Array<{ search: boolean; val: string; idx: number }> = [];
  for (const f of filters ?? []) {
    const raw = Object.hasOwn(state, f.id) ? state[f.id]! : "";
    if (f.type === "search") {
      const val = raw.trim().toLowerCase();
      if (val) active.push({ search: true, val, idx: -1 });
    } else if (f.field && raw && raw !== DASHBOARD_FILTER_ALL) {
      const idx = colIdx(ds, f.field);
      if (idx >= 0) active.push({ search: false, val: raw, idx });
    }
  }
  if (!active.length) return ds.rows;
  return ds.rows.filter((row) => active.every(({ search, val, idx }) =>
    search ? row.some((c) => c !== null && String(c).toLowerCase().includes(val)) : String(row[idx] ?? "") === val,
  ));
}

export function filterDashboardDatasets(
  datasets: Record<string, DashboardDataset>,
  filters: readonly DashboardFilter[] | undefined,
  state: Record<string, string>,
): Record<string, CellValue[][]> {
  return Object.fromEntries(Object.entries(datasets).map(([k, ds]) => [k, filterDashboardRows(ds, filters, state)]));
}

export function computeMetricWidget(w: DashboardMetricWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const vIdx = colIdx(ds, w.value);
  const fmt = colFmt(ds.columns[vIdx]);
  const agg = w.aggregate ?? "sum";
  const groups = w.compareBy ? [...groupRows(rows, colIdx(ds, w.compareBy)).values()] : [];
  const hasCompare = w.compareBy !== undefined && colIdx(ds, w.compareBy) >= 0 && groups.length >= 2;
  const prev = hasCompare ? aggCol(groups[groups.length - 2]!, vIdx, agg) : null;
  const value = aggCol(hasCompare ? groups[groups.length - 1]! : groups.length === 1 ? groups[0]! : rows, vIdx, agg);
  const rawDelta = prev !== null ? value - prev : null;
  const delta = rawDelta !== null && Number.isFinite(rawDelta) ? rawDelta : null;
  const rawPct = delta !== null && prev ? (delta / Math.abs(prev)) * 100 : null;
  const deltaPct = rawPct !== null && Number.isFinite(rawPct) ? rawPct : null;
  const direction: "up" | "down" | "flat" = delta === null || Math.abs(delta) < 1e-9 ? "flat" : delta > 0 ? "up" : "down";
  const positive = direction === "flat" ? undefined : (w.higherIsBetter ?? true) ? direction === "up" : direction === "down";
  let deltaText: string | null = null;
  if (delta !== null) {
    const sign = delta > 0 ? "+" : "";
    const pctScale = Math.max(Math.abs(value), Math.abs(prev ?? 0)) <= 1 ? 100 : 1;
    deltaText = fmt.format === "percent"
      ? `${sign}${(delta * pctScale).toFixed(1)}pp`
      : deltaPct !== null ? `${sign}${deltaPct.toFixed(1)}%` : `${sign}${fmtCompact(delta, fmt)}`;
  }
  return { formattedValue: fmtCompact(value, fmt), deltaText, direction, positive };
}

export function computeChartWidget(w: DashboardChartWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const xIdx = colIdx(ds, w.x);
  const y0Idx = colIdx(ds, w.y[0]!);
  const format = colFmt(ds.columns[y0Idx]);
  const agg = w.aggregate ?? "sum";
  const byX = groupRows(rows, xIdx);
  const categories = [...byX.keys()].slice(0, LIMITS.categories);
  const series = w.seriesBy
    ? [...groupRows(rows, colIdx(ds, w.seriesBy)).entries()].slice(0, LIMITS.series).map(([name, sRows]) => {
      const sByX = groupRows(sRows, xIdx);
      return { label: name, values: categories.map((c) => aggCol(sByX.get(c) ?? [], y0Idx, agg)) };
    })
    : w.y.slice(0, LIMITS.series).map((yKey) => {
      const yIdx = colIdx(ds, yKey);
      return { label: ds.columns[yIdx]?.label ?? yKey, values: categories.map((c) => aggCol(byX.get(c) ?? [], yIdx, agg)) };
    });
  return { categories, series, format };
}
export type ComputedChartData = ReturnType<typeof computeChartWidget>;

export function computeProgressWidget(w: DashboardProgressWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const xIdx = colIdx(ds, w.x);
  const vIdx = colIdx(ds, w.value);
  const tIdx = colIdx(ds, w.target);
  const format = colFmt(ds.columns[vIdx]);
  const agg = w.aggregate ?? "sum";
  return [...groupRows(rows, xIdx).entries()].slice(0, LIMITS.categories).map(([label, grp]) => {
    const value = aggCol(grp, vIdx, agg);
    const target = aggCol(grp, tIdx, agg);
    const rawRatio = Number.isFinite(value) && Number.isFinite(target) && target > 0 ? value / target : 0;
    const ratio = Number.isFinite(rawRatio) ? Math.min(Math.max(rawRatio, 0), 1.5) : 0;
    return { label, ratio, formattedValue: fmtCompact(value, format), formattedTarget: fmtCompact(target, format) };
  });
}
export type ComputedProgressItem = ReturnType<typeof computeProgressWidget>[number];

export function computeTableWidget(
  w: DashboardTableWidget,
  ds: DashboardDataset,
  rows: readonly CellValue[][],
  sortOverride?: { key: string; direction: "asc" | "desc" } | null,
) {
  const keys = [...new Set(w.columns?.length ? w.columns : ds.columns.map((c) => c.key))];
  const columns = keys
    .map((k) => {
      const index = colIdx(ds, k);
      return index >= 0 ? { ...ds.columns[index]!, index } : null;
    })
    .filter((c): c is DashboardColumn & { index: number } => c !== null);
  const sort = sortOverride ?? (w.sortBy ? { key: w.sortBy.key, direction: w.sortBy.direction ?? "desc" } : null);
  const sorted = [...rows];
  const sIdx = sort ? colIdx(ds, sort.key) : -1;
  if (sort && sIdx >= 0) {
    const dir = sort.direction === "asc" ? 1 : -1;
    sorted.sort((a, b) => {
      const av = a[sIdx];
      const bv = b[sIdx];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : TABLE_COLLATOR.compare(String(av), String(bv));
      return cmp * dir;
    });
  }
  return { columns, rows: sorted.slice(0, LIMITS.tableMaxRows) };
}

type DashboardCardKpi = {
  label: string;
  formattedValue: string;
  deltaText?: string;
  deltaDirection?: "up" | "down" | "flat";
  positive?: boolean;
};

const GLYPH_META: Record<string, { dir: "up" | "down" | "flat"; positive?: boolean }> = {
  "▲": { dir: "up", positive: true }, "△": { dir: "up", positive: false },
  "▽": { dir: "down", positive: true }, "▼": { dir: "down", positive: false }, "•": { dir: "flat" },
};

export function encodeDashboardCardExcerpt(content: DashboardContent, maxChars = ALOOK_DOC_EXCERPT_MAX_CHARS): string | undefined {
  const init = initialDashboardFilters(content.filters);
  const parts: string[] = [];
  for (const w of content.widgets.filter((x): x is DashboardMetricWidget => x.type === "metric").slice(0, 4)) {
    if (!Object.hasOwn(content.datasets, w.dataset)) continue;
    const ds = content.datasets[w.dataset]!;
    const m = computeMetricWidget(w, ds, filterDashboardRows(ds, content.filters, init));
    const glyph = m.direction === "up"
      ? (m.positive === false ? "△" : "▲")
      : m.direction === "down" ? (m.positive === true ? "▽" : "▼") : "•";
    const lbl = (w.title ?? w.value).replace(/[·:]/g, " ").trim().slice(0, 24);
    const seg = `${lbl}: ${m.formattedValue}${m.deltaText ? ` ${glyph}${m.deltaText}` : ""}`;
    if ((parts.length ? `${parts.join(" · ")} · ${seg}` : seg).length > maxChars) break;
    parts.push(seg);
  }
  if (parts.length) return parts.join(" · ");
  const fb = content.description?.trim();
  if (!fb) return undefined;
  return fb.length <= maxChars ? fb : `${fb.slice(0, maxChars - 1).trimEnd()}…`;
}

export function parseDashboardCardExcerpt(excerpt?: string): DashboardCardKpi[] {
  if (!excerpt) return [];
  const items: DashboardCardKpi[] = [];
  for (const raw of excerpt.split(" · ")) {
    const colon = raw.indexOf(":");
    if (colon <= 0) continue;
    const label = raw.slice(0, colon).trim();
    const rest = raw.slice(colon + 1).trim();
    if (!label || !rest) continue;
    const sp = rest.lastIndexOf(" ");
    const tail = sp > 0 ? rest.slice(sp + 1) : "";
    const meta = tail.length > 1 ? GLYPH_META[tail[0]!] : undefined;
    items.push(meta
      ? { label, formattedValue: rest.slice(0, sp).trim(), deltaText: tail.slice(1), deltaDirection: meta.dir, positive: meta.positive }
      : { label, formattedValue: rest });
    if (items.length === 4) break;
  }
  return items;
}

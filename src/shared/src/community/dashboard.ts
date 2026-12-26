import { z } from "zod";
import { ALOOK_DOC_EXCERPT_MAX_CHARS } from "./page";

const str = z.string().trim().min(1);
const ccy = z.string().trim().length(3).optional();
export const CellValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type CellValue = z.infer<typeof CellValueSchema>;

const ColType = z.enum(["text", "number", "currency", "percent", "date", "datetime", "boolean", "link"]);
const AggType = z.enum(["sum", "avg", "count", "min", "max", "latest"]);
const FmtType = z.enum(["number", "currency", "percent", "text"]);
export type DashboardColumnType = z.infer<typeof ColType>;
export type DashboardAggregate = z.infer<typeof AggType>;
export type DashboardFormat = z.infer<typeof FmtType>;

export const DashboardDatasetSchema = z.strictObject({
  title: str.optional(),
  columns: z.array(z.strictObject({ key: str, label: str, type: ColType.optional(), currency: ccy, unit: str.optional() })).min(1),
  rows: z.array(z.array(CellValueSchema)),
  sources: z.array(z.strictObject({ label: str, url: z.url().optional() })).optional(),
  asOf: str.optional(),
});
export const DashboardFilterSchema = z.strictObject({
  id: str,
  label: str,
  field: str,
  type: z.enum(["select", "search"]).optional(),
  default: z.string().optional(),
});
export type DashboardDataset = z.infer<typeof DashboardDatasetSchema>;
export type DashboardColumn = DashboardDataset["columns"][number];
export type DashboardSource = NonNullable<DashboardDataset["sources"]>[number];
export type DashboardFilter = z.infer<typeof DashboardFilterSchema>;

const baseW = { id: str, title: str.optional(), caption: str.optional(), span: z.number().int().min(1).max(12).optional() };
const fmtW = { format: FmtType.optional(), currency: ccy, decimals: z.number().int().min(0).max(4).optional(), unit: str.optional() };
const chartSchema = <T extends "bar" | "line" | "area" | "pie">(type: T) => z.strictObject({
  ...baseW,
  ...fmtW,
  type: z.literal(type),
  dataset: str,
  x: str,
  y: z.array(str).min(1),
  seriesBy: str.optional(),
  aggregate: AggType.optional(),
  stacked: z.boolean().optional(),
  horizontal: z.boolean().optional(),
});

export const DashboardWidgetSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...baseW,
    ...fmtW,
    type: z.literal("metric"),
    dataset: str,
    value: str,
    aggregate: AggType.optional(),
    compare: z.literal("previous").optional(),
    groupBy: str.optional(),
    compareField: str.optional(),
    changeLabel: str.optional(),
    higherIsBetter: z.boolean().optional(),
  }),
  chartSchema("bar"),
  chartSchema("line"),
  chartSchema("area"),
  chartSchema("pie"),
  z.strictObject({
    ...baseW,
    ...fmtW,
    type: z.literal("progress"),
    dataset: str,
    x: str,
    value: str,
    target: str,
    aggregate: AggType.optional(),
  }),
  z.strictObject({
    ...baseW,
    type: z.literal("table"),
    dataset: str,
    columns: z.array(str).optional(),
    sortBy: z.strictObject({ key: str, direction: z.enum(["asc", "desc"]).optional() }).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  z.strictObject({ ...baseW, type: z.literal("text"), text: str }),
]);
export type DashboardWidget = z.infer<typeof DashboardWidgetSchema>;

export const DashboardContentSchema = z.strictObject({
  description: str.optional(),
  datasets: z.record(str, DashboardDatasetSchema),
  filters: z.array(DashboardFilterSchema).optional(),
  widgets: z.array(DashboardWidgetSchema).min(1),
  refresh: z.strictObject({ label: str.optional(), prompt: str }).optional(),
}).superRefine((data, ctx) => {
  const fIds = new Set<string>();
  for (const [i, f] of (data.filters ?? []).entries()) {
    if (fIds.has(f.id)) ctx.addIssue({ code: "custom", path: ["filters", i, "id"], message: `Duplicate filter id "${f.id}"` });
    fIds.add(f.id);
  }
  const wIds = new Set<string>();
  for (const [i, w] of data.widgets.entries()) {
    if (wIds.has(w.id)) ctx.addIssue({ code: "custom", path: ["widgets", i, "id"], message: `Duplicate widget id "${w.id}"` });
    wIds.add(w.id);
    if ("dataset" in w && !(w.dataset in data.datasets)) {
      ctx.addIssue({ code: "custom", path: ["widgets", i, "dataset"], message: `Unknown dataset "${w.dataset}"` });
    }
  }
});
export type DashboardContent = z.infer<typeof DashboardContentSchema>;
export type DashboardMetricWidget = Extract<DashboardWidget, { type: "metric" }>;
export type DashboardChartWidget = Extract<DashboardWidget, { type: "bar" | "line" | "area" | "pie" }>;
export type DashboardProgressWidget = Extract<DashboardWidget, { type: "progress" }>;
export type DashboardTableWidget = Extract<DashboardWidget, { type: "table" }>;
export type DashboardFormatOptions = { format?: DashboardFormat | DashboardColumnType; currency?: string; decimals?: number; unit?: string; compact?: boolean };

export function parseDashboardContent(raw: string): { ok: true; data: DashboardContent } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Dashboard file is not valid JSON." };
  }
  const parsed = DashboardContentSchema.safeParse(json);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid dashboard schema." };
}

const colIdx = (ds: DashboardDataset, key: string) => ds.columns.findIndex((c) => c.key === key);
const toNum = (v: CellValue | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const colNums = (rows: readonly CellValue[][], idx: number) => rows.map((r) => toNum(r[idx])).filter((n): n is number => n !== null);

function aggNums(nums: readonly number[], agg: DashboardAggregate = "sum"): number {
  if (!nums.length) return 0;
  if (agg === "count") return nums.length;
  if (agg === "latest") return nums[nums.length - 1] ?? 0;
  if (agg === "min") return Math.min(...nums);
  if (agg === "max") return Math.max(...nums);
  const sum = nums.reduce((a, b) => a + b, 0);
  return agg === "avg" ? sum / nums.length : sum;
}

function resolveFmt(w: { format?: DashboardFormat; currency?: string; decimals?: number; unit?: string }, col?: DashboardColumn): DashboardFormatOptions {
  const cf = col?.type === "currency" || col?.type === "percent" || col?.type === "number" ? col.type : undefined;
  return { format: w.format ?? cf ?? "number", currency: w.currency ?? col?.currency, decimals: w.decimals, unit: w.unit ?? col?.unit };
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

export function formatDashboardValue(value: CellValue | undefined, opts: DashboardFormatOptions = {}): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  const fmt = opts.format ?? "number";
  if (fmt === "percent") return `${(Math.abs(value) <= 1 && value !== 0 ? value * 100 : value).toFixed(opts.decimals ?? 1)}%`;
  const compact = Boolean(opts.compact && Math.abs(value) >= 10_000);
  const maxFrac = compact ? 1 : opts.decimals ?? (value === 0 || Number.isInteger(value) || Math.abs(value) >= 100 ? 0 : 1);
  const formatted = new Intl.NumberFormat("en-US", {
    ...(fmt === "currency" ? { style: "currency" as const, currency: opts.currency ?? "USD" } : {}),
    notation: compact ? "compact" : "standard",
    minimumFractionDigits: opts.decimals ?? 0,
    maximumFractionDigits: maxFrac,
  }).format(value);
  return opts.unit ? `${formatted}${opts.unit}` : formatted;
}

export function initialDashboardFilters(filters?: readonly DashboardFilter[]): Record<string, string> {
  return Object.fromEntries((filters ?? []).map((f) => [f.id, f.default ?? (f.type === "search" ? "" : "all")]));
}

export function getDashboardFilterOptions(datasets: Record<string, DashboardDataset>, field: string): string[] {
  const set = new Set<string>();
  for (const ds of Object.values(datasets)) {
    const idx = colIdx(ds, field);
    if (idx < 0) continue;
    for (const r of ds.rows) if (r[idx] !== null && r[idx] !== undefined && String(r[idx]).trim()) set.add(String(r[idx]));
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function filterDashboardRows(ds: DashboardDataset, filters: readonly DashboardFilter[] | undefined, state: Record<string, string>): CellValue[][] {
  const active = (filters ?? [])
    .map((f) => ({ f, val: (state[f.id] ?? "").trim(), idx: f.field === "*" ? -2 : colIdx(ds, f.field) }))
    .filter((e) => e.val !== "" && (e.f.type === "search" || e.val !== "all") && e.idx !== -1);
  if (!active.length) return ds.rows;
  return ds.rows.filter((r) => active.every(({ f, val, idx }) => {
    if (f.type !== "search") return String(r[idx] ?? "") === val;
    const q = val.toLowerCase();
    return idx === -2 ? r.some((c) => c !== null && String(c).toLowerCase().includes(q)) : r[idx] !== null && String(r[idx] ?? "").toLowerCase().includes(q);
  }));
}

export function computeMetricWidget(w: DashboardMetricWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const vIdx = colIdx(ds, w.value);
  const fmt = resolveFmt(w, ds.columns[vIdx]);
  const agg = w.aggregate ?? "sum";
  let value = aggNums(colNums(rows, vIdx), agg);
  let prev: number | null = null;
  let delta: number | null = null;
  let deltaPct: number | null = null;
  if (w.compare === "previous") {
    const gIdx = colIdx(ds, w.compareField ?? w.groupBy ?? ds.columns[0]?.key ?? "");
    const groups = gIdx >= 0 ? [...groupRows(rows, gIdx).values()] : [];
    if (groups.length >= 2) {
      prev = aggNums(colNums(groups[groups.length - 2]!, vIdx), agg);
      value = aggNums(colNums(groups[groups.length - 1]!, vIdx), agg);
      delta = value - prev;
      deltaPct = prev !== 0 ? (delta / Math.abs(prev)) * 100 : null;
    } else if (groups.length === 1) value = aggNums(colNums(groups[0]!, vIdx), agg);
  }
  const direction: "up" | "down" | "flat" = delta === null || Math.abs(delta) < 1e-9 ? "flat" : delta > 0 ? "up" : "down";
  const positive = direction === "flat" ? undefined : (w.higherIsBetter ?? true) ? direction === "up" : direction === "down";
  const pctScale = Math.max(Math.abs(value), Math.abs(prev ?? 0)) <= 1 ? 100 : 1;
  const deltaText = delta === null ? null
    : fmt.format === "percent" ? `${delta > 0 ? "+" : ""}${(delta * pctScale).toFixed(1)}pp`
      : deltaPct !== null ? `${delta > 0 ? "+" : ""}${deltaPct.toFixed(1)}%`
        : `${delta > 0 ? "+" : ""}${formatDashboardValue(delta, { ...fmt, compact: true })}`;
  return {
    value,
    formattedValue: formatDashboardValue(value, { ...fmt, compact: true }),
    delta,
    deltaPct,
    deltaText,
    direction,
    positive,
    changeLabel: w.changeLabel,
  };
}

export function computeChartWidget(w: DashboardChartWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const xIdx = colIdx(ds, w.x);
  const y0Idx = colIdx(ds, w.y[0]!);
  const format = resolveFmt(w, ds.columns[y0Idx]);
  const agg = w.aggregate ?? "sum";
  const byX = groupRows(rows, xIdx);
  const categories = [...byX.keys()];
  const series = w.seriesBy
    ? [...groupRows(rows, colIdx(ds, w.seriesBy)).entries()].map(([name, sRows]) => {
      const sByX = groupRows(sRows, xIdx);
      return { key: name, label: name, values: categories.map((c) => aggNums(colNums(sByX.get(c) ?? [], y0Idx), agg)) };
    })
    : w.y.map((yKey) => {
      const yIdx = colIdx(ds, yKey);
      return { key: yKey, label: ds.columns[yIdx]?.label ?? yKey, values: categories.map((c) => aggNums(colNums(byX.get(c) ?? [], yIdx), agg)) };
    });
  return { categories, series, format };
}
export type ComputedChartData = ReturnType<typeof computeChartWidget>;

export function computeProgressWidget(w: DashboardProgressWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const xIdx = colIdx(ds, w.x);
  const vIdx = colIdx(ds, w.value);
  const tIdx = colIdx(ds, w.target);
  const format = resolveFmt(w, ds.columns[vIdx]);
  const agg = w.aggregate ?? "sum";
  const items = [...groupRows(rows, xIdx).entries()].map(([label, grp]) => {
    const value = aggNums(colNums(grp, vIdx), agg);
    const target = aggNums(colNums(grp, tIdx), agg);
    return {
      label,
      value,
      target,
      ratio: target > 0 ? Math.min(Math.max(value / target, 0), 1.5) : 0,
      formattedValue: formatDashboardValue(value, { ...format, compact: true }),
      formattedTarget: formatDashboardValue(target, { ...format, compact: true }),
    };
  });
  return { items, format };
}
export type ComputedProgressItem = ReturnType<typeof computeProgressWidget>["items"][number];

export function computeTableWidget(
  w: DashboardTableWidget,
  ds: DashboardDataset,
  rows: readonly CellValue[][],
  sortOverride?: { key: string; direction: "asc" | "desc" } | null,
) {
  const keys = w.columns?.length ? w.columns : ds.columns.map((c) => c.key);
  const columns = keys.map((k) => {
    const index = colIdx(ds, k);
    return index >= 0 ? { ...ds.columns[index]!, index } : null;
  }).filter((c): c is DashboardColumn & { index: number } => c !== null);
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
      return (typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv))) * dir;
    });
  }
  return { columns, rows: w.limit ? sorted.slice(0, w.limit) : sorted };
}

export interface DashboardLiveStateEnvelope {
  state: Record<string, unknown>;
  version: number;
  updatedAt: string | null;
}

export function isDashboardStateFresh(
  liveState: DashboardLiveStateEnvelope | null | undefined,
  docUpdatedAt?: string | null,
): boolean {
  if (!liveState || liveState.version <= 0) return false;
  if (!docUpdatedAt) return true;
  if (!liveState.updatedAt) return false;
  const stateMs = Date.parse(liveState.updatedAt);
  const docMs = Date.parse(docUpdatedAt);
  return Number.isFinite(stateMs) && Number.isFinite(docMs) ? stateMs >= docMs : liveState.updatedAt >= docUpdatedAt;
}

export function mergeDashboardLiveState(base: DashboardContent, liveState?: Record<string, unknown> | null): DashboardContent {
  const raw = liveState?.datasets;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const next = { ...base.datasets };
  const asOf = typeof liveState?.asOf === "string" ? liveState.asOf : undefined;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = DashboardDatasetSchema.safeParse(v);
    if (parsed.success) next[k] = asOf && !parsed.data.asOf ? { ...parsed.data, asOf } : parsed.data;
  }
  return { ...base, datasets: next };
}

export type DashboardCardKpi = {
  label: string;
  formattedValue: string;
  deltaText?: string;
  deltaDirection?: "up" | "down" | "flat";
  positive?: boolean;
};

const GLYPH_META: Record<string, { dir: "up" | "down" | "flat"; positive?: boolean }> = {
  "▲": { dir: "up", positive: true },
  "△": { dir: "up", positive: false },
  "▽": { dir: "down", positive: true },
  "▼": { dir: "down", positive: false },
  "•": { dir: "flat" },
};

export function encodeDashboardCardExcerpt(content: DashboardContent, maxChars = ALOOK_DOC_EXCERPT_MAX_CHARS): string | undefined {
  const init = initialDashboardFilters(content.filters);
  const parts: string[] = [];
  for (const w of content.widgets.filter((x): x is DashboardMetricWidget => x.type === "metric").slice(0, 4)) {
    const ds = content.datasets[w.dataset];
    if (!ds) continue;
    const m = computeMetricWidget(w, ds, filterDashboardRows(ds, content.filters, init));
    const glyph = m.direction === "up" ? (m.positive === false ? "△" : "▲") : m.direction === "down" ? (m.positive === true ? "▽" : "▼") : "•";
    const lbl = (w.title ?? w.value).replace(/[·:]/g, " ").trim().slice(0, 24);
    const seg = `${lbl}: ${m.formattedValue}${m.deltaText ? ` ${glyph}${m.deltaText}` : ""}`;
    if ((parts.length ? `${parts.join(" · ")} · ${seg}` : seg).length > maxChars) break;
    parts.push(seg);
  }
  if (parts.length) return parts.join(" · ");
  const fb = content.description?.trim();
  return !fb ? undefined : fb.length <= maxChars ? fb : `${fb.slice(0, maxChars - 1).trimEnd()}…`;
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
    const match = rest.match(/^(.+?)\s+([▲△▽▼•])(\S+)$/);
    if (match) {
      const meta = GLYPH_META[match[2]!];
      items.push({ label, formattedValue: match[1]!.trim(), deltaText: match[3]!, deltaDirection: meta?.dir, positive: meta?.positive });
    } else items.push({ label, formattedValue: rest });
    if (items.length === 4) break;
  }
  return items;
}

import { z } from "zod";
import { ALOOK_DOC_EXCERPT_MAX_CHARS, ALOOK_PAGE_SEND_MAX_CHARS } from "./page";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LIMITS = {
  datasets: 20, cols: 50, rows: 5_000, widgets: 40, filters: 12,
  sources: 20, series: 20, categories: 200, filterOptions: 200, tableDefaultRows: 200, tableMaxRows: 500,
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
const keyStr = str(64);
const labelStr = str(160);
const unitStr = str(24);
const ccy = z
  .string().trim().regex(/^[A-Za-z]{3}$/, "Currency must be a 3-letter ISO code")
  .transform((code) => code.toUpperCase()).optional();
const httpUrl = str(2_048).refine((raw) => safeHttpUrl(raw) !== null, { error: "URL must use http or https" });
const ColType = z.enum(["text", "number", "currency", "percent", "boolean"]);
const AggType = z.enum(["sum", "avg", "count", "min", "max", "latest"]);
const FmtType = z.enum(["number", "currency", "percent"]);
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
    key: keyStr, label: labelStr, type: ColType.optional(), currency: ccy, unit: unitStr.optional(),
  })).min(1).max(LIMITS.cols),
  rows: z.array(z.array(CellValueSchema).max(LIMITS.cols)).max(LIMITS.rows),
  sources: z.array(z.strictObject({ label: labelStr, url: httpUrl.optional() })).max(LIMITS.sources).optional(),
  asOf: str(100).optional(),
}).superRefine((ds, ctx) => {
  const dup = findDuplicate(ds.columns.map((c) => c.key));
  if (dup) ctx.addIssue({ code: "custom", path: ["columns", dup.index, "key"], message: `Duplicate column key "${dup.value}"` });
});

const DashboardFilterSchema = z.strictObject({
  id: keyStr, label: labelStr, field: keyStr, type: z.enum(["select", "search"]).optional(), default: z.string().max(160).optional(),
});

export type DashboardDataset = z.infer<typeof DashboardDatasetSchema>;
type DashboardColumn = DashboardDataset["columns"][number];
export type DashboardSource = NonNullable<DashboardDataset["sources"]>[number];
type DashboardFilter = z.infer<typeof DashboardFilterSchema>;

const baseW = { id: keyStr, title: labelStr.optional(), caption: str(300).optional(), span: z.number().int().min(1).max(12).optional() };
const fmtW = { format: FmtType.optional(), currency: ccy, decimals: z.number().int().min(0).max(4).optional(), unit: unitStr.optional() };
const dsW = { ...baseW, ...fmtW, dataset: keyStr, aggregate: AggType.optional() };
const chartBase = { ...dsW, x: keyStr, y: z.array(keyStr).min(1).max(LIMITS.series), seriesBy: keyStr.optional() };

const DashboardWidgetSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...dsW, type: z.literal("metric"), value: keyStr, compare: z.literal("previous").optional(),
    compareField: keyStr.optional(), changeLabel: labelStr.optional(), higherIsBetter: z.boolean().optional(),
  }),
  z.strictObject({ ...chartBase, type: z.literal("bar"), stacked: z.boolean().optional(), horizontal: z.boolean().optional() }),
  z.strictObject({ ...chartBase, type: z.literal("area"), stacked: z.boolean().optional() }),
  z.strictObject({ ...chartBase, type: z.literal("line") }),
  z.strictObject({ ...chartBase, type: z.literal("pie") }),
  z.strictObject({ ...dsW, type: z.literal("progress"), x: keyStr, value: keyStr, target: keyStr }),
  z.strictObject({
    ...baseW, type: z.literal("table"), dataset: keyStr, columns: z.array(keyStr).max(LIMITS.cols).optional(),
    sortBy: z.strictObject({ key: keyStr, direction: z.enum(["asc", "desc"]).optional() }).optional(),
    limit: z.number().int().min(1).max(LIMITS.tableMaxRows).optional(),
  }),
  z.strictObject({ ...baseW, type: z.literal("text"), text: str(8_000) }),
]);
export type DashboardWidget = z.infer<typeof DashboardWidgetSchema>;

const DashboardContentSchema = z.strictObject({
  description: str(1_000).optional(),
  datasets: z.record(keyStr, DashboardDatasetSchema),
  filters: z.array(DashboardFilterSchema).max(LIMITS.filters).optional(),
  widgets: z.array(DashboardWidgetSchema).min(1).max(LIMITS.widgets),
  refresh: z.strictObject({ label: labelStr.optional(), prompt: str(ALOOK_PAGE_SEND_MAX_CHARS) }).optional(),
}).superRefine((data, ctx) => {
  if (Object.keys(data.datasets).length > LIMITS.datasets) {
    ctx.addIssue({ code: "custom", path: ["datasets"], message: `At most ${LIMITS.datasets} datasets are allowed` });
  }
  const addDup = (dup: { index: number; value: string } | null, path: (string | number)[], label: string) => {
    if (dup) ctx.addIssue({ code: "custom", path: [...path, dup.index], message: `Duplicate ${label} "${dup.value}"` });
  };
  for (const [i, f] of (data.filters ?? []).entries()) {
    if (FORBIDDEN_KEYS.has(f.id)) ctx.addIssue({ code: "custom", path: ["filters", i, "id"], message: `Forbidden filter id "${f.id}"` });
  }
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
type DashboardFormatOptions = {
  format?: z.infer<typeof FmtType> | z.infer<typeof ColType>;
  currency?: string;
  decimals?: number;
  unit?: string;
  compact?: boolean;
};

export const isNumericDashboardColumn = (type?: string) => type === "number" || type === "currency" || type === "percent";
export const defaultDashboardWidgetSpan = (w: DashboardWidget) =>
  w.span ?? (w.type === "metric" ? 3 : w.type === "table" || w.type === "text" ? 12 : 6);

function hasForbiddenDatasetKey(raw: unknown): string | null {
  const datasets = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).datasets : null;
  if (!datasets || typeof datasets !== "object" || Array.isArray(datasets)) return null;
  return Object.keys(datasets).find((k) => FORBIDDEN_KEYS.has(k.trim())) ?? null;
}

export function parseDashboardContent(raw: string): { ok: true; data: DashboardContent } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Dashboard file is not valid JSON." };
  }
  const badKey = hasForbiddenDatasetKey(json);
  if (badKey) return { ok: false, error: `datasets.${badKey.trim()}: Forbidden dataset key "${badKey.trim()}"` };
  const parsed = DashboardContentSchema.safeParse(json);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  const prefix = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
  return { ok: false, error: `${prefix}${issue?.message ?? "Invalid dashboard schema."}` };
}

const colIdx = (ds: DashboardDataset, key: string) => ds.columns.findIndex((c) => c.key === key);
const toNum = (v: CellValue | undefined): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string" || v.trim() === "") return null;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : null;
};

function aggCol(rows: readonly CellValue[][], idx: number, agg: z.infer<typeof AggType> = "sum"): number {
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let latest = 0;
  for (const row of rows) {
    const num = toNum(row[idx]);
    if (num === null) continue;
    count += 1;
    sum += num;
    if (num < min) min = num;
    if (num > max) max = num;
    latest = num;
  }
  if (!count) return 0;
  if (agg === "count") return count;
  if (agg === "latest") return latest;
  if (agg === "min") return min;
  if (agg === "max") return max;
  return agg === "avg" ? sum / count : sum;
}

function resolveFmt(
  w: { format?: z.infer<typeof FmtType>; currency?: string; decimals?: number; unit?: string },
  col?: DashboardColumn,
): DashboardFormatOptions {
  const cf = col?.type === "currency" || col?.type === "percent" || col?.type === "number" ? col.type : undefined;
  return { format: w.format ?? cf ?? "number", currency: w.currency ?? col?.currency, decimals: w.decimals, unit: w.unit ?? col?.unit };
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
  if (typeof value !== "number") return String(value);
  if (!Number.isFinite(value)) return "—";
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
  const active: Array<{ f: DashboardFilter; val: string; idx: number }> = [];
  for (const f of filters ?? []) {
    const raw = Object.hasOwn(state, f.id) ? state[f.id]! : "";
    const val = f.type === "search" ? raw.trim() : raw;
    const idx = f.field === "*" ? -2 : colIdx(ds, f.field);
    if (idx !== -1 && (f.type === "search" ? val !== "" : val !== "" && val !== DASHBOARD_FILTER_ALL)) {
      active.push({ f, val, idx });
    }
  }
  if (!active.length) return ds.rows;
  return ds.rows.filter((row) => active.every(({ f, val, idx }) => {
    if (f.type !== "search") return String(row[idx] ?? "") === val;
    const q = val.toLowerCase();
    return idx === -2
      ? row.some((c) => c !== null && String(c).toLowerCase().includes(q))
      : row[idx] !== null && String(row[idx] ?? "").toLowerCase().includes(q);
  }));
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
  const fmt = resolveFmt(w, ds.columns[vIdx]);
  const agg = w.aggregate ?? "sum";
  let value: number;
  let prev: number | null = null;
  let delta: number | null = null;
  let deltaPct: number | null = null;
  if (w.compare === "previous") {
    const gIdx = colIdx(ds, w.compareField ?? ds.columns[0]?.key ?? "");
    const groups = gIdx >= 0 ? [...groupRows(rows, gIdx).values()] : [];
    if (groups.length >= 2) {
      prev = aggCol(groups[groups.length - 2]!, vIdx, agg);
      value = aggCol(groups[groups.length - 1]!, vIdx, agg);
      const rawDelta = value - prev;
      delta = Number.isFinite(rawDelta) ? rawDelta : null;
      if (delta !== null && prev !== 0) {
        const pct = (delta / Math.abs(prev)) * 100;
        deltaPct = Number.isFinite(pct) ? pct : null;
      }
    } else {
      value = aggCol(groups.length === 1 ? groups[0]! : rows, vIdx, agg);
    }
  } else {
    value = aggCol(rows, vIdx, agg);
  }
  const direction: "up" | "down" | "flat" = delta === null || Math.abs(delta) < 1e-9
    ? "flat"
    : delta > 0 ? "up" : "down";
  const higherIsBetter = w.higherIsBetter ?? true;
  const positive = direction === "flat" ? undefined : higherIsBetter ? direction === "up" : direction === "down";
  const pctScale = Math.max(Math.abs(value), Math.abs(prev ?? 0)) <= 1 ? 100 : 1;
  let deltaText: string | null = null;
  if (delta !== null) {
    const sign = delta > 0 ? "+" : "";
    if (fmt.format === "percent") deltaText = `${sign}${(delta * pctScale).toFixed(1)}pp`;
    else if (deltaPct !== null) deltaText = `${sign}${deltaPct.toFixed(1)}%`;
    else deltaText = `${sign}${fmtCompact(delta, fmt)}`;
  }
  return { formattedValue: fmtCompact(value, fmt), deltaText, direction, positive };
}

export function computeChartWidget(w: DashboardChartWidget, ds: DashboardDataset, rows: readonly CellValue[][]) {
  const xIdx = colIdx(ds, w.x);
  const y0Idx = colIdx(ds, w.y[0]!);
  const format = resolveFmt(w, ds.columns[y0Idx]);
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
      const values = categories.map((c) => aggCol(byX.get(c) ?? [], yIdx, agg));
      return { label: ds.columns[yIdx]?.label ?? yKey, values };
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
      const cmp = typeof av === "number" && typeof bv === "number"
        ? av - bv
        : TABLE_COLLATOR.compare(String(av), String(bv));
      return cmp * dir;
    });
  }
  const rowCap = Math.min(w.limit ?? LIMITS.tableDefaultRows, LIMITS.tableMaxRows);
  return { columns, rows: sorted.slice(0, rowCap) };
}

export interface DashboardLiveStateEnvelope {
  state: Record<string, unknown>;
  version: number;
  updatedAt: string | null;
}

function isDashboardStateFresh(liveState: DashboardLiveStateEnvelope | null | undefined, docUpdatedAt?: string | null): boolean {
  if (!liveState || liveState.version <= 0) return false;
  if (!docUpdatedAt) return true;
  if (!liveState.updatedAt) return false;
  const stateMs = Date.parse(liveState.updatedAt);
  const docMs = Date.parse(docUpdatedAt);
  return Number.isFinite(stateMs) && Number.isFinite(docMs) ? stateMs >= docMs : liveState.updatedAt >= docUpdatedAt;
}

function mergeDashboardLiveState(base: DashboardContent, liveState?: Record<string, unknown> | null): DashboardContent {
  const raw = liveState?.datasets;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const next = { ...base.datasets };
  const rawAsOf = typeof liveState?.asOf === "string" ? liveState.asOf.trim() : "";
  const asOf = rawAsOf && rawAsOf.length <= 100 ? rawAsOf : undefined;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length > 64 || FORBIDDEN_KEYS.has(trimmedKey)) continue;
    const existing = Object.hasOwn(base.datasets, key) ? base.datasets[key] : undefined;
    if (!existing && Object.keys(next).length >= LIMITS.datasets) continue;
    const candidate = existing && value && typeof value === "object" && !Array.isArray(value)
      ? { columns: existing.columns, ...(existing.sources ? { sources: existing.sources } : {}), ...(value as Record<string, unknown>) }
      : value;
    const parsed = DashboardDatasetSchema.safeParse(candidate);
    if (parsed.success) next[key] = asOf && !parsed.data.asOf ? { ...parsed.data, asOf } : parsed.data;
  }
  return { ...base, datasets: next };
}

export function resolveDashboardLiveContent(
  base: DashboardContent,
  liveState: DashboardLiveStateEnvelope | null | undefined,
  docUpdatedAt?: string | null,
): { content: DashboardContent; updatedAt?: string } {
  const fresh = isDashboardStateFresh(liveState, docUpdatedAt) ? liveState : null;
  return { content: fresh ? mergeDashboardLiveState(base, fresh.state) : base, updatedAt: fresh?.updatedAt ?? docUpdatedAt ?? undefined };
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
    let glyph = "•";
    if (m.direction === "up") glyph = m.positive === false ? "△" : "▲";
    else if (m.direction === "down") glyph = m.positive === true ? "▽" : "▼";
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

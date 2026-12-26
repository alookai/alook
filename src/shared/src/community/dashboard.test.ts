import { describe, expect, it } from "vitest";
import {
  computeChartWidget,
  computeMetricWidget,
  computeProgressWidget,
  computeTableWidget,
  DashboardContentSchema,
  encodeDashboardCardExcerpt,
  filterDashboardRows,
  formatDashboardValue,
  getDashboardFilterOptions,
  initialDashboardFilters,
  isDashboardStateFresh,
  mergeDashboardLiveState,
  parseDashboardCardExcerpt,
  parseDashboardContent,
  type DashboardContent,
} from "./dashboard";

const BASE_DASHBOARD: DashboardContent = {
  description: "Weekly product and revenue telemetry.",
  filters: [
    { id: "region", label: "Region", field: "region", type: "select", default: "all" },
    { id: "q", label: "Search", field: "*", type: "search" },
  ],
  refresh: { label: "Refresh", prompt: "Update weekly metrics" },
  datasets: {
    sales: {
      title: "Quarterly Sales",
      asOf: "Dec 26 · 13:00 UTC",
      sources: [{ label: "Stripe", url: "https://stripe.com" }],
      columns: [
        { key: "quarter", label: "Quarter", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
        { key: "churn", label: "Churn", type: "percent" },
        { key: "latency", label: "Latency", type: "number", unit: "ms" },
        { key: "active", label: "Active", type: "boolean" },
      ],
      rows: [
        ["Q1", "NA", 100000, 2.5, 140, true],
        ["Q1", "EU", 50000, 2.1, 160, false],
        ["Q2", "NA", 120000, 2.0, 110, true],
        ["Q2", "EU", 60000, 1.8, 120, true],
      ],
    },
    goals: {
      columns: [
        { key: "goal", label: "Goal", type: "text" },
        { key: "region", label: "Region", type: "text" },
        { key: "actual", label: "Actual", type: "currency", currency: "EUR" },
        { key: "target", label: "Target", type: "currency", currency: "EUR" },
      ],
      rows: [
        ["Pro", "NA", 40000, 50000],
        ["Pro", "EU", 25000, 20000],
        ["Team", "NA", 10000, 0],
      ],
    },
  },
  widgets: [
    { id: "m-mrr", type: "metric", title: "Total MRR", dataset: "sales", value: "mrr", compare: "previous", compareField: "quarter", changeLabel: "vs Q1" },
    { id: "m-churn", type: "metric", title: "Churn Rate", dataset: "sales", value: "churn", aggregate: "avg", compare: "previous", groupBy: "quarter", higherIsBetter: false },
    { id: "m-lat", type: "metric", title: "P95 Latency", dataset: "sales", value: "latency", aggregate: "avg", compare: "previous", higherIsBetter: false },
    { id: "b-rev", type: "bar", title: "MRR by Quarter", dataset: "sales", x: "quarter", y: ["mrr"], seriesBy: "region", stacked: true },
    { id: "p-goals", type: "progress", title: "Goals", dataset: "goals", x: "goal", value: "actual", target: "target" },
    { id: "t-sales", type: "table", title: "Sales Table", dataset: "sales", sortBy: { key: "mrr", direction: "desc" }, limit: 3 },
    { id: "note", type: "text", title: "Summary", text: "Strong Q2 expansion." },
  ],
};

describe("dashboard schema and parsing", () => {
  it("parses valid dashboard JSON and rejects unknown keys, duplicate ids, and bad dataset refs", () => {
    const ok = parseDashboardContent(JSON.stringify(BASE_DASHBOARD));
    expect(ok.ok).toBe(true);

    expect(parseDashboardContent("{bad-json").ok).toBe(false);

    const unknownKey = DashboardContentSchema.safeParse({ ...BASE_DASHBOARD, extra: true });
    expect(unknownKey.success).toBe(false);

    const dupFilter = DashboardContentSchema.safeParse({
      ...BASE_DASHBOARD,
      filters: [
        { id: "dup", label: "A", field: "region" },
        { id: "dup", label: "B", field: "quarter" },
      ],
    });
    expect(dupFilter.success).toBe(false);
    expect(dupFilter.error?.issues[0]?.message).toContain("Duplicate filter id");

    const dupWidget = DashboardContentSchema.safeParse({
      ...BASE_DASHBOARD,
      widgets: [BASE_DASHBOARD.widgets[6]!, BASE_DASHBOARD.widgets[6]!],
    });
    expect(dupWidget.success).toBe(false);
    expect(dupWidget.error?.issues[0]?.message).toContain("Duplicate widget id");

    const badDataset = DashboardContentSchema.safeParse({
      ...BASE_DASHBOARD,
      widgets: [{ id: "w1", type: "metric", dataset: "missing", value: "mrr" }],
    });
    expect(badDataset.success).toBe(false);
    expect(badDataset.error?.issues[0]?.message).toContain("Unknown dataset");
  });
});

describe("dashboard formatting and filtering", () => {
  it("formats numbers, currencies, percents, booleans, units, and empty cells accurately", () => {
    expect(formatDashboardValue(null)).toBe("—");
    expect(formatDashboardValue(undefined)).toBe("—");
    expect(formatDashboardValue("")).toBe("—");
    expect(formatDashboardValue(true)).toBe("Yes");
    expect(formatDashboardValue(false)).toBe("No");
    expect(formatDashboardValue("NA")).toBe("NA");
    expect(formatDashboardValue(0, { format: "currency", currency: "USD" })).toBe("$0");
    expect(formatDashboardValue(180000, { format: "currency", currency: "USD", compact: true })).toBe("$180K");
    expect(formatDashboardValue(0.245, { format: "percent" })).toBe("24.5%");
    expect(formatDashboardValue(2.4, { format: "percent" })).toBe("2.4%");
    expect(formatDashboardValue(106, { format: "number", unit: "ms" })).toBe("106ms");
  });

  it("initializes, discovers options, and filters cross-dataset rows", () => {
    expect(initialDashboardFilters(BASE_DASHBOARD.filters)).toEqual({ region: "all", q: "" });
    expect(getDashboardFilterOptions(BASE_DASHBOARD.datasets, "region")).toEqual(["EU", "NA"]);

    const ds = BASE_DASHBOARD.datasets.sales!;
    expect(filterDashboardRows(ds, BASE_DASHBOARD.filters, { region: "all", q: "" })).toHaveLength(4);
    expect(filterDashboardRows(ds, BASE_DASHBOARD.filters, { region: "EU", q: "" })).toHaveLength(2);
    expect(filterDashboardRows(ds, BASE_DASHBOARD.filters, { region: "all", q: "q2" })).toHaveLength(2);

    const fieldSearch = [{ id: "s", label: "Q", field: "quarter", type: "search" as const }];
    expect(filterDashboardRows(ds, fieldSearch, { s: "q1" })).toHaveLength(2);
  });
});

describe("dashboard pure TS computations", () => {
  it("computes metric aggregates, deltas, percent-point scale, and higherIsBetter polarity", () => {
    const ds = BASE_DASHBOARD.datasets.sales!;
    const mrr = computeMetricWidget(BASE_DASHBOARD.widgets[0] as Extract<DashboardContent["widgets"][number], { type: "metric" }>, ds, ds.rows);
    expect(mrr.value).toBe(180000);
    expect(mrr.formattedValue).toBe("$180K");
    expect(mrr.deltaText).toBe("+20.0%");
    expect(mrr.direction).toBe("up");
    expect(mrr.positive).toBe(true);

    const churn = computeMetricWidget(BASE_DASHBOARD.widgets[1] as Extract<DashboardContent["widgets"][number], { type: "metric" }>, ds, ds.rows);
    expect(churn.formattedValue).toBe("1.9%");
    expect(churn.deltaText).toBe("-0.4pp");
    expect(churn.direction).toBe("down");
    expect(churn.positive).toBe(true);

    const latency = computeMetricWidget(BASE_DASHBOARD.widgets[2] as Extract<DashboardContent["widgets"][number], { type: "metric" }>, ds, ds.rows);
    expect(latency.formattedValue).toBe("115ms");
    expect(latency.direction).toBe("down");
    expect(latency.positive).toBe(true);

    const countMetric = computeMetricWidget(
      { id: "c", type: "metric", dataset: "sales", value: "mrr", aggregate: "count" },
      ds,
      ds.rows,
    );
    expect(countMetric.value).toBe(4);
    expect(countMetric.deltaText).toBeNull();
    expect(countMetric.direction).toBe("flat");

    const minMaxLatest = (["min", "max", "latest"] as const).map((aggregate) =>
      computeMetricWidget({ id: aggregate, type: "metric", dataset: "sales", value: "mrr", aggregate }, ds, ds.rows).value,
    );
    expect(minMaxLatest).toEqual([50000, 120000, 60000]);

    const fracDs = {
      columns: [{ key: "p", label: "P" }, { key: "rate", label: "Rate", type: "percent" as const }],
      rows: [["A", 0.2], ["B", 0.25]],
    };
    const fracMetric = computeMetricWidget(
      { id: "f", type: "metric", dataset: "x", value: "rate", compare: "previous", higherIsBetter: false },
      fracDs,
      fracDs.rows,
    );
    expect(fracMetric.deltaText).toBe("+5.0pp");
    expect(fracMetric.positive).toBe(false);

    const zeroPrevDs = {
      columns: [{ key: "p", label: "P" }, { key: "v", label: "V", type: "number" as const }],
      rows: [["A", 0], ["B", 15]],
    };
    const zeroPrevMetric = computeMetricWidget(
      { id: "z", type: "metric", dataset: "x", value: "v", compare: "previous" },
      zeroPrevDs,
      zeroPrevDs.rows,
    );
    expect(zeroPrevMetric.deltaText).toBe("+15");

    const singleGroup = computeMetricWidget(
      { id: "s", type: "metric", dataset: "sales", value: "mrr", compare: "previous" },
      ds,
      ds.rows.slice(0, 2),
    );
    expect(singleGroup.value).toBe(150000);
    expect(singleGroup.delta).toBeNull();
  });

  it("computes charts (seriesBy & multi-y), progress aggregation + format inheritance, and sortable tables", () => {
    const sales = BASE_DASHBOARD.datasets.sales!;
    const pivoted = computeChartWidget(BASE_DASHBOARD.widgets[3] as Extract<DashboardContent["widgets"][number], { type: "bar" }>, sales, sales.rows);
    expect(pivoted.categories).toEqual(["Q1", "Q2"]);
    expect(pivoted.series).toEqual([
      { key: "NA", label: "NA", values: [100000, 120000] },
      { key: "EU", label: "EU", values: [50000, 60000] },
    ]);

    const multiY = computeChartWidget(
      { id: "l", type: "line", dataset: "sales", x: "quarter", y: ["mrr", "latency"] },
      sales,
      sales.rows,
    );
    expect(multiY.series.map((s) => s.label)).toEqual(["MRR", "Latency"]);
    expect(multiY.series[0]?.values).toEqual([150000, 180000]);

    const goals = BASE_DASHBOARD.datasets.goals!;
    const progress = computeProgressWidget(BASE_DASHBOARD.widgets[4] as Extract<DashboardContent["widgets"][number], { type: "progress" }>, goals, goals.rows);
    expect(progress.items[0]).toMatchObject({
      label: "Pro",
      value: 65000,
      target: 70000,
      formattedValue: "€65K",
      formattedTarget: "€70K",
    });
    expect(progress.items[1]?.ratio).toBe(0);

    const table = computeTableWidget(BASE_DASHBOARD.widgets[5] as Extract<DashboardContent["widgets"][number], { type: "table" }>, sales, sales.rows);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]?.[2]).toBe(120000);

    const ascTable = computeTableWidget(
      { id: "t2", type: "table", dataset: "sales", columns: ["region", "mrr", "unknown"] },
      sales,
      [...sales.rows, ["Q3", null, null, null, null, null]],
      { key: "region", direction: "asc" },
    );
    expect(ascTable.columns.map((c) => c.key)).toEqual(["region", "mrr"]);
    expect(ascTable.rows[0]?.[1]).toBe("EU");
    expect(ascTable.rows.at(-1)?.[1]).toBeNull();
  });
});

describe("live state freshness, merge, and 0ms chat card excerpt", () => {
  it("enforces Gate-0 #2 freshness and safely merges valid live datasets", () => {
    expect(isDashboardStateFresh(null, "2026-12-26T12:00:00Z")).toBe(false);
    expect(isDashboardStateFresh({ state: {}, version: 0, updatedAt: "2026-12-26T13:00:00Z" }, "2026-12-26T12:00:00Z")).toBe(false);
    expect(isDashboardStateFresh({ state: {}, version: 1, updatedAt: "2026-12-26T11:59:59Z" }, "2026-12-26T12:00:00Z")).toBe(false);
    expect(isDashboardStateFresh({ state: {}, version: 1, updatedAt: "2026-12-26T12:00:00Z" }, "2026-12-26T12:00:00Z")).toBe(true);
    expect(isDashboardStateFresh({ state: {}, version: 1, updatedAt: null }, null)).toBe(true);
    expect(isDashboardStateFresh({ state: {}, version: 1, updatedAt: null }, "2026-12-26T12:00:00Z")).toBe(false);

    const merged = mergeDashboardLiveState(BASE_DASHBOARD, {
      asOf: "Dec 26 · 14:00 UTC",
      datasets: {
        sales: {
          ...BASE_DASHBOARD.datasets.sales!,
          asOf: undefined,
          rows: [["Q2", "NA", 250000, 1.5, 90, true]],
        },
        invalid: { bad: true },
      },
    });
    expect(merged.datasets.sales?.rows[0]?.[2]).toBe(250000);
    expect(merged.datasets.sales?.asOf).toBe("Dec 26 · 14:00 UTC");
    expect(merged.datasets.invalid).toBeUndefined();
    expect(mergeDashboardLiveState(BASE_DASHBOARD, null)).toBe(BASE_DASHBOARD);
  });

  it("encodes and round-trips up to 4 KPIs within 240 chars and falls back gracefully on plain text", () => {
    const excerpt = encodeDashboardCardExcerpt(BASE_DASHBOARD);
    expect(excerpt).toBeDefined();
    expect(excerpt!.length).toBeLessThanOrEqual(240);

    const parsed = parseDashboardCardExcerpt(excerpt);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({ label: "Total MRR", formattedValue: "$180K", deltaText: "+20.0%", deltaDirection: "up", positive: true });
    expect(parsed[1]).toEqual({ label: "Churn Rate", formattedValue: "1.9%", deltaText: "-0.4pp", deltaDirection: "down", positive: true });
    expect(parsed[2]?.formattedValue).toBe("115ms");

    const parsedNegative = parseDashboardCardExcerpt("Latency: 210ms △+25.0% · Revenue: $90K ▼-10.0% · NPS: 62 •0.0% · Plain: 42");
    expect(parsedNegative).toEqual([
      { label: "Latency", formattedValue: "210ms", deltaText: "+25.0%", deltaDirection: "up", positive: false },
      { label: "Revenue", formattedValue: "$90K", deltaText: "-10.0%", deltaDirection: "down", positive: false },
      { label: "NPS", formattedValue: "62", deltaText: "0.0%", deltaDirection: "flat", positive: undefined },
      { label: "Plain", formattedValue: "42" },
    ]);

    expect(parseDashboardCardExcerpt("Plain narrative description with no KPIs")).toEqual([]);
    expect(parseDashboardCardExcerpt(undefined)).toEqual([]);

    const descOnly = encodeDashboardCardExcerpt({
      description: "A".repeat(300),
      datasets: BASE_DASHBOARD.datasets,
      widgets: [BASE_DASHBOARD.widgets[6]!],
    }, 40);
    expect(descOnly).toBe(`${"A".repeat(39)}…`);
  });
});

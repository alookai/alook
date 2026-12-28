import rawChangelogSummaryEntries from "./changelog-summary.json";

export type ChangelogSummaryEntry = {
  readonly version: `v${number}.${number}.${number}`;
  readonly date: string;
  readonly summary: string;
  readonly highlightCount: number;
};

type LandingReleaseHeatmapBucket = 0 | readonly [count: number, versionRange: string];

export type LandingReleasePreview = {
  readonly anchorDate: string;
  readonly recent: readonly ChangelogSummaryEntry[];
  readonly buckets: readonly LandingReleaseHeatmapBucket[];
};

const HEATMAP_DAY_MS = 86_400_000;

export function buildLandingReleasePreview(
  entries: readonly ChangelogSummaryEntry[],
  days = 30,
): LandingReleasePreview {
  if (entries.length === 0 || days <= 0) return { anchorDate: "", recent: [], buckets: [] };
  const anchorDate = entries[0].date;
  const startMs = Date.parse(`${anchorDate}T00:00:00Z`) - (days - 1) * HEATMAP_DAY_MS;
  const byDate = new Map<string, ChangelogSummaryEntry[]>();
  for (const entry of entries) {
    const bucket = byDate.get(entry.date);
    if (bucket) bucket.push(entry);
    else byDate.set(entry.date, [entry]);
  }
  const buckets: LandingReleaseHeatmapBucket[] = Array.from({ length: days }, (_, i) => {
    const date = new Date(startMs + i * HEATMAP_DAY_MS).toISOString().slice(0, 10);
    const dayEntries = byDate.get(date);
    if (!dayEntries || dayEntries.length === 0) return 0;
    const oldest = dayEntries[dayEntries.length - 1].version;
    const newest = dayEntries[0].version;
    return [dayEntries.length, dayEntries.length === 1 ? newest : `${oldest} – ${newest}`];
  });
  return { anchorDate, recent: entries.slice(0, 5), buckets };
}

export const LANDING_RELEASE_ENTRIES: readonly ChangelogSummaryEntry[] =
  rawChangelogSummaryEntries as readonly ChangelogSummaryEntry[];

export const LANDING_RELEASE_PREVIEW: LandingReleasePreview =
  buildLandingReleasePreview(LANDING_RELEASE_ENTRIES);

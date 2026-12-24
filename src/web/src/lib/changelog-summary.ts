import rawChangelogSummaryEntries from "./changelog-summary.json";

export type ChangelogSummaryEntry = {
  readonly version: `v${number}.${number}.${number}`;
  readonly date: string;
  readonly summary: string;
  readonly highlightCount: number;
};

export const LANDING_RELEASE_ENTRIES: readonly ChangelogSummaryEntry[] =
  rawChangelogSummaryEntries as readonly ChangelogSummaryEntry[];

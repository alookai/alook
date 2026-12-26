import rawChangelogEntries from "./changelog.json";

export type ChangelogEntry = {
  readonly version: `v${number}.${number}.${number}`;
  readonly date: string;
  readonly summary: string;
  readonly highlights: readonly string[];
  readonly releaseUrl: `https://github.com/alookai/alook/releases/tag/v${number}.${number}.${number}`;
};

export const CHANGELOG_ENTRIES: readonly ChangelogEntry[] =
  rawChangelogEntries as readonly ChangelogEntry[];

export const LATEST_CHANGELOG_DATE = CHANGELOG_ENTRIES[0].date;

export function formatChangelogDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

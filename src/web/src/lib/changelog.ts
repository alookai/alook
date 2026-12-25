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

type ChangelogTextSegment = {
  readonly text: string;
  readonly code: boolean;
};

export function parseChangelogInlineCode(text: string): readonly ChangelogTextSegment[] {
  const segments: ChangelogTextSegment[] = [];
  let pos = 0;
  let plainStart = 0;

  while (pos < text.length) {
    const open = text.indexOf("`", pos);
    if (open === -1) break;
    const close = text.indexOf("`", open + 1);
    if (close === -1) break;
    if (close === open + 1) {
      pos = close + 1;
      continue;
    }
    if (open > plainStart) {
      segments.push({ text: text.slice(plainStart, open), code: false });
    }
    segments.push({ text: text.slice(open + 1, close), code: true });
    pos = close + 1;
    plainStart = pos;
  }

  if (plainStart < text.length || segments.length === 0) {
    segments.push({ text: text.slice(plainStart), code: false });
  }
  return segments;
}

export function formatChangelogDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

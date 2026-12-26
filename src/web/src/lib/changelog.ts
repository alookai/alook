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
  readonly strong?: boolean;
};

export function parseChangelogInlineCode(text: string): readonly ChangelogTextSegment[] {
  const segments: ChangelogTextSegment[] = [];
  let pos = 0;
  let plainStart = 0;

  while (pos < text.length) {
    const nextCode = text.indexOf("`", pos);
    const nextStrong = text.indexOf("**", pos);

    if (nextCode === -1 && nextStrong === -1) break;

    const pickCode = nextCode !== -1 && (nextStrong === -1 || nextCode < nextStrong);
    if (pickCode) {
      const close = text.indexOf("`", nextCode + 1);
      if (close === -1) {
        pos = nextCode + 1;
        continue;
      }
      if (close === nextCode + 1) {
        pos = close + 1;
        continue;
      }
      if (nextCode > plainStart) {
        segments.push({ text: text.slice(plainStart, nextCode), code: false });
      }
      segments.push({ text: text.slice(nextCode + 1, close), code: true });
      pos = close + 1;
      plainStart = pos;
    } else {
      const close = text.indexOf("**", nextStrong + 2);
      if (close === -1) {
        pos = nextStrong + 2;
        continue;
      }
      if (close === nextStrong + 2) {
        pos = close + 2;
        continue;
      }
      if (nextStrong > plainStart) {
        segments.push({ text: text.slice(plainStart, nextStrong), code: false });
      }
      segments.push({ text: text.slice(nextStrong + 2, close), code: false, strong: true });
      pos = close + 2;
      plainStart = pos;
    }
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

export type ReleaseVersion = readonly [major: number, minor: number, patch: number];

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

const RELEASE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SEMVER_RE =
  /^(?:[A-Za-z][A-Za-z0-9._-]*\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\s+\([^)]+\))?$/i;
const CALVER_RE =
  /^(?:[A-Za-z][A-Za-z0-9._-]*\s+)?v?(20\d{2})\.(0?[1-9]|1[0-2])\.(0?[1-9]|[12]\d|3[01])(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:\s+\([^)]+\))?$/i;
const NUM_RE = /^(0|[1-9]\d*)$/;

function toTuple(match: RegExpExecArray | null): [number, number, number] | null {
  if (!match) return null;
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

export function parseReleaseVersion(value: string): ReleaseVersion | null {
  return toTuple(RELEASE_RE.exec(value));
}

export function parseStableSemver(version: string): [number, number, number] | null {
  return toTuple(STABLE_RE.exec(version));
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const match = SEMVER_RE.exec(trimmed);
  const core = toTuple(match);
  if (!core || !match) return null;
  return {
    major: core[0],
    minor: core[1],
    patch: core[2],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareVersions(a: ReleaseVersion, b: ReleaseVersion): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function releaseVersionGte(a: string, b: string): boolean {
  const parsedA = parseReleaseVersion(a);
  const parsedB = parseReleaseVersion(b);
  return parsedA !== null && parsedB !== null && compareVersions(parsedA, parsedB) >= 0;
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  const core = compareVersions([a.major, a.minor, a.patch], [b.major, b.minor, b.patch]);
  if (core !== 0) return Math.sign(core);
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const aPart = a.prerelease[i];
    const bPart = b.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = NUM_RE.test(aPart);
    const bNum = NUM_RE.test(bPart);
    if (aNum && bNum) {
      if (aPart.length !== bPart.length) return aPart.length > bPart.length ? 1 : -1;
      return aPart > bPart ? 1 : -1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aPart > bPart ? 1 : -1;
  }
  return 0;
}

function parseCalendarVersion(raw: string | null | undefined): ReleaseVersion | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const match = CALVER_RE.exec(trimmed);
  return toTuple(match);
}

export function hasNewerSemver(
  current: string | null | undefined,
  latest: string | null | undefined,
): boolean {
  if (latest == null) return false;
  const calCurrent = parseCalendarVersion(current);
  const calLatest = parseCalendarVersion(latest);
  if (calCurrent && calLatest) {
    return compareVersions(calLatest, calCurrent) > 0;
  }
  const parsedCurrent = parseSemver(current);
  const parsedLatest = parseSemver(latest);
  return parsedCurrent !== null && parsedLatest !== null && compareSemver(parsedLatest, parsedCurrent) > 0;
}

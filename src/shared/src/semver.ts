export type ReleaseVersion = readonly [major: number, minor: number, patch: number];

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SEMVER_PATTERN =
  /^(?:[A-Za-z][A-Za-z0-9._-]*\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\s+\([^)]+\))?$/i;
const NUMERIC_ID_PATTERN = /^(0|[1-9]\d*)$/;

function parseCoreTuple(m1: string | undefined, m2: string | undefined, m3: string | undefined): [number, number, number] | null {
  const tuple: [number, number, number] = [Number(m1), Number(m2), Number(m3)];
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

export function parseReleaseVersion(value: string): ReleaseVersion | null {
  const match = RELEASE_VERSION_PATTERN.exec(value);
  return match ? parseCoreTuple(match[1], match[2], match[3]) : null;
}

export function parseStableSemver(version: string): [number, number, number] | null {
  const match = STABLE_SEMVER_PATTERN.exec(version);
  return match ? parseCoreTuple(match[1], match[2], match[3]) : null;
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) return null;
  const core = parseCoreTuple(match[1], match[2], match[3]);
  if (!core) return null;
  return { major: core[0], minor: core[1], patch: core[2], prerelease: match[4] ? match[4].split(".") : [] };
}

export function compareSemverTuples(a: ReleaseVersion, b: ReleaseVersion): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

export function releaseVersionGte(a: string, b: string): boolean {
  const parsedA = parseReleaseVersion(a);
  const parsedB = parseReleaseVersion(b);
  return parsedA !== null && parsedB !== null && compareSemverTuples(parsedA, parsedB) >= 0;
}

function comparePrereleaseId(a: string, b: string): number {
  const aNum = NUMERIC_ID_PATTERN.test(a);
  const bNum = NUMERIC_ID_PATTERN.test(b);
  if (aNum && bNum) {
    // NUMERIC_ID_PATTERN forbids leading zeros, so length-then-lex compare is exact for arbitrary digit lengths.
    if (a.length !== b.length) return a.length > b.length ? 1 : -1;
    return a === b ? 0 : a > b ? 1 : -1;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a === b ? 0 : a > b ? 1 : -1;
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  const core = compareSemverTuples([a.major, a.minor, a.patch], [b.major, b.minor, b.patch]);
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
    const cmp = comparePrereleaseId(aPart, bPart);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function hasNewerSemver(
  currentVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  if (latestVersion == null) return false;
  const current = parseSemver(currentVersion);
  const latest = parseSemver(latestVersion);
  return current !== null && latest !== null && compareSemver(latest, current) > 0;
}

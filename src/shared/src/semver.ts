export type ReleaseVersion = readonly [major: number, minor: number, patch: number];
export interface ParsedSemver { readonly major: number; readonly minor: number; readonly patch: number; readonly prerelease: readonly string[] }

const RELEASE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SEMVER_RE = /^(?:[A-Za-z][A-Za-z0-9._-]*\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\s+\([^)]+\))?$/i;
const NUM_RE = /^(0|[1-9]\d*)$/;

const toTuple = (m: RegExpExecArray | null): [number, number, number] | null => {
  if (!m) return null;
  const t: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return t.every(Number.isSafeInteger) ? t : null;
};

export const parseReleaseVersion = (v: string): ReleaseVersion | null => toTuple(RELEASE_RE.exec(v));
export const parseStableSemver = (v: string): [number, number, number] | null => toTuple(STABLE_RE.exec(v));

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const m = raw?.trim() ? SEMVER_RE.exec(raw.trim()) : null;
  const core = toTuple(m);
  return core ? { major: core[0], minor: core[1], patch: core[2], prerelease: m![4] ? m![4].split(".") : [] } : null;
}

export function compareVersions(a: ReleaseVersion, b: ReleaseVersion): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function releaseVersionGte(a: string, b: string): boolean {
  const pa = parseReleaseVersion(a), pb = parseReleaseVersion(b);
  return pa !== null && pb !== null && compareVersions(pa, pb) >= 0;
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  const core = compareVersions([a.major, a.minor, a.patch], [b.major, b.minor, b.patch]);
  if (core !== 0) return Math.sign(core);
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length - a.prerelease.length === 0 ? 0 : a.prerelease.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i += 1) {
    const ap = a.prerelease[i], bp = b.prerelease[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    const an = NUM_RE.test(ap), bn = NUM_RE.test(bp);
    if (an && bn) return ap.length !== bp.length ? (ap.length > bp.length ? 1 : -1) : (ap > bp ? 1 : -1);
    return an !== bn ? (an ? -1 : 1) : (ap > bp ? 1 : -1);
  }
  return 0;
}

export function hasNewerSemver(current: string | null | undefined, latest: string | null | undefined): boolean {
  if (latest == null) return false;
  const c = parseSemver(current), l = parseSemver(latest);
  return c !== null && l !== null && compareSemver(l, c) > 0;
}

import type { RuntimeInstallMethod } from "@alook/shared"

export interface ParsedRuntimeSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

const RUNTIME_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?(?:\s+\([^)]+\))?$/i

const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/

export function parseRuntimeSemver(raw: string | null | undefined): ParsedRuntimeSemver | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = RUNTIME_SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (![major, minor, patch].every(Number.isSafeInteger)) return null
  const prerelease = match[4] ? match[4].split(".") : []
  return { major, minor, patch, prerelease }
}

function comparePrereleaseIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC_ID_RE.test(a)
  const bNumeric = NUMERIC_ID_RE.test(b)
  if (aNumeric && bNumeric) {
    const diff = Number(a) - Number(b)
    return diff === 0 ? 0 : diff > 0 ? 1 : -1
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  if (a === b) return 0
  return a > b ? 1 : -1
}

function compareParsedSemver(a: ParsedRuntimeSemver, b: ParsedRuntimeSemver): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < maxLen; i += 1) {
    const aPart = a.prerelease[i]
    const bPart = b.prerelease[i]
    if (aPart === undefined) return -1
    if (bPart === undefined) return 1
    const cmp = comparePrereleaseIdentifier(aPart, bPart)
    if (cmp !== 0) return cmp
  }
  return 0
}

export function hasNewerRuntimeVersion(
  currentVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  if (latestVersion == null) return false
  const current = parseRuntimeSemver(currentVersion)
  const latest = parseRuntimeSemver(latestVersion)
  if (!current || !latest) return false
  return compareParsedSemver(latest, current) > 0
}

export function formatRuntimeVersion(version: string | null | undefined): string | null {
  if (!version) return null
  const trimmed = version.trim()
  if (!trimmed) return null
  const parsed = parseRuntimeSemver(trimmed)
  if (parsed) {
    const base = `v${parsed.major}.${parsed.minor}.${parsed.patch}`
    return parsed.prerelease.length > 0 ? `${base}-${parsed.prerelease.join(".")}` : base
  }
  if (/^v\d/i.test(trimmed)) return `v${trimmed.slice(1)}`
  if (/^\d/.test(trimmed)) return `v${trimmed}`
  return trimmed
}

export function formatInstallMethodLabel(
  installMethod: RuntimeInstallMethod | null | undefined,
): string | null {
  switch (installMethod) {
    case "npm":
      return "Installed via npm"
    case "pnpm":
      return "Installed via pnpm"
    case "brew":
      return "Installed via Homebrew"
    case "native":
      return "Installed natively"
    case "app_managed":
      return "Managed by its desktop app"
    default:
      return null
  }
}

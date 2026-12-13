export const API_RELEASE_CACHE_SECONDS = 300
export const API_RELEASE_MANIFEST_KV_KEY = "public:releases:manifest:v1"
export const API_RELEASE_MANIFEST_MAX_BYTES = 512 * 1024
const API_RELEASE_NOTES_MAX_CHARS = 64 * 1024

const RELEASE_SIGNATURE_MAX_CHARS = 8 * 1024
const GITHUB_RELEASE_DOWNLOAD_PREFIX = "/alookai/alook/releases/download/"
const ISO_8601_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const SAFE_ERROR_KINDS = new Set(["AbortError", "TimeoutError", "TypeError", "SyntaxError", "RangeError"])

const DOWNLOAD_TARGETS = [
  { id: "mac-arm", suffix: "_aarch64.dmg" },
  { id: "mac-intel", suffix: "_x64.dmg" },
  { id: "windows-exe", suffix: "_x64-setup.exe" },
  { id: "windows-msi", suffix: "_x64_en-US.msi" },
  { id: "linux-deb", suffix: "_amd64.deb" },
  { id: "linux-rpm", suffix: ".x86_64.rpm" },
  { id: "linux-appimage", suffix: "_amd64.AppImage" },
  { id: "android-apk", suffix: "_android.apk" },
] as const

type ApiDownloadTargetId = (typeof DOWNLOAD_TARGETS)[number]["id"]
type ApiDownloadInstaller = { id: ApiDownloadTargetId; version: string; url: string; bytes: number }

interface DesktopUpdaterPlatformSpec {
  suffix: string
  architecture: RegExp
}

const DESKTOP_UPDATER_PLATFORM_MAP = {
  "darwin-aarch64-app": {
    suffix: ".app.tar.gz",
    architecture: /(?:^|[._-])aarch64(?:[._-]|$)/i,
  },
  "darwin-x86_64-app": {
    suffix: ".app.tar.gz",
    architecture: /(?:^|[._-])(?:x64|x86_64)(?:[._-]|$)/i,
  },
  "linux-x86_64-appimage": {
    suffix: ".AppImage",
    architecture: /(?:^|[._-])(?:amd64|x64|x86_64)(?:[._-]|$)/i,
  },
  "linux-x86_64-deb": {
    suffix: ".deb",
    architecture: /(?:^|[._-])(?:amd64|x64|x86_64)(?:[._-]|$)/i,
  },
  "linux-x86_64-rpm": {
    suffix: ".rpm",
    architecture: /(?:^|[._-])(?:amd64|x64|x86_64)(?:[._-]|$)/i,
  },
  "linux-aarch64-appimage": {
    suffix: ".AppImage",
    architecture: /(?:^|[._-])(?:aarch64|arm64)(?:[._-]|$)/i,
  },
  "linux-aarch64-deb": {
    suffix: ".deb",
    architecture: /(?:^|[._-])(?:aarch64|arm64)(?:[._-]|$)/i,
  },
  "linux-aarch64-rpm": {
    suffix: ".rpm",
    architecture: /(?:^|[._-])(?:aarch64|arm64)(?:[._-]|$)/i,
  },
  "windows-x86_64-msi": {
    suffix: ".msi",
    architecture: /(?:^|[._-])(?:x64|x86_64)(?:[._-]|$)/i,
  },
  "windows-x86_64-nsis": {
    suffix: "-setup.exe",
    architecture: /(?:^|[._-])(?:x64|x86_64)(?:[._-]|$)/i,
  },
  "windows-aarch64-msi": {
    suffix: ".msi",
    architecture: /(?:^|[._-])(?:aarch64|arm64)(?:[._-]|$)/i,
  },
  "windows-aarch64-nsis": {
    suffix: "-setup.exe",
    architecture: /(?:^|[._-])(?:aarch64|arm64)(?:[._-]|$)/i,
  },
} as const satisfies Record<string, DesktopUpdaterPlatformSpec>

export type ApiDesktopUpdaterPlatformKey = keyof typeof DESKTOP_UPDATER_PLATFORM_MAP

interface DesktopUpdaterPlatformEntry {
  url: string
  signature: string
}

interface DesktopUpdaterManifest {
  version: string
  notes: string
  pub_date: string | null
  platforms: Partial<Record<ApiDesktopUpdaterPlatformKey, DesktopUpdaterPlatformEntry>>
}

interface ApiReleaseManifest {
  schemaVersion: 1
  syncedAt: string
  installers: ApiDownloadInstaller[]
  desktopUpdater: DesktopUpdaterManifest | null
}

export type ApiReleaseManifestValidationResult =
  | { ok: true; manifest: ApiReleaseManifest }
  | { ok: false; error: string }

export type ApiReleaseManifestKvReadResult =
  | { status: "ok"; manifest: ApiReleaseManifest }
  | { status: "missing" }
  | { status: "corrupt"; reason: string }
  | { status: "error"; errorKind: string }

const DOWNLOAD_TARGET_BY_ID = new Map(DOWNLOAD_TARGETS.map((target) => [target.id, target]))

export function parseStableSemver(version: string): [number, number, number] | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

export function isDesktopUpdaterPlatformKey(value: string): value is ApiDesktopUpdaterPlatformKey {
  return Object.prototype.hasOwnProperty.call(DESKTOP_UPDATER_PLATFORM_MAP, value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_8601_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value))
}

function parseGitHubReleaseDownloadUrl(rawUrl: unknown, expectedVersion: string): { href: string; assetName: string } | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (
    parsed.origin !== "https://github.com"
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    return null
  }
  const tag = `v${expectedVersion}`
  const expectedPrefix = `${GITHUB_RELEASE_DOWNLOAD_PREFIX}${encodeURIComponent(tag)}/`
  if (!parsed.pathname.startsWith(expectedPrefix)) return null
  const encodedAssetName = parsed.pathname.slice(expectedPrefix.length)
  if (!encodedAssetName || encodedAssetName.includes("/")) return null
  let assetName: string
  try {
    assetName = decodeURIComponent(encodedAssetName)
  } catch {
    return null
  }
  if (!assetName || assetName.includes("/") || assetName === "." || assetName === "..") return null
  if (parsed.pathname !== `${expectedPrefix}${encodeURIComponent(assetName)}`) return null
  return { href: parsed.href, assetName }
}

function matchesInstallerAssetName(targetId: ApiDownloadTargetId, version: string, assetName: string): boolean {
  const target = DOWNLOAD_TARGET_BY_ID.get(targetId)
  if (!target) return false
  if (targetId === "linux-rpm") {
    const prefix = `Alook-${version}-`
    return assetName.startsWith(prefix) && /^\d+\.x86_64\.rpm$/.test(assetName.slice(prefix.length))
  }
  return assetName === `Alook_${version}${target.suffix}`
}

function matchesUpdaterAssetName(platformKey: ApiDesktopUpdaterPlatformKey, assetName: string): boolean {
  const spec = DESKTOP_UPDATER_PLATFORM_MAP[platformKey]
  return !assetName.endsWith(".sig") && assetName.endsWith(spec.suffix) && spec.architecture.test(assetName)
}

function validateInstallerEntry(
  entry: unknown,
  seenIds: Set<ApiDownloadTargetId>,
): { ok: true; installer: ApiDownloadInstaller } | { ok: false; error: string } {
  if (!isPlainRecord(entry)) return { ok: false, error: "Installer entry must be an object" }
  const { id, version, url, bytes } = entry
  if (typeof id !== "string" || !DOWNLOAD_TARGET_BY_ID.has(id as ApiDownloadTargetId)) {
    return { ok: false, error: "Installer entry has unsupported target id" }
  }
  const targetId = id as ApiDownloadTargetId
  if (seenIds.has(targetId)) {
    return { ok: false, error: `Duplicate installer id: ${targetId}` }
  }
  if (typeof version !== "string" || !parseStableSemver(version)) {
    return { ok: false, error: `Installer ${targetId} has invalid version` }
  }
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) {
    return { ok: false, error: `Installer ${targetId} has invalid byte size` }
  }
  const parsedUrl = parseGitHubReleaseDownloadUrl(url, version)
  if (!parsedUrl || !matchesInstallerAssetName(targetId, version, parsedUrl.assetName)) {
    return { ok: false, error: `Installer ${targetId} has invalid release download URL` }
  }
  seenIds.add(targetId)
  return {
    ok: true,
    installer: {
      id: targetId,
      version,
      url: parsedUrl.href,
      bytes,
    },
  }
}

function validateDesktopUpdater(
  value: unknown,
): { ok: true; desktopUpdater: DesktopUpdaterManifest | null } | { ok: false; error: string } {
  if (value === null) return { ok: true, desktopUpdater: null }
  if (!isPlainRecord(value)) return { ok: false, error: "desktopUpdater must be an object or null" }

  const { version, notes, pub_date, platforms } = value
  if (typeof version !== "string" || !parseStableSemver(version)) {
    return { ok: false, error: "desktopUpdater.version must be a stable semver string" }
  }
  if (typeof notes !== "string" || notes.length > API_RELEASE_NOTES_MAX_CHARS) {
    return { ok: false, error: "desktopUpdater.notes must be a string within length limit" }
  }
  if (pub_date !== null && !isIsoTimestamp(pub_date)) {
    return { ok: false, error: "desktopUpdater.pub_date must be null or an ISO-8601 timestamp" }
  }
  if (!isPlainRecord(platforms)) {
    return { ok: false, error: "desktopUpdater.platforms must be an object" }
  }
  const platformKeys = Object.keys(platforms)
  if (platformKeys.length === 0) {
    return { ok: false, error: "desktopUpdater.platforms must include at least one platform" }
  }

  const normalizedPlatforms: Partial<Record<ApiDesktopUpdaterPlatformKey, DesktopUpdaterPlatformEntry>> = {}
  for (const key of platformKeys) {
    if (!isDesktopUpdaterPlatformKey(key)) {
      return { ok: false, error: `Unsupported desktopUpdater platform key: ${key}` }
    }
    const entry = platforms[key]
    if (!isPlainRecord(entry)) {
      return { ok: false, error: `desktopUpdater.platforms.${key} must be an object` }
    }
    const parsedUrl = parseGitHubReleaseDownloadUrl(entry.url, version)
    if (!parsedUrl || !matchesUpdaterAssetName(key, parsedUrl.assetName)) {
      return { ok: false, error: `desktopUpdater.platforms.${key}.url is invalid` }
    }
    if (typeof entry.signature !== "string") {
      return { ok: false, error: `desktopUpdater.platforms.${key}.signature must be a string` }
    }
    const signature = entry.signature.trim()
    if (!signature || signature.length > RELEASE_SIGNATURE_MAX_CHARS) {
      return { ok: false, error: `desktopUpdater.platforms.${key}.signature must be non-empty and bounded` }
    }
    normalizedPlatforms[key] = {
      url: parsedUrl.href,
      signature,
    }
  }

  return {
    ok: true,
    desktopUpdater: {
      version,
      notes,
      pub_date,
      platforms: normalizedPlatforms,
    },
  }
}

export function validateReleaseManifest(input: unknown): ApiReleaseManifestValidationResult {
  if (!isPlainRecord(input)) {
    return { ok: false, error: "Manifest must be a JSON object" }
  }
  if (input.schemaVersion !== 1) {
    return { ok: false, error: "Unsupported manifest schemaVersion" }
  }
  if (!isIsoTimestamp(input.syncedAt)) {
    return { ok: false, error: "Manifest syncedAt must be an ISO-8601 timestamp" }
  }
  if (!Array.isArray(input.installers) || input.installers.length > DOWNLOAD_TARGETS.length) {
    return { ok: false, error: "Manifest installers must be a valid array" }
  }

  const seenIds = new Set<ApiDownloadTargetId>()
  const installers: ApiDownloadInstaller[] = []
  for (const entry of input.installers) {
    const validated = validateInstallerEntry(entry, seenIds)
    if (!validated.ok) return validated
    installers.push(validated.installer)
  }

  const desktopUpdaterResult = validateDesktopUpdater(input.desktopUpdater)
  if (!desktopUpdaterResult.ok) return desktopUpdaterResult

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      syncedAt: input.syncedAt,
      installers,
      desktopUpdater: desktopUpdaterResult.desktopUpdater,
    },
  }
}

function safeErrorKind(error: unknown): string {
  try {
    if (error instanceof Error && SAFE_ERROR_KINDS.has(error.name)) {
      return error.name
    }
  } catch {
    return "Error"
  }
  return "Error"
}

export async function readReleaseManifestFromKv(kv: KVNamespace): Promise<ApiReleaseManifestKvReadResult> {
  let raw: string | null
  try {
    raw = await kv.get(API_RELEASE_MANIFEST_KV_KEY, "text")
  } catch (error) {
    return { status: "error", errorKind: safeErrorKind(error) }
  }
  if (raw === null) {
    return { status: "missing" }
  }
  if (new TextEncoder().encode(raw).byteLength > API_RELEASE_MANIFEST_MAX_BYTES) {
    return { status: "corrupt", reason: "payload_too_large" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: "corrupt", reason: "invalid_json" }
  }
  const validated = validateReleaseManifest(parsed)
  if (!validated.ok) {
    return { status: "corrupt", reason: "invalid_schema" }
  }
  return { status: "ok", manifest: validated.manifest }
}

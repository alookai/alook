import {
  DAEMON_TAG_RE,
  GITHUB_REPO_SLUG,
  RELEASE_HOST_MAX_BYTES,
  type ReleaseHostChannel,
  type ReleaseHostChannelRoute,
} from "./routes"
import {
  RELEASE_HOST_USER_AGENT,
  cancelResponseBodySafely,
  fetchAllowlistedAsset,
  parseStrictContentLength,
  readBoundedResponseBytes,
  type ReleaseHostFetchFn,
} from "./upstream"

export const CHANNEL_MANIFEST_TTL_MS = 60_000
export const CHANNEL_ERROR_BACKOFF_MS = 30_000
const GITHUB_API_TIMEOUT_MS = 10_000
const GITHUB_RELEASES_LIST_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases?per_page=20`

interface ReleaseHostChannelPointer {
  readonly schemaVersion: 1
  readonly channel: ReleaseHostChannel
  readonly tag: string
  readonly manifestKey: string
  readonly sigKey: string
  readonly githubEtag: string | null
  readonly checkedAtMs: number
  readonly retryAfterMs?: number
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

interface GitHubReleaseRecord {
  readonly tag_name?: unknown
  readonly draft?: unknown
  readonly prerelease?: unknown
  readonly assets?: unknown
}

export function channelPointerKey(channel: ReleaseHostChannel): string {
  return `daemon/channels/${channel}/pointer.json`
}

function parseSemverFromDaemonTag(tag: string): ParsedSemver | null {
  const match = DAEMON_TAG_RE.exec(tag)
  if (!match) {
    return null
  }
  const raw = match[1]
  const dashIndex = raw.indexOf("-")
  const core = dashIndex >= 0 ? raw.slice(0, dashIndex) : raw
  const pre = dashIndex >= 0 ? raw.slice(dashIndex + 1).split(".") : []
  const [majorStr, minorStr, patchStr] = core.split(".")
  const major = Number(majorStr)
  const minor = Number(minorStr)
  const patch = Number(patchStr)
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return { major, minor, patch, prerelease: pre }
}

function comparePrereleaseIdentifiers(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 0
  }
  if (a.length === 0) {
    return 1
  }
  if (b.length === 0) {
    return -1
  }
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= a.length) {
      return -1
    }
    if (i >= b.length) {
      return 1
    }
    const left = a[i]
    const right = b[i]
    if (left === right) {
      continue
    }
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) {
      return Number(left) - Number(right)
    }
    if (leftNum) {
      return -1
    }
    if (rightNum) {
      return 1
    }
    return left < right ? -1 : 1
  }
  return 0
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) {
    return a.major - b.major
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor
  }
  if (a.patch !== b.patch) {
    return a.patch - b.patch
  }
  return comparePrereleaseIdentifiers(a.prerelease, b.prerelease)
}

function extractAssetNames(rawAssets: unknown): Set<string> {
  const names = new Set<string>()
  if (!Array.isArray(rawAssets)) {
    return names
  }
  for (const item of rawAssets) {
    if (item && typeof item === "object" && "name" in item && typeof item.name === "string") {
      names.add(item.name)
    }
  }
  return names
}

function selectLatestChannelTag(
  releases: unknown,
  route: ReleaseHostChannelRoute,
): string | null {
  if (!Array.isArray(releases)) {
    return null
  }
  let bestTag: string | null = null
  let bestSemver: ParsedSemver | null = null

  for (const raw of releases) {
    if (!raw || typeof raw !== "object") {
      continue
    }
    const release = raw as GitHubReleaseRecord
    if (release.draft !== false || typeof release.tag_name !== "string") {
      continue
    }
    const parsed = parseSemverFromDaemonTag(release.tag_name)
    if (!parsed) {
      continue
    }
    const isPrerelease = release.prerelease === true || parsed.prerelease.length > 0
    if (route.channel === "stable" && isPrerelease) {
      continue
    }
    if (route.channel === "prerelease" && !isPrerelease) {
      continue
    }
    const assetNames = extractAssetNames(release.assets)
    if (!assetNames.has(route.manifestFilename) || !assetNames.has(route.sigFilename)) {
      continue
    }
    if (!bestSemver || compareSemver(parsed, bestSemver) > 0) {
      bestTag = release.tag_name
      bestSemver = parsed
    }
  }

  return bestTag
}

function isValidPointer(
  raw: unknown,
  expectedChannel: ReleaseHostChannel,
): raw is ReleaseHostChannelPointer {
  if (!raw || typeof raw !== "object") {
    return false
  }
  const obj = raw as Record<string, unknown>
  return (
    obj.schemaVersion === 1
    && obj.channel === expectedChannel
    && typeof obj.tag === "string"
    && DAEMON_TAG_RE.test(obj.tag)
    && typeof obj.manifestKey === "string"
    && obj.manifestKey.startsWith(`daemon/releases/${obj.tag}/`)
    && typeof obj.sigKey === "string"
    && obj.sigKey.startsWith(`daemon/releases/${obj.tag}/`)
    && (obj.githubEtag === null || typeof obj.githubEtag === "string")
    && typeof obj.checkedAtMs === "number"
    && Number.isFinite(obj.checkedAtMs)
    && (obj.retryAfterMs === undefined || (typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs)))
  )
}

async function readChannelPointer(
  bucket: R2Bucket,
  channel: ReleaseHostChannel,
): Promise<ReleaseHostChannelPointer | null> {
  const object = await bucket.get(channelPointerKey(channel))
  if (!object) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(await object.text())
    return isValidPointer(parsed, channel) ? parsed : null
  } catch {
    return null
  }
}

async function writeChannelPointer(
  bucket: R2Bucket,
  pointer: ReleaseHostChannelPointer,
): Promise<void> {
  await bucket.put(channelPointerKey(pointer.channel), JSON.stringify(pointer), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  })
}

function isPointerFresh(pointer: ReleaseHostChannelPointer, nowMs: number): boolean {
  if (nowMs - pointer.checkedAtMs < CHANNEL_MANIFEST_TTL_MS) {
    return true
  }
  if (pointer.retryAfterMs !== undefined && nowMs < pointer.retryAfterMs) {
    return true
  }
  return false
}

export type ReleaseHostChannelResolution =
  | {
      readonly ok: true
      readonly r2Key: string
      readonly staleFallback: boolean
    }
  | {
      readonly ok: false
      readonly status: 404 | 502 | 503
      readonly message: string
    }

async function fetchManifestPairBytes(options: {
  readonly tag: string
  readonly route: ReleaseHostChannelRoute
  readonly fetchFn: ReleaseHostFetchFn
}): Promise<{ readonly manifestBytes: Uint8Array; readonly sigBytes: Uint8Array } | null> {
  const baseDownloadUrl = `https://github.com/${GITHUB_REPO_SLUG}/releases/download/${options.tag}`
  const [manifestFetch, sigFetch] = await Promise.all([
    fetchAllowlistedAsset({
      url: `${baseDownloadUrl}/${options.route.manifestFilename}`,
      method: "GET",
      upstreamKind: "github-release",
      maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
      fetchFn: options.fetchFn,
    }),
    fetchAllowlistedAsset({
      url: `${baseDownloadUrl}/${options.route.sigFilename}`,
      method: "GET",
      upstreamKind: "github-release",
      maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
      fetchFn: options.fetchFn,
    }),
  ])

  if (!manifestFetch.ok || !sigFetch.ok) {
    if (manifestFetch.ok) {
      cancelResponseBodySafely(manifestFetch.response)
    }
    if (sigFetch.ok) {
      cancelResponseBodySafely(sigFetch.response)
    }
    return null
  }

  const [manifestRead, sigRead] = await Promise.all([
    readBoundedResponseBytes(
      manifestFetch.response,
      RELEASE_HOST_MAX_BYTES.manifestJson,
      manifestFetch.contentLength,
    ),
    readBoundedResponseBytes(
      sigFetch.response,
      RELEASE_HOST_MAX_BYTES.minisig,
      sigFetch.contentLength,
    ),
  ])

  if (!manifestRead.ok || !sigRead.ok) {
    return null
  }
  if (manifestRead.bytes.byteLength === 0 || sigRead.bytes.byteLength === 0) {
    return null
  }

  // Validate UTF-8 JSON structure read-only; preserve exact verbatim signed bytes.
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(manifestRead.bytes)
    const parsed: unknown = JSON.parse(decoded)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    new TextDecoder("utf-8", { fatal: true }).decode(sigRead.bytes)
  } catch {
    return null
  }

  return {
    manifestBytes: manifestRead.bytes,
    sigBytes: sigRead.bytes,
  }
}

async function fallbackToStalePointer(
  bucket: R2Bucket,
  pointer: ReleaseHostChannelPointer | null,
  route: ReleaseHostChannelRoute,
  nowMs: number,
): Promise<ReleaseHostChannelResolution> {
  if (!pointer) {
    return { ok: false, status: 503, message: "Release manifest temporarily unavailable" }
  }
  const targetKey = route.part === "manifest" ? pointer.manifestKey : pointer.sigKey
  const existing = await bucket.head(targetKey)
  if (!existing) {
    return { ok: false, status: 503, message: "Release manifest temporarily unavailable" }
  }
  await writeChannelPointer(bucket, {
    ...pointer,
    retryAfterMs: nowMs + CHANNEL_ERROR_BACKOFF_MS,
  }).catch(() => undefined)
  return { ok: true, r2Key: targetKey, staleFallback: true }
}

export async function resolveChannelAssetKey(options: {
  readonly bucket: R2Bucket
  readonly route: ReleaseHostChannelRoute
  readonly fetchFn: ReleaseHostFetchFn
  readonly nowMs: number
}): Promise<ReleaseHostChannelResolution> {
  const { bucket, route, fetchFn, nowMs } = options
  const pointer = await readChannelPointer(bucket, route.channel)
  if (pointer && isPointerFresh(pointer, nowMs)) {
    const targetKey = route.part === "manifest" ? pointer.manifestKey : pointer.sigKey
    const exists = await bucket.head(targetKey)
    if (exists) {
      return {
        ok: true,
        r2Key: targetKey,
        staleFallback: pointer.retryAfterMs !== undefined && nowMs < pointer.retryAfterMs,
      }
    }
  }

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": RELEASE_HOST_USER_AGENT,
  }
  if (pointer?.githubEtag) {
    headers["If-None-Match"] = pointer.githubEtag
  }

  let apiResponse: Response
  try {
    apiResponse = await fetchFn(GITHUB_RELEASES_LIST_URL, {
      method: "GET",
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    })
  } catch {
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  if (apiResponse.status === 304 && pointer) {
    cancelResponseBodySafely(apiResponse)
    const targetKey = route.part === "manifest" ? pointer.manifestKey : pointer.sigKey
    const exists = await bucket.head(targetKey)
    if (exists) {
      await writeChannelPointer(bucket, {
        schemaVersion: 1,
        channel: pointer.channel,
        tag: pointer.tag,
        manifestKey: pointer.manifestKey,
        sigKey: pointer.sigKey,
        githubEtag: apiResponse.headers.get("etag") ?? pointer.githubEtag,
        checkedAtMs: nowMs,
      }).catch(() => undefined)
      return { ok: true, r2Key: targetKey, staleFallback: false }
    }
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  if (apiResponse.status !== 200) {
    cancelResponseBodySafely(apiResponse)
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  const apiLength = parseStrictContentLength(apiResponse.headers)
  if (apiLength === "invalid" || (apiLength !== null && apiLength > RELEASE_HOST_MAX_BYTES.githubApiList)) {
    cancelResponseBodySafely(apiResponse)
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  const apiHasEncoding = Boolean(
    apiResponse.headers.get("content-encoding")
    && apiResponse.headers.get("content-encoding")?.trim().toLowerCase() !== "identity",
  )
  const apiBytes = await readBoundedResponseBytes(
    apiResponse,
    RELEASE_HOST_MAX_BYTES.githubApiList,
    apiHasEncoding ? null : apiLength,
  )
  if (!apiBytes.ok) {
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  let parsedReleases: unknown
  try {
    parsedReleases = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(apiBytes.bytes))
  } catch {
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  const nextEtag = apiResponse.headers.get("etag") ?? pointer?.githubEtag ?? null
  const latestTag = selectLatestChannelTag(parsedReleases, route)
  if (!latestTag) {
    if (pointer) {
      return fallbackToStalePointer(bucket, pointer, route, nowMs)
    }
    return { ok: false, status: 404, message: "No published release for channel" }
  }

  const manifestKey = `daemon/releases/${latestTag}/${route.manifestFilename}`
  const sigKey = `daemon/releases/${latestTag}/${route.sigFilename}`
  const targetKey = route.part === "manifest" ? manifestKey : sigKey

  if (pointer && pointer.tag === latestTag) {
    const [hasManifest, hasSig] = await Promise.all([
      bucket.head(manifestKey),
      bucket.head(sigKey),
    ])
    if (hasManifest && hasSig) {
      await writeChannelPointer(bucket, {
        schemaVersion: 1,
        channel: route.channel,
        tag: latestTag,
        manifestKey,
        sigKey,
        githubEtag: nextEtag,
        checkedAtMs: nowMs,
      }).catch(() => undefined)
      return { ok: true, r2Key: targetKey, staleFallback: false }
    }
  }

  const pair = await fetchManifestPairBytes({ tag: latestTag, route, fetchFn })
  if (!pair) {
    return fallbackToStalePointer(bucket, pointer, route, nowMs)
  }

  // Persist both immutable signed artifacts before swapping the channel pointer.
  await Promise.all([
    bucket.put(manifestKey, pair.manifestBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    }),
    bucket.put(sigKey, pair.sigBytes, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    }),
  ])

  await writeChannelPointer(bucket, {
    schemaVersion: 1,
    channel: route.channel,
    tag: latestTag,
    manifestKey,
    sigKey,
    githubEtag: nextEtag,
    checkedAtMs: nowMs,
  })

  return { ok: true, r2Key: targetKey, staleFallback: false }
}

import {
  CHANNEL_ASSET_FILENAMES,
  DAEMON_TAG_RE,
  GITHUB_REPO_SLUG,
  MAX_DAEMON_TAG_LENGTH,
  RELEASE_HOST_MAX_BYTES,
  type ReleaseHostChannel,
  type ReleaseHostChannelRoute,
} from "./routes"
import {
  cancelResponseBodySafely,
  fetchAllowlistedAsset,
  readBoundedResponseBytes,
  type ReleaseHostFetchFn,
} from "./upstream"

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

interface ReleaseHostChannelPointer {
  readonly schemaVersion: 1
  readonly channel: ReleaseHostChannel
  readonly tag: string
  readonly manifestKey: string
  readonly sigKey: string
  readonly syncedAtMs?: number
  readonly checkedAtMs?: number
}

interface ReleaseHostParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

export type ReleaseHostChannelResolution =
  | { readonly ok: true; readonly manifestKey: string; readonly sigKey: string; readonly r2Key: string }
  | { readonly ok: false; readonly status: 503; readonly message: string }

export type ReleaseHostChannelSyncResult =
  | {
      readonly ok: true
      readonly channel: ReleaseHostChannel
      readonly tag: string
      readonly manifestKey: string
      readonly sigKey: string
      readonly manifestBytes: Uint8Array
      readonly sigBytes: Uint8Array
      readonly manifestEtag: string | null
      readonly sigEtag: string | null
      readonly syncedAtMs: number
    }
  | {
      readonly ok: false
      readonly status: 400 | 404 | 409 | 502
      readonly message: string
    }

export function channelPointerKey(channel: ReleaseHostChannel): string {
  return `daemon/channels/${channel}/pointer.json`
}

function parseSemverFromDaemonTag(tag: string): ReleaseHostParsedSemver | null {
  if (tag.length > MAX_DAEMON_TAG_LENGTH) {
    return null
  }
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

function compareSemver(a: ReleaseHostParsedSemver, b: ReleaseHostParsedSemver): number {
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

function isValidPointer(
  raw: unknown,
  expectedChannel: ReleaseHostChannel,
): raw is ReleaseHostChannelPointer {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false
  }
  const obj = raw as Record<string, unknown>
  if (
    obj.schemaVersion !== 1
    || obj.channel !== expectedChannel
    || typeof obj.tag !== "string"
    || parseSemverFromDaemonTag(obj.tag) === null
  ) {
    return false
  }
  const expectedFiles = CHANNEL_ASSET_FILENAMES[expectedChannel]
  const expectedManifestKey = `daemon/releases/${obj.tag}/${expectedFiles.manifestFilename}`
  const expectedSigKey = `daemon/releases/${obj.tag}/${expectedFiles.sigFilename}`
  if (obj.manifestKey !== expectedManifestKey || obj.sigKey !== expectedSigKey) {
    return false
  }
  const hasValidSyncedAt = typeof obj.syncedAtMs === "number" && Number.isFinite(obj.syncedAtMs)
  const hasValidCheckedAt = typeof obj.checkedAtMs === "number" && Number.isFinite(obj.checkedAtMs)
  return hasValidSyncedAt || hasValidCheckedAt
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

function validateSyncPayload(
  raw: unknown,
):
  | { readonly ok: true; readonly channel: ReleaseHostChannel; readonly tag: string; readonly semver: ReleaseHostParsedSemver }
  | { readonly ok: false; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Sync payload must be a JSON object" }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== "channel" && key !== "tag") {
      return { ok: false, message: "Sync payload contains unsupported fields" }
    }
  }
  if (obj.channel !== "stable" && obj.channel !== "prerelease") {
    return { ok: false, message: "Invalid release channel" }
  }
  if (typeof obj.tag !== "string") {
    return { ok: false, message: "Invalid daemon release tag" }
  }
  const semver = parseSemverFromDaemonTag(obj.tag)
  if (!semver) {
    return { ok: false, message: "Invalid daemon release tag" }
  }
  const isPrereleaseTag = semver.prerelease.length > 0
  if (obj.channel === "stable" && isPrereleaseTag) {
    return { ok: false, message: "Stable channel cannot point to a prerelease tag" }
  }
  if (obj.channel === "prerelease" && !isPrereleaseTag) {
    return { ok: false, message: "Prerelease channel requires a prerelease tag" }
  }
  return { ok: true, channel: obj.channel, tag: obj.tag, semver }
}

function isValidMinisigEnvelope(text: string): boolean {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/)
  if (lines.length !== 4) {
    return false
  }
  return (
    lines[0].startsWith("untrusted comment: ")
    && lines[1].length > 0
    && CANONICAL_BASE64_RE.test(lines[1])
    && lines[2].startsWith("trusted comment: ")
    && lines[3].length > 0
    && CANONICAL_BASE64_RE.test(lines[3])
  )
}

function validateManifestJson(
  raw: unknown,
  expectedChannel: ReleaseHostChannel,
  expectedTag: string,
): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1 || obj.channel !== expectedChannel) {
    return false
  }
  const daemon = obj.daemon
  if (!daemon || typeof daemon !== "object" || Array.isArray(daemon)) {
    return false
  }
  const daemonObj = daemon as Record<string, unknown>
  const expectedVersion = expectedTag.slice("daemon-v".length)
  return daemonObj.tag === expectedTag && daemonObj.version === expectedVersion
}

async function fetchManifestPairBytes(options: {
  readonly channel: ReleaseHostChannel
  readonly tag: string
  readonly fetchFn: ReleaseHostFetchFn
}): Promise<
  | { readonly ok: true; readonly manifestBytes: Uint8Array; readonly sigBytes: Uint8Array }
  | { readonly ok: false; readonly status: 404 | 502; readonly message: string }
> {
  const files = CHANNEL_ASSET_FILENAMES[options.channel]
  const baseDownloadUrl = `https://github.com/${GITHUB_REPO_SLUG}/releases/download/${options.tag}`
  const [manifestFetch, sigFetch] = await Promise.all([
    fetchAllowlistedAsset({
      url: `${baseDownloadUrl}/${files.manifestFilename}`,
      method: "GET",
      upstreamKind: "github-release",
      maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
      fetchFn: options.fetchFn,
    }),
    fetchAllowlistedAsset({
      url: `${baseDownloadUrl}/${files.sigFilename}`,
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
    const notFound =
      (!manifestFetch.ok && manifestFetch.status === 404)
      || (!sigFetch.ok && sigFetch.status === 404)
    return notFound
      ? { ok: false, status: 404, message: "Release manifest assets not found" }
      : { ok: false, status: 502, message: "Upstream release asset fetch failed" }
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

  if (
    !manifestRead.ok
    || !sigRead.ok
    || manifestRead.bytes.byteLength === 0
    || sigRead.bytes.byteLength === 0
  ) {
    return { ok: false, status: 502, message: "Upstream release manifest or signature invalid" }
  }

  // Validate UTF-8 JSON and Minisign envelope read-only; preserve exact verbatim signed bytes.
  try {
    const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestRead.bytes)
    const parsedManifest: unknown = JSON.parse(manifestText)
    if (!validateManifestJson(parsedManifest, options.channel, options.tag)) {
      return { ok: false, status: 502, message: "Upstream release manifest does not match tag or channel" }
    }
    const sigText = new TextDecoder("utf-8", { fatal: true }).decode(sigRead.bytes)
    if (!isValidMinisigEnvelope(sigText)) {
      return { ok: false, status: 502, message: "Upstream release signature envelope invalid" }
    }
  } catch {
    return { ok: false, status: 502, message: "Upstream release manifest or signature invalid" }
  }

  return {
    ok: true,
    manifestBytes: manifestRead.bytes,
    sigBytes: sigRead.bytes,
  }
}

export async function resolveChannelAssetKey(options: {
  readonly bucket: R2Bucket
  readonly route: ReleaseHostChannelRoute
}): Promise<ReleaseHostChannelResolution> {
  const pointer = await readChannelPointer(options.bucket, options.route.channel)
  if (!pointer) {
    return { ok: false, status: 503, message: "Release manifest temporarily unavailable" }
  }
  const targetKey = options.route.part === "manifest" ? pointer.manifestKey : pointer.sigKey
  return { ok: true, manifestKey: pointer.manifestKey, sigKey: pointer.sigKey, r2Key: targetKey }
}

export async function syncChannelRelease(options: {
  readonly bucket: R2Bucket
  readonly payload: unknown
  readonly fetchFn: ReleaseHostFetchFn
  readonly nowMs: number
}): Promise<ReleaseHostChannelSyncResult> {
  const validated = validateSyncPayload(options.payload)
  if (!validated.ok) {
    return { ok: false, status: 400, message: validated.message }
  }

  const existing = await readChannelPointer(options.bucket, validated.channel)
  if (existing) {
    const existingSemver = parseSemverFromDaemonTag(existing.tag)
    if (existingSemver && compareSemver(validated.semver, existingSemver) < 0) {
      return { ok: false, status: 409, message: "Cannot downgrade channel release pointer" }
    }
  }

  const pair = await fetchManifestPairBytes({
    channel: validated.channel,
    tag: validated.tag,
    fetchFn: options.fetchFn,
  })
  if (!pair.ok) {
    return pair
  }

  const files = CHANNEL_ASSET_FILENAMES[validated.channel]
  const manifestKey = `daemon/releases/${validated.tag}/${files.manifestFilename}`
  const sigKey = `daemon/releases/${validated.tag}/${files.sigFilename}`

  // Persist both immutable signed artifacts before swapping the channel pointer.
  const [manifestObj, sigObj] = await Promise.all([
    options.bucket.put(manifestKey, pair.manifestBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    }),
    options.bucket.put(sigKey, pair.sigBytes, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    }),
  ])

  await writeChannelPointer(options.bucket, {
    schemaVersion: 1,
    channel: validated.channel,
    tag: validated.tag,
    manifestKey,
    sigKey,
    syncedAtMs: options.nowMs,
  })

  return {
    ok: true,
    channel: validated.channel,
    tag: validated.tag,
    manifestKey,
    sigKey,
    manifestBytes: pair.manifestBytes,
    sigBytes: pair.sigBytes,
    manifestEtag: manifestObj?.httpEtag ?? null,
    sigEtag: sigObj?.httpEtag ?? null,
    syncedAtMs: options.nowMs,
  }
}

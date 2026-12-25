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
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export interface VerifiedDaemonManifestMeta {
  readonly sha256: string
  readonly sizeBytes: number
}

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
      readonly tarballKey: string
      readonly tarballSigKey: string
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

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

export function isValidMinisigBytes(
  bytes: Uint8Array,
  expected: { readonly file: string; readonly version: string },
): boolean {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return false
  }
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/)
  if (
    lines.length !== 4
    || !lines[0].startsWith("untrusted comment: ")
    || lines[1].length === 0
    || !CANONICAL_BASE64_RE.test(lines[1])
    || !lines[2].startsWith("trusted comment: ")
    || lines[3].length === 0
    || !CANONICAL_BASE64_RE.test(lines[3])
  ) {
    return false
  }
  const fields = new Set(lines[2].slice("trusted comment: ".length).split("\t"))
  return fields.has(`file:${expected.file}`) && fields.has(`version:${expected.version}`)
}

function parseValidatedManifestJson(
  raw: unknown,
  expectedChannel: ReleaseHostChannel,
  expectedTag: string,
): VerifiedDaemonManifestMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const daemon = obj.daemon
  if (
    obj.schemaVersion !== 1
    || obj.channel !== expectedChannel
    || !daemon
    || typeof daemon !== "object"
    || Array.isArray(daemon)
  ) {
    return null
  }
  const daemonObj = daemon as Record<string, unknown>
  const expectedVersion = expectedTag.slice("daemon-v".length)
  if (
    daemonObj.tag !== expectedTag
    || daemonObj.version !== expectedVersion
    || typeof daemonObj.sha256 !== "string"
    || !SHA256_HEX_RE.test(daemonObj.sha256)
    || typeof daemonObj.sizeBytes !== "number"
    || !Number.isSafeInteger(daemonObj.sizeBytes)
    || daemonObj.sizeBytes <= 0
    || daemonObj.sizeBytes > RELEASE_HOST_MAX_BYTES.daemonTarball
  ) {
    return null
  }
  return { sha256: daemonObj.sha256, sizeBytes: daemonObj.sizeBytes }
}

export async function readSyncedDaemonManifest(
  bucket: R2Bucket,
  channel: ReleaseHostChannel,
  tag: string,
): Promise<VerifiedDaemonManifestMeta | null> {
  const files = CHANNEL_ASSET_FILENAMES[channel]
  const object = await bucket.get(`daemon/releases/${tag}/${files.manifestFilename}`)
  if (!object) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(await object.text())
    return parseValidatedManifestJson(parsed, channel, tag)
  } catch {
    return null
  }
}

export async function readVerifiedDaemonTarball(
  response: Response,
  contentLength: number | null,
  expected: VerifiedDaemonManifestMeta,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly message: string }> {
  if (contentLength !== null && contentLength !== expected.sizeBytes) {
    cancelResponseBodySafely(response)
    return { ok: false, message: "Upstream daemon tarball size mismatch" }
  }
  const read = await readBoundedResponseBytes(response, expected.sizeBytes, contentLength)
  if (!read.ok || read.bytes.byteLength !== expected.sizeBytes) {
    return { ok: false, message: "Upstream daemon tarball invalid" }
  }
  if ((await computeSha256Hex(read.bytes)) !== expected.sha256) {
    return { ok: false, message: "Upstream daemon tarball integrity mismatch" }
  }
  return { ok: true, bytes: read.bytes }
}

async function fetchVerifiedAssetPair(options: {
  readonly baseDownloadUrl: string
  readonly assetFilename: string
  readonly sigFilename: string
  readonly assetMaxBytes: number
  readonly version: string
  readonly fetchFn: ReleaseHostFetchFn
  readonly readAsset: (
    response: Response,
    contentLength: number | null,
  ) => Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly message: string }>
}): Promise<
  | { readonly ok: true; readonly assetBytes: Uint8Array; readonly sigBytes: Uint8Array }
  | { readonly ok: false; readonly status: 404 | 502; readonly message: string }
> {
  const [assetFetch, sigFetch] = await Promise.all([
    fetchAllowlistedAsset({
      url: `${options.baseDownloadUrl}/${options.assetFilename}`,
      method: "GET",
      upstreamKind: "github-release",
      maxBytes: options.assetMaxBytes,
      fetchFn: options.fetchFn,
    }),
    fetchAllowlistedAsset({
      url: `${options.baseDownloadUrl}/${options.sigFilename}`,
      method: "GET",
      upstreamKind: "github-release",
      maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
      fetchFn: options.fetchFn,
    }),
  ])
  if (!assetFetch.ok || !sigFetch.ok) {
    if (assetFetch.ok) cancelResponseBodySafely(assetFetch.response)
    if (sigFetch.ok) cancelResponseBodySafely(sigFetch.response)
    const notFound = (!assetFetch.ok && assetFetch.status === 404) || (!sigFetch.ok && sigFetch.status === 404)
    return notFound
      ? { ok: false, status: 404, message: "Release assets not found" }
      : { ok: false, status: 502, message: "Upstream release asset fetch failed" }
  }
  const [assetRead, sigRead] = await Promise.all([
    options.readAsset(assetFetch.response, assetFetch.contentLength),
    readBoundedResponseBytes(sigFetch.response, RELEASE_HOST_MAX_BYTES.minisig, sigFetch.contentLength),
  ])
  if (!assetRead.ok) {
    return { ok: false, status: 502, message: assetRead.message }
  }
  if (!sigRead.ok || !isValidMinisigBytes(sigRead.bytes, { file: options.assetFilename, version: options.version })) {
    return { ok: false, status: 502, message: "Upstream release signature envelope invalid" }
  }
  return { ok: true, assetBytes: assetRead.bytes, sigBytes: sigRead.bytes }
}

async function fetchManifestPairBytes(options: {
  readonly channel: ReleaseHostChannel
  readonly tag: string
  readonly fetchFn: ReleaseHostFetchFn
}): Promise<
  | {
      readonly ok: true
      readonly manifestBytes: Uint8Array
      readonly sigBytes: Uint8Array
      readonly tarballBytes: Uint8Array
      readonly tarballSigBytes: Uint8Array
      readonly tarballFilename: string
    }
  | { readonly ok: false; readonly status: 404 | 502; readonly message: string }
> {
  const files = CHANNEL_ASSET_FILENAMES[options.channel]
  const version = options.tag.slice("daemon-v".length)
  const tarballFilename = `alook-daemon-${version}.tar.gz`
  const baseDownloadUrl = `https://github.com/${GITHUB_REPO_SLUG}/releases/download/${options.tag}`

  const manifestPair = await fetchVerifiedAssetPair({
    baseDownloadUrl,
    assetFilename: files.manifestFilename,
    sigFilename: files.sigFilename,
    assetMaxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
    version,
    fetchFn: options.fetchFn,
    readAsset: async (response, contentLength) => {
      const read = await readBoundedResponseBytes(response, RELEASE_HOST_MAX_BYTES.manifestJson, contentLength)
      return read.ok && read.bytes.byteLength > 0
        ? { ok: true, bytes: read.bytes }
        : { ok: false, message: "Upstream release manifest invalid" }
    },
  })
  if (!manifestPair.ok) return manifestPair

  // Validate UTF-8 JSON read-only; preserve exact verbatim signed bytes.
  let manifestMeta: VerifiedDaemonManifestMeta | null = null
  try {
    const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestPair.assetBytes)
    manifestMeta = parseValidatedManifestJson(JSON.parse(manifestText) as unknown, options.channel, options.tag)
  } catch {
    return { ok: false, status: 502, message: "Upstream release manifest invalid" }
  }
  if (!manifestMeta) {
    return { ok: false, status: 502, message: "Upstream release manifest does not match tag or channel" }
  }

  const daemonPair = await fetchVerifiedAssetPair({
    baseDownloadUrl,
    assetFilename: tarballFilename,
    sigFilename: `${tarballFilename}.minisig`,
    assetMaxBytes: manifestMeta.sizeBytes,
    version,
    fetchFn: options.fetchFn,
    readAsset: (response, contentLength) => readVerifiedDaemonTarball(response, contentLength, manifestMeta),
  })
  if (!daemonPair.ok) return daemonPair

  return {
    ok: true,
    manifestBytes: manifestPair.assetBytes,
    sigBytes: manifestPair.sigBytes,
    tarballBytes: daemonPair.assetBytes,
    tarballSigBytes: daemonPair.sigBytes,
    tarballFilename,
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
  const tarballKey = `daemon/releases/${validated.tag}/${pair.tarballFilename}`
  const tarballSigKey = `${tarballKey}.minisig`

  // Persist all verified signed artifacts before swapping the channel pointer.
  const [manifestObj, sigObj] = await Promise.all([
    options.bucket.put(manifestKey, pair.manifestBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    }),
    options.bucket.put(sigKey, pair.sigBytes, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    }),
    options.bucket.put(tarballKey, pair.tarballBytes, {
      httpMetadata: { contentType: "application/gzip" },
    }),
    options.bucket.put(tarballSigKey, pair.tarballSigBytes, {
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
    tarballKey,
    tarballSigKey,
    manifestBytes: pair.manifestBytes,
    sigBytes: pair.sigBytes,
    manifestEtag: manifestObj?.httpEtag ?? null,
    sigEtag: sigObj?.httpEtag ?? null,
    syncedAtMs: options.nowMs,
  }
}

export type ReleaseHostChannel = "stable" | "prerelease"
type ReleaseHostChannelPart = "manifest" | "signature"
export type ReleaseHostUpstreamKind = "github-release" | "nodejs-dist"
type ReleaseHostDaemonAssetKind = "tarball" | "tarball-sig" | "manifest" | "manifest-sig"

interface ReleaseHostDaemonReleaseMeta {
  readonly tag: string
  readonly version: string
  readonly channel: ReleaseHostChannel
  readonly assetKind: ReleaseHostDaemonAssetKind
}

export const RELEASE_HOST_MAX_BYTES = {
  manifestJson: 256 * 1024,
  minisig: 4 * 1024,
  syncBody: 4 * 1024,
  oidcJwks: 64 * 1024,
  nodeShasums: 1024 * 1024,
  daemonTarball: 32 * 1024 * 1024,
  nodeArchive: 80 * 1024 * 1024,
  bufferedCacheThreshold: 2 * 1024 * 1024,
} as const

export const GITHUB_REPO_SLUG = "alookai/alook"

export const DAEMON_TAG_RE =
  /^daemon-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/

const NODE_V22_VERSION_RE = /^v22\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
export const MAX_DAEMON_TAG_LENGTH = 80
const MAX_NODE_VERSION_LENGTH = 20
const HOSTILE_RAW_PATH_RE = /(?:%2f|%5c|%2e|%00|\\|\.\.|\/\/|[\u0000-\u001f\u007f])/i

export const CHANNEL_ASSET_FILENAMES: Readonly<Record<
  ReleaseHostChannel,
  {
    readonly manifestFilename: "manifest.json" | "manifest-prerelease.json"
    readonly sigFilename: "manifest.json.minisig" | "manifest-prerelease.json.minisig"
  }
>> = {
  stable: {
    manifestFilename: "manifest.json",
    sigFilename: "manifest.json.minisig",
  },
  prerelease: {
    manifestFilename: "manifest-prerelease.json",
    sigFilename: "manifest-prerelease.json.minisig",
  },
}

interface ReleaseHostHealthRoute {
  readonly kind: "health"
}

interface ReleaseHostSyncRoute {
  readonly kind: "sync"
}

export interface ReleaseHostChannelRoute {
  readonly kind: "channel"
  readonly channel: ReleaseHostChannel
  readonly part: ReleaseHostChannelPart
  readonly manifestFilename: "manifest.json" | "manifest-prerelease.json"
  readonly sigFilename: "manifest.json.minisig" | "manifest-prerelease.json.minisig"
  readonly contentType: string
  readonly maxBytes: number
}

export interface ReleaseHostImmutableRoute {
  readonly kind: "immutable"
  readonly upstreamKind: ReleaseHostUpstreamKind
  readonly upstreamUrl: string
  readonly r2Key: string
  readonly contentType: string
  readonly maxBytes: number
  readonly daemonRelease?: ReleaseHostDaemonReleaseMeta
}

interface ReleaseHostRejectedRoute {
  readonly kind: "rejected"
  readonly status: 400 | 404
  readonly message: string
}

export type ReleaseHostRoute =
  | ReleaseHostHealthRoute
  | ReleaseHostSyncRoute
  | ReleaseHostChannelRoute
  | ReleaseHostImmutableRoute
  | ReleaseHostRejectedRoute

function extractRawPathAndQuery(rawUrl: string): { rawPath: string; hasQuery: boolean } | null {
  const schemeEnd = rawUrl.indexOf("://")
  if (schemeEnd < 0) {
    return null
  }
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3)
  if (pathStart < 0) {
    return { rawPath: "/", hasQuery: rawUrl.includes("?") }
  }
  const hashIndex = rawUrl.indexOf("#", pathStart)
  const beforeHash = hashIndex >= 0 ? rawUrl.slice(pathStart, hashIndex) : rawUrl.slice(pathStart)
  const queryIndex = beforeHash.indexOf("?")
  if (queryIndex >= 0) {
    return {
      rawPath: beforeHash.slice(0, queryIndex),
      hasQuery: true,
    }
  }
  return { rawPath: beforeHash, hasQuery: false }
}

const JSON_CONTENT_TYPE = "application/json; charset=utf-8"
const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8"
const GZIP_CONTENT_TYPE = "application/gzip"
const ZIP_CONTENT_TYPE = "application/zip"
const NOT_FOUND_ROUTE: ReleaseHostRejectedRoute = { kind: "rejected", status: 404, message: "Not found" }

type AssetRule = { readonly contentType: string; readonly maxBytes: number }

const MANIFEST_JSON_RULE: AssetRule = { contentType: JSON_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson }
const MINISIG_RULE: AssetRule = { contentType: TEXT_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.minisig }
const NODE_SHASUMS_RULE: AssetRule = { contentType: TEXT_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.nodeShasums }
const NODE_TAR_RULE: AssetRule = { contentType: GZIP_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive }
const NODE_ZIP_RULE: AssetRule = { contentType: ZIP_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive }

function buildChannelRoute(channel: ReleaseHostChannel, part: ReleaseHostChannelPart): ReleaseHostChannelRoute {
  const { manifestFilename, sigFilename } = CHANNEL_ASSET_FILENAMES[channel]
  const rule = part === "manifest" ? MANIFEST_JSON_RULE : MINISIG_RULE
  return { kind: "channel", channel, part, manifestFilename, sigFilename, ...rule }
}

const CHANNEL_ROUTES: Readonly<Record<string, ReleaseHostChannelRoute>> = {
  "/daemon/manifest.json": buildChannelRoute("stable", "manifest"),
  "/daemon/manifest.json.minisig": buildChannelRoute("stable", "signature"),
  "/daemon/manifest-prerelease.json": buildChannelRoute("prerelease", "manifest"),
  "/daemon/manifest-prerelease.json.minisig": buildChannelRoute("prerelease", "signature"),
}

type DaemonAssetRule = AssetRule & { readonly assetKind: ReleaseHostDaemonAssetKind }

const STATIC_DAEMON_ASSETS: Readonly<Record<string, DaemonAssetRule>> = {
  "manifest.json": { ...MANIFEST_JSON_RULE, assetKind: "manifest" },
  "manifest.json.minisig": { ...MINISIG_RULE, assetKind: "manifest-sig" },
  "manifest-prerelease.json": { ...MANIFEST_JSON_RULE, assetKind: "manifest" },
  "manifest-prerelease.json.minisig": { ...MINISIG_RULE, assetKind: "manifest-sig" },
}

function matchDaemonReleaseAsset(tag: string, asset: string): ReleaseHostRoute {
  const tagMatch = tag.length <= MAX_DAEMON_TAG_LENGTH ? DAEMON_TAG_RE.exec(tag) : null
  if (!tagMatch) return NOT_FOUND_ROUTE
  const version = tagMatch[1]
  const channel: ReleaseHostChannel = version.includes("-") ? "prerelease" : "stable"
  const matched: DaemonAssetRule | undefined =
    STATIC_DAEMON_ASSETS[asset]
    ?? (asset === `alook-daemon-${version}.tar.gz`
      ? { contentType: GZIP_CONTENT_TYPE, maxBytes: RELEASE_HOST_MAX_BYTES.daemonTarball, assetKind: "tarball" }
      : asset === `alook-daemon-${version}.tar.gz.minisig`
        ? { ...MINISIG_RULE, assetKind: "tarball-sig" }
        : undefined)
  if (!matched) return NOT_FOUND_ROUTE
  return {
    kind: "immutable",
    upstreamKind: "github-release",
    upstreamUrl: `https://github.com/${GITHUB_REPO_SLUG}/releases/download/${tag}/${asset}`,
    r2Key: `daemon/releases/${tag}/${asset}`,
    contentType: matched.contentType,
    maxBytes: matched.maxBytes,
    daemonRelease: { tag, version, channel, assetKind: matched.assetKind },
  }
}

const NODE_SHASUM_FILES = new Set(["SHASUMS256.txt", "SHASUMS256.txt.asc", "SHASUMS256.txt.sig"])
const NODE_TAR_SUFFIXES = new Set(["darwin-arm64.tar.gz", "darwin-x64.tar.gz", "linux-arm64.tar.gz", "linux-x64.tar.gz"])
const NODE_ZIP_SUFFIXES = new Set(["win-x64.zip", "win-arm64.zip"])

function matchNodeAsset(version: string, file: string): ReleaseHostRoute {
  if (version.length > MAX_NODE_VERSION_LENGTH || !NODE_V22_VERSION_RE.test(version)) {
    return NOT_FOUND_ROUTE
  }
  const prefix = `node-${version}-`
  const suffix = file.startsWith(prefix) ? file.slice(prefix.length) : null
  const matched = NODE_SHASUM_FILES.has(file)
    ? NODE_SHASUMS_RULE
    : suffix && NODE_TAR_SUFFIXES.has(suffix)
      ? NODE_TAR_RULE
      : suffix && NODE_ZIP_SUFFIXES.has(suffix)
        ? NODE_ZIP_RULE
        : undefined
  if (!matched) return NOT_FOUND_ROUTE
  return {
    kind: "immutable",
    upstreamKind: "nodejs-dist",
    upstreamUrl: `https://nodejs.org/dist/${version}/${file}`,
    r2Key: `node/${version}/${file}`,
    contentType: matched.contentType,
    maxBytes: matched.maxBytes,
  }
}

export function resolveReleaseHostRoute(rawUrl: string): ReleaseHostRoute {
  const extracted = extractRawPathAndQuery(rawUrl)
  if (!extracted) {
    return { kind: "rejected", status: 400, message: "Invalid request URL" }
  }
  const { rawPath, hasQuery } = extracted
  if (HOSTILE_RAW_PATH_RE.test(rawPath) || rawPath.includes("/./") || rawPath.endsWith("/.")) {
    return { kind: "rejected", status: 400, message: "Invalid request path" }
  }
  if (rawPath === "/health") {
    return { kind: "health" }
  }
  if (hasQuery) {
    return { kind: "rejected", status: 400, message: "Query parameters are not allowed" }
  }
  if (rawPath === "/daemon/sync") {
    return { kind: "sync" }
  }
  const channelRoute = CHANNEL_ROUTES[rawPath]
  if (channelRoute) {
    return channelRoute
  }
  const segments = rawPath.slice(1).split("/")
  if (segments.length === 4 && segments[0] === "daemon" && segments[1] === "releases") {
    return matchDaemonReleaseAsset(segments[2], segments[3])
  }
  if (segments.length === 3 && segments[0] === "node") {
    return matchNodeAsset(segments[1], segments[2])
  }
  return { kind: "rejected", status: 404, message: "Not found" }
}

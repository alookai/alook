export type ReleaseHostChannel = "stable" | "prerelease"
type ReleaseHostChannelPart = "manifest" | "signature"
export type ReleaseHostUpstreamKind = "github-release" | "nodejs-dist"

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

const CHANNEL_ROUTES: Readonly<Record<string, ReleaseHostChannelRoute>> = {
  "/daemon/manifest.json": {
    kind: "channel",
    channel: "stable",
    part: "manifest",
    manifestFilename: "manifest.json",
    sigFilename: "manifest.json.minisig",
    contentType: "application/json; charset=utf-8",
    maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
  },
  "/daemon/manifest.json.minisig": {
    kind: "channel",
    channel: "stable",
    part: "signature",
    manifestFilename: "manifest.json",
    sigFilename: "manifest.json.minisig",
    contentType: "text/plain; charset=utf-8",
    maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
  },
  "/daemon/manifest-prerelease.json": {
    kind: "channel",
    channel: "prerelease",
    part: "manifest",
    manifestFilename: "manifest-prerelease.json",
    sigFilename: "manifest-prerelease.json.minisig",
    contentType: "application/json; charset=utf-8",
    maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
  },
  "/daemon/manifest-prerelease.json.minisig": {
    kind: "channel",
    channel: "prerelease",
    part: "signature",
    manifestFilename: "manifest-prerelease.json",
    sigFilename: "manifest-prerelease.json.minisig",
    contentType: "text/plain; charset=utf-8",
    maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
  },
}

function matchDaemonReleaseAsset(tag: string, asset: string): ReleaseHostRoute {
  if (tag.length > MAX_DAEMON_TAG_LENGTH) {
    return { kind: "rejected", status: 404, message: "Not found" }
  }
  const tagMatch = DAEMON_TAG_RE.exec(tag)
  if (!tagMatch) {
    return { kind: "rejected", status: 404, message: "Not found" }
  }
  const version = tagMatch[1]
  const allowedAssets: Readonly<Record<string, { contentType: string; maxBytes: number }>> = {
    [`alook-daemon-${version}.tar.gz`]: {
      contentType: "application/gzip",
      maxBytes: RELEASE_HOST_MAX_BYTES.daemonTarball,
    },
    [`alook-daemon-${version}.tar.gz.minisig`]: {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
    },
    "manifest.json": {
      contentType: "application/json; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
    },
    "manifest.json.minisig": {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
    },
    "manifest-prerelease.json": {
      contentType: "application/json; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.manifestJson,
    },
    "manifest-prerelease.json.minisig": {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.minisig,
    },
  }
  const matched = allowedAssets[asset]
  if (!matched) {
    return { kind: "rejected", status: 404, message: "Not found" }
  }
  return {
    kind: "immutable",
    upstreamKind: "github-release",
    upstreamUrl: `https://github.com/${GITHUB_REPO_SLUG}/releases/download/${tag}/${asset}`,
    r2Key: `daemon/releases/${tag}/${asset}`,
    contentType: matched.contentType,
    maxBytes: matched.maxBytes,
  }
}

function matchNodeAsset(version: string, file: string): ReleaseHostRoute {
  if (version.length > MAX_NODE_VERSION_LENGTH || !NODE_V22_VERSION_RE.test(version)) {
    return { kind: "rejected", status: 404, message: "Not found" }
  }
  const allowedFiles: Readonly<Record<string, { contentType: string; maxBytes: number }>> = {
    "SHASUMS256.txt": {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeShasums,
    },
    "SHASUMS256.txt.asc": {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeShasums,
    },
    "SHASUMS256.txt.sig": {
      contentType: "text/plain; charset=utf-8",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeShasums,
    },
    [`node-${version}-darwin-arm64.tar.gz`]: {
      contentType: "application/gzip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
    [`node-${version}-darwin-x64.tar.gz`]: {
      contentType: "application/gzip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
    [`node-${version}-linux-arm64.tar.gz`]: {
      contentType: "application/gzip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
    [`node-${version}-linux-x64.tar.gz`]: {
      contentType: "application/gzip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
    [`node-${version}-win-x64.zip`]: {
      contentType: "application/zip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
    [`node-${version}-win-arm64.zip`]: {
      contentType: "application/zip",
      maxBytes: RELEASE_HOST_MAX_BYTES.nodeArchive,
    },
  }
  const matched = allowedFiles[file]
  if (!matched) {
    return { kind: "rejected", status: 404, message: "Not found" }
  }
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

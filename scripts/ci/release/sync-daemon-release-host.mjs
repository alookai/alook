#!/usr/bin/env node
/**
 * Request a GitHub Actions OIDC JWT for https://releases.alook.ai and trigger
 * POST /daemon/sync on alook-release-host so R2 channel pointers advance
 * atomically from GitHub Releases CDN assets with zero api.github.com polling.
 */
import { pathToFileURL } from "node:url"
import { DEFAULT_RELEASE_RETRY_DELAYS_MS } from "./release-retry.mjs"

export const DEFAULT_SYNC_ENDPOINT = "https://releases.alook.ai/daemon/sync"
export const DEFAULT_OIDC_AUDIENCE = "https://releases.alook.ai"
const OIDC_TIMEOUT_MS = 15_000
const SYNC_TIMEOUT_MS = 30_000
const DEFAULT_OIDC_RETRY_DELAYS_MS = [1_000, 3_000, 5_000]
export const DEFAULT_SYNC_RETRY_DELAYS_MS = DEFAULT_RELEASE_RETRY_DELAYS_MS
const DAEMON_TAG_RE = /^daemon-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/
const MAX_DAEMON_TAG_LENGTH = 80

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRetryableOidcStatus(status) {
  return status === 429 || (status >= 500 && status <= 599)
}

function isRetryableSyncStatus(status) {
  // Retry 404 briefly to absorb GitHub Releases CDN propagation lag after upload,
  // plus standard 429/5xx transient failures. Fail fast on 400/401/403/409/413/415.
  return status === 404 || status === 429 || (status >= 500 && status <= 599)
}

async function fetchWithRetry(
  url,
  init,
  {
    fetchFn = fetch,
    retryDelaysMs,
    sleepFn = defaultSleep,
    timeoutMs,
    isRetryableStatus,
  },
) {
  let lastError
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok || !isRetryableStatus(response.status) || attempt === retryDelaysMs.length) {
        return response
      }
      await response.body?.cancel().catch(() => undefined)
      lastError = new Error(`HTTP ${response.status} from ${url}`)
    } catch (error) {
      lastError = error
      if (attempt === retryDelaysMs.length) {
        throw error
      }
    }
    await sleepFn(retryDelaysMs[attempt])
  }
  throw lastError
}

export function validateSyncTarget({ channel, tag }) {
  if (channel !== "stable" && channel !== "prerelease") {
    throw new Error(`Invalid channel "${String(channel)}" (expected "stable" or "prerelease")`)
  }
  if (typeof tag !== "string" || tag.length === 0 || tag.length > MAX_DAEMON_TAG_LENGTH) {
    throw new Error(`Invalid daemon release tag "${String(tag)}"`)
  }
  const match = DAEMON_TAG_RE.exec(tag)
  if (!match) {
    throw new Error(`Invalid daemon release tag "${tag}" (expected daemon-v<semver>)`)
  }
  const hasPrerelease = match[1].includes("-")
  if (channel === "stable" && hasPrerelease) {
    throw new Error(`Stable channel cannot sync prerelease tag "${tag}"`)
  }
  if (channel === "prerelease" && !hasPrerelease) {
    throw new Error(`Prerelease channel cannot sync stable tag "${tag}"`)
  }
  return { channel, tag }
}

export async function requestOidcToken({
  requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
  requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  audience = DEFAULT_OIDC_AUDIENCE,
  fetchFn = fetch,
  retryDelaysMs = DEFAULT_OIDC_RETRY_DELAYS_MS,
  sleepFn = defaultSleep,
} = {}) {
  if (!requestUrl || !requestToken) {
    throw new Error("Missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN")
  }
  const url = new URL(requestUrl)
  url.searchParams.set("audience", audience)
  const response = await fetchWithRetry(
    url.href,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json",
      },
    },
    {
      fetchFn,
      retryDelaysMs,
      sleepFn,
      timeoutMs: OIDC_TIMEOUT_MS,
      isRetryableStatus: isRetryableOidcStatus,
    },
  )
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "")
    throw new Error(`OIDC token request failed with HTTP ${response.status}: ${bodyText.slice(0, 200)}`)
  }
  const body = await response.json()
  if (!body || typeof body.value !== "string" || !body.value.trim()) {
    throw new Error("OIDC token response did not contain a valid token value")
  }
  return body.value.trim()
}

export async function syncDaemonReleaseHost({
  endpoint = DEFAULT_SYNC_ENDPOINT,
  token,
  channel,
  tag,
  fetchFn = fetch,
  retryDelaysMs = DEFAULT_SYNC_RETRY_DELAYS_MS,
  sleepFn = defaultSleep,
} = {}) {
  const validated = validateSyncTarget({ channel, tag })
  if (!token) {
    throw new Error("Missing OIDC bearer token for daemon release-host sync")
  }
  const response = await fetchWithRetry(
    endpoint,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(validated),
    },
    {
      fetchFn,
      retryDelaysMs,
      sleepFn,
      timeoutMs: SYNC_TIMEOUT_MS,
      isRetryableStatus: isRetryableSyncStatus,
    },
  )
  const responseText = await response.text()
  if (!response.ok) {
    throw new Error(
      `Daemon release-host sync failed with HTTP ${response.status}: ${responseText.slice(0, 500)}`,
    )
  }
  return responseText ? JSON.parse(responseText) : { ok: true }
}

export function parseCliArgs(argv) {
  const options = {
    channel: "",
    tag: "",
    endpoint: process.env.RELEASE_HOST_SYNC_ENDPOINT || DEFAULT_SYNC_ENDPOINT,
    audience: process.env.RELEASE_HOST_OIDC_AUDIENCE || DEFAULT_OIDC_AUDIENCE,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--channel") {
      options.channel = argv[++i] || ""
    } else if (arg === "--tag") {
      options.tag = argv[++i] || ""
    } else if (arg === "--endpoint") {
      options.endpoint = argv[++i] || ""
    } else if (arg === "--audience") {
      options.audience = argv[++i] || ""
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  validateSyncTarget({ channel: options.channel, tag: options.tag })
  if (!options.endpoint) {
    throw new Error("Missing --endpoint")
  }
  if (!options.audience) {
    throw new Error("Missing --audience")
  }
  return options
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  const token = await requestOidcToken({ audience: options.audience })
  const result = await syncDaemonReleaseHost({
    endpoint: options.endpoint,
    token,
    channel: options.channel,
    tag: options.tag,
  })
  console.log(
    `[sync-daemon-release-host] synced ${options.channel} -> ${options.tag} (${JSON.stringify(result)})`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[sync-daemon-release-host] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}

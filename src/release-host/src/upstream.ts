import type { ReleaseHostUpstreamKind } from "./routes"

export const RELEASE_HOST_USER_AGENT = "alook-release-host/1.0"
const MAX_REDIRECT_HOPS = 2
const UPSTREAM_TIMEOUT_MS = 15_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const GITHUB_REDIRECT_HOSTS = new Set([
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
])
const NODE_REDIRECT_HOSTS = new Set(["nodejs.org"])
const CONTENT_LENGTH_RE = /^\d+$/
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

export type ReleaseHostFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type ReleaseHostUpstreamFetchResult =
  | { readonly ok: true; readonly response: Response; readonly contentLength: number | null }
  | { readonly ok: false; readonly status: 404 | 502; readonly upstreamStatus?: number; readonly reason: string }

export type ReleaseHostBoundedReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string }

export function cancelResponseBodySafely(response: Response): void {
  if (!response.body) {
    return
  }
  void response.body.cancel().catch(() => undefined)
}

function isIpLiteralHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  if (normalized.startsWith("[") || normalized.includes(":")) {
    return true
  }
  return IPV4_LITERAL_RE.test(normalized)
}

export function parseStrictContentLength(headers: Headers): number | null | "invalid" {
  const raw = headers.get("content-length")
  if (raw === null) {
    return null
  }
  const trimmed = raw.trim()
  if (!CONTENT_LENGTH_RE.test(trimmed)) {
    return "invalid"
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return "invalid"
  }
  return parsed
}

function validateRedirectTarget(
  currentUrl: string,
  location: string,
  upstreamKind: ReleaseHostUpstreamKind,
): string | null {
  let target: URL
  try {
    target = new URL(location, currentUrl)
  } catch {
    return null
  }
  if (target.protocol !== "https:") {
    return null
  }
  if (target.username !== "" || target.password !== "" || target.port !== "") {
    return null
  }
  const host = target.hostname.toLowerCase()
  if (isIpLiteralHostname(host)) {
    return null
  }
  if (upstreamKind === "github-release") {
    return GITHUB_REDIRECT_HOSTS.has(host) ? target.toString() : null
  }
  if (!NODE_REDIRECT_HOSTS.has(host)) {
    return null
  }
  if (!target.pathname.startsWith("/dist/v22.")) {
    return null
  }
  return target.toString()
}

export async function fetchAllowlistedAsset(options: {
  readonly url: string
  readonly method: "GET" | "HEAD"
  readonly upstreamKind: ReleaseHostUpstreamKind
  readonly maxBytes: number
  readonly fetchFn: ReleaseHostFetchFn
  readonly timeoutMs?: number
}): Promise<ReleaseHostUpstreamFetchResult> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS
  let currentUrl = options.url

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let response: Response
    try {
      response = await options.fetchFn(currentUrl, {
        method: options.method,
        redirect: "manual",
        headers: {
          "User-Agent": RELEASE_HOST_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return { ok: false, status: 502, reason: "upstream_fetch_failed" }
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location")
      cancelResponseBodySafely(response)
      if (!location || hop === MAX_REDIRECT_HOPS) {
        return { ok: false, status: 502, upstreamStatus: response.status, reason: "redirect_rejected" }
      }
      const nextUrl = validateRedirectTarget(currentUrl, location, options.upstreamKind)
      if (!nextUrl) {
        return { ok: false, status: 502, upstreamStatus: response.status, reason: "redirect_host_blocked" }
      }
      currentUrl = nextUrl
      continue
    }

    if (response.status === 404) {
      cancelResponseBodySafely(response)
      return { ok: false, status: 404, upstreamStatus: 404, reason: "upstream_not_found" }
    }

    if (response.status !== 200) {
      cancelResponseBodySafely(response)
      return { ok: false, status: 502, upstreamStatus: response.status, reason: "upstream_non_200" }
    }

    const contentLength = parseStrictContentLength(response.headers)
    if (contentLength === "invalid" || (contentLength !== null && contentLength > options.maxBytes)) {
      cancelResponseBodySafely(response)
      return { ok: false, status: 502, upstreamStatus: 200, reason: "upstream_size_exceeded" }
    }

    return { ok: true, response, contentLength }
  }

  return { ok: false, status: 502, reason: "redirect_limit_exceeded" }
}

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  expectedLength: number | null,
): Promise<ReleaseHostBoundedReadResult> {
  if (expectedLength !== null && expectedLength > maxBytes) {
    cancelResponseBodySafely(response)
    return { ok: false, reason: "content_length_exceeds_cap" }
  }
  if (!response.body) {
    if (expectedLength !== null && expectedLength !== 0) {
      return { ok: false, reason: "empty_body_mismatch" }
    }
    return { ok: true, bytes: new Uint8Array(0) }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!value || value.byteLength === 0) {
        continue
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: "stream_exceeds_cap" }
      }
      if (expectedLength !== null && total > expectedLength) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: "stream_exceeds_content_length" }
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => undefined)
    return { ok: false, reason: "stream_read_error" }
  } finally {
    reader.releaseLock()
  }

  if (expectedLength !== null && total !== expectedLength) {
    return { ok: false, reason: "stream_truncated" }
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes: combined }
}

export function createFixedLengthWritableStream(expectedLength: number): {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
} {
  if (typeof FixedLengthStream === "function") {
    return new FixedLengthStream(expectedLength)
  }
  let written = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      written += chunk.byteLength
      if (written > expectedLength) {
        controller.error(new Error("stream exceeded declared content length"))
        return
      }
      controller.enqueue(chunk)
    },
    flush(controller) {
      if (written !== expectedLength) {
        controller.error(new Error("stream ended before declared content length"))
      }
    },
  })
}

import { z } from "zod"
import {
  hasForbiddenHtmlPreviewViewportHeight,
  HTML_PREVIEW_SANDBOX_VERSION,
  HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR,
  MAX_HTML_PREVIEW_BYTES,
  readHtmlPreview,
} from "@alook/shared/html-preview-rules"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { webSdk } from "@/lib/alook-sdk"
import { createEpochScopedLruCache } from "./preview-cache-utils"

export { MAX_HTML_PREVIEW_BYTES, isHtmlPreviewFile } from "@alook/shared/html-preview-rules"
export { EMBED_THEME_VARIABLES as HTML_PREVIEW_THEME_VARIABLES } from "@/lib/theme/embed-theme"
export { HTML_PREVIEW_SANDBOX } from "@alook/shared/html-preview-csp"

export const HTML_PREVIEW_TOKEN_STALE_TIME_MS = 10 * 60_000
export const HTML_PREVIEW_TOKEN_GC_TIME_MS = 12 * 60_000
export const HTML_PREVIEW_SOURCE_GC_TIME_MS = 30 * 60_000
export const HTML_PREVIEW_SANDBOX_COOLDOWN_MS = 60_000

const MAX_KNOWN_LOADED_HTML_PREVIEW_URLS = 256
const knownLoadedPreviewUrls = createEpochScopedLruCache<true>(MAX_KNOWN_LOADED_HTML_PREVIEW_URLS)
const unavailableSandboxOrigins = new Map<string, number>()

export function isKnownLoadedHtmlPreviewUrl(scope: object, url: string | null | undefined): boolean {
  return Boolean(url && knownLoadedPreviewUrls.read(scope, url))
}

export function markKnownLoadedHtmlPreviewUrl(scope: object, url: string | null | undefined): void {
  if (url) knownLoadedPreviewUrls.write(scope, url, true)
}

export function forgetKnownLoadedHtmlPreviewUrl(scope: object, url: string | null | undefined): void {
  if (url) knownLoadedPreviewUrls.delete(scope, url)
}

export function clearKnownLoadedHtmlPreviewUrls(): void {
  knownLoadedPreviewUrls.invalidate()
}

export function isHtmlPreviewSandboxUnavailable(
  origin: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!origin) return false
  const until = unavailableSandboxOrigins.get(origin)
  if (until === undefined) return false
  if (until <= now) {
    unavailableSandboxOrigins.delete(origin)
    return false
  }
  return true
}

export function markHtmlPreviewSandboxUnavailable(
  origin: string | null | undefined,
  now = Date.now(),
): void {
  if (origin) unavailableSandboxOrigins.set(origin, now + HTML_PREVIEW_SANDBOX_COOLDOWN_MS)
}

export function clearHtmlPreviewSandboxUnavailable(origin?: string | null): void {
  if (origin) unavailableSandboxOrigins.delete(origin)
  else unavailableSandboxOrigins.clear()
}

registerAccountStorageResetListener(() => {
  clearKnownLoadedHtmlPreviewUrls()
  clearHtmlPreviewSandboxUnavailable()
})

const CHANNEL_ATTACHMENT_TARGET_RE = /^\/api\/community\/channels\/([^/]+)\/attachments\/([^/]+)$/
const STATIC_FIXTURE_PREVIEW_RE = /^\/preview\/[A-Za-z0-9._-]+\.html$/
const PRODUCTION_HTML_PREVIEW_ORIGIN = "https://preview.alook.page"
const STAGING_HTML_PREVIEW_ORIGIN = "https://staging-preview.alook.page"

const HtmlPreviewTokenResponseSchema = z.object({
  previewUrl: z.string().trim().min(1),
  origin: z.string().trim().min(1),
  expiresAt: z.string().trim().min(1),
})

export type HtmlPreviewTokenResponse = z.infer<typeof HtmlPreviewTokenResponseSchema>

function stripTrailingDots(hostname: string): string {
  const lower = hostname.toLowerCase()
  let end = lower.length
  while (end > 0 && lower.charCodeAt(end - 1) === 46) end -= 1
  return lower.slice(0, end)
}

function parseHtmlPreviewAttachmentTarget(
  attachmentUrl: string,
): { channelId: string; attachmentId: string } | null {
  const match = CHANNEL_ATTACHMENT_TARGET_RE.exec(attachmentUrl)
  if (!match) return null
  try {
    const channelId = decodeURIComponent(match[1]!)
    const attachmentId = decodeURIComponent(match[2]!)
    return channelId && attachmentId ? { channelId, attachmentId } : null
  } catch {
    return null
  }
}

export function isStaticFixtureHtmlPreviewUrl(attachmentUrl: string): boolean {
  return STATIC_FIXTURE_PREVIEW_RE.test(attachmentUrl)
}

export function staticFixtureHtmlPreviewUrl(attachmentUrl: string, appVersion = ""): string {
  return `${attachmentUrl}?preview=html&v=${encodeURIComponent(appVersion)}`
}

export function resolveHtmlPreviewPreconnectOrigin(hostname?: string): string | null {
  const raw = hostname ?? (typeof window !== "undefined" ? window.location.hostname : "")
  const normalized = stripTrailingDots(raw.trim())
  if (normalized === "alook.ai") return PRODUCTION_HTML_PREVIEW_ORIGIN
  if (normalized === "staging.alook.ai") return STAGING_HTML_PREVIEW_ORIGIN
  return null
}

export function resolveHtmlPreviewSandboxOrigin(currentOrigin?: string): string | null {
  const pageOrigin = currentOrigin ?? (typeof window !== "undefined" ? window.location.origin : "")
  if (!pageOrigin) return null
  try {
    const parsed = new URL(pageOrigin)
    const host = stripTrailingDots(parsed.hostname)
    if (parsed.protocol === "https:" && (parsed.port === "" || parsed.port === "443")) {
      return resolveHtmlPreviewPreconnectOrigin(host)
    }
    if (parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1")) {
      return `http://preview.alook.page.localhost${parsed.port ? `:${parsed.port}` : ""}`
    }
    return null
  } catch {
    return null
  }
}

export function buildHtmlPreviewSandboxUrl(
  attachmentUrl: string,
  currentOrigin?: string,
): string | null {
  if (!parseHtmlPreviewAttachmentTarget(attachmentUrl)) return null
  const origin = resolveHtmlPreviewSandboxOrigin(currentOrigin)
  if (!origin) return null
  return `${origin}/_sandbox?v=${encodeURIComponent(HTML_PREVIEW_SANDBOX_VERSION)}`
}

async function readBoundedHtmlBody(res: Response, signal?: AbortSignal): Promise<string> {
  const rawLength = res.headers?.get("content-length")
  if (rawLength !== null && rawLength !== undefined) {
    const contentLength = Number(rawLength)
    if (Number.isFinite(contentLength) && contentLength > MAX_HTML_PREVIEW_BYTES) {
      void res.body?.cancel?.().catch(() => undefined)
      throw new Error("HTML exceeds the preview limit")
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    return readHtmlPreview(res.body, signal)
  }
  const buffer = await res.arrayBuffer()
  if (buffer.byteLength > MAX_HTML_PREVIEW_BYTES) {
    throw new Error("HTML exceeds the preview limit")
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer)
  if (!text.trim() || text.includes("\0")) {
    throw new Error("Invalid HTML document")
  }
  return text
}

export async function fetchHtmlPreviewSource(
  attachmentUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!parseHtmlPreviewAttachmentTarget(attachmentUrl)) {
    throw new Error("Unsupported HTML attachment URL")
  }
  const res = await fetch(attachmentUrl, { credentials: "include", signal })
  if (!res.ok) {
    throw new Error(`Failed to fetch HTML preview (${res.status})`)
  }
  const text = await readBoundedHtmlBody(res, signal)
  if (hasForbiddenHtmlPreviewViewportHeight(text)) {
    throw new Error(HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR)
  }
  return text
}

export function verifyHtmlPreviewUrl(
  candidateUrl: string,
  currentOrigin?: string,
): { ok: true; url: string; origin: string } | { ok: false } {
  let parsed: URL
  try {
    parsed = new URL(candidateUrl)
  } catch {
    return { ok: false }
  }
  if (
    parsed.origin === "null"
    || parsed.username
    || parsed.password
    || parsed.hostname.endsWith(".")
    || !parsed.pathname.startsWith("/_att/")
  ) {
    return { ok: false }
  }

  const host = parsed.hostname.toLowerCase()
  if (
    parsed.protocol === "https:"
    && (parsed.port === "" || parsed.port === "443")
    && (host === "preview.alook.page" || host === "staging-preview.alook.page")
  ) {
    return { ok: true, url: parsed.toString(), origin: parsed.origin }
  }

  const pageOrigin = currentOrigin ?? (typeof window !== "undefined" ? window.location.origin : "")
  if (parsed.protocol === "http:" && host === "preview.alook.page.localhost" && pageOrigin) {
    try {
      const current = new URL(pageOrigin)
      const currentHost = stripTrailingDots(current.hostname)
      if (
        current.protocol === "http:"
        && (currentHost === "localhost" || currentHost === "127.0.0.1")
        && current.port === parsed.port
      ) {
        return { ok: true, url: parsed.toString(), origin: parsed.origin }
      }
    } catch {
      return { ok: false }
    }
  }

  return { ok: false }
}

export async function fetchHtmlPreviewToken(
  attachmentUrl: string,
  options?: { appVersion?: string; signal?: AbortSignal },
): Promise<HtmlPreviewTokenResponse> {
  const target = parseHtmlPreviewAttachmentTarget(attachmentUrl)
  if (!target) {
    throw new Error("Unsupported HTML attachment URL")
  }
  const version = options?.appVersion || undefined
  const data = await webSdk.channels.getAttachmentPreviewToken(
    target.channelId,
    target.attachmentId,
    version,
    { signal: options?.signal },
  )
  const parsed = HtmlPreviewTokenResponseSchema.parse(data)
  const verified = verifyHtmlPreviewUrl(parsed.previewUrl)
  if (!verified.ok || verified.origin !== parsed.origin) {
    throw new Error("Untrusted HTML preview origin")
  }
  return {
    previewUrl: verified.url,
    origin: verified.origin,
    expiresAt: parsed.expiresAt,
  }
}

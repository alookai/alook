import { z } from "zod"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { apiFetch } from "@/lib/api/client"
import { createEpochScopedLruCache } from "./preview-cache-utils"

export { MAX_HTML_PREVIEW_BYTES, isHtmlPreviewFile } from "@alook/shared/html-preview"
export { EMBED_THEME_VARIABLES as HTML_PREVIEW_THEME_VARIABLES } from "@/lib/theme/embed-theme"
export { HTML_PREVIEW_SANDBOX } from "@alook/shared/html-preview-csp"

export const HTML_PREVIEW_TOKEN_STALE_TIME_MS = 10 * 60_000
export const HTML_PREVIEW_TOKEN_GC_TIME_MS = 12 * 60_000

const MAX_KNOWN_LOADED_HTML_PREVIEW_URLS = 256
const knownLoadedPreviewUrls = createEpochScopedLruCache<true>(MAX_KNOWN_LOADED_HTML_PREVIEW_URLS)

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

registerAccountStorageResetListener(clearKnownLoadedHtmlPreviewUrls)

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
  const version = options?.appVersion ?? ""
  const query = version ? `?v=${encodeURIComponent(version)}` : ""
  const data = await apiFetch<unknown>(
    `/api/community/channels/${encodeURIComponent(target.channelId)}/attachments/${encodeURIComponent(target.attachmentId)}/preview-token${query}`,
    { method: "POST", signal: options?.signal },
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

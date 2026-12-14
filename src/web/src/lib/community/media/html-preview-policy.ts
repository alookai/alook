export { MAX_HTML_PREVIEW_BYTES, isHtmlPreviewFile } from "@alook/shared/html-preview"
export { EMBED_THEME_VARIABLES as HTML_PREVIEW_THEME_VARIABLES } from "@/lib/theme/embed-theme"
export { HTML_PREVIEW_SANDBOX } from "@alook/shared/html-preview-csp"

const CHANNEL_ATTACHMENT_API_PREFIX = "/api/community/channels/"
const CHANNEL_ATTACHMENT_PREVIEW_PREFIX = "/c/preview/channels/"

/**
 * Maps a community attachment URL onto the `/c/preview/*` HTML preview door so
 * native Tauri WebViews (whose allowlist permits `/c/*` and blocks `/api/*`)
 * load sandboxed HTML preview iframes directly with zero extra network hops.
 */
export function htmlAttachmentPreviewUrl(attachmentUrl: string, appVersion = ""): string {
  const base = attachmentUrl.startsWith(CHANNEL_ATTACHMENT_API_PREFIX)
    ? `${CHANNEL_ATTACHMENT_PREVIEW_PREFIX}${attachmentUrl.slice(CHANNEL_ATTACHMENT_API_PREFIX.length)}`
    : attachmentUrl
  return `${base}?preview=html&v=${encodeURIComponent(appVersion)}`
}

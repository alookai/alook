export const HTML_PREVIEW_SANDBOX = "allow-scripts"

const BASE_HTML_PREVIEW_CSP_DIRECTIVES = [
  `sandbox ${HTML_PREVIEW_SANDBOX}`,
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "media-src data: blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "child-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
] as const

function normalizeFrameAncestor(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed === "'self'" || trimmed === "'none'") return trimmed
  if (trimmed.includes("*") || /[\s;,'"<>]/.test(trimmed)) return null
  try {
    const url = new URL(trimmed)
    if (
      (url.protocol !== "https:" && url.protocol !== "http:")
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash
    ) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

export function buildHtmlPreviewCsp(frameAncestors?: readonly string[]): string {
  const normalized = frameAncestors
    ? [...new Set(frameAncestors.map(normalizeFrameAncestor).filter((v): v is string => v !== null))]
    : []
  const ancestors = normalized.length > 0 ? normalized.join(" ") : "'self'"
  return [...BASE_HTML_PREVIEW_CSP_DIRECTIVES, `frame-ancestors ${ancestors}`].join("; ")
}

export const HTML_PREVIEW_CSP = buildHtmlPreviewCsp(["'self'"])

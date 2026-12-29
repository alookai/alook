const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const LOCAL_AUTHORITY_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)(?:[/?#]|$)/i

const safeUrl = (raw: string, base?: string): URL | null => {
  try { return new URL(raw, base) } catch { return null }
}

export function parseLocalPreviewUrl(href: string | undefined): string | null {
  const trimmed = href?.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null
  const port = Number(LOCAL_AUTHORITY_RE.exec(trimmed)?.[1])
  const url = Number.isInteger(port) && port >= 1 && port <= 65_535 ? safeUrl(trimmed) : null
  if (!url || url.protocol !== "http:" || url.username || url.password) return null
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null
  return `${url.protocol}//${url.hostname}:${port}${url.pathname}${url.search}${url.hash}`
}

export function splitHttpOriginPath(ref: string): { origin: string; path: string } | null {
  const url = safeUrl(ref)
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null
  const explicitPort = /^https?:\/\/[^/]+:(\d+)/i.exec(ref)?.[1]
  const origin = explicitPort && !url.port ? `${url.protocol}//${url.hostname}:${explicitPort}` : url.origin
  return { origin, path: `${url.pathname}${url.search}${url.hash}` }
}

export const formatLocalPreviewOrigin = (targetUrl: string): string =>
  splitHttpOriginPath(targetUrl)?.origin.replace(/^https?:\/\//, "") ?? targetUrl

export const extractLocalPreviewPath = (targetUrl: string): string =>
  splitHttpOriginPath(targetUrl)?.path ?? "/"

export function formatLocalPreviewLabel(targetUrl: string): string {
  const origin = formatLocalPreviewOrigin(targetUrl)
  const path = extractLocalPreviewPath(targetUrl)
  return path === "/" ? origin : `${origin}${path}`
}

export function resolveLocalPreviewNavigatedUrl(baseUrl: string, path: string | null): string {
  if (!path || !path.startsWith("/") || /^\/[/\\]/.test(path)) return baseUrl
  const base = safeUrl(baseUrl)
  const next = base ? safeUrl(path, baseUrl) : null
  const port = LOCAL_AUTHORITY_RE.exec(baseUrl)?.[1] ?? next?.port
  if (!base || !next || next.origin !== base.origin || !port) return baseUrl
  return parseLocalPreviewUrl(`${next.protocol}//${next.hostname}:${port}${next.pathname}${next.search}${next.hash}`)
    ?? baseUrl
}

export const buildLocalPreviewProxyUrl = (proxyOrigin: string, targetUrl: string): string =>
  `${proxyOrigin}${extractLocalPreviewPath(targetUrl)}`

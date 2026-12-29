import { Buffer } from "node:buffer"
import { createHmac, timingSafeEqual } from "node:crypto"
import { isHtmlPreviewFile, MAX_WORKER_HTML_PREVIEW_BYTES } from "@alook/shared/html-preview"
import { isD1OverloadError, isTransientD1Error } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import { pageHostOrigin } from "@alook/shared/page-viewer"
import { authorizeAttachment } from "./attachment-media"
import { getPrimaryDb } from "./db"
import {
  htmlPreviewIframeRequiredResponse,
  isBlockedHtmlPreviewFetchMetadata,
  serveHtmlPreviewSandboxShell,
  serveSandboxedHtmlPreview,
} from "./html-attachment-preview"
import type { ApiEnv } from "../types"

const log = createLogger({ service: "community-html-preview-host" })

const HTML_PREVIEW_TOKEN_DOMAIN = "alook:html-preview-token:v1"
const HTML_PREVIEW_TOKEN_TTL_SEC = 15 * 60
const MAX_TOKEN_LENGTH = 1024
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const PREVIEW_TOKEN_PATH_RE = /^\/_att\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
const BUILTIN_PREVIEW_HOSTS = new Set([
  "preview.alook.page",
  "staging-preview.alook.page",
  "preview.alook.page.localhost",
])

interface HtmlPreviewTokenPayload {
  attachmentId: string
  channelId: string
  userId: string
  exp: number
  parentOrigin?: string
}

export interface MintedHtmlPreview {
  previewUrl: string
  origin: string
  expiresAt: string
}

export function stripTrailingDots(hostname: string): string {
  const lower = hostname.toLowerCase()
  let end = lower.length
  while (end > 0 && lower.charCodeAt(end - 1) === 46) end -= 1
  return lower.slice(0, end)
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = stripTrailingDots(hostname)
  return (
    normalized === "localhost"
    || normalized.endsWith(".localhost")
    || normalized === "127.0.0.1"
    || normalized === "[::1]"
  )
}

function isHtmlPreviewHostname(rawHostname: string): boolean {
  const normalized = stripTrailingDots(rawHostname)
  return normalized.length > 0 && BUILTIN_PREVIEW_HOSTS.has(normalized)
}

function parseForwardedLoopbackUrl(baseUrl: URL, headers?: Headers): URL | null {
  if (!headers || !isLoopbackHostname(baseUrl.hostname)) return null
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim()
  if (!forwardedHost || /[/?#@\s]/.test(forwardedHost)) return null
  try {
    const candidate = new URL(`${baseUrl.protocol}//${forwardedHost}${baseUrl.pathname}${baseUrl.search}`)
    if (candidate.username || candidate.password || candidate.hostname.endsWith(".")) return null
    if (!isLoopbackHostname(candidate.hostname)) return null
    return candidate
  } catch {
    return null
  }
}

export function resolveLoopbackForwardedUrl(requestUrl: string, headers?: Headers): string {
  const reqUrl = new URL(requestUrl)
  return parseForwardedLoopbackUrl(reqUrl, headers)?.href ?? requestUrl
}

export function resolveHtmlPreviewRequestUrl(request: Request, url: URL): URL | null {
  if (isHtmlPreviewHostname(url.hostname)) return url
  const forwarded = parseForwardedLoopbackUrl(url, request.headers)
  return forwarded && isHtmlPreviewHostname(forwarded.hostname) ? forwarded : null
}

function resolveHtmlPreviewOrigin(
  configuredOrigin: string | undefined,
  requestUrl: string,
): string | null {
  const reqUrl = new URL(requestUrl)
  const reqIsLoopback = isLoopbackHostname(reqUrl.hostname)
  const configured = pageHostOrigin(configuredOrigin)
  if (configured) {
    const configuredIsLoopback = isLoopbackHostname(new URL(configured).hostname)
    if (!reqIsLoopback || configuredIsLoopback) {
      return configured
    }
  }
  if (reqIsLoopback) {
    return `http://preview.alook.page.localhost${reqUrl.port ? `:${reqUrl.port}` : ""}`
  }
  return null
}

function normalizeLoopbackOrigin(raw: string | undefined, expectedPort: string): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (
      parsed.protocol !== "http:"
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      return null
    }
    const host = stripTrailingDots(parsed.hostname)
    if (host !== "localhost" && host !== "127.0.0.1") return null
    if (parsed.port !== expectedPort) return null
    return parsed.origin
  } catch {
    return null
  }
}

function resolveRequestedLoopbackParentOrigin(requestUrl: string): string | undefined {
  const reqUrl = new URL(requestUrl)
  if (!isLoopbackHostname(reqUrl.hostname)) return undefined
  const host = stripTrailingDots(reqUrl.hostname)
  if (host === "localhost" || host === "127.0.0.1") {
    return reqUrl.origin
  }
  return `http://localhost${reqUrl.port ? `:${reqUrl.port}` : ""}`
}

function resolveHtmlPreviewEmbedContext(
  previewUrl: URL,
  tokenParentOrigin?: string,
): { frameAncestors: string[]; parentOrigin: string } | null {
  const host = stripTrailingDots(previewUrl.hostname)
  if (host === "preview.alook.page") {
    return { frameAncestors: ["https://alook.ai"], parentOrigin: "https://alook.ai" }
  }
  if (host === "staging-preview.alook.page") {
    return {
      frameAncestors: ["https://staging.alook.ai"],
      parentOrigin: "https://staging.alook.ai",
    }
  }
  if (isLoopbackHostname(host)) {
    const portSuffix = previewUrl.port ? `:${previewUrl.port}` : ""
    const localhostOrigin = `http://localhost${portSuffix}`
    const ipv4Origin = `http://127.0.0.1${portSuffix}`
    const validatedParent = normalizeLoopbackOrigin(tokenParentOrigin, previewUrl.port)
    return {
      frameAncestors: [localhostOrigin, ipv4Origin],
      parentOrigin: validatedParent ?? localhostOrigin,
    }
  }
  return null
}

function derivePreviewSigningKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(HTML_PREVIEW_TOKEN_DOMAIN).digest()
}

export function signHtmlPreviewToken(
  secret: string,
  input: {
    attachmentId: string
    channelId: string
    userId: string
    parentOrigin?: string
    nowMs?: number
    ttlSec?: number
  },
): { token: string; exp: number } {
  const nowMs = input.nowMs ?? Date.now()
  const ttlSec = input.ttlSec ?? HTML_PREVIEW_TOKEN_TTL_SEC
  const exp = Math.floor(nowMs / 1000) + ttlSec
  const wire: Record<string, string | number> = {
    a: input.attachmentId,
    c: input.channelId,
    u: input.userId,
    exp,
  }
  if (input.parentOrigin) wire.p = input.parentOrigin
  const encoded = Buffer.from(JSON.stringify(wire), "utf8").toString("base64url")
  const sig = createHmac("sha256", derivePreviewSigningKey(secret))
    .update(encoded)
    .digest("base64url")
  return { token: `${encoded}.${sig}`, exp }
}

function verifyHtmlPreviewToken(
  secret: string | undefined,
  token: string,
  nowMs = Date.now(),
): HtmlPreviewTokenPayload | null {
  if (!secret || Buffer.byteLength(secret) < 16) return null
  if (token.length < 20 || token.length > MAX_TOKEN_LENGTH) return null
  const dot = token.indexOf(".")
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null
  const encoded = token.slice(0, dot)
  const sigStr = token.slice(dot + 1)
  if (sigStr.length !== 43 || !BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(sigStr)) return null

  const givenSig = Buffer.from(sigStr, "base64url")
  const expectedSig = createHmac("sha256", derivePreviewSigningKey(secret))
    .update(encoded)
    .digest()
  if (
    givenSig.length !== expectedSig.length
    || givenSig.toString("base64url") !== sigStr
    || !timingSafeEqual(givenSig, expectedSig)
  ) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const a = typeof record.a === "string" ? record.a : ""
  const c = typeof record.c === "string" ? record.c : ""
  const u = typeof record.u === "string" ? record.u : ""
  const exp = typeof record.exp === "number" ? record.exp : NaN
  const p = typeof record.p === "string" ? record.p : undefined
  if (
    !a || a.length > 128
    || !c || c.length > 128
    || !u || u.length > 128
    || !Number.isSafeInteger(exp)
    || exp * 1000 <= nowMs
  ) {
    return null
  }
  return {
    attachmentId: a,
    channelId: c,
    userId: u,
    exp,
    ...(p ? { parentOrigin: p } : {}),
  }
}

export function mintHtmlPreviewTarget(
  env: Pick<ApiEnv, "BETTER_AUTH_SECRET" | "ALOOK_HTML_PREVIEW_ORIGIN">,
  requestUrl: string,
  input: {
    attachmentId: string
    channelId: string
    userId: string
    appVersion?: string | null
    headers?: Headers
    nowMs?: number
  },
): MintedHtmlPreview | null {
  if (!env.BETTER_AUTH_SECRET || Buffer.byteLength(env.BETTER_AUTH_SECRET) < 16) return null
  const effectiveUrl = resolveLoopbackForwardedUrl(requestUrl, input.headers)
  const origin = resolveHtmlPreviewOrigin(env.ALOOK_HTML_PREVIEW_ORIGIN, effectiveUrl)
  if (!origin) return null
  const parentOrigin = resolveRequestedLoopbackParentOrigin(effectiveUrl)
  const { token, exp } = signHtmlPreviewToken(env.BETTER_AUTH_SECRET, {
    attachmentId: input.attachmentId,
    channelId: input.channelId,
    userId: input.userId,
    ...(parentOrigin ? { parentOrigin } : {}),
    nowMs: input.nowMs,
  })
  const version = typeof input.appVersion === "string" ? input.appVersion.slice(0, 64) : ""
  const query = version ? `?v=${encodeURIComponent(version)}` : ""
  return {
    previewUrl: `${origin}/_att/${token}${query}`,
    origin,
    expiresAt: new Date(exp * 1000).toISOString(),
  }
}

export function validatePreviewableHtmlAttachment(row: {
  filename: string
  contentType: string | null
  size: number | null
}): Response | null {
  if (!isHtmlPreviewFile(row.filename, row.contentType)) {
    return Response.json({ error: "HTML preview unavailable" }, { status: 415 })
  }
  if (row.size !== null && row.size > MAX_WORKER_HTML_PREVIEW_BYTES) {
    return Response.json({ error: "HTML exceeds the preview limit" }, { status: 422 })
  }
  return null
}

function jsonNoStoreError(body: Record<string, string>, status: number, retryAfter = "1"): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(status === 503 ? { "Retry-After": retryAfter } : {}),
    },
  })
}

function plainTextResponse(body: string | null, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

export async function handleHtmlPreviewHost(
  request: Request,
  url: URL,
  env: ApiEnv,
): Promise<Response> {
  if (url.hostname.endsWith(".")) {
    return plainTextResponse(request.method === "HEAD" ? null : "Not found\n", 404)
  }

  if (request.headers.get("x-forwarded-proto") === "http" && !isLoopbackHostname(url.hostname)) {
    if (url.pathname.startsWith("/_att/") || url.pathname === "/_sandbox") {
      return new Response(request.method === "HEAD" ? null : "HTTPS required\n", {
        status: 403,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      })
    }
    const httpsUrl = new URL(url.toString())
    httpsUrl.protocol = "https:"
    return new Response(null, {
      status: 301,
      headers: {
        Location: httpsUrl.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    })
  }

  const isHead = request.method === "HEAD"
  if (request.method !== "GET" && !isHead) {
    return plainTextResponse("Method not allowed\n", 405)
  }

  if (url.pathname === "/robots.txt") {
    return new Response(isHead ? null : "User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }

  if (url.pathname === "/_sandbox") {
    const sanitizedHeaders = new Headers(request.headers)
    sanitizedHeaders.delete("cookie")
    const embed = resolveHtmlPreviewEmbedContext(url)
    if (!embed) {
      return plainTextResponse(isHead ? null : "Not found\n", 404)
    }
    const response = serveHtmlPreviewSandboxShell(
      { headers: sanitizedHeaders, method: request.method },
      { frameAncestors: embed.frameAncestors, requestedVersion: url.searchParams.get("v") },
    )
    const headers = new Headers(response.headers)
    headers.delete("set-cookie")
    return new Response(response.body, { status: response.status, headers })
  }

  const match = PREVIEW_TOKEN_PATH_RE.exec(url.pathname)
  if (!match) {
    return plainTextResponse(isHead ? null : "Not found\n", 404)
  }

  const sanitizedHeaders = new Headers(request.headers)
  sanitizedHeaders.delete("cookie")

  if (isBlockedHtmlPreviewFetchMetadata(sanitizedHeaders, { allowCrossSite: true })) {
    const blocked = htmlPreviewIframeRequiredResponse({ allowCrossSite: true })
    return isHead ? new Response(null, { status: blocked.status, headers: blocked.headers }) : blocked
  }

  const verified = verifyHtmlPreviewToken(env.BETTER_AUTH_SECRET, match[1]!)
  if (!verified) {
    return jsonNoStoreError({ error: "invalid or expired preview token" }, 403)
  }

  const embed = resolveHtmlPreviewEmbedContext(url, verified.parentOrigin)
  if (!embed) {
    return plainTextResponse(isHead ? null : "Not found\n", 404)
  }

  try {
    const db = getPrimaryDb(env.DB)
    const authz = await authorizeAttachment(
      { userId: verified.userId },
      db,
      verified.attachmentId,
      { requireHuman: true, channelId: verified.channelId },
    )
    if (!authz.ok) {
      return jsonNoStoreError({ error: "attachment not found" }, 404)
    }

    const remainingTokenSec = Math.floor(verified.exp - Date.now() / 1000)
    const response = await serveSandboxedHtmlPreview(
      { signal: request.signal, headers: sanitizedHeaders },
      env,
      authz.row,
      {
        allowCrossSite: true,
        frameAncestors: embed.frameAncestors,
        parentOrigin: embed.parentOrigin,
        cacheMaxAgeSec: remainingTokenSec,
      },
    )
    const headers = new Headers(response.headers)
    headers.delete("set-cookie")
    if (isHead) {
      void response.body?.cancel?.().catch(() => undefined)
      return new Response(null, { status: response.status, headers })
    }
    return new Response(response.body, { status: response.status, headers })
  } catch (err) {
    const fields = {
      route: "preview/_att/[token]",
      attachmentId: verified.attachmentId,
      err: err instanceof Error ? err : String(err),
    }
    if (isTransientD1Error(err)) {
      const overloaded = isD1OverloadError(err)
      log.warn("transient_html_preview_error", { ...fields, ...(overloaded ? { overload: true } : {}) })
      return jsonNoStoreError({ error: "service temporarily unavailable" }, 503, overloaded ? "2" : "1")
    }
    log.error("isolated_html_preview_failure", fields)
    return jsonNoStoreError({ error: "internal error", code: "internal" }, 500)
  }
}

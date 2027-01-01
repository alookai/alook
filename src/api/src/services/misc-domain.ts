import {
  MAX_MESSAGE_CONTENT_LENGTH,
  OwnerDiagnosticReportSchema,
  type DiagnosticReportFailureCode,
  type OwnerDiagnosticReport,
} from "@alook/shared"
import { OwnerMessageAuthInputSchema } from "@alook/shared/owner-auth"
import {
  readAnalyticsConsentCookie,
  type AnalyticsConsentDecision,
} from "@alook/shared/attribution-validation"
import { z } from "zod"

export const PUSH_INSTALLATION_ID_HEADER = "X-Alook-Push-Installation-Id"

const INSTALLATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const PUSH_CAPABILITY_FLAGS = [
  "rich_ios",
  "direct_reply_android",
  "live_activity_ios",
  "live_updates_android",
  "direct_reply_signed_android",
] as const

export const DIRECT_REPLY_BEARER_RE = /^\s*Bearer\s+(adr_[0-9a-f]{64})\s*$/i

export function generateDirectReplyToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `adr_${hex}`
}

export const notificationDeviceInstallationIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(INSTALLATION_ID_PATTERN, "invalid installation id")

export const notificationDeviceUnregistrationSchema = z
  .object({
    providerToken: z.string().min(16).max(4096).optional(),
    previousProviderToken: z.string().min(16).max(4096).optional(),
  })
  .strict()

const IOS_PUSH_TOKEN_PATTERN = /^[0-9a-fA-F]{64,256}$/
const IOS_LIVE_ACTIVITY_TOKEN_PATTERN = /^[0-9a-fA-F]{64,512}$/
const ANDROID_PUSH_TOKEN_PATTERN = /^[A-Za-z0-9:_-]{16,512}$/

export const notificationLiveActivityTokenSchema = z
  .object({
    installationId: notificationDeviceInstallationIdSchema,
    kind: z.enum(["start", "update"]),
    token: z.string().regex(IOS_LIVE_ACTIVITY_TOKEN_PATTERN, "invalid live activity token").nullable(),
  })
  .strict()

export const notificationDirectReplySchema = z
  .object({
    targetId: z.string().min(1).max(128),
    content: z.string().trim().min(1).max(MAX_MESSAGE_CONTENT_LENGTH),
    clientNonce: z.string().min(1).max(128).optional(),
    ownerMessageAuth: OwnerMessageAuthInputSchema.optional(),
  })
  .strict()

export const notificationDeviceRegistrationSchema = z
  .object({
    installationId: notificationDeviceInstallationIdSchema,
    platform: z.enum(["ios", "android"]),
    providerEnvironment: z.enum(["sandbox", "production"]),
    providerToken: z.string().min(16).max(512),
    previousProviderToken: z.string().min(16).max(512).optional(),
    appVersion: z.string().min(1).max(128).optional(),
    capabilities: z.array(z.enum(PUSH_CAPABILITY_FLAGS)).max(5).optional(),
  })
  .strict()
  .superRefine(({ platform, providerEnvironment, providerToken, previousProviderToken }, ctx) => {
    if (platform === "android" && providerEnvironment !== "production") {
      ctx.addIssue({
        code: "custom",
        path: ["providerEnvironment"],
        message: "Android devices require the production environment",
      })
    }
    const tokenPattern = platform === "ios" ? IOS_PUSH_TOKEN_PATTERN : ANDROID_PUSH_TOKEN_PATTERN
    if (!tokenPattern.test(providerToken)) {
      ctx.addIssue({
        code: "custom",
        path: ["providerToken"],
        message: "Invalid push provider token format",
      })
    }
    if (previousProviderToken !== undefined && !tokenPattern.test(previousProviderToken)) {
      ctx.addIssue({
        code: "custom",
        path: ["previousProviderToken"],
        message: "Invalid previous push provider token format",
      })
    }
  })

export async function hashProviderToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export type ApiAnalyticsConsentDecision = AnalyticsConsentDecision

export const readAnalyticsConsent = readAnalyticsConsentCookie

export type ApiOwnerDiagnosticReportSource = Readonly<{
  id: string
  status: "pending" | "uploaded" | "failed"
  failureCode: DiagnosticReportFailureCode | null
  deadlineAt: number
  completedAt: number | null
  objectExpiresAt: number | null
}>

export function projectOwnerDiagnosticReport(
  report: ApiOwnerDiagnosticReportSource,
  nowMs: number,
): OwnerDiagnosticReport {
  return OwnerDiagnosticReportSchema.parse({
    reportId: report.id,
    status: report.status,
    deadlineAt: report.deadlineAt,
    completedAt: report.completedAt,
    failureCode: report.failureCode,
    objectExpired:
      report.status === "uploaded"
      && report.objectExpiresAt !== null
      && report.objectExpiresAt <= nowMs,
  })
}

export function avatarInitial(name: string): string {
  return (name.trim().charAt(0) || "?").toUpperCase()
}

const ALLOWED_GOOGLE_AVATAR_HOST = /^lh[3-6]\.googleusercontent\.com$/
const ALLOWED_IMAGE_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])
const MAX_AVATAR_BYTES = 5 * 1024 * 1024
const AVATAR_FETCH_TIMEOUT_MS = 5_000

export function allowedExternalAvatarUrl(value: string): URL | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  if (
    url.protocol !== "https:"
    || url.username
    || url.password
    || (url.port && url.port !== "443")
    || (host !== "avatars.githubusercontent.com" && !ALLOWED_GOOGLE_AVATAR_HOST.test(host))
  ) {
    return null
  }
  return url
}

async function readLimitedImage(response: Response): Promise<{ bytes: Uint8Array; type: string }> {
  if (!response.ok || response.status >= 300) throw new Error("avatar request failed")
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!ALLOWED_IMAGE_TYPES.has(type)) throw new Error("avatar response is not a supported image")
  const contentLength = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(contentLength) && contentLength > MAX_AVATAR_BYTES) {
    throw new Error("avatar response is too large")
  }
  if (!response.body) throw new Error("avatar response body is missing")

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      size += result.value.byteLength
      if (size > MAX_AVATAR_BYTES) {
        await reader.cancel()
        throw new Error("avatar response is too large")
      }
      chunks.push(result.value)
    }
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, type }
}

export async function fetchExternalAvatarImage(
  source: URL,
): Promise<
  | { ok: true; body: ArrayBuffer; type: string; size: number }
  | { ok: false; status: 502 | 504; error: string }
> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AVATAR_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(source, {
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: [...ALLOWED_IMAGE_TYPES].join(", ") },
    })
    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: 502, error: "external avatar redirect rejected" }
    }
    const image = await readLimitedImage(response)
    const body = new ArrayBuffer(image.bytes.byteLength)
    new Uint8Array(body).set(image.bytes)
    return { ok: true, body, type: image.type, size: image.bytes.byteLength }
  } catch {
    return {
      ok: false,
      status: controller.signal.aborted ? 504 : 502,
      error: controller.signal.aborted
        ? "external avatar timed out"
        : "external avatar unavailable",
    }
  } finally {
    clearTimeout(timer)
  }
}

import type { AnalyticsEventInput } from "@alook/shared/analytics"
import type { Logger } from "@alook/shared"
import { recordAnalyticsEvent } from "../services/analytics"
import { nativeOauthJson } from "../services/native-oauth"
import type { ApiEnv, AppEnv } from "../types"

export const DEFAULT_QR_AUTH_REDIRECT_PATH = "/c/me"

export const qrAuthErrJson = (error: string, status: number): Response =>
  nativeOauthJson({ error }, { status })

export function getQrAuthConfig(
  env: AppEnv["Bindings"],
): { secret: string; baseUrl: string } | null {
  const secret = env.BETTER_AUTH_SECRET?.trim()
  const baseUrl = env.BETTER_AUTH_URL?.trim()
  return secret && baseUrl ? { secret, baseUrl } : null
}

export function qrAuthRateLimited(retryAfterSec: number | undefined): Response {
  const headers = new Headers()
  if (retryAfterSec !== undefined) headers.set("Retry-After", String(retryAfterSec))
  return nativeOauthJson({ error: "rate_limited" }, { status: 429, headers })
}

export function isCrossSiteFetch(request: Pick<Request, "headers">): boolean {
  return request.headers.get("Sec-Fetch-Site")?.trim().toLowerCase() === "cross-site"
}

export async function runQrAuthDb<T>(
  log: Logger,
  label: string,
  work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: await work() }
  } catch {
    log.error(`${label} unavailable`)
    return { ok: false, response: qrAuthErrJson("temporarily_unavailable", 503) }
  }
}

export async function runQrAuthBestEffort(
  log: Logger,
  label: string,
  work: () => Promise<unknown>,
): Promise<void> {
  try {
    await work()
  } catch {
    log.warn(`${label} unavailable`)
  }
}

export function classifyOttVerifyError(error: unknown): "account_deleted_or_bot" | "ott_verify_failed" {
  if (error && typeof error === "object") {
    const code = "code" in error && typeof error.code === "string" ? error.code : ""
    const message = "message" in error && typeof error.message === "string" ? error.message : ""
    if (/ACCOUNT_DELETED|deleted|bot/i.test(`${code} ${message}`)) {
      return "account_deleted_or_bot"
    }
  }
  return "ott_verify_failed"
}

export function recordQrAuthMetric(
  env: Pick<ApiEnv, "ANALYTICS"> | undefined,
  event: Omit<AnalyticsEventInput, "actorId">,
): void {
  // Strictly zero-PII: omit actorId and restrict all strings to allowlisted slugs.
  recordAnalyticsEvent(env, event)
}

export function recordQrAuthError(
  env: Pick<ApiEnv, "ANALYTICS"> | undefined,
  name: string,
  surface: string,
  target: string,
  errorCode: string,
  durationMs?: number,
): void {
  recordQrAuthMetric(env, {
    kind: "operation",
    name,
    surface,
    target,
    outcome: "error",
    errorCode,
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
}

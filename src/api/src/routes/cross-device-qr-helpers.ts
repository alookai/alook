import type { AnalyticsEventInput } from "@alook/shared/analytics"
import {
  qrAuthDeviceCertBundleSchema,
  qrAuthDeviceCertRequestSchema,
  type Logger,
  type QrAuthDeviceCertBundle,
  type QrAuthDeviceCertRequest,
} from "@alook/shared"
import { isBotMessageCertScopes, verifyOwnerDeviceCert } from "@alook/shared/owner-auth"
import { recordAnalyticsEvent } from "../services/analytics"
import { nativeOauthJson } from "../services/native-oauth"
import { wsDoFetch } from "../services/ws-do-client"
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

async function callUserQrCertDo(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN">,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (!env.WS_DO_WORKER && !env.DEV_WS_DO_URL) return null
  try {
    const res = await wsDoFetch(
      env as ApiEnv,
      `/user/${encodeURIComponent(userId)}/owner-security/qr-cert`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3_000),
      },
    )
    if (!res.ok) return null
    const parsed: unknown = await res.json().catch(() => null)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export async function storeQrDeviceCertRequest(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN">,
  userId: string,
  sessionId: string,
  req: QrAuthDeviceCertRequest,
): Promise<void> {
  await callUserQrCertDo(env, userId, { op: "put_req", sessionId, req })
}

export async function readQrDeviceCertRequest(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN">,
  userId: string,
  sessionId: string,
): Promise<QrAuthDeviceCertRequest | null> {
  const res = await callUserQrCertDo(env, userId, { op: "get_req", sessionId })
  const parsed = qrAuthDeviceCertRequestSchema.safeParse(res?.req)
  return parsed.success ? parsed.data : null
}

/**
 * Validates and stages an optional QR device cert bundle in UserRelayDO.
 * Strictly fail-open: logs error telemetry and returns `false` on any failure so QR sign-in never breaks.
 */
export async function attachQrDeviceCertBundle(input: {
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN" | "ANALYTICS">
  sessionId: string
  userId: string
  surface: string
  bundle: QrAuthDeviceCertBundle
}): Promise<boolean> {
  const { env, sessionId, userId, surface, bundle } = input
  const fail = (errorCode: string) => {
    recordQrAuthError(env, "qr_auth.device_cert_attach", surface, "approve", errorCode)
    return false
  }
  if (bundle.cert.ownerUserId !== userId) return fail("cert_owner_mismatch")
  if (isBotMessageCertScopes(bundle.cert.allowedScopes)) return fail("cert_scope_invalid")
  const sigValid = await verifyOwnerDeviceCert(bundle.cert, bundle.ownerRootPubKey, {
    ownerUserId: userId,
    strictExpiry: true,
  })
  if (!sigValid) return fail("cert_sig_invalid")
  const res = await callUserQrCertDo(env, userId, { op: "put_bundle", sessionId, bundle })
  if (!res || res.ok !== true) {
    const code = typeof res?.errorCode === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(res.errorCode)
      ? res.errorCode
      : "do_unavailable"
    return fail(code)
  }
  recordQrAuthMetric(env, {
    kind: "operation", name: "qr_auth.device_cert_attach", surface, target: "approve", outcome: "ok",
  })
  return true
}

export async function consumeQrDeviceCertBundle(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN" | "ANALYTICS">,
  userId: string,
  sessionId: string,
  surface: string,
): Promise<QrAuthDeviceCertBundle | null> {
  const res = await callUserQrCertDo(env, userId, { op: "consume_bundle", sessionId })
  const parsed = qrAuthDeviceCertBundleSchema.safeParse(res?.bundle)
  if (!parsed.success) return null
  recordQrAuthMetric(env, {
    kind: "operation", name: "qr_auth.device_cert_deliver", surface, target: "exchange", outcome: "ok",
  })
  return parsed.data
}

export async function clearQrDeviceCertState(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN">,
  userId: string,
  sessionId: string,
): Promise<void> {
  await callUserQrCertDo(env, userId, { op: "clear", sessionId })
}

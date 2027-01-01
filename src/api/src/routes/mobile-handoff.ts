import {
  createLogger,
  isUniqueConstraintError,
  MOBILE_HANDOFF_SCAN_TTL_MS,
  mobileHandoffClaimRequestSchema,
  mobileHandoffDecisionRequestSchema,
  mobileHandoffExchangeRequestSchema,
  mobileHandoffStatusRequestSchema,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCookieHumanAuth } from "../middleware/auth"
import { constantTimeStringEqual } from "../services/bot-webhook-crypto"
import {
  issueSealedOneTimeToken,
  MOBILE_HANDOFF_OTT_DOMAIN,
  verifyAndConsumeOneTimeToken,
} from "../services/cross-device-qr-auth"
import { getPrimaryDb } from "../services/db"
import {
  buildMobileHandoffOttAad,
  buildMobileHandoffQrUrl,
  computeEffectiveHandoffStatus,
  decryptMobileHandoffOtt,
  deriveCoarseDeviceHint,
  generateMobileHandoffSecret,
  generateSixDigitCode,
  hashMobileHandoffCode,
} from "../services/mobile-handoff"
import {
  copySetCookieHeaders,
  nativeOauthJson,
  parseNativeOauthJson,
  pkceChallenge,
  sha256Hex,
} from "../services/native-oauth"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import type { ApiEnv, AppEnv } from "../types"
import {
  attachQrDeviceCertBundle,
  classifyOttVerifyError,
  clearQrDeviceCertState,
  consumeQrDeviceCertBundle,
  readQrDeviceCertRequest,
  recordQrAuthError,
  recordQrAuthMetric,
  storeQrDeviceCertRequest,
} from "./cross-device-qr-helpers"
import { tryGetExecutionCtx } from "./route-helpers"

const MAX_CODE_COLLISION_RETRIES = 3
const DEFAULT_REDIRECT_PATH = "/c/me"

const handoffLog = createLogger({ service: "auth/mobile-handoff" })

const errJson = (error: string, status: number): Response => nativeOauthJson({ error }, { status })

function getAuthConfig(env: AppEnv["Bindings"]): { secret: string; baseUrl: string } | null {
  const secret = env.BETTER_AUTH_SECRET?.trim()
  const baseUrl = env.BETTER_AUTH_URL?.trim()
  return secret && baseUrl ? { secret, baseUrl } : null
}

function rateLimited(retryAfterSec: number | undefined): Response {
  const headers = new Headers()
  if (retryAfterSec !== undefined) headers.set("Retry-After", String(retryAfterSec))
  return nativeOauthJson({ error: "rate_limited" }, { status: 429, headers })
}

async function runDb<T>(
  action: string,
  work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: await work() }
  } catch {
    handoffLog.error(`mobile handoff ${action} unavailable`)
    return { ok: false, response: errJson("temporarily_unavailable", 503) }
  }
}

async function bestEffort(action: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch {
    handoffLog.warn(`mobile handoff ${action} unavailable`)
  }
}

async function createWithRetry(
  env: Pick<ApiEnv, "ANALYTICS">,
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  secret: string,
  baseUrl: string,
  remaining: number,
  startedAt: number,
): Promise<Response> {
  const sessionId = generateMobileHandoffSecret()
  const qrToken = generateMobileHandoffSecret()
  const code = generateSixDigitCode()
  const [qrTokenHash, codeHash] = await Promise.all([
    sha256Hex(qrToken),
    hashMobileHandoffCode(code, secret),
  ])
  try {
    const row = await queries.mobileHandoff.createHandoff(db, { id: sessionId, userId, qrTokenHash, codeHash })
    recordQrAuthMetric(env, {
      kind: "operation", name: "qr_auth.create", surface: "mobile_handoff", target: "qr",
      outcome: "ok", durationMs: Date.now() - startedAt,
    })
    return nativeOauthJson({
      sessionId: row.id,
      qrUrl: buildMobileHandoffQrUrl(baseUrl, qrToken),
      code,
      expiresAt: row.expiresAt,
      ttlMs: MOBILE_HANDOFF_SCAN_TTL_MS,
    })
  } catch (error) {
    if (isUniqueConstraintError(error) && remaining > 1) {
      return createWithRetry(env, db, userId, secret, baseUrl, remaining - 1, startedAt)
    }
    handoffLog.error("mobile handoff create unavailable")
    recordQrAuthError(env, "qr_auth.create", "mobile_handoff", "qr", "db_unavailable", Date.now() - startedAt)
    return errJson("temporarily_unavailable", 503)
  }
}

async function failExchangeAndRespond(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN">,
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  claimId: string,
): Promise<Response> {
  await clearQrDeviceCertState(env, userId, claimId)
  await bestEffort("exchange fail update", () => queries.mobileHandoff.finalizeExchange(db, claimId, "failed"))
  return errJson("invalid_handoff", 400)
}

export const mobileHandoffRoutes = new Hono<AppEnv>()
  .post("/create", requireCookieHumanAuth(), async (c) => {
    const startedAt = Date.now()
    const contentType = c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase()
    if (contentType && contentType !== "application/json") {
      return errJson("invalid_request", 415)
    }
    const auth = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffCreate", auth.userId)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.create", "mobile_handoff", "qr", "rate_limited")
      return rateLimited(rate.retryAfterSec)
    }
    const cfg = getAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.create", "mobile_handoff", "qr", "config_missing")
      return errJson("temporarily_unavailable", 503)
    }
    return createWithRetry(
      c.env,
      getPrimaryDb(c.env.DB),
      auth.userId,
      cfg.secret,
      cfg.baseUrl,
      MAX_CODE_COLLISION_RETRIES,
      startedAt,
    )
  })
  .post("/status", requireCookieHumanAuth(), async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.status", "mobile_handoff_status", "forward", "config_missing")
      return errJson("temporarily_unavailable", 503)
    }
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffStatusRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffDesktopPoll", auth.userId)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.status", "mobile_handoff_status", "forward", "rate_limited")
      return rateLimited(rate.retryAfterSec)
    }

    const rowRes = await runDb("status", () =>
      queries.mobileHandoff.getDesktopHandoff(getPrimaryDb(c.env.DB), {
        sessionId: parsed.data.sessionId,
        userId: auth.userId,
      }),
    )
    if (!rowRes.ok) {
      recordQrAuthError(c.env, "qr_auth.status", "mobile_handoff_status", "forward", "db_unavailable")
      return rowRes.response
    }
    const row = rowRes.value
    if (!row) return errJson("not_found", 404)
    const effective = computeEffectiveHandoffStatus(row)
    const deviceCertRequest = effective === "scanned"
      ? await readQrDeviceCertRequest(c.env, auth.userId, row.id)
      : null
    return nativeOauthJson({
      status: effective,
      ...(row.deviceHint ? { deviceHint: row.deviceHint } : {}),
      ...(deviceCertRequest ? { deviceCertRequest } : {}),
      expiresAt: row.expiresAt,
      ...(row.confirmExpiresAt !== null ? { confirmExpiresAt: row.confirmExpiresAt } : {}),
    })
  })
  .post("/claim", async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.scan", "mobile_handoff", "forward_claim", "config_missing")
      return errJson("temporarily_unavailable", 503)
    }
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffClaimRequestSchema)
    if (!parsed.ok) return parsed.response
    const scanSurf = "qrToken" in parsed.data ? "mobile_handoff_qr" : "mobile_handoff_code"
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const claimRate = await checkRateLimit(c.env, "auth:mobileHandoffClaimIp", ipKey)
    if (!claimRate.allowed) {
      recordQrAuthError(c.env, "qr_auth.scan", scanSurf, "forward_claim", "rate_limited")
      return rateLimited(claimRate.retryAfterSec)
    }
    if ("code" in parsed.data) {
      const codeRate = await checkRateLimit(c.env, "auth:mobileHandoffCodeIp", ipKey)
      if (!codeRate.allowed) {
        recordQrAuthError(c.env, "qr_auth.scan", "mobile_handoff_code", "forward_claim", "rate_limited")
        return rateLimited(codeRate.retryAfterSec)
      }
      const globalCodeRate = await checkRateLimit(c.env, "auth:mobileHandoffCodeGlobal", "global")
      if (!globalCodeRate.allowed) {
        recordQrAuthError(c.env, "qr_auth.scan", "mobile_handoff_code", "forward_claim", "rate_limited")
        return rateLimited(globalCodeRate.retryAfterSec)
      }
    }

    const db = getPrimaryDb(c.env.DB)
    const deviceHint = deriveCoarseDeviceHint(c.req.header("User-Agent") ?? null)
    const claimedRes = await runDb("claim", async () => {
      const secretKey = "qrToken" in parsed.data
        ? { qrTokenHash: await sha256Hex(parsed.data.qrToken) }
        : { codeHash: await hashMobileHandoffCode(parsed.data.code, cfg.secret) }
      return queries.mobileHandoff.claimPendingHandoff(db, {
        ...secretKey,
        claimChallenge: parsed.data.claimChallenge,
        deviceHint,
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
      })
    })
    if (!claimedRes.ok) {
      recordQrAuthError(c.env, "qr_auth.scan", scanSurf, "forward_claim", "db_unavailable")
      return claimedRes.response
    }
    const claimed = claimedRes.value
    if (!claimed) {
      if (parsed.data.sessionId) {
        await bestEffort("failed attempt counter", () =>
          queries.mobileHandoff.recordFailedAttempt(db, parsed.data.sessionId!),
        )
      }
      recordQrAuthError(c.env, "qr_auth.scan", scanSurf, "forward_claim", "token_invalid")
      return errJson("invalid_or_expired", 400)
    }
    if (
      "qrToken" in parsed.data
      && parsed.data.devicePubKey
      && parsed.data.deviceLabel
      && parsed.data.reqMac
    ) {
      await storeQrDeviceCertRequest(c.env, claimed.userId, claimed.id, {
        devicePubKey: parsed.data.devicePubKey,
        deviceLabel: parsed.data.deviceLabel,
        reqMac: parsed.data.reqMac,
      })
    }
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.scan", surface: scanSurf, target: "forward_claim",
      outcome: "ok", durationMs: Math.max(0, (claimed.scannedAt ?? Date.now()) - claimed.createdAt),
    })
    return nativeOauthJson({
      claimId: claimed.id,
      status: "scanned" as const,
      expiresAt: claimed.confirmExpiresAt ?? claimed.expiresAt,
    })
  })
  .post("/decision", requireCookieHumanAuth(), async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.decision", "mobile_handoff", "direct_confirm", "config_missing")
      return errJson("temporarily_unavailable", 503)
    }
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffDecisionRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const surface = parsed.data.action === "approve" ? "mobile_handoff_approve" : "mobile_handoff_reject"
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffDecision", auth.userId)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "rate_limited")
      return rateLimited(rate.retryAfterSec)
    }

    const db = getPrimaryDb(c.env.DB)
    if (parsed.data.action === "reject") {
      const res = await runDb("reject", () =>
        queries.mobileHandoff.rejectHandoff(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
      )
      if (!res.ok) {
        recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "db_unavailable")
        return res.response
      }
      if (!res.value) {
        recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "invalid_state")
        return errJson("invalid_state", 409)
      }
      await clearQrDeviceCertState(c.env, auth.userId, parsed.data.sessionId)
      recordQrAuthMetric(c.env, {
        kind: "operation", name: "qr_auth.decision", surface, target: "direct_confirm",
        outcome: "cancelled",
        durationMs: Math.max(0, Date.now() - (res.value.scannedAt ?? res.value.createdAt)),
      })
      return nativeOauthJson({ status: "rejected" as const })
    }

    const currentRes = await runDb("lookup", () =>
      queries.mobileHandoff.getDesktopHandoff(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
    )
    if (!currentRes.ok) {
      recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "db_unavailable")
      return currentRes.response
    }
    const current = currentRes.value
    const effective = current ? computeEffectiveHandoffStatus(current) : null
    if (
      !current
      || current.status !== "scanned"
      || !current.claimChallenge
      || effective !== "scanned"
    ) {
      recordQrAuthError(
        c.env, "qr_auth.decision", surface, "direct_confirm",
        effective === "expired" ? "confirm_expired" : "invalid_state",
      )
      return errJson("invalid_state", 409)
    }

    let certAttached = false
    if (parsed.data.deviceCertBundle) {
      certAttached = await attachQrDeviceCertBundle({
        env: c.env,
        sessionId: current.id,
        userId: auth.userId,
        surface,
        bundle: parsed.data.deviceCertBundle,
      })
    }

    const sealed = await issueSealedOneTimeToken({
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      headers: c.req.raw.headers,
      secret: cfg.secret,
      domain: MOBILE_HANDOFF_OTT_DOMAIN,
      aad: buildMobileHandoffOttAad(current.id, auth.userId, current.claimChallenge),
    })
    if (!sealed) {
      if (certAttached) await clearQrDeviceCertState(c.env, auth.userId, current.id)
      handoffLog.warn("mobile handoff token generation failed")
      recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "ott_generate_failed")
      return errJson("temporarily_unavailable", 503)
    }

    const approvedRes = await runDb("approve", () =>
      queries.mobileHandoff.approveHandoff(db, {
        sessionId: current.id,
        userId: auth.userId,
        claimChallenge: current.claimChallenge!,
        ottCiphertext: sealed.ottCiphertext,
        ottHash: sealed.ottHash,
      }),
    )
    if (!approvedRes.ok) {
      if (certAttached) await clearQrDeviceCertState(c.env, auth.userId, current.id)
      recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "db_unavailable")
      return approvedRes.response
    }
    if (!approvedRes.value) {
      if (certAttached) await clearQrDeviceCertState(c.env, auth.userId, current.id)
      recordQrAuthError(c.env, "qr_auth.decision", surface, "direct_confirm", "invalid_state")
      return errJson("invalid_state", 409)
    }
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.decision", surface: "mobile_handoff_approve", target: "direct_confirm",
      outcome: "ok",
      durationMs: Math.max(0, (approvedRes.value.approvedAt ?? Date.now()) - (current.scannedAt ?? current.createdAt)),
    })
    return nativeOauthJson({
      status: "approved" as const,
      expiresAt: approvedRes.value.confirmExpiresAt ?? approvedRes.value.expiresAt,
    })
  })
  .post("/exchange", async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "config_missing")
      return errJson("temporarily_unavailable", 503)
    }
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffExchangeRequestSchema)
    if (!parsed.ok) return parsed.response
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffExchangeIp", ipKey)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "rate_limited")
      return rateLimited(rate.retryAfterSec)
    }

    const db = getPrimaryDb(c.env.DB)
    const claimChallenge = await pkceChallenge(parsed.data.claimVerifier)
    const candidateRes = await runDb("exchange lookup", () =>
      queries.mobileHandoff.getExchangeCandidate(db, parsed.data.claimId),
    )
    if (!candidateRes.ok) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "db_unavailable")
      return candidateRes.response
    }
    const candidate = candidateRes.value
    if (!candidate || !candidate.claimChallenge) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "invalid_handoff")
      return errJson("invalid_handoff", 400)
    }
    if (!constantTimeStringEqual(candidate.claimChallenge, claimChallenge)) {
      await bestEffort("exchange attempt counter", () =>
        queries.mobileHandoff.recordFailedAttempt(db, candidate.id),
      )
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "pkce_mismatch")
      return errJson("invalid_handoff", 400)
    }

    const effective = computeEffectiveHandoffStatus(candidate)
    if (effective === "scanned") {
      return nativeOauthJson({
        status: "waiting_approval" as const,
        expiresAt: candidate.confirmExpiresAt ?? candidate.expiresAt,
      })
    }
    if (effective === "expired") return nativeOauthJson({ status: "expired" as const })
    if (
      effective === "rejected"
      || effective === "cancelled"
      || effective === "replaced"
      || effective === "failed"
    ) {
      return nativeOauthJson({ status: "rejected" as const })
    }
    if (effective !== "approved") {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "invalid_state")
      return errJson("invalid_handoff", 400)
    }

    const claimedRes = await runDb("exchange lock", () =>
      queries.mobileHandoff.claimExchange(db, { claimId: candidate.id, claimChallenge }),
    )
    if (!claimedRes.ok) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "db_unavailable")
      return claimedRes.response
    }
    const claimed = claimedRes.value
    if (!claimed || !claimed.ottCiphertext || !claimed.ottHash) {
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "invalid_state")
      return errJson("invalid_handoff", 400)
    }

    const aad = buildMobileHandoffOttAad(claimed.id, claimed.userId, claimChallenge)
    const ott = await decryptMobileHandoffOtt(claimed.ottCiphertext, cfg.secret, aad)
    if (!ott || !constantTimeStringEqual(await sha256Hex(ott), claimed.ottHash)) {
      recordQrAuthError(
        c.env, "qr_auth.exchange", "mobile_handoff", "forward",
        ott ? "ott_hash_mismatch" : "ott_decrypt_failed",
      )
      return failExchangeAndRespond(c.env, db, claimed.userId, claimed.id)
    }

    const verified = await verifyAndConsumeOneTimeToken({
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      ott,
    })
    if (!verified.ok) {
      handoffLog.warn("mobile handoff OTT verification failed")
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", classifyOttVerifyError(verified.error))
      return failExchangeAndRespond(c.env, db, claimed.userId, claimed.id)
    }

    const consumedRes = await runDb("exchange finalize", () =>
      queries.mobileHandoff.finalizeExchange(db, claimed.id, "consumed"),
    )
    if (!consumedRes.ok) {
      await clearQrDeviceCertState(c.env, claimed.userId, claimed.id)
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "db_unavailable")
      return consumedRes.response
    }
    if (!consumedRes.value) {
      await clearQrDeviceCertState(c.env, claimed.userId, claimed.id)
      recordQrAuthError(c.env, "qr_auth.exchange", "mobile_handoff", "forward", "invalid_state")
      return errJson("invalid_handoff", 409)
    }

    const deviceCertBundle = await consumeQrDeviceCertBundle(c.env, claimed.userId, claimed.id, "mobile_handoff")
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.exchange", surface: "mobile_handoff", target: "forward",
      outcome: "ok", durationMs: Math.max(0, (consumedRes.value.consumedAt ?? Date.now()) - claimed.createdAt),
    })
    const responseHeaders = new Headers()
    copySetCookieHeaders(verified.headers, responseHeaders)
    return nativeOauthJson(
      {
        status: "authenticated" as const,
        redirectPath: DEFAULT_REDIRECT_PATH,
        ...(verified.userId ? { userId: verified.userId } : {}),
        ...(deviceCertBundle ? { deviceCertBundle } : {}),
      },
      { headers: responseHeaders },
    )
  })

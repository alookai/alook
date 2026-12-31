import {
  computeEffectiveQrAuthStatus,
  createLogger,
  evaluateQrScanRisk,
  isSafeRedirectPath,
  isSelfHostedEnv,
  QR_SIGNIN_SCAN_TTL_MS,
  qrSigninCancelRequestSchema,
  qrSigninCreateRequestSchema,
  qrSigninDecisionRequestSchema,
  qrSigninPollRequestSchema,
  qrSigninScanRequestSchema,
  safeRedirectPath,
  type QrSigninCancelResponse,
  type QrSigninClientType,
  type QrSigninCreateResponse,
  type QrSigninDecisionResponse,
  type QrSigninPollResponse,
  type QrSigninScannerClientType,
  type QrSigninScanResponse,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { requireCookieHumanAuth } from "../middleware/auth"
import { constantTimeStringEqual } from "../services/bot-webhook-crypto"
import {
  buildCrossDeviceQrUrl,
  buildNumberMatchChoices,
  buildQrSigninOttAad,
  decryptQrAuthOtt,
  deriveRequesterDeviceHint,
  extractEdgeGeoContext,
  generateQrAuthSecret,
  generateQrSigninToken,
  generateTwoDigitChallenge,
  issueSealedOneTimeToken,
  QR_SIGNIN_OTT_DOMAIN,
  verifyAndConsumeOneTimeToken,
} from "../services/cross-device-qr-auth"
import { getPrimaryDb } from "../services/db"
import {
  copySetCookieHeaders,
  nativeOauthJson,
  parseNativeOauthJson,
  pkceChallenge,
  sha256Hex,
} from "../services/native-oauth"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import type { AppEnv } from "../types"
import {
  classifyOttVerifyError,
  DEFAULT_QR_AUTH_REDIRECT_PATH,
  getQrAuthConfig,
  isCrossSiteFetch,
  qrAuthErrJson,
  qrAuthRateLimited,
  recordQrAuthError,
  recordQrAuthMetric,
  runQrAuthBestEffort,
  runQrAuthDb,
} from "./cross-device-qr-helpers"
import { tryGetExecutionCtx } from "./route-helpers"

const qrLog = createLogger({ service: "auth/qr-signin" })
const reqSurface = (t: QrSigninClientType) => (t === "desktop" ? "qr_signin_desktop" : "qr_signin_web")
const scanSurface = (t: QrSigninScannerClientType) =>
  (t === "mobile_app" ? "qr_signin_mobile_app" : "qr_signin_mobile_web")

async function failExchange(db: ReturnType<typeof getPrimaryDb>, sessionId: string): Promise<Response> {
  await runQrAuthBestEffort(qrLog, "qr signin exchange fail update", () =>
    queries.crossDeviceQrAuth.failQrSigninExchange(db, sessionId),
  )
  return qrAuthErrJson("invalid_handoff", 400)
}

async function emitQrSigninExpiredOnce(
  c: Context<AppEnv>,
  db: ReturnType<typeof getPrimaryDb>,
  candidate: NonNullable<Awaited<ReturnType<typeof queries.crossDeviceQrAuth.getQrSigninForRequester>>>,
  challenge: string,
): Promise<void> {
  if (candidate.timeoutReportedAt !== null) return
  let claimed = false
  try {
    claimed = await queries.crossDeviceQrAuth.claimQrSigninExpiredTimeout(db, {
      sessionId: candidate.id,
      pkceChallenge: challenge,
    })
  } catch {
    qrLog.warn("qr signin expired timeout claim unavailable")
    return
  }
  if (!claimed) return
  recordQrAuthMetric(c.env, {
    kind: "operation",
    name: "qr_auth.exchange",
    surface: reqSurface(candidate.clientType),
    target: candidate.scannerClientType ?? "qr",
    outcome: "timeout",
    errorCode: candidate.scannedAt ? "session_expired_before_confirm" : "session_expired_before_scan",
    durationMs: Math.max(0, Date.now() - candidate.createdAt),
  })
}

async function handleApprovedExchange(
  c: Context<AppEnv>,
  db: ReturnType<typeof getPrimaryDb>,
  cfg: { secret: string; baseUrl: string },
  candidate: NonNullable<Awaited<ReturnType<typeof queries.crossDeviceQrAuth.getQrSigninForRequester>>>,
  challenge: string,
): Promise<Response> {
  const surface = reqSurface(candidate.clientType)
  const target = candidate.scannerClientType ?? "mobile_web"
  const claimedRes = await runQrAuthDb(qrLog, "qr signin exchange lock", () =>
    queries.crossDeviceQrAuth.claimQrSigninExchange(db, { sessionId: candidate.id, pkceChallenge: challenge }),
  )
  if (!claimedRes.ok) return claimedRes.response
  const claimed = claimedRes.value
  if (!claimed) {
    const latestRes = await runQrAuthDb(qrLog, "qr signin exchange race re-read", () =>
      queries.crossDeviceQrAuth.getQrSigninForRequester(db, candidate.id),
    )
    if (!latestRes.ok) return latestRes.response
    const latest = latestRes.value
    const latestEff = latest ? computeEffectiveQrAuthStatus(latest) : null
    if (latest && latestEff === "exchanging") {
      return nativeOauthJson({
        status: "scanned",
        expiresAt: latest.confirmExpiresAt ?? latest.expiresAt,
        requireNumberMatch: latest.requireNumberMatch === 1,
      } satisfies QrSigninPollResponse)
    }
    if (latest && latestEff === "expired") {
      await emitQrSigninExpiredOnce(c, db, latest, challenge)
      return nativeOauthJson({ status: "expired" } satisfies QrSigninPollResponse)
    }
    return qrAuthErrJson("invalid_handoff", 400)
  }

  const aad = claimed.userId ? buildQrSigninOttAad(claimed.id, claimed.userId, challenge) : ""
  const ott = claimed.userId && claimed.ottCiphertext && claimed.ottHash
    ? await decryptQrAuthOtt(claimed.ottCiphertext, cfg.secret, QR_SIGNIN_OTT_DOMAIN, aad)
    : null
  if (!ott || !claimed.ottHash || !constantTimeStringEqual(await sha256Hex(ott), claimed.ottHash)) {
    recordQrAuthError(c.env, "qr_auth.exchange", surface, target, ott ? "ott_hash_mismatch" : "ott_decrypt_failed")
    return failExchange(db, claimed.id)
  }

  const verified = await verifyAndConsumeOneTimeToken({ env: c.env, executionCtx: tryGetExecutionCtx(c), ott })
  if (!verified.ok) {
    qrLog.warn("qr signin OTT verification failed")
    recordQrAuthError(c.env, "qr_auth.exchange", surface, target, classifyOttVerifyError(verified.error))
    return failExchange(db, claimed.id)
  }

  const consumedRes = await runQrAuthDb(qrLog, "qr signin exchange finalize", () =>
    queries.crossDeviceQrAuth.finalizeQrSigninExchange(db, claimed.id, "consumed"),
  )
  if (!consumedRes.ok) return consumedRes.response
  if (!consumedRes.value) return qrAuthErrJson("invalid_handoff", 409)

  recordQrAuthMetric(c.env, {
    kind: "operation", name: "qr_auth.exchange", surface, target, outcome: "ok",
    durationMs: Math.max(0, (consumedRes.value.consumedAt ?? Date.now()) - claimed.createdAt),
  })
  const headers = new Headers()
  copySetCookieHeaders(verified.headers, headers)
  return nativeOauthJson(
    {
      status: "authenticated",
      redirectPath: safeRedirectPath(claimed.redirectPath, DEFAULT_QR_AUTH_REDIRECT_PATH),
    } satisfies QrSigninPollResponse,
    { headers },
  )
}

export const qrSigninRoutes = new Hono<AppEnv>()
  .post("/create", async (c) => {
    const startedAt = Date.now()
    const cfg = getQrAuthConfig(c.env)
    if (!cfg) {
      recordQrAuthError(c.env, "qr_auth.create", "qr_signin_web", "qr", "config_missing")
      return qrAuthErrJson("temporarily_unavailable", 503)
    }
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, qrSigninCreateRequestSchema)
    if (!parsed.ok) return parsed.response
    const surface = reqSurface(parsed.data.clientType)
    if (parsed.data.redirectPath !== undefined && !isSafeRedirectPath(parsed.data.redirectPath)) {
      recordQrAuthError(c.env, "qr_auth.create", surface, "qr", "invalid_redirect")
      return qrAuthErrJson("invalid_request", 400)
    }
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "auth:qrSigninCreateIp", ipKey)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.create", surface, "qr", "rate_limited")
      return qrAuthRateLimited(rate.retryAfterSec)
    }

    const sessionId = generateQrAuthSecret()
    const qrToken = generateQrSigninToken()
    const [qrTokenHash, geo] = await Promise.all([sha256Hex(qrToken), extractEdgeGeoContext(c.req.raw)])
    const rowRes = await runQrAuthDb(qrLog, "qr signin create", () =>
      queries.crossDeviceQrAuth.createQrSigninSession(getPrimaryDb(c.env.DB), {
        id: sessionId,
        qrTokenHash,
        pkceChallenge: parsed.data.pkceChallenge,
        clientType: parsed.data.clientType,
        deviceHint: deriveRequesterDeviceHint(c.req.header("User-Agent") ?? null, parsed.data.clientType),
        locationHint: geo.locationHint,
        requesterCountry: geo.fingerprint.country,
        requesterCityHash: geo.fingerprint.cityHash,
        requesterAsnHash: geo.fingerprint.asnHash,
        challengeCode: generateTwoDigitChallenge(),
        redirectPath: safeRedirectPath(parsed.data.redirectPath, DEFAULT_QR_AUTH_REDIRECT_PATH),
      }),
    )
    if (!rowRes.ok) {
      recordQrAuthError(c.env, "qr_auth.create", surface, "qr", "db_unavailable", Date.now() - startedAt)
      return rowRes.response
    }
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.create", surface, target: "qr",
      outcome: "ok", durationMs: Date.now() - startedAt,
    })
    return nativeOauthJson({
      sessionId: rowRes.value.id,
      qrUrl: buildCrossDeviceQrUrl(cfg.baseUrl, qrToken),
      expiresAt: rowRes.value.expiresAt,
      ttlMs: QR_SIGNIN_SCAN_TTL_MS,
    } satisfies QrSigninCreateResponse)
  })
  .post("/scan", requireCookieHumanAuth(), async (c) => {
    if (isCrossSiteFetch(c.req.raw)) return qrAuthErrJson("invalid_request", 403)
    const cfg = getQrAuthConfig(c.env)
    if (!cfg) return qrAuthErrJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, qrSigninScanRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const surface = scanSurface(parsed.data.scannerClientType)
    const rate = await checkRateLimit(c.env, "auth:qrSigninScanUser", auth.userId)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.scan", surface, "qr", "rate_limited")
      return qrAuthRateLimited(rate.retryAfterSec)
    }

    const db = getPrimaryDb(c.env.DB)
    const [qrTokenHash, scannerGeo] = await Promise.all([
      sha256Hex(parsed.data.qrToken),
      extractEdgeGeoContext(c.req.raw),
    ])
    const existingRes = await runQrAuthDb(qrLog, "qr signin scan lookup", () =>
      queries.crossDeviceQrAuth.getQrSigninByTokenHash(db, qrTokenHash),
    )
    if (!existingRes.ok) {
      recordQrAuthError(c.env, "qr_auth.scan", surface, "qr", "db_unavailable")
      return existingRes.response
    }
    const existing = existingRes.value
    const effective = existing ? computeEffectiveQrAuthStatus(existing) : null
    if (!existing || effective !== "pending") {
      const code = !existing ? "token_invalid" : effective === "expired" ? "token_expired" : "already_scanned"
      recordQrAuthError(c.env, "qr_auth.scan", surface, "qr", code)
      return qrAuthErrJson("invalid_or_expired", 400)
    }

    const risk = evaluateQrScanRisk({
      requester: {
        country: existing.requesterCountry,
        cityHash: existing.requesterCityHash,
        asnHash: existing.requesterAsnHash,
      },
      scanner: scannerGeo.fingerprint,
      isProduction: isProductionMode(c.env),
      isSelfHosted: isSelfHostedEnv(c.env),
    })
    const scannedRes = await runQrAuthDb(qrLog, "qr signin scan update", () =>
      queries.crossDeviceQrAuth.scanPendingQrSignin(db, {
        qrTokenHash,
        userId: auth.userId,
        scannerClientType: parsed.data.scannerClientType,
        requireNumberMatch: risk.requireNumberMatch,
      }),
    )
    if (!scannedRes.ok) return scannedRes.response
    const scanned = scannedRes.value
    if (!scanned) {
      recordQrAuthError(c.env, "qr_auth.scan", surface, risk.riskReason, "already_scanned")
      return qrAuthErrJson("invalid_or_expired", 400)
    }
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.scan", surface, target: risk.riskReason,
      outcome: "ok", durationMs: Math.max(0, (scanned.scannedAt ?? Date.now()) - scanned.createdAt),
    })
    return nativeOauthJson({
      sessionId: scanned.id,
      clientType: scanned.clientType,
      deviceHint: scanned.deviceHint,
      locationHint: scanned.locationHint,
      expiresAt: scanned.confirmExpiresAt ?? scanned.expiresAt,
      requireNumberMatch: risk.requireNumberMatch,
      ...(risk.requireNumberMatch ? { numberChoices: buildNumberMatchChoices(scanned.challengeCode) } : {}),
    } satisfies QrSigninScanResponse)
  })
  .post("/decision", requireCookieHumanAuth(), async (c) => {
    if (isCrossSiteFetch(c.req.raw)) return qrAuthErrJson("invalid_request", 403)
    const cfg = getQrAuthConfig(c.env)
    if (!cfg) return qrAuthErrJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, qrSigninDecisionRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const surface = parsed.data.action === "approve" ? "qr_signin_approve" : "qr_signin_reject"
    const rate = await checkRateLimit(c.env, "auth:qrSigninDecisionUser", auth.userId)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.decision", surface, "qr", "rate_limited")
      return qrAuthRateLimited(rate.retryAfterSec)
    }

    const db = getPrimaryDb(c.env.DB)
    if (parsed.data.action === "reject") {
      const rejectRes = await runQrAuthDb(qrLog, "qr signin reject", () =>
        queries.crossDeviceQrAuth.rejectQrSignin(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
      )
      if (!rejectRes.ok) return rejectRes.response
      if (!rejectRes.value) {
        recordQrAuthError(c.env, "qr_auth.decision", surface, "qr", "invalid_state")
        return qrAuthErrJson("invalid_state", 409)
      }
      recordQrAuthMetric(c.env, {
        kind: "operation", name: "qr_auth.decision", surface,
        target: rejectRes.value.requireNumberMatch === 1 ? "number_match" : "direct_confirm",
        outcome: "cancelled",
        durationMs: Math.max(0, Date.now() - (rejectRes.value.scannedAt ?? rejectRes.value.createdAt)),
      })
      return nativeOauthJson({ status: "rejected" } satisfies QrSigninDecisionResponse)
    }

    const currentRes = await runQrAuthDb(qrLog, "qr signin decision lookup", () =>
      queries.crossDeviceQrAuth.getQrSigninForScanner(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
    )
    if (!currentRes.ok) return currentRes.response
    const current = currentRes.value
    if (!current) {
      recordQrAuthError(c.env, "qr_auth.decision", surface, "qr", "wrong_user")
      return qrAuthErrJson("invalid_state", 409)
    }
    const target = current.requireNumberMatch === 1 ? "number_match" : "direct_confirm"
    const effective = computeEffectiveQrAuthStatus(current)
    if (effective !== "scanned") {
      recordQrAuthError(
        c.env, "qr_auth.decision", surface, target, effective === "expired" ? "confirm_expired" : "invalid_state",
      )
      return qrAuthErrJson("invalid_state", 409)
    }
    if (
      current.requireNumberMatch === 1
      && (!parsed.data.challengeCode || !constantTimeStringEqual(parsed.data.challengeCode, current.challengeCode))
    ) {
      const killRes = await runQrAuthDb(qrLog, "qr signin number mismatch kill", () =>
        queries.crossDeviceQrAuth.failQrSigninNumberMatch(db, { sessionId: current.id, userId: auth.userId }),
      )
      if (!killRes.ok) return killRes.response
      recordQrAuthError(
        c.env, "qr_auth.decision", surface, target, "number_mismatch_killed",
        Math.max(0, Date.now() - (current.scannedAt ?? current.createdAt)),
      )
      return nativeOauthJson({ status: "failed", reason: "number_mismatch" } satisfies QrSigninDecisionResponse, {
        status: 400,
      })
    }

    const sealed = await issueSealedOneTimeToken({
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      headers: c.req.raw.headers,
      secret: cfg.secret,
      domain: QR_SIGNIN_OTT_DOMAIN,
      aad: buildQrSigninOttAad(current.id, auth.userId, current.pkceChallenge),
    })
    if (!sealed) {
      qrLog.warn("qr signin token generation failed")
      recordQrAuthError(c.env, "qr_auth.decision", surface, target, "ott_generate_failed")
      return qrAuthErrJson("temporarily_unavailable", 503)
    }
    const approvedRes = await runQrAuthDb(qrLog, "qr signin approve", () =>
      queries.crossDeviceQrAuth.approveQrSignin(db, {
        sessionId: current.id,
        userId: auth.userId,
        pkceChallenge: current.pkceChallenge,
        ottCiphertext: sealed.ottCiphertext,
        ottHash: sealed.ottHash,
      }),
    )
    if (!approvedRes.ok) return approvedRes.response
    if (!approvedRes.value) {
      recordQrAuthError(c.env, "qr_auth.decision", surface, target, "invalid_state")
      return qrAuthErrJson("invalid_state", 409)
    }
    recordQrAuthMetric(c.env, {
      kind: "operation", name: "qr_auth.decision", surface, target, outcome: "ok",
      durationMs: Math.max(0, (approvedRes.value.approvedAt ?? Date.now()) - (current.scannedAt ?? current.createdAt)),
    })
    return nativeOauthJson({
      status: "approved",
      expiresAt: approvedRes.value.confirmExpiresAt ?? approvedRes.value.expiresAt,
    } satisfies QrSigninDecisionResponse)
  })
  .post("/cancel", async (c) => {
    const cfg = getQrAuthConfig(c.env)
    if (!cfg) return qrAuthErrJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, qrSigninCancelRequestSchema)
    if (!parsed.ok) return parsed.response
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "auth:qrSigninPollIp", ipKey)
    if (!rate.allowed) return qrAuthRateLimited(rate.retryAfterSec)

    const db = getPrimaryDb(c.env.DB)
    const challenge = await pkceChallenge(parsed.data.pkceVerifier)
    const candidateRes = await runQrAuthDb(qrLog, "qr signin cancel lookup", () =>
      queries.crossDeviceQrAuth.getQrSigninForRequester(db, parsed.data.sessionId),
    )
    if (!candidateRes.ok) return candidateRes.response
    const candidate = candidateRes.value
    if (!candidate) return qrAuthErrJson("invalid_handoff", 400)
    if (!constantTimeStringEqual(candidate.pkceChallenge, challenge)) {
      await runQrAuthBestEffort(qrLog, "qr signin cancel attempt counter", () =>
        queries.crossDeviceQrAuth.recordQrSigninFailedAttempt(db, candidate.id),
      )
      return qrAuthErrJson("invalid_handoff", 400)
    }

    const cancelledRes = await runQrAuthDb(qrLog, "qr signin cancel", () =>
      queries.crossDeviceQrAuth.cancelQrSignin(db, { sessionId: candidate.id, pkceChallenge: challenge }),
    )
    if (!cancelledRes.ok) return cancelledRes.response
    if (cancelledRes.value) {
      recordQrAuthMetric(c.env, {
        kind: "lifecycle", name: "qr_auth.cancel",
        surface: reqSurface(candidate.clientType),
        target: cancelledRes.value.scannedAt ? "after_scan" : "before_scan",
        outcome: "cancelled",
        durationMs: Math.max(0, Date.now() - cancelledRes.value.createdAt),
      })
    }
    return nativeOauthJson({ status: cancelledRes.value ? "cancelled" : "unchanged" } satisfies QrSigninCancelResponse)
  })
  .post("/poll", async (c) => {
    const cfg = getQrAuthConfig(c.env)
    if (!cfg) return qrAuthErrJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, qrSigninPollRequestSchema)
    if (!parsed.ok) return parsed.response
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "auth:qrSigninPollIp", ipKey)
    if (!rate.allowed) {
      recordQrAuthError(c.env, "qr_auth.exchange", "qr_signin_web", "qr", "rate_limited")
      return qrAuthRateLimited(rate.retryAfterSec)
    }

    const db = getPrimaryDb(c.env.DB)
    const challenge = await pkceChallenge(parsed.data.pkceVerifier)
    const candidateRes = await runQrAuthDb(qrLog, "qr signin poll lookup", () =>
      queries.crossDeviceQrAuth.getQrSigninForRequester(db, parsed.data.sessionId),
    )
    if (!candidateRes.ok) return candidateRes.response
    const candidate = candidateRes.value
    if (!candidate) return qrAuthErrJson("invalid_handoff", 400)
    const surface = reqSurface(candidate.clientType)
    if (!constantTimeStringEqual(candidate.pkceChallenge, challenge)) {
      await runQrAuthBestEffort(qrLog, "qr signin poll attempt counter", () =>
        queries.crossDeviceQrAuth.recordQrSigninFailedAttempt(db, candidate.id),
      )
      recordQrAuthError(c.env, "qr_auth.exchange", surface, "qr", "pkce_mismatch")
      return qrAuthErrJson("invalid_handoff", 400)
    }

    const effective = computeEffectiveQrAuthStatus(candidate)
    if (effective === "pending") {
      return nativeOauthJson({ status: "pending", expiresAt: candidate.expiresAt } satisfies QrSigninPollResponse)
    }
    if (effective === "scanned" || effective === "exchanging") {
      const requireMatch = candidate.requireNumberMatch === 1
      return nativeOauthJson({
        status: "scanned",
        expiresAt: candidate.confirmExpiresAt ?? candidate.expiresAt,
        requireNumberMatch: requireMatch,
        ...(effective === "scanned" && requireMatch ? { challengeCode: candidate.challengeCode } : {}),
      } satisfies QrSigninPollResponse)
    }
    if (effective === "expired") {
      await emitQrSigninExpiredOnce(c, db, candidate, challenge)
      return nativeOauthJson({ status: "expired" } satisfies QrSigninPollResponse)
    }
    if (effective === "rejected" || effective === "cancelled" || effective === "failed") {
      return nativeOauthJson({ status: effective } satisfies QrSigninPollResponse)
    }
    if (effective !== "approved") return qrAuthErrJson("invalid_handoff", 400)

    return handleApprovedExchange(c, db, cfg, candidate, challenge)
  })

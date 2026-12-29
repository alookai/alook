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
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { constantTimeStringEqual } from "../services/bot-webhook-crypto"
import { getPrimaryDb } from "../services/db"
import {
  buildMobileHandoffOttAad,
  buildMobileHandoffQrUrl,
  computeEffectiveHandoffStatus,
  decryptMobileHandoffOtt,
  deriveCoarseDeviceHint,
  encryptMobileHandoffOtt,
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
import type { AppEnv } from "../types"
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
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  secret: string,
  baseUrl: string,
  remaining: number,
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
    return nativeOauthJson({
      sessionId: row.id,
      qrUrl: buildMobileHandoffQrUrl(baseUrl, qrToken),
      code,
      expiresAt: row.expiresAt,
      ttlMs: MOBILE_HANDOFF_SCAN_TTL_MS,
    })
  } catch (error) {
    if (isUniqueConstraintError(error) && remaining > 1) {
      return createWithRetry(db, userId, secret, baseUrl, remaining - 1)
    }
    handoffLog.error("mobile handoff create unavailable")
    return errJson("temporarily_unavailable", 503)
  }
}

async function failExchangeAndRespond(
  db: ReturnType<typeof getPrimaryDb>,
  claimId: string,
): Promise<Response> {
  await bestEffort("exchange fail update", () => queries.mobileHandoff.finalizeExchange(db, claimId, "failed"))
  return errJson("invalid_handoff", 400)
}

export const mobileHandoffRoutes = new Hono<AppEnv>()
  .post("/create", requireCookieHumanAuth(), async (c) => {
    const contentType = c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase()
    if (contentType && contentType !== "application/json") {
      return errJson("invalid_request", 415)
    }
    const auth = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffCreate", auth.userId)
    if (!rate.allowed) return rateLimited(rate.retryAfterSec)
    const cfg = getAuthConfig(c.env)
    if (!cfg) return errJson("temporarily_unavailable", 503)
    return createWithRetry(
      getPrimaryDb(c.env.DB),
      auth.userId,
      cfg.secret,
      cfg.baseUrl,
      MAX_CODE_COLLISION_RETRIES,
    )
  })
  .post("/status", requireCookieHumanAuth(), async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) return errJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffStatusRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffDesktopPoll", auth.userId)
    if (!rate.allowed) return rateLimited(rate.retryAfterSec)

    const rowRes = await runDb("status", () =>
      queries.mobileHandoff.getDesktopHandoff(getPrimaryDb(c.env.DB), {
        sessionId: parsed.data.sessionId,
        userId: auth.userId,
      }),
    )
    if (!rowRes.ok) return rowRes.response
    const row = rowRes.value
    if (!row) return errJson("not_found", 404)
    return nativeOauthJson({
      status: computeEffectiveHandoffStatus(row),
      ...(row.deviceHint ? { deviceHint: row.deviceHint } : {}),
      expiresAt: row.expiresAt,
      ...(row.confirmExpiresAt !== null ? { confirmExpiresAt: row.confirmExpiresAt } : {}),
    })
  })
  .post("/claim", async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) return errJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffClaimRequestSchema)
    if (!parsed.ok) return parsed.response
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const claimRate = await checkRateLimit(c.env, "auth:mobileHandoffClaimIp", ipKey)
    if (!claimRate.allowed) return rateLimited(claimRate.retryAfterSec)
    if ("code" in parsed.data) {
      const codeRate = await checkRateLimit(c.env, "auth:mobileHandoffCodeIp", ipKey)
      if (!codeRate.allowed) return rateLimited(codeRate.retryAfterSec)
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
    if (!claimedRes.ok) return claimedRes.response
    const claimed = claimedRes.value
    if (!claimed) {
      if (parsed.data.sessionId) {
        await bestEffort("failed attempt counter", () =>
          queries.mobileHandoff.recordFailedAttempt(db, parsed.data.sessionId!),
        )
      }
      return errJson("invalid_or_expired", 400)
    }
    return nativeOauthJson({
      claimId: claimed.id,
      status: "scanned" as const,
      expiresAt: claimed.confirmExpiresAt ?? claimed.expiresAt,
    })
  })
  .post("/decision", requireCookieHumanAuth(), async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) return errJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffDecisionRequestSchema)
    if (!parsed.ok) return parsed.response
    const auth = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffDecision", auth.userId)
    if (!rate.allowed) return rateLimited(rate.retryAfterSec)

    const db = getPrimaryDb(c.env.DB)
    if (parsed.data.action === "reject") {
      const res = await runDb("reject", () =>
        queries.mobileHandoff.rejectHandoff(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
      )
      if (!res.ok) return res.response
      return res.value ? nativeOauthJson({ status: "rejected" as const }) : errJson("invalid_state", 409)
    }

    const currentRes = await runDb("lookup", () =>
      queries.mobileHandoff.getDesktopHandoff(db, { sessionId: parsed.data.sessionId, userId: auth.userId }),
    )
    if (!currentRes.ok) return currentRes.response
    const current = currentRes.value
    if (
      !current
      || current.status !== "scanned"
      || !current.claimChallenge
      || computeEffectiveHandoffStatus(current) !== "scanned"
    ) {
      return errJson("invalid_state", 409)
    }

    let ott: string
    try {
      const generated = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
        getAuth(c.env).api.generateOneTimeToken({ headers: c.req.raw.headers, returnHeaders: true }),
      )
      ott = generated.response.token
    } catch {
      handoffLog.warn("mobile handoff token generation failed")
      return errJson("temporarily_unavailable", 503)
    }

    const aad = buildMobileHandoffOttAad(current.id, auth.userId, current.claimChallenge)
    const [ottCiphertext, ottHash] = await Promise.all([
      encryptMobileHandoffOtt(ott, cfg.secret, aad),
      sha256Hex(ott),
    ])
    const approvedRes = await runDb("approve", () =>
      queries.mobileHandoff.approveHandoff(db, {
        sessionId: current.id,
        userId: auth.userId,
        claimChallenge: current.claimChallenge!,
        ottCiphertext,
        ottHash,
      }),
    )
    if (!approvedRes.ok) return approvedRes.response
    if (!approvedRes.value) return errJson("invalid_state", 409)
    return nativeOauthJson({
      status: "approved" as const,
      expiresAt: approvedRes.value.confirmExpiresAt ?? approvedRes.value.expiresAt,
    })
  })
  .post("/exchange", async (c) => {
    const cfg = getAuthConfig(c.env)
    if (!cfg) return errJson("temporarily_unavailable", 503)
    const parsed = await parseNativeOauthJson(c.req.raw, cfg.baseUrl, mobileHandoffExchangeRequestSchema)
    if (!parsed.ok) return parsed.response
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "auth:mobileHandoffExchangeIp", ipKey)
    if (!rate.allowed) return rateLimited(rate.retryAfterSec)

    const db = getPrimaryDb(c.env.DB)
    const claimChallenge = await pkceChallenge(parsed.data.claimVerifier)
    const candidateRes = await runDb("exchange lookup", () =>
      queries.mobileHandoff.getExchangeCandidate(db, parsed.data.claimId),
    )
    if (!candidateRes.ok) return candidateRes.response
    const candidate = candidateRes.value
    if (!candidate || !candidate.claimChallenge) return errJson("invalid_handoff", 400)
    if (!constantTimeStringEqual(candidate.claimChallenge, claimChallenge)) {
      await bestEffort("exchange attempt counter", () =>
        queries.mobileHandoff.recordFailedAttempt(db, candidate.id),
      )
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
    if (effective !== "approved") return errJson("invalid_handoff", 400)

    const claimedRes = await runDb("exchange lock", () =>
      queries.mobileHandoff.claimExchange(db, { claimId: candidate.id, claimChallenge }),
    )
    if (!claimedRes.ok) return claimedRes.response
    const claimed = claimedRes.value
    if (!claimed || !claimed.ottCiphertext || !claimed.ottHash) return errJson("invalid_handoff", 400)

    const aad = buildMobileHandoffOttAad(claimed.id, claimed.userId, claimChallenge)
    const ott = await decryptMobileHandoffOtt(claimed.ottCiphertext, cfg.secret, aad)
    if (!ott || !constantTimeStringEqual(await sha256Hex(ott), claimed.ottHash)) {
      return failExchangeAndRespond(db, claimed.id)
    }

    let verifiedHeaders: Headers
    try {
      const verified = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
        getAuth(c.env).api.verifyOneTimeToken({ body: { token: ott }, returnHeaders: true }),
      )
      verifiedHeaders = verified.headers
    } catch {
      handoffLog.warn("mobile handoff OTT verification failed")
      return failExchangeAndRespond(db, claimed.id)
    }

    const consumedRes = await runDb("exchange finalize", () =>
      queries.mobileHandoff.finalizeExchange(db, claimed.id, "consumed"),
    )
    if (!consumedRes.ok) return consumedRes.response
    if (!consumedRes.value) return errJson("invalid_handoff", 409)

    const responseHeaders = new Headers()
    copySetCookieHeaders(verifiedHeaders, responseHeaders)
    return nativeOauthJson(
      { status: "authenticated" as const, redirectPath: DEFAULT_REDIRECT_PATH },
      { headers: responseHeaders },
    )
  })

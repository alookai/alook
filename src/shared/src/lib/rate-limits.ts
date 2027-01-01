/**
 * Central registry of every rate limit in the system.
 *
 * Every rate-limit call site MUST name a policy that appears in this
 * table. Adding a new limit? Add its entry here first, then reference it
 * from the caller — this keeps every ceiling visible in one place and
 * prevents ad-hoc per-caller magic numbers from proliferating.
 *
 * Naming: `<namespace>:<action>`. Keep the namespace scoped to the
 * subsystem that owns the action, not to the transport that enforces it
 * (they're all backed by the same DO — the transport is an implementation
 * detail).
 *
 * Runtime enforcement lives in `RateLimitDurableObject` (see
 * `src/ws-do/src/rate-limit-do.ts`). Callers reach it via the web-side
 * helper at `src/web/src/lib/rate-limit.ts` (`checkRateLimit`), which
 * fails open on transport error — the DO is a strong-consistency
 * counter, not a security perimeter.
 */
import { BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC } from "../community/bot-webhook-payload-filter"

const RATE_LIMIT_MIN_WINDOW_MS = 1_000
export const SHARDED_RATE_LIMIT_WINDOW_MAX_MS = 60_000
const LONG_SHARDED_RATE_LIMIT_WINDOW_MAX_MS = BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC * 1_000

export const RATE_LIMITS = {
  /**
   * Community message send (channel + DM). Prevents scripted flooding of
   * any single channel/DM without throttling normal chat bursts.
   */
  "community:msgSend": { windowMs: 10_000, max: 30, auth: "authenticated", keyKind: "user", storage: "sharded" },
  /**
   * OTP send (better-auth `/email-otp/send-verification-otp`). Prevents
   * cost/abuse from someone spamming another user's inbox. Window/max are
   * overridable via `AUTH_OTP_RATE_LIMIT_MAX` / `_WINDOW_SEC` (clamped <= 60s).
   */
  "analytics:ingestIp": { windowMs: 60_000, max: 120, failClosed: false, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "clientError:ingestIp": { windowMs: 60_000, max: 30, failClosed: false, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "clientError:ingestUser": { windowMs: 60_000, max: 20, failClosed: false, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "auth:otpSend": { windowMs: 60_000, max: 5, failClosed: true, auth: "unauthenticated", keyKind: "email", storage: "sharded", maxWindowMs: SHARDED_RATE_LIMIT_WINDOW_MAX_MS },
  /**
   * IP-scoped OTP send limit (`/email-otp/send-verification-otp` and
   * password-reset OTP routes). Prevents rotated-email OTP flooding from one
   * network while allowing shared NAT bursts. Window/max are overridable via
   * `AUTH_OTP_IP_RATE_LIMIT_MAX` / `_WINDOW_SEC` (clamped <= 1h).
   */
  "auth:otpSendIp": { windowMs: 600_000, max: 20, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded", maxWindowMs: LONG_SHARDED_RATE_LIMIT_WINDOW_MAX_MS },
  "auth:otpSendDomain": { windowMs: LONG_SHARDED_RATE_LIMIT_WINDOW_MAX_MS, max: 3, failClosed: true, auth: "unauthenticated", keyKind: "domain", storage: "sharded" },
  "auth:otpVerifyIp": { windowMs: 900_000, max: 15, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "auth:accountDeletionOtp": { windowMs: 60_000, max: 5, auth: "authenticated", keyKind: "email", storage: "sharded", maxWindowMs: SHARDED_RATE_LIMIT_WINDOW_MAX_MS },
  "auth:nativeAttempt": { windowMs: 60_000, max: 10, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "auth:mobileHandoffCreate": {
    windowMs: 60_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "auth:mobileHandoffDesktopPoll": {
    windowMs: 60_000, max: 60, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "auth:mobileHandoffDecision": {
    windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "email:oauthStart": {
    windowMs: 60_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "email:oauthCallback": {
    windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "email:oauthRefresh": {
    windowMs: 60_000, max: 30, failClosed: true, auth: "authenticated", keyKind: "token", storage: "sharded",
  },
  "email:oauthJti": {
    windowMs: 120_000,
    max: 1,
    failClosed: true,
    ignoreMultiplier: true,
    auth: "authenticated",
    keyKind: "token",
    storage: "durable",
  },
  "auth:mobileHandoffClaimIp": {
    windowMs: 60_000, max: 20, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "auth:mobileHandoffCodeIp": {
    windowMs: 900_000, max: 10, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "auth:mobileHandoffCodeGlobal": {
    windowMs: 60_000, max: 60, failClosed: true, auth: "unauthenticated", keyKind: "token", storage: "sharded",
  },
  "auth:mobileHandoffExchangeIp": {
    windowMs: 60_000, max: 45, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "auth:qrSigninCreateIp": {
    windowMs: 60_000, max: 10, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "auth:qrSigninPollIp": {
    windowMs: 60_000, max: 60, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "auth:qrSigninScanUser": {
    windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "auth:qrSigninDecisionUser": {
    windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded",
  },
  "billing:publicPricing": { windowMs: 60_000, max: 20, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "community:inviteJoinUser": { windowMs: 600_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "durable" },
  "community:inviteJoinIp": { windowMs: 600_000, max: 15, failClosed: true, auth: "authenticated", keyKind: "ip", storage: "sharded" },
  "community:inviteCreate": { windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:inviteMediaIp": { windowMs: 60_000, max: 60, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "community:serverCreate": { windowMs: 3_600_000, max: 5, failClosed: true, auth: "authenticated", keyKind: "user", storage: "durable" },
  "community:spaceCreate": {
    windowMs: 60_000,
    max: 30,
    failClosed: true,
    auth: "authenticated",
    keyKind: "user",
    storage: "sharded",
  },
  "community:feedback": { windowMs: 3_600_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "durable" },
  "community:user-feedback": {
    windowMs: 3_600_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "durable",
  },
  "community:upload": { windowMs: 60_000, max: 30, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:transferTicket": { windowMs: 60_000, max: 60, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:machinePair": { windowMs: 60_000, max: 20, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:ownerSecurityWrite": {
    windowMs: 60_000,
    max: 30,
    failClosed: true,
    auth: "authenticated",
    keyKind: "user",
    storage: "sharded",
  },
  "community:discoverModels": { windowMs: 60_000, max: 30, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:machine_accounts": { windowMs: 60_000, max: 30, failClosed: false, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:local_triggers": {
    windowMs: 60_000,
    max: 30,
    failClosed: false,
    auth: "authenticated",
    keyKind: "user",
    storage: "sharded",
  },
  "community:pageOpen": { windowMs: 60_000, max: 60, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:pageStateWrite": { windowMs: 60_000, max: 60, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:pageSend": { windowMs: 60_000, max: 10, failClosed: true, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:publicPageOpen": { windowMs: 60_000, max: 60, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "community:publicDashboardPoll": {
    windowMs: 60_000, max: 300, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded",
  },
  "community:publicPageAsset": { windowMs: 60_000, max: 300, failClosed: false, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "community:pushDeviceRegister": { windowMs: 60_000, max: 20, failClosed: false, auth: "authenticated", keyKind: "user", storage: "sharded" },
  "community:directReply": {
    windowMs: 60_000,
    max: 30,
    failClosed: true,
    auth: "authenticated",
    keyKind: "user",
    storage: "sharded",
  },
  "community:directReplyIp": {
    windowMs: 60_000,
    max: 60,
    failClosed: true,
    auth: "unauthenticated",
    keyKind: "ip",
    storage: "sharded",
  },
  "newsletter:subscribe": { windowMs: LONG_SHARDED_RATE_LIMIT_WINDOW_MAX_MS, max: 10, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "releases:syncIp": { windowMs: 60_000, max: 30, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "sdk:read": { windowMs: 60_000, max: 300, failClosed: true, auth: "authenticated", keyKind: "token", storage: "sharded" },
  "sdk:write": { windowMs: 60_000, max: 60, failClosed: true, auth: "authenticated", keyKind: "token", storage: "sharded" },
  "spotlight:dismiss": {
    windowMs: 60_000,
    max: 30,
    failClosed: true,
    auth: "authenticated",
    keyKind: "user",
    storage: "sharded",
  },
  "webhook:ingest": { windowMs: 60_000, max: 60, failClosed: true, auth: "unauthenticated", keyKind: "token", storage: "sharded" },
  /**
   * IP-scoped webhook ingest limit checked before per-token shard tracking.
   * Generous ceiling for shared provider egress NAT (GitHub/Stripe/Feishu)
   * while bounding bogus-token shard exhaustion from a single IP.
   */
  "webhook:ingestIp": { windowMs: 60_000, max: 300, failClosed: true, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
  "webhook:coalesce": { windowMs: 60_000, max: 1, failClosed: false, ignoreMultiplier: true, auth: "authenticated", keyKind: "token", storage: "sharded", maxWindowMs: LONG_SHARDED_RATE_LIMIT_WINDOW_MAX_MS },
  "ws:upgradeIp": { windowMs: 60_000, max: 120, auth: "unauthenticated", keyKind: "ip", storage: "sharded" },
} as const

export type RateLimitName = keyof typeof RATE_LIMITS

export type RateLimitPolicy = {
  windowMs: number
  max: number
  failClosed?: boolean
  ignoreMultiplier?: boolean
  auth: "authenticated" | "unauthenticated"
  keyKind: "user" | "ip" | "email" | "domain" | "token"
  storage: "sharded" | "durable"
  maxWindowMs?: number
}

export function parseStrictPositiveInt(
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const trimmed = raw?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : fallback
}

export function resolveRateLimitMaxWindowMs(name: RateLimitName): number {
  const policy: RateLimitPolicy = RATE_LIMITS[name]
  return policy.maxWindowMs ?? policy.windowMs
}

export function clampRateLimitWindowMs(
  name: RateLimitName,
  rawWindowMs: number | undefined,
): number {
  const policy: RateLimitPolicy = RATE_LIMITS[name]
  if (typeof rawWindowMs !== "number" || !Number.isFinite(rawWindowMs) || rawWindowMs <= 0) {
    return policy.windowMs
  }
  const maxWindowMs = resolveRateLimitMaxWindowMs(name)
  return Math.min(Math.max(Math.trunc(rawWindowMs), RATE_LIMIT_MIN_WINDOW_MS), maxWindowMs)
}

export function resolveEnvRateLimitPolicy(
  name: RateLimitName,
  overrides: { max?: string; windowSec?: string },
): { max: number; windowMs: number } {
  const policy: RateLimitPolicy = RATE_LIMITS[name]
  const rawWindowSec = parseStrictPositiveInt(
    overrides.windowSec,
    Math.round(policy.windowMs / 1000),
  )
  return {
    max: parseStrictPositiveInt(overrides.max, policy.max),
    windowMs: clampRateLimitWindowMs(name, rawWindowSec * 1000),
  }
}

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number }

import { AsyncLocalStorage } from "node:async_hooks"
import { betterAuth } from "better-auth"
import { APIError, createAuthMiddleware } from "better-auth/api"
import { emailOTP, lastLoginMethod, oneTimeToken } from "better-auth/plugins"
import { nanoid } from "nanoid"
import { z } from "zod"
import { createLogger, isSelfHostedEnv, isValidEmail, resolveEnvRateLimitPolicy, resolveMode, sanitizeCommunityName } from "@alook/shared"
import { queries } from "@alook/shared/db"
import apiPkg from "../../package.json"
import {
  generateAppleClientSecret,
  resolveAppleAuthConfig,
} from "./account-deletion-providers"
import {
  API_APPLE_ISSUER,
  mapAppleProfileToUser,
} from "./apple-auth"
import { appleOauthHardeningPlugin } from "./apple-oauth-hardening"
import {
  getAuthOtpIpRateLimitPolicy,
  resolveAuthRateLimitIpKey,
} from "./auth-client-ip"
import type { ApiExecutionContextLike } from "./broadcast"
import { getPrimaryDb } from "./db"
import {
  API_AUTH_ERROR_CODES,
  API_AUTH_ERROR_MESSAGES,
  canonicalizeEmailForRateLimit,
  extractNormalizedEmailDomain,
  isAllowlistedEmailDomain,
  isDisposableEmail,
  isReservedBotEmailDomain,
} from "./disposable-email"
import {
  checkEmailDomainMx,
  createEmailDomainMxChecker,
  MAINSTREAM_EMAIL_DOMAINS,
} from "./disposable-email-mx"
import { getOtpSubject, renderOtpEmail, type OtpType as ApiOtpType } from "@alook/shared/email-templates"
import {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  resolveAuthPathLoginMethod,
} from "@alook/shared/attribution-validation"
import { allowedExternalAvatarUrl } from "./misc-domain"
import { sha256Hex } from "./native-oauth"
import { sendEmailWorkerOtp } from "./email-worker-client"
import { checkRateLimit } from "./rate-limit"
import { extractRequestSecurityContext } from "./request-security"
import { syncResendSignupContact } from "./resend-contacts"
import { revokeUserSessionsInWsDo } from "./ws-do-client"
import type { ApiEnv } from "../types"

const log = createLogger({ service: "auth" })

const APP_REVIEW_OTP_PATTERN = /^\d{6}$/u
const APP_REVIEW_OTP_UNAVAILABLE = "Verification code unavailable"
const APP_REVIEW_RATE_LIMIT_KEY = "app-review"

const API_PUSH_INSTALLATION_ID_HEADER = "X-Alook-Push-Installation-Id"

const INSTALLATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const installationIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(INSTALLATION_ID_PATTERN, "invalid installation id")

type EmailOtpType = Exclude<ApiOtpType, "account-deletion">

export type ApiBetterAuthEnv = Pick<
  ApiEnv,
  | "DB"
  | "CF_VERSION_METADATA"
  | "EMAIL_WORKER"
  | "WS_DO_WORKER"
  | "DEV_WS_DO_URL"
  | "DEV_EMAIL_WORKER_URL"
  | "ALOOK_INTERNAL_TOKEN"
  | "RATE_LIMIT_MAX_MULTIPLIER"
  | "ENABLE_SERVER_TIMING"
  | "NODE_ENV"
  | "ALOOK_SELF_HOSTED"
  | "ALOOK_PUBLIC_URL"
  | "BETTER_AUTH_URL"
  | "BETTER_AUTH_SECRET"
  | "GITHUB_CLIENT_ID"
  | "GITHUB_CLIENT_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "APPLE_CLIENT_ID"
  | "APPLE_TEAM_ID"
  | "APPLE_KEY_ID"
  | "APPLE_PRIVATE_KEY"
  | "APP_REVIEW_EMAIL"
  | "APP_REVIEW_OTP"
  | "DEV_AUTH_OTP"
  | "AUTH_OTP_RATE_LIMIT_MAX"
  | "AUTH_OTP_RATE_LIMIT_WINDOW_SEC"
  | "AUTH_OTP_IP_RATE_LIMIT_MAX"
  | "AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC"
  | "RESEND_API_KEY"
>

export interface ApiAuthRuntimeDeps {
  betterAuth?: typeof betterAuth
  emailOTP?: typeof emailOTP
  lastLoginMethod?: typeof lastLoginMethod
  oneTimeToken?: typeof oneTimeToken
  getPrimaryDb?: typeof getPrimaryDb
  checkRateLimit?: typeof checkRateLimit
  syncResendSignupContact?: typeof syncResendSignupContact
  generateAppleClientSecret?: typeof generateAppleClientSecret
  getOtpSubject?: typeof getOtpSubject
  renderOtpEmail?: typeof renderOtpEmail
  dohFetch?: typeof fetch
  waitUntilFallback?: () => ((promise: Promise<unknown>) => void) | undefined
}

const authExecutionContextStore = new AsyncLocalStorage<ApiExecutionContextLike>()

export function runWithAuthExecutionContext<T>(
  ctx: ApiExecutionContextLike | undefined,
  fn: () => T,
): T {
  if (!ctx) return fn()
  return authExecutionContextStore.run(ctx, fn)
}

async function scheduleAuthBackgroundTask(
  promise: Promise<unknown>,
  deps?: ApiAuthRuntimeDeps,
): Promise<void> {
  const activeCtx = authExecutionContextStore.getStore()
  if (activeCtx) {
    try {
      activeCtx.waitUntil(promise)
      return
    } catch {
      // Fall through to fallback or inline await.
    }
  }
  if (deps?.waitUntilFallback) {
    try {
      const waitUntil = deps.waitUntilFallback()
      if (waitUntil) {
        waitUntil(promise)
        return
      }
    } catch {
      // Outside Cloudflare context, await directly.
    }
  }
  await promise
}

const OTP_SEND_TYPES = new Set<EmailOtpType>([
  "sign-in",
  "email-verification",
  "forget-password",
])
export const PROD_DISABLED_BETTER_AUTH_PATHS = new Set([
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
  "/email-otp/reset-password",
])
export const SERVER_ONLY_BETTER_AUTH_PATHS = new Set([
  "/update-user",
  "/email-otp/check-verification-otp",
])
export const SERVER_ONLY_BETTER_AUTH_PREFIX = "/one-time-token"
export const OTP_SEND_BETTER_AUTH_PATHS = new Set([
  "/email-otp/send-verification-otp",
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
])

function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function isAppReviewEmail(
  env: Pick<ApiBetterAuthEnv, "APP_REVIEW_EMAIL">,
  email: string | undefined | null,
): boolean {
  if (!email) return false
  const reviewEmail = normalizeAuthEmail(env.APP_REVIEW_EMAIL ?? "")
  return isValidEmail(reviewEmail) && normalizeAuthEmail(email) === reviewEmail
}

function isAppReviewSignInEmail(
  env: Pick<ApiBetterAuthEnv, "APP_REVIEW_EMAIL">,
  input: { email: string; type: string },
): boolean {
  return input.type === "sign-in" && isAppReviewEmail(env, input.email)
}

function resolveAppReviewSignInOtp(
  env: ApiBetterAuthEnv,
  input: { email: string; type: EmailOtpType },
): string | undefined {
  if (!isAppReviewSignInEmail(env, input)) {
    return undefined
  }

  const reviewOtp = env.APP_REVIEW_OTP
  if (!reviewOtp || !APP_REVIEW_OTP_PATTERN.test(reviewOtp)) {
    throw new Error(APP_REVIEW_OTP_UNAVAILABLE)
  }
  return reviewOtp
}

function throwRateLimitExceeded(retryAfterSec: number): never {
  throw new APIError(
    "TOO_MANY_REQUESTS",
    {
      code: API_AUTH_ERROR_CODES.RATE_LIMIT_EXCEEDED,
      message: `Too many requests. Try again in ${retryAfterSec}s.`,
    },
    { "Retry-After": String(retryAfterSec) },
  )
}

function throwAccountDeleted(): never {
  throw new APIError("FORBIDDEN", {
    code: API_AUTH_ERROR_CODES.ACCOUNT_DELETED,
    message: API_AUTH_ERROR_MESSAGES.ACCOUNT_DELETED,
  })
}

function throwDisposableEmailError(): never {
  throw new APIError("BAD_REQUEST", {
    code: API_AUTH_ERROR_CODES.DISPOSABLE_EMAIL_NOT_ALLOWED,
    message: API_AUTH_ERROR_MESSAGES.DISPOSABLE_EMAIL_NOT_ALLOWED,
  })
}

function throwInvalidEmailDomainError(): never {
  throw new APIError("BAD_REQUEST", {
    code: API_AUTH_ERROR_CODES.INVALID_EMAIL_DOMAIN,
    message: API_AUTH_ERROR_MESSAGES.INVALID_EMAIL_DOMAIN,
  })
}

function isAllowedUserImageValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value !== "string") return false
  const raw = value.trim()
  if (raw.length === 0) return false
  if (
    raw.length <= 256
    && /^\/api\/community\/(?:users|bots)\/[A-Za-z0-9_-]+\/avatar(?:\?v=\d+)?$/.test(raw)
  ) {
    return true
  }
  return raw.length <= 512 && allowedExternalAvatarUrl(raw) !== null
}

const newSignupRequests = new WeakSet<object>()
const directReplyClearedUsers = new WeakMap<Request, Set<string>>()

const REVOKE_ALL_DIRECT_REPLY_PATHS = [
  "/revoke-sessions",
  "/revoke-session",
  "/delete-user",
  "/delete-user/callback",
] as const
const REVOKE_OTHER_DIRECT_REPLY_PATHS = ["/revoke-other-sessions", "/change-password"] as const

function classifySessionDeletePushCleanup(
  pathname: string,
): "sign_out" | "clear_all" | "clear_others" | "noop" {
  const normalized = pathname.replace(/\/+$/, "")
  if (normalized.endsWith("/sign-out")) return "sign_out"
  if (REVOKE_ALL_DIRECT_REPLY_PATHS.some((s) => normalized.endsWith(s))) return "clear_all"
  if (REVOKE_OTHER_DIRECT_REPLY_PATHS.some((s) => normalized.endsWith(s))) return "clear_others"
  return "noop"
}

function throwInvalidEmailError(): never {
  throw new APIError("BAD_REQUEST", {
    code: API_AUTH_ERROR_CODES.INVALID_EMAIL,
    message: API_AUTH_ERROR_MESSAGES.INVALID_EMAIL,
  })
}

async function sendOtpEmail(
  env: Pick<ApiBetterAuthEnv, "EMAIL_WORKER" | "DEV_EMAIL_WORKER_URL" | "ALOOK_INTERNAL_TOKEN" | "NODE_ENV">,
  input: { email: string; otp: string; type: ApiOtpType },
  deps?: ApiAuthRuntimeDeps,
): Promise<void> {
  const subjectFn = deps?.getOtpSubject ?? getOtpSubject
  const renderFn = deps?.renderOtpEmail ?? renderOtpEmail
  log.info("sending OTP email", { to: input.email, type: input.type })
  try {
    const response = await sendEmailWorkerOtp(env, {
      to: input.email,
      subject: subjectFn(input.type),
      html: renderFn(input.otp, input.type),
    })
    if (!response.ok) {
      const errorBody = await response.text()
      throw new Error(`EMAIL_WORKER /send/otp failed: ${response.status} ${errorBody}`)
    }
    await response.body?.cancel().catch(() => undefined)
    log.info("OTP email sent", { to: input.email, type: input.type })
  } catch (error) {
    log.error("OTP email failed", { to: input.email, type: input.type, error })
    throw error
  }
}

function normalizeHttpOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/\.+$/, "")
  if (host === "localhost") return true
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1)
    return inner === "::1" || /^f[cd][0-9a-f]{2}:/.test(inner)
  }
  const parts = host.split(".")
  if (parts.length !== 4) return false
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false
    const value = Number(part)
    if (value < 0 || value > 255) return false
    octets.push(value)
  }
  const [a, b] = octets
  return (
    a === 127
    || a === 10
    || (a === 172 && b! >= 16 && b! <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b! >= 64 && b! <= 127)
  )
}

function resolveSelfHostedTrustedOrigins(
  publicUrl: string | undefined,
  betterAuthUrl: string | undefined,
  request?: Request,
): string[] {
  const origins = new Set<string>()
  const configured = normalizeHttpOrigin(publicUrl)
  const base = normalizeHttpOrigin(betterAuthUrl)
  if (configured) {
    origins.add(configured)
    if (base) origins.add(base)
    return [...origins]
  }
  if (base) origins.add(base)
  if (request) {
    try {
      const reqUrl = new URL(request.url)
      const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase()
      const proto = forwardedProto === "http" || forwardedProto === "https"
        ? `${forwardedProto}:`
        : reqUrl.protocol
      const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
      const host = forwardedHost || reqUrl.host
      const candidate = normalizeHttpOrigin(`${proto}//${host}`)
      if (candidate && isPrivateOrLoopbackHost(new URL(candidate).hostname)) {
        origins.add(candidate)
      }
    } catch {
      // Ignore malformed request URL or forwarded headers.
    }
  }
  return [...origins]
}

export function createAuth(env: ApiBetterAuthEnv, deps?: ApiAuthRuntimeDeps) {
  const betterAuthImpl = deps?.betterAuth ?? betterAuth
  const emailOtpImpl = deps?.emailOTP ?? emailOTP
  const lastLoginMethodImpl = deps?.lastLoginMethod ?? lastLoginMethod
  const oneTimeTokenImpl = deps?.oneTimeToken ?? oneTimeToken
  const primaryDbImpl = deps?.getPrimaryDb ?? getPrimaryDb
  const checkRateLimitImpl = deps?.checkRateLimit ?? checkRateLimit
  const syncContactImpl = deps?.syncResendSignupContact ?? syncResendSignupContact
  const generateAppleSecretImpl = deps?.generateAppleClientSecret ?? generateAppleClientSecret

  const mode = resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV })
  const isProd = mode === "production"
  const selfHosted = isSelfHostedEnv(env)
  const otpPolicy = resolveEnvRateLimitPolicy("auth:otpSend", {
    max: env.AUTH_OTP_RATE_LIMIT_MAX,
    windowSec: env.AUTH_OTP_RATE_LIMIT_WINDOW_SEC,
  })
  const otpIpPolicy = getAuthOtpIpRateLimitPolicy(env)
  const appReviewEmailNormalized = normalizeAuthEmail(env.APP_REVIEW_EMAIL ?? "")
  const appReviewAllowEmails = isValidEmail(appReviewEmailNormalized)
    ? new Set([appReviewEmailNormalized])
    : undefined
  const isolatedMxChecker = deps?.dohFetch
    ? createEmailDomainMxChecker({ fetchImpl: deps.dohFetch })
    : undefined
  const checkMx = (email: string, allowEmails?: ReadonlySet<string>) =>
    isolatedMxChecker
      ? isolatedMxChecker.checkEmailMx(email, { allowEmails })
      : checkEmailDomainMx(email, { allowEmails })
  const assertEmailDomainAllowedForCreation = async (
    rawEmail: string,
    allowEmails?: ReadonlySet<string>,
  ) => {
    if (isReservedBotEmailDomain(rawEmail)) throwInvalidEmailError()
    if (selfHosted) return
    if (isDisposableEmail(rawEmail, { allowEmails })) throwDisposableEmailError()
    const mxVerdict = await checkMx(rawEmail, allowEmails)
    if (mxVerdict.kind === "disposable_mx") throwDisposableEmailError()
    if (mxVerdict.kind === "no_mx") throwInvalidEmailDomainError()
  }
  const appleAuth = resolveAppleAuthConfig(env)
  const applePlugins = appleAuth.enabled
    ? [appleOauthHardeningPlugin(appleAuth.config.clientId)]
    : []
  const sharedPlugins = [
    ...applePlugins,
    lastLoginMethodImpl({
      cookieName: LAST_LOGIN_METHOD_COOKIE,
      maxAge: LAST_LOGIN_METHOD_MAX_AGE,
      customResolveMethod: (ctx) => resolveAuthPathLoginMethod(ctx.path),
    }),
    oneTimeTokenImpl({
      expiresIn: 2,
      disableClientRequest: true,
      storeToken: "hashed",
    }),
  ]

  return betterAuthImpl({
    baseURL: env.BETTER_AUTH_URL,
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    advanced: {
      ipAddress: {
        ipAddressHeaders: isProd
          ? ["cf-connecting-ip"]
          : ["cf-connecting-ip", "x-forwarded-for"],
      },
      database: {
        validateSchema: false,
        joins: true,
      },
    },
    session: {
      expiresIn: 30 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      cookieCache: {
        enabled: true,
        maxAge: isProd ? 5 * 60 : 60 * 60,
      },
    },
    emailAndPassword: {
      enabled: !isProd,
      requireEmailVerification: false,
    },
    user: {
      additionalFields: {
        discriminator: {
          type: "string",
          required: false,
          input: false,
        },
        isBot: {
          type: "boolean",
          required: false,
          input: false,
        },
        deletedAt: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },
    trustedOrigins: selfHosted
      ? (request?: Request) => [
          ...(appleAuth.enabled ? [API_APPLE_ISSUER] : []),
          ...resolveSelfHostedTrustedOrigins(env.ALOOK_PUBLIC_URL, env.BETTER_AUTH_URL, request),
        ]
      : appleAuth.enabled ? [API_APPLE_ISSUER] : [],
    socialProviders: {
      github: {
        clientId: env.GITHUB_CLIENT_ID ?? "",
        clientSecret: env.GITHUB_CLIENT_SECRET ?? "",
      },
      google: {
        clientId: env.GOOGLE_CLIENT_ID ?? "",
        clientSecret: env.GOOGLE_CLIENT_SECRET ?? "",
      },
      ...(appleAuth.enabled
        ? {
            apple: async () => ({
              clientId: appleAuth.config.clientId,
              clientSecret: await generateAppleSecretImpl(appleAuth.config),
              mapProfileToUser: async (profile: {
                sub: string
                email?: string
                email_verified?: boolean | string
              }) =>
                mapAppleProfileToUser(profile, async (sub) => {
                  return queries.user.getUserByProviderAccount(
                    primaryDbImpl(env.DB),
                    "apple",
                    sub,
                  )
                }),
            }),
          }
        : {}),
    },
    rateLimit: {
      enabled: selfHosted,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const normalizedPath = ctx.path.replace(/\/+$/, "")
        if (
          SERVER_ONLY_BETTER_AUTH_PATHS.has(normalizedPath)
          || (ctx.request
            && (normalizedPath === SERVER_ONLY_BETTER_AUTH_PREFIX
              || normalizedPath.startsWith(`${SERVER_ONLY_BETTER_AUTH_PREFIX}/`)))
        ) {
          throw new APIError("NOT_FOUND")
        }
        if (isProd && PROD_DISABLED_BETTER_AUTH_PATHS.has(normalizedPath)) {
          throw new APIError("NOT_FOUND")
        }
        if (OTP_SEND_BETTER_AUTH_PATHS.has(normalizedPath)) {
          const body = ctx.body as Record<string, unknown> | undefined
          if (isProd && normalizedPath === "/email-otp/send-verification-otp" && body?.type === "forget-password") {
            throw new APIError("NOT_FOUND")
          }
          if (typeof body?.email !== "string") return
          const rawEmail = body.email
          const otpType: EmailOtpType | null =
            normalizedPath === "/email-otp/send-verification-otp"
              ? (typeof body.type === "string" && OTP_SEND_TYPES.has(body.type as EmailOtpType)
                  ? (body.type as EmailOtpType)
                  : null)
              : "forget-password"
          if (!otpType) return
          if (!z.email().safeParse(rawEmail.toLowerCase()).success) return
          if (isReservedBotEmailDomain(rawEmail)) throwInvalidEmailError()

          const normalizedEmail = normalizeAuthEmail(rawEmail)
          const emailDomain = extractNormalizedEmailDomain(normalizedEmail)
          const isAppReview = isAppReviewSignInEmail(env, {
            email: normalizedEmail,
            type: otpType,
          })
          if (!isAppReview) {
            const ipKey = await resolveAuthRateLimitIpKey(ctx.headers)
            if (ipKey) {
              const ipRate = await checkRateLimitImpl(
                env,
                "auth:otpSendIp",
                ipKey,
                otpIpPolicy,
              )
              if (!ipRate.allowed) {
                const secCtx = ctx.request
                  ? await extractRequestSecurityContext(ctx.request, isProd)
                  : undefined
                log.warn("auth_rate_limited", {
                  reason: "otp_send_ip",
                  path: ctx.path,
                  emailDomain: emailDomain ?? undefined,
                  retryAfterSec: ipRate.retryAfterSec,
                  ...secCtx,
                })
                throwRateLimitExceeded(ipRate.retryAfterSec)
              }
            }
          }

          const db = primaryDbImpl(env.DB)
          const existing = await queries.user.getUserByEmailInternal(db, normalizedEmail)
          if (existing && (existing.deletedAt !== null || existing.isBot)) {
            throwAccountDeleted()
          }
          if (!existing) {
            if (otpType !== "sign-in") return
            try {
              await assertEmailDomainAllowedForCreation(
                normalizedEmail,
                isAppReview ? appReviewAllowEmails : undefined,
              )
            } catch (error) {
              const secCtx = ctx.request
                ? await extractRequestSecurityContext(ctx.request, isProd)
                : undefined
              const reason = error instanceof APIError && error.body?.code === "INVALID_EMAIL_DOMAIN"
                ? "no_mx"
                : "disposable_email"
              log.warn("auth_disposable_email_blocked", {
                reason,
                path: ctx.path,
                emailDomain: emailDomain ?? undefined,
                ...secCtx,
              })
              throw error
            }

            if (
              !isAppReview
              && emailDomain
              && !MAINSTREAM_EMAIL_DOMAINS.has(emailDomain)
              && !isAllowlistedEmailDomain(emailDomain)
            ) {
              const domainRate = await checkRateLimitImpl(
                env,
                "auth:otpSendDomain",
                await sha256Hex(emailDomain),
              )
              if (!domainRate.allowed) {
                const secCtx = ctx.request
                  ? await extractRequestSecurityContext(ctx.request, isProd)
                  : undefined
                log.warn("auth_rate_limited", {
                  reason: "otp_send_domain",
                  path: ctx.path,
                  emailDomain,
                  retryAfterSec: domainRate.retryAfterSec,
                  ...secCtx,
                })
                throwRateLimitExceeded(domainRate.retryAfterSec)
              }
            }
          }

          const emailRateKey = isAppReview
            ? APP_REVIEW_RATE_LIMIT_KEY
            : await sha256Hex(canonicalizeEmailForRateLimit(normalizedEmail))
          const rate = await checkRateLimitImpl(
            env,
            "auth:otpSend",
            emailRateKey,
            otpPolicy,
          )
          if (!rate.allowed) {
            const secCtx = ctx.request
              ? await extractRequestSecurityContext(ctx.request, isProd)
              : undefined
            log.warn("auth_rate_limited", {
              reason: "otp_send_email",
              path: ctx.path,
              ...(isAppReview ? {} : { emailDomain: emailDomain ?? undefined }),
              retryAfterSec: rate.retryAfterSec,
              ...secCtx,
            })
            throwRateLimitExceeded(rate.retryAfterSec)
          }
          return
        }

        if (normalizedPath === "/sign-up/email") {
          const body = ctx.body as Record<string, unknown> | undefined
          if (typeof body?.email !== "string") return
          const rawEmail = body.email
          if (!z.email().safeParse(rawEmail.toLowerCase()).success) return
          if (isReservedBotEmailDomain(rawEmail)) throwInvalidEmailError()

          const normalizedEmail = normalizeAuthEmail(rawEmail)
          const db = primaryDbImpl(env.DB)
          const existing = await queries.user.getUserByEmailInternal(db, normalizedEmail)
          if (existing && (existing.deletedAt !== null || existing.isBot)) {
            throwAccountDeleted()
          }
          if (!existing && isDisposableEmail(normalizedEmail, { allowEmails: appReviewAllowEmails })) {
            throwDisposableEmailError()
          }
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (typeof user.email === "string") {
              await assertEmailDomainAllowedForCreation(user.email, appReviewAllowEmails)
            }
            const id = (user as { id?: string }).id ?? nanoid()
            const trimmed = (user.name ?? "").trim()
            const name = sanitizeCommunityName(
              trimmed || user.email?.split("@")[0]?.trim() || user.name || "",
            )
            const db = primaryDbImpl(env.DB)
            const discriminator = await queries.user.probeAvailableDiscriminator(db, {
              id,
              name: name ?? "",
            })
            const nextUser: Record<string, unknown> = { ...user, id, name, discriminator }
            if ("image" in nextUser && !isAllowedUserImageValue(nextUser.image)) {
              nextUser.image = null
            }
            return { data: nextUser as typeof user }
          },
          after: async (user, ctx) => {
            if (env.RESEND_API_KEY) {
              const contactSync = syncContactImpl(env, user)
              await scheduleAuthBackgroundTask(contactSync, deps)
            }
            const path = ctx?.request?.url ? new URL(ctx.request.url).pathname : ""
            let method: "email" | "google" | "github" | "apple" | "unknown" = "unknown"
            if (path.includes("email-otp") || path.includes("/sign-up/email")) method = "email"
            else if (path.includes("github")) method = "github"
            else if (path.includes("google")) method = "google"
            else if (path.includes("apple")) method = "apple"
            if (!(user as { isBot?: boolean }).isBot) {
              try {
                await queries.productAnalytics.recordSignupBaseline(primaryDbImpl(env.DB), {
                  userId: user.id,
                  signupMethod: method,
                  appVersion: apiPkg.version,
                })
              } catch {}
            }
            const emailDomain = user.email ? extractNormalizedEmailDomain(user.email) ?? undefined : undefined
            const secCtx = ctx?.request
              ? await extractRequestSecurityContext(ctx.request, isProd)
              : undefined
            log.info("auth_user_created", {
              userId: user.id,
              method,
              emailDomain,
              ...secCtx,
            })
            if (!ctx) return
            newSignupRequests.add(ctx)
            if (ctx.request) newSignupRequests.add(ctx.request)
            ctx.setCookie("is_new_signup", method, {
              maxAge: 60,
              path: "/",
              httpOnly: false,
              secure: isProd,
              sameSite: "lax",
            })
          },
        },
        update: {
          before: async (data) => {
            const partial = data as { name?: unknown; image?: unknown }
            const next: Record<string, unknown> = { ...data }
            let changed = false
            if (typeof partial.name === "string") {
              next.name = sanitizeCommunityName(partial.name)
              changed = true
            }
            if ("image" in partial && !isAllowedUserImageValue(partial.image)) {
              delete next.image
              changed = true
            }
            if (!changed) return
            return { data: next }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            let target: Awaited<ReturnType<typeof queries.user.getUserInternal>> | undefined
            try {
              const db = primaryDbImpl(env.DB)
              target = await queries.user.getUserInternal(db, session.userId)
            } catch {
              return false as unknown as { data: typeof session }
            }
            if (!target || target.isBot === true) {
              return false as unknown as { data: typeof session }
            }
            if (target.deletedAt !== null) {
              throwAccountDeleted()
            }
            return { data: session }
          },
          after: async (_session, ctx) => {
            if (!ctx) return
            const responseSetCookies = (ctx as { responseHeaders?: Headers }).responseHeaders?.getSetCookie?.()
            const isNewSignup = Boolean(ctx.getCookie("is_new_signup"))
              || newSignupRequests.has(ctx)
              || (ctx.request ? newSignupRequests.has(ctx.request) : false)
              || (responseSetCookies?.some((cookie) => cookie.startsWith("is_new_signup=")) ?? false)
            if (isNewSignup) return
            const path = ctx.request?.url ? new URL(ctx.request.url).pathname : ""
            let method = "unknown"
            if (path.includes("email-otp")) method = "email_otp"
            else if (path.includes("github")) method = "github"
            else if (path.includes("google")) method = "google"
            else if (path.includes("apple")) method = "apple"
            ctx.setCookie("is_sign_in", method, {
              maxAge: 60,
              path: "/",
              httpOnly: false,
              secure: isProd,
              sameSite: "lax",
            })
          },
        },
        delete: {
          after: async (session, ctx) => {
            await scheduleAuthBackgroundTask(
              revokeUserSessionsInWsDo(env, session.userId, session.id),
              deps,
            )
            const req = ctx?.request
            if (!req) return
            const action = classifySessionDeletePushCleanup(new URL(req.url).pathname)
            if (action === "noop") return
            const rawInstallationId = req.headers.get(API_PUSH_INSTALLATION_ID_HEADER)?.trim()
            const parsedInstallationId = rawInstallationId
              ? installationIdSchema.safeParse(rawInstallationId)
              : null
            const now = new Date().toISOString()
            const db = primaryDbImpl(env.DB)
            if (action === "sign_out") {
              if (!parsedInstallationId?.success) return
              try {
                await queries.communityPushDevice.disablePushDevice(db, {
                  userId: session.userId,
                  installationId: parsedInstallationId.data,
                  now,
                })
              } catch {
                // Best-effort cleanup scoped strictly to this signing-out installation.
              }
              return
            }
            const clearedUsers = directReplyClearedUsers.get(req) ?? new Set<string>()
            if (clearedUsers.has(session.userId)) return
            clearedUsers.add(session.userId)
            directReplyClearedUsers.set(req, clearedUsers)
            try {
              await queries.communityPushDevice.clearUserDirectReplyTokenHashes(db, {
                userId: session.userId,
                ...(action === "clear_others" && parsedInstallationId?.success
                  ? { excludeInstallationId: parsedInstallationId.data }
                  : {}),
                now,
              })
            } catch {
              clearedUsers.delete(session.userId)
            }
          },
        },
      },
    },
    plugins: (isProd || (mode === "dev" && env.DEV_AUTH_OTP === "1"))
      ? [
          ...sharedPlugins,
          emailOtpImpl({
            expiresIn: 10 * 60,
            allowedAttempts: 3,
            storeOTP: "encrypted",
            generateOTP({ email, type }) {
              return resolveAppReviewSignInOtp(env, { email, type })
            },
            async sendVerificationOTP({ email, otp, type }) {
              const normalizedEmail = normalizeAuthEmail(email)
              const appReviewOtp = resolveAppReviewSignInOtp(env, {
                email: normalizedEmail,
                type,
              })
              if (appReviewOtp) {
                if (otp !== appReviewOtp) throw new Error(APP_REVIEW_OTP_UNAVAILABLE)
                return
              }
              const emailSend = sendOtpEmail(
                env,
                {
                  email: normalizedEmail,
                  otp,
                  type,
                },
                deps,
              ).catch(() => undefined)
              await scheduleAuthBackgroundTask(emailSend, deps)
            },
          }),
        ]
      : sharedPlugins,
  })
}

export type ApiAuthInstance = ReturnType<typeof createAuth>

type AuthLifecycleEntry = {
  configuration: readonly (string | undefined)[]
  versionId: string
  auth: ApiAuthInstance
}

type AuthLifecycle = { entry?: AuthLifecycleEntry }

const moduleAuthLifecycle: AuthLifecycle = {}
const workerAuthLifecycleKey = Symbol.for("alook.auth.lifecycle.v1")
const workerGlobal = globalThis as typeof globalThis & {
  [workerAuthLifecycleKey]?: AuthLifecycle
}

function authConfiguration(env: ApiBetterAuthEnv): readonly (string | undefined)[] {
  return [
    env.NODE_ENV ?? process.env.NODE_ENV,
    env.ALOOK_SELF_HOSTED,
    env.ALOOK_PUBLIC_URL,
    env.BETTER_AUTH_URL,
    env.BETTER_AUTH_SECRET,
    env.GITHUB_CLIENT_ID,
    env.GITHUB_CLIENT_SECRET,
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.APPLE_CLIENT_ID,
    env.APPLE_TEAM_ID,
    env.APPLE_KEY_ID,
    env.APPLE_PRIVATE_KEY,
    env.APP_REVIEW_EMAIL,
    env.APP_REVIEW_OTP,
    env.DEV_AUTH_OTP,
    env.AUTH_OTP_RATE_LIMIT_MAX,
    env.AUTH_OTP_RATE_LIMIT_WINDOW_SEC,
    env.AUTH_OTP_IP_RATE_LIMIT_MAX,
    env.AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC,
    env.RESEND_API_KEY,
    env.ENABLE_SERVER_TIMING,
    env.DEV_EMAIL_WORKER_URL,
    env.ALOOK_INTERNAL_TOKEN,
  ]
}

function sameAuthConfiguration(
  left: readonly (string | undefined)[],
  right: readonly (string | undefined)[],
): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index])
}

function authVersionId(env: ApiBetterAuthEnv): string | undefined {
  const versionId = env.CF_VERSION_METADATA?.id
  return typeof versionId === "string" && versionId.length > 0
    ? versionId
    : undefined
}

export function getAuth(env: ApiBetterAuthEnv, deps?: ApiAuthRuntimeDeps): ApiAuthInstance {
  const versionId = authVersionId(env)
  const mode = resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV })
  if (!versionId && mode === "production") {
    return createAuth(env, deps)
  }

  const lifecycleVersion = versionId ?? "local-module"
  const configuration = authConfiguration(env)
  const lifecycle = mode === "production"
    ? workerGlobal[workerAuthLifecycleKey] ??= {}
    : moduleAuthLifecycle
  let entry = lifecycle.entry
  if (
    !entry
    || entry.versionId !== lifecycleVersion
    || !sameAuthConfiguration(entry.configuration, configuration)
  ) {
    entry = {
      configuration,
      versionId: lifecycleVersion,
      auth: createAuth(env, deps),
    }
    lifecycle.entry = entry
  }
  return entry.auth
}

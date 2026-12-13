import { AsyncLocalStorage } from "node:async_hooks"
import { betterAuth } from "better-auth"
import { emailOTP, lastLoginMethod, oneTimeToken } from "better-auth/plugins"
import { nanoid } from "nanoid"
import { z } from "zod"
import {
  COMMUNITY_BOT_EMAIL_DOMAIN,
  createLogger,
  DEV_EMAIL_WORKER_URL,
  isValidEmail,
  queries,
  RATE_LIMITS,
  resolveMode,
  sanitizeCommunityName,
} from "@alook/shared"
import {
  API_APPLE_ISSUER,
  generateAppleClientSecret,
  mapAppleProfileToUser,
  resolveAppleAuthConfig,
} from "./apple-auth"
import { appleOauthHardeningPlugin } from "./apple-oauth-hardening"
import type { ApiExecutionContextLike } from "./broadcast"
import { getPrimaryDb } from "./db"
import { getOtpSubject, renderOtpEmail, type ApiOtpType } from "./email-templates"
import {
  API_LAST_LOGIN_METHOD_COOKIE,
  API_LAST_LOGIN_METHOD_MAX_AGE,
  resolveAuthPathLoginMethod,
} from "./last-login-method"
import { checkRateLimit } from "./rate-limit"
import { syncResendSignupContact } from "./resend-contacts"
import type { ApiEnv } from "../types"

const log = createLogger({ service: "auth" })

const DEFAULT_OTP_RATE_LIMIT_MAX = RATE_LIMITS["auth:otpSend"].max
const DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC = Math.round(
  RATE_LIMITS["auth:otpSend"].windowMs / 1000,
)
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
  | "RATE_LIMIT_MAX_MULTIPLIER"
  | "NODE_ENV"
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

function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase()
}

function resolveAppReviewSignInOtp(
  env: ApiBetterAuthEnv,
  input: { email: string; type: EmailOtpType },
): string | undefined {
  const reviewEmail = normalizeAuthEmail(env.APP_REVIEW_EMAIL ?? "")
  if (
    input.type !== "sign-in"
    || !isValidEmail(reviewEmail)
    || normalizeAuthEmail(input.email) !== reviewEmail
  ) {
    return undefined
  }

  const reviewOtp = env.APP_REVIEW_OTP
  if (!reviewOtp || !APP_REVIEW_OTP_PATTERN.test(reviewOtp)) {
    throw new Error(APP_REVIEW_OTP_UNAVAILABLE)
  }
  return reviewOtp
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function getAuthOtpRateLimitPolicy(env: Pick<ApiBetterAuthEnv, "AUTH_OTP_RATE_LIMIT_MAX" | "AUTH_OTP_RATE_LIMIT_WINDOW_SEC">): {
  max: number
  windowMs: number
} {
  return {
    max: parsePositiveInt(env.AUTH_OTP_RATE_LIMIT_MAX, DEFAULT_OTP_RATE_LIMIT_MAX),
    windowMs: parsePositiveInt(
      env.AUTH_OTP_RATE_LIMIT_WINDOW_SEC,
      DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC,
    ) * 1000,
  }
}

export async function sendOtpEmail(
  env: Pick<ApiBetterAuthEnv, "EMAIL_WORKER" | "NODE_ENV">,
  input: { email: string; otp: string; type: ApiOtpType },
  deps?: ApiAuthRuntimeDeps,
): Promise<void> {
  const subjectFn = deps?.getOtpSubject ?? getOtpSubject
  const renderFn = deps?.renderOtpEmail ?? renderOtpEmail
  log.info("sending OTP email", { to: input.email, type: input.type })
  try {
    const fetchOptions = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: input.email,
        subject: subjectFn(input.type),
        html: renderFn(input.otp, input.type),
      }),
    }
    let response: Response
    const emailWorker = env.EMAIL_WORKER
    if (emailWorker) {
      try {
        response = await emailWorker.fetch("http://internal/send/otp", fetchOptions)
      } catch {
        response = await fetch(`${DEV_EMAIL_WORKER_URL}/send/otp`, fetchOptions)
      }
    } else if (resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV }) !== "production") {
      response = await fetch(`${DEV_EMAIL_WORKER_URL}/send/otp`, fetchOptions)
    } else {
      throw new Error("EMAIL_WORKER binding is unavailable")
    }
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
  const otpPolicy = getAuthOtpRateLimitPolicy(env)
  const appleAuth = resolveAppleAuthConfig(env)
  const applePlugins = appleAuth.enabled
    ? [appleOauthHardeningPlugin(appleAuth.config.clientId)]
    : []
  const sharedPlugins = [
    ...applePlugins,
    lastLoginMethodImpl({
      cookieName: API_LAST_LOGIN_METHOD_COOKIE,
      maxAge: API_LAST_LOGIN_METHOD_MAX_AGE,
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
    trustedOrigins: appleAuth.enabled ? [API_APPLE_ISSUER] : [],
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
      enabled: false,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const emailDomain = user.email?.split("@")[1]?.toLowerCase()
            if (
              emailDomain === COMMUNITY_BOT_EMAIL_DOMAIN
              || emailDomain?.endsWith(`.${COMMUNITY_BOT_EMAIL_DOMAIN}`)
            ) {
              return false as unknown as { data: typeof user }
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
            return { data: { ...user, id, name, discriminator } }
          },
          after: async (user, ctx) => {
            if (env.RESEND_API_KEY) {
              const contactSync = syncContactImpl(env, user)
              await scheduleAuthBackgroundTask(contactSync, deps)
            }
            if (!ctx) return
            const path = ctx.request?.url ? new URL(ctx.request.url).pathname : ""
            let method = "unknown"
            if (path.includes("email-otp")) method = "email"
            else if (path.includes("github")) method = "github"
            else if (path.includes("google")) method = "google"
            else if (path.includes("apple")) method = "apple"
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
            const partial = data as { name?: unknown }
            if (typeof partial.name !== "string") return
            return { data: { ...data, name: sanitizeCommunityName(partial.name) } }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            try {
              const db = primaryDbImpl(env.DB)
              const target = await queries.user.getUserInternal(db, session.userId)
              if (target?.isBot === true || target?.deletedAt !== null) {
                return false as unknown as { data: typeof session }
              }
              return { data: session }
            } catch {
              return { data: session }
            }
          },
          after: async (_session, ctx) => {
            if (!ctx) return
            const signupCookie = ctx.getCookie("is_new_signup")
            if (signupCookie) return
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
            const rawInstallationId = ctx?.request?.headers.get(API_PUSH_INSTALLATION_ID_HEADER)?.trim()
            if (!rawInstallationId) return
            const parsedInstallationId = installationIdSchema.safeParse(rawInstallationId)
            if (!parsedInstallationId.success) return
            try {
              await queries.communityPushDevice.disablePushDevice(
                primaryDbImpl(env.DB),
                {
                  userId: session.userId,
                  installationId: parsedInstallationId.data,
                  now: new Date().toISOString(),
                },
              )
            } catch {
              // Best-effort cleanup scoped strictly to this signing-out installation.
            }
          },
        },
      },
    },
    plugins: (isProd || (mode === "dev" && env.DEV_AUTH_OTP === "1"))
      ? [
          ...sharedPlugins,
          emailOtpImpl({
            expiresIn: 5 * 60,
            allowedAttempts: 3,
            storeOTP: "encrypted",
            generateOTP({ email, type }) {
              return resolveAppReviewSignInOtp(env, { email, type })
            },
            async sendVerificationOTP({ email, otp, type }, ctx) {
              const normalizedEmail = normalizeAuthEmail(email)
              const appReviewOtp = resolveAppReviewSignInOtp(env, {
                email: normalizedEmail,
                type,
              })
              const rate = await checkRateLimitImpl(
                env,
                "auth:otpSend",
                appReviewOtp ? APP_REVIEW_RATE_LIMIT_KEY : normalizedEmail,
                {
                  windowMs: otpPolicy.windowMs,
                  max: otpPolicy.max,
                },
              )
              if (!rate.allowed) {
                if (appReviewOtp) {
                  await ctx?.context.internalAdapter.deleteVerificationByIdentifier(
                    `sign-in-otp-${normalizedEmail}`,
                  )
                }
                log.warn(
                  "OTP send rate-limited",
                  appReviewOtp
                    ? { retryAfterSec: rate.retryAfterSec }
                    : { to: normalizedEmail, retryAfterSec: rate.retryAfterSec },
                )
                throw new Error(`OTP rate limit; retry in ${rate.retryAfterSec}s`)
              }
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
    env.RESEND_API_KEY,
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

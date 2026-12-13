import { betterAuth } from "better-auth"
import { emailOTP, lastLoginMethod, oneTimeToken } from "better-auth/plugins"
import {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  resolveAuthPathLoginMethod,
} from "@/lib/last-login-method"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { nanoid } from "nanoid"
import {
  createLogger,
  DEV_EMAIL_WORKER_URL,
  resolveMode,
  queries,
  COMMUNITY_BOT_EMAIL_DOMAIN,
  RATE_LIMITS,
  isValidEmail,
  sanitizeCommunityName,
} from "@alook/shared"
import { getDb, getPrimaryDb } from "@/lib/db"
import { checkRateLimit } from "@/lib/rate-limit"
import {
  APPLE_ISSUER,
  generateAppleClientSecret,
  mapAppleProfileToUser,
  resolveAppleAuthConfig,
} from "@/lib/apple-auth"
import { appleOauthHardeningPlugin } from "@/lib/apple-oauth-hardening"
import { getOtpSubject, renderOtpEmail, type OtpType } from "./email-templates"
import { syncResendSignupContact } from "./resend-contacts"
import {
  notificationDeviceInstallationIdSchema,
  PUSH_INSTALLATION_ID_HEADER,
} from "@/lib/community/notifications/notification-device-schema"


const log = createLogger({ service: "auth" })

const DEFAULT_OTP_RATE_LIMIT_MAX = RATE_LIMITS["auth:otpSend"].max
const DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC = Math.round(
  RATE_LIMITS["auth:otpSend"].windowMs / 1000,
)
const APP_REVIEW_OTP_PATTERN = /^\d{6}$/u
const APP_REVIEW_OTP_UNAVAILABLE = "Verification code unavailable"
const APP_REVIEW_RATE_LIMIT_KEY = "app-review"

type EmailOtpType = Exclude<OtpType, "account-deletion">

function normalizeAuthEmail(email: string): string {
  return email.trim().toLowerCase()
}

function resolveAppReviewSignInOtp(
  env: Env,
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

export function getAuthOtpRateLimitPolicy(env: Env): { max: number; windowMs: number } {
  return {
    max: parsePositiveInt(env.AUTH_OTP_RATE_LIMIT_MAX, DEFAULT_OTP_RATE_LIMIT_MAX),
    windowMs: parsePositiveInt(
      env.AUTH_OTP_RATE_LIMIT_WINDOW_SEC,
      DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC,
    ) * 1000,
  }
}

export async function sendOtpEmail(
  env: Env,
  input: { email: string; otp: string; type: OtpType },
): Promise<void> {
  log.info("sending OTP email", { to: input.email, type: input.type })
  try {
    const fetchOptions = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: input.email,
        subject: getOtpSubject(input.type),
        html: renderOtpEmail(input.otp, input.type),
      }),
    }
    let response: Response
    const emailWorker = env.EMAIL_WORKER as Fetcher | undefined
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
    log.info("OTP email sent", { to: input.email, type: input.type })
  } catch (error) {
    log.error("OTP email failed", { to: input.email, type: input.type, error })
    throw error
  }
}

export function createAuth(env: Env) {
  const mode = resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV })
  const isProd = mode === "production"
  const otpPolicy = getAuthOtpRateLimitPolicy(env)
  const appleAuth = resolveAppleAuthConfig(env)
  const applePlugins = appleAuth.enabled
    ? [appleOauthHardeningPlugin(appleAuth.config.clientId)]
    : []
  const sharedPlugins = [
    ...applePlugins,
    lastLoginMethod({
      cookieName: LAST_LOGIN_METHOD_COOKIE,
      maxAge: LAST_LOGIN_METHOD_MAX_AGE,
      customResolveMethod: (ctx) => resolveAuthPathLoginMethod(ctx.path),
    }),
    oneTimeToken({
      expiresIn: 2,
      disableClientRequest: true,
      storeToken: "hashed",
    }),
  ]

  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    advanced: {
      database: {
        validateSchema: false,
        // Enable native SQL JOINs (e.g. `session LEFT JOIN user` in `findSession`)
        // so live session validation executes in 1 D1 round trip with 0 staleness.
        joins: true,
      },
    },
    // Signed session-data cookie lets getSession() validate without hitting D1.
    // Fixes first-login 401 for newly-registered users: the just-written user row
    // may not yet be visible on a D1 read-replica, but the signed cookie carries
    // the session payload set by the sign-in handler itself.
    //
    // maxAge: in prod, 5min balances freshness (a revoked session stops being
    // honored within 5min) against D1 load. In dev/test it's 1h: the Playwright
    // e2e-ui suite mints one session per user at global-setup and drives it for
    // the whole run (>5min). Once the 5min cache lapsed, every seed request fell
    // through to a D1 `findSession`, which under the suite's late-run parallel
    // load returned null intermittently → a 401 cascade that flaked specs. A
    // longer dev cache keeps the signed-cookie fast path valid across the run.
    // Never widened in prod (revocation latency is a real security property).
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
        // Carried on the session user (and its signed cookie) so `withAuth`'s
        // session guard reads isBot/deletedAt off `getSession().user` instead
        // of a dedicated per-request `getUserInternal` D1 read. `input: false`
        // keeps them server-owned (never settable via signup/update). Their
        // freshness = the session cookie-cache period (prod 5min) — the guard
        // comment documents that revocation latency is bounded by it and NOT
        // loosened beyond today's getSession cookie window.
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
    trustedOrigins: appleAuth.enabled ? [APPLE_ISSUER] : [],
    socialProviders: {
      github: {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
      },
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
      ...(appleAuth.enabled ? {
        apple: async () => ({
          clientId: appleAuth.config.clientId,
          clientSecret: await generateAppleClientSecret(appleAuth.config),
          mapProfileToUser: async (profile: {
            sub: string
            email?: string
            email_verified?: boolean | string
          }) => mapAppleProfileToUser(profile, async (sub) => {
            return queries.user.getUserByProviderAccount(
              getPrimaryDb(env.DB),
              "apple",
              sub,
            )
          }),
        }),
      } : {}),
    },
    // Better-auth's built-in rate limiter is intentionally OFF — we run our
    // own DO-backed limiter inside `sendVerificationOTP` below. That gives
    // the OTP path strong consistency (better-auth's `customStorage`
    // adapter would still be a `get → mutate → put` sequence, race-prone
    // against KV; our DO handles the counter atomically) AND keeps every
    // rate limit going through the shared `RATE_LIMITS` registry.
    rateLimit: {
      enabled: false,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            // Reserve the bot synthetic-email domain (and every subdomain) so
            // a real signup can't collide with a bot row's UNIQUE(email). Only
            // bot creation should ever mint an address here; a public signup
            // means someone is impersonating or the domain assumption is wrong.
            const emailDomain = user.email?.split("@")[1]?.toLowerCase()
            if (
              emailDomain === COMMUNITY_BOT_EMAIL_DOMAIN ||
              emailDomain?.endsWith("." + COMMUNITY_BOT_EMAIL_DOMAIN)
            ) {
              return false as unknown as { data: typeof user }
            }
            // Mint the id here so we can seed `discriminator` (an FNV-1a hash
            // of the id) in the same INSERT — the schema default of "0000"
            // otherwise sticks and a backfill has to catch it.
            const id = (user as { id?: string }).id ?? nanoid()
            const trimmed = (user.name ?? "").trim()
            // The provider display name / email local-part can contain `#`/`@`,
            // which would break `@Name#dddd` mention grammar. Sanitize (never
            // reject — this is an auth callback) so the name is mention-safe.
            const name = sanitizeCommunityName(trimmed || user.email?.split("@")[0]?.trim() || user.name || "")
            // Better Auth's adapter inserts AFTER this hook returns — there's no
            // insert call here to wrap in a catch/retry like `withUniqueDiscriminator`
            // does. `probeAvailableDiscriminator` is a best-effort SELECT pre-check
            // instead (see its doc comment for the accepted residual race window;
            // the partial unique index is the actual backstop).
            const db = getDb(env.DB)
            const discriminator = await queries.user.probeAvailableDiscriminator(db, { id, name: name ?? "" })
            return { data: { ...user, id, name, discriminator } }
          },
          after: async (user, ctx) => {
            if (env.RESEND_API_KEY) {
              const contactSync = syncResendSignupContact(env, user)
              try {
                getCloudflareContext().ctx.waitUntil(contactSync)
              } catch {
                await contactSync
              }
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
          // The built-in `/update-user` endpoint writes `user.name` directly,
          // bypassing the profile route's validation. This hook is the actual
          // backstop for the `@Name#dddd` mention invariant: sanitize any name
          // being written so it can never contain `#`/`@`/line breaks. `update`
          // receives only the CHANGED fields (a partial), so no-op unless a name
          // is present.
          before: async (data) => {
            const partial = data as { name?: unknown }
            if (typeof partial.name !== "string") return
            return { data: { ...data, name: sanitizeCommunityName(partial.name) } }
          },
        },
      },
      session: {
        create: {
          // Belt-and-braces: refuse to mint a session for a bot user row.
          // Non-goal per plan: "logging in as a bot" — no UI, no session
          // token; enforced structurally here so a future flow that reaches
          // `session.create` can't accidentally hand a bot a cookie.
          before: async (session) => {
            try {
              const db = getDb(env.DB)
              const target = await queries.user.getUserInternal(db, session.userId)
              if (target?.isBot === true || target?.deletedAt !== null) {
                // Returning `false` cancels the create per Better-Auth API.
                return false as unknown as { data: typeof session }
              }
              return { data: session }
            } catch {
              // Best-effort — fall through and allow. The withAuth guard
              // catches this on the very next request anyway.
              return { data: session }
            }
          },
          after: async (session, ctx) => {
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
            const rawInstallationId = ctx?.request?.headers.get(PUSH_INSTALLATION_ID_HEADER)?.trim()
            if (!rawInstallationId) return
            const parsedInstallationId = notificationDeviceInstallationIdSchema.safeParse(rawInstallationId)
            if (!parsedInstallationId.success) return
            try {
              await queries.communityPushDevice.disablePushDevice(
                getPrimaryDb(env.DB),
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
          emailOTP({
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
              const rate = await checkRateLimit(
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
              const emailSend = sendOtpEmail(env, {
                email: normalizedEmail,
                otp,
                type,
              }).catch(() => undefined)
              try {
                getCloudflareContext().ctx.waitUntil(emailSend)
              } catch {
                // Outside Cloudflare, keep the request alive until delivery settles.
                await emailSend
              }
            },
          }),
        ]
      : sharedPlugins,
  })
}

type AuthInstance = ReturnType<typeof createAuth>

type AuthLifecycleEntry = {
  configuration: readonly (string | undefined)[]
  versionId: string
  auth: AuthInstance
}

type AuthLifecycle = { entry?: AuthLifecycleEntry }

const moduleAuthLifecycle: AuthLifecycle = {}
const workerAuthLifecycleKey = Symbol.for("alook.auth.lifecycle.v1")
const workerGlobal = globalThis as typeof globalThis & {
  [workerAuthLifecycleKey]?: AuthLifecycle
}

function authConfiguration(env: Env): readonly (string | undefined)[] {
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

function authVersionId(env: Env): string | undefined {
  const versionId = env.CF_VERSION_METADATA?.id
  return typeof versionId === "string" && versionId.length > 0
    ? versionId
    : undefined
}

/**
 * Worker-version-local Better Auth lifecycle.
 *
 * Cloudflare may materialize a fresh `env` wrapper for every request, so
 * wrapper identity is not a valid cache key. A Worker version captures code,
 * bindings, and compatibility configuration, so its version-metadata ID is
 * the binding-generation boundary. Scalar auth/provider configuration is
 * compared explicitly for local development and tests, where those values can
 * change without a deployed version transition. Production module copies
 * share one lifecycle in the Worker global. Development keeps a module-local
 * lifecycle so an HMR reload starts fresh.
 *
 * Production fails safe when version metadata is unavailable: construct a
 * request-local instance instead of retaining binding-derived objects behind
 * a scalar-only cache key.
 *
 * This caches only Better Auth's immutable instance/context. Request headers,
 * session results, cookies, and responses always flow through each individual
 * API call and are never retained here.
 */
export function getAuth(env: Env): AuthInstance {
  const versionId = authVersionId(env)
  const mode = resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV })
  if (!versionId && mode === "production") {
    return createAuth(env)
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
      auth: createAuth(env),
    }
    lifecycle.entry = entry
  }
  return entry.auth
}

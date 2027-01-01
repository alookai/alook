import {
  EmailGoogleAuthIntentSchema,
  StrictEmailAddressSchema,
  readBoundedJsonRequest,
  type EmailOAuthConnectPayload,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { z } from "zod"
import { authenticateHumanRequest, requireDaemonAuth } from "../../middleware/auth"
import {
  bytesToHex,
  constantTimeStringEqual,
  decryptBotWebhookSecret,
  encryptBotWebhookSecret,
} from "../../services/bot-webhook-crypto"
import { getDb, getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import type { ApiEnv, AppEnv } from "../../types"

export const GMAIL_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
] as const

interface GmailOAuthUrls { authUrl?: string; tokenUrl?: string; apiBase?: string }

const CALLBACK_PATH = "/api/community/email/oauth/callback"
const DEFAULT_RETURN_TO = "/c/me/bots"
const BIND_COOKIE = "alook_gmail_oauth_bind"
const NO_STORE = {
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
} as const

const IdStr = z.string().min(1).max(128)
const Hex32 = z.string().regex(/^[0-9a-f]{32}$/)
const PkceVerifier = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/)
const StateSchema = z.strictObject({
  userId: IdStr, botId: IdStr, webhookId: IdStr, intent: EmailGoogleAuthIntentSchema,
  returnTo: z.string().min(1).max(512), nonce: Hex32, codeVerifier: PkceVerifier,
  expMs: z.number().int().positive(),
})
const HandoffSchema = z.strictObject({
  jti: Hex32, userId: IdStr, botId: IdStr, triggerId: IdStr, accountEmail: StrictEmailAddressSchema,
  refreshToken: z.string().min(1).max(2048), accessToken: z.string().min(1).max(4096),
  expiresAtMs: z.number().int().positive(), scopes: z.array(z.string().min(1).max(256)).max(16),
  expMs: z.number().int().positive(),
})
const RefreshBodySchema = z.strictObject({
  botId: IdStr, triggerId: IdStr, refreshToken: z.string().trim().min(1).max(2048),
})

const noStoreJson = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE })
const failJson = (code: string, error: string, status: number) => noStoreJson({ ok: false, code, error }, status)
const randHex16 = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
const bytesToBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const createPkceChallenge = async (verifier: string) =>
  bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))
const originOf = (env: ApiEnv, reqUrl: string) => new URL(env.BETTER_AUTH_URL?.trim() || reqUrl).origin
const nonEmptyStr = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const resolveClientCreds = (env: ApiEnv) => {
  const clientId = env.GOOGLE_GMAIL_CLIENT_ID?.trim()
  const clientSecret = env.GOOGLE_GMAIL_CLIENT_SECRET?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}
const bindCookie = (val: string, secure: boolean, maxAge: number) =>
  `${BIND_COOKIE}=${val}; Max-Age=${maxAge}; Path=${CALLBACK_PATH}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`

export function sanitizeRelativeReturnTo(raw: string | undefined): string {
  const t = raw?.trim() ?? ""
  if (!t || !t.startsWith("/") || t.startsWith("//") || /[\\#\x00-\x1f\x7f]/.test(t) || t.length > 512) {
    return DEFAULT_RETURN_TO
  }
  try {
    const p = new URL(t, "https://alook.invalid")
    return p.origin === "https://alook.invalid" && !p.hash && /^\/c(?:\/|$)/.test(p.pathname)
      ? `${p.pathname}${p.search}`
      : DEFAULT_RETURN_TO
  } catch {
    return DEFAULT_RETURN_TO
  }
}

function redirectNoStore(location: string, setCookie?: string): Response {
  const headers = new Headers(NO_STORE)
  headers.set("Location", location)
  if (setCookie) headers.append("Set-Cookie", setCookie)
  return new Response(null, { status: 302, headers })
}

async function decryptSchema<T extends z.ZodType>(
  env: ApiEnv, token: string, schema: T, aad: string,
): Promise<z.infer<T> | null> {
  const raw = await decryptBotWebhookSecret(env, token, aad)
  if (!raw) return null
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function readGoogleObj(res: Response): Promise<Record<string, unknown> | null> {
  const p = await readBoundedJsonRequest(res, 64 * 1024)
  return p.ok && p.value && typeof p.value === "object" && !Array.isArray(p.value)
    ? (p.value as Record<string, unknown>) : null
}

async function postGoogleToken(tokenUrl: string, params: Record<string, string>) {
  const res = await fetch(tokenUrl, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params), redirect: "manual", signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  if (!res || (res.status >= 300 && res.status < 400)) return null
  const body = await readGoogleObj(res)
  if (!body) return null
  const rawExp = body.expires_in
  const expiresInSec =
    typeof rawExp === "number" && Number.isFinite(rawExp) && rawExp > 0 ? Math.min(rawExp, 86_400) : 3600
  return { ok: res.ok, status: res.status, body, expiresInSec }
}

async function verifyOwnedGmailTrigger(
  db: ReturnType<typeof getDb>,
  opts: { userId: string; botId: string; triggerId: string; machineId?: string; activeOnly?: boolean },
): Promise<"ok" | "bot_missing" | "trigger_missing"> {
  const bot = await queries.communityBot.getBotOwnedBy(db, opts.botId, opts.userId)
  if (!bot || (opts.machineId && bot.machineId !== opts.machineId)) return "bot_missing"
  const trigger = await queries.communityBotWebhook.getBotWebhookById(db, opts.userId, opts.botId, opts.triggerId)
  const valid = trigger && trigger.category === "email" && trigger.provider === "gmail"
  return valid && (!opts.activeOnly || trigger.enabled) ? "ok" : "trigger_missing"
}

export async function consumeEmailOAuthHandoff(
  env: ApiEnv,
  handoffToken: string,
  expected: { userId: string; botId: string; triggerId: string; accountEmail: string },
  nowMs = Date.now(),
): Promise<{ ok: true; oauth: EmailOAuthConnectPayload; accountEmail: string } | { ok: false; error: string }> {
  const d = await decryptSchema(env, handoffToken, HandoffSchema, "gmail-oauth:handoff:v1")
  if (!d || d.expMs <= nowMs) return { ok: false, error: "Gmail authorization expired. Please reconnect with Google." }
  if (
    d.userId !== expected.userId || d.botId !== expected.botId
    || d.triggerId !== expected.triggerId || d.accountEmail !== expected.accountEmail
  ) return { ok: false, error: "Gmail authorization does not match this trigger." }
  if (!(await checkRateLimit(env, "email:oauthJti", d.jti)).allowed) {
    return { ok: false, error: "Gmail authorization was already used. Please reconnect with Google." }
  }
  const { refreshToken, accessToken, expiresAtMs, scopes, accountEmail } = d
  return { ok: true, accountEmail, oauth: { refreshToken, accessToken, expiresAtMs, scopes } }
}

export function createEmailOAuthRoutes(opts?: { urls?: GmailOAuthUrls }) {
  const authBase = opts?.urls?.authUrl?.trim() || "https://accounts.google.com/o/oauth2/v2/auth"
  const tokenUrl = opts?.urls?.tokenUrl?.trim() || "https://oauth2.googleapis.com/token"
  const apiBase = (opts?.urls?.apiBase?.trim() || "https://gmail.googleapis.com").replace(/\/+$/, "")

  return new Hono<AppEnv>()
    .get("/start", async (c) => {
      const returnTo = sanitizeRelativeReturnTo(c.req.query("returnTo"))
      const errTo = (code: string) => redirectNoStore(`${returnTo}#gmail_oauth_error=${code}`)
      const auth = await authenticateHumanRequest(c.req.raw, c.env)
      if (!auth.ok) return auth.response.status === 400 ? auth.response : errTo("auth_required")
      const userId = auth.auth.userId
      if (!(await checkRateLimit(c.env, "email:oauthStart", userId)).allowed) {
        return errTo("rate_limited")
      }
      const creds = resolveClientCreds(c.env)
      if (!creds) return errTo("not_configured")
      const [botId, webhookId] = [c.req.query("botId")?.trim() ?? "", c.req.query("webhookId")?.trim() ?? ""]
      const intent = EmailGoogleAuthIntentSchema.safeParse(c.req.query("intent") ?? "connect")
      if (!botId || !webhookId || !intent.success) {
        return errTo("invalid_request")
      }
      const owned = await verifyOwnedGmailTrigger(getDb(c.env.DB), {
        userId, botId, triggerId: webhookId, activeOnly: true,
      })
      if (owned !== "ok") {
        return errTo(owned === "bot_missing" ? "bot_not_found" : "trigger_not_found")
      }
      const base = originOf(c.env, c.req.url)
      const nonce = randHex16()
      const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
      const codeChallenge = await createPkceChallenge(codeVerifier)
      const state = await encryptBotWebhookSecret(c.env, JSON.stringify({
        userId, botId, webhookId, intent: intent.data, returnTo, nonce, codeVerifier, expMs: Date.now() + 600_000,
      }), "gmail-oauth:state:v1")
      const authUrl = new URL(authBase)
      authUrl.search = new URLSearchParams({
        client_id: creds.clientId, redirect_uri: `${base}${CALLBACK_PATH}`, response_type: "code",
        scope: GMAIL_OAUTH_SCOPES.join(" "), access_type: "offline", prompt: "consent",
        include_granted_scopes: "false", code_challenge: codeChallenge, code_challenge_method: "S256", state,
      }).toString()
      return redirectNoStore(authUrl.toString(), bindCookie(nonce, base.startsWith("https://"), 600))
    })
    .get("/callback", async (c) => {
      const base = originOf(c.env, c.req.url)
      const clearCookie = bindCookie("", base.startsWith("https://"), 0)
      const errTo = (path: string, code: string) => redirectNoStore(`${path}#gmail_oauth_error=${code}`, clearCookie)
      const auth = await authenticateHumanRequest(c.req.raw, c.env)
      if (!auth.ok) return auth.response.status === 400 ? auth.response : errTo(DEFAULT_RETURN_TO, "auth_required")
      const userId = auth.auth.userId
      if (!(await checkRateLimit(c.env, "email:oauthCallback", userId)).allowed) {
        return errTo(DEFAULT_RETURN_TO, "rate_limited")
      }
      const creds = resolveClientCreds(c.env)
      if (!creds) return errTo(DEFAULT_RETURN_TO, "not_configured")

      const state = await decryptSchema(c.env, c.req.query("state") ?? "", StateSchema, "gmail-oauth:state:v1")
      const bindNonce = getCookie(c, BIND_COOKIE) ?? ""
      if (
        !state || state.expMs <= Date.now() || state.userId !== userId
        || !bindNonce || !constantTimeStringEqual(bindNonce, state.nonce)
      ) return errTo(DEFAULT_RETURN_TO, "invalid_state")

      if (c.req.query("error")) return errTo(state.returnTo, "cancelled")
      const code = c.req.query("code")?.trim()
      if (!code) return errTo(state.returnTo, "missing_code")

      const owned = await verifyOwnedGmailTrigger(getDb(c.env.DB), {
        userId, botId: state.botId, triggerId: state.webhookId, activeOnly: true,
      })
      if (owned !== "ok") {
        return errTo(state.returnTo, owned === "bot_missing" ? "bot_not_found" : "trigger_not_found")
      }

      const tokenRes = await postGoogleToken(tokenUrl, {
        code, code_verifier: state.codeVerifier, client_id: creds.clientId, client_secret: creds.clientSecret,
        redirect_uri: `${base}${CALLBACK_PATH}`, grant_type: "authorization_code",
      })
      const accessToken = nonEmptyStr(tokenRes?.body.access_token)
      const refreshToken = nonEmptyStr(tokenRes?.body.refresh_token)
      if (!tokenRes?.ok || !accessToken || !refreshToken) return errTo(state.returnTo, "token_exchange_failed")

      const scopes = nonEmptyStr(tokenRes.body.scope).split(/\s+/).filter(Boolean).slice(0, 16)
      if (!GMAIL_OAUTH_SCOPES.every((s) => scopes.includes(s))) return errTo(state.returnTo, "missing_scopes")

      const profileRes = await fetch(`${apiBase}/gmail/v1/users/me/profile`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: "manual", signal: AbortSignal.timeout(15_000),
      }).catch(() => null)
      const profile = profileRes?.ok ? await readGoogleObj(profileRes) : null
      const email = StrictEmailAddressSchema.safeParse(profile?.emailAddress)
      if (!email.success) return errTo(state.returnTo, "profile_failed")

      const nowMs = Date.now()
      const handoffToken = await encryptBotWebhookSecret(c.env, JSON.stringify({
        jti: randHex16(), userId, botId: state.botId, triggerId: state.webhookId,
        accountEmail: email.data, refreshToken, accessToken,
        expiresAtMs: nowMs + tokenRes.expiresInSec * 1000, scopes, expMs: nowMs + 60_000,
      }), "gmail-oauth:handoff:v1")
      const frag = encodeURIComponent(JSON.stringify({
        handoffToken, botId: state.botId, webhookId: state.webhookId, intent: state.intent, accountEmail: email.data,
      }))
      return redirectNoStore(`${state.returnTo}#gmail_oauth=${frag}`, clearCookie)
    })
    .post("/refresh", requireDaemonAuth(), async (c) => {
      const daemon = c.get("daemonAuth")!
      if (!(await checkRateLimit(c.env, "email:oauthRefresh", daemon.machineId)).allowed) {
        return failJson("rate_limited", "Too many refresh requests.", 429)
      }
      const creds = resolveClientCreds(c.env)
      if (!creds) return failJson("unsupported", "Google Gmail OAuth is not configured.", 503)

      const bounded = await readBoundedJsonRequest(c.req.raw, 4 * 1024)
      const parsed = bounded.ok ? RefreshBodySchema.safeParse(bounded.value) : null
      if (!bounded.ok || !parsed?.success) {
        return failJson(
          "invalid_request",
          "Invalid refresh parameters.",
          !bounded.ok && bounded.reason === "oversized" ? 413 : 400,
        )
      }
      const owned = await verifyOwnedGmailTrigger(getPrimaryDb(c.env.DB), {
        userId: daemon.userId, botId: parsed.data.botId, triggerId: parsed.data.triggerId,
        machineId: daemon.machineId, activeOnly: true,
      })
      if (owned !== "ok") return failJson("forbidden", "Active Gmail trigger not bound to this machine.", 403)

      const res = await postGoogleToken(tokenUrl, {
        client_id: creds.clientId, client_secret: creds.clientSecret,
        refresh_token: parsed.data.refreshToken, grant_type: "refresh_token",
      })
      if (!res) return failJson("connection_failed", "Couldn't reach Google token service.", 502)
      if (!res.ok) {
        const expired = res.body.error === "invalid_grant" || res.status === 401
        return expired
          ? failJson("token_expired", "Gmail sign-in expired. Please reconnect with Google.", 401)
          : failJson("connection_failed", "Couldn't refresh Gmail token.", 502)
      }
      const accessToken = nonEmptyStr(res.body.access_token)
      if (!accessToken) return failJson("connection_failed", "Invalid Google token response.", 502)
      return noStoreJson({ ok: true, accessToken, expiresAtMs: Date.now() + res.expiresInSec * 1000 })
    })
}

export const emailOAuthRoutes = createEmailOAuthRoutes()

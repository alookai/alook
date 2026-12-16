import { createLogger, DEV_EMAIL_WORKER_URL, RATE_LIMITS, resolveMode } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { checkRateLimit, type ApiRateLimitEnv } from "./rate-limit"
import type { ApiFetcherLike } from "./ws-do-client"

const log = createLogger({ service: "api-account-deletion-challenge" })

const ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS = 300
const ACCOUNT_DELETION_OTP_MAX_ATTEMPTS = 3
const DEFAULT_OTP_RATE_LIMIT_MAX = RATE_LIMITS["auth:accountDeletionOtp"].max
const DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC = Math.round(
  RATE_LIMITS["auth:accountDeletionOtp"].windowMs / 1000,
)

type RandomValues = (array: Uint32Array) => Uint32Array

export interface ApiDeletionChallengeEnv extends ApiRateLimitEnv {
  EMAIL_WORKER?: ApiFetcherLike
  DEV_EMAIL_WORKER_URL?: string
  NODE_ENV?: string
  AUTH_OTP_RATE_LIMIT_MAX?: string
  AUTH_OTP_RATE_LIMIT_WINDOW_SEC?: string
}

export type ApiVerifiedDeletionChallenge = queries.accountDeletion.DeletionChallenge

export type ApiSendDeletionCodeResult =
  | { kind: "sent"; expiresIn: number; resendAfter: number }
  | { kind: "rate_limited"; retryAfter: number }
  | { kind: "send_failed" }

export type ApiVerifyDeletionCodeResult =
  | { kind: "verified"; challenge: ApiVerifiedDeletionChallenge }
  | { kind: "invalid" }
  | { kind: "expired" }
  | { kind: "too_many_attempts" }

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function getAuthOtpRateLimitPolicy(env: {
  AUTH_OTP_RATE_LIMIT_MAX?: string
  AUTH_OTP_RATE_LIMIT_WINDOW_SEC?: string
}): { max: number; windowMs: number } {
  return {
    max: parsePositiveInt(env.AUTH_OTP_RATE_LIMIT_MAX, DEFAULT_OTP_RATE_LIMIT_MAX),
    windowMs:
      parsePositiveInt(env.AUTH_OTP_RATE_LIMIT_WINDOW_SEC, DEFAULT_OTP_RATE_LIMIT_WINDOW_SEC)
      * 1000,
  }
}

function renderAccountDeletionOtpEmail(otp: string): string {
  const heading = "Delete your Alook account"
  const description = "Enter this code in User Settings to permanently delete your account."
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${heading}</title>
</head>
<body style="margin:0;padding:0;background-color:#f5f3f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f5f3f0;padding:40px 20px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background-color:#ffffff;border-radius:8px;padding:40px 36px;box-shadow:0 1px 3px rgba(0,0,0,0.06);">
<tr><td>
  <p style="margin:0 0 8px;font-size:14px;font-weight:600;color:#8c7e6f;letter-spacing:0.04em;text-transform:uppercase;">Alook</p>
  <h1 style="margin:0 0 12px;font-size:22px;font-weight:600;color:#2c2825;line-height:1.3;">${heading}</h1>
  <p style="margin:0 0 28px;font-size:15px;color:#6b6057;line-height:1.5;">${description}</p>
  <div style="background-color:#faf8f6;border:1px solid #ebe7e2;border-radius:6px;padding:20px;text-align:center;margin:0 0 28px;">
    <span style="font-size:32px;font-weight:700;letter-spacing:0.2em;color:#2c2825;font-family:'SF Mono',SFMono-Regular,Consolas,'Liberation Mono',Menlo,Courier,monospace;">${otp}</span>
  </div>
  <p style="margin:0;font-size:13px;color:#9b9189;line-height:1.5;">This code expires in 5 minutes. If you didn't request this, you can safely ignore this email.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`
}

export async function sendAccountDeletionOtpEmail(
  env: ApiDeletionChallengeEnv,
  input: { email: string; otp: string },
): Promise<void> {
  const fetchOptions: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      to: input.email,
      subject: "Your Alook account deletion code",
      html: renderAccountDeletionOtpEmail(input.otp),
    }),
  }
  const devUrl = env.DEV_EMAIL_WORKER_URL || DEV_EMAIL_WORKER_URL
  let response: Response
  if (env.EMAIL_WORKER) {
    try {
      response = await env.EMAIL_WORKER.fetch("http://internal/send/otp", fetchOptions)
    } catch {
      response = await fetch(`${devUrl}/send/otp`, fetchOptions)
    }
  } else if (resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV }) !== "production") {
    response = await fetch(`${devUrl}/send/otp`, fetchOptions)
  } else {
    throw new Error("EMAIL_WORKER binding is unavailable")
  }
  if (!response.ok) {
    const errorBody = await response.text()
    log.error("account_deletion_otp_email_failed", { status: response.status })
    throw new Error(`EMAIL_WORKER /send/otp failed: ${response.status} ${errorBody}`)
  }
  await response.body?.cancel().catch(() => undefined)
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function deletionChallengeIdentifier(userId: string, email: string): string {
  return `account-deletion-otp:${userId}:${normalizeEmail(email)}`
}

export async function deletionChallengeId(identifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identifier))
  return `account-deletion:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
}

export function generateDeletionOtp(
  getRandomValues: RandomValues = crypto.getRandomValues.bind(crypto),
): string {
  const sample = new Uint32Array(1)
  const maximum = 0x1_0000_0000 - (0x1_0000_0000 % 1_000_000)
  do getRandomValues(sample)
  while (sample[0]! >= maximum)
  return String(sample[0]! % 1_000_000).padStart(6, "0")
}

function encodeChallengeValue(otp: string, attempts: number): string {
  return `${otp}:${attempts}`
}

function parseChallengeValue(value: string): { otp: string; attempts: number } | null {
  const match = /^(\d{6}):(\d+)$/u.exec(value)
  if (!match) return null
  const attempts = Number.parseInt(match[2]!, 10)
  return Number.isSafeInteger(attempts) && attempts >= 0 ? { otp: match[1]!, attempts } : null
}

async function equalOtp(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ])
  const left = new Uint8Array(providedHash)
  const right = new Uint8Array(expectedHash)
  let difference = 0
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!
  return difference === 0
}

async function challengeKey(userId: string, email: string) {
  const identifier = deletionChallengeIdentifier(userId, email)
  return { id: await deletionChallengeId(identifier), identifier }
}

export async function sendDeletionCode(
  db: Database,
  env: ApiDeletionChallengeEnv,
  input: { userId: string; email: string; now?: Date },
): Promise<ApiSendDeletionCodeResult> {
  const email = normalizeEmail(input.email)
  const policy = getAuthOtpRateLimitPolicy(env)
  const rate = await checkRateLimit(env, "auth:accountDeletionOtp", email, policy)
  if (!rate.allowed) return { kind: "rate_limited", retryAfter: rate.retryAfterSec }

  const otp = generateDeletionOtp()
  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS * 1000)
  const key = await challengeKey(input.userId, email)
  const challenge = await queries.accountDeletion.upsertDeletionChallenge(db, {
    ...key,
    value: encodeChallengeValue(otp, 0),
    expiresAt: expiresAt.toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  })

  try {
    await sendAccountDeletionOtpEmail(env, { email, otp })
  } catch {
    await queries.accountDeletion.deleteDeletionChallengeIfMatches(db, challenge)
    return { kind: "send_failed" }
  }

  return {
    kind: "sent",
    expiresIn: ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS,
    resendAfter: Math.round(policy.windowMs / 1000),
  }
}

export async function verifyDeletionCode(
  db: Database,
  input: { userId: string; email: string; otp: string; now?: Date },
): Promise<ApiVerifyDeletionCodeResult> {
  const key = await challengeKey(input.userId, input.email)
  const challenge = await queries.accountDeletion.takeDeletionChallenge(db, key)
  if (!challenge) return { kind: "invalid" }

  const parsed = parseChallengeValue(challenge.value)
  if (!parsed) return { kind: "invalid" }
  const now = input.now ?? new Date()
  if (Date.parse(challenge.expiresAt) <= now.getTime()) return { kind: "expired" }
  if (parsed.attempts >= ACCOUNT_DELETION_OTP_MAX_ATTEMPTS) return { kind: "too_many_attempts" }
  if (await equalOtp(input.otp, parsed.otp)) return { kind: "verified", challenge }

  const attempts = parsed.attempts + 1
  if (attempts >= ACCOUNT_DELETION_OTP_MAX_ATTEMPTS) return { kind: "too_many_attempts" }
  await queries.accountDeletion.restoreDeletionChallenge(db, {
    ...challenge,
    value: encodeChallengeValue(parsed.otp, attempts),
    updatedAt: now.toISOString(),
  })
  return { kind: "invalid" }
}

export async function restoreVerifiedDeletionCode(
  db: Database,
  challenge: ApiVerifiedDeletionChallenge,
): Promise<void> {
  await queries.accountDeletion.restoreDeletionChallenge(db, challenge)
}

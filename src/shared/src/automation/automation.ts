import { z } from "zod"
import { MAX_MESSAGE_CONTENT_LENGTH } from "../constants/community"
import { parseNameAndTag } from "../lib/discriminator"
import { parseRef } from "../community/cli-contract"
import { fromBase64Url, toBase64Url } from "../lib/base64url"

export const AUTOMATION_PERMISSION_LIMITS = { hour: 64, day: 1536 } as const

export const AUTOMATION_WRITE_PERMISSIONS = ["bot.create", "server.create", "server.invite", "message.send"] as const
export const AUTOMATION_READ_PERMISSIONS = ["machine.read", "friend.read", "server.read"] as const
export const AUTOMATION_SDK_PERMISSIONS = ["sdk.read", "sdk.write"] as const
export class OnboardingSdkPermissionError extends Error {
  constructor() {
    super("Onboarding access codes cannot include SDK permissions")
  }
}
export const AutomationPermissionSchema = z.enum([
  ...AUTOMATION_WRITE_PERMISSIONS,
  ...AUTOMATION_READ_PERMISSIONS,
  ...AUTOMATION_SDK_PERMISSIONS,
])
export const AutomationExpirySchema = z.enum(["1h", "24h", "7d", "30d", "forever"])
export const AutomationPermissionPolicySchema = z.strictObject({
  permission: AutomationPermissionSchema,
  limit: z.number().int().positive(),
  period: z.enum(["hour", "day"]),
}).refine((value) => value.limit <= AUTOMATION_PERMISSION_LIMITS[value.period], {
  error: `Limit cannot exceed ${AUTOMATION_PERMISSION_LIMITS.hour}/hour or ${AUTOMATION_PERMISSION_LIMITS.day}/day`, path: ["limit"],
})
const permissions = z.array(AutomationPermissionPolicySchema).min(1).max(AutomationPermissionSchema.options.length)
  .refine((values) => new Set(values.map((value) => value.permission)).size === values.length, "Duplicate permission")
export const AutomationAccessCodeCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  expiresIn: AutomationExpirySchema.default("24h"),
  permissions,
  purpose: z.literal("onboarding").optional(),
}).refine(
  (value) => value.purpose !== "onboarding" || !value.permissions.some((item) => item.permission.startsWith("sdk.")),
  { error: "Onboarding access codes cannot include SDK permissions", path: ["permissions"] },
)
export const AutomationAccessCodeUpdateSchema = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  expiresIn: AutomationExpirySchema.optional(),
  permissions: permissions.optional(),
}).refine((value) => Object.keys(value).length > 0, "Provide at least one change")

export type AutomationPermission = z.infer<typeof AutomationPermissionSchema>
export type AutomationPermissionPolicy = z.infer<typeof AutomationPermissionPolicySchema>
export type AutomationExpiry = z.infer<typeof AutomationExpirySchema>
export type AutomationAccessCodeCreate = z.infer<typeof AutomationAccessCodeCreateSchema>
export type AutomationAccessCodeUpdate = z.infer<typeof AutomationAccessCodeUpdateSchema>
export interface AutomationAccessCode {
  id: string
  purpose?: "onboarding" | null
  name: string
  createdAt: string
  expiresAt: string | null
  permissions: AutomationPermissionPolicy[]
}
export interface AutomationAccessCodeListResponse { accessCodes: AutomationAccessCode[] }
export interface AutomationAccessCodeCreateResponse { accessCode: AutomationAccessCode; secret: string }
export interface AutomationAccessCodeUpdateResponse { accessCode: AutomationAccessCode }

export function automationExpiresAt(expiry: AutomationExpiry, now = Date.now()): string | null {
  const hours = { "1h": 1, "24h": 24, "7d": 168, "30d": 720, forever: null }[expiry]
  return hours === null ? null : new Date(now + hours * 3_600_000).toISOString()
}

export const AutomationMessageSendSchema = z.strictObject({
  target: z.string().min(1).max(1024).refine((value) => { try { parseRef(value); return true } catch { return false } }, "Use a channel or DM ref"),
  as: z.string().max(128).refine((value) => value === "me" || value.startsWith("@") && Boolean(parseNameAndTag(value.slice(1))), "Use me or @name#NNNN"),
  content: z.string().max(MAX_MESSAGE_CONTENT_LENGTH).refine((value) => value.trim().length > 0, "Message content is required"),
  nonce: z.string().min(1).max(128).refine((value) => !value.trim().toLowerCase().startsWith("srv:"), "Nonce prefix 'srv:' is reserved"),
})

export const AutomationMessageSentSchema = z.object({
  state: z.literal("sent"),
  seq: z.string().regex(/^#[1-9]\d*$/),
  deduped: z.boolean(),
  threadId: z.string().optional(),
})

export const SDK_WS_TICKET_PREFIX = "wst1."
export const SDK_WS_SESSION_PREFIX = "aac:"
export const SDK_WS_TICKET_TTL_SEC = 60

const SDK_WS_TICKET_RE = /^wst1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/
const SDK_WS_TICKET_DOMAIN = "alook-sdk-ws-ticket-v1:"
const SdkWsTicketPayloadSchema = z.strictObject({
  u: z.string().min(1).max(128),
  c: z.string().min(1).max(128),
  w: z.union([z.literal(0), z.literal(1)]),
  e: z.number().int(),
})

async function importSdkWsTicketKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${SDK_WS_TICKET_DOMAIN}${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
}

export async function signSdkWsTicket(
  claims: { userId: string; codeId: string; canWrite: boolean },
  secret: string | undefined,
  nowMs = Date.now(),
): Promise<string | null> {
  const keySecret = secret?.trim()
  if (!keySecret || !claims.userId || !claims.codeId) return null
  const encoder = new TextEncoder()
  const payload = {
    u: claims.userId,
    c: claims.codeId,
    w: claims.canWrite ? 1 : 0,
    e: Math.floor(nowMs / 1000) + SDK_WS_TICKET_TTL_SEC,
  }
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)))
  const signingInput = `${SDK_WS_TICKET_PREFIX}${payloadB64}`
  const sig = await crypto.subtle.sign("HMAC", await importSdkWsTicketKey(keySecret), encoder.encode(signingInput))
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`
}

export async function verifySdkWsTicket(
  token: string,
  secret: string | undefined,
  nowMs = Date.now(),
): Promise<{ userId: string; codeId: string; canWrite: boolean } | null> {
  const keySecret = secret?.trim()
  const match = keySecret ? SDK_WS_TICKET_RE.exec(token) : null
  if (!match) return null
  const [, payloadB64, sigB64] = match
  const sigBytes = fromBase64Url(sigB64!)
  const payloadBytes = sigBytes ? fromBase64Url(payloadB64!) : null
  if (!sigBytes || !payloadBytes) return null
  const ok = await crypto.subtle.verify(
    "HMAC",
    await importSdkWsTicketKey(keySecret!),
    sigBytes,
    new TextEncoder().encode(`${SDK_WS_TICKET_PREFIX}${payloadB64!}`),
  )
  if (!ok) return null
  let rawPayload: unknown
  try {
    rawPayload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes))
  } catch {
    return null
  }
  const parsed = SdkWsTicketPayloadSchema.safeParse(rawPayload)
  const nowSec = Math.floor(nowMs / 1000)
  if (!parsed.success || parsed.data.e <= nowSec || parsed.data.e > nowSec + SDK_WS_TICKET_TTL_SEC + 5) return null
  return { userId: parsed.data.u, codeId: parsed.data.c, canWrite: parsed.data.w === 1 }
}

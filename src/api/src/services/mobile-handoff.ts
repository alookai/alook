import {
  MOBILE_HANDOFF_LANDING_PATH,
  type MobileHandoffDeviceHint,
  type MobileHandoffPublicStatus,
} from "@alook/shared"
import { bytesToHex } from "./bot-webhook-crypto"
import { bytesToBase64Url } from "./native-oauth"

const CODE_HMAC_DOMAIN = "mobile-handoff-code:v1:"
const OTT_KEY_DOMAIN = "mobile-handoff-ott:v1"
const OTT_CIPHERTEXT_PREFIX = "v1"
const OTT_IV_BYTES = 12
const SIX_DIGIT_SPACE = 1_000_000
const SIX_DIGIT_REJECTION_LIMIT = 4_294_000_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/")
  const remainder = normalized.length % 4
  if (remainder === 1) return null
  const padded = remainder === 0 ? normalized : normalized + "=".repeat(4 - remainder)
  const bin = atob(padded)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

async function hmacSha256Raw(secret: string, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return crypto.subtle.sign("HMAC", key, encoder.encode(message))
}

async function deriveOttAesKey(secret: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const rawKey = await hmacSha256Raw(secret, OTT_KEY_DOMAIN)
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [usage])
}

export function generateMobileHandoffSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

export function generateSixDigitCode(): string {
  const buf = new Uint32Array(1)
  while (true) {
    crypto.getRandomValues(buf)
    const sample = buf[0]!
    if (sample < SIX_DIGIT_REJECTION_LIMIT) {
      return String(sample % SIX_DIGIT_SPACE).padStart(6, "0")
    }
  }
}

export async function hashMobileHandoffCode(code: string, secret: string): Promise<string> {
  return bytesToHex(new Uint8Array(await hmacSha256Raw(secret, `${CODE_HMAC_DOMAIN}${code}`)))
}

export function buildMobileHandoffOttAad(
  sessionId: string,
  userId: string,
  claimChallenge: string,
): string {
  return `${sessionId}:${userId}:${claimChallenge}`
}

export async function encryptMobileHandoffOtt(
  ott: string,
  secret: string,
  aad: string,
): Promise<string> {
  const key = await deriveOttAesKey(secret, "encrypt")
  const iv = new Uint8Array(OTT_IV_BYTES)
  crypto.getRandomValues(iv)
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(ott),
  )
  return `${OTT_CIPHERTEXT_PREFIX}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`
}

export async function decryptMobileHandoffOtt(
  encoded: string,
  secret: string,
  aad: string,
): Promise<string | null> {
  const parts = encoded.split(".")
  if (parts.length !== 3 || parts[0] !== OTT_CIPHERTEXT_PREFIX) return null
  const iv = base64UrlToBytes(parts[1]!)
  const ciphertext = base64UrlToBytes(parts[2]!)
  if (!iv || iv.byteLength !== OTT_IV_BYTES || !ciphertext || ciphertext.byteLength < 17) {
    return null
  }
  try {
    const key = await deriveOttAesKey(secret, "decrypt")
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
      key,
      ciphertext,
    )
    return decoder.decode(plaintext)
  } catch {
    return null
  }
}

export function deriveCoarseDeviceHint(userAgent: string | null): MobileHandoffDeviceHint {
  if (!userAgent) return "Mobile device"
  const ua = userAgent.slice(0, 256)
  if (/\biPad\b/i.test(ua)) return "iPad"
  if (/\b(?:iPhone|iPod)\b/i.test(ua)) return "iPhone"
  if (/\bAndroid\b/i.test(ua)) {
    return /\bMobile\b/i.test(ua) ? "Android phone" : "Android tablet"
  }
  if (/\b(?:Mobile|Safari|Chrome|Firefox)\b/i.test(ua)) return "Mobile browser"
  return "Mobile device"
}

export function buildMobileHandoffQrUrl(baseUrl: string, qrToken: string): string {
  const url = new URL(MOBILE_HANDOFF_LANDING_PATH, baseUrl)
  url.hash = `t=${qrToken}`
  return url.toString()
}

export function computeEffectiveHandoffStatus(
  row: {
    status: Exclude<MobileHandoffPublicStatus, "expired">
    expiresAt: number
    confirmExpiresAt: number | null
  },
  now = Date.now(),
): MobileHandoffPublicStatus {
  if (row.status === "pending") {
    return row.expiresAt <= now ? "expired" : "pending"
  }
  if (row.status === "scanned" || row.status === "approved" || row.status === "exchanging") {
    return (row.confirmExpiresAt ?? row.expiresAt) <= now ? "expired" : row.status
  }
  return row.status
}

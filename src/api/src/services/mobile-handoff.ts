import {
  computeEffectiveQrAuthStatus,
  type MobileHandoffDeviceHint,
  type MobileHandoffPublicStatus,
} from "@alook/shared"
import { bytesToHex } from "./bot-webhook-crypto"
import {
  buildCrossDeviceQrUrl,
  decryptQrAuthOtt,
  encryptQrAuthOtt,
  generateQrAuthSecret,
  hmacSha256Raw,
  MOBILE_HANDOFF_OTT_DOMAIN,
} from "./cross-device-qr-auth"

const CODE_HMAC_DOMAIN = "mobile-handoff-code:v1:"
const SIX_DIGIT_SPACE = 1_000_000
const SIX_DIGIT_REJECTION_LIMIT = 4_294_000_000

export function generateMobileHandoffSecret(): string {
  return generateQrAuthSecret()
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
  return encryptQrAuthOtt(ott, secret, MOBILE_HANDOFF_OTT_DOMAIN, aad)
}

export async function decryptMobileHandoffOtt(
  encoded: string,
  secret: string,
  aad: string,
): Promise<string | null> {
  return decryptQrAuthOtt(encoded, secret, MOBILE_HANDOFF_OTT_DOMAIN, aad)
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
  return buildCrossDeviceQrUrl(baseUrl, qrToken)
}

export function computeEffectiveHandoffStatus(
  row: {
    status: Exclude<MobileHandoffPublicStatus, "expired">
    expiresAt: number
    confirmExpiresAt: number | null
  },
  now = Date.now(),
): MobileHandoffPublicStatus {
  return computeEffectiveQrAuthStatus(row, now)
}

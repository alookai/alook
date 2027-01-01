import {
  CROSS_DEVICE_QR_LANDING_PATH,
  QR_SIGNIN_NUMBER_MATCH_CHOICE_COUNT,
  QR_SIGNIN_TOKEN_PREFIX,
  type QrSigninClientType,
  type QrSigninDeviceHint,
  type QrSigninGeoFingerprint,
} from "@alook/shared/cross-device-qr-auth-values"
import { getAuth, runWithAuthExecutionContext } from "./better-auth"
import { bytesToBase64Url, sha256Hex } from "./native-oauth"
import type { ApiEnv } from "../types"

export const MOBILE_HANDOFF_OTT_DOMAIN = "mobile-handoff-ott:v1"
export const QR_SIGNIN_OTT_DOMAIN = "qr-signin-ott:v1"

const OTT_CIPHERTEXT_PREFIX = "v1"
const OTT_IV_BYTES = 12
const ISO_COUNTRY_RE = /^[A-Z]{2}$/
const MAX_LOCATION_HINT_LENGTH = 64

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

export async function hmacSha256Raw(secret: string, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return crypto.subtle.sign("HMAC", key, encoder.encode(message))
}

async function deriveOttAesKey(
  secret: string,
  domain: string,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const rawKey = await hmacSha256Raw(secret, domain)
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [usage])
}

export function generateQrAuthSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

export function generateQrSigninToken(): string {
  return `${QR_SIGNIN_TOKEN_PREFIX}${generateQrAuthSecret()}`
}

export function buildCrossDeviceQrUrl(baseUrl: string, qrToken: string): string {
  const url = new URL(CROSS_DEVICE_QR_LANDING_PATH, baseUrl)
  url.hash = `t=${qrToken}`
  return url.toString()
}

export function buildQrSigninOttAad(
  sessionId: string,
  userId: string,
  pkceChallenge: string,
): string {
  return `qr:${sessionId}:${userId}:${pkceChallenge}`
}

export async function encryptQrAuthOtt(
  ott: string,
  secret: string,
  domain: string,
  aad: string,
): Promise<string> {
  const key = await deriveOttAesKey(secret, domain, "encrypt")
  const iv = new Uint8Array(OTT_IV_BYTES)
  crypto.getRandomValues(iv)
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(ott),
  )
  return `${OTT_CIPHERTEXT_PREFIX}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`
}

export async function decryptQrAuthOtt(
  encoded: string,
  secret: string,
  domain: string,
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
    const key = await deriveOttAesKey(secret, domain, "decrypt")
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

export async function issueSealedOneTimeToken(input: {
  env: ApiEnv
  executionCtx: Parameters<typeof runWithAuthExecutionContext>[0]
  headers: Headers
  secret: string
  domain: string
  aad: string
}): Promise<{ ottCiphertext: string; ottHash: string } | null> {
  let ott: string
  try {
    const generated = await runWithAuthExecutionContext(input.executionCtx, () =>
      getAuth(input.env).api.generateOneTimeToken({ headers: input.headers, returnHeaders: true }),
    )
    ott = generated.response.token
  } catch {
    return null
  }
  const [ottCiphertext, ottHash] = await Promise.all([
    encryptQrAuthOtt(ott, input.secret, input.domain, input.aad),
    sha256Hex(ott),
  ])
  return { ottCiphertext, ottHash }
}

export async function verifyAndConsumeOneTimeToken(input: {
  env: ApiEnv
  executionCtx: Parameters<typeof runWithAuthExecutionContext>[0]
  ott: string
}): Promise<{ ok: true; headers: Headers; userId?: string } | { ok: false; error: unknown }> {
  try {
    const verified = await runWithAuthExecutionContext(input.executionCtx, () =>
      getAuth(input.env).api.verifyOneTimeToken({ body: { token: input.ott }, returnHeaders: true }),
    )
    const rawUserId = (verified.response as { user?: { id?: unknown } } | undefined)?.user?.id
    const userId = typeof rawUserId === "string" && rawUserId.trim() ? rawUserId.trim() : undefined
    return { ok: true, headers: verified.headers, ...(userId ? { userId } : {}) }
  } catch (error) {
    return { ok: false, error }
  }
}

function randomIntBelow(upperExclusive: number): number {
  const buf = new Uint32Array(1)
  const limit = Math.floor(0x1_0000_0000 / upperExclusive) * upperExclusive
  while (true) {
    crypto.getRandomValues(buf)
    const sample = buf[0]!
    if (sample < limit) return sample % upperExclusive
  }
}

export function generateTwoDigitChallenge(): string {
  return String(randomIntBelow(100)).padStart(2, "0")
}

export function buildNumberMatchChoices(challengeCode: string): [string, string, string] {
  const picked = new Set<string>([challengeCode])
  while (picked.size < QR_SIGNIN_NUMBER_MATCH_CHOICE_COUNT) {
    picked.add(generateTwoDigitChallenge())
  }
  const arr = [...picked]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomIntBelow(i + 1)
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return [arr[0]!, arr[1]!, arr[2]!]
}

function detectDesktopOs(ua: string): "macOS" | "Windows" | "Linux" | null {
  if (/\b(?:Macintosh|Mac OS X|macOS)\b/i.test(ua)) return "macOS"
  if (/\bWindows\b/i.test(ua)) return "Windows"
  if (/\bLinux\b/i.test(ua) && !/\bAndroid\b/i.test(ua)) return "Linux"
  return null
}

const BROWSER_DEVICE_HINTS: Record<
  "desktop" | "edge" | "firefox" | "chrome",
  Record<"macOS" | "Windows" | "Linux", QrSigninDeviceHint>
> = {
  desktop: {
    macOS: "Alook Desktop (macOS)",
    Windows: "Alook Desktop (Windows)",
    Linux: "Alook Desktop (Linux)",
  },
  edge: { macOS: "Edge (macOS)", Windows: "Edge (Windows)", Linux: "Edge (Linux)" },
  firefox: { macOS: "Firefox (macOS)", Windows: "Firefox (Windows)", Linux: "Firefox (Linux)" },
  chrome: { macOS: "Chrome (macOS)", Windows: "Chrome (Windows)", Linux: "Chrome (Linux)" },
}

export function deriveRequesterDeviceHint(
  userAgent: string | null,
  clientType: QrSigninClientType,
): QrSigninDeviceHint {
  const ua = (userAgent ?? "").slice(0, 256)
  const os = detectDesktopOs(ua)
  if (clientType === "desktop") return os ? BROWSER_DEVICE_HINTS.desktop[os] : "Alook Desktop"
  if (!os) return "Desktop browser"
  if (/\bEdg(?:e|A|iOS)?\//i.test(ua)) return BROWSER_DEVICE_HINTS.edge[os]
  if (/\bFirefox\//i.test(ua)) return BROWSER_DEVICE_HINTS.firefox[os]
  if (/\b(?:Chrome|Chromium|CriOS)\//i.test(ua)) return BROWSER_DEVICE_HINTS.chrome[os]
  if (/\bSafari\//i.test(ua) && os === "macOS") return "Safari (macOS)"
  return "Desktop browser"
}

export interface EdgeGeoContext {
  fingerprint: QrSigninGeoFingerprint
  locationHint: string | null
}

function sanitizeCityLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  let cleaned = ""
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    cleaned += code <= 0x1f || code === 0x7f ? " " : raw[i]!
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim()
  return normalized ? normalized.slice(0, MAX_LOCATION_HINT_LENGTH - 4) : null
}

export async function extractEdgeGeoContext(
  request: Pick<Request, "headers"> & { cf?: unknown },
): Promise<EdgeGeoContext> {
  const cf = request.cf && typeof request.cf === "object"
    ? (request.cf as { country?: unknown; city?: unknown; asn?: unknown })
    : undefined
  const rawCountry = typeof cf?.country === "string"
    ? cf.country.trim().toUpperCase()
    : request.headers.get("cf-ipcountry")?.trim().toUpperCase() ?? ""
  const country = ISO_COUNTRY_RE.test(rawCountry) ? rawCountry : null
  const cityLabel = sanitizeCityLabel(cf?.city)
  const rawAsn = typeof cf?.asn === "number" && Number.isFinite(cf.asn) && cf.asn > 0
    ? String(Math.trunc(cf.asn))
    : typeof cf?.asn === "string" && /^\d+$/.test(cf.asn.trim())
      ? cf.asn.trim()
      : null

  const [cityHash, asnHash] = await Promise.all([
    cityLabel ? sha256Hex(`city:${cityLabel.toLowerCase()}`) : Promise.resolve(null),
    rawAsn ? sha256Hex(`asn:${rawAsn}`) : Promise.resolve(null),
  ])
  const locationHint = cityLabel && country
    ? `${cityLabel}, ${country}`.slice(0, MAX_LOCATION_HINT_LENGTH)
    : country

  return {
    fingerprint: { country, cityHash, asnHash },
    locationHint,
  }
}

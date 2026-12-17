import { clampRateLimitWindowMs, RATE_LIMITS } from "@alook/shared"
import { sha256Hex } from "./native-oauth"

const DEFAULT_OTP_IP_RATE_LIMIT_MAX = RATE_LIMITS["auth:otpSendIp"].max
const DEFAULT_OTP_IP_RATE_LIMIT_WINDOW_SEC = Math.round(
  RATE_LIMITS["auth:otpSendIp"].windowMs / 1000,
)

const IPV4_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/
const IPV6_GROUP_PATTERN = /^[0-9a-f]{1,4}$/i

export function parseStrictPositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function getAuthOtpIpRateLimitPolicy(env: {
  AUTH_OTP_IP_RATE_LIMIT_MAX?: string
  AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC?: string
}): { max: number; windowMs: number } {
  const rawWindowSec = parseStrictPositiveInt(
    env.AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC,
    DEFAULT_OTP_IP_RATE_LIMIT_WINDOW_SEC,
  )
  return {
    max: parseStrictPositiveInt(env.AUTH_OTP_IP_RATE_LIMIT_MAX, DEFAULT_OTP_IP_RATE_LIMIT_MAX),
    windowMs: clampRateLimitWindowMs("auth:otpSendIp", rawWindowSec * 1000),
  }
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split(".")
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!IPV4_OCTET_PATTERN.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    octets.push(n)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(":")) return null
  let value = raw

  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":")
    if (lastColon === -1) return null
    const octets = parseIpv4Octets(value.slice(lastColon + 1))
    if (!octets) return null
    const high = ((octets[0] << 8) | octets[1]).toString(16)
    const low = ((octets[2] << 8) | octets[3]).toString(16)
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`
  }

  const doubleColonParts = value.split("::")
  if (doubleColonParts.length > 2) return null

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") return []
    const items = segment.split(":")
    const groups: number[] = []
    for (const item of items) {
      if (!IPV6_GROUP_PATTERN.test(item)) return null
      groups.push(Number.parseInt(item, 16))
    }
    return groups
  }

  let groups: number[]
  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0]!)
    const right = parseSegment(doubleColonParts[1]!)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...Array<number>(missing).fill(0), ...right]
  } else {
    const parsed = parseSegment(value)
    if (!parsed || parsed.length !== 8) return null
    groups = parsed
  }

  return groups.length === 8 ? groups : null
}

/**
 * Normalizes a client IP for rate-limit bucketing:
 * - IPv4 -> exact `/32` dotted decimal
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d` or hex `::ffff:xxxx:yyyy`) -> unwrapped IPv4 `/32`
 * - IPv6 -> canonical `/64` network prefix (first 4 zero-padded 16-bit groups)
 */
export function normalizeRateLimitClientIp(rawIp: string | null | undefined): string | null {
  if (!rawIp) return null
  let value = rawIp.trim()
  if (!value) return null

  const zoneIndex = value.indexOf("%")
  if (zoneIndex !== -1) {
    value = value.slice(0, zoneIndex)
  }
  if (value.startsWith("[")) {
    value = value.slice(1)
  }
  if (value.endsWith("]")) {
    value = value.slice(0, -1)
  }
  value = value.trim()
  if (!value) return null

  const ipv4 = parseIpv4Octets(value)
  if (ipv4) {
    return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.${ipv4[3]}`
  }

  const ipv6 = parseIpv6Groups(value)
  if (!ipv6) return null

  if (
    ipv6[0] === 0
    && ipv6[1] === 0
    && ipv6[2] === 0
    && ipv6[3] === 0
    && ipv6[4] === 0
    && ipv6[5] === 0xffff
  ) {
    const a = (ipv6[6]! >>> 8) & 0xff
    const b = ipv6[6]! & 0xff
    const c = (ipv6[7]! >>> 8) & 0xff
    const d = ipv6[7]! & 0xff
    return `${a}.${b}.${c}.${d}`
  }

  const prefix = ipv6
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, "0"))
    .join(":")
  return `${prefix}::/64`
}

export async function resolveAuthRateLimitIpKey(
  headers: Headers | undefined,
): Promise<string | null> {
  const normalized = normalizeRateLimitClientIp(headers?.get("cf-connecting-ip"))
  if (!normalized) return null
  return sha256Hex(normalized)
}

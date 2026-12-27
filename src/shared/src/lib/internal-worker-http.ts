import { WS_UPGRADE_AUTH_HEADER } from "../constants/community"
import { fromBase64Url, toBase64Url } from "./base64url"

export { WS_UPGRADE_AUTH_HEADER }
export const WS_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

const JSON_MEDIA_TYPE = "application/json"
const WS_UPGRADE_AUTH_DOMAIN = "ws-upgrade-auth:v1:"
const HMAC_ALG = { name: "HMAC", hash: "SHA-256" } as const
const encoder = new TextEncoder()

function importWsUpgradeKey(secret: string) {
  return crypto.subtle.importKey(
    "raw", encoder.encode(`${WS_UPGRADE_AUTH_DOMAIN}${secret}`), HMAC_ALG, false, ["sign", "verify"],
  )
}

function wsUpgradePayload(userId: string, contract: string, token: string): Uint8Array<ArrayBuffer> | null {
  if (!userId || !contract || !token) return null
  if (userId.includes("\0") || contract.includes("\0") || token.includes("\0")) return null
  return encoder.encode(`${userId}\0${contract}\0${token}`)
}

export async function signWsUpgradeAuth(
  userId: string, contract: string, token: string, secret: string | undefined,
): Promise<string | null> {
  const keySecret = secret?.trim()
  const payload = keySecret ? wsUpgradePayload(userId, contract, token) : null
  if (!keySecret || !payload) return null
  const sig = await crypto.subtle.sign(HMAC_ALG, await importWsUpgradeKey(keySecret), payload)
  return `${token}.${toBase64Url(new Uint8Array(sig))}`
}

export async function verifyWsUpgradeAuth(
  header: string | null | undefined, userId: string, contract: string, secret: string | undefined,
): Promise<string | null> {
  const keySecret = secret?.trim()
  const dot = header ? header.lastIndexOf(".") : -1
  if (!keySecret || !header || dot < 1) return null
  const token = header.slice(0, dot)
  const payload = wsUpgradePayload(userId, contract, token)
  const sig = payload ? fromBase64Url(header.slice(dot + 1)) : null
  if (!payload || !sig || sig.byteLength !== 32) return null
  const ok = await crypto.subtle.verify(HMAC_ALG, await importWsUpgradeKey(keySecret), sig, payload)
  return ok ? token : null
}

async function timingSafeEqualStrings(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ])
  const a = new Uint8Array(leftDigest)
  const b = new Uint8Array(rightDigest)
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!
  return diff === 0
}

export function isJsonContentType(contentType: string | null): boolean {
  return (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() === JSON_MEDIA_TYPE
}

export async function guardInternalWorkerHttpRequest(
  request: Request,
  options: {
    internalToken?: string
    requireJson?: boolean
    requireToken?: boolean
  } = {},
): Promise<Response | null> {
  if (request.headers.has("Origin")) {
    return new Response("Forbidden", { status: 403 })
  }
  const hasTokenOption = options.internalToken !== undefined
  const expectedToken = options.internalToken?.trim()
  if ((options.requireToken || hasTokenOption) && !expectedToken) {
    return new Response("Unauthorized", { status: 401 })
  }
  if (expectedToken) {
    const auth = request.headers.get("Authorization") ?? ""
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!provided || !(await timingSafeEqualStrings(provided, expectedToken))) {
      return new Response("Unauthorized", { status: 401 })
    }
  }
  if (options.requireJson && !isJsonContentType(request.headers.get("Content-Type"))) {
    return new Response("Unsupported Media Type", { status: 415 })
  }
  return null
}

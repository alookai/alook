import { fromBase64Url, toBase64Url } from "./base64url"

const JSON_MEDIA_TYPE = "application/json"
const WS_UPGRADE_AUTH_DOMAIN = "ws-upgrade-auth:v1:"
const HMAC_ALG = { name: "HMAC", hash: "SHA-256" } as const
const encoder = new TextEncoder()

export const WS_UPGRADE_SESSION_HEADER = "X-Alook-Ws-Session-Token"
export const WS_UPGRADE_AUTH_PROOF_HEADER = "X-Alook-Ws-Auth-Proof"
export const WS_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
export const WS_CONTRACT_PARAM_RE = /^\d{1,6}$/

export interface WsUpgradeAuthProofInput {
  readonly userId: string
  readonly sessionToken: string
  readonly communityContract: string
}

type HmacCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>

let cachedWsUpgradeSecret: string | undefined
let cachedWsUpgradeKey: HmacCryptoKey | undefined

async function getWsUpgradeHmacKey(secret: string): Promise<HmacCryptoKey> {
  if (cachedWsUpgradeSecret === secret && cachedWsUpgradeKey) return cachedWsUpgradeKey
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), HMAC_ALG, false, ["sign", "verify"])
  cachedWsUpgradeSecret = secret
  cachedWsUpgradeKey = key
  return key
}

function buildWsUpgradeAuthPayload(input: WsUpgradeAuthProofInput): Uint8Array<ArrayBuffer> | null {
  if (
    !input.userId
    || !input.sessionToken
    || !input.communityContract
    || input.userId.includes("\0")
    || input.sessionToken.includes("\0")
    || input.communityContract.includes("\0")
  ) {
    return null
  }
  return encoder.encode(`${WS_UPGRADE_AUTH_DOMAIN}${input.userId}\0${input.communityContract}\0${input.sessionToken}`)
}

export async function signWsUpgradeAuthProof(
  input: WsUpgradeAuthProofInput,
  secret: string | undefined,
): Promise<string | null> {
  const trimmedSecret = secret?.trim()
  const payload = buildWsUpgradeAuthPayload(input)
  if (!trimmedSecret || !payload) return null
  const key = await getWsUpgradeHmacKey(trimmedSecret)
  const sig = await crypto.subtle.sign(HMAC_ALG, key, payload)
  return toBase64Url(new Uint8Array(sig))
}

export async function verifyWsUpgradeAuthProof(
  proof: string | null | undefined,
  input: WsUpgradeAuthProofInput,
  secret: string | undefined,
): Promise<boolean> {
  const trimmedSecret = secret?.trim()
  const payload = buildWsUpgradeAuthPayload(input)
  if (!trimmedSecret || !payload || !proof) return false
  const sigBytes = fromBase64Url(proof)
  if (!sigBytes || sigBytes.byteLength !== 32) return false
  try {
    const key = await getWsUpgradeHmacKey(trimmedSecret)
    return await crypto.subtle.verify(HMAC_ALG, key, sigBytes, payload)
  } catch {
    return false
  }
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

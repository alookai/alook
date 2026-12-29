import { base64Url, pemToBytes, type PushProviderResult } from "./token-encoding"
import type { PushDismissPayload, PushNotificationPayload } from "../notification-payload"
import {
  PushProviderError,
  runPushProviderStage,
} from "./diagnostics"
import {
  createPemCredentialFingerprint,
  createSingleFlightTokenCache,
} from "./token-cache"

export { PushProviderError } from "./diagnostics"

interface ApnsConfig {
  teamId: string
  keyId: string
  privateKey: string
  topic: string
}

type ApnsTokenConfig = Pick<ApnsConfig, "teamId" | "keyId" | "privateKey">

const APNS_PROVIDER_TOKEN_REFRESH_INTERVAL_MS = 50 * 60 * 1000
const APNS_PROVIDER_TOKEN_EXPIRATION_INTERVAL_MS = 60 * 60 * 1000

export interface ApnsSendInput {
  providerToken: string
  providerEnvironment: "sandbox" | "production"
  payload: PushNotificationPayload
  config: ApnsConfig
}

interface ApnsDismissInput {
  providerToken: string
  providerEnvironment: "sandbox" | "production"
  collapseId: string
  payload: PushDismissPayload
  config: ApnsConfig
}


async function createApnsProviderToken(
  config: ApnsTokenConfig,
  now: number,
): Promise<string> {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: config.keyId }))
  const claims = base64Url(JSON.stringify({
    iss: config.teamId,
    iat: Math.floor(now / 1000),
  }))
  const signingInput = `${header}.${claims}`
  const key = await runPushProviderStage("apns", "key_import", async () => (
    crypto.subtle.importKey(
      "pkcs8",
      pemToBytes(config.privateKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    )
  ))
  const signature = await runPushProviderStage("apns", "sign", async () => (
    crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      new TextEncoder().encode(signingInput),
    )
  ))
  return `${signingInput}.${base64Url(signature)}`
}

async function createCredentialFingerprint(config: ApnsTokenConfig): Promise<string> {
  return createPemCredentialFingerprint("apns", [config.teamId, config.keyId], config.privateKey)
}

type ApnsProviderTokenDependencies = {
  createProviderToken: typeof createApnsProviderToken
  createFingerprint: typeof createCredentialFingerprint
  now: () => number
}

/**
 * Keep one entry per signing authority in the isolate. Valid or in-flight
 * entries are never evicted: APNs rejects tokens updated too frequently and
 * tokens older than one hour, so capacity pressure cannot override identity
 * or time ownership. Refreshing at 50 minutes leaves margin before expiry.
 */
export function createApnsProviderTokenProvider(
  overrides: Partial<ApnsProviderTokenDependencies> = {},
): (config: ApnsTokenConfig) => Promise<string> {
  return createSingleFlightTokenCache({
    createToken: overrides.createProviderToken ?? createApnsProviderToken,
    createFingerprint: overrides.createFingerprint ?? createCredentialFingerprint,
    now: overrides.now,
    resolveGrant: (token) => ({
      token,
      refreshIntervalMs: APNS_PROVIDER_TOKEN_REFRESH_INTERVAL_MS,
      expirationIntervalMs: APNS_PROVIDER_TOKEN_EXPIRATION_INTERVAL_MS,
    }),
  })
}

const getApnsProviderToken = createApnsProviderTokenProvider()

type ApnsDependencies = {
  fetch: typeof fetch
  getProviderToken: typeof getApnsProviderToken
}

const defaultDependencies: ApnsDependencies = {
  fetch: (...args) => fetch(...args),
  getProviderToken: getApnsProviderToken,
}

async function classifyApnsResponse(response: Response): Promise<PushProviderResult> {
  if (response.ok) return { outcome: "sent" }
  const body = await response.json().catch(() => null) as { reason?: unknown } | null
  const reason = typeof body?.reason === "string" ? body.reason : "unknown"
  if (
    response.status === 410
    || response.status === 414
    || ["BadDeviceToken", "BadPath", "DeviceTokenNotForTopic", "Unregistered"].includes(reason)
  ) {
    return { outcome: "invalid-token" }
  }
  throw new PushProviderError("apns", "provider_send", response.status, reason)
}

async function sendApnsRequest(
  input: {
    providerToken: string
    providerEnvironment: "sandbox" | "production"
    config: ApnsConfig
    headers: Record<string, string>
    body: Record<string, unknown>
  },
  dependencies: ApnsDependencies,
): Promise<PushProviderResult> {
  const authorization = await dependencies.getProviderToken(input.config)
  const host = input.providerEnvironment === "sandbox"
    ? "https://api.sandbox.push.apple.com"
    : "https://api.push.apple.com"
  const response = await runPushProviderStage("apns", "provider_send", async () => (
    dependencies.fetch(`${host}/3/device/${encodeURIComponent(input.providerToken)}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${authorization}`,
        "content-type": "application/json",
        "apns-topic": input.config.topic,
        ...input.headers,
      },
      body: JSON.stringify(input.body),
    })
  ))
  return classifyApnsResponse(response)
}

export async function sendApnsNotification(
  input: ApnsSendInput,
  dependencies: ApnsDependencies = defaultDependencies,
): Promise<PushProviderResult> {
  return sendApnsRequest({
    ...input,
    headers: {
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-id": input.payload.notificationId,
      "apns-collapse-id": input.payload.notificationId,
    },
    body: {
      aps: {
        alert: { title: input.payload.title, body: input.payload.body },
        sound: "default",
        "thread-id": input.payload.route.targetId,
      },
      ...input.payload.route,
    },
  }, dependencies)
}

export async function sendApnsDismissNotification(
  input: ApnsDismissInput,
  dependencies: ApnsDependencies = defaultDependencies,
): Promise<PushProviderResult> {
  return sendApnsRequest({
    ...input,
    headers: {
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-collapse-id": input.collapseId,
    },
    body: {
      aps: { "content-available": 1 },
      kind: "dismiss",
      viewerUserId: input.payload.viewerUserId,
      ...(input.payload.targetId ? { targetId: input.payload.targetId } : {}),
      ...(input.payload.scope ? { scope: input.payload.scope } : {}),
      ...(input.payload.readThroughSeq !== undefined ? { readThroughSeq: input.payload.readThroughSeq } : {}),
      issuedAtMs: input.payload.issuedAtMs,
    },
  }, dependencies)
}

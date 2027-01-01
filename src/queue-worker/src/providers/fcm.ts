import { serializeLiveStatusSnapshot, type LiveStatusSnapshotV1 } from "@alook/shared"
import type { PushDismissPayload, PushNotificationPayload } from "../notification-payload"
import { base64Url, pemToBytes, type PushProviderResult } from "./token-encoding"
import {
  PushProviderError,
  runPushProviderStage,
} from "./diagnostics"
import {
  createPemCredentialFingerprint,
  createSingleFlightTokenCache,
} from "./token-cache"

export interface FcmConfig {
  projectId: string
  clientEmail: string
  privateKey: string
}

type FcmTokenConfig = Pick<FcmConfig, "clientEmail" | "privateKey">

const FCM_ACCESS_TOKEN_REFRESH_MARGIN_MS = 10 * 60 * 1000
const FCM_ACCESS_TOKEN_DEFAULT_TTL_MS = 60 * 60 * 1000

function mobilePushNotificationTag(
  viewerUserId: string,
  targetId: string,
  notificationId: string,
): string {
  return `alook:v2:${viewerUserId}:${targetId}:${notificationId}`
}


async function createFcmServiceAccountAssertion(
  config: FcmTokenConfig,
  now = Date.now(),
): Promise<string> {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const issuedAt = Math.floor(now / 1000)
  const claims = base64Url(JSON.stringify({
    iss: config.clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: issuedAt,
    exp: issuedAt + 3600,
  }))
  const signingInput = `${header}.${claims}`
  const key = await runPushProviderStage("fcm", "key_import", async () => (
    crypto.subtle.importKey(
      "pkcs8",
      pemToBytes(config.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    )
  ))
  const signature = await runPushProviderStage("fcm", "sign", async () => (
    crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(signingInput),
    )
  ))
  return `${signingInput}.${base64Url(signature)}`
}

async function createFcmCredentialFingerprint(config: FcmTokenConfig): Promise<string> {
  return createPemCredentialFingerprint("fcm", [config.clientEmail], config.privateKey)
}

type FcmTokenDependencies = {
  fetch: typeof fetch
  createAssertion: typeof createFcmServiceAccountAssertion
}

type FcmAccessTokenGrant = {
  token: string
  ttlMs?: number
}

async function exchangeFcmAccessToken(
  config: FcmTokenConfig,
  dependencies: FcmTokenDependencies = {
    fetch: (...args) => fetch(...args),
    createAssertion: createFcmServiceAccountAssertion,
  },
  now = Date.now(),
): Promise<{ token: string; ttlMs: number }> {
  const assertion = await runPushProviderStage("fcm", "sign", async () => (
    dependencies.createAssertion(config, now)
  ))
  const response = await runPushProviderStage("fcm", "oauth_fetch", async () => (
    dependencies.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    })
  ))
  const body = await response.json().catch(() => null) as {
    access_token?: unknown
    expires_in?: unknown
  } | null
  if (!response.ok || typeof body?.access_token !== "string" || !body.access_token) {
    throw new PushProviderError("fcm", "oauth_fetch", response.status, "oauth")
  }
  const rawExpiresIn = body.expires_in
  const ttlMs = typeof rawExpiresIn === "number" && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
    ? Math.min(Math.floor(rawExpiresIn * 1000), FCM_ACCESS_TOKEN_DEFAULT_TTL_MS)
    : FCM_ACCESS_TOKEN_DEFAULT_TTL_MS
  return { token: body.access_token, ttlMs }
}

export async function createFcmAccessToken(
  config: FcmConfig,
  dependencies: FcmTokenDependencies = {
    fetch: (...args) => fetch(...args),
    createAssertion: createFcmServiceAccountAssertion,
  },
): Promise<string> {
  const { token } = await exchangeFcmAccessToken(config, dependencies)
  return token
}

type FcmAccessTokenProviderDependencies = {
  createAccessToken: (
    config: FcmTokenConfig,
    now: number,
  ) => Promise<string | FcmAccessTokenGrant>
  createFingerprint: typeof createFcmCredentialFingerprint
  now: () => number
}

function resolveFcmTokenLifetime(ttlMs?: number): {
  refreshIntervalMs: number
  expirationIntervalMs: number
} {
  const expirationIntervalMs = typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.min(Math.floor(ttlMs), FCM_ACCESS_TOKEN_DEFAULT_TTL_MS)
    : FCM_ACCESS_TOKEN_DEFAULT_TTL_MS
  const refreshMarginMs = Math.min(
    FCM_ACCESS_TOKEN_REFRESH_MARGIN_MS,
    Math.ceil(expirationIntervalMs / 6),
  )
  return {
    refreshIntervalMs: Math.max(0, expirationIntervalMs - refreshMarginMs),
    expirationIntervalMs,
  }
}

/**
 * Keep one OAuth access-token entry per service-account credential in the
 * isolate. Refreshing 10 minutes before expiry (at 50 minutes for a standard
 * 1-hour grant) avoids per-push RSA signing and OAuth round-trips while
 * single-flighting concurrent refreshes per credential.
 */
export function createFcmAccessTokenProvider(
  overrides: Partial<FcmAccessTokenProviderDependencies> = {},
): (config: FcmTokenConfig) => Promise<string> {
  return createSingleFlightTokenCache({
    createToken: overrides.createAccessToken ?? ((config, now) => exchangeFcmAccessToken(config, undefined, now)),
    createFingerprint: overrides.createFingerprint ?? createFcmCredentialFingerprint,
    now: overrides.now,
    resolveGrant: (result) => {
      const grant = typeof result === "string" ? { token: result } : result
      return {
        token: grant.token,
        ...resolveFcmTokenLifetime(grant.ttlMs),
      }
    },
  })
}

export const getFcmAccessToken = createFcmAccessTokenProvider()

type FcmErrorDetail = {
  errorCode?: unknown
  fieldViolations?: Array<{
    field?: unknown
  }>
}

type FcmErrorPayload = {
  message?: unknown
  status?: unknown
  details?: FcmErrorDetail[]
}

function isRegistrationTokenField(field: unknown): boolean {
  if (typeof field !== "string") return false
  const normalized = field.trim().toLowerCase()
  return normalized === "message.token" || normalized === "token"
}

function isInvalidRegistrationTokenArgument(error: FcmErrorPayload | undefined): boolean {
  const violations = error?.details?.flatMap((detail) => (
    Array.isArray(detail?.fieldViolations) ? detail.fieldViolations : []
  )) ?? []
  if (violations.length > 0) {
    return violations.some((violation) => isRegistrationTokenField(violation?.field))
  }
  if (typeof error?.message !== "string") return false
  return /\bregistration token\b/i.test(error.message)
    || /\bmessage\.token\b/i.test(error.message)
}

async function classifyFcmResponse(response: Response): Promise<PushProviderResult> {
  if (response.ok) return { outcome: "sent" }
  const body = await response.json().catch(() => null) as {
    error?: FcmErrorPayload
  } | null
  const fcmErrorCode = body?.error?.details?.find(
    (detail) => typeof detail?.errorCode === "string",
  )?.errorCode
  const reason = typeof fcmErrorCode === "string"
    ? fcmErrorCode
    : typeof body?.error?.status === "string"
      ? body.error.status
      : "unknown"
  if (response.status === 404 && reason === "UNREGISTERED") {
    return { outcome: "invalid-token" }
  }
  if (response.status === 400 && reason === "INVALID_ARGUMENT") {
    return isInvalidRegistrationTokenArgument(body?.error)
      ? { outcome: "invalid-token" }
      : { outcome: "invalid-payload" }
  }
  throw new PushProviderError("fcm", "provider_send", response.status, reason)
}

async function sendFcmMessage(
  input: {
    accessToken: string
    config: Pick<FcmConfig, "projectId">
    message: Record<string, unknown>
  },
  fetchImpl: typeof fetch,
): Promise<PushProviderResult> {
  const response = await runPushProviderStage("fcm", "provider_send", async () => fetchImpl(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(input.config.projectId)}/messages:send`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: input.message }),
    },
  ))
  return classifyFcmResponse(response)
}

export async function sendFcmNotification(
  input: {
    providerToken: string
    accessToken: string
    payload: PushNotificationPayload
    directReply?: boolean
    config: Pick<FcmConfig, "projectId">
  },
  fetchImpl: typeof fetch = fetch,
): Promise<PushProviderResult> {
  const routeData = {
    notificationId: input.payload.route.notificationId,
    messageId: input.payload.route.messageId,
    targetId: input.payload.route.targetId,
    viewerUserId: input.payload.route.viewerUserId,
    ...(input.payload.route.targetKind ? { targetKind: input.payload.route.targetKind } : {}),
    ...(input.payload.route.serverId ? { serverId: input.payload.route.serverId } : {}),
    ...(input.payload.route.seq !== undefined ? { seq: String(input.payload.route.seq) } : {}),
  }

  if (input.directReply) {
    const rich = input.payload.rich
    const signTarget = rich?.directReplySignTarget
    return sendFcmMessage({
      accessToken: input.accessToken,
      config: input.config,
      message: {
        token: input.providerToken,
        data: {
          kind: "message_alert",
          title: input.payload.title,
          body: input.payload.body,
          ...(rich?.senderId ? { senderId: rich.senderId } : {}),
          senderName: rich?.senderName ?? input.payload.title,
          conversationTitle: rich?.conversationTitle ?? input.payload.title,
          canDirectReply: String(Boolean(rich?.canDirectReply)),
          ...(rich?.requiresOwnerSig ? { requiresOwnerSig: "true" } : {}),
          ...(signTarget?.conversationKind ? { conversationKind: signTarget.conversationKind } : {}),
          ...(signTarget?.conversationRef ? { conversationRef: signTarget.conversationRef } : {}),
          ...(signTarget?.dmRecipientHandle ? { dmRecipientHandle: signTarget.dmRecipientHandle } : {}),
          ...(signTarget?.threadRootSeq !== undefined
            ? { threadRootSeq: String(signTarget.threadRootSeq) }
            : {}),
          ...(rich?.senderAvatarUrl ? { senderAvatarUrl: rich.senderAvatarUrl } : {}),
          ...(rich?.mediaThumbUrl ? { mediaThumbUrl: rich.mediaThumbUrl } : {}),
          ...routeData,
        },
        android: {
          priority: "high",
          collapse_key: input.payload.notificationId,
        },
      },
    }, fetchImpl)
  }

  return sendFcmMessage({
    accessToken: input.accessToken,
    config: input.config,
    message: {
      token: input.providerToken,
      notification: { title: input.payload.title, body: input.payload.body },
      data: routeData,
      android: {
        priority: "high",
        collapse_key: input.payload.notificationId,
        notification: {
          tag: mobilePushNotificationTag(
            input.payload.route.viewerUserId,
            input.payload.route.targetId,
            input.payload.notificationId,
          ),
          sound: "default",
        },
      },
    },
  }, fetchImpl)
}

export async function sendFcmLiveStatusNotification(
  input: {
    providerToken: string
    accessToken: string
    viewerUserId: string
    snapshot: LiveStatusSnapshotV1
    highPriority: boolean
    config: Pick<FcmConfig, "projectId">
  },
  fetchImpl: typeof fetch = fetch,
): Promise<PushProviderResult> {
  return sendFcmMessage({
    accessToken: input.accessToken,
    config: input.config,
    message: {
      token: input.providerToken,
      data: {
        kind: "live_status",
        viewerUserId: input.viewerUserId,
        revision: String(input.snapshot.revision),
        phase: input.snapshot.phase,
        snapshot: serializeLiveStatusSnapshot(input.snapshot),
      },
      android: {
        priority: input.highPriority ? "high" : "normal",
        collapse_key: "alook_live_status",
      },
    },
  }, fetchImpl)
}

export async function sendFcmDismissNotification(
  input: {
    providerToken: string
    accessToken: string
    collapseId: string
    payload: PushDismissPayload
    config: Pick<FcmConfig, "projectId">
  },
  fetchImpl: typeof fetch = fetch,
): Promise<PushProviderResult> {
  return sendFcmMessage({
    accessToken: input.accessToken,
    config: input.config,
    message: {
      token: input.providerToken,
      data: {
        kind: "dismiss",
        viewerUserId: input.payload.viewerUserId,
        ...(input.payload.targetId ? { targetId: input.payload.targetId } : {}),
        ...(input.payload.scope ? { scope: input.payload.scope } : {}),
        ...(input.payload.readThroughSeq !== undefined
          ? { readThroughSeq: String(input.payload.readThroughSeq) }
          : {}),
        issuedAtMs: String(input.payload.issuedAtMs),
      },
      android: { priority: "normal", collapse_key: input.collapseId },
    },
  }, fetchImpl)
}

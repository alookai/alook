import {
  BUSINESS_SCHEMA_VERSION,
  encodeCommunityBrowserEvent,
  COMMUNITY_CONTRACT_HEADER,
  type CommunityContract,
  isCommunityEventCandidate,
} from "@alook/shared"

export const INTERNAL_USER_TARGET_HEADER = "x-alook-internal-user-target"

export function createInternalUserBroadcastRequest(
  targetUserId: string,
  body: BodyInit | null,
  sourceHeaders?: Headers,
  streamingBody = false,
  signal?: AbortSignal,
): Request {
  const headers = new Headers()
  const contentType = sourceHeaders?.get("content-type")
  if (contentType) headers.set("content-type", contentType)
  headers.set(INTERNAL_USER_TARGET_HEADER, targetUserId)

  const init = {
    method: "POST",
    headers,
    body,
    ...(signal ? { signal } : {}),
  } as RequestInit & { duplex?: "half" }
  if (streamingBody) init.duplex = "half"

  return new Request("http://internal/broadcast", init)
}

export function createInternalCommunityUserBroadcastRequest(
  targetUserId: string,
  body: BodyInit | null,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  signal?: AbortSignal,
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
  })
  headers.set(COMMUNITY_CONTRACT_HEADER, String(contract))
  return new Request("http://internal/community-broadcast", {
    method: "POST",
    headers,
    body,
    ...(signal ? { signal } : {}),
  })
}

export function createInternalCommunityUserBundleRequest(
  targetUserId: string,
  operationId: string,
  operationDigest: string,
  events: readonly unknown[],
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  preEncodedEventBodies?: readonly string[],
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
  })
  headers.set(COMMUNITY_CONTRACT_HEADER, String(contract))
  const body = preEncodedEventBodies !== undefined
    ? `{"operationId":${JSON.stringify(operationId)},"operationDigest":${JSON.stringify(operationDigest)},"events":[${preEncodedEventBodies.join(",")}],"communityContract":${JSON.stringify(contract)}}`
    : JSON.stringify({ operationId, operationDigest, events, communityContract: contract })
  return new Request("http://internal/community-broadcast-bundle", {
    method: "POST",
    headers,
    body,
  })
}

type PreparedInternalBrowserBroadcast = {
  kind: "community" | "raw"
  body: string
}

export function prepareInternalBrowserBroadcastPayload(payload: unknown): PreparedInternalBrowserBroadcast {
  if (isCommunityEventCandidate(payload)) {
    const encoded = encodeCommunityBrowserEvent(payload)
    if (!encoded.ok) throw new Error(`invalid community event: ${encoded.reason}`)
    return { kind: "community", body: encoded.body }
  }
  return { kind: "raw", body: JSON.stringify(payload) }
}

export function createPreparedInternalBrowserBroadcastRequest(
  targetUserId: string,
  prepared: PreparedInternalBrowserBroadcast,
): Request {
  return prepared.kind === "community"
    ? createInternalCommunityUserBroadcastRequest(targetUserId, prepared.body)
    : createInternalUserBroadcastRequest(targetUserId, prepared.body)
}

export function createInternalBrowserBroadcastRequest(
  targetUserId: string,
  payload: unknown,
): Request {
  return createPreparedInternalBrowserBroadcastRequest(
    targetUserId,
    prepareInternalBrowserBroadcastPayload(payload),
  )
}

export function getInternalUserTarget(request: Request): string | null {
  const targetUserId = request.headers.get(INTERNAL_USER_TARGET_HEADER)?.trim()
  return targetUserId || null
}

export function getInternalCommunityUserTarget(request: Request): string | null {
  const encoded = request.headers.get(INTERNAL_USER_TARGET_HEADER)?.trim()
  if (!encoded) return null
  try {
    return decodeURIComponent(encoded)
  } catch {
    return null
  }
}

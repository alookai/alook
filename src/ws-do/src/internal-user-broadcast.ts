import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  encodeCommunityBrowserEvent,
  COMMUNITY_CONTRACT_HEADER,
  type CommunityContract,
  isCommunityEventCandidate,
  utf8ByteLength,
} from "@alook/shared"

export const INTERNAL_USER_TARGET_HEADER = "x-alook-internal-user-target"
export const INTERNAL_USER_BATCH_MAX_FRAMES = 128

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

export function createPreparedInternalCommunityUserBatchRequest(
  targetUserId: string,
  serializedBatchBody: string,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  signal?: AbortSignal,
): Request {
  return new Request("http://internal/community-broadcast-batch", {
    method: "POST",
    headers: new Headers({
      "content-type": "application/json",
      [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
      [COMMUNITY_CONTRACT_HEADER]: String(contract),
    }),
    body: serializedBatchBody,
    ...(signal ? { signal } : {}),
  })
}

export function createInternalCommunityUserBatchRequest(
  targetUserId: string,
  preEncodedEventBodies: readonly string[],
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  signal?: AbortSignal,
): Request {
  return createPreparedInternalCommunityUserBatchRequest(
    targetUserId,
    `{"events":[${preEncodedEventBodies.join(",")}]}`,
    contract,
    signal,
  )
}

export function chunkEncodedCommunityBodies(
  bodies: readonly string[],
  maxItems: number,
  maxBytes = COMMUNITY_BULK_BODY_MAX_BYTES,
  byteCosts?: readonly number[],
): string[][] {
  const chunks: string[][] = []
  let current: string[] = []
  let currentBytes = 16
  for (let i = 0; i < bodies.length; i += 1) {
    const body = bodies[i]!
    const nextBytes = byteCosts?.[i] ?? utf8ByteLength(body) + 1
    if (current.length > 0 && (current.length >= maxItems || currentBytes + nextBytes > maxBytes)) {
      chunks.push(current)
      current = []
      currentBytes = 16
    }
    current.push(body)
    currentBytes += nextBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export function serializeInternalCommunityUserBundleBody(
  operationId: string,
  operationDigest: string,
  preEncodedEventBodies: readonly string[],
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
): string {
  return `{"operationId":${JSON.stringify(operationId)},`
    + `"operationDigest":${JSON.stringify(operationDigest)},`
    + `"events":[${preEncodedEventBodies.join(",")}],`
    + `"communityContract":${JSON.stringify(contract)}}`
}

export function createPreparedInternalCommunityUserBundleRequest(
  targetUserId: string,
  serializedBundleBody: string,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
  })
  headers.set(COMMUNITY_CONTRACT_HEADER, String(contract))
  return new Request("http://internal/community-broadcast-bundle", {
    method: "POST",
    headers,
    body: serializedBundleBody,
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

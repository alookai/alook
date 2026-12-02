import { BUSINESS_SCHEMA_VERSION, COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@ameyateams/shared"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import type { CommunityWsEvent } from "@ameyateams/shared"
import {
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  DEV_WS_DO_URL,
  createLogger,
  encodeCommunityBrowserEvent,
  encodeCommunityUserTargetPathSegment,
  isValidCommunityUserTarget,
  type CommunityContract,
} from "@ameyateams/shared"
import { fetchViaBindingOrDevFallback } from "./dev-binding-fetch"

const log = createLogger({ service: "broadcast" })
const bulkBroadcastMaxUserIds = 400
const bulkBroadcastMaxActive = 3

function encodeCommunityProducerEvent(message: unknown) {
  const contract = BUSINESS_SCHEMA_VERSION
  const encoded = encodeCommunityBrowserEvent(message, contract)
  return encoded.ok ? { ...encoded, contract } : encoded
}

/**
 * Fetch against the WS DO worker.
 *
 * Prefers the `WS_DO_WORKER` service binding (production). If the binding
 * isn't available (local dev, unit tests) OR the binding responds with a
 * non-OK status (5xx), falls through to an HTTP fetch against
 * `env.DEV_WS_DO_URL` (or the shared default in `@ameyateams/shared`).
 *
 * Thin wrapper around `fetchViaBindingOrDevFallback` — see that module for
 * the actual "try binding → non-OK/throw → HTTP fallback" decision tree so
 * callers (this + `wake-transport.ts`) don't reinvent it.
 *
 * Pass `opts.label` / `opts.type` to enrich the on-call diagnostic emitted
 * when the binding returns non-OK — e.g. `{ label: userId, type: message.type }`.
 */
export async function wsDoFetch(
  env: Env,
  path: string,
  init: RequestInit,
  opts?: { label?: string; type?: string },
): Promise<Response> {
  return fetchViaBindingOrDevFallback(env.WS_DO_WORKER, env.DEV_WS_DO_URL || DEV_WS_DO_URL, path, init, {
    logPrefix: "broadcast",
    log,
    label: opts?.label,
    type: opts?.type,
  })
}

async function doSend(
  url: string,
  body: string,
  opts: { label: string; type: string; contract?: CommunityContract },
): Promise<{ sent: number }> {
  const { env } = getCloudflareContext()
  const res = await wsDoFetch(env as Env, url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(opts.contract === COMMUNITY_RESOURCE_CONTRACT_VERSION ? { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) } : {}) },
    body,
  }, opts)
  if (!res.ok) {
    throw new Error(`broadcast failed: ${res.status}`)
  }
  try {
    const json = await res.json() as { sent?: number }
    return { sent: json.sent ?? 0 }
  } catch {
    return { sent: 0 }
  }
}

function sendBroadcast(url: string, body: string, opts: { label: string; type: string; contract?: CommunityContract }): Promise<void> {
  const promise = doSend(url, body, opts)
  try {
    const { ctx } = getCloudflareContext()
    ctx.waitUntil(promise.catch(() => { }))
  } catch {
    // Not in CF context — promise runs on its own
  }
  return promise.then(() => { })
}

type BroadcastChunkResult = { sent: number }

async function settleBroadcastChunks(
  chunks: readonly string[][],
  run: (chunk: string[], index: number) => Promise<BroadcastChunkResult>,
): Promise<{
  results: PromiseSettledResult<BroadcastChunkResult>[]
  maxActive: number
}> {
  const results = new Array<PromiseSettledResult<BroadcastChunkResult>>(chunks.length)
  let nextIndex = 0
  let active = 0
  let maxActive = 0

  const workers = Array.from(
    { length: Math.min(bulkBroadcastMaxActive, chunks.length) },
    async () => {
      while (nextIndex < chunks.length) {
        const index = nextIndex
        nextIndex += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        try {
          results[index] = { status: "fulfilled", value: await run(chunks[index], index) }
        } catch (reason) {
          results[index] = { status: "rejected", reason }
        } finally {
          active -= 1
        }
      }
    },
  )

  await Promise.all(workers)
  return { results, maxActive }
}

function safeLog(write: () => void): void {
  try {
    write()
  } catch {}
}

async function runBroadcastToUsers(
  userIds: string[],
  message: CommunityWsEvent,
  excludeUserId?: string,
): Promise<void> {
  const startedAt = Date.now()
  const uniqueUserIds = [...new Set(userIds)]
  const targetUserIds = excludeUserId === undefined
    ? uniqueUserIds
    : uniqueUserIds.filter((userId) => userId !== excludeUserId)
  const community = message.type.startsWith("community:")
  if (community && (
    targetUserIds.some((userId) => !isValidCommunityUserTarget(userId)) ||
    (excludeUserId !== undefined && !isValidCommunityUserTarget(excludeUserId))
  )) {
    throw new Error("invalid community broadcast target")
  }
  const encoded = community ? encodeCommunityProducerEvent(message) : null
  if (encoded && !encoded.ok) throw new Error(`invalid community event: ${encoded.reason}`)
  const wireMessage = encoded?.envelope ?? message
  const chunks: string[][] = []

  for (let start = 0; start < targetUserIds.length; start += bulkBroadcastMaxUserIds) {
    chunks.push(targetUserIds.slice(start, start + bulkBroadcastMaxUserIds))
  }

  const target = `users:${targetUserIds.length}`
  const { results, maxActive } = await settleBroadcastChunks(
    chunks,
    async (chunk, index) => {
      const chunkStartedAt = Date.now()
      const chunkNumber = index + 1
      try {
        const result = await doSend(
          community ? "/broadcast/community/users" : "/broadcast/users",
          serializeBulkBroadcast(chunk, wireMessage, excludeUserId, community),
          { label: `${target}:chunk:${chunkNumber}/${chunks.length}`, type: message.type, contract: encoded?.contract },
        )
        safeLog(() => log.debug("broadcast_users_chunk_complete", {
          target,
          type: message.type,
          chunkNumber,
          chunkCount: chunks.length,
          chunkSize: chunk.length,
          transportStatus: "success",
          sent: result.sent,
          durationMs: Date.now() - chunkStartedAt,
        }))
        return result
      } catch (reason) {
        safeLog(() => log.warn("broadcast_users_chunk_complete", {
          target,
          type: message.type,
          chunkNumber,
          chunkCount: chunks.length,
          chunkSize: chunk.length,
          transportStatus: "failure",
          durationMs: Date.now() - chunkStartedAt,
        }))
        throw reason
      }
    },
  )

  let transportSuccessChunkCount = 0
  let transportFailureChunkCount = 0
  let sent = 0
  for (const result of results) {
    if (result.status === "fulfilled") {
      transportSuccessChunkCount += 1
      sent += result.value.sent
    } else {
      transportFailureChunkCount += 1
    }
  }

  const summary = {
    target,
    type: message.type,
    inputCount: userIds.length,
    uniqueCount: uniqueUserIds.length,
    excludedCount: uniqueUserIds.length - targetUserIds.length,
    targetCount: targetUserIds.length,
    chunkCount: chunks.length,
    transportSuccessChunkCount,
    transportFailureChunkCount,
    sent,
    maxActive,
    durationMs: Date.now() - startedAt,
  }
  safeLog(() => {
    if (transportFailureChunkCount > 0) {
      log.warn("broadcast_users_complete", summary)
    } else {
      log.debug("broadcast_users_complete", summary)
    }
  })

  if (transportFailureChunkCount > 0) {
    throw new Error(`broadcast failed for ${transportFailureChunkCount} of ${chunks.length} chunks`)
  }
}

export function broadcastToUser(userId: string, message: CommunityWsEvent): Promise<void> {
  if (message.type.startsWith("community:")) {
    if (!isValidCommunityUserTarget(userId)) {
      return Promise.reject(new Error("invalid community broadcast target"))
    }
    const encoded = encodeCommunityProducerEvent(message)
    if (!encoded.ok) return Promise.reject(new Error(`invalid community event: ${encoded.reason}`))
    return sendBroadcast(
      `/broadcast/community/user/${encodeCommunityUserTargetPathSegment(userId)}`,
      encoded.body,
      { label: userId, type: message.type, contract: encoded.contract },
    )
  }
  return sendBroadcast(
    `/broadcast/user/${userId}`,
    JSON.stringify(message),
    { label: userId, type: message.type },
  )
}

function serializeBulkBroadcast(
  userIds: string[],
  message: unknown,
  excludeUserId: string | undefined,
  strictCommunity: boolean,
) {
  const body = JSON.stringify({
    userIds,
    message,
    ...(excludeUserId === undefined ? {} : { excludeUserId }),
  })
  if (strictCommunity && new TextEncoder().encode(body).byteLength > COMMUNITY_BULK_BODY_MAX_BYTES) {
    throw new Error("community bulk broadcast body too large")
  }
  return body
}

export type CommunityUserDelivery = {
  userId: string
  event: CommunityWsEvent
}

async function runBroadcastCommunityDeliveries(
  deliveries: readonly CommunityUserDelivery[],
): Promise<void> {
  if (deliveries.length === 0) return
  const encodedDeliveries: Array<{ userId: string; event: CommunityWsEvent & { schemaVersion: typeof BUSINESS_SCHEMA_VERSION }; byteEstimate: number }> = []
  const contract = BUSINESS_SCHEMA_VERSION
  for (const delivery of deliveries) {
    if (!isValidCommunityUserTarget(delivery.userId)) {
      throw new Error("invalid community broadcast target")
    }
    const encoded = encodeCommunityProducerEvent(delivery.event)
    if (!encoded.ok) throw new Error(`invalid community event: ${encoded.reason}`)
    encodedDeliveries.push({
      userId: delivery.userId,
      event: encoded.envelope,
      byteEstimate: encoded.byteLength + delivery.userId.length + 32,
    })
  }

  const chunks: Array<Array<{ userId: string; event: CommunityWsEvent & { schemaVersion: typeof BUSINESS_SCHEMA_VERSION } }>> = []
  let current: Array<{ userId: string; event: CommunityWsEvent & { schemaVersion: typeof BUSINESS_SCHEMA_VERSION } }> = []
  let currentBytes = 32
  for (const item of encodedDeliveries) {
    if (current.length > 0 && (current.length >= bulkBroadcastMaxUserIds || currentBytes + item.byteEstimate > COMMUNITY_BULK_BODY_MAX_BYTES)) {
      chunks.push(current)
      current = []
      currentBytes = 32
    }
    current.push({ userId: item.userId, event: item.event })
    currentBytes += item.byteEstimate
  }
  if (current.length > 0) chunks.push(current)

  let nextIndex = 0
  const results = new Array<PromiseSettledResult<BroadcastChunkResult>>(chunks.length)
  const workers = Array.from(
    { length: Math.min(bulkBroadcastMaxActive, chunks.length) },
    async () => {
      while (nextIndex < chunks.length) {
        const index = nextIndex
        nextIndex += 1
        try {
          const body = JSON.stringify({ deliveries: chunks[index] })
          if (new TextEncoder().encode(body).byteLength > COMMUNITY_BULK_BODY_MAX_BYTES) {
            throw new Error("community bulk deliveries body too large")
          }
          results[index] = {
            status: "fulfilled",
            value: await doSend("/broadcast/community/deliveries", body, {
              label: `deliveries:${deliveries.length}:chunk:${index + 1}/${chunks.length}`,
              type: "community:deliveries",
              contract,
            }),
          }
        } catch (reason) {
          results[index] = { status: "rejected", reason }
        }
      }
    },
  )
  await Promise.all(workers)
  const failed = results.filter((result) => result.status === "rejected").length
  if (failed > 0) {
    throw new Error(`community deliveries broadcast failed for ${failed} of ${chunks.length} chunks`)
  }
}

export function broadcastCommunityDeliveries(
  deliveries: readonly CommunityUserDelivery[],
): Promise<void> {
  const work = runBroadcastCommunityDeliveries(deliveries)
  try {
    const { ctx } = getCloudflareContext()
    ctx.waitUntil(work.catch(() => {}))
  } catch {}
  return work
}

export function broadcastToUsers(
  userIds: string[],
  message: CommunityWsEvent,
  excludeUserId?: string,
): Promise<void> {
  const work = runBroadcastToUsers(userIds, message, excludeUserId)
  try {
    const { ctx } = getCloudflareContext()
    ctx.waitUntil(work.catch(() => {}))
  } catch {}
  return work
}

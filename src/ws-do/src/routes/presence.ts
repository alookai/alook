import { createDb, queries, readOrStale } from "@alook/shared/db"
import { isValidCommunityUserTarget } from "@alook/shared"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import type { RouterContext } from "../router-context"
import { settleInBatches } from "../settle-in-batches"
import { checkBatchPresenceTargetsWithRelay, serverRoomDoName } from "../ws-durable/scope-room"
import {
  MAX_PRESENCE_BATCH_USER_IDS,
  parsePresenceUserIds,
  postRoomPresenceChangePayload,
} from "../ws-durable/room-presence-broadcast"

const presenceBatchSize = 40
const MAX_PRESENCE_IDS = 1000
const MAX_DESKTOP_ACTIVE_IDS = 200

async function parsePresenceIds(
  request: Request,
  maxIds: number,
  options?: { validateTargets?: boolean },
): Promise<{ ok: true; ids: string[] } | { ok: false; response: Response }> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { ok: false, response: new Response("invalid json", { status: 400 }) }
  }
  const ids = (body as { ids?: unknown })?.ids
  if (!Array.isArray(ids)) return { ok: false, response: new Response("ids must be an array", { status: 400 }) }
  if (ids.length > maxIds) return { ok: false, response: new Response("too many ids", { status: 400 }) }
  if (!ids.every((id): id is string => typeof id === "string")) {
    return { ok: false, response: new Response("ids must be strings", { status: 400 }) }
  }
  if (options?.validateTargets && !ids.every((id) => isValidCommunityUserTarget(id))) {
    return { ok: false, response: new Response("invalid user id", { status: 400 }) }
  }
  return { ok: true, ids: [...new Set(ids)] }
}

async function handleServerPresence({ request, env, traceId, log }: RouterContext): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response("invalid json", { status: 400 })
  }
  const serverId = (body as { serverId?: unknown })?.serverId
  if (!isValidCommunityUserTarget(serverId)) {
    return new Response("invalid serverId", { status: 400 })
  }

  const startedAt = Date.now()
  const reqLog = log.child({ traceId, serverId })
  const roomStub = env.WS_DO.get(env.WS_DO.idFromName(serverRoomDoName(serverId)))
  let resp: Response
  try {
    resp = await roomStub.fetch(new Request("http://internal/room/online-users", { method: "POST" }))
  } catch (err) {
    reqLog.warn("server_presence_room_fetch_failed", { err: String(err) })
    return new Response("server presence unavailable", { status: 503 })
  }
  if (!resp.ok) {
    reqLog.warn("server_presence_room_non_ok", { status: resp.status })
    return new Response("server presence unavailable", { status: 503 })
  }

  let data: unknown
  try {
    data = await resp.json()
  } catch {
    reqLog.warn("server_presence_room_invalid_json")
    return new Response("server presence unavailable", { status: 503 })
  }
  const rawIds = (data as { onlineUserIds?: unknown })?.onlineUserIds
  if (!Array.isArray(rawIds) || !rawIds.every((id): id is string => typeof id === "string" && id.length > 0)) {
    reqLog.warn("server_presence_room_invalid_body")
    return new Response("server presence unavailable", { status: 503 })
  }

  const onlineUserIds = [...new Set(rawIds)]
  reqLog.info("server_presence_check_complete", {
    onlineCount: onlineUserIds.length,
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ onlineUserIds })
}

async function handleOwnedBotRuntime({ request, env, traceId, log }: RouterContext): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response("invalid json", { status: 400 })
  }
  const raw = body && typeof body === "object" && !Array.isArray(body)
    ? body as { ownerUserId?: unknown; mutation?: unknown }
    : null
  const ownerUserId = raw?.ownerUserId
  if (!isValidCommunityUserTarget(ownerUserId)) return new Response("invalid ownerUserId", { status: 400 })
  let mutationBody: string | undefined
  if (raw?.mutation !== undefined) {
    const m = raw.mutation && typeof raw.mutation === "object" && !Array.isArray(raw.mutation)
      ? raw.mutation as { op?: unknown; machineId?: unknown }
      : null
    if (m?.op !== "offline_machine" || !isValidCommunityUserTarget(m.machineId)) {
      return new Response("invalid mutation", { status: 400 })
    }
    mutationBody = JSON.stringify({ op: "offline_machine", machineId: m.machineId })
  }
  const reqLog = log.child({ traceId, ownerUserId })
  const userStub = env.WS_DO.get(env.WS_DO.idFromName("user:" + ownerUserId))
  try {
    const reqInit: RequestInit = mutationBody !== undefined
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [INTERNAL_USER_TARGET_HEADER]: ownerUserId,
          },
          body: mutationBody,
        }
      : { method: "POST" }
    const resp = await userStub.fetch(new Request("http://internal/owned-bot-runtime", reqInit))
    if (!resp.ok) {
      reqLog.warn("owned_bot_runtime_do_non_ok", { status: resp.status })
      void resp.body?.cancel()
      return new Response("owned bot runtime unavailable", { status: 503 })
    }
    return new Response(resp.body, { status: 200, headers: { "Content-Type": "application/json" } })
  } catch (err) {
    reqLog.warn("owned_bot_runtime_do_failed", { err: String(err) })
    return new Response("owned bot runtime unavailable", { status: 503 })
  }
}

async function handleDesktopActivePresence({ request, env, traceId, log }: RouterContext): Promise<Response> {
  const parsed = await parsePresenceIds(request, MAX_DESKTOP_ACTIVE_IDS, { validateTargets: true })
  if (!parsed.ok) return parsed.response
  const uniqueIds = parsed.ids
  if (uniqueIds.length === 0) return Response.json({ activeUserIds: [] })

  const reqLog = log.child({ traceId, count: uniqueIds.length })
  const results = await settleInBatches(uniqueIds, async (userId) => {
    const stub = env.WS_DO.get(env.WS_DO.idFromName("user:" + userId))
    const resp = await stub.fetch(
      new Request(`http://internal/check-desktop-active?userId=${encodeURIComponent(userId)}`),
    )
    if (!resp.ok) {
      void resp.body?.cancel?.().catch?.(() => {})
      reqLog.warn("desktop_active_target_failed", { userId, failureKind: "non-ok", status: resp.status })
      return false
    }
    const data = await resp.json().catch(() => null) as { active?: unknown } | null
    if (typeof data?.active !== "boolean") {
      reqLog.warn("desktop_active_target_failed", { userId, failureKind: data === null ? "invalid-json" : "invalid-body" })
      return false
    }
    return data.active
  }, presenceBatchSize)

  const activeUserIds: string[] = []
  for (const [index, result] of results.entries()) {
    const userId = uniqueIds[index]!
    if (result.status === "rejected") {
      reqLog.warn("desktop_active_target_failed", { userId, failureKind: "throw" })
      continue
    }
    if (result.value) activeUserIds.push(userId)
  }
  activeUserIds.sort()
  return Response.json({ activeUserIds })
}

async function handleRoomPresenceChange(ctx: RouterContext): Promise<Response> {
  let body: unknown
  try {
    body = await ctx.request.json()
  } catch {
    return new Response("invalid json", { status: 400 })
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return new Response("invalid room presence payload", { status: 400 })
  }
  const raw = body as {
    serverIds?: unknown
    userId?: unknown
    userIds?: unknown
    online?: unknown
  }
  const userIds = parsePresenceUserIds(raw)
  if (
    !Array.isArray(raw.serverIds)
    || raw.serverIds.length === 0
    || raw.serverIds.length > MAX_PRESENCE_BATCH_USER_IDS
    || !raw.serverIds.every((id) => isValidCommunityUserTarget(id))
    || !userIds
    || typeof raw.online !== "boolean"
  ) {
    return new Response("invalid room presence payload", { status: 400 })
  }
  const uniqueServerIds = [...new Set(raw.serverIds)]
  const payload = userIds.length === 1
    ? { userId: userIds[0]!, online: raw.online }
    : { userIds, online: raw.online }
  await settleInBatches(
    uniqueServerIds,
    (serverId) => postRoomPresenceChangePayload(ctx, serverId, payload),
    presenceBatchSize,
  )
  return Response.json({ ok: true, servers: uniqueServerIds.length })
}

export async function handleBatchPresence(ctx: RouterContext): Promise<Response | null> {
  const { request, env, url, traceId, log } = ctx
  if (url.pathname === "/presence/server" && request.method === "POST") {
    return handleServerPresence(ctx)
  }
  if (url.pathname === "/presence/room-change" && request.method === "POST") {
    return handleRoomPresenceChange(ctx)
  }
  if (url.pathname === "/presence/owned-bot-runtime" && request.method === "POST") {
    return handleOwnedBotRuntime(ctx)
  }
  if (url.pathname === "/presence/desktop-active" && request.method === "POST") {
    return handleDesktopActivePresence(ctx)
  }
  if (url.pathname !== "/presence/users" || request.method !== "POST") return null

  const parsed = await parsePresenceIds(request, MAX_PRESENCE_IDS)
  if (!parsed.ok) return parsed.response
  const uniqueIds = parsed.ids
  const reqLog = log.child({ traceId, count: uniqueIds.length })
  reqLog.debug("bulk presence check")

  const startedAt = Date.now()
  const botLookup = env.DB
    ? await readOrStale(
        () => queries.communityMachine.getBotPresenceStates(createDb(env.DB), uniqueIds),
        { botUserIds: new Set<string>(), onlineBotUserIds: new Set<string>(), botStatuses: [] },
        { route: "ws-do/batch-presence-bots" },
      )
    : { value: { botUserIds: new Set<string>(), onlineBotUserIds: new Set<string>(), botStatuses: [] }, stale: false }

  const online: string[] = []
  const offline: string[] = []
  const humanIds: string[] = []

  for (const id of uniqueIds) {
    if (botLookup.value.botUserIds.has(id)) {
      if (botLookup.value.onlineBotUserIds.has(id)) online.push(id)
      else offline.push(id)
    } else {
      humanIds.push(id)
    }
  }

  const humanCheck = await checkBatchPresenceTargetsWithRelay(env, humanIds, {
    batchSize: presenceBatchSize,
    onTargetFailure: (userId, failureKind, status) => {
      reqLog.warn("bulk_presence_target_failed", {
        userId,
        failureKind,
        ...(status === undefined ? {} : { status }),
      })
    },
  })

  online.push(...humanCheck.online)
  online.sort()
  let staleCount = humanCheck.staleCount
  if (botLookup.stale) {
    // When D1 bot presence lookup degraded, any ID absent from user WS DOs may
    // be an online bot rather than an offline human; omit it from `offline`.
    staleCount += humanCheck.offline.length
  } else {
    offline.push(...humanCheck.offline)
  }
  offline.sort()

  const offlineCount = offline.length

  reqLog.info("bulk_presence_check_complete", {
    targetCount: uniqueIds.length,
    botCount: uniqueIds.length - humanIds.length,
    humanCount: humanIds.length,
    resultCount: humanCheck.resultCount,
    successCount: online.length + offlineCount,
    onlineCount: online.length,
    offlineCount,
    staleCount,
    failureCount: humanCheck.failureCount,
    failureCounts: humanCheck.failureCounts,
    maxActive: humanCheck.maxActive,
    batchSize: presenceBatchSize,
    batchCount: humanCheck.batchCount,
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ online, offline })
}

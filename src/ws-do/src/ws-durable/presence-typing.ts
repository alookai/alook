import { COMMUNITY_FOCUS_SET_EVENT, WS_EVENTS, encodeCommunityBrowserEvent, type CommunityWsEvent } from "@alook/shared"
import { createDb, queries, withD1Retry, type DirectPresencePeerSnapshot } from "@alook/shared/db"
import {
  isWebSocketOpen, safeSendWebSocket, type ConnectionState, type UserConnectionState, type WsDurableContext,
} from "./internal"
import { createInternalBrowserBroadcastRequest, createInternalCommunityUserBroadcastRequest } from "../internal-user-broadcast"
import { settleInBatches } from "../settle-in-batches"
import {
  loadDirectPresencePeerSnapshot,
  postRoomPresenceChangePayload,
} from "./room-presence-broadcast"
import {
  channelRoomDoName,
  checkHumansOnlineWithRelay,
  fanOutToRecipientsWithRelay,
  serverRoomDoName,
} from "./scope-room"
import { createPrimaryDb, normalizeBrowserPayload } from "./typing-fanout"
import { filterPresenceSnapshotBots } from "./ws-actor-egress"

export {
  handleClientTypingStart,
  handleClientTypingStop,
} from "./typing-fanout"

const MAX_FOCUSED_CHANNELS_PER_SOCKET = 4
const FOCUS_SET_WINDOW_MS = 2_000
const FOCUS_SET_MAX_PER_WINDOW = 10
const BOT_PRESENCE_D1_CHUNK_SIZE = 1000
export const FOCUS_RENEW_INTERVAL_MS = 8 * 60 * 1000

type PresenceSnapshotPayload = {
  onlineUserIds: readonly string[]
  scope?: "server" | "direct"
  serverId?: string
  scopeUserIds?: readonly string[]
  botStatuses?: ReadonlyArray<{ userId: string; statusEmoji: string | null; statusText: string | null }>
}

function sendPresenceSnapshotFrame(
  context: WsDurableContext,
  ws: WebSocket,
  snapshot: PresenceSnapshotPayload,
): void {
  if (!isWebSocketOpen(ws)) return
  const uniqueIds = [...new Set(snapshot.onlineUserIds)]
  if (!snapshot.scope && uniqueIds.length === 0) return
  const encoded = encodeCommunityBrowserEvent({
    type: WS_EVENTS.PRESENCE_SNAPSHOT,
    onlineUserIds: uniqueIds,
    ...(snapshot.scope ? { scope: snapshot.scope } : {}),
    ...(snapshot.serverId ? { serverId: snapshot.serverId } : {}),
    ...(snapshot.scopeUserIds ? { scopeUserIds: [...new Set(snapshot.scopeUserIds)] } : {}),
    ...(snapshot.botStatuses ? { botStatuses: [...snapshot.botStatuses] } : {}),
  })
  if (encoded.ok) {
    safeSendWebSocket(ws, encoded.body)
  } else {
    context.log.warn("presence_snapshot_encode_failed", {
      reason: encoded.reason,
      scope: snapshot.scope,
      serverId: snapshot.serverId,
      onlineCount: uniqueIds.length,
      scopeUserCount: snapshot.scopeUserIds?.length ?? 0,
      byteLength: encoded.byteLength,
    })
  }
}

async function postRoomFocus(
  context: WsDurableContext,
  roomName: string,
  userId: string,
  active: boolean,
  includeSnapshot = false,
  opts?: { markOnline?: boolean; removeOnline?: boolean },
): Promise<string[] | null> {
  try {
    const resp = await context.env.WS_DO.get(context.env.WS_DO.idFromName(roomName)).fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId,
        active,
        includeSnapshot,
        ...(opts?.markOnline ? { markOnline: true } : {}),
        ...(opts?.removeOnline ? { removeOnline: true } : {}),
      }),
    }))
    if (!resp.ok) return null
    if (!includeSnapshot) return []
    const data = await resp.json() as { onlineUserIds?: unknown }
    return Array.isArray(data.onlineUserIds) ? data.onlineUserIds.filter((id): id is string => typeof id === "string") : []
  } catch {
    return null
  }
}

function otherSocketStillFocusesServer(
  context: WsDurableContext,
  excludingWs: WebSocket,
  userId: string,
  serverId: string,
): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    if (ws === excludingWs) return false
    const attachment = ws.deserializeAttachment() as ConnectionState
    return attachment?.type === "user"
      && attachment.authenticated
      && attachment.userId === userId
      && attachment.focusedServerId === serverId
  })
}

function otherSocketStillFocusesChannel(
  context: WsDurableContext,
  excludingWs: WebSocket,
  userId: string,
  channelId: string,
): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    if (ws === excludingWs) return false
    const attachment = ws.deserializeAttachment() as ConnectionState
    return attachment?.type === "user"
      && attachment.authenticated
      && attachment.userId === userId
      && Boolean(attachment.focusedChannelIds?.includes(channelId))
  })
}

type PendingFocusPayload = {
  serverId: unknown
  channelIds: unknown
}

type SocketFocusState = {
  seq: number
  closed: boolean
  chain: Promise<void>
  recentCalls: number[]
  pendingTrailing: PendingFocusPayload | null
  trailingTimer: ReturnType<typeof setTimeout> | null
}

const socketFocusStates = new WeakMap<WebSocket, SocketFocusState>()

function getSocketFocusState(ws: WebSocket): SocketFocusState {
  let state = socketFocusStates.get(ws)
  if (!state) {
    state = { seq: 0, closed: false, chain: Promise.resolve(), recentCalls: [], pendingTrailing: null, trailingTimer: null }
    socketFocusStates.set(ws, state)
  }
  return state
}

function clearTrailingFocusTimer(focusState: SocketFocusState): void {
  if (focusState.trailingTimer !== null) {
    clearTimeout(focusState.trailingTimer)
    focusState.trailingTimer = null
  }
  focusState.pendingTrailing = null
}

function pruneFocusWindow(focusState: SocketFocusState, nowMs: number): void {
  while (focusState.recentCalls.length > 0 && nowMs - focusState.recentCalls[0]! >= FOCUS_SET_WINDOW_MS) {
    focusState.recentCalls.shift()
  }
}

export function handleClientFocusSet(
  context: WsDurableContext,
  ws: WebSocket,
  state: UserConnectionState,
  parsed: unknown,
): false | Promise<void> {
  const msg = parsed as { type?: unknown; serverId?: unknown; channelIds?: unknown }
  if (msg.type !== COMMUNITY_FOCUS_SET_EVENT) return false

  const focusState = getSocketFocusState(ws)
  if (focusState.closed) return Promise.resolve()
  const nowMs = Date.now()
  pruneFocusWindow(focusState, nowMs)
  if (focusState.recentCalls.length >= FOCUS_SET_MAX_PER_WINDOW) {
    focusState.pendingTrailing = { serverId: msg.serverId, channelIds: msg.channelIds }
    if (focusState.trailingTimer === null) {
      const delayMs = Math.max(1, FOCUS_SET_WINDOW_MS - (nowMs - focusState.recentCalls[0]!))
      const timer = setTimeout(() => {
        focusState.trailingTimer = null
        const pending = focusState.pendingTrailing
        focusState.pendingTrailing = null
        if (focusState.closed || !pending || !isLiveAuthenticatedUserSocket(ws, state.userId)) return
        pruneFocusWindow(focusState, Date.now())
        void applyClientFocusSet(context, ws, state, pending, focusState).catch(() => { })
      }, delayMs)
      ;(timer as { unref?: () => void }).unref?.()
      focusState.trailingTimer = timer
    }
    return Promise.resolve()
  }
  clearTrailingFocusTimer(focusState)
  return applyClientFocusSet(context, ws, state, { serverId: msg.serverId, channelIds: msg.channelIds }, focusState)
}

function applyClientFocusSet(
  context: WsDurableContext,
  ws: WebSocket,
  state: UserConnectionState,
  msg: PendingFocusPayload,
  focusState: SocketFocusState,
): Promise<void> {
  focusState.recentCalls.push(Date.now())
  focusState.seq += 1
  const mySeq = focusState.seq

  return (async () => {
    const primaryDb = createPrimaryDb(context.env.DB)
    const requestedServerId = typeof msg.serverId === "string" && msg.serverId.length > 0 ? msg.serverId : null
    const rawChannelIds = Array.isArray(msg.channelIds)
      ? [...new Set(msg.channelIds.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, MAX_FOCUSED_CHANNELS_PER_SOCKET)
      : []

    const now = Date.now()
    const missingChannels: string[] = []
    const allowedChannels = new Set<string>()
    for (const id of rawChannelIds) {
      if (context.channelAccessCache.getReadable(state.userId, id, now)) {
        allowedChannels.add(id)
      } else {
        missingChannels.push(id)
      }
    }

    const [member, readableRows] = await Promise.all([
      requestedServerId
        ? withD1Retry(
            () => queries.communityMember.getMember(primaryDb, requestedServerId, state.userId),
            { route: "ws-do:focus-server-member" },
          )
        : Promise.resolve(null),
      missingChannels.length > 0
        ? withD1Retry(
            () => queries.communityChannel.listReadableChannelsForUser(primaryDb, state.userId, missingChannels),
            { route: "ws-do:focus-channel-access" },
          )
        : Promise.resolve(null),
    ])
    const authorizedServerId = member ? requestedServerId : null
    if (readableRows) {
      context.channelAccessCache.setReadable(state.userId, readableRows, now)
      for (const row of readableRows) allowedChannels.add(row.id)
    }
    const authorizedChannelIds = rawChannelIds.filter((id) => allowedChannels.has(id))

    const commit = focusState.chain.catch(() => { }).then(async () => {
      if (focusState.closed || focusState.seq !== mySeq) return

      const current = ws.deserializeAttachment() as ConnectionState
      if (current?.type !== "user" || !current.authenticated || current.userId !== state.userId) return

      const previousServerId = current.focusedServerId ?? null
      const previousChannelIds = new Set(current.focusedChannelIds ?? [])
      const nextChannelSet = new Set(authorizedChannelIds)

      ws.serializeAttachment({
        ...current,
        focusedServerId: authorizedServerId,
        focusedChannelIds: authorizedChannelIds,
        focusRenewedAt: current.focusRenewedAt ?? Date.now(),
      } as ConnectionState)

      const operations: Promise<unknown>[] = []
      if (previousServerId && previousServerId !== authorizedServerId && !otherSocketStillFocusesServer(context, ws, state.userId, previousServerId)) {
        operations.push(postRoomFocus(context, serverRoomDoName(previousServerId), state.userId, false))
      }
      for (const prevChannelId of previousChannelIds) {
        if (!nextChannelSet.has(prevChannelId) && !otherSocketStillFocusesChannel(context, ws, state.userId, prevChannelId)) {
          operations.push(postRoomFocus(context, channelRoomDoName(prevChannelId), state.userId, false))
        }
      }

      let serverOnlineIds: string[] | null = null
      let serverBotState: Awaited<ReturnType<typeof queries.communityMachine.listServerBotPresenceAndStatuses>> | null = null
      const failedChannelIds = new Set<string>()
      const focusingNewServer = Boolean(authorizedServerId && authorizedServerId !== previousServerId)

      if (focusingNewServer && authorizedServerId) {
        operations.push(
          postRoomFocus(context, serverRoomDoName(authorizedServerId), state.userId, true, true, { markOnline: true })
            .then((ids) => { serverOnlineIds = ids }),
          withD1Retry(
            () => queries.communityMachine.listServerBotPresenceAndStatuses(
              primaryDb,
              authorizedServerId,
              state.userId,
            ),
            { route: "ws-do:focus-server-bot-statuses" },
          ).then((res) => { serverBotState = res }).catch(() => { }),
        )
      }
      for (const nextChannelId of authorizedChannelIds) {
        if (!previousChannelIds.has(nextChannelId)) {
          operations.push(
            postRoomFocus(context, channelRoomDoName(nextChannelId), state.userId, true)
              .then((res) => { if (!res) failedChannelIds.add(nextChannelId) }),
          )
        }
      }

      await Promise.allSettled(operations)
      if (!focusState.closed) {
        const failedServerFocus = focusingNewServer && serverOnlineIds === null
        if (failedServerFocus || failedChannelIds.size > 0) {
          const latest = ws.deserializeAttachment() as ConnectionState
          if (latest?.type === "user" && latest.authenticated && latest.userId === state.userId) {
            ws.serializeAttachment({
              ...latest,
              ...(failedServerFocus && latest.focusedServerId === authorizedServerId ? { focusedServerId: null } : {}),
              ...(failedChannelIds.size > 0
                ? { focusedChannelIds: (latest.focusedChannelIds ?? []).filter((id) => !failedChannelIds.has(id)) }
                : {}),
            } as ConnectionState)
          }
        }
        if (focusingNewServer && authorizedServerId && serverOnlineIds) {
          const roomOnline: string[] = serverOnlineIds
          const d1Bots = serverBotState as Awaited<ReturnType<typeof queries.communityMachine.listServerBotPresenceAndStatuses>> | null
          if (d1Bots) {
            const d1BotIdSet = new Set(d1Bots.botUserIds)
            const onlineUserIds = [
              ...roomOnline.filter((id) => id !== state.userId && !d1BotIdSet.has(id)),
              ...d1Bots.onlineBotUserIds.filter((id) => id !== state.userId),
            ].sort()
            const { scopeUserIds, botStatuses } = filterPresenceSnapshotBots({
              viewerId: state.userId,
              candidateBotIds: d1Bots.visibleBotUserIds ?? d1Bots.botUserIds,
              botStatuses: d1Bots.botStatuses,
              mode: { kind: "pre_filtered_server" },
            })
            sendPresenceSnapshotFrame(context, ws, {
              onlineUserIds,
              scope: "server",
              serverId: authorizedServerId,
              scopeUserIds,
              botStatuses,
            })
          } else {
            sendPresenceSnapshotFrame(context, ws, {
              onlineUserIds: roomOnline.filter((id) => id !== state.userId),
            })
          }
        }
      }
    })
    focusState.chain = commit
    await commit
  })()
}

export async function evictRevokedFocusForControlEvents(
  context: WsDurableContext,
  targetUserId: string,
  events: readonly CommunityWsEvent[],
): Promise<void> {
  const revokedServerIds = new Set<string>()
  const leftServerIds = new Set<string>()
  const joinedServerIds = new Set<string>()
  const revokedChannelIds = new Set<string>()
  let recheckFocusedChannels = false

  for (const event of events) {
    switch (event.type) {
      case "community:member.join":
        if (event.member.userId === targetUserId) {
          leftServerIds.delete(event.serverId)
          joinedServerIds.add(event.serverId)
        }
        break
      case "community:member.leave":
        if (event.userId === targetUserId) {
          joinedServerIds.delete(event.serverId)
          leftServerIds.add(event.serverId)
          revokedServerIds.add(event.serverId)
          recheckFocusedChannels = true
        }
        break
      case "community:server.delete":
        joinedServerIds.delete(event.serverId)
        leftServerIds.add(event.serverId)
        revokedServerIds.add(event.serverId)
        recheckFocusedChannels = true
        break
      case "community:channel.delete":
        revokedChannelIds.add(event.channelId)
        recheckFocusedChannels = true
        break
      case "community:channel.membership.change":
        if (event.userId === targetUserId && !event.present) {
          if (event.relation === "access") revokedChannelIds.add(event.channelId)
          recheckFocusedChannels = true
        }
        break
      case "community:channel.permission.change":
        if (
          event.userId === targetUserId
          && (event.permission === "none" || event.permission === null)
        ) {
          if (event.permission === "none") revokedChannelIds.add(event.channelId)
          recheckFocusedChannels = true
        }
        break
      case "community:member.update":
        if (event.changes.role !== undefined && (event.userId === undefined || event.userId === targetUserId)) {
          recheckFocusedChannels = true
        }
        break
      case "community:channel.update":
      case "community:category.update":
      case "community:category.delete":
      case "community:friend.block":
      case "community:friend.remove":
        recheckFocusedChannels = true
        break
      default:
        break
    }
  }

  const hasRevocation = revokedServerIds.size > 0 || leftServerIds.size > 0
    || revokedChannelIds.size > 0 || recheckFocusedChannels
  if (!hasRevocation && joinedServerIds.size === 0) return

  const userSockets = context.ctx.getWebSockets().filter((ws) => {
    const attachment = ws.deserializeAttachment() as ConnectionState
    return attachment?.type === "user" && attachment.authenticated && attachment.userId === targetUserId
  })
  if (userSockets.length === 0) {
    // Bots never hold user WebSockets and humans may have disconnected
    // abnormally; still prune departed server rooms so PRESENCE_SNAPSHOT
    // does not leak kicked/banned users or bots for up to 30 minutes.
    if (leftServerIds.size > 0) {
      await Promise.allSettled(
        [...leftServerIds].map((serverId) =>
          postRoomFocus(context, serverRoomDoName(serverId), targetUserId, false, false, { removeOnline: true }),
        ),
      )
    }
    return
  }

  const releaseBarriers: Array<() => void> = []
  if (hasRevocation) {
    const waitPrev: Promise<void>[] = []
    for (const ws of userSockets) {
      const focusState = getSocketFocusState(ws)
      focusState.seq += 1
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      releaseBarriers.push(release)
      const prev = focusState.chain.catch(() => { })
      waitPrev.push(prev)
      focusState.chain = prev.then(() => gate)
    }
    await Promise.all(waitPrev)
  }

  try {
    const candidateChannelIds = new Set<string>()
    let hasAffectedServerFocus = false
    for (const ws of userSockets) {
      const attachment = ws.deserializeAttachment() as UserConnectionState
      if (attachment.focusedServerId && revokedServerIds.has(attachment.focusedServerId)) {
        hasAffectedServerFocus = true
      }
      for (const channelId of attachment.focusedChannelIds ?? []) {
        if (!revokedChannelIds.has(channelId)) {
          candidateChannelIds.add(channelId)
        }
      }
    }

    if (recheckFocusedChannels && candidateChannelIds.size > 0) {
      try {
        const db = createPrimaryDb(context.env.DB)
        const now = Date.now()
        const readableRows = await withD1Retry(
          () => queries.communityChannel.listReadableChannelsForUser(db, targetUserId, [...candidateChannelIds]),
          { route: "ws-do:evict-revoked-focus" },
        )
        context.channelAccessCache.setReadable(targetUserId, readableRows, now)
        const readableSet = new Set(readableRows.map((row) => row.id))
        for (const channelId of candidateChannelIds) {
          if (!readableSet.has(channelId)) {
            revokedChannelIds.add(channelId)
          }
        }
      } catch (err) {
        context.log.warn("evictRevokedFocus: channel recheck failed; failing closed", {
          targetUserId,
          err: String(err),
        })
        for (const channelId of candidateChannelIds) {
          revokedChannelIds.add(channelId)
        }
      }
    }

    if (
      !hasAffectedServerFocus
      && leftServerIds.size === 0
      && joinedServerIds.size === 0
      && revokedChannelIds.size === 0
    ) return

    const unregisteredServerIds = new Set<string>()
    const unregisteredChannelIds = new Set<string>()

    for (const ws of userSockets) {
      const current = ws.deserializeAttachment() as ConnectionState
      if (current?.type !== "user" || !current.authenticated || current.userId !== targetUserId) continue

      let changed = false
      let nextServerId = current.focusedServerId ?? null
      if (nextServerId && revokedServerIds.has(nextServerId)) {
        unregisteredServerIds.add(nextServerId)
        nextServerId = null
        changed = true
      }

      const currentChannels = current.focusedChannelIds ?? []
      let nextChannelIds = currentChannels
      if (currentChannels.some((id) => revokedChannelIds.has(id))) {
        nextChannelIds = []
        for (const id of currentChannels) {
          if (revokedChannelIds.has(id)) {
            unregisteredChannelIds.add(id)
          } else {
            nextChannelIds.push(id)
          }
        }
        changed = true
      }

      if (changed) {
        ws.serializeAttachment({
          ...current,
          focusedServerId: nextServerId,
          focusedChannelIds: nextChannelIds,
        } as ConnectionState)
      }
    }

    const operations: Promise<unknown>[] = []
    for (const serverId of leftServerIds) {
      unregisteredServerIds.delete(serverId)
      operations.push(postRoomFocus(context, serverRoomDoName(serverId), targetUserId, false, false, { removeOnline: true }))
    }
    if (joinedServerIds.size > 0) {
      const serverIdsToJoin = [...joinedServerIds]
      operations.push(runSerializedPresenceOp(context, targetUserId, async () => {
        if (!hasLiveUserSocket(context, targetUserId)) return
        await settleInBatches(serverIdsToJoin, async (serverId) => {
          await postRoomPresenceChangePayload(context, serverId, { userId: targetUserId, online: true })
        }, context.subrequestBatchSize)
      }))
    }
    for (const serverId of unregisteredServerIds) {
      const stillFocused = context.ctx.getWebSockets().some((ws) => {
        const attachment = ws.deserializeAttachment() as ConnectionState
        return attachment?.type === "user"
          && attachment.authenticated
          && attachment.userId === targetUserId
          && attachment.focusedServerId === serverId
      })
      if (!stillFocused) {
        operations.push(postRoomFocus(context, serverRoomDoName(serverId), targetUserId, false))
      }
    }
    for (const channelId of unregisteredChannelIds) {
      const stillFocused = context.ctx.getWebSockets().some((ws) => {
        const attachment = ws.deserializeAttachment() as ConnectionState
        return attachment?.type === "user"
          && attachment.authenticated
          && attachment.userId === targetUserId
          && Boolean(attachment.focusedChannelIds?.includes(channelId))
      })
      if (!stillFocused) {
        operations.push(postRoomFocus(context, channelRoomDoName(channelId), targetUserId, false))
      }
    }
    if (operations.length > 0) {
      await Promise.allSettled(operations)
    }
  } finally {
    for (const release of releaseBarriers) release()
  }
}

export async function renewSocketRoomsIfDue(
  context: WsDurableContext,
  ws: WebSocket,
  state: UserConnectionState,
): Promise<void> {
  const now = Date.now()
  if (state.focusRenewedAt !== undefined && now - state.focusRenewedAt < FOCUS_RENEW_INTERVAL_MS) {
    return
  }
  const current = ws.deserializeAttachment() as ConnectionState
  if (current?.type !== "user" || !current.authenticated || current.userId !== state.userId) return
  if (current.focusRenewedAt !== undefined && now - current.focusRenewedAt < FOCUS_RENEW_INTERVAL_MS) {
    return
  }
  ws.serializeAttachment({ ...current, focusRenewedAt: now } as ConnectionState)

  const db = createDb(context.env.DB)
  const focusedServerId = current.focusedServerId ?? null
  const focusedChannelIds = current.focusedChannelIds ?? []

  const [serverIds, readableChannelSet] = await Promise.all([
    queries.communityMember.listServerIdsForUser(db, current.userId).catch((err) => {
      context.log.warn("renewSocketRoomsIfDue: server membership check failed", {
        userId: current.userId,
        err: String(err),
      })
      return null as string[] | null
    }),
    focusedChannelIds.length > 0
      ? queries.communityChannel.listReadableChannelsForUser(db, current.userId, focusedChannelIds)
          .then((rows) => {
            context.channelAccessCache.setReadable(current.userId, rows, now)
            return new Set(rows.map((row) => row.id))
          })
          .catch((err) => {
            context.log.warn("renewSocketRoomsIfDue: channel access check failed", {
              userId: current.userId,
              err: String(err),
            })
            return null as Set<string> | null
          })
      : Promise.resolve(null as Set<string> | null),
  ])

  const focusOperations: Promise<unknown>[] = []
  let revokedServerId: string | null = null
  let focusServerToRenew: string | null = null
  if (focusedServerId && serverIds !== null) {
    if (serverIds.includes(focusedServerId)) {
      focusServerToRenew = focusedServerId
    } else {
      revokedServerId = focusedServerId
    }
  }

  const revokedChannelIds = new Set<string>()
  if (focusedChannelIds.length > 0 && readableChannelSet !== null) {
    for (const channelId of focusedChannelIds) {
      if (readableChannelSet.has(channelId)) {
        if (isLiveAuthenticatedUserSocket(ws, current.userId)) {
          focusOperations.push(postRoomFocus(context, channelRoomDoName(channelId), current.userId, true, false))
        }
      } else {
        revokedChannelIds.add(channelId)
      }
    }
  }

  if (revokedServerId || revokedChannelIds.size > 0) {
    const latest = ws.deserializeAttachment() as ConnectionState
    if (latest?.type === "user" && latest.authenticated && latest.userId === current.userId) {
      const nextServerId = revokedServerId && latest.focusedServerId === revokedServerId
        ? null
        : (latest.focusedServerId ?? null)
      const nextChannelIds = (latest.focusedChannelIds ?? []).filter((id) => !revokedChannelIds.has(id))
      ws.serializeAttachment({
        ...latest,
        focusedServerId: nextServerId,
        focusedChannelIds: nextChannelIds,
      } as ConnectionState)
    }
    if (revokedServerId && !otherSocketStillFocusesServer(context, ws, current.userId, revokedServerId)) {
      focusOperations.push(postRoomFocus(context, serverRoomDoName(revokedServerId), current.userId, false))
    }
    for (const channelId of revokedChannelIds) {
      if (!otherSocketStillFocusesChannel(context, ws, current.userId, channelId)) {
        focusOperations.push(postRoomFocus(context, channelRoomDoName(channelId), current.userId, false))
      }
    }
  }

  let renewFailed = serverIds === null
  const presenceRenewal = (focusServerToRenew || (serverIds && serverIds.length > 0))
    ? runSerializedPresenceOp(context, current.userId, async () => {
        if (!hasLiveUserSocket(context, current.userId, ws)) return
        const roomOps: Promise<unknown>[] = []
        const renewedFocusedServer = Boolean(focusServerToRenew && isLiveAuthenticatedUserSocket(ws, current.userId))
        if (renewedFocusedServer && focusServerToRenew) {
          roomOps.push(
            postRoomFocus(context, serverRoomDoName(focusServerToRenew), current.userId, true, false, { markOnline: true })
              .then((res) => { if (res === null) renewFailed = true }),
          )
        }
        const unfocusedServerIds = serverIds
          ? (renewedFocusedServer ? serverIds.filter((id) => id !== focusServerToRenew) : serverIds)
          : []
        if (unfocusedServerIds.length > 0) {
          roomOps.push(
            settleInBatches(unfocusedServerIds, async (serverId) => {
              try {
                const roomDoId = context.env.WS_DO.idFromName(serverRoomDoName(serverId))
                const roomStub = context.env.WS_DO.get(roomDoId)
                const resp = await roomStub.fetch(new Request("http://internal/room/presence-renew", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ userId: current.userId }),
                }))
                if (!resp.ok) renewFailed = true
              } catch {
                renewFailed = true
              }
            }, context.subrequestBatchSize),
          )
        }
        await Promise.allSettled(roomOps)
      })
    : Promise.resolve()

  await Promise.allSettled([...focusOperations, presenceRenewal])
  if (renewFailed && isLiveAuthenticatedUserSocket(ws, current.userId)) {
    const latest = ws.deserializeAttachment() as ConnectionState
    if (latest?.type === "user" && latest.authenticated && latest.userId === current.userId) {
      ws.serializeAttachment({ ...latest, focusRenewedAt: 0 } as ConnectionState)
    }
  }
}

export async function unregisterSocketFocus(
  context: WsDurableContext,
  ws: WebSocket,
  state: UserConnectionState,
): Promise<void> {
  const focusState = getSocketFocusState(ws)
  focusState.closed = true
  clearTrailingFocusTimer(focusState)
  focusState.seq += 1
  await focusState.chain.catch(() => { })

  const latest = ws.deserializeAttachment() as ConnectionState
  const activeState = latest?.type === "user" && latest.authenticated && latest.userId === state.userId
    ? latest
    : state

  const operations: Promise<unknown>[] = []
  if (activeState.focusedServerId && !otherSocketStillFocusesServer(context, ws, state.userId, activeState.focusedServerId)) {
    operations.push(postRoomFocus(context, serverRoomDoName(activeState.focusedServerId), state.userId, false))
  }
  for (const channelId of activeState.focusedChannelIds ?? []) {
    if (!otherSocketStillFocusesChannel(context, ws, state.userId, channelId)) {
      operations.push(postRoomFocus(context, channelRoomDoName(channelId), state.userId, false))
    }
  }
  if (operations.length > 0) {
    await Promise.allSettled(operations)
  }
}

export async function notifyUserDO(
  context: Pick<WsDurableContext, "env" | "log">,
  userId: string,
  payload: unknown,
  preEncodedCommunityBody?: string,
): Promise<boolean> {
  let req: Request
  if (preEncodedCommunityBody !== undefined) {
    req = createInternalCommunityUserBroadcastRequest(userId, preEncodedCommunityBody)
  } else {
    const normalized = normalizeBrowserPayload(context, payload)
    if (!normalized.ok) return false
    req = createInternalBrowserBroadcastRequest(userId, normalized.payload)
  }
  try {
    const userDoId = context.env.WS_DO.idFromName("user:" + userId)
    const userStub = context.env.WS_DO.get(userDoId)
    const resp = await userStub.fetch(req)
    if (!resp.ok) {
      context.log.warn("notifyUserDO: owner notify non-ok response", { userId, status: resp.status })
      return false
    }
    return true
  } catch (err) {
    context.log.error("notifyUserDO: owner notify failed", { err: String(err), userId })
    return false
  }
}

export async function broadcastPresence(
  context: WsDurableContext,
  userId: string,
  online: boolean,
  preloadedDirectPeers?: Promise<DirectPresencePeerSnapshot>,
): Promise<boolean> {
  return broadcastToAudience(
    context,
    userId,
    { type: WS_EVENTS.PRESENCE_UPDATE, userId, online },
    preloadedDirectPeers,
  )
}

function isLiveAuthenticatedUserSocket(ws: WebSocket, userId: string): boolean {
  if (!isWebSocketOpen(ws)) return false
  const attachment = ws.deserializeAttachment() as ConnectionState
  return attachment?.type === "user" && attachment.authenticated && attachment.userId === userId
}

function hasLiveUserSocket(
  context: WsDurableContext,
  userId: string,
  triggerSocket?: WebSocket,
): boolean {
  return (triggerSocket ? isLiveAuthenticatedUserSocket(triggerSocket, userId) : false)
    || context.ctx.getWebSockets().some((ws) => isLiveAuthenticatedUserSocket(ws, userId))
}

function runSerializedPresenceOp(
  context: WsDurableContext,
  userId: string,
  op: () => Promise<void>,
): Promise<void> {
  const chains = context.presenceChains
  const previous = chains?.get(userId) ?? Promise.resolve()
  const next = previous.catch(() => { }).then(op)
  if (chains) {
    const tracked = next.finally(() => {
      if (chains.get(userId) === tracked) chains.delete(userId)
    })
    chains.set(userId, tracked)
    return tracked
  }
  return next
}

export function enqueueUserPresenceTransition(
  context: WsDurableContext,
  userId: string,
  desiredOnline: boolean,
  triggerSocket?: WebSocket,
  preloadedDirectPeers?: Promise<DirectPresencePeerSnapshot>,
): Promise<void> {
  return runSerializedPresenceOp(context, userId, async () => {
    const currentlyOnline = hasLiveUserSocket(context, userId, triggerSocket)
    if (desiredOnline !== currentlyOnline) return
    let ok = false
    try {
      ok = await broadcastPresence(context, userId, desiredOnline, preloadedDirectPeers)
    } catch {
      ok = false
    }
    if (desiredOnline && !ok) {
      const sockets = new Set<WebSocket>(context.ctx.getWebSockets())
      if (triggerSocket) sockets.add(triggerSocket)
      for (const ws of sockets) {
        if (!isLiveAuthenticatedUserSocket(ws, userId)) continue
        const attachment = ws.deserializeAttachment() as ConnectionState
        if (attachment?.type === "user" && attachment.authenticated && attachment.userId === userId) {
          ws.serializeAttachment({ ...attachment, focusRenewedAt: 0 } as ConnectionState)
        }
      }
    }
  })
}

export async function broadcastToAudience(
  context: WsDurableContext,
  userId: string,
  payload: unknown,
  preloadedDirectPeers?: Promise<DirectPresencePeerSnapshot>,
): Promise<boolean> {
  const normalized = normalizeBrowserPayload(context, payload)
  if (!normalized.ok) return true
  const wirePayload = normalized.payload as {
    type?: string
    online?: boolean
  }
  const db = createDb(context.env.DB)
  const [serverIdsResult, peerIdsResult] = await Promise.allSettled([
    withD1Retry(
      () => queries.communityMember.listServerIdsForUser(db, userId),
      { route: "ws-do:broadcast-audience-servers" },
    ),
    preloadedDirectPeers
      ? preloadedDirectPeers.then((snap) => snap.allPeerIds)
      : withD1Retry(
          () => loadDirectPresencePeerSnapshot(db, userId).then((snap) => snap.allPeerIds),
          { route: "ws-do:broadcast-audience-peers" },
        ),
  ])
  const serverIds = serverIdsResult.status === "fulfilled" ? serverIdsResult.value : []
  const peerIds = peerIdsResult.status === "fulfilled" ? peerIdsResult.value : []

  let allServerPresenceOk = serverIdsResult.status === "fulfilled"
  await settleInBatches(serverIds, async (serverId) => {
    if (wirePayload.type === WS_EVENTS.PRESENCE_UPDATE && typeof wirePayload.online === "boolean") {
      const outcome = await postRoomPresenceChangePayload(context, serverId, { userId, online: wirePayload.online })
      if (outcome !== "ok") allServerPresenceOk = false
      return
    }
    const roomDoId = context.env.WS_DO.idFromName(serverRoomDoName(serverId))
    const roomStub = context.env.WS_DO.get(roomDoId)
    await roomStub.fetch(new Request("http://internal/room/server-broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, event: wirePayload }),
    }))
  }, context.subrequestBatchSize)

  if (peerIds.length > 0) {
    await fanOutToRecipientsWithRelay(context, peerIds, wirePayload)
  }
  return allServerPresenceOk
}

export async function sendPresenceSnapshot(
  context: WsDurableContext,
  ws: WebSocket,
  userId: string,
  preloadedDirectPeers?: Promise<DirectPresencePeerSnapshot>,
): Promise<void> {
  if (!isWebSocketOpen(ws)) return
  const db = createPrimaryDb(context.env.DB)
  let d1BotStateFailed = false
  const [directPeers, ownedBotIds] = await Promise.all([
    preloadedDirectPeers ?? loadDirectPresencePeerSnapshot(db, userId),
    withD1Retry(
      () => queries.communityMachine.listOwnedBotIds(db, userId),
      { route: "ws-do:presence-snapshot-owned-bots" },
    ).catch((err) => {
      d1BotStateFailed = true
      context.log.warn("direct presence snapshot owned-bot lookup failed; falling back to unscoped presence", {
        userId,
        err: String(err),
      })
      return [] as string[]
    }),
  ])
  if (!isWebSocketOpen(ws)) return
  const revealedBotPeerIds = new Set<string>([...directPeers.friendIds, ...ownedBotIds])
  const directIds = [
    ...new Set([...directPeers.allPeerIds, ...ownedBotIds]),
  ].filter((id) => id !== userId)
  if (directIds.length === 0) return

  const botUserIds = new Set<string>()
  const onlineBotUserIds = new Set<string>()
  const botStatuses: Array<{
    userId: string
    statusEmoji: string | null
    statusText: string | null
  }> = []
  for (let i = 0; i < directIds.length; i += BOT_PRESENCE_D1_CHUNK_SIZE) {
    const chunk = directIds.slice(i, i + BOT_PRESENCE_D1_CHUNK_SIZE)
    try {
      const state = await withD1Retry(
        () => queries.communityMachine.getBotPresenceStates(db, chunk),
        { route: "ws-do:presence-snapshot-bot-states" },
      )
      for (const id of state.botUserIds) botUserIds.add(id)
      for (const id of state.onlineBotUserIds) onlineBotUserIds.add(id)
      for (const status of state.botStatuses ?? []) botStatuses.push(status)
    } catch (err) {
      d1BotStateFailed = true
      context.log.warn("direct presence snapshot bot-state lookup failed; falling back to unscoped presence", {
        userId,
        err: String(err),
      })
      break
    }
  }

  const humanPeerIds = directIds.filter((id) => !botUserIds.has(id))
  const onlineHumanIds = await checkHumansOnlineWithRelay(context, humanPeerIds)
  const onlineUserIds = [...onlineBotUserIds, ...onlineHumanIds].sort()
  const { scopeUserIds: visibleDirectScopeIds, botStatuses: visibleDirectBotStatuses } =
    filterPresenceSnapshotBots({
      viewerId: userId,
      candidateBotIds: botUserIds,
      botStatuses,
      mode: { kind: "direct_allowlist", revealedBotIds: revealedBotPeerIds },
    })
  sendPresenceSnapshotFrame(context, ws, d1BotStateFailed
    ? { onlineUserIds }
    : {
        onlineUserIds,
        scope: "direct",
        scopeUserIds: visibleDirectScopeIds,
        botStatuses: visibleDirectBotStatuses,
      })
}

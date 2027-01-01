"use client"

import type { QueryClient } from "@tanstack/react-query"
import { extractMentionedUserIds } from "@alook/shared"
import {
  BOT_REPLY_TTFT_EVENT,
  BOT_STEER_ACK_EVENT,
  type BotReplyTtftTarget,
  type BotSteerAckSurface,
  type BotSteerAckTarget,
} from "@alook/shared/analytics"
import {
  cancelAnalyticsTimer,
  failAnalyticsTimer,
  finishAnalyticsTimer,
  markAnalyticsTimerPhase,
  peekAnalyticsTimerToken,
  registerAnalyticsTimerResetHook,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { serverMembershipKey } from "@/lib/community-db/schema"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityKeys } from "@/lib/query-keys"

const MAX_TRACKED_NONCES = 32
const DEFAULT_STEER_ACK_TIMEOUT_MS = 10_000
const replyTtftTokenByNonce = new Map<string, number>()
const steerAckTimeouts = new Map<string, { token: number; timer: ReturnType<typeof setTimeout> }>()

type CachedMemberRow = { userId?: string; isBot?: boolean }
type CachedMembersShape = {
  members?: readonly CachedMemberRow[]
  pages?: ReadonlyArray<{ members?: readonly CachedMemberRow[] }>
}

let resetHookRegistered = false

function ensureResetHookRegistered(): void {
  if (resetHookRegistered) return
  resetHookRegistered = true
  registerAnalyticsTimerResetHook(() => {
    replyTtftTokenByNonce.clear()
    for (const active of steerAckTimeouts.values()) clearTimeout(active.timer)
    steerAckTimeouts.clear()
  })
}

function clearSteerTimeout(matchId: string, token?: number): void {
  const active = steerAckTimeouts.get(matchId)
  if (!active || (token !== undefined && active.token !== token)) return
  clearTimeout(active.timer)
  steerAckTimeouts.delete(matchId)
}

function addCachedBotIds(queryClient: QueryClient, queryKey: readonly unknown[], out: Set<string>): void {
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    const data = query.state.data as CachedMembersShape | undefined
    if (!data) continue
    for (const m of data.members ?? []) if (m.isBot === true && m.userId) out.add(m.userId)
    for (const page of data.pages ?? []) {
      for (const m of page.members ?? []) if (m.isBot === true && m.userId) out.add(m.userId)
    }
  }
}

function isAcceptedFriend(registry: CommunityDbRegistry, userId: string): boolean {
  let accepted = false
  for (const row of registry.collections.friendships.values()) {
    if (row.userId !== userId) continue
    if (row.kind === "blocked") return false
    if (row.kind === "accepted") accepted = true
  }
  return accepted
}

function collectScopedVisibleBotIds(
  queryClient: QueryClient,
  registry: CommunityDbRegistry,
  channelId: string,
  serverId: string | null,
  extraUserId?: string,
): Set<string> {
  const visible = new Set<string>()
  const viewerId = registry.accountId
  if (serverId) {
    addCachedBotIds(queryClient, communityKeys.members(serverId), visible)
    addCachedBotIds(queryClient, communityKeys.channelMembers(channelId), visible)
    if (extraUserId) {
      if (
        isViewerOwnedBotProfile(registry.collections.profiles.get(extraUserId), viewerId)
        && registry.collections.serverMemberships.has(serverMembershipKey(serverId, extraUserId))
      ) visible.add(extraUserId)
    } else {
      for (const row of registry.collections.serverMemberships.values()) {
        if (
          row.serverId === serverId
          && isViewerOwnedBotProfile(registry.collections.profiles.get(row.userId), viewerId)
        ) {
          visible.add(row.userId)
        }
      }
    }
    return visible
  }

  const channel = registry.collections.channels.get(channelId)
  const memberIds = new Set<string>(channel?.memberPreviewIds ?? [])
  for (const row of registry.collections.channelMemberships.values()) {
    if (row.channelId === channelId && row.relation === "access") memberIds.add(row.userId)
  }
  if (extraUserId) memberIds.add(extraUserId)
  if (channel?.type === "dm") {
    for (const id of memberIds) {
      const profile = registry.collections.profiles.get(id)
      if (profile?.kind === "bot" && (isViewerOwnedBotProfile(profile, viewerId) || isAcceptedFriend(registry, id))) {
        visible.add(id)
      }
    }
    return visible
  }

  addCachedBotIds(queryClient, communityKeys.channelMembers(channelId), visible)
  for (const id of memberIds) {
    if (isViewerOwnedBotProfile(registry.collections.profiles.get(id), viewerId)) visible.add(id)
  }
  return visible
}

function isVisibleBotReplyAuthor(
  queryClient: QueryClient,
  channelId: string,
  authorId: string | null | undefined,
  viewerId: string | null | undefined,
  serverId?: string | null,
): boolean {
  if (!channelId || !authorId || (viewerId && authorId === viewerId)) return false
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  const resolvedServerId = serverId ?? registry.collections.channels.get(channelId)?.serverId ?? null
  return collectScopedVisibleBotIds(queryClient, registry, channelId, resolvedServerId, authorId).has(authorId)
}

function resolveBotReplyTarget(
  queryClient: QueryClient,
  scope: MessageStreamScope,
  input: { content: string; authorId?: string; replyToAuthorId?: string },
): BotReplyTtftTarget | null {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return null
  const serverId = scope.kind === "channel" ? scope.serverId : null
  const visibleBotIds = collectScopedVisibleBotIds(queryClient, registry, scope.id, serverId)
  if (visibleBotIds.size === 0) return null
  if (scope.kind === "dm" && registry.collections.channels.get(scope.id)?.type === "dm") {
    for (const id of visibleBotIds) if (id !== input.authorId) return "direct"
  }
  if (input.replyToAuthorId && visibleBotIds.has(input.replyToAuthorId)) return "mention"
  if (!input.content.includes("@")) return null
  const botCandidates: Array<{ userId: string; name: string; discriminator: string }> = []
  for (const id of visibleBotIds) {
    const p = registry.collections.profiles.get(id)
    if (p?.name && p.discriminator) {
      botCandidates.push({ userId: p.id, name: p.name, discriminator: p.discriminator })
    }
  }
  return botCandidates.length > 0 && extractMentionedUserIds(input.content, botCandidates).length > 0
    ? "mention"
    : null
}

export function startBotReplyTtftForNonce(
  queryClient: QueryClient | undefined,
  scope: MessageStreamScope,
  nonce: string,
  input: { content: string; authorId?: string; replyToAuthorId?: string },
): number {
  const target = queryClient && nonce ? resolveBotReplyTarget(queryClient, scope, input) : null
  if (!target) return 0
  const token = startAnalyticsTimer(BOT_REPLY_TTFT_EVENT, BOT_REPLY_TTFT_EVENT, {
    surface: scope.kind, target, matchId: scope.id, preserve: "*",
  })
  if (!token) return 0
  ensureResetHookRegistered()
  markAnalyticsTimerPhase(BOT_REPLY_TTFT_EVENT, "fetch_start", scope.id)
  if (replyTtftTokenByNonce.size >= MAX_TRACKED_NONCES) {
    const oldest = replyTtftTokenByNonce.keys().next().value
    if (oldest !== undefined) replyTtftTokenByNonce.delete(oldest)
  }
  replyTtftTokenByNonce.set(nonce, token)
  return token
}

function takeReplyTtftToken(nonce: string): number {
  const token = replyTtftTokenByNonce.get(nonce) ?? 0
  if (token) replyTtftTokenByNonce.delete(nonce)
  return token
}

export function failBotReplyTtftForNonce(nonce: string, error: unknown): boolean {
  const token = takeReplyTtftToken(nonce)
  return token ? failAnalyticsTimer(BOT_REPLY_TTFT_EVENT, error, token) : false
}

export function cancelBotReplyTtftForNonce(nonce: string): void {
  const token = takeReplyTtftToken(nonce)
  if (token) cancelAnalyticsTimer(BOT_REPLY_TTFT_EVENT, token)
}

export function observeBotReplyFirstDelta(
  queryClient: QueryClient,
  channelId: string,
  authorId: string | null | undefined,
  viewerId: string | null | undefined,
  serverId?: string | null,
): boolean {
  if (!peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, channelId)) return false
  if (!isVisibleBotReplyAuthor(queryClient, channelId, authorId, viewerId, serverId)) return false
  markAnalyticsTimerPhase(BOT_REPLY_TTFT_EVENT, "fetch_ready", channelId)
  return true
}

export function observeBotTaskSteerReply(
  queryClient: QueryClient,
  taskMessageId: string,
  event: { channelId: string; authorId?: string | null; viewerId?: string | null; serverId?: string | null },
): boolean {
  if (!taskMessageId || !peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, taskMessageId)) return false
  if (!isVisibleBotReplyAuthor(queryClient, event.channelId, event.authorId, event.viewerId, event.serverId)) {
    return false
  }
  return markBotSteerAckReady(taskMessageId)
}

export function startBotSteerAck(opts: {
  surface: BotSteerAckSurface
  target: BotSteerAckTarget
  matchId: string
  timeoutMs?: number
}): number {
  const { surface, target, matchId, timeoutMs = DEFAULT_STEER_ACK_TIMEOUT_MS } = opts
  if (!matchId) return 0
  clearSteerTimeout(matchId)
  const token = startAnalyticsTimer(BOT_STEER_ACK_EVENT, BOT_STEER_ACK_EVENT, {
    surface, target, matchId, preserve: "*",
  })
  if (!token) return 0
  ensureResetHookRegistered()
  markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_start", matchId)
  if (timeoutMs > 0) {
    const timer = setTimeout(() => {
      steerAckTimeouts.delete(matchId)
      if (peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, matchId) === token) {
        finishAnalyticsTimer(BOT_STEER_ACK_EVENT, { matchId, outcome: "timeout", errorCode: "ack_timeout" })
      }
    }, timeoutMs)
    steerAckTimeouts.set(matchId, { token, timer })
  }
  return token
}

export function markBotSteerAckReady(matchId: string, token?: number): boolean {
  const activeToken = matchId ? peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, matchId) : 0
  if (!activeToken || (token !== undefined && activeToken !== token)) return false
  clearSteerTimeout(matchId, activeToken)
  markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_ready", matchId)
  return true
}

export function finishBotSteerAck(
  matchId: string,
  options: { outcome: "error" | "timeout" | "cancelled"; errorCode?: string; token?: number },
): boolean {
  const activeToken = matchId ? peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, matchId) : 0
  if (!activeToken || (options.token !== undefined && activeToken !== options.token)) return false
  clearSteerTimeout(matchId, activeToken)
  return finishAnalyticsTimer(BOT_STEER_ACK_EVENT, {
    matchId, outcome: options.outcome, errorCode: options.errorCode,
  })
}

export function cancelBotSteerAck(matchId: string, token?: number): void {
  if (!matchId) return
  clearSteerTimeout(matchId, token)
  cancelAnalyticsTimer(BOT_STEER_ACK_EVENT, token, matchId)
}

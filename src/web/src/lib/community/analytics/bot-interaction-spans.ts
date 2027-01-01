"use client"

import type { QueryClient } from "@tanstack/react-query"
import { extractMentionedUserIds } from "@alook/shared"
import {
  BOT_REPLY_TTFT_EVENT, BOT_STEER_ACK_EVENT,
  type BotReplyTtftTarget, type BotSteerAckSurface, type BotSteerAckTarget,
} from "@alook/shared/analytics"
import {
  cancelAnalyticsTimer, failAnalyticsTimer, finishAnalyticsTimer,
  hasPendingAnalyticsTimer, markAnalyticsTimerPhase,
  peekAnalyticsTimerToken, startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { notifyAnalyticsTimerFetchReady } from "@/lib/analytics-timer-signals"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { serverMembershipKey } from "@/lib/community-db/schema"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityKeys, isBotTaskDetailKey } from "@/lib/query-keys"

const MAX_TRACKED_NONCES = 32
const DEFAULT_STEER_ACK_TIMEOUT_MS = 10_000
const replyTtftTokenByNonce = new Map<string, number>()

type CachedMember = { userId?: string; isBot?: boolean }
type CachedMembersData = {
  members?: readonly CachedMember[]
  pages?: ReadonlyArray<{ members?: readonly CachedMember[] }>
}

function visitCachedBots(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  visit: (userId: string) => boolean | void,
): boolean {
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    const data = query.state.data as CachedMembersData | undefined
    if (!data) continue
    for (const list of data.pages ? data.pages.map((p) => p.members) : [data.members]) {
      for (const m of list ?? []) {
        if (m.isBot === true && m.userId && visit(m.userId) === true) return true
      }
    }
  }
  return false
}

function isScopedVisibleBot(
  queryClient: QueryClient,
  registry: CommunityDbRegistry,
  channelId: string,
  serverId: string | null,
  userId: string,
): boolean {
  const profile = registry.collections.profiles.get(userId)
  const owned = isViewerOwnedBotProfile(profile, registry.accountId)
  if (serverId) {
    if (owned && registry.collections.serverMemberships.has(serverMembershipKey(serverId, userId))) return true
    return visitCachedBots(queryClient, communityKeys.members(serverId), (id) => id === userId)
      || visitCachedBots(queryClient, communityKeys.channelMembers(channelId), (id) => id === userId)
  }
  if (registry.collections.channels.get(channelId)?.type === "dm") {
    if (profile?.kind !== "bot") return false
    if (owned) return true
    const rows = [...registry.collections.friendships.values()].filter((r) => r.userId === userId)
    return rows.some((r) => r.kind === "accepted") && !rows.some((r) => r.kind === "blocked")
  }
  return owned || visitCachedBots(queryClient, communityKeys.channelMembers(channelId), (id) => id === userId)
}

export function isVisibleBotReplyAuthor(
  queryClient: QueryClient, channelId: string,
  authorId: string | null | undefined, viewerId: string | null | undefined, serverId?: string | null,
): boolean {
  if (!channelId || !authorId || (viewerId && authorId === viewerId)) return false
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  const resolvedServerId = serverId ?? registry.collections.channels.get(channelId)?.serverId ?? null
  return isScopedVisibleBot(queryClient, registry, channelId, resolvedServerId, authorId)
}

function resolveBotReplyTarget(
  queryClient: QueryClient,
  scope: MessageStreamScope,
  input: { content: string; authorId?: string; replyToAuthorId?: string },
): BotReplyTtftTarget | null {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return null
  const serverId = scope.kind === "channel" ? scope.serverId : null
  const dmMembers = scope.kind === "dm"
    ? new Set<string>([
      ...(registry.collections.channels.get(scope.id)?.memberPreviewIds ?? []),
      ...[...registry.collections.channelMemberships.values()]
        .filter((r) => r.channelId === scope.id && r.relation === "access")
        .map((r) => r.userId),
    ])
    : null
  if (dmMembers && registry.collections.channels.get(scope.id)?.type === "dm") {
    for (const id of dmMembers) {
      if (id !== input.authorId && isScopedVisibleBot(queryClient, registry, scope.id, null, id)) return "direct"
    }
  }
  if (input.replyToAuthorId && isScopedVisibleBot(queryClient, registry, scope.id, serverId, input.replyToAuthorId)) {
    return "mention"
  }
  if (!input.content.includes("@")) return null

  const botIds = new Set<string>()
  visitCachedBots(queryClient, communityKeys.channelMembers(scope.id), (id) => { botIds.add(id) })
  if (serverId) {
    visitCachedBots(queryClient, communityKeys.members(serverId), (id) => { botIds.add(id) })
    for (const row of registry.collections.serverMemberships.values()) {
      if (
        row.serverId === serverId
        && isViewerOwnedBotProfile(registry.collections.profiles.get(row.userId), registry.accountId)
      ) botIds.add(row.userId)
    }
  } else if (dmMembers) {
    for (const id of dmMembers) {
      if (isScopedVisibleBot(queryClient, registry, scope.id, null, id)) botIds.add(id)
    }
  }
  const candidates = [...botIds].flatMap((id) => {
    const p = registry.collections.profiles.get(id)
    return p?.name && p.discriminator ? [{ userId: p.id, name: p.name, discriminator: p.discriminator }] : []
  })
  return candidates.length > 0 && extractMentionedUserIds(input.content, candidates).length > 0 ? "mention" : null
}

export function startBotReplyTtftForNonce(
  queryClient: QueryClient | undefined, scope: MessageStreamScope, nonce: string,
  input: { content: string; authorId?: string; replyToAuthorId?: string },
): number {
  const target = queryClient && nonce ? resolveBotReplyTarget(queryClient, scope, input) : null
  if (!target) return 0
  const token = startAnalyticsTimer(BOT_REPLY_TTFT_EVENT, BOT_REPLY_TTFT_EVENT, {
    surface: scope.kind, target, matchId: scope.id, preserve: "*",
  })
  if (!token) return 0
  markAnalyticsTimerPhase(BOT_REPLY_TTFT_EVENT, "fetch_start", scope.id)
  if (replyTtftTokenByNonce.size >= MAX_TRACKED_NONCES) {
    const oldest = replyTtftTokenByNonce.keys().next().value
    if (oldest !== undefined) replyTtftTokenByNonce.delete(oldest)
  }
  replyTtftTokenByNonce.set(nonce, token)
  return token
}

export function failBotReplyTtftForNonce(nonce: string, error: unknown): boolean {
  const token = replyTtftTokenByNonce.get(nonce) ?? 0
  if (!token) return false
  replyTtftTokenByNonce.delete(nonce)
  return failAnalyticsTimer(BOT_REPLY_TTFT_EVENT, error, token)
}

export function cancelBotReplyTtftForNonce(nonce: string): void {
  const token = replyTtftTokenByNonce.get(nonce) ?? 0
  if (!token) return
  replyTtftTokenByNonce.delete(nonce)
  cancelAnalyticsTimer(BOT_REPLY_TTFT_EVENT, token)
}

export function observeBotReplyFirstDelta(
  queryClient: QueryClient, channelId: string,
  authorId: string | null | undefined, viewerId: string | null | undefined, serverId?: string | null,
): boolean {
  if (!peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, channelId)) return false
  if (!isVisibleBotReplyAuthor(queryClient, channelId, authorId, viewerId, serverId)) return false
  markAnalyticsTimerPhase(BOT_REPLY_TTFT_EVENT, "fetch_ready", channelId)
  return true
}

export function startBotSteerAck(opts: {
  surface: BotSteerAckSurface, target: BotSteerAckTarget, matchId: string, timeoutMs?: number
}): number {
  if (!opts.matchId) return 0
  const token = startAnalyticsTimer(BOT_STEER_ACK_EVENT, BOT_STEER_ACK_EVENT, {
    surface: opts.surface, target: opts.target, matchId: opts.matchId, preserve: "*",
    timeoutMs: opts.timeoutMs ?? DEFAULT_STEER_ACK_TIMEOUT_MS, timeoutErrorCode: "ack_timeout",
  })
  if (token) markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_start", opts.matchId)
  return token
}

export function finishBotSteerAck(
  matchId: string,
  options: { outcome: "error" | "timeout" | "cancelled", errorCode?: string, token?: number },
): boolean {
  const active = matchId ? peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, matchId) : 0
  if (!active || (options.token !== undefined && active !== options.token)) return false
  return finishAnalyticsTimer(BOT_STEER_ACK_EVENT, {
    matchId, outcome: options.outcome, errorCode: options.errorCode,
  })
}

type CachedBotTaskDetailPage = {
  task?: {
    messageId?: string
    channelId?: string
    participants?: readonly { botId?: string }[]
  }
  replyChannelId?: string | null
  threadChannelId?: string | null
}

type TaskDetailSteerSignal =
  | { kind: "typing"; botId: string; channelId: string }
  | { kind: "working"; botId: string; becameWorking: boolean; workingChannelIds?: ReadonlySet<string> }
  | { kind: "offline"; botId: string }

function taskDetailMatchesChannel(page: CachedBotTaskDetailPage, channelId: string): boolean {
  return page.task?.channelId === channelId
    || page.replyChannelId === channelId
    || page.threadChannelId === channelId
}

export function observeTaskDetailSteerSignal(
  queryClient: QueryClient,
  signal: TaskDetailSteerSignal,
): boolean {
  if (!signal.botId || !hasPendingAnalyticsTimer(BOT_STEER_ACK_EVENT)) return false
  let matched = false
  for (const query of queryClient.getQueryCache().findAll({ queryKey: communityKeys.botTasks() })) {
    if (!isBotTaskDetailKey(query.queryKey) || query.getObserversCount() === 0) continue
    const raw = query.state.data as (CachedBotTaskDetailPage & { pages?: CachedBotTaskDetailPage[] }) | undefined
    const page = raw?.pages?.[0] ?? raw
    const messageId = page?.task?.messageId
    if (!messageId || !page?.task?.participants?.some((p) => p.botId === signal.botId)) continue
    if (!peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, messageId)) continue
    if (signal.kind === "offline") {
      if (finishBotSteerAck(messageId, { outcome: "error", errorCode: "bot_offline" })) matched = true
      continue
    }
    if (signal.kind === "typing") {
      if (taskDetailMatchesChannel(page, signal.channelId)) {
        markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_ready", messageId)
        notifyAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT)
        matched = true
      }
      continue
    }
    const cloneMatched = Boolean(
      signal.workingChannelIds
      && [...signal.workingChannelIds].some((cid) => taskDetailMatchesChannel(page, cid)),
    )
    if (signal.becameWorking || cloneMatched) {
      markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_ready", messageId)
      notifyAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT)
      matched = true
    }
  }
  return matched
}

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
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"

const MAX_TRACKED_NONCES = 32
const DEFAULT_STEER_ACK_TIMEOUT_MS = 10_000
const replyTtftTokenByNonce = new Map<string, number>()
const steerAckTimeouts = new Map<string, { token: number; timer: ReturnType<typeof setTimeout> }>()

function clearSteerTimeout(matchId: string, token?: number): void {
  const active = steerAckTimeouts.get(matchId)
  if (!active || (token !== undefined && active.token !== token)) return
  clearTimeout(active.timer)
  steerAckTimeouts.delete(matchId)
}

function resolveBotReplyTarget(
  queryClient: QueryClient,
  scope: MessageStreamScope,
  input: { content: string; authorId?: string; replyToAuthorId?: string },
): BotReplyTtftTarget | null {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return null
  if (scope.kind === "dm") {
    const channel = registry.collections.channels.get(scope.id)
    if (channel?.type === "dm" && (channel.memberPreviewIds ?? []).some(
      (id) => id !== input.authorId && registry.collections.profiles.get(id)?.kind === "bot",
    )) return "direct"
  }
  if (input.replyToAuthorId && registry.collections.profiles.get(input.replyToAuthorId)?.kind === "bot") {
    return "mention"
  }
  if (!input.content.includes("@")) return null
  const botCandidates = [...registry.collections.profiles.values()]
    .filter((p) => p.kind === "bot" && p.name && p.discriminator)
    .map((p) => ({ userId: p.id, name: p.name, discriminator: p.discriminator! }))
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
): boolean {
  if (!channelId || !authorId || (viewerId && authorId === viewerId)) return false
  if (!peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, channelId)) return false
  if (getCommunityDbRegistry(queryClient)?.collections.profiles.get(authorId)?.kind !== "bot") return false
  markAnalyticsTimerPhase(BOT_REPLY_TTFT_EVENT, "fetch_ready", channelId)
  return finishAnalyticsTimer(BOT_REPLY_TTFT_EVENT, { matchId: channelId, afterPaint: true })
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

export function finishBotSteerAck(
  matchId: string,
  options?: { outcome?: "ok" | "error" | "timeout" | "cancelled"; errorCode?: string; token?: number },
): boolean {
  const activeToken = matchId ? peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, matchId) : 0
  if (!activeToken || (options?.token !== undefined && activeToken !== options.token)) return false
  clearSteerTimeout(matchId, activeToken)
  const outcome = options?.outcome ?? "ok"
  return finishAnalyticsTimer(BOT_STEER_ACK_EVENT, {
    matchId, outcome, errorCode: options?.errorCode, afterPaint: outcome === "ok",
  })
}

export function failBotSteerAck(matchId: string, error: unknown, token?: number): boolean {
  if (!matchId) return false
  clearSteerTimeout(matchId, token)
  return failAnalyticsTimer(BOT_STEER_ACK_EVENT, error, token)
}

export function cancelBotSteerAck(matchId: string, token?: number): void {
  if (!matchId) return
  clearSteerTimeout(matchId, token)
  cancelAnalyticsTimer(BOT_STEER_ACK_EVENT, token, matchId)
}

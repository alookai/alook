import type {
  CommunityTypingStart,
  CommunityTypingStop,
} from "@alook/shared"
import { observeTaskDetailSteerSignal } from "@/lib/community/analytics/bot-interaction-spans"
import {
  applyTypingIndicator,
  clearTypingIndicatorForChannel,
  typingScopeKey,
} from "@/lib/community/messages/typing"
import type { TypingEventContext } from "@/lib/community/ws/handler-context"
import { getCanonicalCommunityTypingMembership } from "@/lib/community-db/sync"

export function handleTypingStart(
  event: CommunityTypingStart,
  { queryClient, viewerUserIdRef, matchesFocus, sub }: TypingEventContext,
) {
  const userId = event.userId
  const viewerId = viewerUserIdRef.current
  if (viewerId && userId === viewerId) return
  if (event.ttlMs !== undefined && event.ttlMs <= 0) {
    clearTypingIndicatorForChannel(queryClient, event.channelId, userId)
    return
  }
  observeTaskDetailSteerSignal(queryClient, {
    kind: "typing",
    botId: userId,
    channelId: event.channelId,
  })
  // Focus check: only surface typing for the currently-viewed target.
  if (!matchesFocus(event)) return
  if (getCanonicalCommunityTypingMembership(queryClient, event.channelId, userId) === false) return
  applyTypingIndicator(queryClient, typingScopeKey(event, sub), userId, event.name ?? null, event.ttlMs)
}

export function handleTypingStop(
  event: CommunityTypingStop,
  { queryClient, viewerUserIdRef }: TypingEventContext,
) {
  const userId = event.userId
  const viewerId = viewerUserIdRef.current
  if (viewerId && userId === viewerId) return
  // Always clear both ch: and dm: scopes regardless of current focus so leaving
  // and returning to a conversation cannot resurrect stale 30s wake typing.
  clearTypingIndicatorForChannel(queryClient, event.channelId, userId)
}

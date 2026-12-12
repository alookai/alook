import type {
  CommunityTypingStart,
  CommunityTypingStop,
} from "@alook/shared"
import {
  applyTypingIndicator,
  clearTypingIndicator,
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
  // Focus check: only surface typing for the currently-viewed target.
  if (!matchesFocus(event)) return
  if (getCanonicalCommunityTypingMembership(queryClient, event.channelId, userId) === false) return
  if (event.ttlMs !== undefined && event.ttlMs <= 0) {
    clearTypingIndicator(queryClient, typingScopeKey(event, sub), userId)
    return
  }
  applyTypingIndicator(queryClient, typingScopeKey(event, sub), userId, event.name ?? null, event.ttlMs)
}

export function handleTypingStop(
  event: CommunityTypingStop,
  { queryClient, viewerUserIdRef, matchesFocus, sub }: TypingEventContext,
) {
  // Symmetric with typing.start: only clear when focused on the same
  // target so a stop for a different DM doesn't wipe the local pill.
  const userId = event.userId
  const viewerId = viewerUserIdRef.current
  if (viewerId && userId === viewerId) return
  if (!matchesFocus(event)) return
  clearTypingIndicator(queryClient, typingScopeKey(event, sub), userId)
}

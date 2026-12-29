import { TYPING_INDICATOR_TIMEOUT_MS } from "@alook/shared"
import type { QueryClient } from "@tanstack/react-query"
import { getCommunityRuntime } from "@/stores/community/runtime-owner"

const MAX_TYPING_TTL_MS = 30_000
const timerKey = (scopeKey: string, userId: string) => `${scopeKey}|${userId}`

const resolveTypingTtlMs = (ttlMs?: number) =>
  typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
    ? Math.min(Math.round(ttlMs), MAX_TYPING_TTL_MS)
    : TYPING_INDICATOR_TIMEOUT_MS

function armTypingTimer(
  ui: ReturnType<typeof getCommunityRuntime>["ui"],
  timers: Map<string, ReturnType<typeof setTimeout>>,
  scopeKey: string,
  userId: string,
  ttlMs?: number,
) {
  const key = timerKey(scopeKey, userId)
  const existing = timers.get(key)
  if (existing) clearTimeout(existing)
  timers.set(key, setTimeout(() => {
    ui.setState((state) => ({ ...state, ...removeTypingUser(state, scopeKey, userId) }))
  }, resolveTypingTtlMs(ttlMs)))
}

export function typingScopeKey(
  e: { channelId: string },
  sub: { channelId?: string; dmConversationId?: string },
): string {
  return e.channelId === sub.dmConversationId ? `dm:${e.channelId}` : `ch:${e.channelId}`
}

export function applyTypingIndicator(
  queryClient: QueryClient,
  scopeKey: string,
  userId: string,
  name: string | null,
  ttlMs?: number,
) {
  const ui = getCommunityRuntime(queryClient).ui
  ui.setState((state) => {
    const nextTimers = new Map(state.typingTimers)
    armTypingTimer(ui, nextTimers, scopeKey, userId, ttlMs)
    const current = state.typingByScope.get(scopeKey)
    if (current?.has(userId) && current.get(userId) === name) {
      return { ...state, typingTimers: nextTimers }
    }
    const nextByScope = new Map(state.typingByScope)
    nextByScope.set(scopeKey, new Map(current ?? []).set(userId, name))
    return { ...state, typingByScope: nextByScope, typingTimers: nextTimers }
  })
}

export function clearTypingIndicator(queryClient: QueryClient, scopeKey: string, userId: string) {
  const ui = getCommunityRuntime(queryClient).ui
  ui.setState((state) => {
    const tKey = timerKey(scopeKey, userId)
    const existing = state.typingTimers.get(tKey)
    if (!existing && !state.typingByScope.get(scopeKey)?.has(userId)) return state
    if (existing) clearTimeout(existing)
    return { ...state, ...removeTypingUser(state, scopeKey, userId) }
  })
}

export function clearTypingIndicatorForChannel(
  queryClient: QueryClient,
  channelId: string,
  userId: string,
) {
  clearTypingIndicator(queryClient, `ch:${channelId}`, userId)
  clearTypingIndicator(queryClient, `dm:${channelId}`, userId)
}

export function clearTypingIndicatorForUser(
  queryClient: QueryClient,
  userId: string,
  preserveChannelIds?: ReadonlySet<string>,
) {
  const ui = getCommunityRuntime(queryClient).ui
  const scopes: string[] = []
  for (const [scopeKey, users] of ui.get().typingByScope) {
    if (!users.has(userId)) continue
    const sep = scopeKey.indexOf(":")
    if (sep !== -1 && preserveChannelIds?.has(scopeKey.slice(sep + 1))) continue
    scopes.push(scopeKey)
  }
  for (const scopeKey of scopes) clearTypingIndicator(queryClient, scopeKey, userId)
}

export function clearTypingIndicatorForDmPeer(
  queryClient: QueryClient,
  peerUserId: string,
  dmChannelIds: Iterable<string> = [],
) {
  const ui = getCommunityRuntime(queryClient).ui
  const explicitScopes = new Set<string>()
  for (const id of dmChannelIds) {
    explicitScopes.add(`dm:${id}`)
    explicitScopes.add(`ch:${id}`)
  }
  for (const [scopeKey, users] of ui.get().typingByScope) {
    if (scopeKey.startsWith("dm:") && users.has(peerUserId)) explicitScopes.add(scopeKey)
  }
  for (const scopeKey of explicitScopes) clearTypingIndicator(queryClient, scopeKey, peerUserId)
}

export function clearAllTypingIndicators(queryClient: QueryClient) {
  const ui = getCommunityRuntime(queryClient).ui
  ui.get().typingTimers.forEach((timer) => clearTimeout(timer))
  ui.setState((state) => ({ ...state, typingByScope: new Map(), typingTimers: new Map() }))
}

function removeTypingUser(
  state: { typingByScope: Map<string, Map<string, string | null>>; typingTimers: Map<string, ReturnType<typeof setTimeout>> },
  scopeKey: string,
  userId: string,
): Partial<{ typingByScope: Map<string, Map<string, string | null>>; typingTimers: Map<string, ReturnType<typeof setTimeout>> }> {
  const nextTimers = new Map(state.typingTimers)
  nextTimers.delete(timerKey(scopeKey, userId))
  const current = state.typingByScope.get(scopeKey)
  if (!current?.has(userId)) return { typingTimers: nextTimers }
  const nextMap = new Map(current)
  nextMap.delete(userId)
  const nextByScope = new Map(state.typingByScope)
  if (nextMap.size === 0) nextByScope.delete(scopeKey)
  else nextByScope.set(scopeKey, nextMap)
  return { typingByScope: nextByScope, typingTimers: nextTimers }
}

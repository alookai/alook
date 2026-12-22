import type { CommunityResourceProfile } from "@alook/shared"
import type { QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "./collections"

type ChannelScopedBotState = {
  botsByChannel: Map<string, Set<string>>
  revisionByChannel: Map<string, number>
  listenersByChannel: Map<string, Set<() => void>>
}

const storesByOwner = new WeakMap<object, ChannelScopedBotState>()

function ownerFor(queryClient: QueryClient): { owner: object; lifecycle?: { get: () => { active: boolean }; subscribe: (cb: () => void) => { unsubscribe: () => void } } } {
  const registry = getCommunityDbRegistry(queryClient)
  return registry ? { owner: registry, lifecycle: registry.runtime.lifecycle } : { owner: queryClient }
}

function notifyChannel(state: ChannelScopedBotState, channelId: string): void {
  state.revisionByChannel.set(channelId, (state.revisionByChannel.get(channelId) ?? 0) + 1)
  const listeners = state.listenersByChannel.get(channelId)
  if (!listeners) return
  for (const listener of listeners) listener()
}

function getOrCreateStore(queryClient: QueryClient): ChannelScopedBotState {
  const { owner, lifecycle } = ownerFor(queryClient)
  let state = storesByOwner.get(owner)
  if (!state) {
    state = {
      botsByChannel: new Map(),
      revisionByChannel: new Map(),
      listenersByChannel: new Map(),
    }
    storesByOwner.set(owner, state)
    if (lifecycle) {
      const targetState = state
      const sub = lifecycle.subscribe(() => {
        if (lifecycle.get().active) return
        const channels = [...targetState.botsByChannel.keys()]
        targetState.botsByChannel.clear()
        for (const channelId of channels) notifyChannel(targetState, channelId)
        sub.unsubscribe()
        storesByOwner.delete(owner)
      })
    }
  }
  return state
}

export function recordChannelScopedProfileBots(
  queryClient: QueryClient,
  channelId: string,
  profiles: readonly Pick<CommunityResourceProfile, "id" | "kind">[],
): void {
  if (!channelId || profiles.length === 0) return
  const state = getOrCreateStore(queryClient)
  let bots = state.botsByChannel.get(channelId)
  let changed = false
  for (const profile of profiles) {
    if (profile.kind === "bot") {
      if (!bots) {
        bots = new Set()
        state.botsByChannel.set(channelId, bots)
      }
      if (!bots.has(profile.id)) {
        bots.add(profile.id)
        changed = true
      }
    } else if (bots?.delete(profile.id)) {
      changed = true
    }
  }
  if (bots && bots.size === 0) state.botsByChannel.delete(channelId)
  if (changed) notifyChannel(state, channelId)
}

export function revokeScopedBotVisibility(queryClient: QueryClient, userId: string): void {
  const state = storesByOwner.get(ownerFor(queryClient).owner)
  if (!state || !userId) return
  for (const [channelId, bots] of state.botsByChannel) {
    if (!bots.delete(userId)) continue
    if (bots.size === 0) state.botsByChannel.delete(channelId)
    notifyChannel(state, channelId)
  }
}

export function clearChannelScopedBotVisibility(
  queryClient: QueryClient,
  channelIds: Iterable<string>,
): void {
  const state = storesByOwner.get(ownerFor(queryClient).owner)
  if (!state) return
  for (const channelId of channelIds) {
    if (!state.botsByChannel.delete(channelId)) continue
    notifyChannel(state, channelId)
  }
}

export function getChannelScopedBotIds(
  queryClient: QueryClient | undefined,
  channelId: string | undefined,
): ReadonlySet<string> | undefined {
  if (!queryClient || !channelId) return undefined
  return storesByOwner.get(ownerFor(queryClient).owner)?.botsByChannel.get(channelId)
}

export function getChannelScopedBotRevision(
  queryClient: QueryClient | undefined,
  channelId: string | undefined,
): number {
  if (!queryClient || !channelId) return 0
  return storesByOwner.get(ownerFor(queryClient).owner)?.revisionByChannel.get(channelId) ?? 0
}

export function subscribeChannelScopedBotVisibility(
  queryClient: QueryClient,
  channelId: string,
  listener: () => void,
): () => void {
  const state = getOrCreateStore(queryClient)
  let listeners = state.listenersByChannel.get(channelId)
  if (!listeners) {
    listeners = new Set()
    state.listenersByChannel.set(channelId, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = state.listenersByChannel.get(channelId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) state.listenersByChannel.delete(channelId)
  }
}

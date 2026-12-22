import type { CommunityResourceProfile } from "@alook/shared"
import { createStore, type Store } from "@tanstack/store"

type ServerBotVisibilityMap = ReadonlyMap<string, ReadonlySet<string>>
export type ServerBotVisibilityStore = Store<ServerBotVisibilityMap>

export function createServerBotVisibilityStore(): ServerBotVisibilityStore {
  return createStore<ServerBotVisibilityMap>(new Map())
}

export function recordServerScopedProfileBots(
  store: ServerBotVisibilityStore,
  serverId: string,
  profiles: readonly Pick<CommunityResourceProfile, "id" | "kind">[],
): void {
  if (!serverId || profiles.length === 0) return
  const current = store.get()
  const existing = current.get(serverId)
  let nextSet: Set<string> | null = null
  for (const profile of profiles) {
    const has = nextSet ? nextSet.has(profile.id) : Boolean(existing?.has(profile.id))
    if (profile.kind === "bot" && !has) {
      nextSet ??= new Set(existing)
      nextSet.add(profile.id)
    } else if (profile.kind !== "bot" && has) {
      nextSet ??= new Set(existing)
      nextSet.delete(profile.id)
    }
  }
  if (!nextSet) return
  const next = new Map(current)
  if (nextSet.size > 0) next.set(serverId, nextSet)
  else next.delete(serverId)
  store.setState(() => next)
}

export function revokeScopedBotVisibility(
  store: ServerBotVisibilityStore,
  userId: string,
  serverId?: string,
): void {
  if (!userId) return
  const current = store.get()
  let next: Map<string, ReadonlySet<string>> | null = null
  const targets = serverId !== undefined ? [serverId] : [...current.keys()]
  for (const sid of targets) {
    const bots = current.get(sid)
    if (!bots?.has(userId)) continue
    next ??= new Map(current)
    const updated = new Set(bots)
    updated.delete(userId)
    if (updated.size > 0) next.set(sid, updated)
    else next.delete(sid)
  }
  if (next) store.setState(() => next)
}

export function clearServerScopedBotVisibility(
  store: ServerBotVisibilityStore,
  serverId: string,
): void {
  const current = store.get()
  if (!current.has(serverId)) return
  const next = new Map(current)
  next.delete(serverId)
  store.setState(() => next)
}

export function clearAllServerScopedBotVisibility(store: ServerBotVisibilityStore | undefined): void {
  if (store && store.get().size > 0) store.setState(() => new Map())
}

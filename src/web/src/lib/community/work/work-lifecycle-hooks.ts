import type { QueryClient } from "@tanstack/react-query"

export type WorkPersistedMessagePayload = {
  channelId: string
  clientNonce?: string | null
  embeds?: readonly unknown[] | null
  createdAt?: string
}

export type WorkLifecycleHooks = {
  onResetAccount?: (queryClient: QueryClient | null) => void
  onPruneChannel?: (queryClient: QueryClient, channelId: string) => void
  onMessagePersisted?: (queryClient: QueryClient, payload: WorkPersistedMessagePayload) => void
  onInvalidatePrefs?: () => void
  onMarkChannelsRead?: (channelIds: readonly string[] | "all") => void
}

const registeredHooks = new Map<string, WorkLifecycleHooks>()

export function registerWorkLifecycleHooks(key: string, hooks: WorkLifecycleHooks): () => void {
  registeredHooks.set(key, hooks)
  return () => {
    if (registeredHooks.get(key) === hooks) {
      registeredHooks.delete(key)
    }
  }
}

export function runWorkAccountResetHooks(queryClient: QueryClient | null): void {
  for (const hooks of registeredHooks.values()) {
    hooks.onResetAccount?.(queryClient)
  }
}

export function runWorkPruneChannelHooks(queryClient: QueryClient, channelId: string): void {
  for (const hooks of registeredHooks.values()) {
    hooks.onPruneChannel?.(queryClient, channelId)
  }
}

export function runWorkMessagePersistedHooks(
  queryClient: QueryClient,
  payload: WorkPersistedMessagePayload,
): void {
  for (const hooks of registeredHooks.values()) {
    hooks.onMessagePersisted?.(queryClient, payload)
  }
}

export function runWorkPrefsInvalidateHooks(): void {
  for (const hooks of registeredHooks.values()) {
    hooks.onInvalidatePrefs?.()
  }
}

export function runWorkChannelsMarkedReadHooks(channelIds: readonly string[] | "all"): void {
  for (const hooks of registeredHooks.values()) {
    hooks.onMarkChannelsRead?.(channelIds)
  }
}

"use client"

import { createStore, useSelector } from "@tanstack/react-store"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"

const OFFLINE_AUTH_STORE = createStore<unknown>(null)

export function useCommunityOnlineAccount(registry: CommunityDbRegistry | null): boolean {
  return useSelector(
    registry ? registry.authenticationBindings : OFFLINE_AUTH_STORE,
    () => Boolean(registry?.isOnlineAccount()),
  )
}

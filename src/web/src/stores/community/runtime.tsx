"use client"

import { createContext, useContext, useMemo, type ReactNode } from "react"
import { createStoreContext } from "@tanstack/react-store"
import type { CommunityRuntime } from "./runtime-owner"
import type { UserSettingsInitialTab } from "./ui-store"
export type { CommunityRuntime } from "./runtime-owner"
export { bindCommunityTransport, getCommunityRuntime, readCurrentCommunityChannelMeta } from "./runtime-owner"

const { StoreProvider, useStoreContext } = createStoreContext<{ runtime: CommunityRuntime }>()
const OptionalCommunityRuntimeContext = createContext<CommunityRuntime | null>(null)

export function CommunityRuntimeProvider({
  value,
  children,
}: {
  value: { runtime: CommunityRuntime }
  children?: ReactNode
}) {
  return (
    <OptionalCommunityRuntimeContext value={value.runtime}>
      <StoreProvider value={value}>{children}</StoreProvider>
    </OptionalCommunityRuntimeContext>
  )
}
export const useCommunityRuntime = () => useStoreContext().runtime

export function useOptionalMediaOverlaysPreload(): () => void {
  const runtime = useContext(OptionalCommunityRuntimeContext)
  return useMemo(() => () => {
    runtime?.ui.get().uiHandlers.preloadMediaOverlays?.()
  }, [runtime])
}

export function useOptionalOpenUserSettings(): ((initialTab?: UserSettingsInitialTab) => void) | undefined {
  const runtime = useContext(OptionalCommunityRuntimeContext)
  return useMemo(() => {
    if (!runtime) return undefined
    return (initialTab?: UserSettingsInitialTab) => {
      runtime.ui.get().uiHandlers.openUserSettings?.(initialTab)
    }
  }, [runtime])
}

"use client"

import { createContext, useContext } from "react"

export type DesktopTabNavigationBridge = Readonly<{
  openInTab: (href: string, options?: { activate?: boolean }) => void
  closeActiveTab: () => void
  openNewTab: () => void
  reopenClosedTab: () => void
  promoteWorkDraftTab: (channelId: string, title?: string) => void
  peekSilentRestoreAnchorSeq: (routeKey: string) => number | null
  clearSilentRestoreAnchorSeq: (routeKey: string) => void
}>

export const DesktopTabsActionsContext = createContext<DesktopTabNavigationBridge | null>(null)

export function useOptionalDesktopTabActions(): DesktopTabNavigationBridge | null {
  return useContext(DesktopTabsActionsContext)
}

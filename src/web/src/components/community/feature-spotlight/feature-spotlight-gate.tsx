"use client"

import { memo, useCallback, useContext } from "react"
import { QueryClientContext, useQueryClient } from "@tanstack/react-query"
import { canManageServer } from "@alook/shared"
import type {
  AppAction,
  AppActionDialogId,
  AppActionServerSettingsTab,
  AppActionUserSettingsTab,
} from "@alook/shared/app-action"
import type {
  FeatureSpotlightCatalogEntry,
  FeatureSpotlightSlide,
  SpotlightCta,
} from "@alook/shared/feature-spotlight"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  openCreateGroupDmDialog,
  openCreateServerDialog,
} from "@/hooks/community/use-community-dialog-triggers"
import { useFeatureSpotlight } from "@/hooks/community/use-feature-spotlight"
import { openQuickSwitcher } from "@/hooks/community/use-quick-switcher-shortcut"
import { useViewerServerRole } from "@/hooks/community/use-servers"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { dispatchAppAction } from "@/lib/community/app-action-dispatch"
import { serverRootHref } from "@/lib/community/navigation/community-route"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityStore } from "@/stores/community"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityPreviewNavigation } from "../shell/community-preview-navigation"

type SpotlightActionCta = Exclude<SpotlightCta, { readonly type: "none" }>

const LazyFeatureSpotlightDialog = createPreloadableLazy(
  () => import("./feature-spotlight-dialog").then((mod) => mod.FeatureSpotlightDialog),
  undefined,
  { stage: "feature spotlight", silent: true },
).Component

function toAppAction(cta: SpotlightActionCta): AppAction {
  switch (cta.type) {
    case "open_settings":
      return { type: "open_settings", tab: cta.tab }
    case "open_server_settings":
      return { type: "open_server_settings", tab: cta.tab, fallbackTab: cta.fallbackTab }
    case "open_dialog":
      return { type: "open_dialog", dialogId: cta.dialogId }
    case "open_panel":
      return { type: "open_panel", panelId: cta.panelId }
    case "navigate_internal":
      return { type: "navigate_internal", path: cta.path }
  }
}

function FeatureSpotlightGateLive({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
}: {
  readonly accountId: string
  readonly breakpoint: Breakpoint
  readonly hasActiveShellOverlay: boolean
}) {
  const queryClient = useQueryClient()
  const currentServerId = useCommunityStore((s) => s.currentServerId)
  const currentServerRole = useViewerServerRole(currentServerId, accountId)
  const { open, activeSpotlight, dismissSpotlight, handleOpenChange } = useFeatureSpotlight({
    accountId,
    breakpoint,
    hasActiveShellOverlay,
  })

  const handleCtaAction = useCallback((
    _spotlight: FeatureSpotlightCatalogEntry,
    _slide: FeatureSpotlightSlide,
    cta: SpotlightActionCta,
  ) => {
    const startedAtMs = Date.now()
    const runtime = getCommunityRuntime(queryClient)
    const navigate = (path: string) => {
      runtime.ui.actions.setCurrentChannelId(null)
      runtime.ui.get().uiHandlers.navigatePath?.(path)
    }
    const openSettings = (tab: AppActionUserSettingsTab) => {
      runtime.ui.get().uiHandlers.openUserSettings?.(tab)
    }
    const openServerSettings = (tab: AppActionServerSettingsTab): boolean => {
      if (!currentServerId) return false
      if (tab !== "notifications" && !canManageServer(currentServerRole)) return false
      const href = `${serverRootHref(currentServerId)}?settings=1&section=${encodeURIComponent(tab)}`
      runtime.ui.get().uiHandlers.navigatePath?.(href)
      return true
    }
    const openDialog = (dialogId: AppActionDialogId) => {
      if (dialogId === "quick-switcher") {
        openQuickSwitcher()
      } else if (dialogId === "add-friend") {
        navigate("/c/me/friends?tab=new")
      } else if (dialogId === "create-server") {
        openCreateServerDialog()
      } else if (dialogId === "create-group-dm") {
        openCreateGroupDmDialog(navigate)
      }
    }

    dispatchAppAction(toAppAction(cta), {
      source: "spotlight",
      isMobile: breakpoint === "mobile",
      currentPathname: typeof window !== "undefined" ? window.location.pathname : undefined,
      startedAtMs,
      openTasksPanel: () => runtime.ui.actions.openTasksPanel(),
      navigate,
      openSettings,
      openServerSettings,
      openDialog,
    })
  }, [breakpoint, currentServerId, currentServerRole, queryClient])

  if (!open || !activeSpotlight) return null

  return (
    <LazyFeatureSpotlightDialog
      loadControl={{ active: open }}
      open={open}
      onOpenChange={handleOpenChange}
      spotlight={activeSpotlight}
      onDismiss={dismissSpotlight}
      onCtaAction={handleCtaAction}
    />
  )
}

export const FeatureSpotlightGate = memo(function FeatureSpotlightGate({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
}: {
  readonly accountId: string
  readonly breakpoint: Breakpoint
  readonly hasActiveShellOverlay: boolean
}) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()

  if (!hydratedClient || isPreview || !queryClient || !registry || !accountId) {
    return null
  }

  return (
    <FeatureSpotlightGateLive
      accountId={accountId}
      breakpoint={breakpoint}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
})

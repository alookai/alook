"use client"

import { useEffect, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  APP_ACTION_PANEL_BASE_PATH,
  parseOpenPanelDeepLink,
} from "@alook/shared/app-action"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunityNavigationController } from "@/contexts/community/route-frame"
import { dispatchAppAction } from "@/lib/community/app-action-dispatch"
import { getCommunityRuntime } from "@/stores/community/runtime"

export function useAppActionUrlConsumer(
  publishedHref: string,
  breakpoint: Breakpoint,
  navigation: Pick<CommunityNavigationController, "replace">,
): void {
  const queryClient = useQueryClient()
  const lastConsumedRef = useRef<string | null>(null)

  useEffect(() => {
    const action = parseOpenPanelDeepLink(publishedHref)
    if (!action) {
      lastConsumedRef.current = null
      return
    }
    if (lastConsumedRef.current === publishedHref) return
    lastConsumedRef.current = publishedHref

    const startedAtMs = Date.now()
    dispatchAppAction(action, {
      source: "url",
      isMobile: breakpoint === "mobile",
      currentPathname: APP_ACTION_PANEL_BASE_PATH,
      openTasksPanel: () => getCommunityRuntime(queryClient).ui.actions.openTasksPanel(),
      navigate: (path) => navigation.replace(path),
      startedAtMs,
    })
    navigation.replace(APP_ACTION_PANEL_BASE_PATH)
  }, [breakpoint, navigation, publishedHref, queryClient])
}

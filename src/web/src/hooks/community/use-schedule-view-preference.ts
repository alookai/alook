"use client"

import { useCallback, useState, useSyncExternalStore } from "react"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "@/lib/community/navigation/navigation-memory"
import type { ScheduleViewMode } from "@/lib/community/bots/schedule"

const SCHEDULE_VIEW_PREFIX = "community:scheduleView:"

export function scheduleViewStorageKey(accountId: string): string {
  return `${SCHEDULE_VIEW_PREFIX}${accountId}`
}

function parseScheduleViewPreference(raw: string | null): ScheduleViewMode | null {
  return raw === "week" || raw === "agenda" ? raw : null
}

function readScheduleViewPreference(accountId: string | null): ScheduleViewMode | null {
  if (!accountId) return null
  return parseScheduleViewPreference(readNavigationMemory(scheduleViewStorageKey(accountId)))
}

export function useScheduleViewPreference(): {
  view: ScheduleViewMode
  setView: (nextView: ScheduleViewMode) => void
  ready: boolean
} {
  const breakpoint = useBreakpoint()
  const registry = useOptionalCommunityDbRegistry()
  const accountId = registry?.accountId ?? null
  const [fallbackOverride, setFallbackOverride] = useState<ScheduleViewMode | null>(null)

  const storedPreference = useSyncExternalStore(
    subscribeNavigationMemory,
    () => readScheduleViewPreference(accountId),
    () => null,
  )

  const defaultView: ScheduleViewMode = breakpoint === "mobile" ? "agenda" : "week"
  const view: ScheduleViewMode = (accountId ? storedPreference : fallbackOverride) ?? defaultView

  const setView = useCallback(
    (nextView: ScheduleViewMode) => {
      if (accountId) {
        writeNavigationMemory(scheduleViewStorageKey(accountId), nextView)
      } else {
        setFallbackOverride(nextView)
      }
    },
    [accountId],
  )

  return {
    view,
    setView,
    ready: breakpoint !== "unknown",
  }
}

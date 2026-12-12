"use client"

import { compareAsciiSqliteBinary } from "@alook/shared"
import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import {
  POST_BOOT_HYDRATION_IDLE_MS,
  usePostBootHydration,
} from "@/hooks/community/use-post-boot-hydration"
import type { DM, GroupDmMemberPreview, Presence } from "@/lib/community/models/people"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { communityKeys } from "@/lib/query-keys"

export type UserBarPinnedDmSnapState = "expanded" | "collapsed"

export const USER_BAR_PINNED_DM_STORAGE_KEY = "alook:user-bar:pinned-dm-drawer-state"
export const PINNED_DM_POST_BOOT_IDLE_MS = POST_BOOT_HYDRATION_IDLE_MS

export type UserBarPinnedDmItem = {
  id: string
  kind: "dm" | "group_dm"
  name: string
  userId: string
  avatar: string
  presence?: Presence
  memberPreviews?: readonly GroupDmMemberPreview[]
  unread: boolean
  active: boolean
}

const EMPTY_ITEMS: readonly UserBarPinnedDmItem[] = Object.freeze([])

const listeners = new Set<() => void>()

function parseSnapState(raw: string | null): UserBarPinnedDmSnapState {
  return raw === "collapsed" ? "collapsed" : "expanded"
}

export function readPinnedDmSnapState(): UserBarPinnedDmSnapState {
  if (typeof window === "undefined") return "expanded"
  try {
    return parseSnapState(window.localStorage.getItem(USER_BAR_PINNED_DM_STORAGE_KEY))
  } catch {
    return "expanded"
  }
}

export function writePinnedDmSnapState(next: UserBarPinnedDmSnapState): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(USER_BAR_PINNED_DM_STORAGE_KEY, next)
  } catch {
    // Ignore storage write failures in restricted environments.
  }
  for (const listener of listeners) listener()
}

function subscribePinnedDmSnapState(listener: () => void): () => void {
  listeners.add(listener)
  if (typeof window === "undefined") {
    return () => { listeners.delete(listener) }
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === USER_BAR_PINNED_DM_STORAGE_KEY) {
      listener()
    }
  }
  window.addEventListener("storage", onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

function getServerSnapState(): UserBarPinnedDmSnapState {
  return "expanded"
}

export function selectPinnedDmDockItems(
  dms: readonly DM[],
  activeDmId: string | null,
  blockedUserIds?: ReadonlySet<string>,
): readonly UserBarPinnedDmItem[] {
  const pinned = dms.filter((dm) => Boolean(dm.pinnedAt))
  if (pinned.length === 0) return EMPTY_ITEMS

  const sorted = [...pinned].sort((left, right) => {
    const pinnedOrder = (right.pinnedAt ?? "").localeCompare(left.pinnedAt ?? "")
    if (pinnedOrder !== 0) return pinnedOrder
    const activityOrder = (right.activityAt ?? "").localeCompare(left.activityAt ?? "")
    if (activityOrder !== 0) return activityOrder
    return compareAsciiSqliteBinary(left.id, right.id)
  })

  return sorted.map((dm) => {
    const isGroup = dm.kind === "group_dm"
    const isBlocked = !isGroup && Boolean(blockedUserIds?.has(dm.userId))
    const active = activeDmId === dm.id
    const unread = selectUnreadPresentation({
      accountUnread: dm.unread === true,
      active,
      suppressed: isBlocked,
    }).showDot

    return {
      id: dm.id,
      kind: isGroup ? "group_dm" : "dm",
      name: dm.name,
      userId: dm.userId,
      avatar: dm.avatar,
      presence: isGroup || isBlocked ? undefined : dm.status,
      memberPreviews: isGroup ? dm.memberPreviews : undefined,
      unread,
      active,
    }
  })
}

const DMS_QUERY_KEY = communityKeys.dms()

export function useShellPinnedDmsController({
  activeDmId,
  onPickDm,
  isHomeRoute = false,
  eagerFetch = true,
}: {
  activeDmId: string | null
  onPickDm: (dmId: string) => void
  isHomeRoute?: boolean
  eagerFetch?: boolean
}) {
  // Keep GET /api/community/users/me/dms off the /c/channels/* critical boot
  // window: subscribe passively to cached/IDB-projected DMs immediately, and
  // enable background hydration only after in-flight boot queries stay quiet.
  const hydrateDms = usePostBootHydration({
    eager: eagerFetch,
    queryKey: DMS_QUERY_KEY,
    idleMs: PINNED_DM_POST_BOOT_IDLE_MS,
  })
  const { dms } = useDms(hydrateDms, true)
  const { blocked } = useFriends({ enabled: false })
  const persistedSnapState = useSyncExternalStore(
    subscribePinnedDmSnapState,
    readPinnedDmSnapState,
    getServerSnapState,
  )
  const [homeOverride, setHomeOverride] = useState<{
    active: boolean
    snapState: UserBarPinnedDmSnapState | null
  }>({ active: isHomeRoute, snapState: null })

  if (homeOverride.active !== isHomeRoute) {
    setHomeOverride({ active: isHomeRoute, snapState: null })
  }

  const snapState: UserBarPinnedDmSnapState = isHomeRoute
    ? (homeOverride.active ? homeOverride.snapState : null) ?? "collapsed"
    : persistedSnapState

  const blockedUserIds = useMemo(() => {
    if (blocked.length === 0) return undefined
    return new Set(blocked.map((entry) => entry.userId ?? entry.id))
  }, [blocked])

  const items = useMemo(
    () => selectPinnedDmDockItems(dms, activeDmId, blockedUserIds),
    [activeDmId, blockedUserIds, dms],
  )

  const setSnapState = useCallback((next: UserBarPinnedDmSnapState) => {
    if (isHomeRoute) {
      setHomeOverride({ active: true, snapState: next })
      return
    }
    writePinnedDmSnapState(next)
  }, [isHomeRoute])

  const toggleSnapState = useCallback(() => {
    if (isHomeRoute) {
      setHomeOverride((current) => {
        const effective = (current.active ? current.snapState : null) ?? "collapsed"
        return {
          active: true,
          snapState: effective === "expanded" ? "collapsed" : "expanded",
        }
      })
      return
    }
    writePinnedDmSnapState(readPinnedDmSnapState() === "expanded" ? "collapsed" : "expanded")
  }, [isHomeRoute])

  return useMemo(() => ({
    items,
    snapState,
    setSnapState,
    toggleSnapState,
    onPickDm,
  }), [items, onPickDm, setSnapState, snapState, toggleSnapState])
}

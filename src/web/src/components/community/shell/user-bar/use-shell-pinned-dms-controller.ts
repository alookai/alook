"use client"

import { compareAsciiSqliteBinary } from "@alook/shared"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import type { DM, GroupDmMemberPreview, Presence } from "@/lib/community/models/people"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"

export type UserBarPinnedDmSnapState = "expanded" | "collapsed"

export const USER_BAR_PINNED_DM_STORAGE_KEY = "alook:user-bar:pinned-dm-drawer-state"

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
      muted: isBlocked,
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

export function useShellPinnedDmsController({
  activeDmId,
  onPickDm,
}: {
  activeDmId: string | null
  onPickDm: (dmId: string) => void
}) {
  const { dms } = useDms()
  const { blocked } = useFriends({ enabled: false })
  const snapState = useSyncExternalStore(
    subscribePinnedDmSnapState,
    readPinnedDmSnapState,
    getServerSnapState,
  )

  const blockedUserIds = useMemo(() => {
    if (blocked.length === 0) return undefined
    return new Set(blocked.map((entry) => entry.userId ?? entry.id))
  }, [blocked])

  const items = useMemo(
    () => selectPinnedDmDockItems(dms, activeDmId, blockedUserIds),
    [activeDmId, blockedUserIds, dms],
  )

  const setSnapState = useCallback((next: UserBarPinnedDmSnapState) => {
    writePinnedDmSnapState(next)
  }, [])

  const toggleSnapState = useCallback(() => {
    writePinnedDmSnapState(readPinnedDmSnapState() === "expanded" ? "collapsed" : "expanded")
  }, [])

  return useMemo(() => ({
    items,
    snapState,
    setSnapState,
    toggleSnapState,
    onPickDm,
  }), [items, onPickDm, setSnapState, snapState, toggleSnapState])
}

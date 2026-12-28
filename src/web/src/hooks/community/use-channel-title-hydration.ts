"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { webSdk } from "@/lib/alook-sdk"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { useChannelsByIds, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { normalizeSidechatTopic } from "@/lib/community/channels/dm-cache"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

const MAX_CHANNEL_TITLE_HYDRATE_BATCH = 8
const MAX_CHANNEL_TITLE_SETTLED = 500

type TitleHydrationTracker = {
  epoch: number
  inFlight: Set<string>
  settled: Set<string>
  waiters: Set<() => void>
}
type SelectedChannelTitles = ReadonlyArray<readonly [string, string | undefined, boolean]>

const hydrationTrackers = new WeakMap<CommunityDbRegistry, TitleHydrationTracker>()
const EMPTY_SELECTED_TITLES: SelectedChannelTitles = Object.freeze([])

const absentTitleStore = createStore({
  channelTitleById: new Map<string, string>(),
  channelAccessScopes: new Map<string, { revoked?: boolean }>(),
  profileAccountEpoch: 0,
})

function getTracker(registry: CommunityDbRegistry, epoch: number): TitleHydrationTracker {
  let tracker = hydrationTrackers.get(registry)
  if (!tracker) {
    tracker = { epoch, inFlight: new Set(), settled: new Set(), waiters: new Set() }
    hydrationTrackers.set(registry, tracker)
  } else if (tracker.epoch !== epoch) {
    tracker.epoch = epoch
    tracker.inFlight.clear()
    tracker.settled.clear()
    tracker.waiters.clear()
  }
  return tracker
}

export function recordSettledChannelTitle(
  settled: Set<string>,
  channelId: string,
  maxSize = MAX_CHANNEL_TITLE_SETTLED,
): void {
  settled.delete(channelId)
  settled.add(channelId)
  if (settled.size > maxSize) {
    const oldest = settled.values().next().value
    if (oldest !== undefined) settled.delete(oldest)
  }
}

function sameSelectedTitles(left: SelectedChannelTitles, right: SelectedChannelTitles): boolean {
  return left === right || (
    left.length === right.length
    && left.every(([id, title, revoked], i) => (
      id === right[i]?.[0] && title === right[i]?.[1] && revoked === right[i]?.[2]
    ))
  )
}

export function useResolvedChannelTitles(
  channelIds: readonly string[],
  enabled: boolean,
): ReadonlyMap<string, { name?: string | null }> {
  const registry = useOptionalCommunityDbRegistry()
  const previewProfiles = useCommunityPreviewProfiles()
  const active = enabled && !previewProfiles && channelIds.length > 0
  const channelsById = useChannelsByIds(channelIds, active)
  const wsStore = active ? (registry?.runtime.ws ?? absentTitleStore) : absentTitleStore
  const wsTitles = useSelector(
    wsStore,
    (state): SelectedChannelTitles => (
      !active
        ? EMPTY_SELECTED_TITLES
        : channelIds.map((id) => [
            id,
            state.channelTitleById.get(id),
            Boolean(state.channelAccessScopes.get(id)?.revoked),
          ] as const)
    ),
    { compare: sameSelectedTitles },
  )
  const accountEpoch = useSelector(wsStore, (state) => state.profileAccountEpoch)
  const [batchTick, setBatchTick] = useState(0)

  const missingIdsKey = useMemo(() => {
    if (!active) return ""
    return wsTitles
      .filter(([id, wsTitle, revoked]) => (
        !revoked && !normalizeSidechatTopic(wsTitle) && !normalizeSidechatTopic(channelsById.get(id)?.name)
      ))
      .map(([id]) => id)
      .join("\0")
  }, [active, channelsById, wsTitles])
  const missingIdsKeyRef = useRef(missingIdsKey)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    missingIdsKeyRef.current = missingIdsKey
    if (!active || !registry || !missingIdsKey) return
    if (!registry.runtime.lifecycle?.get().active || !registry.isOnlineAccount?.()) return
    const tracker = getTracker(registry, accountEpoch)
    const unsettled = missingIdsKey
      .split("\0")
      .filter((id) => id && !tracker.inFlight.has(id) && !tracker.settled.has(id))
    if (unsettled.length === 0) return
    const availableSlots = Math.max(0, MAX_CHANNEL_TITLE_HYDRATE_BATCH - tracker.inFlight.size)
    if (availableSlots === 0) {
      const wake = () => {
        if (mountedRef.current) setBatchTick((tick) => tick + 1)
      }
      tracker.waiters.add(wake)
      return () => {
        tracker.waiters.delete(wake)
      }
    }
    const toFetch = unsettled.slice(0, availableSlots)
    let remaining = toFetch.length
    for (const channelId of toFetch) {
      tracker.inFlight.add(channelId)
      void webSdk.channels
        .get<{ name?: string | null }>(channelId)
        .then((channel) => {
          if (
            !registry.runtime.lifecycle?.get().active
            || registry.runtime.ws.get().profileAccountEpoch !== accountEpoch
          ) return
          const title = normalizeSidechatTopic(channel?.name)
          if (title) registry.runtime.ws.actions.setChannelTitle(channelId, title)
        })
        .catch(() => undefined)
        .finally(() => {
          if (tracker.epoch !== accountEpoch) return
          tracker.inFlight.delete(channelId)
          recordSettledChannelTitle(tracker.settled, channelId)
          if (tracker.waiters.size > 0) {
            const pendingWaiters = [...tracker.waiters]
            tracker.waiters.clear()
            for (const wake of pendingWaiters) wake()
          }
          remaining -= 1
          if (remaining === 0 && mountedRef.current) {
            const hasMoreUnsettled = missingIdsKeyRef.current
              .split("\0")
              .some((id) => id && !tracker.inFlight.has(id) && !tracker.settled.has(id))
            if (hasMoreUnsettled) setBatchTick((tick) => tick + 1)
          }
        })
    }
  }, [accountEpoch, active, batchTick, missingIdsKey, registry])

  return useMemo(() => {
    let merged: Map<string, { name?: string | null }> | null = null
    for (const [id, wsTitle] of wsTitles) {
      if (normalizeSidechatTopic(wsTitle) && !normalizeSidechatTopic((merged ?? channelsById).get(id)?.name)) {
        (merged ??= new Map(channelsById)).set(id, { name: wsTitle })
      }
    }
    return merged ?? channelsById
  }, [channelsById, wsTitles])
}

"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { onlineManager } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import { webSdk } from "@/lib/alook-sdk"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { useChannelsByIds, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { normalizeSidechatTopic } from "@/lib/community/channels/dm-cache"
import { isNonRetriableCommunityReadError } from "@/lib/community/navigation/conversation-read"
import { isAbortError } from "@/lib/errors"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

const MAX_CHANNEL_TITLE_HYDRATE_BATCH = 8
const MAX_CHANNEL_TITLE_SETTLED = 500

type TitleHydrationTracker = {
  epoch: number
  reconnectKey: string
  retryEpoch: number
  inFlight: Set<string>
  settled: Set<string>
  failed: Set<string>
  waiters: Set<() => void>
}
type SelectedChannelTitles = ReadonlyArray<readonly [string, string | undefined, boolean]>

const hydrationTrackers = new WeakMap<CommunityDbRegistry, TitleHydrationTracker>()
const EMPTY_SELECTED_TITLES: SelectedChannelTitles = Object.freeze([])

const absentTitleStore = createStore({
  channelTitleById: new Map<string, string>(),
  channelAccessScopes: new Map<string, { revoked?: boolean }>(),
  profileAccountEpoch: 0,
  disconnectEpoch: 0,
  accessConnected: false,
})

function getTracker(
  registry: CommunityDbRegistry,
  epoch: number,
  reconnectKey: string,
  accessConnected: boolean,
): TitleHydrationTracker {
  let tracker = hydrationTrackers.get(registry)
  if (!tracker) {
    tracker = {
      epoch,
      reconnectKey,
      retryEpoch: 0,
      inFlight: new Set(),
      settled: new Set(),
      failed: new Set(),
      waiters: new Set(),
    }
    hydrationTrackers.set(registry, tracker)
  } else if (tracker.epoch !== epoch) {
    tracker.epoch = epoch
    tracker.reconnectKey = reconnectKey
    tracker.retryEpoch = 0
    tracker.inFlight.clear()
    tracker.settled.clear()
    tracker.failed.clear()
    tracker.waiters.clear()
  } else if (tracker.reconnectKey !== reconnectKey) {
    tracker.reconnectKey = reconnectKey
    if (accessConnected) {
      tracker.retryEpoch += 1
      tracker.failed.clear()
    }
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
  const disconnectEpoch = useSelector(wsStore, (state) => state.disconnectEpoch)
  const accessConnected = useSelector(wsStore, (state) => state.accessConnected)
  const reconnectKey = `${disconnectEpoch}:${accessConnected ? 1 : 0}`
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
    if (!active || !registry) return
    return onlineManager.subscribe((online) => {
      if (!online) return
      const tracker = hydrationTrackers.get(registry)
      if (!tracker || tracker.epoch !== accountEpoch) return
      if (tracker.failed.size === 0 && tracker.inFlight.size === 0) return
      tracker.retryEpoch += 1
      tracker.failed.clear()
      if (mountedRef.current) setBatchTick((tick) => tick + 1)
    })
  }, [accountEpoch, active, registry])

  useEffect(() => {
    missingIdsKeyRef.current = missingIdsKey
    if (!active || !registry || !missingIdsKey) return
    if (!registry.runtime.lifecycle?.get().active || !registry.isOnlineAccount?.()) return
    const tracker = getTracker(registry, accountEpoch, reconnectKey, accessConnected)
    const isPending = (id: string) =>
      Boolean(id) && !tracker.inFlight.has(id) && !tracker.settled.has(id) && !tracker.failed.has(id)
    const unsettled = missingIdsKey.split("\0").filter(isPending)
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
      const startRevision = registry.runtime.ws.actions.getChannelTitleRevision(channelId)
      const startRetryEpoch = tracker.retryEpoch
      let transientError = false
      void webSdk.channels
        .get<{ name?: string | null }>(channelId)
        .then((channel) => {
          const wsState = registry.runtime.ws.get()
          if (
            !registry.runtime.lifecycle?.get().active
            || wsState.profileAccountEpoch !== accountEpoch
            || wsState.channelAccessScopes.get(channelId)?.revoked
            || registry.runtime.ws.actions.getChannelTitleRevision(channelId) !== startRevision
          ) return
          const title = normalizeSidechatTopic(channel?.name)
          if (title) registry.runtime.ws.actions.setChannelTitle(channelId, title)
        })
        .catch((error: unknown) => {
          transientError = isAbortError(error) || !isNonRetriableCommunityReadError(error)
        })
        .finally(() => {
          if (tracker.epoch !== accountEpoch) return
          tracker.inFlight.delete(channelId)
          if (!transientError) {
            recordSettledChannelTitle(tracker.settled, channelId)
          } else if (tracker.retryEpoch === startRetryEpoch) {
            recordSettledChannelTitle(tracker.failed, channelId)
          }
          if (tracker.waiters.size > 0) {
            const pendingWaiters = [...tracker.waiters]
            tracker.waiters.clear()
            for (const wake of pendingWaiters) wake()
          }
          remaining -= 1
          if (remaining === 0 && mountedRef.current) {
            if (missingIdsKeyRef.current.split("\0").some(isPending)) {
              setBatchTick((tick) => tick + 1)
            }
          }
        })
    }
  }, [accessConnected, accountEpoch, active, batchTick, missingIdsKey, reconnectKey, registry])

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

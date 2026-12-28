"use client"

import { useEffect, useMemo } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { webSdk } from "@/lib/alook-sdk"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import {
  useChannelsByIds,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

const MAX_HYDRATE_BATCH = 8
const MAX_SETTLED_IDS = 500

type TitleHydrationTracker = {
  epoch: number
  inFlight: Set<string>
  settled: Set<string>
}

const hydrationTrackers = new WeakMap<CommunityDbRegistry, TitleHydrationTracker>()

const absentTitleStore = createStore({
  channelTitleById: new Map<string, string>(),
  channelAccessScopes: new Map<string, { revoked?: boolean }>(),
  profileAccountEpoch: 0,
})

function getTracker(registry: CommunityDbRegistry, epoch: number): TitleHydrationTracker {
  let tracker = hydrationTrackers.get(registry)
  if (!tracker) {
    tracker = { epoch, inFlight: new Set(), settled: new Set() }
    hydrationTrackers.set(registry, tracker)
  } else if (tracker.epoch !== epoch) {
    tracker.epoch = epoch
    tracker.inFlight.clear()
    tracker.settled.clear()
  }
  return tracker
}

function recordSettled(tracker: TitleHydrationTracker, channelId: string): void {
  tracker.settled.delete(channelId)
  tracker.settled.add(channelId)
  if (tracker.settled.size > MAX_SETTLED_IDS) {
    const oldest = tracker.settled.values().next().value
    if (oldest !== undefined) tracker.settled.delete(oldest)
  }
}

type SelectedChannelTitles = ReadonlyArray<readonly [string, string | undefined, boolean]>

function sameSelectedTitles(left: SelectedChannelTitles, right: SelectedChannelTitles): boolean {
  return left === right || (
    left.length === right.length
    && left.every(
      ([id, title, revoked], index) =>
        id === right[index]?.[0]
        && title === right[index]?.[1]
        && revoked === right[index]?.[2],
    )
  )
}

const EMPTY_SELECTED_TITLES: SelectedChannelTitles = Object.freeze([])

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

  const missingIdsKey = useMemo(() => {
    if (!active) return ""
    const missing: string[] = []
    for (const [id, wsTitle, revoked] of wsTitles) {
      if (revoked || wsTitle || channelsById.get(id)?.name?.trim()) continue
      missing.push(id)
    }
    return missing.join("\0")
  }, [active, channelsById, wsTitles])

  useEffect(() => {
    if (!active || !registry || !missingIdsKey) return
    if (!registry.runtime.lifecycle?.get().active || !registry.isOnlineAccount?.()) return
    const tracker = getTracker(registry, accountEpoch)
    const toFetch = missingIdsKey
      .split("\0")
      .filter((id) => id && !tracker.inFlight.has(id) && !tracker.settled.has(id))
      .slice(0, MAX_HYDRATE_BATCH)
    for (const channelId of toFetch) {
      tracker.inFlight.add(channelId)
      void webSdk.channels
        .get<{ name?: string | null }>(channelId)
        .then((channel) => {
          if (
            !registry.runtime.lifecycle?.get().active
            || registry.runtime.ws.get().profileAccountEpoch !== accountEpoch
          ) return
          if (typeof channel?.name === "string" && channel.name.trim()) {
            registry.runtime.ws.actions.setChannelTitle(channelId, channel.name)
          }
        })
        .catch(() => undefined)
        .finally(() => {
          tracker.inFlight.delete(channelId)
          if (tracker.epoch === accountEpoch) recordSettled(tracker, channelId)
        })
    }
  }, [accountEpoch, active, missingIdsKey, registry])

  return useMemo(() => {
    let hasWsFallback = false
    for (const [id, wsTitle] of wsTitles) {
      if (wsTitle && !channelsById.get(id)?.name?.trim()) {
        hasWsFallback = true
        break
      }
    }
    if (!hasWsFallback) return channelsById
    const merged = new Map<string, { name?: string | null }>(channelsById)
    for (const [id, wsTitle] of wsTitles) {
      if (wsTitle && !merged.get(id)?.name?.trim()) {
        merged.set(id, { name: wsTitle })
      }
    }
    return merged
  }, [channelsById, wsTitles])
}

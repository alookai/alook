import type { OwnedBotRuntimeEntry } from "@alook/shared"
import {
  applyLiveBotRuntimeToProfile,
  resolveWsLivePresence,
  runtimeSuppressesBotActivity,
  type ChannelAccessScopes,
} from "@/lib/community/bots/bot-activity-status"
import type { CommunityProfile, Presence } from "@/lib/community/models/people"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { useCommunityWsSelector } from "@/stores/community/ws-store"
import type { CommunityDbRegistry } from "./collections"

type LiveBotActivity = { statusEmoji: string | null; statusText: string | null }
type DmLivePresenceSelection = {
  hydrated: boolean
  entries: ReadonlyArray<readonly [string, Presence | undefined, boolean]>
}
type ProfilesLiveSelection = {
  hydrated: boolean
  channelAccessScopes: ChannelAccessScopes
  entries: ReadonlyArray<
    readonly [string, Presence | undefined, LiveBotActivity | null | undefined, OwnedBotRuntimeEntry | undefined]
  >
}
type SingleProfileLiveTuple = readonly [
  Presence | undefined,
  LiveBotActivity | null | undefined,
  OwnedBotRuntimeEntry | undefined,
  boolean,
  ChannelAccessScopes,
]

function sameTuple(left: readonly unknown[] | undefined, right: readonly unknown[] | undefined): boolean {
  return left === right || (
    Boolean(left)
    && Boolean(right)
    && left!.length === right!.length
    && left!.every((value, index) => value === right![index])
  )
}

function sameRuntimeSuppression(
  runtime: OwnedBotRuntimeEntry | undefined,
  leftScopes: ChannelAccessScopes,
  rightScopes: ChannelAccessScopes,
): boolean {
  if (!runtime || runtime.clones.length === 0 || leftScopes === rightScopes) return true
  return runtimeSuppressesBotActivity(runtime, false, leftScopes)
    === runtimeSuppressesBotActivity(runtime, false, rightScopes)
}

function sameSelection<T extends readonly unknown[]>(
  left: { hydrated: boolean; entries: readonly T[] } | null,
  right: { hydrated: boolean; entries: readonly T[] } | null,
): boolean {
  return left === right || (
    Boolean(left)
    && Boolean(right)
    && left!.hydrated === right!.hydrated
    && left!.entries.length === right!.entries.length
    && left!.entries.every((tuple, index) => sameTuple(tuple, right!.entries[index]))
  )
}

function sameProfilesSelection(
  left: ProfilesLiveSelection | null,
  right: ProfilesLiveSelection | null,
): boolean {
  return left === right || (
    sameSelection(left, right)
    && Boolean(left)
    && Boolean(right)
    && left!.entries.every((tuple) =>
      sameRuntimeSuppression(tuple[3], left!.channelAccessScopes, right!.channelAccessScopes),
    )
  )
}

function sameSingleProfileLive(
  left: SingleProfileLiveTuple | undefined,
  right: SingleProfileLiveTuple | undefined,
): boolean {
  return left === right || (
    Boolean(left)
    && Boolean(right)
    && left![0] === right![0]
    && left![1] === right![1]
    && left![2] === right![2]
    && left![3] === right![3]
    && sameRuntimeSuppression(left![2], left![4], right![4])
  )
}

export function applyDmLivePresence(
  profileById: Map<string, CommunityProfile>,
  livePresence: DmLivePresenceSelection,
  viewerId: string,
): void {
  for (const [userId, presence, hasRuntime] of livePresence.entries) {
    const prior = profileById.get(userId)
    if (!prior) continue
    const effectivePresence = !hasRuntime && livePresence.hydrated && isViewerOwnedBotProfile(prior, viewerId)
      ? "offline"
      : presence
    if (effectivePresence !== undefined && effectivePresence !== prior.presence) {
      profileById.set(userId, { ...prior, presence: effectivePresence })
    }
  }
}

export function mergeProfilesWithLiveOverlay(
  rows: readonly CommunityProfile[] | undefined,
  liveWs: ProfilesLiveSelection | null,
  viewerId: string | null | undefined,
): Map<string, CommunityProfile> {
  const merged = new Map<string, CommunityProfile>()
  for (const profile of rows ?? []) merged.set(profile.id, profile)
  const seen = new Set<string>()
  for (const [userId, presence, botActivity, ownedRuntime] of liveWs?.entries ?? []) {
    seen.add(userId)
    const existing = merged.get(userId)
    const missingHydratedOwned = Boolean(liveWs?.hydrated)
      && !ownedRuntime
      && isViewerOwnedBotProfile(existing, viewerId)
    if (presence === undefined && botActivity === undefined && !ownedRuntime && !missingHydratedOwned) continue
    const value = applyLiveBotRuntimeToProfile(
      existing, userId, presence, botActivity, ownedRuntime, missingHydratedOwned, liveWs?.channelAccessScopes,
    )
    if (value) merged.set(userId, value)
  }
  if (liveWs?.hydrated) {
    for (const [userId, existing] of merged) {
      if (seen.has(userId) || !isViewerOwnedBotProfile(existing, viewerId)) continue
      const value = applyLiveBotRuntimeToProfile(existing, userId, undefined, undefined, undefined, true)
      if (value) merged.set(userId, value)
    }
  }
  return merged
}

export function useDmLivePresence(
  registry: CommunityDbRegistry | null,
  enabled: boolean,
  peerIds: readonly string[],
): DmLivePresenceSelection | null {
  return useCommunityWsSelector(
    registry?.runtime.ws,
    (state): DmLivePresenceSelection | null => (!enabled ? null : {
      hydrated: state.botRuntimeHydrated,
      entries: peerIds.map((id) => [
        id,
        resolveWsLivePresence(state.presenceByUserId, state.botRuntimeById, id),
        state.botRuntimeById.has(id),
      ] as const),
    }),
    { enabled, compare: sameSelection },
  )
}

export function useProfilesLiveOverlay(
  registry: CommunityDbRegistry | null,
  enabled: boolean,
  stableIds: readonly string[] | undefined,
): ProfilesLiveSelection | null {
  return useCommunityWsSelector(
    registry?.runtime.ws,
    (state): ProfilesLiveSelection | null => {
      if (!enabled) return null
      const ids = stableIds ?? [
        ...new Set([
          ...state.presenceByUserId.keys(),
          ...state.botActivityById.keys(),
          ...state.botRuntimeById.keys(),
        ]),
      ]
      return {
        hydrated: state.botRuntimeHydrated,
        channelAccessScopes: state.channelAccessScopes,
        entries: ids.map((id) => [
          id,
          state.presenceByUserId.get(id),
          state.botActivityById.get(id),
          state.botRuntimeById.get(id),
        ] as const),
      }
    },
    { enabled, compare: sameProfilesSelection },
  )
}

export function useSingleProfileLive(
  registry: CommunityDbRegistry | null,
  userId: string | null | undefined,
): SingleProfileLiveTuple | undefined {
  return useCommunityWsSelector(
    registry?.runtime.ws,
    (state): SingleProfileLiveTuple | undefined => (userId ? [
      state.presenceByUserId.get(userId),
      state.botActivityById.get(userId),
      state.botRuntimeById.get(userId),
      state.botRuntimeHydrated,
      state.channelAccessScopes,
    ] as const : undefined),
    { enabled: Boolean(userId), compare: sameSingleProfileLive },
  )
}

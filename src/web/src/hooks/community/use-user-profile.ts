"use client"

import { loadAndSeedProfiles } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { parseCommunityUserCardRead, type CommunityUserCardRead } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import type { QueryFunctionContext } from "@tanstack/react-query"

import { applyBotVisibilityTransition } from "@/lib/community/bots/bot-cache-lifecycle"
import { patchProfilePreservingGlobalBot, retireCommunityProfile } from "@/lib/community/social/profile-seed"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
  reconcileDemotedServerBots,
} from "@/lib/community-db/sync"

/**
 * Fetches a public user profile card (avatar, name, aboutMe, mutual-server
 * count).
 *
 * The route (`GET /api/community/users/:userId/profile`) is authenticated and
 * returns viewer-relative bot ownership. The community query cache is cleared
 * on logout, so this response remains scoped to the current viewer session.
 */
export type UserProfile = CommunityUserCardRead

export const userProfileQueryFn = (userId: string, serverId?: string | null) => async (context: QueryFunctionContext) => {
  const registry = getCommunityDbRegistry(context.client)
  const token = captureCommunityLiveSnapshotToken(context.client)
  const presence = registry?.runtime.ws.actions.beginPresenceSnapshot()
  const existingProfile = registry?.collections.profiles.get(userId)
  const wasNonOwnedBot = Boolean(
    registry
    && existingProfile?.kind === "bot"
    && !isViewerOwnedBotProfile(existingProfile, registry.accountId),
  )
  try {
    const profile = await loadAndSeedProfiles(
      async (origin) =>
        parseCommunityUserCardRead(
          await webSdk.users.getProfile(userId, serverId, {
            ...origin,
            headers: { ...origin.headers, "x-alook-profile-runtime": "1" },
            signal: context.signal,
          }),
          userId,
          registry!.accountId!,
        ),
      (profile) => [
        patchProfilePreservingGlobalBot(
          registry,
          profile.id,
          profile,
          () => ({
            id: profile.id,
            identityAbout: {
              name: profile.name,
              discriminator: profile.discriminator,
              aboutMe: profile.aboutMe,
              bannerColor: profile.bannerColor,
              kind: profile.kind,
              ownerUserId: profile.kind === "bot" ? profile.ownerProfile.id : null,
            },
            avatar: {
              avatar: profile.image,
              avatarVersion: profile.avatarVersion,
            },
            status: {
              statusEmoji: profile.statusEmoji,
              statusText: profile.statusText,
            },
            card: {
              mutualServers: profile.mutualServers,
              ownerHandle: profile.kind === "bot" ? profile.ownerProfile.handle : null,
              ownedByViewer: profile.kind === "bot" && profile.ownedByViewer,
              botRuntime: profile.kind === "bot" ? (profile.runtime ?? null) : null,
            },
          }),
          Boolean(serverId),
        ),
      ],
      registry,
      context.signal,
      token,
    )
    if (wasNonOwnedBot && profile.kind !== "bot" && registry) {
      if (serverId) {
        reconcileDemotedServerBots(registry, [userId], serverId)
      } else {
        registry.runtime.ws.actions.applyBotActivitySnapshot([userId], [])
        applyBotVisibilityTransition(registry, {
          userId,
          nextKind: "human",
          prevKind: "bot",
          skipExactProfileKey: communityKeys.profile(userId),
        })
      }
    }
    return profile
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && registry && presence) {
      assertCommunityLiveSnapshotTokenCurrent(context.client, token, context.signal)
      if ((registry.runtime.ws.get().presenceRevisionsByUserId.get(userId) ?? 0) <= presence.revision) await retireCommunityProfile(userId, registry, token.profileSnapshot)
    }
    throw error
  }
}

export const PROFILE_STALE_TIME_MS = 5 * 60 * 1000

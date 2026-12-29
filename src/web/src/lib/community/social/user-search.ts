import { CommunityUserSearchReadSchema, type CommunityUserSearchRead } from "@alook/shared"
import type { QueryClient } from "@tanstack/react-query"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import type { ApiRequestOptions } from "@/lib/api/client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import type { CommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { loadAndSeedProfiles } from "../account-cache-lifecycle"
import type { UserSearchWindow } from "../directory-window-persistence"

type UserSearchOptions = Pick<ApiRequestOptions, "signal" | "assertActive">

async function searchCommunityUserIds(
  query: string, client: QueryClient, options?: UserSearchOptions, token?: CommunityLiveSnapshotToken,
): Promise<string[]> {
  const data = await loadAndSeedProfiles<CommunityUserSearchRead>(
    (o) => webSdk.users.search<CommunityUserSearchRead>(query, o),
    (res) => CommunityUserSearchReadSchema.parse(res).users.map((user) => ({
      id: user.id, identityAbout: { name: user.name, discriminator: user.discriminator },
      avatar: { avatar: user.image, avatarVersion: user.avatarVersion },
    })),
    getCommunityDbRegistry(client), options?.signal ?? undefined, token, options?.assertActive,
  )
  return data.users.map((user) => user.id)
}

export async function searchCommunityUsers(
  query: string, client: QueryClient, options?: UserSearchOptions, token?: CommunityLiveSnapshotToken,
): Promise<UserSearchWindow> {
  const auxiliaryReadEpoch = await getCommunityDbRegistry(client)?.captureAuxiliaryReadEpoch()
  const ids = await measureAnalyticsOperation(
    "search.query",
    () => searchCommunityUserIds(query, client, options, token),
    { surface: "users", target: "cold" },
  )
  return { ids, observed: true, ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}) }
}

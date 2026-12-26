import type {
  CommunityAcceptedFriendsRead,
  CommunityBlockedFriendsRead,
  CommunityPendingFriendsRead,
  CommunityPresenceRead,
} from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/friends"

export function createFriendsDomain(t: AlookTransport) {
  return {
    list: <T = CommunityAcceptedFriendsRead | CommunityBlockedFriendsRead | CommunityPendingFriendsRead>(
      bucket: "accepted" | "blocked" | "pending",
      params?: { excludeServerId?: string },
      opts?: Opts,
    ) => {
      const query = params?.excludeServerId ? { excludeServerId: params.excludeServerId } : undefined
      return t.get<T>(`${BASE}/${bucket}`, query ? { ...opts, query } : opts)
    },
    getPresence: <T = CommunityPresenceRead>(opts?: Opts) => t.get<T>(`${BASE}/presence`, opts),
    sendRequest: (input: { username?: string; userId?: string }, opts?: Opts) =>
      t.post<void>(`${BASE}/request`, input, opts),
    accept: (friendshipId: string, opts?: Opts) =>
      t.post<void>(`${BASE}/${enc(friendshipId)}/accept`, undefined, opts),
    reject: (friendshipId: string, opts?: Opts) =>
      t.post<void>(`${BASE}/${enc(friendshipId)}/reject`, undefined, opts),
    remove: (id: string, opts?: Opts) => t.delete<void>(`${BASE}/${enc(id)}`, opts),
    ownerDecision: (friendshipId: string, decision: "approve" | "deny", opts?: Opts) =>
      t.post<void>(`${BASE}/${enc(friendshipId)}/owner-decision`, { decision }, opts),
  }
}

export type AlookFriendsDomain = ReturnType<typeof createFriendsDomain>

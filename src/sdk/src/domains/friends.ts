import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const FRIENDS = "/api/community/friends"
const USERS = "/api/community/users"

export function createFriendsDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(
      bucket: "accepted" | "blocked" | "pending",
      params?: { excludeServerId?: string },
      opts?: Opts,
    ) => {
      const query = params?.excludeServerId ? { excludeServerId: params.excludeServerId } : undefined
      return t.get<T>(`${FRIENDS}/${bucket}`, query ? { ...opts, query } : opts)
    },
    getPresence: <T = unknown>(opts?: Opts) => t.get<T>(`${FRIENDS}/presence`, opts),
    sendRequest: (input: { username?: string; userId?: string }, opts?: Opts) =>
      t.post<void>(`${FRIENDS}/request`, input, opts),
    accept: (friendshipId: string, opts?: Opts) =>
      t.post<void>(`${FRIENDS}/${enc(friendshipId)}/accept`, undefined, opts),
    reject: (friendshipId: string, opts?: Opts) =>
      t.post<void>(`${FRIENDS}/${enc(friendshipId)}/reject`, undefined, opts),
    remove: (id: string, opts?: Opts) => t.delete<void>(`${FRIENDS}/${enc(id)}`, opts),
    ownerDecision: (friendshipId: string, decision: "approve" | "deny", opts?: Opts) =>
      t.post<void>(`${FRIENDS}/${enc(friendshipId)}/owner-decision`, { decision }, opts),

    blockUser: (userId: string, opts?: Opts) => t.post<void>(`${USERS}/${enc(userId)}/block`, undefined, opts),
    unblockUser: (userId: string, opts?: Opts) => t.post<void>(`${USERS}/${enc(userId)}/unblock`, undefined, opts),
    searchUsers: <T = unknown>(query: string, opts?: Opts) =>
      t.get<T>(`${USERS}/search`, { ...opts, query: { q: query } }),
    getUserProfile: <T = unknown>(userId: string, serverId?: string | null, opts?: Opts) =>
      t.get<T>(`${USERS}/${enc(userId)}/profile`, serverId ? { ...opts, query: { serverId } } : opts),
  }
}

export type AlookFriendsDomain = ReturnType<typeof createFriendsDomain>

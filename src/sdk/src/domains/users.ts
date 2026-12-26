import type { CommunityUserCardRead, CommunityUserSearchRead } from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/users"

export function createUsersDomain(t: AlookTransport) {
  return {
    search: <T = CommunityUserSearchRead>(query: string, opts?: Opts) =>
      t.get<T>(`${BASE}/search`, { ...opts, query: { q: query } }),
    getProfile: <T = CommunityUserCardRead>(userId: string, serverId?: string | null, opts?: Opts) =>
      t.get<T>(`${BASE}/${enc(userId)}/profile`, serverId ? { ...opts, query: { serverId } } : opts),
    block: (userId: string, opts?: Opts) => t.post<void>(`${BASE}/${enc(userId)}/block`, undefined, opts),
    unblock: (userId: string, opts?: Opts) => t.post<void>(`${BASE}/${enc(userId)}/unblock`, undefined, opts),
  }
}

export type AlookUsersDomain = ReturnType<typeof createUsersDomain>

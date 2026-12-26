import type {
  ChannelCategoryMove,
  CommunityRole,
  ServerDefaultNotificationLevel,
  ServerPolicyScope,
} from "@alook/shared"
import type { AlookQueryParams, AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/servers"
const server = (id: string) => `${BASE}/${enc(id)}`

type ServerUpdateInput = {
  name?: string
  description?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  theme?: string | null
}

type ServerMyPreferencesInput = {
  allowBotInPrivateWithoutOwner?: boolean
  hideMyBots?: boolean
}

export function createServersDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(opts?: Opts) => t.get<T>(BASE, opts),
    create: <T = unknown>(input: { name: string }, opts?: Opts) => t.post<T>(BASE, input, opts),
    update: <T = unknown>(id: string, input: ServerUpdateInput, opts?: Opts) =>
      t.patch<T>(server(id), input, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(server(id), opts),
    leave: (id: string, opts?: Opts) => t.post<void>(`${server(id)}/leave`, undefined, opts),
    transferOwnership: <T = unknown>(id: string, targetUserId: string, opts?: Opts) =>
      t.post<T>(`${server(id)}/transfer-ownership`, { targetUserId }, opts),
    uploadIcon: <T = unknown>(id: string, body: FormData, opts?: Opts) =>
      t.post<T>(`${server(id)}/icon`, body, opts),

    listCategories: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/categories`, opts),
    createCategory: <T = unknown>(id: string, input: { name: string; private?: boolean }, opts?: Opts) =>
      t.post<T>(`${server(id)}/categories`, input, opts),
    updateCategory: <T = unknown>(id: string, categoryId: string, input: { name?: string }, opts?: Opts) =>
      t.patch<T>(`${server(id)}/categories/${enc(categoryId)}`, input, opts),
    deleteCategory: (id: string, categoryId: string, opts?: Opts) =>
      t.delete<void>(`${server(id)}/categories/${enc(categoryId)}`, opts),
    reorderCategories: (id: string, categoryIds: string[], opts?: Opts) =>
      t.patch<void>(`${server(id)}/categories/reorder`, { categoryIds }, opts),

    listChannels: <T = unknown>(id: string, query?: AlookQueryParams, opts?: Opts) =>
      t.get<T>(`${server(id)}/channels`, query ? { ...opts, query } : opts),
    listAdminChannels: <T = unknown>(id: string, opts?: Opts) =>
      t.get<T>(`${server(id)}/channels/admin`, opts),
    listAllChannels: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/channels`, opts),
    reorderChannels: (id: string, input: { channelIds: string[]; move?: ChannelCategoryMove }, opts?: Opts) =>
      t.patch<void>(`${server(id)}/channels/reorder`, input, opts),
    leaveByRef: (serverRef: string, opts?: Opts) =>
      t.post<void>(`${BASE}/resolve/leave`, undefined, { ...opts, query: { server: serverRef } }),

    listFollowingBots: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/following-bots`, opts),
    getForumCounts: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/forum-counts`, opts),

    listMembers: <T = unknown>(id: string, params?: AlookQueryParams, opts?: Opts) => {
      const search = Boolean(params?.q)
      const path = `${server(id)}/members${search ? "/search" : ""}`
      return t.get<T>(path, params ? { ...opts, query: params } : opts)
    },
    addMember: (id: string, userId: string, opts?: Opts) =>
      t.post<void>(`${server(id)}/members`, { userId }, opts),
    updateMemberRole: (id: string, memberId: string, role: CommunityRole, opts?: Opts) =>
      t.patch<void>(`${server(id)}/members/${enc(memberId)}`, { role }, opts),
    removeMember: (id: string, memberId: string, opts?: Opts) =>
      t.delete<void>(`${server(id)}/members/${enc(memberId)}`, opts),

    listBans: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/bans`, opts),
    banMember: (id: string, input: { userId: string; reason?: string }, opts?: Opts) =>
      t.post<void>(`${server(id)}/bans`, input, opts),
    unbanMember: (id: string, userId: string, opts?: Opts) =>
      t.delete<void>(`${server(id)}/bans/${enc(userId)}`, opts),

    listInvites: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/invites`, opts),
    createInvite: <T = unknown>(id: string, input?: { maxUses?: number; expiresAt?: string }, opts?: Opts) =>
      t.post<T>(`${server(id)}/invites`, input && Object.keys(input).length ? input : undefined, opts),

    getPresence: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/presence`, opts),
    getMyPreferences: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/my-preferences`, opts),
    updateMyPreferences: <T = unknown>(id: string, input: ServerMyPreferencesInput, opts?: Opts) =>
      t.patch<T>(`${server(id)}/my-preferences`, input, opts),
    decideSetupRequest: <T = unknown>(requestId: string, decision: "approve" | "decline", opts?: Opts) =>
      t.patch<T>(`${BASE}/setup-requests/${enc(requestId)}`, { decision }, opts),
  }
}

export type AlookServersDomain = ReturnType<typeof createServersDomain>

import type {
  AccessMode,
  AccessTier,
  BotAccessMode,
  ChannelCategoryMove,
  CommunityCategoryResource,
  CommunityInvitesRead,
  CommunityPresenceRead,
  CommunityRole,
  CommunityServerMemberSearchRead,
  CommunityServerMembersRead,
  ServerBadge,
  ServerDefaultNotificationLevel,
  ServerPolicyScope,
} from "@alook/shared"
export {
  ACCESS_MODES,
  ACCESS_TIERS,
  CHANNEL_CAPABILITY_ACCESS_TIER,
  allowsAccessTier,
} from "@alook/shared/community-capabilities"
export type { AccessMode, AccessTier, BotAccessMode }
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/servers"
const server = (id: string) => `${BASE}/${enc(id)}`

export type AlookServerRecord = {
  id: string
  name: string
  discriminator: string
  description: string | null
  icon: string | null
  official: boolean
  badge?: ServerBadge | null
  ownerId: string
  createdAt: string
  invitePolicy: string
  privateChannelCreatePolicy: string
  defaultNotificationLevel: string
  theme: string | null
}

export type AlookCategoryRecord = {
  id: string
  serverId: string
  name: string
  position: number | null
  private: number | null
  creatorId: string | null
}

export type AlookServerInviteRecord = {
  id: string
  serverId: string
  createdBy: string | null
  token: string
  maxUses: number | null
  uses: number | null
  expiresAt: string | null
  createdAt: string
}

export type ServerUpdateInput = {
  name?: string
  description?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  theme?: string | null
}

export type ServerMyPreferencesInput = {
  botId?: string
  allowBotInPrivateWithoutOwner?: boolean
  hideMyBots?: boolean
  botAccessMode?: BotAccessMode
}

export type AlookServerBotPreference = {
  botId: string
  hideMyBots: boolean
  allowBotInPrivateWithoutOwner: boolean
  botAccessMode?: BotAccessMode
}

export type AlookServerMyPreferencesRecord = {
  serverId: string
  allowBotInPrivateWithoutOwner: boolean
  hideMyBots: boolean
  botAccessMode?: BotAccessMode
  unattendedPrivateChannels: Array<{
    channelId: string
    channelName: string
    bots: Array<{ id: string; name: string }>
  }>
  memberOwnedBotIds?: string[]
  botPreferences?: AlookServerBotPreference[]
}

export type ServerChannelsListQuery = {
  type?: string
  parentType?: string
  participating?: string | boolean
  activeWithin?: string | number
  limitPerParent?: number
  include?: string
  retainId?: string
}

export type ServerMembersListQuery = {
  q?: string
  cursor?: string
  limit?: number
  excludeChannelId?: string
}

export function createServersDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(opts?: Opts) => t.get<T>(BASE, opts),
    create: <T = { server: AlookServerRecord }>(input: { name: string }, opts?: Opts) =>
      t.post<T>(BASE, input, opts),
    update: <T = AlookServerRecord>(id: string, input: ServerUpdateInput, opts?: Opts) =>
      t.patch<T>(server(id), input, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(server(id), opts),
    leave: (id: string, opts?: Opts) => t.post<void>(`${server(id)}/leave`, undefined, opts),
    transferOwnership: <T = unknown>(id: string, targetUserId: string, opts?: Opts) =>
      t.post<T>(`${server(id)}/transfer-ownership`, { targetUserId }, opts),
    uploadIcon: <T = unknown>(id: string, body: FormData, opts?: Opts) =>
      t.post<T>(`${server(id)}/icon`, body, opts),

    listCategories: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/categories`, opts),
    createCategory: <T = { category: CommunityCategoryResource }>(
      id: string,
      input: { name: string; private?: boolean },
      opts?: Opts,
    ) => t.post<T>(`${server(id)}/categories`, input, opts),
    updateCategory: <T = AlookCategoryRecord>(
      id: string,
      categoryId: string,
      input: { name?: string },
      opts?: Opts,
    ) => t.patch<T>(`${server(id)}/categories/${enc(categoryId)}`, input, opts),
    deleteCategory: (id: string, categoryId: string, opts?: Opts) =>
      t.delete<void>(`${server(id)}/categories/${enc(categoryId)}`, opts),
    reorderCategories: (id: string, categoryIds: string[], opts?: Opts) =>
      t.patch<void>(`${server(id)}/categories/reorder`, { categoryIds }, opts),

    listChannels: <T = unknown>(id: string, query?: ServerChannelsListQuery, opts?: Opts) =>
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

    listMembers: <T = CommunityServerMembersRead | CommunityServerMemberSearchRead>(
      id: string,
      params?: ServerMembersListQuery,
      opts?: Opts,
    ) => {
      const q = params?.q?.trim()
      const query = params ? { ...params, q: q || undefined } : undefined
      const path = `${server(id)}/members${q ? "/search" : ""}`
      return t.get<T>(path, query ? { ...opts, query } : opts)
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

    listInvites: <T = CommunityInvitesRead>(id: string, opts?: Opts) =>
      t.get<T>(`${server(id)}/invites`, opts),
    createInvite: <T = { invite: AlookServerInviteRecord }>(
      id: string,
      input?: { maxUses?: number; expiresAt?: string },
      opts?: Opts,
    ) => t.post<T>(`${server(id)}/invites`, input && Object.keys(input).length ? input : undefined, opts),

    getPresence: <T = CommunityPresenceRead>(id: string, opts?: Opts) => t.get<T>(`${server(id)}/presence`, opts),
    listMyPreferences: <T = { preferences: AlookServerMyPreferencesRecord[] }>(opts?: Opts) =>
      t.get<T>(`${BASE}/my-preferences`, opts),
    getMyPreferences: <T = AlookServerMyPreferencesRecord>(id: string, opts?: Opts) =>
      t.get<T>(`${server(id)}/my-preferences`, opts),
    updateMyPreferences: <T = unknown>(id: string, input: ServerMyPreferencesInput, opts?: Opts) =>
      t.patch<T>(`${server(id)}/my-preferences`, input, opts),
    decideSetupRequest: <T = unknown>(requestId: string, decision: "approve" | "decline", opts?: Opts) =>
      t.patch<T>(`${BASE}/setup-requests/${enc(requestId)}`, { decision }, opts),
  }
}

export type AlookServersDomain = ReturnType<typeof createServersDomain>

import type {
  ChannelBotDefaultPermission,
  ChannelDefaultNotificationLevel,
  ChannelPermission,
  ChannelPostingPolicy,
  ChannelType,
  CommunityAccessDecision,
  CommunityChannelResource,
  CommunityMembersRead,
  CommunityPresenceRead,
  CommunityServerResource,
  CommunityThreadsRead,
} from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/channels"
const channel = (id: string) => `${BASE}/${enc(id)}`

export type AlookChannelRead = CommunityChannelResource & {
  accessDecision: CommunityAccessDecision
}

export type AlookChannelRecord = {
  id: string
  serverId: string | null
  categoryId: string | null
  name: string | null
  type: string
  topic: string | null
  position: number | null
  parentChannelId: string | null
  parentMessageId: string | null
  creatorId: string | null
  archived: number | null
  postingPolicy: string
  botDefaultPermission: string
  defaultNotificationLevel: string | null
  createdAt: string
  lastMessageAt: string | null
  messageCount: number | null
}

export type AlookChannelCreateResult =
  | { channel: CommunityChannelResource }
  | { conversation: AlookChannelRecord }
  | (CommunityChannelResource & { ref?: string })

export type AlookChannelRefResolution = {
  target: {
    server: { id: string; name: string } | null
    channel: { id: string; name: string; parentChannelId: string | null }
  }
  resources?: {
    servers: CommunityServerResource[]
    channels: CommunityChannelResource[]
  }
}

export type AlookChannelReadAdvance = {
  changed: boolean
  targetSeq: number
  revision: number
}

export type ChannelCreateInput = {
  type: ChannelType | "dm" | "thread"
  serverId?: string
  categoryId?: string | null
  name?: string
  userId?: string
  parentChannelId?: string
  messageId?: string
  postingPolicy?: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
}

export type ChannelUpdateInput = {
  name?: string | null
  topic?: string | null
  archived?: boolean
  postingPolicy?: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  categoryId?: string | null
}

export type ChannelMembersListQuery = {
  relation?: string
  cursor?: string
  q?: string
  limit?: number
}

export type ChannelThreadsListQuery = {
  include?: string
  archived?: boolean
  order?: string
  limit?: number
  tag?: string
  cursor?: string
}

export function createChannelsDomain(t: AlookTransport) {
  return {
    get: <T = AlookChannelRead>(id: string, opts?: Opts) => t.get<T>(channel(id), opts),
    create: <T = AlookChannelCreateResult>(input: ChannelCreateInput, opts?: Opts) =>
      t.post<T>(BASE, input, opts),
    update: <T = AlookChannelRecord>(id: string, input: ChannelUpdateInput, opts?: Opts) =>
      t.patch<T>(channel(id), input, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(channel(id), opts),

    listMembers: <T = CommunityMembersRead>(id: string, query?: ChannelMembersListQuery, opts?: Opts) =>
      t.get<T>(`${channel(id)}/members`, query ? { ...opts, query } : opts),
    addMember: (id: string, userId: string, opts?: Opts) =>
      t.post<void>(`${channel(id)}/members`, { userId }, opts),
    addMembers: <T = unknown>(id: string, userIds: string[], opts?: Opts) =>
      t.post<T>(`${channel(id)}/members`, { userIds }, opts),
    removeMember: (id: string, userId: string, opts?: Opts) =>
      t.delete<void>(`${channel(id)}/members/${enc(userId)}`, opts),
    addParticipant: (id: string, userId: string, opts?: Opts) =>
      t.post<void>(`${channel(id)}/participants`, { userId }, opts),
    removeParticipant: (id: string, userId: string, opts?: Opts) =>
      t.delete<void>(`${channel(id)}/participants/${enc(userId)}`, opts),
    leaveByRef: (channelRef: string, opts?: Opts) =>
      t.delete<void>(`${BASE}/resolve/members/self`, { ...opts, query: { ref: channelRef } }),

    getPermissions: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/permissions`, opts),
    setPermission: <T = unknown>(id: string, userId: string, permission: ChannelPermission | null, opts?: Opts) => {
      const path = `${channel(id)}/permissions/${enc(userId)}`
      return permission === null ? t.delete<T>(path, opts) : t.put<T>(path, { permission }, opts)
    },

    getPresence: <T = CommunityPresenceRead>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/presence`, opts),
    listThreads: <T = CommunityThreadsRead>(id: string, query?: ChannelThreadsListQuery, opts?: Opts) =>
      t.get<T>(`${channel(id)}/threads`, query ? { ...opts, query } : opts),
    listMessageTags: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/messages/tags`, opts),
    listPins: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/pins`, opts),
    setPin: (id: string, messageId: string, pinned: boolean, opts?: Opts) => {
      const base = `${channel(id)}/pins`
      return pinned ? t.post<void>(base, { messageId }, opts) : t.delete<void>(`${base}/${enc(messageId)}`, opts)
    },

    advanceRead: <T = AlookChannelReadAdvance>(id: string, lastReadMessageId: string, opts?: Opts) =>
      t.put<T>(`${channel(id)}/read`, { lastReadMessageId }, opts),
    uploadAttachment: <T = unknown>(id: string, body: FormData | { builtinMemeSlug: string }, opts?: Opts) =>
      t.post<T>(`${channel(id)}/attachments`, body, opts),
    getAttachmentPreviewToken: <T = unknown>(
      id: string,
      attachmentId: string,
      version?: string,
      opts?: Opts,
    ) => {
      const path = `${channel(id)}/attachments/${enc(attachmentId)}/preview-token`
      return t.post<T>(path, undefined, version ? { ...opts, query: { v: version } } : opts)
    },
    resolveRef: <T = AlookChannelRefResolution>(ref: string, opts?: Opts) =>
      t.get<T>("/api/community/channel-ref", { ...opts, query: { ref } }),
  }
}

export type AlookChannelsDomain = ReturnType<typeof createChannelsDomain>

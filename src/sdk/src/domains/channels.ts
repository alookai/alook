import type { AlookQueryParams, AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/channels"
const channel = (id: string) => `${BASE}/${enc(id)}`

export function createChannelsDomain(t: AlookTransport) {
  return {
    get: <T = unknown>(id: string, opts?: Opts) => t.get<T>(channel(id), opts),
    create: <T = unknown>(input: Record<string, unknown>, opts?: Opts) => t.post<T>(BASE, input, opts),
    update: <T = unknown>(id: string, input: Record<string, unknown>, opts?: Opts) =>
      t.patch<T>(channel(id), input, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(channel(id), opts),

    listMembers: <T = unknown>(id: string, query?: AlookQueryParams, opts?: Opts) =>
      t.get<T>(`${channel(id)}/members`, query ? { ...opts, query } : opts),
    addMembers: <T = unknown>(id: string, userIds: string[], opts?: Opts) =>
      t.post<T>(`${channel(id)}/members`, { userIds }, opts),
    setMembership: (
      id: string,
      endpoint: "members" | "participants",
      action: "add" | "remove",
      userId: string,
      opts?: Opts,
    ) => {
      const base = `${channel(id)}/${endpoint}`
      return action === "remove"
        ? t.delete<void>(`${base}/${enc(userId)}`, opts)
        : t.post<void>(base, { userId }, opts)
    },
    leaveResolved: (channelRef: string, opts?: Opts) =>
      t.delete<void>(`${BASE}/resolve/members/self`, { ...opts, query: { ref: channelRef } }),

    getPermissions: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/permissions`, opts),
    setPermission: <T = unknown>(id: string, userId: string, permission: string | null, opts?: Opts) => {
      const path = `${channel(id)}/permissions/${enc(userId)}`
      return permission === null ? t.delete<T>(path, opts) : t.put<T>(path, { permission }, opts)
    },

    getPresence: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/presence`, opts),
    listThreads: <T = unknown>(id: string, query?: AlookQueryParams, opts?: Opts) =>
      t.get<T>(`${channel(id)}/threads`, query ? { ...opts, query } : opts),
    listMessageTags: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/messages/tags`, opts),
    listPins: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${channel(id)}/pins`, opts),
    setPin: (id: string, messageId: string, pinned: boolean, opts?: Opts) => {
      const base = `${channel(id)}/pins`
      return pinned ? t.post<void>(base, { messageId }, opts) : t.delete<void>(`${base}/${enc(messageId)}`, opts)
    },

    advanceRead: <T = unknown>(id: string, lastReadMessageId: string, opts?: Opts) =>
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
    resolveRef: <T = unknown>(ref: string, opts?: Opts) =>
      t.get<T>("/api/community/channel-ref", { ...opts, query: { ref } }),
  }
}

export type AlookChannelsDomain = ReturnType<typeof createChannelsDomain>

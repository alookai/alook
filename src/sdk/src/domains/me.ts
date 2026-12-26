import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  type AccountAttentionSnapshot,
  type AccountReadStateSnapshot,
  type CommunitySelfProfileRead,
  type ServerRailCommand,
  type ServerRailCommitResponse,
} from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

export type AlookUpdateProfileInput = {
  name?: string
  aboutMe?: string
  statusEmoji?: string | null
  statusText?: string | null
}

export type AlookInboxReadAllDomain = "mentions" | "channels" | "dms"

function withInboxContextHeader(options?: AlookRequestOptions): AlookRequestOptions {
  const headers = new Headers(options?.headers)
  headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
  headers.set(COMMUNITY_INBOX_CONTEXT_HEADER, "1")
  return { ...options, headers }
}

export function createMeDomain(transport: AlookTransport) {
  return {
    getProfile: <T = CommunitySelfProfileRead>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/profile", options),

    updateProfile: <T = CommunitySelfProfileRead>(
      input: AlookUpdateProfileInput,
      options?: AlookRequestOptions,
    ) => transport.patch<T>("/api/community/users/me/profile", input, options),

    uploadAvatar: (body: FormData, options?: AlookRequestOptions) =>
      transport.post<{ url: string; avatarVersion: number }>("/api/community/users/me/avatar", body, options),

    getDms: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/dms", options),

    createGroupDm: <T = { conversation: unknown }>(
      input: { memberIds: string[]; name?: string | null },
      options?: AlookRequestOptions,
    ) =>
      transport.post<T>(
        "/api/community/users/me/group-dms",
        { memberIds: input.memberIds, name: input.name ?? null },
        options,
      ),

    setDmPin: <T = { channelId: string; pinnedAt: string | null }>(
      channelId: string,
      pinned: boolean,
      options?: AlookRequestOptions,
    ) => {
      const path = `/api/community/users/me/dms/${encodeURIComponent(channelId)}/pin`
      return pinned ? transport.put<T>(path, undefined, options) : transport.delete<T>(path, options)
    },

    setThreadPin: <T = { channelId: string; pinnedAt: string | null }>(
      channelId: string,
      pinned: boolean,
      options?: AlookRequestOptions,
    ) => {
      const path = `/api/community/users/me/threads/${encodeURIComponent(channelId)}/pin`
      return pinned ? transport.put<T>(path, undefined, options) : transport.delete<T>(path, options)
    },

    getDmFollowingBots: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/dms/following-bots", options),

    getServerFolders: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/server-folders", options),

    commitServerRail: (commands: ServerRailCommand[], options?: AlookRequestOptions) =>
      transport.patch<ServerRailCommitResponse>("/api/community/users/me/server-rail", { commands }, options),

    getChannelDirectory: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/channel-directory", options),

    getNotifications: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/notifications", options),

    setNotificationSetting: (
      kind: "server" | "channel",
      id: string,
      level: string | null,
      options?: AlookRequestOptions,
    ) => {
      const path = `/api/community/users/me/notifications/${kind}/${encodeURIComponent(id)}`
      return level === null
        ? transport.delete<void>(path, options)
        : transport.put<void>(path, { level }, options)
    },

    getAttention: <T = AccountAttentionSnapshot & { stale?: boolean }>(
      params?: { includeReadState?: boolean; sinceReadRevision?: number },
      options?: AlookRequestOptions,
    ) => {
      const query = params?.includeReadState
        ? {
            includeReadState: "1",
            ...(typeof params.sinceReadRevision === "number" && params.sinceReadRevision > 0
              ? { sinceReadRevision: params.sinceReadRevision }
              : {}),
          }
        : undefined
      return transport.get<T>("/api/community/users/me/attention", {
        ...withInboxContextHeader(options),
        ...(query ? { query } : {}),
      })
    },

    getReadState: (params?: { sinceRevision?: number }, options?: AlookRequestOptions) => {
      const query = typeof params?.sinceRevision === "number" && params.sinceRevision > 0
        ? { sinceRevision: params.sinceRevision }
        : undefined
      return transport.get<AccountReadStateSnapshot>("/api/community/users/me/read-state", {
        ...options,
        ...(query ? { query } : {}),
      })
    },

    getMarks: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/users/me/marks", withInboxContextHeader(options)),

    dismissInboxTodo: (messageId: string, options?: AlookRequestOptions) =>
      transport.delete<{ revision: number }>(
        `/api/community/users/me/inbox/todos/${encodeURIComponent(messageId)}`,
        options,
      ),

    deleteInboxMention: (mentionId: string, options?: AlookRequestOptions) =>
      transport.delete<{ revision: number }>(
        `/api/community/users/me/inbox/mentions/${encodeURIComponent(mentionId)}`,
        options,
      ),

    markAllInboxRead: (domain: AlookInboxReadAllDomain, options?: AlookRequestOptions) => {
      const segment = domain === "channels" ? "unreads" : domain
      return transport.post<{ revision: number }>(
        `/api/community/users/me/inbox/${segment}/read-all`,
        undefined,
        options,
      )
    },

    /** Cookie-session-only (`requireCookieHumanAuth`). Returns raw Response for custom OTP/401/429 handling. */
    requestAccountDeletionCodeRaw: (options?: AlookRequestOptions) =>
      transport.fetchRaw("/api/community/users/me/account-deletion/code", {
        ...options,
        method: "POST",
        body: "{}",
      }),

    /** Cookie-session-only (`requireCookieHumanAuth`). Returns raw Response for custom OTP/202 handling. */
    deleteAccountRaw: (otp: string, options?: AlookRequestOptions) =>
      transport.fetchRaw("/api/community/users/me/account-deletion", {
        ...options,
        method: "POST",
        body: JSON.stringify({ otp }),
      }),
  }
}

export type AlookMeDomain = ReturnType<typeof createMeDomain>

import {
  COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION, COMMUNITY_INBOX_CONTEXT_HEADER,
  type AccountAttentionSnapshot, type AccountReadStateSnapshot, type CommunitySelfProfileRead,
  type ServerRailCommand, type ServerRailCommitResponse,
} from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/users/me"

function withInboxHeader(options?: AlookRequestOptions): AlookRequestOptions {
  const headers = new Headers(options?.headers)
  headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
  headers.set(COMMUNITY_INBOX_CONTEXT_HEADER, "1")
  return { ...options, headers }
}

export function createMeDomain(t: AlookTransport) {
  return {
    getProfile: <T = CommunitySelfProfileRead>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/profile`, opts),
    updateProfile: <T = CommunitySelfProfileRead>(
      input: { name?: string; aboutMe?: string; statusEmoji?: string | null; statusText?: string | null }, opts?: AlookRequestOptions,
    ) => t.patch<T>(`${BASE}/profile`, input, opts),
    uploadAvatar: (body: FormData, opts?: AlookRequestOptions) =>
      t.post<{ url: string; avatarVersion: number }>(`${BASE}/avatar`, body, opts),
    getDms: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/dms`, opts),
    createGroupDm: <T = { conversation: unknown }>(input: { memberIds: string[]; name?: string | null }, opts?: AlookRequestOptions) =>
      t.post<T>(`${BASE}/group-dms`, { memberIds: input.memberIds, name: input.name ?? null }, opts),
    setDmPin: <T = { channelId: string; pinnedAt: string | null }>(channelId: string, pinned: boolean, opts?: AlookRequestOptions) =>
      pinned ? t.put<T>(`${BASE}/dms/${enc(channelId)}/pin`, undefined, opts) : t.delete<T>(`${BASE}/dms/${enc(channelId)}/pin`, opts),
    setThreadPin: <T = { channelId: string; pinnedAt: string | null }>(
      channelId: string, pinned: boolean, opts?: AlookRequestOptions,
    ) => (pinned
      ? t.put<T>(`${BASE}/threads/${enc(channelId)}/pin`, undefined, opts)
      : t.delete<T>(`${BASE}/threads/${enc(channelId)}/pin`, opts)),
    getDmFollowingBots: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/dms/following-bots`, opts),
    getServerFolders: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/server-folders`, opts),
    commitServerRail: (commands: ServerRailCommand[], opts?: AlookRequestOptions) =>
      t.patch<ServerRailCommitResponse>(`${BASE}/server-rail`, { commands }, opts),
    getChannelDirectory: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/channel-directory`, opts),
    getNotifications: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/notifications`, opts),
    setNotificationSetting: (kind: "server" | "channel", id: string, level: string | null, opts?: AlookRequestOptions) => {
      const path = `${BASE}/notifications/${kind}/${enc(id)}`
      return level === null ? t.delete<void>(path, opts) : t.put<void>(path, { level }, opts)
    },
    getAttention: <T = AccountAttentionSnapshot & { stale?: boolean }>(
      params?: { includeReadState?: boolean; sinceReadRevision?: number }, opts?: AlookRequestOptions,
    ) => {
      const rev = typeof params?.sinceReadRevision === "number" && params.sinceReadRevision > 0 ? params.sinceReadRevision : undefined
      const query = params?.includeReadState ? { includeReadState: "1", ...(rev ? { sinceReadRevision: rev } : {}) } : undefined
      return t.get<T>(`${BASE}/attention`, { ...withInboxHeader(opts), ...(query ? { query } : {}) })
    },
    getReadState: (params?: { sinceRevision?: number }, opts?: AlookRequestOptions) => {
      const rev = typeof params?.sinceRevision === "number" && params.sinceRevision > 0 ? params.sinceRevision : undefined
      return t.get<AccountReadStateSnapshot>(`${BASE}/read-state`, { ...opts, ...(rev ? { query: { sinceRevision: rev } } : {}) })
    },
    getMarks: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/marks`, withInboxHeader(opts)),
    dismissInboxTodo: (messageId: string, opts?: AlookRequestOptions) =>
      t.delete<{ revision: number }>(`${BASE}/inbox/todos/${enc(messageId)}`, opts),
    deleteInboxMention: (mentionId: string, opts?: AlookRequestOptions) =>
      t.delete<{ revision: number }>(`${BASE}/inbox/mentions/${enc(mentionId)}`, opts),
    markAllInboxRead: (domain: "mentions" | "channels" | "dms", opts?: AlookRequestOptions) =>
      t.post<{ revision: number }>(`${BASE}/inbox/${domain === "channels" ? "unreads" : domain}/read-all`, undefined, opts),
    requestAccountDeletionCodeRaw: (opts?: AlookRequestOptions) =>
      t.fetchRaw(`${BASE}/account-deletion/code`, { ...opts, method: "POST", body: "{}" }),
    deleteAccountRaw: (otp: string, opts?: AlookRequestOptions) =>
      t.fetchRaw(`${BASE}/account-deletion`, { ...opts, method: "POST", body: JSON.stringify({ otp }) }),
  }
}

export type AlookMeDomain = ReturnType<typeof createMeDomain>

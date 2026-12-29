import type {
  AccountAttentionSnapshot,
  AccountReadStateSnapshot,
  CommunitySelfProfileRead,
  NotificationPreferences,
  NotificationPreferencesPatch,
  ServerRailCommand,
  ServerRailCommitResponse,
} from "@alook/shared"
import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
  COMMUNITY_INBOX_CONTEXT_HEADER,
} from "@alook/shared/community-contract"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/users/me"

type PinResponse = { channelId: string; pinnedAt: string | null }
type ProfilePatch = {
  name?: string
  aboutMe?: string
  statusEmoji?: string | null
  statusText?: string | null
}

function withInboxHeader(options?: Opts): Opts {
  const headers = new Headers(options?.headers)
  headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
  headers.set(COMMUNITY_INBOX_CONTEXT_HEADER, "1")
  return { ...options, headers }
}

const positiveRev = (value?: number) => (typeof value === "number" && value > 0 ? value : undefined)

export function createMeDomain(t: AlookTransport) {
  const setPin = <T = PinResponse>(kind: "dms" | "threads", id: string, pinned: boolean, opts?: Opts) => {
    const path = `${BASE}/${kind}/${enc(id)}/pin`
    return pinned ? t.put<T>(path, undefined, opts) : t.delete<T>(path, opts)
  }

  return {
    getProfile: <T = CommunitySelfProfileRead>(opts?: Opts) => t.get<T>(`${BASE}/profile`, opts),
    updateProfile: <T = CommunitySelfProfileRead>(input: ProfilePatch, opts?: Opts) =>
      t.patch<T>(`${BASE}/profile`, input, opts),
    uploadAvatar: (body: FormData, opts?: Opts) =>
      t.post<{ url: string; avatarVersion: number }>(`${BASE}/avatar`, body, opts),
    getDms: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/dms`, opts),
    createGroupDm: <T = { conversation: unknown }>(
      input: { memberIds: string[]; name?: string | null },
      opts?: Opts,
    ) => t.post<T>(`${BASE}/group-dms`, { memberIds: input.memberIds, name: input.name ?? null }, opts),
    setDmPin: <T = PinResponse>(id: string, pinned: boolean, opts?: Opts) => setPin<T>("dms", id, pinned, opts),
    setThreadPin: <T = PinResponse>(id: string, pinned: boolean, opts?: Opts) =>
      setPin<T>("threads", id, pinned, opts),
    getDmFollowingBots: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/dms/following-bots`, opts),
    getServerFolders: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/server-folders`, opts),
    commitServerRail: (commands: ServerRailCommand[], opts?: Opts) =>
      t.patch<ServerRailCommitResponse>(`${BASE}/server-rail`, { commands }, opts),
    getChannelDirectory: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/channel-directory`, opts),
    getNotifications: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/notifications`, opts),
    getNotificationPreferences: <T = NotificationPreferences>(opts?: Opts) =>
      t.get<T>(`${BASE}/notifications/preferences`, opts),
    updateNotificationPreferences: <T = NotificationPreferences>(
      body: NotificationPreferencesPatch,
      opts?: Opts,
    ) => t.patch<T>(`${BASE}/notifications/preferences`, body, opts),
    setNotificationSetting: (kind: "server" | "channel", id: string, level: string | null, opts?: Opts) => {
      const path = `${BASE}/notifications/${kind}/${enc(id)}`
      return level === null ? t.delete<void>(path, opts) : t.put<void>(path, { level }, opts)
    },
    getAttention: <T = AccountAttentionSnapshot & { stale?: boolean }>(
      params?: { includeReadState?: boolean; sinceReadRevision?: number },
      opts?: Opts,
    ) => {
      const rev = positiveRev(params?.sinceReadRevision)
      const query = params?.includeReadState
        ? { includeReadState: "1", ...(rev ? { sinceReadRevision: rev } : {}) }
        : undefined
      return t.get<T>(`${BASE}/attention`, { ...withInboxHeader(opts), ...(query ? { query } : {}) })
    },
    getReadState: (params?: { sinceRevision?: number }, opts?: Opts) => {
      const rev = positiveRev(params?.sinceRevision)
      const extra = rev ? { query: { sinceRevision: rev } } : {}
      return t.get<AccountReadStateSnapshot>(`${BASE}/read-state`, { ...opts, ...extra })
    },
    getMarks: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/marks`, withInboxHeader(opts)),
    dismissInboxTodo: (id: string, opts?: Opts) =>
      t.delete<{ revision: number }>(`${BASE}/inbox/todos/${enc(id)}`, opts),
    deleteInboxMention: (id: string, opts?: Opts) =>
      t.delete<{ revision: number }>(`${BASE}/inbox/mentions/${enc(id)}`, opts),
    markAllInboxRead: (domain: "mentions" | "channels" | "dms", opts?: Opts) => {
      const seg = domain === "channels" ? "unreads" : domain
      return t.post<{ revision: number }>(`${BASE}/inbox/${seg}/read-all`, undefined, opts)
    },
    requestAccountDeletionCodeRaw: (opts?: Opts) =>
      t.fetchRaw(`${BASE}/account-deletion/code`, { ...opts, method: "POST", body: "{}" }),
    deleteAccountRaw: (otp: string, opts?: Opts) =>
      t.fetchRaw(`${BASE}/account-deletion`, { ...opts, method: "POST", body: JSON.stringify({ otp }) }),
  }
}

export type AlookMeDomain = ReturnType<typeof createMeDomain>

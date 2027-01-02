import type { MessagesPageParam } from "./community/models/message"

/**
 * TanStack Query key factory for the community feature.
 *
 * Rules:
 * - Every key is `as const` so its literal-tuple type is preserved for
 *   `queryClient.setQueryData` / `invalidateQueries` inference.
 * - Every key derived from a parent extends the parent's tuple, so
 *   `invalidateQueries({ queryKey: communityKeys.inbox() })` invalidates both
 *   inbox feeds under it, `invalidateQueries({ queryKey: communityKeys.server(id) })`
 *   invalidates every subkey of that server, and so on.
 * - Parameterisation matches the underlying route params. Message list keys
 *   identify a loaded window under a stable channel-scoped root.
 */
export const communityKeys = {
  all: ["community"] as const,
  forumPostCounts: (serverId: string) => [...communityKeys.all, "forum-post-counts", serverId] as const,
  selfProfile: () => [...communityKeys.all, "self-profile"] as const,
  ownedSkillPages: (accountId: string) => [...communityKeys.all, "owned-skill-pages", accountId] as const,
  communityDbCollection: (accountId: string, collection: string) =>
    [...communityKeys.all, "db", accountId, collection] as const,

  // ── Servers ──────────────────────────────────────────────────────────────
  servers: () => [...communityKeys.all, "servers"] as const,
  channelRefDirectory: () =>
    [...communityKeys.servers(), "channel-ref-directory"] as const,
  channelRefTargets: () => [...communityKeys.servers(), "channel-ref-target"] as const,
  channelRefTarget: (ref: string, qualification: { accountEpoch: number; accessEpoch: number; lifetime: number; scopes: readonly (readonly [string, number, boolean])[] }) =>
    [...communityKeys.channelRefTargets(), ref, qualification] as const,
  channelRefPointers: () => [...communityKeys.all, "channel-ref-pointers"] as const,
  server: (serverId: string) =>
    [...communityKeys.servers(), serverId] as const,
  forumSidebarThreads: (serverId: string) =>
    [...communityKeys.server(serverId), "forum-sidebar-base"] as const,
  forumSidebarRetained: (serverId: string, childId: string) =>
    [...communityKeys.server(serverId), "forum-sidebar-retained", childId] as const,

  // ── Server-scoped resources ─────────────────────────────────────────────
  members: (serverId: string) =>
    [...communityKeys.server(serverId), "members"] as const,
  presence: (serverId: string) =>
    [...communityKeys.server(serverId), "presence"] as const,
  invites: (serverId: string) =>
    [...communityKeys.server(serverId), "invites"] as const,
  bans: (serverId: string) =>
    [...communityKeys.server(serverId), "bans"] as const,
  adminChannels: (serverId: string) =>
    [...communityKeys.server(serverId), "admin-channels"] as const,
  serverMyPreferences: (serverId: string) =>
    [...communityKeys.server(serverId), "my-preferences"] as const,
  allServerMyPreferences: () =>
    [...communityKeys.all, "server-my-preferences"] as const,
  invitableFriends: (serverId: string) =>
    [...communityKeys.server(serverId), "invitable-friends"] as const,
  // Server metadata fetched for an inline invite card (token → serverName /
  // icon / memberCount). Not scoped under a server since the token is what we
  // have — the id/serverId only comes back with the response.
  inviteInfo: (token: string) =>
    [...communityKeys.all, "invite-info", token] as const,

  // ── Channel-scoped resources ────────────────────────────────────────────
  channelMessages: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "messages"] as const,
  channelLatestMessage: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "latest-message"] as const,
  channelMessagesWindow: (channelId: string, initial: Extract<MessagesPageParam, { mode: "newest" | "anchor" | "anchorSeq" | "since" }>, tag?: string | null) =>
    initial.mode === "newest" && !tag ? communityKeys.channelMessages(channelId)
      : [...communityKeys.channelMessages(channelId), "window", { ...initial, tag: tag ?? null }] as const,
  conversationEntries: (channelId: string) => [...communityKeys.all, "channel", channelId, "entry"] as const,
  conversationEntry: (channelId: string, intent: { serverId?: string | null; anchorMessageId?: string | null; anchorSeq?: number | null; tag?: string | null; preferTail?: boolean; newAfterSeq?: number | null } = {}, qualification?: { accountEpoch: number; accessEpoch: number; channelGeneration: number }) =>
    [...communityKeys.conversationEntries(channelId), {
      serverId: intent.serverId ?? null, anchorMessageId: intent.anchorMessageId ?? null, ...(intent.anchorSeq != null ? { anchorSeq: intent.anchorSeq } : {}), tag: intent.tag ?? null, preferTail: intent.preferTail !== false,
    }, ...(qualification ? [qualification] : [])] as const,
  dmMessages: (dmId: string) =>
    communityKeys.channelMessages(dmId),
  // Explicit membership roster of a private-category channel + the addable
  // (not-yet-member) server members for its picker.
  channelMembers: (channelId: string, relation?: "access" | "notify") =>
    relation ? [...communityKeys.all, "channel", channelId, "members", relation] as const
      : [...communityKeys.all, "channel", channelId, "members"] as const,
  channelPresence: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "presence"] as const,
  channelAddableMembers: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "addable-members"] as const,
  channelPosters: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "posters"] as const,
  channelPermissions: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "permissions"] as const,

  // A thread's notify participant set.
  threadParticipants: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "participants"] as const,

  pins: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "pins"] as const,
  pinnedIdsSeed: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "pinned-ids-seed"] as const,
  serverFollowingBots: (serverId: string) =>
    [...communityKeys.server(serverId), "following-bots"] as const,
  dmFollowingBots: () =>
    [...communityKeys.all, "dms", "following-bots"] as const,
  threads: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "threads"] as const,
  forumFeeds: (channelId: string) =>
    [...communityKeys.threads(channelId), "feed"] as const,
  forumFeed: (channelId: string, tag: string | null) =>
    [...communityKeys.forumFeeds(channelId), tag] as const,
  forumTags: (channelId: string) =>
    [...communityKeys.all, "channel", channelId, "forum-tags"] as const,
  accountReadStateSnapshot: () =>
    [...communityKeys.all, "read-state-snapshot"] as const,
  accountAttention: () =>
    [...communityKeys.all, "attention"] as const,

  // Single hydrated message (opener block, deep-link previews).
  messageRoute: (messageId: string) =>
    [...communityKeys.all, "message-route", messageId] as const,
  message: (messageId: string) =>
    [...communityKeys.all, "message", messageId] as const,
  messageContexts: (_type: "channel" | "dm", channelId: string) =>
    [...communityKeys.all, "channel", channelId, "message-context"] as const,
  messageContext: (type: "channel" | "dm", channelId: string, target: number | string | null) =>
    [...communityKeys.messageContexts(type, channelId), typeof target === "string" ? "id" : "seq", target] as const,
  reactionDetailsAll: () =>
    [...communityKeys.all, "reaction-details"] as const,
  reactionDetails: (messageId: string) =>
    [...communityKeys.reactionDetailsAll(), messageId] as const,

  // ── Inbox ───────────────────────────────────────────────────────────────
  inbox: () => [...communityKeys.all, "inbox"] as const,
  // Per-user saved ("marked") messages, cross-channel newest-first. Nested
  // under inbox() so the WS reconciliation `invalidateQueries({ queryKey:
  // communityKeys.inbox() })` refreshes it alongside the other feeds.
  inboxMarked: () => [...communityKeys.inbox(), "marked"] as const,
  // Whether the viewer has marked a single message — fetched lazily when the
  // message's ⋯ menu opens (drives the Mark/Unmark label). Keyed per message
  // so re-opening the same menu reuses the cached answer.
  messageMarked: (messageId: string) =>
    [...communityKeys.all, "message", messageId, "marked"] as const,

  // ── Social ──────────────────────────────────────────────────────────────
  friends: () => [...communityKeys.all, "friends"] as const,
  friendsPresence: () => [...communityKeys.friends(), "presence"] as const,
  dms: () => [...communityKeys.all, "dms"] as const,
  folders: () => [...communityKeys.all, "folders"] as const,

  // ── Machines / daemons ──────────────────────────────────────────────────
  machines: () => [...communityKeys.all, "machines"] as const,
  ownerSecurityInventory: () => [...communityKeys.all, "owner-security", "inventory"] as const,
  machineAccounts: (machineId: string) =>
    [...communityKeys.machines(), machineId, "accounts"] as const,
  runtimeLatestVersions: () => [...communityKeys.all, "runtime-latest-versions"] as const,
  runtimeModels: (machineId: string, runtimeId: string) =>
    [...communityKeys.machines(), machineId, "runtime-models", runtimeId] as const,

  // ── Bots ────────────────────────────────────────────────────────────────
  bots: () => [...communityKeys.all, "bots"] as const,
  botUsage: () => [...communityKeys.bots(), "usage"] as const,
  schedule: () => [...communityKeys.all, "schedule"] as const,
  scheduleEvents: (params: { from: string; to: string }) =>
    [...communityKeys.schedule(), "events", params.from, params.to] as const,
  scheduleSourceMessage: (messageId: string) =>
    [...communityKeys.schedule(), "source-message", messageId] as const,
  botPii: (machineId: string, botId: string) => [...communityKeys.all, "pii", machineId, botId] as const,
  botLocalTriggers: (machineId: string, botId: string) =>
    [...communityKeys.all, "local-triggers", machineId, botId] as const,
  billing: () => [...communityKeys.all, "billing"] as const,
  bugReport: (reportId: string) =>
    [...communityKeys.all, "bug-report", reportId] as const,
  botAuditLog: (botId: string) =>
    [...communityKeys.all, "bot", botId, "audit-log"] as const,
  botAuditPreview: (botId: string) =>
    [...communityKeys.all, "bot", botId, "audit-preview"] as const,
  botWakeTriggers: (botId: string) =>
    [...communityKeys.all, "bot", botId, "wake-triggers"] as const,
  botMarks: (botId: string) =>
    [...communityKeys.all, "bot", botId, "marks"] as const,
  botTasks: () =>
    [...communityKeys.all, "bot-tasks"] as const,
  botTaskDetail: (messageId: string) =>
    [...communityKeys.all, "bot-tasks", messageId] as const,

  // ── Notification settings ───────────────────────────────────────────────
  notificationSettings: () =>
    [...communityKeys.all, "notification-settings"] as const,
  notificationPreferences: () =>
    [...communityKeys.all, "notification-preferences"] as const,
  botMemberships: (botId: string) => [...communityKeys.all, "bot", botId, "memberships"] as const,
  botWebhooks: (botId: string) => [...communityKeys.all, "bot", botId, "webhooks"] as const,
  botWebhookDeliveries: (botId: string, webhookId: string) =>
    [...communityKeys.botWebhooks(botId), webhookId, "deliveries"] as const,
  botImQrStatus: (botId: string, triggerId: string) =>
    [...communityKeys.botWebhooks(botId), triggerId, "im-qr"] as const,
  botNotificationSetting: (botId: string, scope: "server" | "channel", scopeId: string) =>
    [...communityKeys.all, "bot", botId, "notification-settings", scope, scopeId] as const,

  // ── Profile / user cards ────────────────────────────────────────────────
  profile: (userId: string, serverId?: string | null) =>
    serverId
      ? [...communityKeys.all, "profile", userId, serverId] as const
      : [...communityKeys.all, "profile", userId] as const,

  // ── Personal Memes / Stickers ───────────────────────────────────────────
  memes: () =>
    [...communityKeys.all, "memes"] as const,

  // ── User Feedback Reply ─────────────────────────────────────────────────
  userFeedbackLatestReply: () =>
    [...communityKeys.all, "user-feedback", "latest-reply"] as const,
} as const

const reservedServerIdSegments = new Set<string>([
  communityKeys.channelRefDirectory()[2],
  communityKeys.channelRefTargets()[2],
  "__none__",
  "__pending__",
])

export type CommunityServerDetailQueryKey = ReturnType<typeof communityKeys.server>

const isSegment = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v !== "__none__"

export function isCommunityServerIdSegment(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !reservedServerIdSegments.has(value)
}

export function isCommunityServerDetailQueryKey(
  key: readonly unknown[],
): key is CommunityServerDetailQueryKey {
  return key.length === 3 && key[0] === "community" && key[1] === "servers" && isCommunityServerIdSegment(key[2])
}

export function isServerScopedKey<S extends string>(
  key: readonly unknown[],
  leaf: S,
  options?: { serverId?: string; allowExtra?: boolean },
): key is readonly ["community", "servers", string, S, ...unknown[]] {
  return (options?.allowExtra ? key.length >= 4 : key.length === 4)
    && key[0] === "community" && key[1] === "servers" && isCommunityServerIdSegment(key[2])
    && (options?.serverId === undefined || key[2] === options.serverId) && key[3] === leaf
}

export function isChannelScopedKey<S extends string>(
  key: readonly unknown[],
  leaf: S,
  allowExtra = false,
): key is readonly ["community", "channel", string, S, ...unknown[]] {
  return (allowExtra ? key.length >= 4 : key.length === 4)
    && key[0] === "community" && key[1] === "channel" && isSegment(key[2]) && key[3] === leaf
}

export function isBotScopedKey<S extends string>(
  key: readonly unknown[],
  leaf: S,
  length = 4,
): key is readonly ["community", "bot", string, S, ...unknown[]] {
  return key.length === length && key[0] === "community" && key[1] === "bot" && isSegment(key[2]) && key[3] === leaf
}

export function isBotNotificationSettingKey(
  key: readonly unknown[],
): key is ReturnType<typeof communityKeys.botNotificationSetting> {
  return isBotScopedKey(key, "notification-settings", 6)
    && (key[4] === "server" || key[4] === "channel") && isSegment(key[5])
}

export function isSidebarFollowingBotsKey(key: readonly unknown[]): boolean {
  return isServerScopedKey(key, "following-bots")
    || (key.length === 3 && key[0] === "community" && key[1] === "dms" && key[2] === "following-bots")
}

export function isBotTasksKey(key: readonly unknown[]): key is ReturnType<typeof communityKeys.botTasks> {
  return key.length === 2 && key[0] === "community" && key[1] === "bot-tasks"
}

export function isBotTaskDetailKey(key: readonly unknown[]): key is ReturnType<typeof communityKeys.botTaskDetail> {
  return key.length === 3 && key[0] === "community" && key[1] === "bot-tasks" && isSegment(key[2])
}

export function isProfileCardKey(
  key: readonly unknown[],
  userId?: string,
): key is readonly ["community", "profile", string, ...unknown[]] {
  return (key.length === 3 || key.length === 4)
    && key[0] === "community" && key[1] === "profile" && isSegment(key[2])
    && (userId === undefined || key[2] === userId)
}

import {
  canManageServer,
  canManageServerMember,
  canSeePrivateChannel,
  isServerOwner,
  type CommunityRole,
} from "./community-roles"
import {
  MAX_SERVER_THEME_JSON_BYTES,
  parseServerThemeConfig,
} from "../community/server-theme"

export const SERVER_POLICY_SCOPES = ["everyone", "admins_only"] as const
export type ServerPolicyScope = (typeof SERVER_POLICY_SCOPES)[number]

export const SERVER_DEFAULT_NOTIFICATION_LEVELS = ["all", "mentions"] as const
export type ServerDefaultNotificationLevel = (typeof SERVER_DEFAULT_NOTIFICATION_LEVELS)[number]

export const CHANNEL_POSTING_POLICIES = ["everyone", "admins_only"] as const
export type ChannelPostingPolicy = (typeof CHANNEL_POSTING_POLICIES)[number]

export const CHANNEL_PERMISSIONS = ["none", "read", "write"] as const
export type ChannelPermission = (typeof CHANNEL_PERMISSIONS)[number]

export const CHANNEL_BOT_DEFAULT_PERMISSIONS = ["write", "read", "none"] as const
export type ChannelBotDefaultPermission = (typeof CHANNEL_BOT_DEFAULT_PERMISSIONS)[number]

export const CHANNEL_PERMISSION_OVERRIDE_RELATIONS = ["poster", "perm_read", "perm_none"] as const
export type ChannelPermissionOverrideRelation = (typeof CHANNEL_PERMISSION_OVERRIDE_RELATIONS)[number]

/**
 * Server-level access modes (`read_write` | `read_only`) & 3-tier taxonomy (`AccessTier`):
 * - `read` (allowed under `read_only`): server/channel list, member, channel history,
 *   inbox pull, WS push, search, forward source read, attachment download,
 *   page read/list/state get, schedule list.
 * - `self_state` (allowed under `read_only`): inbox ack, channel read cursor,
 *   personal notification prefs, server/channel/thread self-leave.
 * - `write` (blocked `403` under `read_only`): message send, message forward target,
 *   thread/forum post create, channel rename/delete, attachment upload, emoji, tag,
 *   mark (set/update/remove), pin, WS typing start, schedule create/update(incl. ack)/delete
 *   anchored to server, household Page/Doc/Slides/Dashboard/State/Cover/Asset/Archive mutations,
 *   and governance writes.
 */
export const ACCESS_MODES = ["read_write", "read_only"] as const
export type AccessMode = (typeof ACCESS_MODES)[number]
export type BotAccessMode = AccessMode

export const ACCESS_TIERS = ["read", "self_state", "write"] as const
export type AccessTier = (typeof ACCESS_TIERS)[number]

export type WriteBlockedReason = "server_read_only" | "channel_read_only"

export type EffectiveChannelAccess = {
  channelPermission: ChannelPermission
  memberAccessMode: AccessMode
  canRead: boolean
  canWrite: boolean
  writeBlockedReason: WriteBlockedReason | null
}

export type ServerPolicy = {
  invitePolicy: ServerPolicyScope
  privateChannelCreatePolicy: ServerPolicyScope
  defaultNotificationLevel: ServerDefaultNotificationLevel
}

export const DEFAULT_SERVER_POLICY: ServerPolicy = {
  invitePolicy: "everyone",
  privateChannelCreatePolicy: "everyone",
  defaultNotificationLevel: "all",
}

export type PermissionSubject = {
  userId?: string | null
  role?: CommunityRole | string | null
  isBot?: boolean
  applyBotDefault?: boolean
  roleIds?: readonly string[]
}

export const SERVER_CAPABILITIES = [
  "server.edit_profile",
  "server.manage_permissions",
  "server.manage_theme",
  "server.manage_categories",
  "server.create_public_channel",
  "server.create_private_channel",
  "server.create_invite",
  "server.revoke_invite",
  "server.manage_member",
  "server.ban_member",
  "server.view_private_directory",
  "server.onboard",
  "server.transfer_ownership",
  "server.delete",
] as const
export type ServerCapability = (typeof SERVER_CAPABILITIES)[number]

export const CHANNEL_CAPABILITIES = [
  "channel.read",
  "channel.post",
  "channel.react",
  "channel.reply_thread",
  "channel.manage",
  "channel.manage_posting_policy",
  "channel.add_member",
  "channel.remove_member",
] as const
export type ChannelCapability = (typeof CHANNEL_CAPABILITIES)[number]

export const CHANNEL_CAPABILITY_ACCESS_TIER = {
  "channel.read": "read",
  "channel.post": "write",
  "channel.react": "write",
  "channel.reply_thread": "write",
  "channel.manage": "write",
  "channel.manage_posting_policy": "write",
  "channel.add_member": "write",
  "channel.remove_member": "write",
} as const satisfies Record<ChannelCapability, AccessTier>

export function allowsAccessTier(
  memberAccessMode: AccessMode | string | null | undefined,
  tier: AccessTier,
): boolean {
  return tier !== "write" || normalizeAccessMode(memberAccessMode) !== "read_only"
}

type BotServerCreateDenyReason = "not_member" | "server_read_only" | "owner_not_admin"

/**
 * Additive-only server category/channel creation inheritance for bots:
 * a bot may create categories or channels on server `S` iff the bot itself
 * is an active, writable member of `S` and its owner is an active `owner`/`admin` of `S`.
 */
export function canBotInheritServerCreate(input: {
  botMemberRole?: string | null
  botAccessMode?: AccessMode | string | null
  ownerRole?: string | null
}): { ok: true } | { ok: false; reason: BotServerCreateDenyReason } {
  if (!isMemberRole(input.botMemberRole)) return { ok: false, reason: "not_member" }
  if (!allowsAccessTier(input.botAccessMode, "write")) return { ok: false, reason: "server_read_only" }
  if (!canManageServer(input.ownerRole)) return { ok: false, reason: "owner_not_admin" }
  return { ok: true }
}

export function isServerPolicyScope(value: unknown): value is ServerPolicyScope {
  return typeof value === "string" && (SERVER_POLICY_SCOPES as readonly string[]).includes(value)
}

export function isServerDefaultNotificationLevel(value: unknown): value is ServerDefaultNotificationLevel {
  return typeof value === "string" && (SERVER_DEFAULT_NOTIFICATION_LEVELS as readonly string[]).includes(value)
}

export { MAX_SERVER_THEME_JSON_BYTES }

export function isValidServerTheme(value: unknown): value is string | null {
  if (value === null) return true
  if (typeof value !== "string") return false
  if (value.length === 0 || value !== value.trim()) return false
  return parseServerThemeConfig(value) !== null
}

export function isChannelPostingPolicy(value: unknown): value is ChannelPostingPolicy {
  return typeof value === "string" && (CHANNEL_POSTING_POLICIES as readonly string[]).includes(value)
}

export function isChannelPermission(value: unknown): value is ChannelPermission {
  return typeof value === "string" && (CHANNEL_PERMISSIONS as readonly string[]).includes(value)
}

export function isChannelBotDefaultPermission(value: unknown): value is ChannelBotDefaultPermission {
  return typeof value === "string" && (CHANNEL_BOT_DEFAULT_PERMISSIONS as readonly string[]).includes(value)
}

export function isChannelPermissionOverrideRelation(value: unknown): value is ChannelPermissionOverrideRelation {
  return typeof value === "string" && (CHANNEL_PERMISSION_OVERRIDE_RELATIONS as readonly string[]).includes(value)
}

export function isAccessMode(value: unknown): value is AccessMode {
  return typeof value === "string" && (ACCESS_MODES as readonly string[]).includes(value)
}

export function normalizeAccessMode(value?: string | null): AccessMode {
  return isAccessMode(value) ? value : "read_write"
}

export function projectMemberAccessMode(input: {
  isBot?: boolean | number | null
  botAccessMode?: string | null
}): AccessMode {
  const isBot = input.isBot === true || input.isBot === 1
  return isBot ? normalizeAccessMode(input.botAccessMode) : "read_write"
}

export function formatAccessDeniedError(
  reason: WriteBlockedReason | null | undefined,
  fallback: string,
): string {
  switch (reason) {
    case "server_read_only":
      return "This bot is set to read-only in this server"
    case "channel_read_only":
      return "This channel is read-only"
    default:
      return fallback
  }
}

export function resolveEffectiveChannelAccess(
  channel: {
    postingPolicy?: string | null
    botDefaultPermission?: string | null
  },
  subject: {
    userId?: string | null
    role?: CommunityRole | string | null
    isBot?: boolean
    applyBotDefault?: boolean
  },
  overrideRelation?: string | null,
  memberAccessMode?: AccessMode | string | null,
): EffectiveChannelAccess {
  const channelPermission = resolveChannelPermission(channel, subject, overrideRelation)
  const normalizedMode = normalizeAccessMode(memberAccessMode)
  const canRead = channelPermission !== "none"
  const canWrite = channelPermission === "write" && normalizedMode !== "read_only"
  const writeBlockedReason: WriteBlockedReason | null = canWrite
    ? null
    : normalizedMode === "read_only"
      ? "server_read_only"
      : "channel_read_only"
  return {
    channelPermission,
    memberAccessMode: normalizedMode,
    canRead,
    canWrite,
    writeBlockedReason,
  }
}

export function normalizeChannelBotDefaultPermission(value?: string | null): ChannelBotDefaultPermission {
  return isChannelBotDefaultPermission(value) ? value : "write"
}

export function permissionToOverrideRelation(permission: ChannelPermission): ChannelPermissionOverrideRelation {
  switch (permission) {
    case "write":
      return "poster"
    case "read":
      return "perm_read"
    case "none":
      return "perm_none"
  }
}

export function overrideRelationToPermission(relation?: string | null): ChannelPermission | null {
  switch (relation) {
    case "poster":
      return "write"
    case "perm_read":
      return "read"
    case "perm_none":
      return "none"
    default:
      return null
  }
}

export function resolveChannelPermission(
  channel: {
    postingPolicy?: string | null
    botDefaultPermission?: string | null
  },
  subject: {
    userId?: string | null
    role?: CommunityRole | string | null
    isBot?: boolean
    applyBotDefault?: boolean
  },
  overrideRelation?: string | null,
): ChannelPermission {
  if (!subject.isBot && canManageServer(subject.role)) {
    return "write"
  }
  const override = overrideRelationToPermission(overrideRelation)
  if (override !== null) {
    return override
  }
  const postingPolicy = normalizeChannelPostingPolicy(channel.postingPolicy)
  const applyBotDefault = subject.applyBotDefault ?? Boolean(subject.isBot)
  if (applyBotDefault) {
    const botDefault = normalizeChannelBotDefaultPermission(channel.botDefaultPermission)
    if (postingPolicy === "admins_only" && botDefault === "write") {
      return "read"
    }
    return botDefault
  }
  return postingPolicy === "admins_only" ? "read" : "write"
}

export function normalizeServerPolicy(input?: Partial<{
  invitePolicy?: string | null
  privateChannelCreatePolicy?: string | null
  defaultNotificationLevel?: string | null
}> | null): ServerPolicy {
  return {
    invitePolicy: isServerPolicyScope(input?.invitePolicy) ? input.invitePolicy : DEFAULT_SERVER_POLICY.invitePolicy,
    privateChannelCreatePolicy: isServerPolicyScope(input?.privateChannelCreatePolicy)
      ? input.privateChannelCreatePolicy
      : DEFAULT_SERVER_POLICY.privateChannelCreatePolicy,
    defaultNotificationLevel: isServerDefaultNotificationLevel(input?.defaultNotificationLevel)
      ? input.defaultNotificationLevel
      : DEFAULT_SERVER_POLICY.defaultNotificationLevel,
  }
}

export function normalizeChannelPostingPolicy(value?: string | null): ChannelPostingPolicy {
  return isChannelPostingPolicy(value) ? value : "everyone"
}

function isMemberRole(role?: string | null): boolean {
  return role === "owner" || role === "admin" || role === "member"
}

export type ServerCapabilityContext = {
  policy?: Partial<ServerPolicy> | null
  targetMember?: {
    userId?: string | null
    role?: string | null
    isBot?: boolean
  }
  inviteCreatorId?: string | null
}

export function evaluateServerCapability(
  subject: PermissionSubject,
  capability: ServerCapability,
  context?: ServerCapabilityContext,
): boolean {
  if (!isMemberRole(subject.role)) return false
  const policy = normalizeServerPolicy(context?.policy)
  const isAdmin = canManageServer(subject.role)
  const isOwner = isServerOwner(subject.role)
  const isHuman = !subject.isBot

  switch (capability) {
    case "server.edit_profile":
    case "server.manage_permissions":
    case "server.manage_theme":
    case "server.manage_categories":
    case "server.create_public_channel":
    case "server.view_private_directory":
    case "server.onboard":
      return isHuman && isAdmin
    case "server.create_private_channel":
      if (!isHuman) return false
      return policy.privateChannelCreatePolicy === "everyone" ? true : isAdmin
    case "server.create_invite":
      if (!isHuman) return false
      return policy.invitePolicy === "everyone" ? true : isAdmin
    case "server.revoke_invite":
      if (!isHuman) return false
      return isAdmin || (Boolean(subject.userId) && Boolean(context?.inviteCreatorId) && subject.userId === context?.inviteCreatorId)
    case "server.manage_member":
    case "server.ban_member":
      if (!isHuman) return false
      if (!context?.targetMember) return isAdmin
      return canManageServerMember({
        actorRole: subject.role,
        targetRole: context.targetMember.role,
        actorUserId: subject.userId,
        targetUserId: context.targetMember.userId,
      })
    case "server.transfer_ownership":
      if (!isHuman || !isOwner) return false
      if (!context?.targetMember) return true
      if (context.targetMember.isBot) return false
      if (!isMemberRole(context.targetMember.role)) return false
      if (subject.userId && context.targetMember.userId && subject.userId === context.targetMember.userId) return false
      return true
    case "server.delete":
      return isHuman && isOwner
  }
}

export type ChannelCapabilityContext = {
  isPrivate: boolean
  isCreator: boolean
  isChannelMember: boolean
  postingPolicy?: string | null
  botDefaultPermission?: string | null
  permissionOverride?: string | null
  memberAccessMode?: AccessMode | string | null
  isAllowedPoster?: boolean
  targetUserId?: string | null
  targetIsCreator?: boolean
}

export function evaluateChannelCapability(
  subject: PermissionSubject,
  capability: ChannelCapability,
  context: ChannelCapabilityContext,
): boolean {
  if (!isMemberRole(subject.role)) return false
  const isAdmin = canManageServer(subject.role)
  const canReadAccess = context.isPrivate
    ? canSeePrivateChannel({ isCreator: context.isCreator, isChannelMember: context.isChannelMember })
    : true
  if (!canReadAccess) return false

  const isHuman = !subject.isBot
  const effectiveOverride = context.permissionOverride ?? (context.isAllowedPoster ? "poster" : null)
  const effective = resolveEffectiveChannelAccess(
    {
      postingPolicy: context.postingPolicy,
      botDefaultPermission: context.botDefaultPermission,
    },
    subject,
    effectiveOverride,
    context.memberAccessMode,
  )
  if (!allowsAccessTier(effective.memberAccessMode, CHANNEL_CAPABILITY_ACCESS_TIER[capability])) {
    return false
  }

  switch (capability) {
    case "channel.read":
    case "channel.react":
      return effective.canRead
    case "channel.post":
    case "channel.reply_thread":
      return effective.canWrite
    case "channel.manage":
      return isHuman && (isAdmin || (context.isPrivate && context.isCreator))
    case "channel.manage_posting_policy":
      return isHuman && isAdmin
    case "channel.add_member":
      return isHuman && context.isPrivate
    case "channel.remove_member": {
      if (!context.isPrivate) return false
      const isSelf = Boolean(subject.userId) && Boolean(context.targetUserId) && subject.userId === context.targetUserId
      if (context.targetIsCreator && !isSelf) return false
      return isSelf || (isHuman && context.isCreator)
    }
  }
}

export interface SurfaceAccessRowInput<TChannel extends { serverId: string | null; creatorId: string | null }> {
  channel: TChannel
  parentChannel?: TChannel | null
  serverMemberId: string | null; serverMemberRole: string | null
  serverMemberBotAccessMode?: string | null
  parentId?: string | null; parentServerId?: string | null; parentCreatorId?: string | null
  parentPostingPolicy?: string | null; parentBotDefaultPermission?: string | null
  anchorCategoryPrivate: number | boolean | null | undefined
  selfAccessId: string | null; permissionOverride: ChannelPermissionOverrideRelation | null
  selfIsBot: number | boolean | null | undefined; selfOwnerUserId: string | null
  botOwnerHideMyBots: number | boolean | null | undefined
  botOwnerAllowInPrivate: number | boolean | null | undefined
  botOwnerAccessId: string | null
  dmOtherUserId?: string | null; dmBlocked?: number | boolean | null; dmAreFriends?: boolean
}

export function buildMessageSurfaceAccessContext<TChannel extends { serverId: string | null; creatorId: string | null }>(
  input: SurfaceAccessRowInput<TChannel>,
) {
  const isBotFlag = input.selfIsBot === true || input.selfIsBot === 1
  const parentExists = (input.parentId ?? null) !== null
  const anchorCategoryPrivate = input.anchorCategoryPrivate === true || input.anchorCategoryPrivate === 1
  const anchorCreatorId = parentExists ? (input.parentCreatorId ?? null) : input.channel.creatorId
  const isUnattendedPrivateBot = isBotFlag && Boolean(input.channel.serverId) && anchorCategoryPrivate
    && Boolean(input.selfOwnerUserId) && !(input.botOwnerAllowInPrivate === true || input.botOwnerAllowInPrivate === 1)
    && anchorCreatorId !== input.selfOwnerUserId && input.botOwnerAccessId === null
  const isHiddenBot = isBotFlag && Boolean(input.channel.serverId)
    && (input.botOwnerHideMyBots === true || input.botOwnerHideMyBots === 1)
  const memberAccessMode = projectMemberAccessMode({
    isBot: isBotFlag,
    botAccessMode: input.serverMemberBotAccessMode,
  })
  return {
    channel: input.channel, parentChannel: parentExists ? (input.parentChannel ?? null) : null,
    serverMemberId: input.serverMemberId, serverMemberRole: input.serverMemberRole,
    memberAccessMode,
    parentExists, parentServerId: input.parentServerId ?? null, parentCreatorId: input.parentCreatorId ?? null,
    parentPostingPolicy: input.parentPostingPolicy ?? null, parentBotDefaultPermission: input.parentBotDefaultPermission ?? null,
    anchorCategoryPrivate, hasAnchorAccess: input.selfAccessId !== null && !isUnattendedPrivateBot,
    isAllowedPoster: input.permissionOverride === "poster", permissionOverride: input.permissionOverride,
    isBot: isBotFlag, applyBotDefault: isBotFlag && !isHiddenBot, isHiddenBot,
    dmOtherUserId: input.dmOtherUserId ?? null, dmBlocked: Boolean(input.dmBlocked), dmAreFriends: input.dmAreFriends ?? false,
  }
}

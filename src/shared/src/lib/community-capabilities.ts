import {
  canManageServer,
  canManageServerMember,
  canSeePrivateChannel,
  isServerOwner,
  type CommunityRole,
} from "./community-roles"

export const SERVER_POLICY_SCOPES = ["everyone", "admins_only"] as const
export type ServerPolicyScope = (typeof SERVER_POLICY_SCOPES)[number]

export const SERVER_DEFAULT_NOTIFICATION_LEVELS = ["all", "mentions"] as const
export type ServerDefaultNotificationLevel = (typeof SERVER_DEFAULT_NOTIFICATION_LEVELS)[number]

export const CHANNEL_POSTING_POLICIES = ["everyone", "admins_only"] as const
export type ChannelPostingPolicy = (typeof CHANNEL_POSTING_POLICIES)[number]

export const CHANNEL_BOT_ACCESS_POLICIES = ["all", "members_can_add", "admins_only"] as const
export type ChannelBotAccessPolicy = (typeof CHANNEL_BOT_ACCESS_POLICIES)[number]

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
  "channel.manage_bot_access_policy",
  "channel.add_member",
  "channel.remove_member",
] as const
export type ChannelCapability = (typeof CHANNEL_CAPABILITIES)[number]

export function isServerPolicyScope(value: unknown): value is ServerPolicyScope {
  return typeof value === "string" && (SERVER_POLICY_SCOPES as readonly string[]).includes(value)
}

export function isServerDefaultNotificationLevel(value: unknown): value is ServerDefaultNotificationLevel {
  return typeof value === "string" && (SERVER_DEFAULT_NOTIFICATION_LEVELS as readonly string[]).includes(value)
}

export const MAX_SERVER_THEME_LENGTH = 64
const SERVER_THEME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function isValidServerTheme(value: unknown): value is string | null {
  if (value === null) return true
  return typeof value === "string" && value.length <= MAX_SERVER_THEME_LENGTH && SERVER_THEME_PATTERN.test(value)
}

export function isChannelPostingPolicy(value: unknown): value is ChannelPostingPolicy {
  return typeof value === "string" && (CHANNEL_POSTING_POLICIES as readonly string[]).includes(value)
}

export function isChannelBotAccessPolicy(value: unknown): value is ChannelBotAccessPolicy {
  return typeof value === "string" && (CHANNEL_BOT_ACCESS_POLICIES as readonly string[]).includes(value)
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

export function normalizeChannelBotAccessPolicy(value?: string | null): ChannelBotAccessPolicy {
  return isChannelBotAccessPolicy(value) ? value : "all"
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
      return isHuman && isAdmin
    case "server.onboard":
      return isAdmin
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
  botAccessPolicy?: string | null
  isTopLevel?: boolean
  targetUserId?: string | null
  targetIsCreator?: boolean
  targetIsBot?: boolean
  targetOwnerUserId?: string | null
}

export function evaluateChannelCapability(
  subject: PermissionSubject,
  capability: ChannelCapability,
  context: ChannelCapabilityContext,
): boolean {
  if (!isMemberRole(subject.role)) return false
  const isAdmin = canManageServer(subject.role)
  const canRead = context.isPrivate
    ? canSeePrivateChannel({ isCreator: context.isCreator, isChannelMember: context.isChannelMember })
    : true
  if (!canRead) return false

  const postingPolicy = normalizeChannelPostingPolicy(context.postingPolicy)
  const botAccessPolicy = normalizeChannelBotAccessPolicy(context.botAccessPolicy)
  const isHuman = !subject.isBot
  const isTopLevel = context.isTopLevel !== false
  const isRestrictedPublicBot = !context.isPrivate && Boolean(subject.isBot) && botAccessPolicy !== "all" && !context.isChannelMember

  switch (capability) {
    case "channel.read":
      return true
    case "channel.react":
      return !isRestrictedPublicBot
    case "channel.post":
    case "channel.reply_thread":
      if (isRestrictedPublicBot) return false
      return postingPolicy === "everyone" ? true : isAdmin
    case "channel.manage":
      return isHuman && (isAdmin || (context.isPrivate && context.isCreator))
    case "channel.manage_posting_policy":
      return isHuman && isAdmin
    case "channel.manage_bot_access_policy":
      return isHuman && isAdmin && !context.isPrivate && isTopLevel
    case "channel.add_member": {
      if (!isHuman) return false
      if (context.isPrivate) return true
      if (!isTopLevel || botAccessPolicy === "all") return false
      if (context.targetIsBot === false) return false
      if (botAccessPolicy === "admins_only") return isAdmin
      if (isAdmin) return true
      if (context.targetOwnerUserId !== undefined) {
        return Boolean(subject.userId) && context.targetOwnerUserId === subject.userId
      }
      return true
    }
    case "channel.remove_member": {
      const isSelf = Boolean(subject.userId) && Boolean(context.targetUserId) && subject.userId === context.targetUserId
      if (context.isPrivate) {
        if (context.targetIsCreator && !isSelf) return false
        return isSelf || (isHuman && context.isCreator)
      }
      if (!isTopLevel || botAccessPolicy === "all") return false
      if (context.targetIsBot === false) return false
      if (isSelf) return Boolean(subject.isBot)
      if (!isHuman) return false
      if (isAdmin) return true
      if (context.targetOwnerUserId !== undefined) {
        return Boolean(subject.userId) && context.targetOwnerUserId === subject.userId
      }
      return false
    }
  }
}

import { formatHandle } from "../lib/discriminator"
import type { FriendCard, ServerMember } from "./cli-contract"
import { CommunityResourceProfileSchema } from "./profile-resource"
import { HUMAN_STATUS_PRESETS } from "./status-presets"
import { WS_EVENTS } from "./ws-events"
import type { z } from "zod"

type CommunityResourceProfile = z.infer<typeof CommunityResourceProfileSchema>

export type ActorVisibilityScope =
  | { kind: "server"; serverId: string; viewerId?: string; revealToOwner?: boolean }
  | { kind: "group_dm"; viewerId: string }
  | { kind: "dm"; viewerId: string }
  | { kind: "viewer"; viewerId: string; alwaysHideNonFriends?: boolean; preloadedViewerServerIds?: readonly string[] }
  | { kind: "broadcast_server"; serverId: string }
  | { kind: "broadcast_group_dm" }
  | { kind: "owner_self"; ownerUserId: string }

export function scopeForChannel(
  viewerId: string,
  channel: { serverId?: string | null; type?: string | null },
): ActorVisibilityScope {
  if (channel.serverId) return { kind: "server", serverId: channel.serverId, viewerId }
  if (channel.type === "dm") return { kind: "dm", viewerId }
  return { kind: "group_dm", viewerId }
}

export function pickMaskedBotStatus(botUserId: string): { statusEmoji: string; statusText: string } {
  let hash = 0x811c9dc5
  for (let i = 0; i < botUserId.length; i += 1) {
    hash ^= botUserId.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const preset = HUMAN_STATUS_PRESETS[hash % HUMAN_STATUS_PRESETS.length]!
  return { statusEmoji: preset.emoji, statusText: preset.text }
}

export function isHiddenServerBotRow(row: {
  isBot?: boolean | null
  userIsBot?: boolean | null
  ownerHideMyBots?: boolean | null
}): boolean {
  return (row.isBot === true || row.userIsBot === true) && row.ownerHideMyBots !== false
}

export function communityUserAvatarUrl(userId: string, avatarVersion?: number): string {
  const base = `/api/community/users/${userId}/avatar`
  return avatarVersion && avatarVersion > 0 ? `${base}?v=${avatarVersion}` : base
}

export function communityBotAvatarUrl(botId: string, avatarVersion?: number): string {
  const base = `/api/community/bots/${botId}/avatar`
  return avatarVersion && avatarVersion > 0 ? `${base}?v=${avatarVersion}` : base
}

function isDirectChildKey(key: string, prefix: string): boolean {
  if (!key.startsWith(prefix)) return false
  const suffix = key.slice(prefix.length)
  return suffix.length > 0 && !suffix.includes("/")
}

export function buildServerIconKey(serverId: string, fileId: string): string {
  return `server-icon/${serverId}/${fileId}`
}

export function isOwnedServerIconKey(key: string, serverId: string): boolean {
  return isDirectChildKey(key, `server-icon/${serverId}/`)
}

export function buildUserAvatarKey(userId: string): string {
  return `user-avatar/${userId}`
}

export function buildUserAvatarObjectKey(userId: string, fileId: string): string {
  return `${buildUserAvatarKey(userId)}/objects/${fileId}`
}

export function isOwnedUserAvatarObjectKey(key: string, userId: string): boolean {
  return isDirectChildKey(key, `${buildUserAvatarKey(userId)}/objects/`)
}

export function buildBotAvatarKey(botId: string): string {
  return `bot-avatar/${botId}`
}

export function buildBotAvatarObjectKey(botId: string, fileId: string): string {
  return `${buildBotAvatarKey(botId)}/objects/${fileId}`
}

export function isOwnedBotAvatarObjectKey(key: string, botId: string): boolean {
  return isDirectChildKey(key, `${buildBotAvatarKey(botId)}/objects/`)
}

export function canonicalCommunityUserImage(
  userId: string,
  image: string | null,
  avatarVersion: number,
): string | null {
  if (!image) return null
  const basePath = image.split("?", 1)[0]
  return basePath === communityUserAvatarUrl(userId) || basePath === communityBotAvatarUrl(userId)
    ? communityUserAvatarUrl(userId, avatarVersion)
    : image
}

declare const ProjectedActorBrand: unique symbol

export type ActorProjectionInput = {
  id: string
  isBot?: boolean | null
  revealBot?: boolean
  image?: string | null
  avatarVersion?: number
  aboutMe?: string | null
  bannerColor?: string | null
  statusEmoji?: string | null
  statusText?: string | null
  ownerUserId?: string | null
  viewerId?: string | null
  includeOwnerForAll?: boolean
}

export type ProjectedActorFields = {
  readonly [ProjectedActorBrand]: true
  readonly kind: "human" | "bot"
  readonly isBot: boolean
  readonly isMaskedBot: boolean
  readonly avatar: string | null
  readonly aboutMe: string
  readonly bannerColor: string | null
  readonly statusEmoji: string | null
  readonly statusText: string | null
  readonly ownerUserId?: string | null
  readonly ownedByViewer?: true
}

export function projectActorFields(input: ActorProjectionInput): ProjectedActorFields {
  const isBot = input.isBot === true
  const visibleBot = isBot && input.revealBot === true
  const isMaskedBot = isBot && !visibleBot
  const maskedStatus = isMaskedBot ? pickMaskedBotStatus(input.id) : null
  const ownerOverlay = visibleBot
    ? input.includeOwnerForAll
      ? { ownerUserId: input.ownerUserId ?? null }
      : input.viewerId && input.ownerUserId === input.viewerId
        ? { ownerUserId: input.viewerId, ownedByViewer: true as const }
        : {}
    : {}
  return {
    kind: visibleBot ? "bot" : "human",
    isBot: visibleBot,
    isMaskedBot,
    avatar: canonicalCommunityUserImage(input.id, input.image ?? null, input.avatarVersion ?? 0),
    aboutMe: isMaskedBot ? "" : (input.aboutMe ?? ""),
    bannerColor: input.bannerColor ?? null,
    statusEmoji: maskedStatus ? maskedStatus.statusEmoji : (input.statusEmoji ?? null),
    statusText: maskedStatus ? maskedStatus.statusText : (input.statusText ?? null),
    ...ownerOverlay,
  } as ProjectedActorFields
}

export function projectCommunityResourceProfile(
  input: ActorProjectionInput & {
    name: string
    discriminator: string
    avatarVersion: number
    includeProfileFields?: boolean
    includeStatus?: boolean
  },
): CommunityResourceProfile {
  const projected = projectActorFields(input)
  const withFullProfile = input.includeProfileFields === true
  const withStatus = withFullProfile || input.includeStatus === true
  return CommunityResourceProfileSchema.parse({
    id: input.id,
    name: CommunityResourceProfileSchema.shape.name.parse(input.name),
    discriminator: input.discriminator,
    avatar: projected.avatar,
    avatarVersion: input.avatarVersion,
    kind: projected.kind,
    ...(projected.ownerUserId !== undefined ? { ownerUserId: projected.ownerUserId } : {}),
    ...(projected.ownedByViewer ? { ownedByViewer: true } : {}),
    ...(withFullProfile ? { aboutMe: projected.aboutMe, bannerColor: projected.bannerColor } : {}),
    ...(withStatus ? { statusEmoji: projected.statusEmoji, statusText: projected.statusText } : {}),
  })
}

export function projectCliMember(
  row: {
    id: string
    name: string | null
    discriminator: string | null
    role?: string | null
    isBot?: boolean | null
    statusEmoji: string | null
    statusText: string | null
  },
  online: boolean,
  revealBot: boolean,
): ServerMember {
  const projected = projectActorFields({
    id: row.id,
    isBot: row.isBot,
    revealBot,
    statusEmoji: row.statusEmoji,
    statusText: row.statusText,
  })
  return {
    handle: formatHandle(row.name ?? "", row.discriminator ?? "0000"),
    role: row.role ?? "member",
    online,
    status: { emoji: projected.statusEmoji, text: projected.statusText ?? "" },
  }
}

export function projectPendingFriendCard(
  row: {
    peerUserId: string
    name: string
    discriminator: string | null
    aboutMe?: string | null
    statusEmoji?: string | null
    statusText?: string | null
  },
  online: boolean,
  isHiddenBot: boolean,
): FriendCard {
  const projected = projectActorFields({
    id: row.peerUserId,
    isBot: isHiddenBot,
    revealBot: false,
    aboutMe: row.aboutMe,
    statusEmoji: row.statusEmoji,
    statusText: row.statusText,
  })
  return {
    userId: row.peerUserId,
    handle: `${row.name}#${row.discriminator ?? "0000"}`,
    name: row.name,
    bio: isHiddenBot ? null : (row.aboutMe ?? null),
    statusText: projected.statusText,
    statusEmoji: projected.statusEmoji,
    presence: online ? "online" : "offline",
  }
}

export function projectServerActorBadge(
  row: {
    id: string
    image: string | null
    avatarVersion?: number | null
    isBot?: boolean | null
    userIsBot?: boolean | null
    ownerUserId?: string | null
    ownerHideMyBots?: boolean | null
  },
  opts?: { revealToOwnerViewerId?: string; hiddenOverride?: boolean },
): { avatar: string | null; kind: "human" | "bot"; isBot: boolean } {
  const isBot = row.isBot === true || row.userIsBot === true
  const hidden = opts?.hiddenOverride ?? isHiddenServerBotRow(row)
  const revealBot =
    isBot
    && (!hidden || Boolean(opts?.revealToOwnerViewerId && row.ownerUserId === opts.revealToOwnerViewerId))
  const projected = projectActorFields({
    id: row.id,
    isBot,
    revealBot,
    image: row.image,
    avatarVersion: row.avatarVersion ?? 0,
  })
  return { avatar: projected.avatar, kind: projected.kind, isBot: projected.isBot }
}

export function projectStatusUpdateEvent(input: {
  userId: string
  statusEmoji: string | null
  statusText: string | null
  revealBot: boolean
}) {
  return {
    type: WS_EVENTS.STATUS_UPDATE,
    userId: input.userId,
    statusEmoji: input.statusEmoji,
    statusText: input.statusText,
    ...(input.revealBot ? { isBot: true as const } : {}),
  }
}

export function projectSplitBotProfileEvents(profile: {
  id: string
  name: string
  discriminator: string
  aboutMe: string
  bannerColor: string | null
  ownerUserId: string | null
  serverId?: string
  status?: { statusEmoji: string | null; statusText: string | null }
}) {
  const common = {
    id: profile.id,
    isBot: true,
    aboutMe: profile.aboutMe,
    bannerColor: profile.bannerColor,
    ownerUserId: profile.ownerUserId,
    statusEmoji: profile.status?.statusEmoji ?? null,
    statusText: profile.status?.statusText ?? null,
  }
  const visible = projectActorFields({ ...common, revealBot: true, includeOwnerForAll: true })
  const hidden = projectActorFields({ ...common, revealBot: false })
  const identity = {
    type: WS_EVENTS.PROFILE_UPDATE,
    userId: profile.id,
    name: profile.name,
    discriminator: profile.discriminator,
  } as const
  return {
    visibleProfile: {
      ...identity,
      ...(profile.serverId ? { serverId: profile.serverId } : {}),
      aboutMe: visible.aboutMe,
      bannerColor: visible.bannerColor,
      kind: visible.kind,
      ownerUserId: visible.ownerUserId ?? null,
    },
    hiddenProfile: {
      ...identity,
      aboutMe: hidden.aboutMe,
      bannerColor: hidden.bannerColor,
      kind: hidden.kind,
      ownerUserId: null,
    },
    ...(profile.status
      ? {
          visibleStatus: projectStatusUpdateEvent({
            userId: profile.id,
            statusEmoji: visible.statusEmoji,
            statusText: visible.statusText,
            revealBot: true,
          }),
          hiddenStatus: projectStatusUpdateEvent({
            userId: profile.id,
            statusEmoji: hidden.statusEmoji,
            statusText: hidden.statusText,
            revealBot: false,
          }),
        }
      : {}),
  }
}

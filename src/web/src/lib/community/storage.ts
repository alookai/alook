export {
  buildBotAvatarKey,
  buildBotAvatarObjectKey,
  buildUserAvatarKey,
  buildUserAvatarObjectKey,
  canonicalCommunityUserImage as canonicalUserImage,
  communityBotAvatarUrl as botAvatarUrl,
  communityUserAvatarUrl as userAvatarUrl,
  isOwnedBotAvatarObjectKey,
  isOwnedServerIconKey,
  isOwnedUserAvatarObjectKey,
} from "@alook/shared"

export const ATTACHMENT_PRIVATE_IMMUTABLE_CACHE = "private, max-age=31536000, immutable"

export function attachmentUrl(targetId: string, attachmentId: string): string {
  return `/api/community/channels/${targetId}/attachments/${attachmentId}`
}

export function attachmentThumbnailUrl(targetId: string, attachmentId: string): string {
  return `${attachmentUrl(targetId, attachmentId)}/thumbnail`
}

export function serverIconUrl(server: { id: string; icon: string | null }): string | null {
  if (!server.icon) return null
  return `/api/community/servers/${server.id}/icon?v=${encodeURIComponent(server.icon)}`
}

import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  COMMUNITY_MEME_ATTACHMENT_TARGET_ID,
  canonicalCommunityUserImage,
  CommunityResourceProfileSchema,
  parsePiiAttachmentFiltersJson,
  type CommunityMessageAttachment,
  type CommunityMessageResource,
  type CommunityResourceProfile,
} from "@alook/shared"

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

export function generateApiId(size = 21): string {
  const bytes = new Uint8Array(size)
  crypto.getRandomValues(bytes)
  let out = ""
  for (let i = 0; i < size; i += 1) {
    out += ID_ALPHABET[bytes[i]! & 63]!
  }
  return out
}

export function attachmentUrl(targetId: string, attachmentId: string): string {
  return `/api/community/channels/${targetId}/attachments/${attachmentId}`
}

export function attachmentThumbnailUrl(targetId: string, attachmentId: string): string {
  return `${attachmentUrl(targetId, attachmentId)}/thumbnail`
}

export function supportsSidebarThreads(type: string | null | undefined): boolean {
  return type === "forum" || type === "text"
}

export function parseMemberCursor(
  cursorParam: string | null,
): { joinedAt: string; id: string } | undefined {
  if (!cursorParam) return undefined
  const [joinedAt, id] = cursorParam.split("|")
  if (joinedAt && id) return { joinedAt, id }
  return undefined
}

export function parseBoundedInt(
  param: string | null,
  defaultValue: number,
  max: number,
  min = 1,
): number {
  if (!param) return defaultValue
  const n = Number.parseInt(param, 10)
  if (!Number.isFinite(n) || Number.isNaN(n)) return defaultValue
  return Math.min(Math.max(n, min), max)
}

export function buildMemberPaginatedResponse<T extends { joinedAt: string; id: string }>(
  members: T[],
  hasMore: boolean,
): { members: T[]; hasMore: boolean; cursor: string | undefined } {
  const cursor =
    hasMore && members.length > 0
      ? `${members[members.length - 1]!.joinedAt}|${members[members.length - 1]!.id}`
      : undefined
  return { members, hasMore, cursor }
}

export interface ApiMemberSearchCursor {
  serverId: string
  query: string
  name: string
  id: string
}

export function encodeMemberSearchCursor(cursor: ApiMemberSearchCursor): string {
  const ascii = encodeURIComponent(JSON.stringify(cursor))
  return btoa(ascii).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function parseMemberSearchCursor(
  raw: string | null,
  scope: { serverId: string; query: string },
): { name: string; id: string } | null | undefined {
  if (!raw) return undefined
  try {
    const base64 = raw.replaceAll("-", "+").replaceAll("_", "/")
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
    const value = JSON.parse(decodeURIComponent(atob(padded))) as Partial<ApiMemberSearchCursor>
    if (
      value.serverId !== scope.serverId
      || value.query !== scope.query
      || typeof value.name !== "string"
      || typeof value.id !== "string"
      || value.id.length === 0
    ) {
      return null
    }
    return { name: value.name, id: value.id }
  } catch {
    return null
  }
}

export interface ApiMemberRow {
  id: string
  userId: string
  role: string | null
  userName: string | null
  userImage: string | null
  userAvatarVersion: number
  discriminator: string | null
  statusEmoji: string | null
  statusText: string | null
  userIsBot?: boolean
  userOwnerUserId?: string | null
}

export type ApiMappedMember = Pick<
  CommunityResourceProfile,
  "name" | "discriminator" | "avatar" | "avatarVersion"
> &
  Required<Pick<CommunityResourceProfile, "statusEmoji" | "statusText">> & {
    id: string
    userId: string
    status: "online" | "offline"
    sub: string
    role: string
    isCreator?: boolean
    source?: string
    isBot?: true
    ownerUserId?: string
  }

export function mapMemberForApi(
  row: ApiMemberRow,
  viewerUserId: string,
  opts?: { botGating?: boolean; isCreator?: boolean; source?: string },
): ApiMappedMember {
  const display = CommunityResourceProfileSchema.shape.name.parse(row.userName)
  const isOwnBot =
    Boolean(opts?.botGating) && row.userIsBot === true && row.userOwnerUserId === viewerUserId
  return {
    id: row.id,
    userId: row.userId,
    name: display,
    discriminator: CommunityResourceProfileSchema.shape.discriminator.parse(row.discriminator),
    avatar: canonicalCommunityUserImage(row.userId, row.userImage, row.userAvatarVersion),
    avatarVersion: row.userAvatarVersion,
    status: row.userId === viewerUserId ? "online" : "offline",
    sub: "",
    role: row.role ?? "member",
    statusEmoji: row.statusEmoji ?? null,
    statusText: row.statusText,
    ...(opts?.isCreator !== undefined ? { isCreator: opts.isCreator } : {}),
    ...(opts?.source !== undefined ? { source: opts.source } : {}),
    ...(isOwnBot ? { isBot: true as const, ownerUserId: row.userOwnerUserId! } : {}),
  }
}

export interface ApiMessageWireType {
  type: "chat" | "system" | "question"
  systemKind?: "thread"
}

export function projectMessageWireType(type: string | null | undefined): ApiMessageWireType {
  if (type === "thread_created") return { type: "system", systemKind: "thread" }
  if (type === "system") return { type: "system" }
  if (type === "question") return { type: "question" }
  return { type: "chat" }
}

export function groupAttachments(
  attachments: Array<{
    id: string
    messageId: string | null
    targetId: string
    filename: string
    r2Key: string
    thumbnailR2Key?: string | null
    contentType: string | null
    size: number | null
    width?: number | null
    height?: number | null
    displayMode?: string | null
    uploaderId?: string | null
    piiFilters?: string | null
  }>,
): Record<string, CommunityMessageAttachment[]> {
  const map: Record<string, CommunityMessageAttachment[]> = {}
  for (const a of attachments) {
    if (!a.messageId) continue
    const parsedPiiFilters = parsePiiAttachmentFiltersJson(a.piiFilters)
    const isSticker = a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
    const urlTarget = isSticker ? COMMUNITY_MEME_ATTACHMENT_TARGET_ID : a.targetId
    const entry: CommunityMessageAttachment = {
      id: a.id,
      name: a.filename,
      url: attachmentUrl(urlTarget, a.id),
      thumbnailUrl: a.thumbnailR2Key ? attachmentThumbnailUrl(urlTarget, a.id) : null,
      contentType: a.contentType,
      sizeBytes: a.size,
      width: a.width ?? null,
      height: a.height ?? null,
      ...(isSticker ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
      ...(parsedPiiFilters
        ? {
            piiFiltered: true as const,
            piiFilters: parsedPiiFilters,
            ...(a.uploaderId ? { piiBotId: a.uploaderId } : {}),
          }
        : {}),
    }
    ;(map[a.messageId] ??= []).push(entry)
  }
  return map
}

export function collectAttachmentPiiOwners(
  attachments: readonly {
    id: string
    piiFilters?: string | null
    uploaderOwnerUserId?: string | null
  }[],
  extra?: ReadonlyMap<string, string | null>,
): Record<string, string> | undefined {
  const owners: Record<string, string> = {}
  for (const a of attachments) {
    if (a.uploaderOwnerUserId && parsePiiAttachmentFiltersJson(a.piiFilters)) {
      owners[a.id] = a.uploaderOwnerUserId
    }
  }
  if (extra) {
    for (const [id, ownerUserId] of extra) {
      if (ownerUserId) owners[id] = ownerUserId
    }
  }
  return Object.keys(owners).length > 0 ? owners : undefined
}

export function groupReactions(
  reactions: Array<{ messageId: string; emoji: string; userId: string }>,
  currentUserId: string,
): Record<string, NonNullable<CommunityMessageResource["reactions"]>> {
  const map: Record<string, NonNullable<CommunityMessageResource["reactions"]>> = {}
  const byMessageEmoji = new Map<
    string,
    Map<string, NonNullable<CommunityMessageResource["reactions"]>[number]>
  >()
  for (const r of reactions) {
    let emojiMap = byMessageEmoji.get(r.messageId)
    if (!emojiMap) {
      emojiMap = new Map()
      byMessageEmoji.set(r.messageId, emojiMap)
    }
    const existing = emojiMap.get(r.emoji)
    if (existing) {
      existing.count += 1
      existing.userIds.push(r.userId)
      if (r.userId === currentUserId) existing.me = true
    } else {
      const entry = {
        emoji: r.emoji,
        count: 1,
        me: r.userId === currentUserId,
        userIds: [r.userId],
      }
      emojiMap.set(r.emoji, entry)
      ;(map[r.messageId] ??= []).push(entry)
    }
  }
  return map
}

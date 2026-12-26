import { AsyncLocalStorage } from "node:async_hooks"
import { isSystemMessageType } from "@alook/shared"
import {
  groupAttachmentsWithUrls,
  type CommunityMessageAttachment,
  type CommunityMessageResource,
  type GroupableAttachmentRow,
} from "@alook/shared/community-resources"
import { signMediaEdgeUrl, type MediaEdgeTier } from "@alook/shared/media-edge"
import { resolveMediaContentType } from "./attachment-media"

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

export interface ApiMessageWireType {
  type: "chat" | "system" | "question"
  systemKind?: "thread"
}

export function projectMessageWireType(type: string | null | undefined): ApiMessageWireType {
  if (type === "thread_created") return { type: "system", systemKind: "thread" }
  if (isSystemMessageType(type)) return { type: "system" }
  if (type === "question") return { type: "question" }
  return { type: "chat" }
}

export interface ApiMediaEdgeAccess {
  surface?: "dm" | "group_dm" | "channel"
  isPrivate?: boolean
  channel?: {
    type?: string | null
    serverId?: string | null
    isPrivate?: boolean | number | null
  } | null
}

const mediaEdgeStore = new AsyncLocalStorage<{
  secret: string
  tiers: Map<string, MediaEdgeTier>
}>()

export function resolveMediaEdgeTier(access: ApiMediaEdgeAccess): MediaEdgeTier {
  const type = access.channel?.type ?? null
  const isDm =
    access.surface === "dm"
    || access.surface === "group_dm"
    || type === "dm"
    || type === "group_dm"
    || !access.channel?.serverId
  if (isDm) return "dm"
  return access.isPrivate === false && !access.channel?.isPrivate ? "public" : "private"
}

export function runWithRequestMediaEdge<T>(
  secret: string | undefined,
  fn: () => T,
  seed?: [channelId: string, access: ApiMediaEdgeAccess],
): T {
  const trimmed = secret?.trim()
  if (!trimmed) return fn()
  const tiers = new Map<string, MediaEdgeTier>(
    seed ? [[seed[0], resolveMediaEdgeTier(seed[1])]] : [],
  )
  return mediaEdgeStore.run({ secret: trimmed, tiers }, fn)
}

export function recordMediaEdgeTier(channelId: string, access: ApiMediaEdgeAccess): void {
  mediaEdgeStore.getStore()?.tiers.set(channelId, resolveMediaEdgeTier(access))
}

export function groupAttachments(
  attachments: GroupableAttachmentRow[],
): Record<string, CommunityMessageAttachment[]> {
  const grouped = groupAttachmentsWithUrls(attachments, attachmentUrl, attachmentThumbnailUrl)
  const store = mediaEdgeStore.getStore()
  if (!store) return grouped
  const fallbackTier: MediaEdgeTier =
    store.tiers.size === 1 ? [...store.tiers.values()][0]! : "dm"
  const byId = new Map(attachments.map((row) => [`${row.messageId}:${row.id}`, row]))
  for (const [messageId, list] of Object.entries(grouped)) {
    for (const item of list) {
      const row = byId.get(`${messageId}:${item.id}`)
      if (!row || !item.url.startsWith("/api/community/channels/")) continue
      const inlineCt = resolveMediaContentType(row.filename, row.contentType)
      if (!inlineCt?.startsWith("video/")) continue
      const base = {
        channelId: row.targetId,
        attachmentId: row.id,
        tier: store.tiers.get(row.targetId) ?? fallbackTier,
      }
      const signed = signMediaEdgeUrl(
        {
          ...base,
          kind: "file",
          r2Key: row.r2Key,
          contentType: inlineCt,
          size: row.size,
        },
        store.secret,
      )
      if (signed) item.url = signed
      if (item.thumbnailUrl && row.thumbnailR2Key) {
        const thumb = signMediaEdgeUrl(
          {
            ...base,
            kind: "thumb",
            r2Key: row.thumbnailR2Key,
            contentType: "image/jpeg",
          },
          store.secret,
        )
        if (thumb) item.thumbnailUrl = thumb
      }
    }
  }
  return grouped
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

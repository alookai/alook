import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  DEFAULT_MESSAGE_PAGE_SIZE,
  GROUP_DM_ID_RE,
  MAX_MESSAGE_PAGE_SIZE,
} from "../constants/community"
import { parseNameAndTag } from "../lib/discriminator"
import {
  DM_SERVER,
  GROUP_SERVER,
  WORK_SERVER,
  formatRef,
  parseRef,
} from "./cli-contract"
import { resolveAttachmentMediaUrls } from "./meme"
import type { CommunityMessageAttachment } from "./resources"

export function asciiNoCase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

export function parseChannelRefDestination(ref: string) {
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER || parsed.server === WORK_SERVER) return null
    if (parsed.server === GROUP_SERVER) {
      if (!GROUP_DM_ID_RE.test(parsed.channel)) return null
      return {
        ref: formatRef({ ...parsed, seq: undefined }),
        server: GROUP_SERVER,
        serverName: "",
        channel: parsed.channel,
        threadRootSeq: parsed.threadRootSeq,
        messageSeq: parsed.seq,
        isGroup: true as const,
      }
    }
    const handle = parseNameAndTag(parsed.server)
    if (!handle) return null
    const server = `${asciiNoCase(handle.name)}#${handle.discriminator}`
    return {
      ref: formatRef({ ...parsed, server, seq: undefined }),
      server,
      serverName: handle.name,
      channel: parsed.channel,
      threadRootSeq: parsed.threadRootSeq,
      messageSeq: parsed.seq,
      isGroup: false as const,
    }
  } catch {
    return null
  }
}

export function parsePositiveSeqParam(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined
  const trimmed = raw.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
}

function parseCursor(cursorParam: string | null): { createdAt: string; id: string } | undefined {
  if (!cursorParam) return undefined
  const [createdAt, id] = cursorParam.split("|")
  if (createdAt && id) return { createdAt, id }
  return undefined
}

export function parseCommunityMessageWindow(params: URLSearchParams) {
  const hasAnchorId = params.has("anchor") || params.has("anchorMessageId")
  const hasAnchorSeq = params.has("anchorSeq")
  const supplied = [
    params.has("cursor") ? "cursor" : null,
    params.has("since") ? "since" : null,
    hasAnchorId ? "anchor" : null,
    hasAnchorSeq ? "anchorSeq" : null,
  ].filter((key): key is string => key !== null)
  const window =
    params.get("window")
    ?? (hasAnchorId || hasAnchorSeq
      ? "around"
      : params.has("since")
        ? "after"
        : params.has("cursor")
          ? "before"
          : "tail")
  if (
    !["tail", "before", "after", "around"].includes(window)
    || supplied.length > 1
    || (params.has("since") && window !== "after")
  ) {
    throw new Error("invalid message window")
  }
  const rawCursor =
    window === "after" ? (params.get("cursor") ?? params.get("since")) : params.get("cursor")
  const anchor = params.get("anchorMessageId") ?? params.get("anchor")
  const rawAnchorSeq = params.get("anchorSeq")
  const anchorSeq = rawAnchorSeq !== null ? parsePositiveSeqParam(rawAnchorSeq) : undefined
  if (rawAnchorSeq !== null && anchorSeq === undefined) throw new Error("invalid anchorSeq")
  const hasValidAnchor = Boolean(anchor?.trim()) || anchorSeq !== undefined
  if (
    (window === "tail" && (rawCursor !== null || anchor !== null || rawAnchorSeq !== null))
    || (window === "around" && (rawCursor !== null || !hasValidAnchor))
    || ((window === "before" || window === "after")
      && (!rawCursor || anchor !== null || rawAnchorSeq !== null))
  ) {
    throw new Error("invalid message window inputs")
  }
  if (["before", "after", "around"].some((key) => params.has(key))) {
    throw new Error("seq windows require community contract v1")
  }
  const cursor = rawCursor ? parseCursor(rawCursor) : undefined
  if (
    rawCursor
    && (!cursor || rawCursor.split("|").length !== 2 || !Number.isFinite(Date.parse(cursor.createdAt)))
  ) {
    throw new Error("invalid message cursor")
  }
  const rawLimit = params.get("limit")
  const limit = rawLimit === null ? DEFAULT_MESSAGE_PAGE_SIZE : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE_SIZE) {
    throw new Error("invalid message limit")
  }
  return {
    anchorId: window === "around" && anchor?.trim() ? anchor.trim() : undefined,
    anchorSeq: window === "around" ? anchorSeq : undefined,
    since: window === "after" ? cursor : undefined,
    cursor: window === "before" ? cursor : undefined,
    pageSize: limit,
  }
}

export function buildSinceResponse<T extends { createdAt: string; id: string }>(
  rows: T[],
  pageSize: number,
): {
  items: T[]
  hasMoreNewer: boolean
  newerCursor: string | undefined
  hasMoreOlder: boolean
  olderCursor: string | undefined
} {
  const hasMoreNewer = rows.length > pageSize
  const items = hasMoreNewer ? rows.slice(0, pageSize) : rows
  const newerCursor =
    hasMoreNewer && items.length > 0
      ? `${items[items.length - 1]!.createdAt}|${items[items.length - 1]!.id}`
      : undefined
  const hasMoreOlder = items.length > 0
  const olderCursor = hasMoreOlder ? `${items[0]!.createdAt}|${items[0]!.id}` : undefined
  return { items, hasMoreNewer, newerCursor, hasMoreOlder, olderCursor }
}

export interface GroupableAttachmentRow {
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
}

export function groupAttachmentsWithUrls(
  attachments: GroupableAttachmentRow[],
  buildAttachmentUrl: (targetId: string, attachmentId: string) => string,
  buildThumbnailUrl: (targetId: string, attachmentId: string) => string,
): Record<string, CommunityMessageAttachment[]> {
  const map: Record<string, CommunityMessageAttachment[]> = {}
  for (const a of attachments) {
    if (!a.messageId) continue
    const { url, thumbnailUrl, isSticker } = resolveAttachmentMediaUrls(
      a,
      buildAttachmentUrl,
      buildThumbnailUrl,
    )
    const entry: CommunityMessageAttachment = {
      id: a.id,
      name: a.filename,
      url,
      thumbnailUrl,
      contentType: a.contentType,
      sizeBytes: a.size,
      width: a.width ?? null,
      height: a.height ?? null,
      ...(isSticker ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
    }
    ;(map[a.messageId] ??= []).push(entry)
  }
  return map
}

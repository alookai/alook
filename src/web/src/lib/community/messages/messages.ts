import { ATTACHMENT_DISPLAY_MODE_STICKER, COMMUNITY_MEME_ATTACHMENT_TARGET_ID, DEFAULT_MESSAGE_PAGE_SIZE, MAX_MESSAGE_PAGE_SIZE, parsePiiAttachmentFiltersJson, type CommunityMessageAttachment } from "@alook/shared"
import { attachmentThumbnailUrl, attachmentUrl } from "../storage"

export function parsePositiveSeqParam(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined
  const trimmed = raw.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : undefined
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
  const window = params.get("window") ?? (hasAnchorId || hasAnchorSeq ? "around" : params.has("since") ? "after" : params.has("cursor") ? "before" : "tail")
  if (!["tail", "before", "after", "around"].includes(window) || supplied.length > 1
    || params.has("since") && window !== "after") throw new Error("invalid message window")
  const rawCursor = window === "after" ? params.get("cursor") ?? params.get("since") : params.get("cursor")
  const anchor = params.get("anchorMessageId") ?? params.get("anchor")
  const rawAnchorSeq = params.get("anchorSeq")
  const anchorSeq = rawAnchorSeq !== null ? parsePositiveSeqParam(rawAnchorSeq) : undefined
  if (rawAnchorSeq !== null && anchorSeq === undefined) throw new Error("invalid anchorSeq")
  const hasValidAnchor = Boolean(anchor?.trim()) || anchorSeq !== undefined
  if ((window === "tail" && (rawCursor !== null || anchor !== null || rawAnchorSeq !== null))
    || (window === "around" && (rawCursor !== null || !hasValidAnchor))
    || ((window === "before" || window === "after") && (!rawCursor || anchor !== null || rawAnchorSeq !== null))) throw new Error("invalid message window inputs")
  if (["before", "after", "around"].some((key) => params.has(key))) throw new Error("seq windows require community contract v1")
  const cursor = rawCursor ? parseCursor(rawCursor) : undefined
  if (rawCursor && (!cursor || rawCursor.split("|").length !== 2 || !Number.isFinite(Date.parse(cursor.createdAt)))) throw new Error("invalid message cursor")
  const rawLimit = params.get("limit")
  const limit = rawLimit === null ? DEFAULT_MESSAGE_PAGE_SIZE : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE_SIZE) throw new Error("invalid message limit")
  return {
    anchorId: window === "around" && anchor?.trim() ? anchor.trim() : undefined,
    anchorSeq: window === "around" ? anchorSeq : undefined,
    since: window === "after" ? cursor : undefined,
    cursor: window === "before" ? cursor : undefined,
    pageSize: limit,
  }
}

// Parse cursor from query params (format: "createdAt|id")
function parseCursor(cursorParam: string | null): { createdAt: string; id: string } | undefined {
  if (!cursorParam) return undefined
  const [createdAt, id] = cursorParam.split("|")
  if (createdAt && id) return { createdAt, id }
  return undefined
}

// Compose the since-mode response envelope. Rows arrive ASC with `+1` extra
// probe; slice off the probe and encode `newerCursor` as the newest row.
//
// A since response is a FORWARD delta (rows strictly newer than the `since`
// cursor), designed to MERGE into an existing multi-page cache where the older
// edge is supplied by the pre-existing oldest page. But a since page can end up
// being the ONLY / oldest page (reconnect installs it as pages[0] with prior
// pages gc'd; or the persister rehydrates it standalone). When it does, the
// client reads the older-side signal off THIS page (`hasMoreOlder ?? hasMore ??
// false`) — and a since envelope carried none, so scroll-up silently died and
// all history before the delta became unreachable. Emit the older-side signal
// too: the delta's oldest row is `since`+1, so the `since` row and everything
// before it are provably older → `hasMoreOlder: true` + `olderCursor` = the
// oldest returned row. This is a true statement, not a fabrication, and it's
// inert on the healthy path (a since page there is pages[0]=newest, never the
// oldest page the client reads the older-signal from). Empty delta (no rows
// newer than `since`) fabricates nothing — same `items.length > 0` guard as
// `newerCursor`. Backward pagination terminates naturally once it reaches the
// true oldest row (that older fetch returns `hasMore: false`).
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
  const newerCursor = hasMoreNewer && items.length > 0
    ? `${items[items.length - 1].createdAt}|${items[items.length - 1].id}`
    : undefined
  const hasMoreOlder = items.length > 0
  const olderCursor = hasMoreOlder
    ? `${items[0].createdAt}|${items[0].id}`
    : undefined
  return { items, hasMoreNewer, newerCursor, hasMoreOlder, olderCursor }
}

// Group raw attachment rows by messageId into display format. Attachments
// with `messageId = null` (pending, not yet linked to a message) are skipped —
// the read paths never surface them.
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
    uploaderId?: string | null
    piiFilters?: string | null
    displayMode?: string | null
  }>
): Record<string, CommunityMessageAttachment[]> {
  const map: Record<string, CommunityMessageAttachment[]> = {}
  for (const a of attachments) {
    if (!a.messageId) continue
    const parsedPiiFilters = parsePiiAttachmentFiltersJson(a.piiFilters)
    const urlTargetId = a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER ? COMMUNITY_MEME_ATTACHMENT_TARGET_ID : a.targetId
    const entry: CommunityMessageAttachment = {
      id: a.id,
      name: a.filename,
      url: attachmentUrl(urlTargetId, a.id),
      thumbnailUrl: a.thumbnailR2Key ? attachmentThumbnailUrl(urlTargetId, a.id) : null,
      contentType: a.contentType,
      sizeBytes: a.size,
      width: a.width ?? null,
      height: a.height ?? null,
      ...(a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
      ...(parsedPiiFilters ? {
        piiFiltered: true as const,
        piiFilters: parsedPiiFilters,
        ...(a.uploaderId ? { piiBotId: a.uploaderId } : {}),
      } : {}),
    }
    ;(map[a.messageId] ??= []).push(entry)
  }
  return map
}

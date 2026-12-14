import { COMMUNITY_CONVERSATION_ANCHOR_MISSING, type CommunityContract } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { buildAnchorResponse, buildPaginatedResponse, buildSinceResponse, type parseCommunityMessageWindow } from "../messages/messages"
import { resolveMessagePageRefs } from "./channel-ref-target.server"
import { enrichMessages } from "./enrich-messages.server"
import type { DoorTarget } from "../messages/message-door"
import type { MessagePage } from "./read-contract.server"
import type { CommunityResourceProfileReader } from "./resource-profiles.server"

export async function readCommunityMessageWindow(db: Database, input: {
  viewerId: string
  target: DoorTarget
  window: ReturnType<typeof parseCommunityMessageWindow>
  contract: CommunityContract
  tag?: string
  includeRefs?: boolean
  readProfiles?: CommunityResourceProfileReader
}): Promise<{ ok: true; page: MessagePage; resolvedAnchorId?: string } | { ok: false; status: 404; error: string; details: string[] }> {
  const { viewerId, target, window: { anchorId, anchorSeq, since, cursor, pageSize }, contract, tag, includeRefs } = input
  const channelId = target.target.channelId
  const scope = { channelId, isDm: target.isDm, isWorkThread: target.target.kind === "work_thread", isForum: target.target.kind === "forum", contract }
  const surfaceReceipt = { channelId, surfaceKind: target.target.kind }

  if (anchorId || anchorSeq !== undefined) {
    const anchor = anchorId
      ? await queries.communityMessage.getMessageInScope(db, anchorId, { channelId })
      : await queries.communityMessage.getMessageByChannelAndSeq(db, { channelId }, anchorSeq!)
    if (!anchor) return { ok: false, status: 404, error: "anchor not found", details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING] }
    const around = await queries.communityMessage.listMessagesAround(db, {
      channelId, anchor: { createdAt: anchor.createdAt, id: anchor.id }, limit: pageSize, tag,
    })
    const { items, ...page } = buildAnchorResponse(around.older, around.newer, {
      hasMoreOlder: around.hasMoreOlder, hasMoreNewer: around.hasMoreNewer,
    })
    const enriched = await enrichMessages(db, viewerId, scope, items, input.readProfiles)
    const refs = includeRefs ? await resolveMessagePageRefs(db, viewerId, [...enriched.messages, ...(enriched.relatedMessages ?? [])]) : undefined
    return {
      ok: true,
      page: { ...page, ...enriched, ...(refs ? { refs } : {}), surfaceReceipt },
      resolvedAnchorId: anchor.id,
    }
  }

  if (since) {
    const rows = await queries.communityMessage.listMessagesSince(db, { channelId, since, limit: pageSize, tag })
    const { items, ...page } = buildSinceResponse(rows, pageSize)
    const enriched = await enrichMessages(db, viewerId, scope, items, input.readProfiles)
    const refs = includeRefs ? await resolveMessagePageRefs(db, viewerId, [...enriched.messages, ...(enriched.relatedMessages ?? [])]) : undefined
    return { ok: true, page: { ...page, ...enriched, ...(refs ? { refs } : {}), surfaceReceipt } }
  }

  const rows = await queries.communityMessage.listMessages(db, { channelId, cursor, limit: pageSize + 1, tag })
  const { items, hasMore, cursor: nextCursor } = buildPaginatedResponse(rows, pageSize)
  const enriched = await enrichMessages(db, viewerId, scope, items.slice().reverse(), input.readProfiles)
  const refs = includeRefs ? await resolveMessagePageRefs(db, viewerId, [...enriched.messages, ...(enriched.relatedMessages ?? [])]) : undefined
  return { ok: true, page: { ...enriched, ...(refs ? { refs } : {}), hasMore, cursor: nextCursor, surfaceReceipt } }
}

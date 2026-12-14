import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { COMMUNITY_CONVERSATION_ANCHOR_MISSING, communityChannelResourceFromStorage, CommunityConversationEntryReadSchema, CommunityThreadsReadSchema, type CommunityConversationEntryRead } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createCommunityResourceProfileReader, type CommunityResourceProfileReader } from "./resource-profiles.server"
import { readCommunityMessageWindow } from "./message-window.server"
import { communityMessagesReadFromPage } from "./read-contract.server"
import type { DoorTarget } from "../messages/message-door"
import type { parseCommunityMessageWindow } from "../messages/messages"
import { readCommunityForumRows } from "./forum-feed.server"
import { readCommunityThreadsResource } from "./thread-read.server"
import { readCommunityMessageResource, readCommunityMessageProfiles } from "./message-payload.server"
import { resolveMessagePageRefs } from "./channel-ref-target.server"
import { readArchivedForumPost } from "./archived-forum-entry.server"
import { canCommunicateInServerChannel } from "./permissions.server"

type ConversationEntryInput = {
  viewerId: string
  target: DoorTarget
  window: ReturnType<typeof parseCommunityMessageWindow>
  preferTail: boolean
  newAfterSeq?: number
  tag?: string
  includeRefs?: boolean
}

export async function readCommunityConversationEntry(db: Database, input: ConversationEntryInput): Promise<
  { ok: true; entry: CommunityConversationEntryRead } | { ok: false; status: 400 | 403 | 404; error: string; details?: string[] }
> {
  const { viewerId, target, window } = input
  if (window.cursor || window.since) return { ok: false, status: 400, error: "entry requires an initial message window" }
  const channel = communityChannelResourceFromStorage(target.access.channel)
  const channelId = target.target.channelId
  if (channel.id !== channelId) throw new Error("Conversation entry target mismatch")
  const archivedPost = target.archivedForumPost
    ?? (channel.archived ? await readArchivedForumPost(db, viewerId, channel) : undefined)
  if (channel.archived && !archivedPost) return { ok: false, status: 403, error: "channel is archived" }
  const readProfiles = createCommunityResourceProfileReader(db)
  const [read, canSend, peer, opener, parent, threadPinnedAt] = await Promise.all([
    readEntryWindow(db, input, readProfiles),
    target.access.surface === "dm"
      ? queries.communityFriendship.areFriends(db, viewerId, target.access.dm.otherUserId)
      : target.access.surface === "channel" && target.access.channel.serverId
        ? canCommunicateInServerChannel(db, target.access.channel, viewerId)
        : Promise.resolve(true),
    target.access.surface === "dm" ? readPeer(db, viewerId, target.access.dm.otherUserId, readProfiles) : Promise.resolve(null),
    archivedPost
      ? readCommunityMessageResource(db, viewerId, archivedPost.opener, COMMUNITY_RESOURCE_CONTRACT_VERSION)
      : channel.parentChannelId && channel.parentMessageId ? readOpener(db, viewerId, channel.parentChannelId, channel.parentMessageId) : undefined,
    archivedPost?.parent ?? (channel.parentChannelId ? readParent(db, viewerId, channel.parentChannelId) : undefined),
    channel.type === "thread" && channel.serverId ? queries.communityThreadPin.getThreadPin(db, viewerId, channelId) : Promise.resolve(undefined),
  ])
  if (!read.ok) return read
  if (archivedPost && opener) {
    opener.message.thread = { id: channel.id, name: channel.name, messageCount: channel.messageCount, tags: archivedPost.tags }
  }
  const hydratedChannel = threadPinnedAt !== undefined ? { ...channel, pinnedAt: threadPinnedAt } : channel
  const openerProfiles = opener ? await readCommunityMessageProfiles(db, [opener.message, ...opener.relatedMessages], readProfiles) : []
  const profiles = [...new Map([...read.page.profiles, ...openerProfiles].map(profile => [profile.id, profile])).values()]
  const refMessages = input.includeRefs ? [
    ...(read.page.messages as Array<{ content?: string | null }>),
    ...(read.page.relatedMessages ?? []),
    ...(opener ? [opener.message, ...opener.relatedMessages] : []),
    ...("forumFeed" in read && read.forumFeed ? read.forumFeed.included.messages : []),
  ] : []
  const refs = input.includeRefs ? await resolveMessagePageRefs(db, viewerId, refMessages) : undefined
  return { ok: true, entry: CommunityConversationEntryReadSchema.parse({
    ...communityMessagesReadFromPage(channelId, read.page), profiles, viewerId, channel: hydratedChannel, peer,
    ...(refs ? { refs } : {}),
    ...(opener ? { opener: opener.message, relatedMessages: [...new Map([...(read.page.relatedMessages ?? []), ...opener.relatedMessages].filter(message => !read.page.messages.some(root => (root as { id: string }).id === message.id) && message.id !== opener.message.id).map(message => [message.id, message])).values()] } : {}),
    ...(parent ? { parent } : {}),
    readState: read.readState, readStateRevision: read.revision, newBoundary: read.newBoundary, selection: read.selection,
    ...("forumFeed" in read ? { forumFeed: read.forumFeed } : {}),
    access: { channelId, canRead: true, canSend,
      canCreateDiscussion: canSend && !channel.parentChannelId && (channel.type === "text" || channel.type === "forum" || channel.type === "group_dm") },
  }) }
}

async function readEntryWindow(db: Database, { viewerId, target, window, preferTail, newAfterSeq, tag }: ConversationEntryInput, readProfiles: CommunityResourceProfileReader) {
  const channelId = target.target.channelId
  const { readState: row, revision } = await withD1Retry(() => queries.communityReadState.getChannelReadStateSnapshot(db, { userId: viewerId, channelId }), {
    route: "community/messages:entry-read-state",
  })
  const readState = {
    channelId, lastReadMessageId: row?.lastReadMessageId ?? null,
    lastReadAt: row?.lastReadAt ?? null, lastReadSeq: row?.lastReadSeq ?? 0,
  }
  if (newAfterSeq !== undefined && (!Number.isSafeInteger(newAfterSeq) || newAfterSeq < 0)) {
    return { ok: false as const, status: 400 as const, error: "invalid New snapshot" }
  }
  const boundarySeq = newAfterSeq ?? readState.lastReadSeq
  const hasExplicitAnchor = Boolean(window.anchorId || window.anchorSeq !== undefined)
  if (target.access.channel.type === "forum" && !hasExplicitAnchor) {
    if (boundarySeq > readState.lastReadSeq) return { ok: false as const, status: 400 as const, error: "New snapshot exceeds the conversation receipt" }
    const page = await readCommunityForumRows(db, channelId, { userId: viewerId, tag, pageSize: window.pageSize, includes: new Set(["parentMessage", "firstMessage", "tags", "participants"]) })
    const forumFeed = CommunityThreadsReadSchema.parse(await readCommunityThreadsResource(db, viewerId, target.access.channel, page.threads,
      { messages: [...page.parentMessages, ...page.firstMessages], tags: page.tags, participants: page.participants }, { hasMore: page.hasMore, nextCursor: page.nextCursor ?? null }, COMMUNITY_RESOURCE_CONTRACT_VERSION))
    return { ok: true as const, page: { messages: [], relatedMessages: [], profiles: [], latestSeq: readState.lastReadSeq, hasMoreOlder: false, hasMoreNewer: false, surfaceReceipt: { channelId, surfaceKind: "forum" as const } },
      readState, revision, newBoundary: { afterSeq: boundarySeq, target: null }, selection: { reason: "tail" as const, anchorMessageId: null }, forumFeed }
  }
  const anchorId = window.anchorId ?? (window.anchorSeq !== undefined || preferTail ? undefined : readState.lastReadMessageId ?? undefined)
  let selection: CommunityConversationEntryRead["selection"] = {
    reason: hasExplicitAnchor ? "explicit_anchor" : anchorId ? "read_pointer" : "tail", anchorMessageId: anchorId ?? null,
  }
  let result = await readCommunityMessageWindow(db, {
    viewerId, target, window: { ...window, anchorId }, contract: COMMUNITY_RESOURCE_CONTRACT_VERSION, tag, readProfiles,
  })
  if (!result.ok && !hasExplicitAnchor && anchorId) {
    selection = { reason: "read_pointer_missing", anchorMessageId: null }
    result = await readCommunityMessageWindow(db, {
      viewerId, target, window: { ...window, anchorId: undefined, anchorSeq: undefined }, contract: COMMUNITY_RESOURCE_CONTRACT_VERSION, tag, readProfiles,
    })
  }
  if (!result.ok) return { ...result, ...(hasExplicitAnchor ? { details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING] } : {}) }
  if (window.anchorSeq !== undefined && result.resolvedAnchorId) {
    selection = { reason: "explicit_anchor", anchorMessageId: result.resolvedAnchorId }
  }
  if (boundarySeq > Math.max(readState.lastReadSeq, result.page.latestSeq)) return { ok: false as const, status: 400 as const, error: "New snapshot exceeds the conversation receipt" }
  const newTarget = target.access.channel.type === "forum"
    ? null
    : target.access.channel.type === "work_thread"
      ? await withD1Retry(() => queries.communityWorkThread.getFirstWorkTurnMessageAfterSeq(db, {
          channelId, afterSeq: boundarySeq, throughSeq: result.page.latestSeq,
        }), { route: "community/messages:entry-new-target" })
      : await withD1Retry(() => queries.communityMessage.getFirstPeerMessageAfterSeq(db, {
          channelId, viewerId, afterSeq: boundarySeq, throughSeq: result.page.latestSeq,
        }), { route: "community/messages:entry-new-target" })
  return { ok: true as const, page: result.page, readState, revision, newBoundary: { afterSeq: boundarySeq, target: newTarget }, selection }
}

async function readPeer(db: Database, viewerId: string, peerId: string, readProfiles: CommunityResourceProfileReader) {
  const [[peer], internal] = await Promise.all([
    withD1Retry(() => readProfiles([peerId]), { route: "community/messages:entry-peer" }),
    withD1Retry(() => queries.user.getUserInternal(db, peerId), { route: "community/messages:entry-peer-identity" }),
  ])
  if (!peer) throw new Error("Conversation peer resource missing")
  if (!internal) return peer
  if (internal.isBot) {
    return {
      ...peer,
      kind: "bot" as const,
      ...(internal.ownerUserId === viewerId ? { ownerUserId: viewerId, ownedByViewer: true } : {}),
    }
  }
  return { ...peer, kind: "human" as const }
}

async function readOpener(db: Database, viewerId: string, channelId: string, messageId: string) {
  const [message] = await withD1Retry(() => queries.communityMessage.getMessagesByIdsInScope(db, [messageId], { channelId }), { route: "community/messages:entry-opener" })
  return message ? readCommunityMessageResource(db, viewerId, message, COMMUNITY_RESOURCE_CONTRACT_VERSION) : undefined
}

async function readParent(db: Database, viewerId: string, channelId: string) {
  const parent = await withD1Retry(() => queries.communityChannel.getChannelForMember(db, channelId, viewerId), { route: "community/messages:entry-parent" })
  return parent ? communityChannelResourceFromStorage(parent) : undefined
}

import { completeCommunityPublication } from "@/lib/community-db/sync"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { isFailedMessageRepair, isMessageWindowRetained, reconcileConversationLanding } from "@/lib/community/messages/message-reconcile"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import { hashKey, notifyManager, queryOptions, type InfiniteData, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { COMMUNITY_CONTRACT_HEADER, CommunityConversationEntryReadSchema, type CommunityChannelResource, type CommunityConversationEntryRead, type CommunityMessageResource, type CommunityMessageResources, type CommunityReadStateResource } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { observeDesktopOnboardingSetupReplyMessages } from "@/lib/community/desktop-onboarding"
import { communityKeys } from "@/lib/query-keys"
import { communityRequestOptions } from "../account-cache-lifecycle"
import { isChannelMetadataTokenCurrent, verifiedArchivedForumEntry, type ConversationEntryProof } from "./conversation-qualification"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { withCommunityCollectionWrites, afterCommunityCollectionWrites } from "@/lib/community-db/write"
import { channelMembershipKey, type MessageRow, type ReadStateRow } from "@/lib/community-db/schema"
import { ApiError, CommunityApiError } from "@/lib/errors"
import {
  assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken,
  publishCommunityChannelMetadata, publishCommunityChannelMembersSnapshot, publishCommunityConversationReadState, confirmCommunityConversationPresence,
  publishCommunityMessages, getCanonicalCommunityMessageResources, validateCommunityMessagePublication, retireCommunityChannelReading, type CommunityFreshQueryProof,
  publishCommunityForumFeed, getCanonicalCommunityAttentionScopes,
} from "@/lib/community-db/sync"
import { messageWindowPage, type MessagesPageParam } from "../models/message"
import { messageWindowIdentity, pageCoversNewestTail, pageHasEvictedNewer, type InitialMessageWindow, type MessageWindowData } from "../messages/message-window"
import { isConversationAnchorMissingError, retryConversationRead, withConversationReadDeadline } from "./conversation-read"
import { forumFeedWindow, normalizeThreadResources, reconcileForumFeedFirstPage, type ForumFeedPage } from "@/lib/community/channels/forum-feed-window"

export type ConversationEntryTarget = {
  channelId: string
  serverId: string | null
  anchorMessageId?: string | null
  anchorSeq?: number | null
  tag?: string | null
  preferTail?: boolean
  newAfterSeq?: number | null
}

export type ConversationEntryResource = ConversationEntryProof & {
  source: "rsc" | "network"
  initialWindow: InitialMessageWindow
  windowKey: QueryKey
  readStateAtEntry: CommunityReadStateResource
  readStateRevision: number
  latestSeqAtEntry: number
  newBoundaryAtEntry: CommunityConversationEntryRead["newBoundary"]
  selection: CommunityConversationEntryRead["selection"]
  access: CommunityConversationEntryRead["access"]
}

export type ConversationWindowScope = Pick<ConversationEntryResource, "channelId" | "proof">
  & Partial<Pick<ConversationEntryResource, "windowKey" | "readStateAtEntry" | "readStateRevision" | "selection">>

type ConversationDisplayWindow = { key: QueryKey; initial: InitialMessageWindow; tag: string | null; resources?: CommunityMessageResources }
const qualifiedWindows = new WeakMap<Query, { resources: CommunityMessageResources; window: ConversationDisplayWindow }>()
const inFlightEntryCutoffs = new WeakMap<Query, number | null>()

export const CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS = 5_000
export const CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS = 60_000

export function getInFlightConversationEntryCutoff(
  client: QueryClient,
  queryKey: QueryKey,
): number | null | undefined {
  const query = client.getQueryCache().find({ queryKey, exact: true })
  if (!query || query.state.fetchStatus !== "fetching") return undefined
  return inFlightEntryCutoffs.has(query) ? inFlightEntryCutoffs.get(query) : null
}

function qualifiedWindow(query: Query, initial: InitialMessageWindow, tag: string | null, resources: CommunityMessageResources): ConversationDisplayWindow {
  const previous = qualifiedWindows.get(query)
  if (previous?.resources === resources) return previous.window
  const window = { key: query.queryKey, initial, tag, resources }
  qualifiedWindows.set(query, { resources, window })
  return window
}

export function assessConversationScope(client: QueryClient, target: ConversationEntryTarget) {
  const registry = getCommunityDbRegistry(client)
  const viewer = registry?.sessionViewer()
  if (!registry?.accountId || viewer !== undefined && viewer !== registry.accountId || registry.runtime.ws.get().profileViewerId !== registry.accountId) return { reason: "account_unknown" as const }
  if (!registry.runtime.lifecycle.get().active) return { reason: "owner_retired" as const }
  const channel = registry.collections.channels.get(target.channelId)
  if (registry.runtime.ws.actions.isChannelAccessRevoked(target.channelId, target.serverId, channel?.parentChannelId ?? undefined)) return { reason: "revoked" as const }
  if (!channel) return { reason: "metadata_missing" as const }
  if (channel.pending) return { reason: "metadata_incomplete" as const }
  if (channel.archived && !verifiedArchivedForumEntry(client, channel)) return { reason: "archived" as const }
  const isDirectType = channel.type === "dm" || channel.type === "group_dm" || channel.type === "work_thread"
  const isGroupDmThread = channel.type === "thread" && channel.serverId === null && Boolean(channel.parentChannelId)
  if (channel.serverId !== target.serverId || (target.serverId === null ? (!isDirectType && !isGroupDmThread) : isDirectType)) return { reason: "scope_mismatch" as const }
  const parent = channel.parentChannelId
    ? registry.collections.channels.get(channel.parentChannelId) : undefined
  if (channel.type !== "thread" && channel.parentChannelId) return { reason: "scope_mismatch" as const }
  if (channel.type === "thread") {
    if (!parent || parent.pending) return { reason: "parent_missing" as const }
    const allowedParent = target.serverId === null
      ? (parent.type === "group_dm" || parent.type === "dm")
      : (parent.type === "text" || parent.type === "forum")
    if (parent.archived || parent.serverId !== target.serverId || !allowedParent || (parent.type !== "dm" && !channel.parentMessageId)) {
      return { reason: "parent_mismatch" as const }
    }
  }
  const access = (id: string) => !!registry.collections.channelMemberships.get(channelMembershipKey(id, registry.accountId!, "access"))
  if (!access(channel.id) || parent && !access(parent.id)) return { reason: "access_missing" as const }
  const proof = { ...captureCommunityLiveSnapshotToken(client, channel.id), channelLineage: { parentChannelId: channel.parentChannelId } }
  if (!isChannelMetadataTokenCurrent(proof)) return { reason: "owner_retired" as const }
  return { reason: "qualified" as const, scope: { channelId: channel.id, proof } satisfies ConversationWindowScope }
}

export function getQualifiedConversationScope(client: QueryClient, target: ConversationEntryTarget): ConversationWindowScope | undefined {
  return assessConversationScope(client, target).scope
}

export function publishConversationEntry(
  client: QueryClient,
  target: ConversationEntryTarget,
  value: CommunityConversationEntryRead,
  proof: CommunityFreshQueryProof,
  source: "rsc" | "network" = "network",
): ConversationEntryResource | Promise<ConversationEntryResource> {
  const published = publishConversationEntryResult(client, target, value, proof, source)
  return published instanceof Promise ? published.then(result => result.resource) : published.resource
}

function publishConversationEntryResult(
  client: QueryClient,
  target: ConversationEntryTarget,
  value: CommunityConversationEntryRead,
  proof: CommunityFreshQueryProof,
  source: "rsc" | "network" = "network",
): { resource: ConversationEntryResource; retainedWindow: boolean } | Promise<{ resource: ConversationEntryResource; retainedWindow: boolean }> {
  assertCommunityLiveSnapshotTokenCurrent(client, proof.token, proof.signal)
  const entry = CommunityConversationEntryReadSchema.parse(value)
  const channel = entry.channel
  const isDirectType = channel.type === "dm" || channel.type === "group_dm" || channel.type === "work_thread"
  const isGroupDmThread = channel.type === "thread"
    && channel.serverId === null
    && Boolean(channel.parentChannelId)
    && (!entry.parent || entry.parent.type === "group_dm" || entry.parent.type === "dm")
  const hasExplicitAnchor = Boolean(target.anchorMessageId || target.anchorSeq != null)
  if (entry.viewerId !== proof.token.viewerId || proof.token.channelId !== target.channelId || entry.channelId !== target.channelId || channel.serverId !== target.serverId
    || (target.serverId === null ? (!isDirectType && !isGroupDmThread) : isDirectType)
    || target.anchorMessageId && (entry.selection.reason !== "explicit_anchor" || entry.selection.anchorMessageId !== target.anchorMessageId)
    || target.anchorSeq != null && (entry.selection.reason !== "explicit_anchor" || entry.selection.anchorMessageId === null)
    || !hasExplicitAnchor && target.preferTail !== false && (entry.selection.reason !== "tail" || entry.selection.anchorMessageId !== null)
    || target.newAfterSeq != null && entry.newBoundary.afterSeq !== target.newAfterSeq) throw new Error("Conversation entry target mismatch")
  const registry = proof.token.registry!
  const parent = channel.parentChannelId
  if (parent && (registry.runtime.ws.get().channelAccessScopes.get(parent)?.generation ?? 0) !== (proof.token.channelScopes.get(parent)?.generation ?? 0)) throw new DOMException("Retired conversation parent", "AbortError")
  validateCommunityMessagePublication(registry, [...entry.messages, ...(entry.relatedMessages ?? [])], entry.profiles)
  if (entry.opener) validateCommunityMessagePublication(registry, [entry.opener], entry.profiles)
  if (entry.forumFeed) validateCommunityMessagePublication(registry, entry.forumFeed.included.messages, entry.forumFeed.included.profiles)
  const initialWindow: InitialMessageWindow = entry.selection.anchorMessageId ? { mode: "anchor", anchor: entry.selection.anchorMessageId } : { mode: "newest" }
  const windowKey = entry.forumFeed ? communityKeys.forumFeed(target.channelId, target.tag ?? null) : communityKeys.channelMessagesWindow(target.channelId, initialWindow, target.tag)
  const qualified = { ...proof.token, channelLineage: { parentChannelId: parent } }
  const publication = {
    resource: { channelId: channel.id, source, initialWindow, windowKey, readStateAtEntry: entry.readState, readStateRevision: entry.readStateRevision, latestSeqAtEntry: entry.page.latestSeq, newBoundaryAtEntry: entry.newBoundary, selection: entry.selection, access: entry.access, archivedForumOpenerId: channel.archived ? entry.opener?.id : undefined, proof: qualified },
    retainedWindow: false,
  }
  return withCommunityCollectionWrites(registry, () => {
  notifyManager.batch(() => {
    if (channel.serverId) registry.runtime.ws.actions.grantServerAccess(channel.serverId)
    registry.runtime.ws.actions.rememberChannelAccess(channel.serverId, channel.id, parent ?? undefined)
    void publishCommunityChannelMetadata(client, { metadata: channel, proof })
    if (entry.parent) void publishCommunityChannelMetadata(client, { metadata: entry.parent, proof })
    if (entry.peer) void publishCommunityChannelMembersSnapshot(client, null, channel.id, "access", [entry.viewerId, entry.peer.id].map((userId) => ({
      channelId: channel.id, userId, relation: "access", source: "added", isCreator: channel.creatorId === userId, role: null, memberId: null,
    })), proof, [entry.peer])
    else if (channel.type === "work_thread") void publishCommunityChannelMembersSnapshot(client, null, channel.id, "access", [{
      channelId: channel.id, userId: entry.viewerId, relation: "access", source: "added", isCreator: channel.creatorId === entry.viewerId, role: null, memberId: null,
    }], proof, [])
    void publishCommunityMessages(client, { channelId: channel.id, messages: entry.messages, relatedMessages: entry.relatedMessages?.filter(message => message.channelId === channel.id), profiles: entry.profiles, refs: entry.refs, proof })
    observeDesktopOnboardingSetupReplyMessages(channel.id, entry.messages)
    if (entry.opener) {
      void publishCommunityMessages(client, { channelId: entry.opener.channelId, messages: [entry.opener], relatedMessages: entry.relatedMessages?.filter(message => message.channelId === entry.opener!.channelId), profiles: entry.profiles, proof })
      void afterCommunityCollectionWrites(registry, () => { client.setQueryData(communityKeys.message(entry.opener!.id), entry.opener!.id) })
    }
    void publishCommunityConversationReadState(client, entry.readState, entry.readStateRevision, proof)
    confirmCommunityConversationPresence(client, channel.id, proof)
    if (entry.pinnedMessageIds !== undefined) {
      const entryPinnedIds = entry.pinnedMessageIds
      void afterCommunityCollectionWrites(registry, () => {
        if (entryPinnedIds.length === 0) {
          client.removeQueries({ queryKey: communityKeys.pinnedIdsSeed(channel.id), exact: true })
          const existing = client.getQueryData<{ pins: Array<{ id: string }>; observed?: boolean }>(communityKeys.pins(channel.id))
          if (existing === undefined || existing.pins.length > 0 || existing.observed !== true) {
            client.setQueryData(communityKeys.pins(channel.id), { pins: [], observed: true })
          }
          return
        }
        const existingSeed = client.getQueryData<string[]>(communityKeys.pinnedIdsSeed(channel.id))
        const sameSeed = existingSeed !== undefined
          && existingSeed.length === entryPinnedIds.length
          && existingSeed.every((id, index) => id === entryPinnedIds[index])
        if (!sameSeed) client.setQueryData(communityKeys.pinnedIdsSeed(channel.id), entryPinnedIds)
      })
    }
    if (entry.forumFeed) {
      const page = normalizeThreadResources(channel.id, entry.forumFeed)
      void publishCommunityForumFeed(client, channel.id, page, proof)
      void afterCommunityCollectionWrites(registry, () => {
        const fresh = forumFeedWindow(page)
        if (conversationDisplayWindows(client, target, { channelId: channel.id, proof: qualified, windowKey })?.some(window => hashKey(window.key) === hashKey(windowKey))) {
          publication.retainedWindow = true
          client.setQueryData<InfiniteData<ForumFeedPage, string | null>>(windowKey, (previous) => reconcileForumFeedFirstPage(previous, fresh))
        } else {
          client.setQueryData(windowKey, { pages: [fresh], pageParams: [null] })
        }
      })
    }
    else {
      void afterCommunityCollectionWrites(registry, () => {
      const retained = conversationDisplayWindows(client, target, { channelId: channel.id, proof: qualified, windowKey })?.find(window => hashKey(window.key) === hashKey(windowKey))
      const anchor = target.anchorMessageId ?? (target.anchorSeq != null ? entry.selection.anchorMessageId : null)
      const retainedData = retained ? client.getQueryData<MessageWindowData>(windowKey) : undefined
      const restoreAnchor = retained && anchor && entry.messages.some(message => message.id === anchor)
        && !retainedData?.pages.some(page => page.messages.some(message => message.id === anchor))
      const replaceEvicted = Boolean(
        retained
        && !anchor
        && target.preferTail !== false
        && !isMessageWindowRetained(client, windowKey)
        && retainedData?.pages[0]
        && pageHasEvictedNewer(retainedData.pages[0], retainedData.pageParams[0]),
      )
      if (retained && !restoreAnchor && !replaceEvicted) { publication.retainedWindow = true; return }
      const page = messageWindowPage({ ...entry.page, olderCursor: entry.page.olderCursor ?? undefined, newerCursor: entry.page.newerCursor ?? undefined, messages: entry.messages, relatedMessages: entry.relatedMessages?.filter(message => message.channelId === channel.id), profiles: entry.profiles })
      client.setQueryData<MessageWindowData>(windowKey, { pages: [page], pageParams: [initialWindow as MessagesPageParam] })
      })
    }
  })
  return publication
  }, () => assertCommunityLiveSnapshotTokenCurrent(client, proof.token, proof.signal))
}

export async function seedCreatedThreadEntry(
  client: QueryClient,
  channel: CommunityChannelResource,
  openerMessageId: string,
  proof: CommunityFreshQueryProof,
  initialMessage?: CommunityMessageResource,
): Promise<void> {
  if (channel.type !== "thread") return
  if (initialMessage) {
    if (initialMessage.channelId !== channel.id || initialMessage.seq !== 1 || channel.messageCount !== 1) return
  } else if (channel.messageCount !== 0 || channel.lastMessageAt != null) {
    return
  }
  assertCommunityLiveSnapshotTokenCurrent(client, proof.token, proof.signal)
  const registry = proof.token.registry
  if (!registry?.accountId) return
  const initialSeq = initialMessage ? initialMessage.seq : 0
  const readState: CommunityReadStateResource = initialMessage
    ? {
        channelId: channel.id,
        lastReadMessageId: initialMessage.id,
        lastReadAt: initialMessage.createdAt,
        lastReadSeq: initialSeq,
      }
    : {
        channelId: channel.id,
        lastReadMessageId: null,
        lastReadAt: null,
        lastReadSeq: 0,
      }
  const clockRevision = Math.max(0, registry.collections.readStateClock.get("account")?.revision ?? 0)
  await completeCommunityPublication(client, () => (
    publishCommunityConversationReadState(client, readState, clockRevision, proof)
  ))
  assertCommunityLiveSnapshotTokenCurrent(client, proof.token, proof.signal)
  const parentEntry = channel.parentChannelId ? getQualifiedConversationEntry(client, channel.parentChannelId) : undefined
  const parentRow = channel.parentChannelId ? registry.collections.channels.get(channel.parentChannelId) : undefined
  const categoryPrivate = parentRow?.categoryId ? Boolean(registry.collections.categories.get(parentRow.categoryId)?.private) : false
  registry.runtime.ws.actions.rememberChannelAccess(channel.serverId, channel.id, channel.parentChannelId ?? undefined)
  const freshToken = captureCommunityLiveSnapshotToken(client, channel.id)
  const qualifiedProof = { ...freshToken, channelLineage: { parentChannelId: channel.parentChannelId ?? null } }
  const initialWindow: InitialMessageWindow = { mode: "newest" }
  const windowKey = communityKeys.channelMessagesWindow(channel.id, initialWindow, null)
  const seededPage = messageWindowPage({
    messages: initialMessage ? [initialMessage] : [],
    profiles: [],
    hasMore: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    latestSeq: initialSeq,
  })
  const entryResource: ConversationEntryResource = {
    channelId: channel.id,
    source: "network",
    initialWindow,
    windowKey,
    readStateAtEntry: readState,
    readStateRevision: clockRevision,
    latestSeqAtEntry: initialSeq,
    newBoundaryAtEntry: { afterSeq: initialSeq, target: null },
    selection: { reason: "tail", anchorMessageId: null },
    access: {
      channelId: channel.id,
      canRead: true,
      canSend: true,
      canCreateDiscussion: false,
      isPrivate: parentEntry?.access.isPrivate ?? (channel.serverId === null || categoryPrivate),
    },
    proof: qualifiedProof,
  }
  const qualification = {
    accountEpoch: freshToken.accountEpoch,
    accessEpoch: freshToken.accessEpoch,
    channelGeneration: freshToken.channelScopes.get(channel.id)?.generation ?? 0,
  }
  const entryIntentBase = {
    serverId: channel.serverId,
    anchorMessageId: null,
    anchorSeq: null,
    tag: null,
    preferTail: true,
  }
  const entryKey = communityKeys.conversationEntry(channel.id, entryIntentBase, qualification)
  notifyManager.batch(() => {
    if (client.getQueryData<MessageWindowData>(windowKey) !== undefined) return
    if (knownConversationLatestSeq(client, channel.id) > initialSeq) return
    for (const msg of registry.collections.messages.values()) {
      if (msg.channelId === channel.id && msg.id !== initialMessage?.id) return
    }
    client.setQueryData<MessageWindowData>(windowKey, { pages: [seededPage], pageParams: [initialWindow as MessagesPageParam] })
    client.setQueryData<ConversationEntryResource>(entryKey, entryResource)
    client.setQueryData(communityKeys.pins(channel.id), { pins: [], observed: true })
    if (registry.collections.messages.get(openerMessageId)) {
      client.setQueryData(communityKeys.message(openerMessageId), openerMessageId)
    }
  })
}

export function getQualifiedConversationEntry(client: QueryClient, channelId: string) {
  return client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries(channelId) })
    .map(query => query.state.data as ConversationEntryResource | undefined)
    .find(resource => resource?.channelId === channelId && isChannelMetadataTokenCurrent(resource.proof))
}

export function currentConversationReadState(client: QueryClient, channelId: string) {
  const registry = getCommunityDbRegistry(client)
  const row = client.getQueryData<ReadStateRow[]>(communityKeys.communityDbCollection(registry?.scopeId ?? "anon", "readStates"))?.find((row) => row.channelId === channelId)
    ?? registry?.collections.readStates.get(channelId)
  if (row) return row
  const clock = client.getQueryData<Array<{ revision: number }>>(communityKeys.communityDbCollection(registry?.scopeId ?? "anon", "readStateClock"))?.[0]
    ?? registry?.collections.readStateClock.get("account")
  return clock ? { channelId, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0, observedRevision: clock.revision } : undefined
}

function conversationDisplayWindows(client: QueryClient, target: ConversationEntryTarget, resource: ConversationWindowScope) {
  if (!isChannelMetadataTokenCurrent(resource.proof) || resource.channelId !== target.channelId) return
  const registry = resource.proof.registry!
  const channel = registry.collections.channels.get(target.channelId)
  if (!channel || channel.serverId !== target.serverId || channel.archived && !verifiedArchivedForumEntry(client, channel)) return
  const messages = registry.collections.messages
  if (channel.type === "forum" && !target.anchorMessageId) {
    const key = communityKeys.forumFeed(channel.id, target.tag ?? null)
    const query = client.getQueryCache().find({ queryKey: key, exact: true })
    const feed = query?.state.data as { pages: ForumFeedPage[]; pageParams: Array<string | null> } | undefined
    if (!Array.isArray(feed?.pages) || !feed.pages.length || !Array.isArray(feed.pageParams) || feed.pages.length !== feed.pageParams.length) return
    const byId = registry.collections.channels
    if (feed.pages.some(page => !Array.isArray(page?.threads) || page.threads.some(thread => {
      if (!thread || typeof thread.id !== "string" || !thread.id) return true
      const child = byId.get(thread.id)
      const opener = thread.openerMessageId ? messages.get(thread.openerMessageId) : undefined
      return !child || child.pending || child.type !== "thread" || child.serverId !== channel.serverId || child.parentChannelId !== channel.id
        || !opener || opener.channelId !== channel.id || child.parentMessageId !== opener.id
        || !Array.isArray(thread.participantIds) || thread.participantIds.some(id => typeof id !== "string" || !id)
    }))) return
    const retained = feed.pages.flatMap(page => page.threads.flatMap(thread => {
      const child = byId.get(thread.id)
      return [thread.openerMessageId ? messages.get(thread.openerMessageId) : undefined, child?.firstMessageId ? messages.get(child.firstMessageId) : undefined].filter(message => message !== undefined)
    }))
    const resources = getCanonicalCommunityMessageResources(client, retained, feed, feed.pages.flatMap(page => page.threads.flatMap(thread => thread.participantIds)))
    if (!query || !resources) return
    return [qualifiedWindow(query, { mode: "newest" }, target.tag ?? null, resources)]
  }
  const preferNewest = target.anchorMessageId == null && target.preferTail !== false
  const windows = client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages(target.channelId) })
    .sort((left, right) => {
      if (preferNewest) {
        const leftNewest = Number(messageWindowIdentity(left.queryKey)?.initial.mode === "newest")
        const rightNewest = Number(messageWindowIdentity(right.queryKey)?.initial.mode === "newest")
        if (rightNewest !== leftNewest) return rightNewest - leftNewest
      }
      return Number(hashKey(right.queryKey) === hashKey(resource.windowKey ?? []))
        - Number(hashKey(left.queryKey) === hashKey(resource.windowKey ?? []))
        || right.state.dataUpdatedAt - left.state.dataUpdatedAt
    })
  return windows.flatMap(window => {
    const identity = messageWindowIdentity(window.queryKey)
    if (!identity || identity.tag !== (target.tag ?? null) || identity.initial.mode === "since") return []
    const data = window.state.data as MessageWindowData | undefined
    if (!Array.isArray(data?.pages) || !Array.isArray(data.pageParams) || !data.pages.length || data.pageParams.length !== data.pages.length || data.pages.some((page) => !Array.isArray(page?.messages) || page.messages.some(message => typeof message?.id !== "string" || !message.id))) return []
    const ids = data.pages.flatMap((page) => page.messages.map((message) => message.id))
    if (ids.some(id => messages.get(id)?.channelId !== target.channelId)) return []
    const resources = getCanonicalCommunityMessageResources(client, ids.map(id => messages.get(id)), data)
    if (!resources) return []
    return [qualifiedWindow(window, identity.initial, identity.tag, resources)]
  })
}

export function findConversationDisplayWindow(client: QueryClient, target: ConversationEntryTarget, scope: ConversationWindowScope) {
  // Display needs a qualified, complete cache; tail or target coverage belongs to entry positioning and reading.
  return conversationDisplayWindows(client, target, scope)?.[0]
}

export type LocalConversationNewBoundary = {
  boundary: CommunityConversationEntryRead["newBoundary"]
  latestSeq: number
  tailComplete: boolean
}

type ContiguousTailRow = {
  id: string
  seq: number
  authorId: string
  type?: string | null
  authorRole?: string | null
  content?: string | null
  deletedAt?: string | null
  attachments?: readonly unknown[]
  embeds?: readonly unknown[]
  botCreation?: unknown
  serverSetup?: unknown
  botTrigger?: unknown
}

function toContiguousTailRow(row: MessageRow): ContiguousTailRow {
  return {
    id: row.id,
    seq: row.seq,
    authorId: row.authorId,
    type: row.type,
    authorRole: row.authorRole,
    content: row.content,
    deletedAt: row.deletedAt,
    attachments: row.attachments,
    embeds: row.embeds,
    botCreation: row.botCreation,
    serverSetup: row.serverSetup,
    botTrigger: row.botTrigger,
  }
}

function computeContiguousWindowTail(
  registry: NonNullable<ReturnType<typeof getCommunityDbRegistry>>,
  target: Pick<ConversationEntryTarget, "channelId" | "serverId">,
  windowMaxSeq: number,
  knownIds?: ReadonlyMap<string, unknown>,
): { latestSeq: number; liveGap: boolean; contiguousLiveRows: ContiguousTailRow[] } {
  const streamScope = target.serverId === null
    ? { kind: "dm" as const, id: target.channelId }
    : { kind: "channel" as const, id: target.channelId, serverId: target.serverId }
  const liveIds = registry.runtime.messageStream.get().entries.get(messageScopeKey(streamScope))?.state.liveIds ?? []
  if (liveIds.length === 0) {
    return { latestSeq: windowMaxSeq, liveGap: false, contiguousLiveRows: [] }
  }
  const messages = registry.collections.messages
  const liveRows = liveIds.flatMap((id) => {
    if (knownIds?.has(id)) return []
    const row = messages.get(id)
    return row && row.channelId === target.channelId && Number.isSafeInteger(row.seq) && row.seq > windowMaxSeq
      ? [toContiguousTailRow(row)]
      : []
  }).sort((left, right) => left.seq - right.seq)
  let contiguousSeq = windowMaxSeq
  let liveGap = false
  const contiguousLiveRows: ContiguousTailRow[] = []
  for (const row of liveRows) {
    if (row.seq === contiguousSeq + 1) {
      contiguousLiveRows.push(row)
      contiguousSeq = row.seq
    } else if (row.seq > contiguousSeq + 1) {
      liveGap = true
      break
    }
  }
  return { latestSeq: contiguousSeq, liveGap, contiguousLiveRows }
}

export function deriveLocalConversationNewBoundary(
  client: QueryClient,
  target: ConversationEntryTarget,
  scope: ConversationWindowScope,
  windowKey: QueryKey,
  afterSeq: number,
): LocalConversationNewBoundary | undefined {
  if (!isChannelMetadataTokenCurrent(scope.proof) || scope.channelId !== target.channelId) return
  if (target.tag || !Number.isSafeInteger(afterSeq) || afterSeq < 0) return
  const viewerId = scope.proof.viewerId
  const registry = scope.proof.registry
  if (!viewerId || !registry) return
  const channel = registry.collections.channels.get(target.channelId)
  if (!channel || channel.serverId !== target.serverId || channel.type === "forum" || channel.archived && !verifiedArchivedForumEntry(client, channel)) return
  const identity = messageWindowIdentity(windowKey)
  if (!identity || identity.tag !== null || identity.initial.mode === "since") return
  const data = client.getQueryData<MessageWindowData>(windowKey)
  if (!Array.isArray(data?.pages) || !data.pages.length || !Array.isArray(data.pageParams) || data.pages.length !== data.pageParams.length) return
  const newestPage = data.pages[0]
  const oldestPage = data.pages.at(-1)!
  if (!pageCoversNewestTail(newestPage, data.pageParams[0])) return
  const repairQuery = client.getQueryCache().find({ queryKey: [...windowKey, "reconcile"], exact: true })
  if (repairQuery?.state.fetchStatus === "fetching" || repairQuery && isFailedMessageRepair(client, repairQuery)) return
  const messages = registry.collections.messages
  const byId = new Map<string, ContiguousTailRow>()
  for (const page of data.pages) {
    if (!Array.isArray(page?.messages)) return
    for (const ref of page.messages) {
      if (typeof ref?.id !== "string" || !ref.id) return
      const row = messages.get(ref.id)
      if (!row || row.channelId !== target.channelId || !Number.isSafeInteger(row.seq) || row.seq < 0
        || (ref.seq !== undefined && row.seq !== ref.seq)) return
      byId.set(row.id, toContiguousTailRow(row))
    }
  }
  const windowRows = [...byId.values()].sort((left, right) => left.seq - right.seq)
  const historyStartKnown = (oldestPage.hasMoreOlder ?? oldestPage.hasMore) === false
  const windowMinSeq = windowRows.length > 0 ? windowRows[0].seq : null
  if (!historyStartKnown && (windowMinSeq === null || windowMinSeq > afterSeq)) return
  const windowMaxSeq = Math.max(0, ...windowRows.map(row => row.seq), ...data.pages.map(page => page.latestSeq ?? 0))
  const tail = computeContiguousWindowTail(registry, target, windowMaxSeq, byId)
  const contiguousSeq = tail.latestSeq
  const contiguousRows = tail.contiguousLiveRows.length > 0 ? [...windowRows, ...tail.contiguousLiveRows] : windowRows
  if (afterSeq > contiguousSeq) return
  const firstPeer = contiguousRows.find(row => row.seq > afterSeq && !row.deletedAt && row.type !== "system" && row.authorId && row.authorId !== viewerId)
  const repairTarget = client.getQueryData<number>([...windowKey, "reconcile-target"]) ?? 0
  const tailComplete = !tail.liveGap
    && repairTarget <= contiguousSeq
    && knownConversationLatestSeq(client, target.channelId) <= contiguousSeq
  return {
    boundary: {
      afterSeq,
      target: firstPeer ? { id: firstPeer.id, channelId: target.channelId, seq: firstPeer.seq, authorId: firstPeer.authorId } : null,
    },
    latestSeq: contiguousSeq,
    tailComplete,
  }
}

export function contiguousWindowLatestSeq(
  client: QueryClient,
  target: Pick<ConversationEntryTarget, "channelId" | "serverId">,
  data: MessageWindowData | undefined,
): { latestSeq: number; liveGap: boolean } {
  if (!Array.isArray(data?.pages) || !data.pages.length) return { latestSeq: 0, liveGap: false }
  const windowMaxSeq = Math.max(0, ...data.pages.flatMap(page => [
    page.latestSeq ?? 0,
    ...(Array.isArray(page?.messages) ? page.messages.map(message => message.seq ?? 0) : []),
  ]))
  if (!pageCoversNewestTail(data.pages[0], data.pageParams?.[0])) return { latestSeq: windowMaxSeq, liveGap: false }
  const registry = getCommunityDbRegistry(client)
  if (!registry) return { latestSeq: windowMaxSeq, liveGap: false }
  const { latestSeq, liveGap } = computeContiguousWindowTail(registry, target, windowMaxSeq)
  return { latestSeq, liveGap }
}

export function findConversationEntryWindow(client: QueryClient, target: ConversationEntryTarget, resource: ConversationWindowScope, pointer: CommunityReadStateResource | undefined) {
  const hasExplicitAnchor = Boolean(target.anchorMessageId || target.anchorSeq != null)
  if (!pointer && !hasExplicitAnchor) return
  const anchor = target.anchorMessageId ?? (target.anchorSeq != null ? resource.selection?.anchorMessageId ?? null : (target.preferTail !== false ? null : pointer?.lastReadMessageId))
  return conversationDisplayWindows(client, target, resource)?.find(window => {
    if (!messageWindowIdentity(window.key)) return true
    const data = client.getQueryData<MessageWindowData>(window.key)!
    if (target.preferTail !== false && !hasExplicitAnchor) {
      if (window.initial.mode !== "newest") return false
      const latest = target.tag
        ? Math.max(0, ...data.pages.map(page => page.latestSeq ?? 0))
        : contiguousWindowLatestSeq(client, target, data).latestSeq
      if (pointer && pointer.lastReadSeq > latest && (resource.readStateAtEntry?.lastReadSeq ?? -1) < pointer.lastReadSeq) return false
    }
    const hasTail = pageCoversNewestTail(data.pages[0], data.pageParams[0])
    const anchored = (!!anchor && data.pages.some(page => page.messages.some(message => message.id === anchor)))
      || (target.anchorSeq != null && data.pages.some(page => page.messages.some(message => message.seq === target.anchorSeq)))
    const missingPointer = !hasExplicitAnchor && pointer?.lastReadMessageId === resource.readStateAtEntry?.lastReadMessageId && resource.selection?.reason === "read_pointer_missing"
      && hashKey(window.key) === hashKey(resource.windowKey ?? []) && window.initial.mode === "newest" && hasTail
    return anchor || target.anchorSeq != null ? anchored || missingPointer : hasTail
  })
}

export function knownConversationLatestSeq(client: QueryClient, channelId: string) {
  return Math.max(0, ...getCanonicalCommunityAttentionScopes(client)
    .filter(scope => scope.channelId === channelId)
    .map(scope => Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0)))
}

export function recoverActiveConversationEntries(client: QueryClient, channelId: string) {
  const token = captureCommunityLiveSnapshotToken(client, channelId)
  const prefix = communityKeys.conversationEntries(channelId)
  return client.refetchQueries({ queryKey: prefix, type: "active", predicate: query => {
    const intent = query.queryKey[prefix.length] as Parameters<typeof communityKeys.conversationEntry>[1]
    if (!intent || query.queryHash !== hashKey(communityKeys.conversationEntry(channelId, intent, {
      accountEpoch: token.accountEpoch, accessEpoch: token.accessEpoch,
      channelGeneration: token.channelScopes.get(channelId)?.generation ?? 0,
    }))) return false
    const resource = query.state.data as ConversationEntryResource | undefined
    return query.state.status !== "success" || query.state.fetchStatus !== "idle"
      || !resource || !isChannelMetadataTokenCurrent(resource.proof)
  } }, { cancelRefetch: false, throwOnError: true })
}

export function conversationEntryOptions(client: QueryClient, target: ConversationEntryTarget) {
  const qualification = captureCommunityLiveSnapshotToken(client, target.channelId)
  const queryKey = communityKeys.conversationEntry(target.channelId, target, {
    accountEpoch: qualification.accountEpoch, accessEpoch: qualification.accessEpoch,
    channelGeneration: qualification.channelScopes.get(target.channelId)?.generation ?? 0,
  })
  const scope = assessConversationScope(client, target).scope
  let reusableData: ConversationEntryResource | undefined
  let reusableUpdatedAt: number | undefined
  if (scope && target.anchorSeq != null) {
    const candidates = client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries(target.channelId) })
      .sort((left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt)
    for (const query of candidates) {
      const resource = query.state.data as ConversationEntryResource | undefined
      if (
        query.state.status !== "success" || query.state.fetchStatus !== "idle"
        || hashKey([query.queryKey.at(-1)]) !== hashKey([queryKey.at(-1)])
        || !resource || !isChannelMetadataTokenCurrent(resource.proof) || resource.channelId !== target.channelId
      ) continue
      const windowIdentity = messageWindowIdentity(resource.windowKey)
      if (!windowIdentity || windowIdentity.tag !== (target.tag ?? null)) continue
      const cachedData = client.getQueryData<MessageWindowData>(resource.windowKey)
      const hit = (Array.isArray(cachedData?.pages) ? cachedData.pages : [])
        .flatMap((page) => (Array.isArray(page?.messages) ? page.messages : []))
        .find((message) => message != null && typeof message.id === "string" && message.id.length > 0 && message.seq === target.anchorSeq)
      if (!hit) continue
      reusableData = { ...resource, selection: { reason: "explicit_anchor", anchorMessageId: hit.id } }
      reusableUpdatedAt = query.state.dataUpdatedAt
      break
    }
  }
  return queryOptions<ConversationEntryResource>({
    queryKey,
    initialData: reusableData,
    initialDataUpdatedAt: reusableUpdatedAt,
    queryFn: async ({ signal }) => {
      const token = captureCommunityLiveSnapshotToken(client, target.channelId)
      const original = client.getQueryCache().find({ queryKey, exact: true })
      const assert = () => {
        assertCommunityLiveSnapshotTokenCurrent(client, token, signal)
        if (!original || client.getQueryCache().get(original.queryHash) !== original) throw new DOMException("Replaced conversation entry", "AbortError")
      }
      const search = new URLSearchParams({ entry: "1" })
      if (target.anchorMessageId) search.set("anchor", target.anchorMessageId)
      else if (target.anchorSeq != null) search.set("anchorSeq", String(target.anchorSeq))
      else if (target.preferTail !== false) search.set("window", "tail")
      if (target.newAfterSeq != null) search.set("newAfterSeq", String(target.newAfterSeq))
      if (target.tag) search.set("tag", target.tag)
      search.set("includeRefs", "1")
      if (original) inFlightEntryCutoffs.set(original, target.newAfterSeq ?? null)
      try {
        const entry = await withConversationReadDeadline(signal, (readSignal) => apiFetch<CommunityConversationEntryRead>(
          `/api/community/channels/${encodeURIComponent(target.channelId)}/messages?${search}`,
          { ...communityRequestOptions(client, token, readSignal, assert), headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) } },
        ))
        assert()
        const publication = await publishConversationEntryResult(client, target, entry, { token, signal })
        const resource = publication.resource
        if (publication.retainedWindow && !entry.forumFeed) {
          void reconcileConversationLanding(client, {
            kind: target.serverId === null ? "dm" : "channel", scopeId: target.channelId,
            serverId: target.serverId ?? undefined,
          }, resource.windowKey, { ...entry.page, olderCursor: entry.page.olderCursor ?? undefined, newerCursor: entry.page.newerCursor ?? undefined, messages: entry.messages, relatedMessages: entry.relatedMessages?.filter(message => message.channelId === entry.channelId), profiles: entry.profiles }, resource.initialWindow,
          { query: original!, signal, lifetime: "query" }).catch(() => undefined)
        }
        return resource
      } catch (error) {
        assert()
        if (error instanceof ApiError && (error.status === 403 || error.status === 404) && !isConversationAnchorMissingError(error)) await completeCommunityPublication(token.registry!, () => retireCommunityChannelReading(token.registry!, target.channelId, { reason: "read-denied", serverId: target.serverId, preserveQuery: original,
          ...(error instanceof CommunityApiError ? { denialCode: error.code } : {}) }))
        throw error
      } finally {
        if (original) inFlightEntryCutoffs.delete(original)
      }
    },
    staleTime: (query) => {
      const resource = query.state.data
      if (!resource || !isChannelMetadataTokenCurrent(resource.proof)) return 0
      const knownPointer = currentConversationReadState(client, target.channelId)
      const pointer = knownPointer && resource.readStateRevision <= (knownPointer.observedRevision ?? -1) ? knownPointer : resource.readStateAtEntry
      const expectedAfterSeq = target.newAfterSeq ?? pointer.lastReadSeq
      if (expectedAfterSeq !== resource.newBoundaryAtEntry.afterSeq) return 0
      const window = findConversationEntryWindow(client, target, resource, pointer)
      if (!window) return 0
      if (!target.anchorMessageId && target.anchorSeq == null && !target.tag) {
        if (messageWindowIdentity(window.key)) {
          const cachedWindow = client.getQueryData<MessageWindowData>(window.key)!
          const observedLatest = Math.max(0, ...cachedWindow.pages.map(page => page.latestSeq ?? 0))
          // Live WS tail appends advance cachedWindow.pages[0].latestSeq without refreshing the
          // entry resource's readStateAtEntry/newBoundaryAtEntry; bound by latestSeqAtEntry so
          // re-entry refetches when unread/attention seqs move past the last confirmed entry.
          if (knownConversationLatestSeq(client, target.channelId) > Math.min(observedLatest, resource.latestSeqAtEntry)) return 0
        } else {
          const feed = client.getQueryData<InfiniteData<ForumFeedPage, string | null>>(window.key)
          const messages = getCommunityDbRegistry(client)?.collections.messages
          const observedLatest = Math.max(
            0,
            ...(feed?.pages.flatMap((page) =>
              page.threads.map((thread) => (thread.openerMessageId ? messages?.get(thread.openerMessageId)?.seq ?? 0 : 0)),
            ) ?? []),
          )
          if (knownConversationLatestSeq(client, target.channelId) > observedLatest) return 0
        }
      }
      const wsState = resource.proof.registry?.runtime.ws.get()
      if (!wsState) return CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS
      if (wsState.connectionStatus !== "connected") return 0
      if (resource.proof.disconnectEpoch === null) {
        return wsState.accessConnected ? 0 : CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS
      }
      if (wsState.disconnectEpoch !== resource.proof.disconnectEpoch) return 0
      return wsState.accessConnected ? CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS : CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS
    },
    gcTime: typeof window === "undefined" ? Infinity : 5 * 60 * 1000,
    retry: target.serverId === null ? false : retryConversationRead,
    retryOnMount: false,
    networkMode: "always",
  })
}

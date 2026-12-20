import type {
  AccountAttentionProjection,
  AttentionItem,
  AttentionScope,
} from "../../../community/attention"
import {
  DECISION_CARD_MESSAGE_TYPE,
  isAssignedDecisionCardForUser,
} from "../../../community/decision-card"
import type { Database } from "../.."
import type { BatchItem } from "drizzle-orm/batch"
import { inArray } from "drizzle-orm"
import { communityChannel, communityServer } from "../../community-schema"
import { runBatchDynamic } from "../../batch"
import { jsonTextSet } from "../json-set"
import { CHANNEL_COLUMNS, getChannelsByIds, listVisibleTopLevelChannelsForUser, type CommunityChannelRow } from "./channel"
import { listGroupDmSummariesByChannelIds } from "./group-dm"
import {
  listEligibleUnreadChannels,
  listEligibleUnreadDms,
  listEligibleUnreadGroupDms,
  listEligibleUnreadGroupDmThreads,
  listPendingQuestionMessages,
  listReadableDmAndGroupDmChannelIds,
  listReadableDmSummariesByChannelIds,
  listThreadOpenersByChildIds,
  listUnreadForumOpeners,
  type PendingQuestionRow,
} from "./inbox"
import { loadUserNotificationSettingLookup } from "./notification-eligibility"
import {
  buildUnreadMentionScopesAnchorScopedQuery,
  filterUnreadMentionScopes,
  listUnreadMentions,
} from "./mention"
import { listActionableIncomingRequests } from "./friendship"
import {
  accountReadStateDeltaRowsBuilder, accountReadStateRevisionBuilder, accountReadStateRevisionMetaBuilder,
  accountReadStateRowsBuilder, getAccountReadStateSnapshot, resolveDeltaReadStateOrNull,
  type AccountReadState, type AccountReadStateSnapshot,
} from "./read-state"
import { getServersByIds } from "./server"
import {
  buildAttentionWorkThreadsQuery,
  mapAttentionWorkThreadRows,
  type RawAttentionWorkThreadRow,
} from "./work-thread-attention"

export const DEFAULT_ATTENTION_ITEM_LIMIT = 100
export const MAX_ATTENTION_ITEM_LIMIT = 200
export const MAX_ATTENTION_TODO_LIMIT = 50

type IncludedProfile = AccountAttentionProjection["included"]["profiles"][number]
type IncludedMessage = AccountAttentionProjection["included"]["messages"][number]

/**
 * Stateless account-attention projection over the existing inbox facts.
 * Mention/reply rows follow `limit` and pending question Todo cards are
 * bounded by `todoLimit = Math.min(limit, MAX_ATTENTION_TODO_LIMIT)` so both
 * D1 scans and downstream channel/DM/message hydration stay bounded;
 * actionable friend requests stay complete.
 */
function parseRawEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function buildPrefetchedMessages(
  mentions: ReadonlyArray<Awaited<ReturnType<typeof listUnreadMentions>>[number]>,
  questions: readonly PendingQuestionRow[],
) {
  const seen = new Set<string>()
  const out = []
  for (const { message: m, author: a } of mentions) {
    if (seen.has(m.id)) continue
    if (!m.channelId || typeof m.authorId !== "string" || typeof m.seq !== "number") continue
    if (typeof a.name !== "string" || typeof a.avatarVersion !== "number") continue
    seen.add(m.id)
    out.push({
      ...m,
      channelId: m.channelId,
      authorName: a.name,
      authorImage: a.image ?? null,
      authorAvatarVersion: a.avatarVersion,
      authorOwnerUserId: a.ownerUserId ?? null,
      embeds: parseRawEmbeds(m.embeds),
    })
  }
  for (const q of questions) {
    if (seen.has(q.id) || !("authorOwnerUserId" in q) || typeof q.seq !== "number") continue
    if (typeof q.authorAvatarVersion !== "number") continue
    seen.add(q.id)
    out.push({
      ...q,
      authorImage: q.authorImage ?? null,
      authorOwnerUserId: q.authorOwnerUserId ?? null,
      type: DECISION_CARD_MESSAGE_TYPE,
      mentionType: q.mentionType ?? null,
      replyToId: q.replyToId ?? null,
      embeds: parseRawEmbeds(q.embeds),
      clientNonce: q.clientNonce ?? null,
      friendshipId: q.friendshipId ?? null,
      deletedAt: null,
    })
  }
  return out
}

export type AccountAttentionProjectionWithChannels = {
  projection: AccountAttentionProjection
  prefetchedChannels: CommunityChannelRow[]
  prefetchedMessages?: ReturnType<typeof buildPrefetchedMessages>
  viewerServerIds?: string[]
  readState?: AccountReadStateSnapshot
}

export async function getAccountAttentionProjection(
  db: Database,
  userId: string,
  requestedLimit = DEFAULT_ATTENTION_ITEM_LIMIT,
): Promise<AccountAttentionProjection> {
  return (await getAccountAttentionProjectionWithChannels(db, userId, requestedLimit)).projection
}

export async function getAccountAttentionProjectionWithChannels(
  db: Database,
  userId: string,
  requestedLimit = DEFAULT_ATTENTION_ITEM_LIMIT,
  opts?: { includeReadState?: boolean; sinceReadRevision?: number },
): Promise<AccountAttentionProjectionWithChannels> {
  const limit = Math.max(1, Math.min(requestedLimit, MAX_ATTENTION_ITEM_LIMIT))
  const todoLimit = Math.max(1, Math.min(limit, MAX_ATTENTION_TODO_LIMIT))
  const includeReadState = opts?.includeReadState === true
  const sinceReadRevision =
    includeReadState
    && typeof opts?.sinceReadRevision === "number"
    && Number.isSafeInteger(opts.sinceReadRevision)
    && opts.sinceReadRevision >= 0
      ? opts.sinceReadRevision
      : undefined
  const [visibleTopLevelChannels, { dmChannelIds: readableDmChannelIds, groupDmChannelIds }, notificationSettings] = await Promise.all([
    listVisibleTopLevelChannelsForUser(db, userId),
    listReadableDmAndGroupDmChannelIds(db, userId),
    loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
  ])
  const visibleTopLevelIds = visibleTopLevelChannels.map((channel) => channel.id)
  const readableDmIdSet = new Set(readableDmChannelIds)
  const groupDmIdSet = new Set(groupDmChannelIds)
  const mentionAnchorChannelIds = groupDmChannelIds.length > 0
    ? [...visibleTopLevelIds, ...groupDmChannelIds]
    : visibleTopLevelIds
  const uniqueMentionAnchorIds = [...new Set(mentionAnchorChannelIds)]
  const allQuestionAnchorIds = [...new Set([...mentionAnchorChannelIds, ...readableDmChannelIds])]

  const batchWave2 = async () => {
    const statements: BatchItem<"sqlite">[] = [
      listActionableIncomingRequests(db, userId),
      buildAttentionWorkThreadsQuery(db, userId),
    ]
    const workThreadIdx = 1
    let mentionScopeIdx = -1
    let questionIdx = -1
    if (uniqueMentionAnchorIds.length > 0) {
      mentionScopeIdx = statements.length
      statements.push(buildUnreadMentionScopesAnchorScopedQuery(db, userId, uniqueMentionAnchorIds))
    }
    if (allQuestionAnchorIds.length > 0) {
      const pendingQuery = listPendingQuestionMessages(db, userId, mentionAnchorChannelIds, readableDmChannelIds, {
        limit: todoLimit + 1,
        anchorScoped: true,
        asBatchItem: true,
      })
      if (pendingQuery) {
        questionIdx = statements.length
        statements.push(pendingQuery)
      }
    }
    const readRevIdx = includeReadState ? statements.length : -1
    if (includeReadState) {
      statements.push(
        ...(sinceReadRevision !== undefined
          ? [accountReadStateRevisionMetaBuilder(db, userId), accountReadStateDeltaRowsBuilder(db, userId, sinceReadRevision)]
          : [accountReadStateRevisionBuilder(db, userId), accountReadStateRowsBuilder(db, userId)]),
      )
    }
    const results = await runBatchDynamic(db, statements)
    type FriendRow = Awaited<ReturnType<typeof listActionableIncomingRequests>>[number]
    type MentionScopeRow = Awaited<ReturnType<typeof buildUnreadMentionScopesAnchorScopedQuery>>[number]
    let readState: AccountReadStateSnapshot | undefined
    let needsFullReadStateFallback = false
    if (includeReadState) {
      if (sinceReadRevision !== undefined) {
        const delta = resolveDeltaReadStateOrNull(
          results[readRevIdx] as Array<{ revision: number; fullSyncRevision: number }>,
          results[readRevIdx + 1] as AccountReadState[],
          sinceReadRevision,
        )
        if (delta) readState = delta
        else needsFullReadStateFallback = true
      } else {
        readState = {
          revision: (results[readRevIdx] as Array<{ revision: number }>)[0]?.revision ?? 0,
          readStates: results[readRevIdx + 1] as AccountReadState[],
        }
      }
    }
    return {
      friendRows: results[0] as FriendRow[],
      rawWorkThreadRows: results[workThreadIdx] as RawAttentionWorkThreadRow[],
      mentionScopeRows: mentionScopeIdx >= 0
        ? filterUnreadMentionScopes(results[mentionScopeIdx] as MentionScopeRow[], notificationSettings)
        : [],
      rawPendingQuestionRows: questionIdx >= 0
        ? (results[questionIdx] as PendingQuestionRow[])
        : [],
      readState,
      needsFullReadStateFallback,
    }
  }

  const [channelRows, dmRows, groupDmRows, groupDmThreadRows, allMentionRows, secondary] = await Promise.all([
    listEligibleUnreadChannels(db, userId, [], {
      settings: notificationSettings,
      visibleTopLevelChannels,
      includePassive: true,
    }),
    listEligibleUnreadDms(db, userId, { settings: notificationSettings, dmChannelIds: readableDmChannelIds, includePassive: true }),
    listEligibleUnreadGroupDms(db, userId, { settings: notificationSettings, groupDmChannelIds, includePassive: true }),
    listEligibleUnreadGroupDmThreads(db, userId, { settings: notificationSettings, groupDmChannelIds, includePassive: true }),
    listUnreadMentions(db, userId, {
      limit: limit + 1,
      visibleAnchorChannelIds: mentionAnchorChannelIds,
      settings: notificationSettings,
    }),
    batchWave2(),
  ])
  const { friendRows, mentionScopeRows, rawPendingQuestionRows, rawWorkThreadRows, readState, needsFullReadStateFallback } = secondary
  const { workThreads: includedWorkThreads, channels: workThreadChannels } = mapAttentionWorkThreadRows(rawWorkThreadRows)
  const workThreadOwnerById = new Map(includedWorkThreads.map((wt) => [wt.channelId, wt]))
  const allAssignedQuestionRows = rawPendingQuestionRows.filter((row) => (
    isAssignedDecisionCardForUser(row.embeds, userId, readableDmIdSet.has(row.channelId))
  ))
  const hasMoreTodos = allAssignedQuestionRows.length > todoLimit
  const assignedQuestionRows = allAssignedQuestionRows.slice(0, todoLimit)

  const attentionByScope = new Map(mentionScopeRows.map((row) => [row.channelId, row]))
  const scopesById = new Map<string, AttentionScope>()
  for (const row of channelRows) {
    const isOrdinaryUnread = row.ordinaryUnread !== false
    const attention = attentionByScope.get(row.channelId)
    scopesById.set(row.channelId, {
      scopeId: row.channelId,
      channelId: row.channelId,
      serverId: row.serverId,
      parentChannelId: row.parentChannelId,
      ordinaryUnread: isOrdinaryUnread,
      passiveUnread: true,
      lastUnreadSeq: Math.max(row.lastUnreadSeq, attention?.lastAttentionSeq ?? 0),
      ...(isOrdinaryUnread ? { unreadCount: row.unreadCount } : {}),
      lastAttentionSeq: attention?.lastAttentionSeq ?? null,
      attentionCount: attention?.attentionCount ?? 0,
    })
  }
  for (const row of dmRows) {
    const isOrdinaryUnread = row.ordinaryUnread !== false
    scopesById.set(row.channelId, {
      scopeId: row.channelId,
      channelId: row.channelId,
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: isOrdinaryUnread,
      passiveUnread: true,
      lastUnreadSeq: row.lastUnreadSeq,
      ...(isOrdinaryUnread ? { unreadCount: row.unreadCount } : {}),
      lastAttentionSeq: null,
      attentionCount: 0,
    })
  }
  for (const row of groupDmRows) {
    const isOrdinaryUnread = row.ordinaryUnread !== false
    const attention = attentionByScope.get(row.channelId)
    scopesById.set(row.channelId, {
      scopeId: row.channelId,
      channelId: row.channelId,
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: isOrdinaryUnread,
      passiveUnread: true,
      lastUnreadSeq: Math.max(row.lastUnreadSeq, attention?.lastAttentionSeq ?? 0),
      ...(isOrdinaryUnread ? { unreadCount: row.unreadCount } : {}),
      lastAttentionSeq: attention?.lastAttentionSeq ?? null,
      attentionCount: attention?.attentionCount ?? 0,
    })
  }
  for (const row of groupDmThreadRows) {
    const isOrdinaryUnread = row.ordinaryUnread !== false
    const attention = attentionByScope.get(row.channelId)
    scopesById.set(row.channelId, {
      scopeId: row.channelId,
      channelId: row.channelId,
      serverId: null,
      parentChannelId: row.parentChannelId,
      ordinaryUnread: isOrdinaryUnread,
      passiveUnread: true,
      lastUnreadSeq: Math.max(row.lastUnreadSeq, attention?.lastAttentionSeq ?? 0),
      ...(isOrdinaryUnread ? { unreadCount: row.unreadCount } : {}),
      lastAttentionSeq: attention?.lastAttentionSeq ?? null,
      attentionCount: attention?.attentionCount ?? 0,
    })
  }
  for (const row of mentionScopeRows) {
    if (scopesById.has(row.channelId)) continue
    scopesById.set(row.channelId, {
      scopeId: row.channelId,
      channelId: row.channelId,
      serverId: row.serverId,
      parentChannelId: row.parentChannelId,
      ordinaryUnread: false,
      lastUnreadSeq: row.lastAttentionSeq,
      lastAttentionSeq: row.lastAttentionSeq,
      attentionCount: row.attentionCount,
    })
  }
  for (const wt of includedWorkThreads) {
    const hasUnread = wt.unreadCount > 0
    const needsInput = wt.status === "waiting_input"
    scopesById.set(wt.channelId, {
      scopeId: wt.channelId,
      channelId: wt.channelId,
      kind: "work_thread",
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: hasUnread,
      ...(hasUnread ? { passiveUnread: true } : {}),
      ...(needsInput ? { needsInput: true } : {}),
      lastUnreadSeq: wt.lastUnreadSeq,
      ...(hasUnread ? { unreadCount: wt.unreadCount } : {}),
      lastAttentionSeq: null,
      attentionCount: 0,
    })
  }
  const preliminaryScopes = [...scopesById.values()]

  const forumParentIds = [...new Set(channelRows.flatMap((row) => (
    (row.ordinaryUnread !== false || (attentionByScope.get(row.channelId)?.attentionCount ?? 0) > 0)
      && !row.parentChannelId
      && row.type === "forum"
      ? [row.channelId]
      : []
  )))]
  const unreadChildIds = [...new Set(preliminaryScopes.flatMap((scope) => (
    scope.parentChannelId ? [scope.channelId] : []
  )))]
  const unreadDmIdSet = new Set(dmRows.map((row) => row.channelId))
  const missingQuestionDmIds = [...new Set(assignedQuestionRows.flatMap((row) => (
    readableDmIdSet.has(row.channelId) && !unreadDmIdSet.has(row.channelId) ? [row.channelId] : []
  )))]
  const questionServerChannelIds = [...new Set(assignedQuestionRows.flatMap((row) => (
    readableDmIdSet.has(row.channelId) || groupDmIdSet.has(row.channelId) ? [] : [row.channelId]
  )))]
  const referencedGroupDmIds = [...new Set([
    ...groupDmRows.map((row) => row.channelId),
    ...groupDmThreadRows.map((row) => row.parentChannelId),
    ...mentionScopeRows.flatMap((row) => (
      groupDmIdSet.has(row.channelId)
        ? [row.channelId]
        : row.parentChannelId && groupDmIdSet.has(row.parentChannelId)
          ? [row.parentChannelId]
          : []
    )),
    ...assignedQuestionRows.flatMap((row) => (
      groupDmIdSet.has(row.channelId)
        ? [row.channelId]
        : row.parentChannelId && groupDmIdSet.has(row.parentChannelId)
          ? [row.parentChannelId]
          : []
    )),
  ])]
  const visibleTopLevelServerById = new Map(
    visibleTopLevelChannels.flatMap((ch) => (ch.serverId ? [[ch.id, ch.serverId] as const] : [])),
  )
  const preliminaryChannelOwnerIds = [...new Set([
    ...preliminaryScopes.flatMap((scope) => (
      scope.serverId || scope.parentChannelId ? [scope.channelId] : []
    )),
    ...preliminaryScopes.flatMap((scope) => (
      scope.serverId && scope.parentChannelId ? [scope.parentChannelId] : []
    )),
    ...questionServerChannelIds,
    ...dmRows.map((row) => row.channelId),
    ...missingQuestionDmIds,
  ])]
  const preliminaryServerOwnerIds = [...new Set([
    ...preliminaryScopes.flatMap((scope) => (scope.serverId ? [scope.serverId] : [])),
    ...questionServerChannelIds.flatMap((id) => {
      const serverId = visibleTopLevelServerById.get(id)
      return serverId ? [serverId] : []
    }),
  ])]
  const batchPreliminaryOwners = async () => {
    const statements: BatchItem<"sqlite">[] = []
    let chIdx = -1
    let srvIdx = -1
    if (preliminaryChannelOwnerIds.length > 0) {
      chIdx = statements.length
      statements.push(
        db
          .select(CHANNEL_COLUMNS)
          .from(communityChannel)
          .where(inArray(communityChannel.id, jsonTextSet(db, preliminaryChannelOwnerIds))),
      )
    }
    if (preliminaryServerOwnerIds.length > 0) {
      srvIdx = statements.length
      statements.push(
        db
          .select()
          .from(communityServer)
          .where(inArray(communityServer.id, jsonTextSet(db, preliminaryServerOwnerIds))),
      )
    }
    const results = await runBatchDynamic(db, statements)
    return {
      prefetchedChannelOwners: chIdx >= 0
        ? (results[chIdx] as CommunityChannelRow[])
        : [],
      prefetchedServerOwners: srvIdx >= 0
        ? (results[srvIdx] as Array<typeof communityServer.$inferSelect>)
        : [],
    }
  }
  const [
    allForumOpeners,
    childThreadOpeners,
    extraQuestionDmRows,
    groupDmSummaries,
    preliminaryOwners,
    fallbackReadState,
  ] = await Promise.all([
    listUnreadForumOpeners(db, userId, forumParentIds, {
      limit: limit + 1,
      settings: notificationSettings,
      ...(visibleTopLevelChannels.length > 0
        ? {
            prefetchedForumChannels: visibleTopLevelChannels.map((ch) => ({
              id: ch.id,
              serverId: ch.serverId,
              parentChannelId: ch.parentChannelId,
              type: ch.type,
              archived: ch.archived ?? 0,
            })),
          }
        : {}),
    }),
    listThreadOpenersByChildIds(db, userId, unreadChildIds, { settings: notificationSettings }),
    listReadableDmSummariesByChannelIds(db, userId, missingQuestionDmIds),
    referencedGroupDmIds.length > 0
      ? listGroupDmSummariesByChannelIds(db, referencedGroupDmIds)
      : Promise.resolve([]),
    batchPreliminaryOwners(),
    needsFullReadStateFallback
      ? getAccountReadStateSnapshot(db, userId).then((full) => ({ ...full, mode: "full" as const }))
      : Promise.resolve(undefined),
  ])
  const resolvedReadState = fallbackReadState ?? readState
  const { prefetchedChannelOwners, prefetchedServerOwners } = preliminaryOwners
  const forumOpenersTruncated = allForumOpeners.length > limit
  const displayedForumOpeners = allForumOpeners.slice(0, limit)
  const childThreadOpenerByChildId = new Map(
    childThreadOpeners.map((opener) => [opener.childChannelId, opener]),
  )
  const displayedForumOpenerByChildId = new Map(
    displayedForumOpeners.map((opener) => [opener.childChannelId, opener]),
  )
  const prefetchedChannelOwnerIds = new Set(prefetchedChannelOwners.map((channel) => channel.id))
  const missingInitialChannelOwnerIds = [...new Set([
    ...displayedForumOpeners.map((opener) => opener.childChannelId),
    ...prefetchedChannelOwners.flatMap((channel) => (
      channel.serverId && channel.parentChannelId && !prefetchedChannelOwnerIds.has(channel.parentChannelId)
        ? [channel.parentChannelId]
        : []
    )),
  ])].filter((id) => !prefetchedChannelOwnerIds.has(id))
  const missingChannelOwners = missingInitialChannelOwnerIds.length > 0
    ? await getChannelsByIds(db, missingInitialChannelOwnerIds)
    : []
  const initialChannelOwners = [...prefetchedChannelOwners, ...missingChannelOwners]
  const initialChannelOwnerIds = new Set(initialChannelOwners.map((channel) => channel.id))
  const missingQuestionParentIds = [...new Set(missingChannelOwners.flatMap((channel) => (
    channel.serverId && channel.parentChannelId && !initialChannelOwnerIds.has(channel.parentChannelId)
      ? [channel.parentChannelId]
      : []
  )))]
  const prefetchedServerOwnerIds = new Set(prefetchedServerOwners.map((server) => server.id))
  const initialMissingServerOwnerIds = [...new Set(initialChannelOwners.flatMap((channel) => (
    channel.serverId && !prefetchedServerOwnerIds.has(channel.serverId) ? [channel.serverId] : []
  )))]
  const [extraParentChannels, initialExtraServerOwners] = await Promise.all([
    missingQuestionParentIds.length > 0 ? getChannelsByIds(db, missingQuestionParentIds) : Promise.resolve([]),
    initialMissingServerOwnerIds.length > 0 ? getServersByIds(db, initialMissingServerOwnerIds) : Promise.resolve([]),
  ])
  const channelOwners = [...initialChannelOwners, ...extraParentChannels]
  const includedChannels = channelOwners.flatMap((channel) => {
    const isGroupDmSideThread = !channel.serverId
      && channel.type === "thread"
      && Boolean(channel.parentChannelId)
    if (
      (!channel.serverId && !isGroupDmSideThread)
      || !channel.name
      || channel.type !== "text" && channel.type !== "forum" && channel.type !== "thread"
    ) return []
    const opener = childThreadOpenerByChildId.get(channel.id)
      ?? displayedForumOpenerByChildId.get(channel.id)
    return [{
      id: channel.id,
      serverId: channel.serverId ?? null,
      name: channel.name,
      type: channel.type,
      parentChannelId: channel.parentChannelId ?? null,
      parentMessageId: channel.parentMessageId ?? null,
      creatorId: channel.creatorId ?? null,
      archived: channel.archived === true || channel.archived === 1,
      lastMessageAt: channel.lastMessageAt ?? null,
      ...(opener ? {
        openerSeq: opener.openerSeq,
        openerUnread: "openerUnread" in opener ? opener.openerUnread : true,
      } : {}),
    }]
  })
  const channelOwnerById = new Map(includedChannels.map((channel) => [channel.id, channel]))
  const serverOwnerIds = [...new Set(includedChannels.flatMap((channel) => (
    channel.serverId ? [channel.serverId] : []
  )))]
  const fetchedServerOwnerIds = new Set([
    ...prefetchedServerOwnerIds,
    ...initialExtraServerOwners.map((server) => server.id),
  ])
  const remainingMissingServerOwnerIds = serverOwnerIds.filter((id) => !fetchedServerOwnerIds.has(id))
  const remainingExtraServerOwners = remainingMissingServerOwnerIds.length > 0
    ? await getServersByIds(db, remainingMissingServerOwnerIds)
    : []
  const extraServerOwners = [...initialExtraServerOwners, ...remainingExtraServerOwners]
  const serverOwnerIdSet = new Set(serverOwnerIds)
  const serverOwners = [...prefetchedServerOwners, ...extraServerOwners].filter((server) => (
    serverOwnerIdSet.has(server.id)
  ))
  const includedServers = serverOwners.map((server) => ({
    id: server.id,
    name: server.name,
    discriminator: server.discriminator,
  }))
  const serverOwnerById = new Map(includedServers.map((server) => [server.id, server]))
  const includedDms = [
    ...dmRows.map((row) => ({
      id: row.channelId,
      userId: row.otherUserId,
      name: row.otherUserName,
      discriminator: row.otherUserDiscriminator,
      avatar: row.otherUserImage,
      avatarVersion: row.otherUserAvatarVersion,
      lastMessageAt: row.lastMessageAt,
      lastUnreadSeq: row.lastUnreadSeq,
    })),
    ...extraQuestionDmRows.map((row) => ({
      id: row.channelId,
      userId: row.otherUserId,
      name: row.otherUserName,
      discriminator: row.otherUserDiscriminator,
      avatar: row.otherUserImage,
      avatarVersion: row.otherUserAvatarVersion,
      lastMessageAt: row.lastMessageAt,
      lastUnreadSeq: 0,
    })),
  ]
  const dmOwnerById = new Map(includedDms.map((dm) => [dm.id, dm]))
  const groupUnreadByChannelId = new Map(groupDmRows.map((row) => [row.channelId, row]))
  const includedGroupDms = groupDmSummaries.map((summary) => {
    const unread = groupUnreadByChannelId.get(summary.id)
    return {
      id: summary.id,
      name: summary.channel.name ?? null,
      creatorId: summary.channel.creatorId ?? null,
      memberCount: summary.memberCount,
      memberPreviewIds: summary.memberPreviews.map((member) => member.userId),
      lastMessageAt: unread?.lastMessageAt ?? summary.lastMessageAt ?? summary.createdAt,
      lastUnreadSeq: unread?.lastUnreadSeq ?? 0,
    }
  })
  const groupDmOwnerById = new Map(includedGroupDms.map((group) => [group.id, group]))
  const scopes = preliminaryScopes.filter((scope) => {
    if (scope.kind === "work_thread") {
      return workThreadOwnerById.has(scope.channelId)
    }
    if (!scope.serverId) {
      if (!scope.parentChannelId) {
        return dmOwnerById.has(scope.channelId) || groupDmOwnerById.has(scope.channelId)
      }
      const channel = channelOwnerById.get(scope.channelId)
      const opener = childThreadOpenerByChildId.get(scope.channelId)
      return Boolean(
        channel
        && channel.serverId === null
        && channel.type === "thread"
        && channel.parentChannelId === scope.parentChannelId
        && groupDmOwnerById.has(scope.parentChannelId)
        && opener
        && channel.parentMessageId === opener.openerMessageId,
      )
    }
    const channel = channelOwnerById.get(scope.channelId)
    if (!channel || channel.serverId !== scope.serverId || !serverOwnerById.has(scope.serverId)) {
      return false
    }
    if (!scope.parentChannelId) return channel.parentChannelId === null
    const parent = channelOwnerById.get(scope.parentChannelId)
    const opener = childThreadOpenerByChildId.get(scope.channelId)
    return channel.parentChannelId === scope.parentChannelId
      && parent?.serverId === scope.serverId
      && channel.parentMessageId === opener?.openerMessageId
  })
  const survivingScopeIds = new Set(scopes.map((scope) => scope.scopeId))

  // The aggregate and bounded item reads are independent primary statements.
  // A mention may be created/deleted between them, so fence the composed
  // result against the aggregate-owned scope set before validating the wire
  // snapshot. A reverse race may leave a scope with no item until reconcile,
  // which remains schema-valid and preserves its exact aggregate count.
  const eligibleMentionRows = allMentionRows.filter((row) => (
    Boolean(row.message.channelId && survivingScopeIds.has(row.message.channelId))
  ))
  const displayedMentionRows = eligibleMentionRows.slice(0, limit)
  const exactMentionCount = scopes.reduce(
    (total, scope) => total + scope.attentionCount,
    0,
  )
  const mentionItems: AttentionItem[] = displayedMentionRows.map((row) => ({
    id: `mention:${row.mention.id}`,
    kind: row.mention.kind === "reply" ? "reply" : "mention",
    sourceId: row.mention.id,
    scopeId: row.message.channelId,
    messageId: row.message.id,
    actorUserId: row.author.id,
    createdAt: row.message.createdAt,
  }))
  const forumItems: AttentionItem[] = displayedForumOpeners.flatMap((row) => {
    const scope = scopesById.get(row.forumChannelId)
    const parent = channelOwnerById.get(row.forumChannelId)
    const child = channelOwnerById.get(row.childChannelId)
    if (
      !scope
      || !survivingScopeIds.has(scope.scopeId)
      || parent?.type !== "forum"
      || child?.type !== "thread"
      || child.parentChannelId !== parent.id
      || child.parentMessageId !== row.openerMessageId
    ) return []
    return [{
      id: `forum_post:${row.childChannelId}`,
      kind: "forum_post" as const,
      sourceId: row.childChannelId,
      scopeId: scope.scopeId,
      messageId: row.openerMessageId,
      actorUserId: null,
      childChannelId: row.childChannelId,
      openerSeq: row.openerSeq,
      readTarget: { channelId: row.forumChannelId, seq: row.openerSeq },
      createdAt: row.createdAt,
    }]
  })
  const friendItems: AttentionItem[] = friendRows.map((row) => ({
    id: `friend_request:${row.id}`,
    kind: "friend_request",
    sourceId: row.id,
    scopeId: null,
    messageId: null,
    actorUserId: row.userId,
    createdAt: row.createdAt,
  }))
  const eligibleQuestionRows = assignedQuestionRows.filter((row) => {
    const channel = channelOwnerById.get(row.channelId)
    if (channel) {
      if (channel.serverId && serverOwnerById.has(channel.serverId)) return true
      if (
        channel.serverId === null
        && channel.type === "thread"
        && channel.parentChannelId !== null
        && groupDmOwnerById.has(channel.parentChannelId)
      ) return true
    }
    return dmOwnerById.has(row.channelId) || groupDmOwnerById.has(row.channelId)
  })
  const questionItems: AttentionItem[] = eligibleQuestionRows.map((row) => ({
    id: `question:${row.id}`,
    kind: "question",
    sourceId: row.id,
    scopeId: row.channelId,
    messageId: row.id,
    actorUserId: row.authorId,
    createdAt: row.createdAt,
  }))
  const items = [...mentionItems, ...forumItems, ...questionItems, ...friendItems]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))

  const includedProfiles = new Map<string, IncludedProfile>()
  for (const row of friendRows) {
    includedProfiles.set(row.userId, {
      userId: row.userId,
      name: row.name,
      discriminator: row.discriminator,
      avatar: row.image ?? "",
      avatarVersion: row.avatarVersion,
    })
  }
  for (const row of displayedMentionRows) {
    includedProfiles.set(row.author.id, {
      userId: row.author.id,
      name: row.author.name,
      discriminator: row.author.discriminator,
      avatar: row.author.image,
      avatarVersion: row.author.avatarVersion,
    })
  }
  for (const row of eligibleQuestionRows) {
    includedProfiles.set(row.authorId, {
      userId: row.authorId,
      name: row.authorName,
      discriminator: row.authorDiscriminator,
      avatar: row.authorImage,
      avatarVersion: row.authorAvatarVersion,
    })
  }
  for (const row of [...dmRows, ...extraQuestionDmRows]) {
    includedProfiles.set(row.otherUserId, {
      userId: row.otherUserId,
      name: row.otherUserName,
      discriminator: row.otherUserDiscriminator,
      avatar: row.otherUserImage,
      avatarVersion: row.otherUserAvatarVersion,
    })
  }
  for (const summary of groupDmSummaries) {
    for (const member of summary.memberPreviews) {
      includedProfiles.set(member.userId, {
        userId: member.userId,
        name: member.name,
        discriminator: member.discriminator,
        avatar: member.image,
        avatarVersion: member.avatarVersion,
      })
    }
  }
  const includedMessages = new Map<string, IncludedMessage>(
    displayedMentionRows.map((row): [string, IncludedMessage] => [row.message.id, {
      id: row.message.id,
      channelId: row.message.channelId!,
      type: row.message.type === "system"
        ? "system"
        : row.message.type === DECISION_CARD_MESSAGE_TYPE
          ? "question"
          : "chat",
      authorId: row.author.id,
      authorName: row.author.name,
      seq: row.message.seq,
      createdAt: row.message.createdAt,
      content: row.message.content ?? "",
    }]),
  )
  for (const row of eligibleQuestionRows) {
    if (includedMessages.has(row.id)) continue
    includedMessages.set(row.id, {
      id: row.id,
      channelId: row.channelId,
      type: "question",
      authorId: row.authorId,
      authorName: row.authorName,
      seq: row.seq,
      createdAt: row.createdAt,
      content: row.content ?? "",
    })
  }
  const openerByMessageId = new Map(
    [...childThreadOpeners, ...displayedForumOpeners.map((row) => ({
      parentChannelId: row.forumChannelId,
      openerMessageId: row.openerMessageId,
      title: row.title,
      createdAt: row.createdAt,
      openerSeq: row.openerSeq,
    }))].map((row) => [row.openerMessageId, row]),
  )
  for (const row of openerByMessageId.values()) {
    if (includedMessages.has(row.openerMessageId)) continue
    includedMessages.set(row.openerMessageId, {
      id: row.openerMessageId,
      channelId: row.parentChannelId,
      type: "chat",
      seq: row.openerSeq,
      createdAt: row.createdAt,
      content: row.title,
    })
  }

  const prefetchedMessages = buildPrefetchedMessages(displayedMentionRows, eligibleQuestionRows)
  const viewerServerIds = notificationSettings.viewerServerIds

  const prefetchedChannels: CommunityChannelRow[] = [
    ...new Map(
      [
        ...channelOwners,
        ...groupDmSummaries.map((summary) => summary.channel as CommunityChannelRow),
        ...workThreadChannels,
      ].map((channel) => [channel.id, channel]),
    ).values(),
  ]

  return {
    projection: {
      scopes,
      items,
      limit,
      truncated: exactMentionCount > limit || forumOpenersTruncated,
      todosTruncated: hasMoreTodos,
      included: {
        servers: includedServers,
        channels: includedChannels,
        dms: includedDms,
        ...(includedGroupDms.length > 0 ? { groupDms: includedGroupDms } : {}),
        ...(includedWorkThreads.length > 0 ? { workThreads: includedWorkThreads } : {}),
        profiles: [...includedProfiles.values()],
        messages: [...includedMessages.values()],
      },
    },
    prefetchedChannels,
    ...(prefetchedMessages.length > 0 ? { prefetchedMessages } : {}),
    ...(viewerServerIds ? { viewerServerIds } : {}),
    ...(resolvedReadState ? { readState: resolvedReadState } : {}),
  }
}

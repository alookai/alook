import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type {
  AccountAttentionProjection,
  AttentionItem,
  AttentionScope,
} from "../../../community/attention";
import {
  DECISION_CARD_MESSAGE_TYPE,
  isAssignedDecisionCardForUser,
} from "../../../community/decision-card";
import type { Database } from "../..";
import { createBatchPlan } from "../../batch";
import { communityChannel } from "../../community-schema";
import { addAccountDiscoverySlots } from "../../../community/kernel/discovery";
import type { CommunityChannelRow } from "./channel";
import { listGroupDmSummariesByChannelIds } from "./group-dm";
import {
  addUnreadForumOpenersSlots,
  buildThreadOpenersByChildIdsQuery,
  listPendingQuestionMessages,
  mapThreadOpenerRows,
  type PendingQuestionRow,
  type UnreadForumChannelMeta,
} from "./inbox";
import {
  addUnreadBucketSlots,
  buildChannelsByIdsQuery,
  buildHomeUnreadQuery,
  buildServerUnreadQuery,
  mapHomeUnreadRows,
  mapServerUnreadRows,
  partitionBuckets,
  partitionHomeChannelsByLevel,
} from "./inbox-unread-helpers";
import {
  buildUnreadMentionsBatchQuery,
  buildUnreadMentionScopesAnchorScopedQuery,
  deriveMentionScopesFromRows,
  filterUnreadMentionScopes,
  mapUnreadMentionBatchRow,
} from "./mention";
import {
  hasSuppressedNotificationSetting,
  notificationLevelAllowsMentions,
  resolveEffectiveNotificationLevel,
} from "./notification-eligibility";
import {
  accountReadStateDeltaRowsBuilder,
  accountReadStateRevisionBuilder,
  accountReadStateRevisionMetaBuilder,
  accountReadStateRowsBuilder,
  resolveDeltaReadStateOrNull,
  type AccountReadState,
  type AccountReadStateSnapshot,
} from "./read-state";
import { getServersByIds } from "./server";
import {
  buildAttentionWorkThreadsQuery,
  mapAttentionWorkThreadRows,
} from "./work-thread-attention";

export const DEFAULT_ATTENTION_ITEM_LIMIT = 100;
export const MAX_ATTENTION_ITEM_LIMIT = 200;
export const MAX_ATTENTION_TODO_LIMIT = 50;

export type AccountAttentionProjectionWithChannels = {
  projection: AccountAttentionProjection;
  prefetchedChannels: CommunityChannelRow[];
  accessMemberships?: Array<{
    channelId: string;
    userId: string;
    relation: "access";
    source: string;
  }>;
  viewerServerIds?: string[];
  readState?: AccountReadStateSnapshot;
};

export async function getAccountAttentionProjection(
  db: Database,
  userId: string,
  requestedLimit = DEFAULT_ATTENTION_ITEM_LIMIT,
): Promise<AccountAttentionProjection> {
  return (await getAccountAttentionProjectionWithChannels(db, userId, requestedLimit)).projection;
}

export async function getAccountAttentionProjectionWithChannels(
  db: Database,
  userId: string,
  requestedLimit = DEFAULT_ATTENTION_ITEM_LIMIT,
  opts?: { includeReadState?: boolean; sinceReadRevision?: number },
): Promise<AccountAttentionProjectionWithChannels> {
  const limit = Math.max(1, Math.min(requestedLimit, MAX_ATTENTION_ITEM_LIMIT));
  const todoLimit = Math.min(limit, MAX_ATTENTION_TODO_LIMIT);
  const includeReadState = opts?.includeReadState === true;
  const sinceReadRevision =
    includeReadState
    && opts?.sinceReadRevision !== undefined
    && Number.isSafeInteger(opts.sinceReadRevision)
    && opts.sinceReadRevision >= 0
      ? opts.sinceReadRevision
      : undefined;

  const w2 = createBatchPlan();
  const readDiscovery = addAccountDiscoverySlots(w2, db, userId, { includeFriendships: true });
  const wtSlot = w2.add(buildAttentionWorkThreadsQuery(db, userId));
  const mentionSlot = w2.add(buildUnreadMentionsBatchQuery(db, userId, limit + 1));
  const questionSlot = w2.add(
    listPendingQuestionMessages(db, userId, [], [], {
      limit: todoLimit + 1,
      unscoped: true,
      asBatchItem: true,
    })! as unknown as BatchItem<"sqlite"> & PromiseLike<PendingQuestionRow[]>,
  );
  const readMetaSlot = w2.addIf(
    includeReadState && sinceReadRevision !== undefined,
    () => accountReadStateRevisionMetaBuilder(db, userId),
  );
  const readDeltaSlot = w2.addIf(
    includeReadState && sinceReadRevision !== undefined,
    () => accountReadStateDeltaRowsBuilder(db, userId, sinceReadRevision!),
  );
  const readRevSlot = w2.addIf(
    includeReadState && sinceReadRevision === undefined,
    () => accountReadStateRevisionBuilder(db, userId),
  );
  const readFullSlot = w2.addIf(
    includeReadState && sinceReadRevision === undefined,
    () => accountReadStateRowsBuilder(db, userId),
  );

  const r2 = await w2.execute(db);
  const { rawFriendships, discovery } = readDiscovery(r2);
  const { visibleTopLevelChannels, notificationSettings } = discovery;
  const readableDmIdSet = new Set(discovery.dmChannelIds);
  const groupDmIdSet = new Set(discovery.groupDmChannelIds);
  const friendRows = rawFriendships
    .flatMap((r) =>
      r.status === "pending"
      && r.reqName !== null
      && r.reqDiscriminator !== null
      && r.reqAvatarVersion !== null
        ? [
            {
              id: r.id,
              userId: r.requesterId,
              name: r.reqName,
              discriminator: r.reqDiscriminator,
              image: r.reqImage,
              avatarVersion: r.reqAvatarVersion,
              createdAt: r.createdAt,
            },
          ]
        : [],
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));

  let resolvedReadState: AccountReadStateSnapshot | undefined;
  let needsFullReadStateFallback = false;
  if (includeReadState) {
    if (sinceReadRevision !== undefined) {
      const delta = resolveDeltaReadStateOrNull(
        r2.get(readMetaSlot) as Array<{ revision: number; fullSyncRevision: number }>,
        r2.get(readDeltaSlot) as AccountReadState[],
        sinceReadRevision,
      );
      if (delta) resolvedReadState = delta;
      else needsFullReadStateFallback = true;
    } else {
      const revRows = r2.get(readRevSlot) as Array<{ revision: number }>;
      resolvedReadState = {
        revision: revRows[0]?.revision ?? 0,
        readStates: r2.get(readFullSlot) as AccountReadState[],
      };
    }
  }

  const mentionAnchorIds = [
    ...new Set([...visibleTopLevelChannels.map((c) => c.id), ...discovery.groupDmChannelIds]),
  ];
  const mentionAnchorSet = new Set(mentionAnchorIds);
  const questionAnchorSet = new Set([...mentionAnchorIds, ...discovery.dmChannelIds]);
  const rawMentionBatch = r2.get(mentionSlot);
  const mentionsTruncatedRaw = rawMentionBatch.length > limit;
  const mappedMentions = rawMentionBatch
    .filter(
      (row) =>
        mentionAnchorSet.has(row.channelParentChannelId ?? row.msgChannelId)
        && notificationLevelAllowsMentions(
          resolveEffectiveNotificationLevel(notificationSettings, {
            id: row.msgChannelId,
            serverId: row.channelServerId,
            parentChannelId: row.channelParentChannelId,
          }),
        ),
    )
    .map(mapUnreadMentionBatchRow);
  const rawQuestionsBatch = r2.get(questionSlot) as PendingQuestionRow[];
  const filteredQuestions = rawQuestionsBatch.filter((row) =>
    questionAnchorSet.has(row.parentChannelId ?? row.channelId),
  );
  const questionsNeedRescope =
    rawQuestionsBatch.length > todoLimit && filteredQuestions.length <= todoLimit;

  const topLevelById = new Map(visibleTopLevelChannels.map((ch) => [ch.id, ch]));
  const serverBuckets = partitionBuckets([
    ...discovery.candidateTopLevelIds.flatMap((id) => {
      const ch = topLevelById.get(id);
      return ch ? [{ id, level: resolveEffectiveNotificationLevel(notificationSettings, ch) }] : [];
    }),
    ...discovery.candidateServerThreads.map((ch) => ({
      id: ch.id,
      level: resolveEffectiveNotificationLevel(notificationSettings, ch),
    })),
  ]);
  const directThreadParentById = new Map<string, string>();
  const directThreadBuckets = partitionBuckets(
    [...discovery.candidateGroupDmThreads, ...(discovery.candidateDmThreads ?? [])].flatMap((ch) => {
      if (!ch.parentChannelId) return [];
      directThreadParentById.set(ch.id, ch.parentChannelId);
      return [{ id: ch.id, level: resolveEffectiveNotificationLevel(notificationSettings, ch) }];
    }),
  );
  const candidateThreadIds = [
    ...discovery.candidateServerThreads.map((c) => c.id),
    ...discovery.candidateGroupDmThreads.map((c) => c.id),
    ...(discovery.candidateDmThreads ?? []).map((c) => c.id),
  ];

  const w3 = createBatchPlan();
  const readServerUnread = addUnreadBucketSlots(
    w3,
    serverBuckets,
    (ids, mode) =>
      buildServerUnreadQuery(db, userId, ids, mode, {
        skipAttentionStats: true,
        skipServerName: true,
      }),
    mapServerUnreadRows,
  );
  const readDmUnread = addUnreadBucketSlots(
    w3,
    partitionHomeChannelsByLevel(discovery.candidateDmIds, notificationSettings, true),
    (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
    mapHomeUnreadRows,
  );
  const readGroupDmUnread = addUnreadBucketSlots(
    w3,
    partitionHomeChannelsByLevel(discovery.candidateGroupDmIds, notificationSettings, true),
    (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
    mapHomeUnreadRows,
  );
  const readDirectThreadUnread = addUnreadBucketSlots(
    w3,
    directThreadBuckets,
    (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode, { unarchivedOnly: true }),
    mapHomeUnreadRows,
  );
  const mentionScopeSlot = w3.addIf(
    mentionsTruncatedRaw && mentionAnchorIds.length > 0,
    () => buildUnreadMentionScopesAnchorScopedQuery(db, userId, mentionAnchorIds),
    [],
  );
  const rescopedQuestionSlot = w3.addIf(
    questionsNeedRescope && questionAnchorSet.size > 0,
    () =>
      listPendingQuestionMessages(db, userId, mentionAnchorIds, discovery.dmChannelIds, {
        limit: todoLimit + 1,
        anchorScoped: true,
        asBatchItem: true,
      })! as unknown as BatchItem<"sqlite"> & PromiseLike<PendingQuestionRow[]>,
    [] as PendingQuestionRow[],
  );
  const threadOpenerSlot = w3.addIf(
    candidateThreadIds.length > 0,
    () => buildThreadOpenersByChildIdsQuery(db, userId, candidateThreadIds),
    [],
  );
  const needsMentionRescope =
    mentionsTruncatedRaw && mappedMentions.length <= limit && mentionAnchorIds.length > 0;
  const suppressMutedMentions =
    needsMentionRescope && hasSuppressedNotificationSetting(notificationSettings);
  const rescopedMentionsSlot = w3.addIf(
    needsMentionRescope,
    () =>
      buildUnreadMentionsBatchQuery(
        db,
        userId,
        limit + 1,
        [
          sql`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id}) IN (
            SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(mentionAnchorIds)})
          )`,
        ],
        suppressMutedMentions,
      ),
    [],
  );
  const fullReadStateSlot = w3.addIf(needsFullReadStateFallback, () =>
    accountReadStateRowsBuilder(db, userId),
  );
  const fullReadRevSlot = w3.addIf(needsFullReadStateFallback, () =>
    accountReadStateRevisionBuilder(db, userId),
  );

  const r3 = w3.size > 0 ? await w3.execute(db) : null;

  const channelRows = r3 ? readServerUnread(r3) : [];
  const dmRows = (r3 ? readDmUnread(r3) : []).flatMap((r) => {
    const peer = discovery.dmPeerByChannelId.get(r.channelId);
    return peer ? [{ ...peer, ...r }] : [];
  });
  const groupDmRows = r3 ? readGroupDmUnread(r3) : [];
  const directThreadRows = (r3 ? readDirectThreadUnread(r3) : []).flatMap((r) => {
    const parentChannelId = directThreadParentById.get(r.channelId);
    return parentChannelId ? [{ ...r, parentChannelId }] : [];
  });
  const groupDmThreadRows = directThreadRows.filter((r) => groupDmIdSet.has(r.parentChannelId));
  const dmThreadRows = directThreadRows.filter((r) => readableDmIdSet.has(r.parentChannelId));
  const rescopedMentions =
    needsMentionRescope && r3
      ? (() => {
          const rows = r3.get(rescopedMentionsSlot).map(mapUnreadMentionBatchRow);
          return suppressMutedMentions
            ? rows.filter((row) =>
                notificationLevelAllowsMentions(
                  resolveEffectiveNotificationLevel(notificationSettings, {
                    id: row.message.channelId,
                    serverId: row.channelServerId,
                    parentChannelId: row.channelParentChannelId,
                  }),
                ),
              )
            : rows;
        })()
      : null;
  const allMentionRows = rescopedMentions ?? mappedMentions;
  const mentionScopeRows = mentionsTruncatedRaw
    ? filterUnreadMentionScopes(r3 ? r3.get(mentionScopeSlot) : [], notificationSettings)
    : deriveMentionScopesFromRows(mappedMentions);
  const rawPendingQuestionRows = questionsNeedRescope
    ? r3
      ? r3.get(rescopedQuestionSlot)
      : []
    : filteredQuestions;
  const preloadedThreadOpeners =
    r3 && candidateThreadIds.length > 0
      ? mapThreadOpenerRows(r3.get(threadOpenerSlot), notificationSettings)
      : [];
  if (needsFullReadStateFallback && r3) {
    const revRows = r3.get(fullReadRevSlot) as Array<{ revision: number }>;
    resolvedReadState = {
      mode: "full",
      revision: revRows[0]?.revision ?? 0,
      readStates: r3.get(fullReadStateSlot) as AccountReadState[],
    };
  }

  const { workThreads: includedWorkThreads, channels: workThreadChannels } =
    mapAttentionWorkThreadRows(r2.get(wtSlot));
  const allAssignedQuestions = rawPendingQuestionRows.filter((row) =>
    isAssignedDecisionCardForUser(row.embeds, userId, readableDmIdSet.has(row.channelId)),
  );
  const hasMoreTodos = allAssignedQuestions.length > todoLimit;
  const assignedQuestions = allAssignedQuestions.slice(0, todoLimit);

  const attentionByScope = new Map(mentionScopeRows.map((row) => [row.channelId, row]));
  const scopesById = new Map<string, AttentionScope>();
  const addScope = (
    channelId: string,
    serverId: string | null,
    parentChannelId: string | null,
    lastUnreadSeq: number,
    unreadCount: number,
    ordinaryUnread: boolean,
    withAtt: boolean,
  ) => {
    const att = withAtt ? attentionByScope.get(channelId) : undefined;
    scopesById.set(channelId, {
      scopeId: channelId,
      channelId,
      serverId,
      parentChannelId,
      ordinaryUnread,
      passiveUnread: true,
      lastUnreadSeq: Math.max(lastUnreadSeq, att?.lastAttentionSeq ?? 0),
      ...(ordinaryUnread ? { unreadCount } : {}),
      lastAttentionSeq: att?.lastAttentionSeq ?? null,
      attentionCount: att?.attentionCount ?? 0,
    });
  };
  for (const r of channelRows) {
    addScope(r.channelId, r.serverId, r.parentChannelId, r.lastUnreadSeq, r.unreadCount, r.ordinaryUnread !== false, true);
  }
  for (const r of dmRows) {
    addScope(r.channelId, null, null, r.lastUnreadSeq, r.unreadCount, r.ordinaryUnread !== false, false);
  }
  for (const r of groupDmRows) {
    addScope(r.channelId, null, null, r.lastUnreadSeq, r.unreadCount, r.ordinaryUnread !== false, true);
  }
  for (const r of groupDmThreadRows) {
    addScope(r.channelId, null, r.parentChannelId, r.lastUnreadSeq, r.unreadCount, r.ordinaryUnread !== false, true);
  }
  for (const r of dmThreadRows) {
    addScope(r.channelId, null, r.parentChannelId, r.lastUnreadSeq, r.unreadCount, r.ordinaryUnread !== false, false);
  }
  for (const r of mentionScopeRows) {
    if (!scopesById.has(r.channelId)) {
      scopesById.set(r.channelId, {
        scopeId: r.channelId,
        channelId: r.channelId,
        serverId: r.serverId,
        parentChannelId: r.parentChannelId,
        ordinaryUnread: false,
        lastUnreadSeq: r.lastAttentionSeq,
        lastAttentionSeq: r.lastAttentionSeq,
        attentionCount: r.attentionCount,
      });
    }
  }
  for (const wt of includedWorkThreads) {
    const hasUnread = wt.unreadCount > 0;
    scopesById.set(wt.channelId, {
      scopeId: wt.channelId,
      channelId: wt.channelId,
      kind: "work_thread",
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: hasUnread,
      ...(hasUnread ? { passiveUnread: true, unreadCount: wt.unreadCount } : {}),
      ...(wt.status === "waiting_input" ? { needsInput: true } : {}),
      lastUnreadSeq: wt.lastUnreadSeq,
      lastAttentionSeq: null,
      attentionCount: 0,
    });
  }
  const preliminaryScopes = [...scopesById.values()];

  const forumMetaMap = new Map<string, UnreadForumChannelMeta>();
  for (const r of channelRows) {
    if (
      (r.ordinaryUnread !== false || (attentionByScope.get(r.channelId)?.attentionCount ?? 0) > 0)
      && !r.parentChannelId
      && r.type === "forum"
      && !forumMetaMap.has(r.channelId)
    ) {
      const ch = topLevelById.get(r.channelId);
      forumMetaMap.set(r.channelId, {
        id: r.channelId,
        serverId: ch ? ch.serverId : r.serverId,
        parentChannelId: ch ? ch.parentChannelId : r.parentChannelId,
        type: ch ? ch.type : r.type,
        archived: ch ? (ch.archived ?? 0) : 0,
      });
    }
  }
  const forumMeta = [...forumMetaMap.values()];
  const preloadedOpenerSet = new Set(preloadedThreadOpeners.map((o) => o.childChannelId));
  const missingOpenerChildIds = [
    ...new Set(preliminaryScopes.flatMap((s) => (s.parentChannelId ? [s.channelId] : []))),
  ].filter((id) => !preloadedOpenerSet.has(id));
  const unreadDmIdSet = new Set(dmRows.map((r) => r.channelId));
  const extraIncludedDmRows = [
    ...new Set([
      ...dmThreadRows.map((r) => r.parentChannelId),
      ...assignedQuestions.flatMap((r) => {
        const dmId = readableDmIdSet.has(r.channelId)
          ? r.channelId
          : r.parentChannelId && readableDmIdSet.has(r.parentChannelId)
            ? r.parentChannelId
            : null;
        return dmId ? [dmId] : [];
      }),
    ]),
  ]
    .filter((id) => !unreadDmIdSet.has(id))
    .flatMap((id) => {
      const peer = discovery.dmPeerByChannelId.get(id);
      return peer ? [peer] : [];
    });
  const questionServerChannelIds = [
    ...new Set(
      assignedQuestions.flatMap((r) =>
        readableDmIdSet.has(r.channelId) || groupDmIdSet.has(r.channelId) ? [] : [r.channelId],
      ),
    ),
  ];
  const referencedGroupDmIds = [
    ...new Set([
      ...groupDmRows.map((r) => r.channelId),
      ...groupDmThreadRows.map((r) => r.parentChannelId),
      ...[...mentionScopeRows, ...assignedQuestions].flatMap((r) => {
        if (groupDmIdSet.has(r.channelId)) return [r.channelId];
        if (r.parentChannelId && groupDmIdSet.has(r.parentChannelId)) return [r.parentChannelId];
        return [];
      }),
    ]),
  ];
  const preliminaryChannelIds = [
    ...new Set([
      ...preliminaryScopes.flatMap((s) => (s.serverId || s.parentChannelId ? [s.channelId] : [])),
      ...preliminaryScopes.flatMap((s) =>
        s.serverId && s.parentChannelId ? [s.parentChannelId] : [],
      ),
      ...questionServerChannelIds,
      ...dmRows.map((r) => r.channelId),
      ...extraIncludedDmRows.map((r) => r.channelId),
    ]),
  ];
  const uncachedChannelIds = preliminaryChannelIds.filter((id) => !discovery.channelById.has(id));

  const w4 = createBatchPlan();
  const readForumOpeners =
    forumMeta.length > 0
      ? addUnreadForumOpenersSlots(w4, db, userId, forumMeta, notificationSettings, {
          limit: limit + 1,
          includeChildChannel: true,
        })
      : () => [];
  const missingOpenerSlot = w4.addIf(
    missingOpenerChildIds.length > 0,
    () => buildThreadOpenersByChildIdsQuery(db, userId, missingOpenerChildIds),
    [],
  );
  const readGroupDmSummaries =
    referencedGroupDmIds.length > 0
      ? listGroupDmSummariesByChannelIds(db, referencedGroupDmIds, {
          plan: w4,
          prefetchedChannels: discovery.channelById,
        })
      : () => [];
  const fetchedChannelsSlot = w4.addIf(
    uncachedChannelIds.length > 0,
    () => buildChannelsByIdsQuery(db, uncachedChannelIds),
    [] as CommunityChannelRow[],
  );
  const r4 = w4.size > 0 ? await w4.execute(db) : null;

  const allForumOpeners = r4 ? readForumOpeners(r4) : [];
  const fetchedThreadOpeners =
    r4 && missingOpenerChildIds.length > 0
      ? mapThreadOpenerRows(r4.get(missingOpenerSlot), notificationSettings)
      : [];
  const groupDmSummaries = r4 ? readGroupDmSummaries(r4) : [];
  const fetchedChannels = r4 ? r4.get(fetchedChannelsSlot) : [];

  const childThreadOpeners = [...preloadedThreadOpeners, ...fetchedThreadOpeners];
  const forumOpenersTruncated = allForumOpeners.length > limit;
  const displayedForumOpeners = allForumOpeners.slice(0, limit);

  const channelOwnerMap = new Map<string, CommunityChannelRow>();
  for (const id of preliminaryChannelIds) {
    const c = discovery.channelById.get(id);
    if (c) channelOwnerMap.set(c.id, c);
  }
  for (const c of fetchedChannels) channelOwnerMap.set(c.id, c);
  for (const op of displayedForumOpeners) {
    if (op.childChannel) channelOwnerMap.set(op.childChannel.id, op.childChannel);
  }
  const missingChIds = [
    ...new Set([
      ...displayedForumOpeners.map((op) => op.childChannelId),
      ...[...channelOwnerMap.values()].flatMap((ch) =>
        ch.serverId && ch.parentChannelId ? [ch.parentChannelId] : [],
      ),
    ]),
  ].filter((id) => {
    const cached = !channelOwnerMap.has(id) ? discovery.channelById.get(id) : undefined;
    if (cached) channelOwnerMap.set(cached.id, cached);
    return !channelOwnerMap.has(id);
  });
  if (missingChIds.length > 0) {
    for (const ch of await buildChannelsByIdsQuery(db, missingChIds)) channelOwnerMap.set(ch.id, ch);
  }

  const channelOwners = [...channelOwnerMap.values()];
  const serverOwnerIds = [
    ...new Set(channelOwners.flatMap((ch) => (ch.serverId ? [ch.serverId] : []))),
  ];
  const uncachedSrvIds = serverOwnerIds.filter((id) => !discovery.serverSummaryById.has(id));
  const serverOwnerMap = new Map(discovery.serverSummaryById);
  if (uncachedSrvIds.length > 0) {
    for (const s of await getServersByIds(db, uncachedSrvIds)) serverOwnerMap.set(s.id, s);
  }
  const includedServers = serverOwnerIds.flatMap((id) => {
    const s = serverOwnerMap.get(id);
    return s ? [{ id: s.id, name: s.name, discriminator: s.discriminator }] : [];
  });

  const workThreadOwnerById = new Map(includedWorkThreads.map((wt) => [wt.channelId, wt]));
  const childOpenerById = new Map(childThreadOpeners.map((o) => [o.childChannelId, o]));
  const forumOpenerById = new Map(displayedForumOpeners.map((o) => [o.childChannelId, o]));
  const includedChannels = channelOwners.flatMap((ch) => {
    const isGdmThread = !ch.serverId && ch.type === "thread" && Boolean(ch.parentChannelId);
    if (
      (!ch.serverId && !isGdmThread)
      || !ch.name
      || (ch.type !== "text" && ch.type !== "forum" && ch.type !== "thread")
    ) {
      return [];
    }
    const opener = childOpenerById.get(ch.id) ?? forumOpenerById.get(ch.id);
    return [
      {
        id: ch.id,
        serverId: ch.serverId ?? null,
        name: ch.name,
        type: ch.type,
        parentChannelId: ch.parentChannelId ?? null,
        parentMessageId: ch.parentMessageId ?? null,
        creatorId: ch.creatorId ?? null,
        archived: ch.archived === true || ch.archived === 1,
        lastMessageAt: ch.lastMessageAt ?? null,
        ...(opener
          ? {
              openerSeq: opener.openerSeq,
              openerUnread: "openerUnread" in opener ? opener.openerUnread : true,
            }
          : {}),
      },
    ];
  });
  const channelOwnerById = new Map(includedChannels.map((c) => [c.id, c]));
  const serverOwnerById = new Map(includedServers.map((s) => [s.id, s]));
  const toIncludedDm = (
    r: {
      channelId: string;
      otherUserId: string;
      otherUserName: string;
      otherUserDiscriminator: string;
      otherUserImage: string | null;
      otherUserAvatarVersion: number;
      lastMessageAt: string;
    },
    lastUnreadSeq: number,
  ) => ({
    id: r.channelId,
    userId: r.otherUserId,
    name: r.otherUserName,
    discriminator: r.otherUserDiscriminator,
    avatar: r.otherUserImage,
    avatarVersion: r.otherUserAvatarVersion,
    lastMessageAt: r.lastMessageAt,
    lastUnreadSeq,
  });
  const includedDms = [
    ...dmRows.map((r) => toIncludedDm(r, r.lastUnreadSeq)),
    ...extraIncludedDmRows.map((r) => toIncludedDm(r, 0)),
  ];
  const dmOwnerById = new Map(includedDms.map((d) => [d.id, d]));
  const groupUnreadById = new Map(groupDmRows.map((r) => [r.channelId, r]));
  const includedGroupDms = groupDmSummaries.map((s) => {
    const u = groupUnreadById.get(s.id);
    return {
      id: s.id,
      name: s.channel.name ?? null,
      creatorId: s.channel.creatorId ?? null,
      memberCount: s.memberCount,
      memberPreviewIds: s.memberPreviews.map((m) => m.userId),
      lastMessageAt: u?.lastMessageAt ?? s.lastMessageAt ?? s.createdAt,
      lastUnreadSeq: u?.lastUnreadSeq ?? 0,
    };
  });
  const groupDmOwnerById = new Map(includedGroupDms.map((g) => [g.id, g]));

  const hasChannelOwner = (channelId: string) => {
    const ch = channelOwnerById.get(channelId);
    return Boolean(
      ch
        && (
          (ch.serverId && serverOwnerById.has(ch.serverId))
          || (
            ch.serverId === null
            && ch.type === "thread"
            && ch.parentChannelId !== null
            && (groupDmOwnerById.has(ch.parentChannelId) || dmOwnerById.has(ch.parentChannelId))
          )
        ),
    );
  };
  const scopes = preliminaryScopes.filter((scope) => {
    if (scope.kind === "work_thread") return workThreadOwnerById.has(scope.channelId);
    if (!scope.serverId && !scope.parentChannelId) {
      return dmOwnerById.has(scope.channelId) || groupDmOwnerById.has(scope.channelId);
    }
    const ch = channelOwnerById.get(scope.channelId);
    if (!ch || !hasChannelOwner(scope.channelId) || ch.serverId !== scope.serverId) return false;
    if (!scope.parentChannelId) return ch.parentChannelId === null;
    const op = childOpenerById.get(scope.channelId);
    const parentOk = !scope.serverId || channelOwnerById.get(scope.parentChannelId)?.serverId === scope.serverId;
    return ch.parentChannelId === scope.parentChannelId && parentOk && ch.parentMessageId === op?.openerMessageId;
  });

  const survivingScopeIds = new Set(scopes.map((s) => s.scopeId));
  const displayedMentions = allMentionRows
    .filter((r) => Boolean(r.message.channelId && survivingScopeIds.has(r.message.channelId)))
    .slice(0, limit);
  const exactMentionCount = scopes.reduce((t, s) => t + s.attentionCount, 0);
  const eligibleQuestions = assignedQuestions.filter(
    (r) => hasChannelOwner(r.channelId) || dmOwnerById.has(r.channelId) || groupDmOwnerById.has(r.channelId),
  );

  const items: AttentionItem[] = [
    ...displayedMentions.map(
      (r): AttentionItem => ({
        id: `mention:${r.mention.id}`,
        kind: r.mention.kind === "reply" ? "reply" : "mention",
        sourceId: r.mention.id,
        scopeId: r.message.channelId,
        messageId: r.message.id,
        actorUserId: r.author.id,
        createdAt: r.message.createdAt,
      }),
    ),
    ...displayedForumOpeners.flatMap((r): AttentionItem[] => {
      const scope = scopesById.get(r.forumChannelId);
      const parent = channelOwnerById.get(r.forumChannelId);
      const child = channelOwnerById.get(r.childChannelId);
      if (
        !scope
        || !survivingScopeIds.has(scope.scopeId)
        || parent?.type !== "forum"
        || child?.type !== "thread"
        || child.parentChannelId !== parent.id
        || child.parentMessageId !== r.openerMessageId
      ) {
        return [];
      }
      return [
        {
          id: `forum_post:${r.childChannelId}`,
          kind: "forum_post",
          sourceId: r.childChannelId,
          scopeId: scope.scopeId,
          messageId: r.openerMessageId,
          actorUserId: null,
          childChannelId: r.childChannelId,
          openerSeq: r.openerSeq,
          readTarget: { channelId: r.forumChannelId, seq: r.openerSeq },
          createdAt: r.createdAt,
        },
      ];
    }),
    ...eligibleQuestions.map(
      (r): AttentionItem => ({
        id: `question:${r.id}`,
        kind: "question",
        sourceId: r.id,
        scopeId: r.channelId,
        messageId: r.id,
        actorUserId: r.authorId,
        createdAt: r.createdAt,
      }),
    ),
    ...friendRows.map(
      (r): AttentionItem => ({
        id: `friend_request:${r.id}`,
        kind: "friend_request",
        sourceId: r.id,
        scopeId: null,
        messageId: null,
        actorUserId: r.userId,
        createdAt: r.createdAt,
      }),
    ),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));

  const includedProfiles = new Map<
    string,
    AccountAttentionProjection["included"]["profiles"][number]
  >();
  const addProfile = (
    userId: string,
    name: string,
    discriminator: string,
    avatar: string | null,
    avatarVersion: number,
  ) => includedProfiles.set(userId, { userId, name, discriminator, avatar, avatarVersion });
  for (const r of friendRows) {
    addProfile(r.userId, r.name, r.discriminator, r.image ?? "", r.avatarVersion);
  }
  for (const r of displayedMentions) {
    addProfile(r.author.id, r.author.name, r.author.discriminator, r.author.image, r.author.avatarVersion);
  }
  for (const r of eligibleQuestions) {
    addProfile(r.authorId, r.authorName, r.authorDiscriminator, r.authorImage, r.authorAvatarVersion);
  }
  for (const r of [...dmRows, ...extraIncludedDmRows]) {
    addProfile(r.otherUserId, r.otherUserName, r.otherUserDiscriminator, r.otherUserImage, r.otherUserAvatarVersion);
  }
  for (const s of groupDmSummaries) {
    for (const m of s.memberPreviews) {
      addProfile(m.userId, m.name, m.discriminator, m.image, m.avatarVersion);
    }
  }

  const includedMessages = new Map<
    string,
    AccountAttentionProjection["included"]["messages"][number]
  >();
  const addMsg = (m: AccountAttentionProjection["included"]["messages"][number]) => {
    if (!includedMessages.has(m.id)) includedMessages.set(m.id, m);
  };
  for (const r of displayedMentions) {
    addMsg({
      id: r.message.id,
      channelId: r.message.channelId!,
      type:
        r.message.type === "system"
          ? "system"
          : r.message.type === DECISION_CARD_MESSAGE_TYPE
            ? "question"
            : "chat",
      authorId: r.author.id,
      authorName: r.author.name,
      seq: r.message.seq,
      createdAt: r.message.createdAt,
      content: r.message.content ?? "",
    });
  }
  for (const r of eligibleQuestions) {
    addMsg({
      id: r.id,
      channelId: r.channelId,
      type: "question",
      authorId: r.authorId,
      authorName: r.authorName,
      seq: r.seq,
      createdAt: r.createdAt,
      content: r.content ?? "",
    });
  }
  for (const r of [
    ...childThreadOpeners,
    ...displayedForumOpeners.map((o) => ({
      parentChannelId: o.forumChannelId,
      openerMessageId: o.openerMessageId,
      title: o.title,
      createdAt: o.createdAt,
      openerSeq: o.openerSeq,
    })),
  ]) {
    addMsg({
      id: r.openerMessageId,
      channelId: r.parentChannelId,
      type: "chat",
      seq: r.openerSeq,
      createdAt: r.createdAt,
      content: r.title,
    });
  }

  const prefetchedChannels: CommunityChannelRow[] = [
    ...new Map(
      [
        ...channelOwners,
        ...groupDmSummaries.map((s) => s.channel as CommunityChannelRow),
        ...workThreadChannels,
      ].map((ch) => [ch.id, ch]),
    ).values(),
  ];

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
    accessMemberships: discovery.accessMemberships,
    ...(notificationSettings.viewerServerIds
      ? { viewerServerIds: notificationSettings.viewerServerIds }
      : {}),
    ...(resolvedReadState ? { readState: resolvedReadState } : {}),
  };
}

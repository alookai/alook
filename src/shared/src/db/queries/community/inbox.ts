import {
  aliasedTable,
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { chunk } from "../chunk";
import { jsonTextSet } from "../json-set";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityQuestionTodo,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, type BatchPlan, type BatchPlanResults } from "../../batch";
import type { CommunityChannelRow, VisibleTopLevelChannel } from "./channel";
import { listParticipatingThreadIds } from "./thread";
import { DECISION_CARD_MESSAGE_TYPE } from "../../../community/decision-card";
import type { NotificationLevelValue } from "../../../constants/community";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import {
  addUnreadBucketSlots,
  archivedForumOpenerJoinCondition,
  archivedForumOpenerTag,
  batchUnreadCandidatesAndThreads,
  buildHomeUnreadQuery,
  buildServerUnreadQuery,
  mapForumChildChannelRow,
  mapHomeUnreadRows,
  mapServerUnreadRows,
  partitionBuckets,
  partitionHomeChannelsByLevel,
  projectForumChildChannelColumns,
  runUnreadBuckets,
  serverMentionUnreadConditions,
  type ParticipatingCandidateThread,
} from "./inbox-unread-helpers";
export { batchUnreadCandidatesAndThreads, type ParticipatingCandidateThread };
import {
  hasAttentionSql,
  loadUserNotificationSettingLookup,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";
import { buildListDmIdsWithActiveSidechatsQuery, dmPeerReadableSql } from "./dm";
import { listGroupDmChannelIdsForUser } from "./group-dm";
import { accountReadStateRevisionBuilder, advanceReadStateRevisionWhenBuilder } from "./read-state";

const ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE = 80;
const DEFAULT_UNREAD_FORUM_OPENERS_LIMIT = 100;

function sortOpenerRowsDesc(
  rows: Array<{ createdAt: string; openerSeq: number; openerMessageId: string }>,
) {
  rows.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.openerSeq - a.openerSeq ||
      b.openerMessageId.localeCompare(a.openerMessageId),
  );
}

function resolveOpenerTitle(openerContent: string, childName: string | null): string {
  return openerContent.trim().length > 0 ? openerContent : childName?.trim() || "Thread";
}

function dedupeByKey<T>(rows: readonly T[], getKey: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = getKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface UnreadChannelRow {
  channelId: string;
  channelName: string;
  serverId: string;
  serverName: string;
  type: string | null;
  lastMessageAt: string;
  parentChannelId: string | null;
}

export interface EligibleUnreadChannelRow extends UnreadChannelRow {
  mentionCount: number;
  unreadCount: number;
  lastUnreadSeq: number;
  lastAttentionSeq: number | null;
  ordinaryUnread?: boolean;
}

export interface UnreadForumOpenerRow {
  forumChannelId: string;
  openerMessageId: string;
  childChannelId: string;
  title: string;
  createdAt: string;
  openerSeq: number;
  childChannel?: CommunityChannelRow;
}

export interface ThreadOpenerRow {
  parentChannelId: string;
  parentType: string | null;
  openerMessageId: string;
  childChannelId: string;
  title: string;
  createdAt: string;
  openerSeq: number;
  openerUnread: boolean;
}

export interface EligibleUnreadGroupDmRow {
  channelId: string;
  lastMessageAt: string;
  lastUnreadSeq: number;
  unreadCount: number;
  ordinaryUnread?: boolean;
}

export type EligibleUnreadDmRow = EligibleUnreadGroupDmRow;

export interface EligibleUnreadGroupDmThreadRow extends EligibleUnreadGroupDmRow {
  parentChannelId: string;
}

export interface PendingQuestionRow {
  id: string;
  channelId: string;
  parentChannelId?: string | null;
  seq: number;
  content: string;
  embeds: string | null;
  createdAt: string;
  authorId: string;
  authorName: string;
  authorDiscriminator: string;
  authorImage: string | null;
  authorAvatarVersion: number;
}

export async function listEligibleUnreadChannels(
  db: Database,
  userId: string,
  visibleChannelIds: string[],
  opts?: {
    settings?: NotificationSettingLookup;
    visibleTopLevelChannels?: readonly VisibleTopLevelChannel[];
    includePassive?: boolean;
  },
): Promise<EligibleUnreadChannelRow[]> {
  const includePassive = opts?.includePassive === true;
  const items: Array<{ id: string; level: NotificationLevelValue }> = [];

  if (opts?.visibleTopLevelChannels) {
    const topLevel = opts.visibleTopLevelChannels;
    if (topLevel.length === 0) return [];
    const settings =
      opts.settings
      ?? (await loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }));
    const topLevelLevelById = new Map<string, NotificationLevelValue>();
    const topLevelParentIds: string[] = [];
    for (const ch of topLevel) {
      topLevelParentIds.push(ch.id);
      if (ch.archived !== 0 || reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (includePassive || level === "all" || level === "mentions") {
        topLevelLevelById.set(ch.id, level);
      }
    }
    const [candidateTopLevelIds, candidateThreads] = await batchUnreadCandidatesAndThreads(
      db,
      userId,
      [...topLevelLevelById.keys()],
      topLevelParentIds,
      { unarchivedOnly: true },
    );
    for (const id of candidateTopLevelIds) {
      const level = topLevelLevelById.get(id);
      if (level) items.push({ id, level });
    }
    for (const ch of candidateThreads) {
      if (reachIsParticipantSet(ch.type)) {
        items.push({ id: ch.id, level: resolveEffectiveNotificationLevel(settings, ch) });
      }
    }
  } else {
    const uniqueVisibleIds = [...new Set(visibleChannelIds)];
    if (uniqueVisibleIds.length === 0) return [];
    const [channelMeta, settings] = await Promise.all([
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          archived: communityChannel.archived,
        })
        .from(communityChannel)
        .where(
          and(
            inArray(communityChannel.id, jsonTextSet(db, uniqueVisibleIds)),
            eq(communityChannel.archived, 0),
          ),
        ),
      opts?.settings
        ? Promise.resolve(opts.settings)
        : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
    ]);
    if (channelMeta.length === 0) return [];
    const notifyScopedIds = channelMeta
      .filter((ch) => reachIsParticipantSet(ch.type))
      .map((ch) => ch.id);
    const participatingIds =
      notifyScopedIds.length > 0
        ? new Set(await listParticipatingThreadIds(db, notifyScopedIds, userId))
        : new Set<string>();
    for (const ch of channelMeta) {
      if (reachIsParticipantSet(ch.type) && !participatingIds.has(ch.id)) continue;
      items.push({ id: ch.id, level: resolveEffectiveNotificationLevel(settings, ch) });
    }
  }

  return runUnreadBuckets(
    db,
    partitionBuckets(items, includePassive),
    (ids, mode) => buildServerUnreadQuery(db, userId, ids, mode),
    mapServerUnreadRows,
  );
}

export type UnreadForumChannelMeta = {
  id: string;
  serverId: string | null;
  parentChannelId: string | null;
  type: string | null;
  archived: number;
};

export function addUnreadForumOpenersSlots(
  plan: BatchPlan,
  db: Database,
  userId: string,
  forumMeta: ReadonlyArray<UnreadForumChannelMeta>,
  settings: NotificationSettingLookup,
  opts?: { limit?: number; includeChildChannel?: boolean },
): (res: BatchPlanResults) => UnreadForumOpenerRow[] {
  const limit = Math.max(1, opts?.limit ?? DEFAULT_UNREAD_FORUM_OPENERS_LIMIT);
  const allForumIds: string[] = [];
  const mentionsForumIds: string[] = [];
  const seenForumIds = new Set<string>();
  for (const forum of forumMeta) {
    if (
      seenForumIds.has(forum.id)
      || forum.parentChannelId !== null
      || forum.type !== "forum"
      || forum.archived !== 0
    ) {
      continue;
    }
    seenForumIds.add(forum.id);
    const level = resolveEffectiveNotificationLevel(settings, forum);
    if (level === "all") allForumIds.push(forum.id);
    else if (level === "mentions") mentionsForumIds.push(forum.id);
  }
  if (allForumIds.length === 0 && mentionsForumIds.length === 0) return () => [];

  const runForumQuery = (ids: string[], mentionsOnly: boolean) => {
    const forumIds = jsonTextSet(db, ids).as("forum_inbox_ids");
    const childChannel = aliasedTable(communityChannel, "forum_inbox_child");
    const base = db
      .select({
        forumChannelId: communityMessage.channelId,
        openerMessageId: sql<string>`${communityMessage.id}`.as("opener_message_id"),
        openerContent: communityMessage.content,
        openerSeq: communityMessage.seq,
        childChannelId: sql<string>`${childChannel.id}`.as("child_channel_id"),
        childName: childChannel.name,
        ...projectForumChildChannelColumns(childChannel),
        createdAt: communityMessage.createdAt,
      })
      .from(forumIds)
      .crossJoin(communityChannel)
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, userId),
        ),
      )
      .leftJoin(
        accountChannelCursor,
        and(
          eq(accountChannelCursor.accountId, userId),
          eq(accountChannelCursor.channelId, communityChannel.id),
        ),
      );
    const forumConds = [
      isNull(communityChannel.parentChannelId),
      eq(communityChannel.type, "forum"),
      eq(communityChannel.archived, 0),
      eq(childChannel.parentChannelId, communityChannel.id),
      eq(childChannel.parentMessageId, communityMessage.id),
      eq(childChannel.archived, 0),
    ];
    const joined = (mentionsOnly ? base.crossJoin(communityMention) : base)
      .crossJoin(communityMessage)
      .crossJoin(childChannel)
      .leftJoin(
        archivedForumOpenerTag,
        archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id),
      )
      .where(
        and(
          ...forumConds,
          ...(mentionsOnly
            ? serverMentionUnreadConditions(db, userId, ids, {
                excludeSelf: false,
                channelIdRef: forumIds.value,
              })
            : [
                eq(communityChannel.id, forumIds.value),
                isNull(communityMessage.deletedAt),
                sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
                isNull(archivedForumOpenerTag.messageId),
                or(
                  and(
                    or(
                      isNotNull(accountChannelCursor.readMessageId),
                      sql`COALESCE(${accountChannelCursor.floorSeq}, 0) > 0`,
                    ),
                    eq(communityMessage.channelId, communityChannel.id),
                    gt(
                      communityMessage.seq,
                      sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`,
                    ),
                  ),
                  and(
                    isNull(accountChannelCursor.readMessageId),
                    sql`COALESCE(${accountChannelCursor.floorSeq}, 0) = 0`,
                    eq(communityMessage.channelId, communityChannel.id),
                    gt(communityMessage.createdAt, communityServerMember.joinedAt),
                  ),
                ),
              ]),
        ),
      );
    return (mentionsOnly ? joined.groupBy(communityMessage.id) : joined)
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.seq), desc(communityMessage.id))
      .limit(limit);
  };

  const rowsSlot = plan.addChunks([
    ...(allForumIds.length > 0 ? [runForumQuery(allForumIds, false)] : []),
    ...(mentionsForumIds.length > 0 ? [runForumQuery(mentionsForumIds, true)] : []),
  ]);
  return (res) => {
    const rows = [...res.get(rowsSlot)];
    sortOpenerRowsDesc(rows);
    return rows.slice(0, limit).map((row) => ({
      forumChannelId: row.forumChannelId,
      openerMessageId: row.openerMessageId,
      childChannelId: row.childChannelId,
      title: resolveOpenerTitle(row.openerContent, row.childName),
      createdAt: row.createdAt,
      openerSeq: row.openerSeq,
      ...(opts?.includeChildChannel ? { childChannel: mapForumChildChannelRow(row) } : {}),
    }));
  };
}

export async function listUnreadForumOpeners(
  db: Database,
  userId: string,
  forumParentIds: string[],
  opts?: {
    limit?: number;
    settings?: NotificationSettingLookup;
    includeChildChannel?: boolean;
    prefetchedForumChannels?: ReadonlyArray<UnreadForumChannelMeta>;
  },
): Promise<UnreadForumOpenerRow[]> {
  const uniqueParentIds = [...new Set(forumParentIds)];
  if (uniqueParentIds.length === 0) return [];
  const parentIdSet = new Set(uniqueParentIds);
  const prefetched = opts?.prefetchedForumChannels?.filter((ch) => parentIdSet.has(ch.id));
  const hasPrefetched = Boolean(prefetched && prefetched.length === uniqueParentIds.length);
  const [forumMeta, settings] =
    hasPrefetched && opts?.settings
      ? [prefetched!, opts.settings]
      : await Promise.all([
          hasPrefetched
            ? Promise.resolve(prefetched!)
            : db
                .select({
                  id: communityChannel.id,
                  serverId: communityChannel.serverId,
                  parentChannelId: communityChannel.parentChannelId,
                  type: communityChannel.type,
                  archived: communityChannel.archived,
                })
                .from(communityChannel)
                .where(inArray(communityChannel.id, jsonTextSet(db, uniqueParentIds))),
          opts?.settings
            ? Promise.resolve(opts.settings)
            : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
        ]);

  const plan = createBatchPlan();
  const read = addUnreadForumOpenersSlots(plan, db, userId, forumMeta, settings, opts);
  if (plan.size === 0) return [];
  return read(await plan.execute(db));
}

export function buildThreadOpenersByChildIdsQuery(
  db: Database,
  userId: string,
  childIds: string[],
) {
  const childChannel = aliasedTable(communityChannel, "thread_inbox_child_lookup");
  const parentChannel = aliasedTable(communityChannel, "thread_inbox_parent_lookup");
  return db
    .select({
      parentChannelId: sql<string>`${parentChannel.id}`.as("parent_channel_id"),
      parentServerId: sql<string | null>`${parentChannel.serverId}`.as("parent_server_id"),
      parentParentChannelId: sql<string | null>`${parentChannel.parentChannelId}`.as(
        "parent_parent_channel_id",
      ),
      parentType: sql<string | null>`${parentChannel.type}`.as("parent_type"),
      openerMessageId: sql<string>`${communityMessage.id}`.as("opener_message_id"),
      openerContent: communityMessage.content,
      openerSeq: communityMessage.seq,
      childChannelId: sql<string>`${childChannel.id}`.as("child_channel_id"),
      childName: sql<string | null>`${childChannel.name}`.as("child_name"),
      createdAt: communityMessage.createdAt,
      rawUnread: sql<number>`(
        (
          (${accountChannelCursor.readMessageId} IS NOT NULL OR COALESCE(${accountChannelCursor.floorSeq}, 0) > 0)
          AND ${communityMessage.seq} > MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))
        )
        OR (
          ${accountChannelCursor.readMessageId} IS NULL
          AND COALESCE(${accountChannelCursor.floorSeq}, 0) = 0
          AND (
            (
              ${parentChannel.serverId} IS NOT NULL
              AND ${communityServerMember.id} IS NOT NULL
              AND ${communityMessage.createdAt} > ${communityServerMember.joinedAt}
            )
            OR (${parentChannel.serverId} IS NULL AND ${communityMessage.seq} > 0)
          )
        )
      )`.as("raw_unread"),
      hasAttention: sql<number>`(${hasAttentionSql(userId, communityMessage.id)})`.as("has_attention"),
    })
    .from(childChannel)
    .innerJoin(parentChannel, eq(parentChannel.id, childChannel.parentChannelId))
    .innerJoin(
      communityMessage,
      and(
        eq(communityMessage.id, childChannel.parentMessageId),
        eq(communityMessage.channelId, parentChannel.id),
      ),
    )
    .leftJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, parentChannel.serverId),
        eq(communityServerMember.userId, userId),
      ),
    )
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, parentChannel.id),
      ),
    )
    .where(
      and(
        inArray(childChannel.id, jsonTextSet(db, childIds)),
        eq(childChannel.type, "thread"),
        eq(childChannel.archived, 0),
        eq(parentChannel.archived, 0),
        isNull(parentChannel.parentChannelId),
        or(
          and(isNotNull(parentChannel.serverId), isNotNull(communityServerMember.id)),
          and(isNull(parentChannel.serverId), sql`${parentChannel.type} IN ('group_dm', 'dm')`),
        ),
      ),
    );
}

export type RawThreadOpenerRow = Awaited<
  ReturnType<typeof buildThreadOpenersByChildIdsQuery>
>[number];

export function mapThreadOpenerRows(
  rows: readonly RawThreadOpenerRow[],
  settings: NotificationSettingLookup,
): ThreadOpenerRow[] {
  const sorted = [...rows];
  sortOpenerRowsDesc(sorted);
  return sorted.map((row) => {
    const level = resolveEffectiveNotificationLevel(settings, {
      id: row.parentChannelId,
      serverId: row.parentServerId,
      parentChannelId: row.parentParentChannelId,
    });
    return {
      parentChannelId: row.parentChannelId,
      parentType: row.parentType,
      openerMessageId: row.openerMessageId,
      childChannelId: row.childChannelId,
      title: resolveOpenerTitle(row.openerContent, row.childName),
      createdAt: row.createdAt,
      openerSeq: row.openerSeq,
      openerUnread:
        Boolean(row.rawUnread)
        && (level === "all" || (level === "mentions" && Boolean(row.hasAttention))),
    };
  });
}

export async function listThreadOpenersByChildIds(
  db: Database,
  userId: string,
  childIds: string[],
  opts?: { settings?: NotificationSettingLookup },
): Promise<ThreadOpenerRow[]> {
  if (childIds.length === 0) return [];
  const [rows, settings] = await Promise.all([
    buildThreadOpenersByChildIdsQuery(db, userId, childIds),
    opts?.settings
      ? Promise.resolve(opts.settings)
      : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
  ]);
  return mapThreadOpenerRows(rows, settings);
}

export async function listReadableDmChannelIds(db: Database, userId: string): Promise<string[]> {
  const rows = await db
    .select({ channelId: communityChannelMember.channelId })
    .from(communityChannelMember)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.type, "dm"),
        dmPeerReadableSql(db, userId, communityChannel.id),
      ),
    );
  return rows.map((r) => r.channelId);
}

export async function listEligibleUnreadDms(
  db: Database,
  userId: string,
  opts?: {
    settings?: NotificationSettingLookup;
    dmChannelIds?: string[];
    includePassive?: boolean;
  },
): Promise<EligibleUnreadDmRow[]> {
  const [dmChannelIds, settings] =
    opts?.dmChannelIds && opts?.settings
      ? [opts.dmChannelIds, opts.settings]
      : await Promise.all([
          opts?.dmChannelIds ? Promise.resolve(opts.dmChannelIds) : listReadableDmChannelIds(db, userId),
          opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
        ]);
  if (dmChannelIds.length === 0) return [];
  return runUnreadBuckets(
    db,
    partitionHomeChannelsByLevel(dmChannelIds, settings, opts?.includePassive === true),
    (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
    mapHomeUnreadRows,
  );
}

export async function listEligibleUnreadGroupDms(
  db: Database,
  userId: string,
  opts?: {
    settings?: NotificationSettingLookup;
    groupDmChannelIds?: string[];
    includePassive?: boolean;
  },
): Promise<EligibleUnreadGroupDmRow[]> {
  const [groupIds, settings] =
    opts?.groupDmChannelIds && opts?.settings
      ? [opts.groupDmChannelIds, opts.settings]
      : await Promise.all([
          opts?.groupDmChannelIds
            ? Promise.resolve(opts.groupDmChannelIds)
            : listGroupDmChannelIdsForUser(db, userId),
          opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
        ]);
  if (groupIds.length === 0) return [];
  return runUnreadBuckets(
    db,
    partitionHomeChannelsByLevel(groupIds, settings, opts?.includePassive === true),
    (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
    mapHomeUnreadRows,
  );
}

/**
 * Single-RPC batch for `GET /users/me/dms` Wave 2: unread DM rows, unread
 * group-DM rows, and owned-bot DM IDs that have at least one active sidechat.
 */
export async function listEligibleUnreadHomeAndSidechats(
  db: Database,
  userId: string,
  opts: {
    settings: NotificationSettingLookup;
    dmChannelIds: string[];
    groupDmChannelIds: string[];
    ownedBotDmIds: string[];
    includePassive?: boolean;
  },
): Promise<{
  unreadRows: EligibleUnreadDmRow[];
  unreadGroupRows: EligibleUnreadGroupDmRow[];
  dmIdsWithSidechats: Set<string>;
}> {
  const plan = createBatchPlan();
  const includePassive = opts.includePassive === true;
  const readDms =
    opts.dmChannelIds.length > 0
      ? addUnreadBucketSlots(
          plan,
          partitionHomeChannelsByLevel(opts.dmChannelIds, opts.settings, includePassive),
          (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
          mapHomeUnreadRows,
        )
      : null;
  const readGroups =
    opts.groupDmChannelIds.length > 0
      ? addUnreadBucketSlots(
          plan,
          partitionHomeChannelsByLevel(opts.groupDmChannelIds, opts.settings, includePassive),
          (ids, mode) => buildHomeUnreadQuery(db, userId, ids, mode),
          mapHomeUnreadRows,
        )
      : null;
  const uniqueOwnedBotDmIds = [...new Set(opts.ownedBotDmIds.filter(Boolean))];
  const sidechatsSlot =
    uniqueOwnedBotDmIds.length > 0
      ? plan.add(buildListDmIdsWithActiveSidechatsQuery(db, uniqueOwnedBotDmIds))
      : null;
  if (plan.size === 0) {
    return { unreadRows: [], unreadGroupRows: [], dmIdsWithSidechats: new Set() };
  }
  const results = await plan.execute(db);
  const dmIdsWithSidechats = new Set<string>();
  if (sidechatsSlot !== null) {
    for (const row of results.get(sidechatsSlot)) {
      if (row.parentChannelId) dmIdsWithSidechats.add(row.parentChannelId);
    }
  }
  return {
    unreadRows: readDms ? readDms(results) : [],
    unreadGroupRows: readGroups ? readGroups(results) : [],
    dmIdsWithSidechats,
  };
}

export function listPendingQuestionMessages(
  db: Database,
  userId: string,
  serverChannelIds: string[],
  dmChannelIds: string[],
  opts: { limit?: number; anchorScoped?: boolean; unscoped?: boolean; asBatchItem: true },
): BatchItem<"sqlite"> | null;
export function listPendingQuestionMessages(
  db: Database,
  userId: string,
  serverChannelIds: string[],
  dmChannelIds: string[],
  opts?: { limit?: number; anchorScoped?: boolean; unscoped?: boolean },
): Promise<PendingQuestionRow[]>;
export function listPendingQuestionMessages(
  db: Database,
  userId: string,
  serverChannelIds: string[],
  dmChannelIds: string[],
  opts?: { limit?: number; anchorScoped?: boolean; unscoped?: boolean; asBatchItem?: boolean },
): Promise<PendingQuestionRow[]> | BatchItem<"sqlite"> | null {
  const allChannelIds = [...new Set([...serverChannelIds, ...dmChannelIds])];
  if (!opts?.unscoped && allChannelIds.length === 0) {
    return opts?.asBatchItem ? null : Promise.resolve([]);
  }
  const perChunkLimit = opts?.limit !== undefined ? Math.max(1, opts.limit) : undefined;
  const replyMessage = aliasedTable(communityMessage, "question_viewer_reply");
  const buildQuestionQuery = (channelPred?: ReturnType<typeof inArray>) => {
    const q = db
      .select({
        id: communityMessage.id,
        channelId: communityMessage.channelId,
        parentChannelId: communityChannel.parentChannelId,
        seq: communityMessage.seq,
        content: communityMessage.content,
        embeds: communityMessage.embeds,
        createdAt: communityMessage.createdAt,
        authorId: communityMessage.authorId,
        authorName: user.name,
        authorDiscriminator: user.discriminator,
        authorImage: user.image,
        authorAvatarVersion: user.avatarVersion,
      })
      .from(communityQuestionTodo)
      .innerJoin(communityMessage, eq(communityMessage.id, communityQuestionTodo.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityQuestionTodo.channelId))
      .innerJoin(user, eq(user.id, communityMessage.authorId))
      .leftJoin(
        replyMessage,
        and(
          eq(replyMessage.channelId, communityQuestionTodo.channelId),
          eq(replyMessage.replyToId, communityQuestionTodo.messageId),
          eq(replyMessage.authorId, userId),
        ),
      )
      .where(
        and(
          eq(communityQuestionTodo.userId, userId),
          isNull(communityQuestionTodo.dismissedAt),
          ...(channelPred ? [channelPred] : []),
          eq(communityMessage.type, DECISION_CARD_MESSAGE_TYPE),
          isNull(communityMessage.deletedAt),
          ne(communityMessage.authorId, userId),
          eq(communityChannel.archived, 0),
          isNull(replyMessage.id),
        ),
      )
      .orderBy(desc(communityQuestionTodo.createdAt), desc(communityQuestionTodo.messageId));
    return perChunkLimit !== undefined ? q.limit(perChunkLimit) : q;
  };

  if (opts?.anchorScoped || opts?.unscoped) {
    const channelPred = opts.unscoped
      ? undefined
      : inArray(
          sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
          jsonTextSet(db, allChannelIds),
        );
    const bounded = buildQuestionQuery(channelPred);
    return opts.asBatchItem ? bounded : (bounded as unknown as Promise<PendingQuestionRow[]>);
  }

  return (async () => {
    const rows = (
      (await Promise.all(
        chunk(allChannelIds, ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE).map((ids) =>
          buildQuestionQuery(inArray(communityQuestionTodo.channelId, ids)),
        ),
      )) as PendingQuestionRow[][]
    ).flat();
    const unique = dedupeByKey(rows, (r) => r.id);
    unique.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return perChunkLimit !== undefined ? unique.slice(0, perChunkLimit) : unique;
  })();
}

export async function dismissQuestionTodoWithRevision(
  db: Database,
  userId: string,
  messageId: string,
) {
  const hasActiveTodo = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityQuestionTodo)
      .where(
        and(
          eq(communityQuestionTodo.userId, userId),
          eq(communityQuestionTodo.messageId, messageId),
          isNull(communityQuestionTodo.dismissedAt),
        ),
      ),
  );
  const dismissTodo = db
    .update(communityQuestionTodo)
    .set({ dismissedAt: new Date().toISOString() })
    .where(
      and(
        eq(communityQuestionTodo.userId, userId),
        eq(communityQuestionTodo.messageId, messageId),
        isNull(communityQuestionTodo.dismissedAt),
      ),
    );
  const results = (await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, hasActiveTodo),
    dismissTodo,
    accountReadStateRevisionBuilder(db, userId),
  ] as any)) as unknown[];
  return {
    changed: (results[0] as Array<{ revision: number }>).length > 0,
    revision: (results[2] as Array<{ revision: number }>)[0]?.revision ?? 0,
  };
}

export async function listDismissedQuestionMessageIdsForUser(
  db: Database,
  userId: string,
  messageIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(messageIds.filter((id) => id.length > 0))];
  if (!userId || uniqueIds.length === 0) return new Set();
  const rows = (
    await Promise.all(
      chunk(uniqueIds, ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE).map((ids) =>
        db
          .select({ messageId: communityQuestionTodo.messageId })
          .from(communityQuestionTodo)
          .where(
            and(
              eq(communityQuestionTodo.userId, userId),
              inArray(communityQuestionTodo.messageId, ids),
              isNotNull(communityQuestionTodo.dismissedAt),
            ),
          ),
      ),
    )
  ).flat();
  return new Set(rows.map((r) => r.messageId));
}

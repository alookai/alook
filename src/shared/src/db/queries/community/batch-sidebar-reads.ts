import { aliasedTable, and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityChannelPin,
  communityMessage,
  communityMessageTag,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch, runBatchDynamic } from "../../batch";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { CHANNEL_COLUMNS, type CommunityChannelRow } from "./channel";
import {
  buildMessageAttachmentsQuery,
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  type BatchedAttachmentRow,
  type BatchedMessageRow,
  type RawBatchedMessageRow,
} from "./batch-reads";
import {
  buildProbePassiveServerUnreadChannelsQuery,
  mapPassiveServerUnreadRows,
} from "./inbox-unread-helpers";
import {
  buildSummarizeReactionQueries,
  foldSummarizedReactions,
  type ReactionAggRow,
  type ReactionSampleRow,
  type SummarizedReaction,
} from "./reaction";
import { buildUserServerSummariesByIdsQuery } from "./server";
import type { ForumSidebarRetainedDisposition } from "./thread";
import { THREAD_PIN_MAX_PER_PARENT } from "./thread-pin";
import {
  buildResourceProfilesQuery,
  hiddenBotIdsFromServerProfileRows,
  parseResourceProfileRows,
  RESOURCE_PROFILE_COLUMNS,
  type JoinedResourceProfileRow,
} from "./user-profile";

export type BatchedSidebarThreadRow = CommunityChannelRow & {
  activityAt: string;
};

export type BatchedPinnedSidebarThreadRow = BatchedSidebarThreadRow & {
  pinnedAt: string;
};

const sidebarParentChannel = aliasedTable(communityChannel, "sidebar_parent_channel");
const sidebarBotOwnerMember = alias(communityServerMember, "sidebar_bot_owner_member");
const sidebarBotOwnerAccess = alias(communityChannelMember, "sidebar_bot_owner_access");

function foldServerChannelAccessAndOverrides(
  memberRows: ReadonlyArray<{ channelId: string; relation: string }>,
): {
  accessChannelIds: Set<string>;
  overrideByChannelId: Map<string, ChannelPermissionOverrideRelation>;
} {
  const accessChannelIds = new Set<string>();
  const overrideByChannelId = new Map<string, ChannelPermissionOverrideRelation>();
  for (const row of memberRows) {
    if (row.relation === "access") {
      accessChannelIds.add(row.channelId);
    } else if (isChannelPermissionOverrideRelation(row.relation)) {
      const prev = overrideByChannelId.get(row.channelId);
      // Strict precedence matching `channelReadableSql`: `perm_none` > `perm_read` > `poster`.
      if (
        row.relation === "perm_none"
        || (prev !== "perm_none" && (row.relation === "perm_read" || prev === undefined))
      ) {
        overrideByChannelId.set(row.channelId, row.relation);
      }
    }
  }
  return { accessChannelIds, overrideByChannelId };
}

/**
 * Caller-first Wave 2 read for `GET /api/community/servers/:id/channels` (both
 * tree and sidebar modes). Both statements drive from
 * `community_server_member (server_id, user_id)` so non-members short-circuit
 * at 0 rows (`null` -> 403) with zero scans of unauthorized server channels,
 * while members of a server with 0 top-level channels get `[]` (NOT 403).
 */
export async function listServerChannelsForServerMember(
  db: Database,
  serverId: string,
  userId: string,
): Promise<CommunityChannelRow[] | null> {
  const [rows, memberRows] = await runBatch(db, [
    db
      .select({
        ...CHANNEL_COLUMNS,
        serverMemberId: sql<string>`${communityServerMember.id}`.as("server_member_id"),
        memberRole: communityServerMember.role,
        viewerIsBot: user.isBot,
        viewerOwnerUserId: user.ownerUserId,
        botOwnerHideMyBots: sidebarBotOwnerMember.hideMyBots,
        botOwnerAllowInPrivate: sidebarBotOwnerMember.allowBotInPrivateWithoutOwner,
        botOwnerAccessId: sql<string | null>`${sidebarBotOwnerAccess.id}`.as("sidebar_bot_owner_access_id"),
        categoryPrivate: communityCategory.private,
      })
      .from(communityServerMember)
      .leftJoin(user, eq(user.id, communityServerMember.userId))
      .leftJoin(
        sidebarBotOwnerMember,
        and(
          eq(sidebarBotOwnerMember.serverId, communityServerMember.serverId),
          eq(sidebarBotOwnerMember.userId, user.ownerUserId),
        ),
      )
      .leftJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, communityServerMember.serverId),
          isNull(communityChannel.parentChannelId),
        ),
      )
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(
        sidebarBotOwnerAccess,
        and(
          eq(sidebarBotOwnerAccess.channelId, communityChannel.id),
          eq(sidebarBotOwnerAccess.userId, user.ownerUserId),
          eq(sidebarBotOwnerAccess.relation, "access"),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          eq(communityServerMember.userId, userId),
        ),
      )
      .orderBy(asc(communityChannel.position)),
    db
      .select({
        channelId: communityChannelMember.channelId,
        relation: communityChannelMember.relation,
      })
      .from(communityServerMember)
      .innerJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, communityServerMember.serverId),
          isNull(communityChannel.parentChannelId),
        ),
      )
      .innerJoin(
        communityChannelMember,
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, communityServerMember.userId),
          inArray(communityChannelMember.relation, ["access", ...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, serverId),
          eq(communityServerMember.userId, userId),
        ),
      ),
  ]);

  if (rows.length === 0) return null;

  const { accessChannelIds, overrideByChannelId } = foldServerChannelAccessAndOverrides(memberRows);
  const out: CommunityChannelRow[] = [];
  for (const row of rows) {
    if (!row.id) continue;
    const isPrivate = row.categoryId != null && row.categoryPrivate === 1;
    if (isPrivate && row.creatorId !== userId && !accessChannelIds.has(row.id)) continue;
    const isUnattendedPrivateBot = Boolean(row.viewerIsBot) && isPrivate
      && Boolean(row.viewerOwnerUserId) && row.botOwnerAllowInPrivate !== true
      && row.creatorId !== row.viewerOwnerUserId && row.botOwnerAccessId === null;
    if (isUnattendedPrivateBot) continue;
    const effectiveIsBot = Boolean(row.viewerIsBot) && row.botOwnerHideMyBots === false;
    const permission = resolveChannelPermission(
      { postingPolicy: row.postingPolicy, botDefaultPermission: row.botDefaultPermission },
      { userId, role: row.memberRole, isBot: effectiveIsBot },
      overrideByChannelId.get(row.id),
    );
    if (permission === "none") continue;
    const {
      serverMemberId: _serverMemberId,
      memberRole: _memberRole,
      viewerIsBot: _viewerIsBot,
      viewerOwnerUserId: _viewerOwnerUserId,
      botOwnerHideMyBots: _botOwnerHideMyBots,
      botOwnerAllowInPrivate: _botOwnerAllowInPrivate,
      botOwnerAccessId: _botOwnerAccessId,
      categoryPrivate: _categoryPrivate,
      ...channel
    } = row;
    out.push(channel as CommunityChannelRow);
  }
  return out;
}

/**
 * Single D1 batch RPC for sidebar Wave 3: fetches pinned sidebar threads,
 * ranked participating threads (with full `CHANNEL_COLUMNS` preserved on the
 * outer SELECT), and optional `retainId` candidate together.
 */
export async function batchListSidebarThreadsForParents(
  db: Database,
  params: {
    userId: string;
    serverId: string;
    parentChannelIds: readonly string[];
    activeAfter: string;
    limitPerParent: number;
    retainId?: string;
  },
): Promise<{
  pinnedRows: BatchedPinnedSidebarThreadRow[];
  canonical: BatchedSidebarThreadRow[];
  retained: BatchedSidebarThreadRow | null;
  retainedDisposition: ForumSidebarRetainedDisposition | null;
}> {
  const parentChannelIds = [...new Set(params.parentChannelIds)];
  if (parentChannelIds.length === 0 || params.limitPerParent < 1) {
    return {
      pinnedRows: [],
      canonical: [],
      retained: null,
      retainedDisposition: params.retainId ? "genuine-negative" : null,
    };
  }

  const activityAt = sql<string>`coalesce(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`;
  const channelWithActivity = {
    ...CHANNEL_COLUMNS,
    activityAt: activityAt.as("activity_at"),
  } as const;

  const pinnedQuery = db
    .select({
      ...CHANNEL_COLUMNS,
      pinnedAt: communityChannelPin.pinnedAt,
    })
    .from(communityChannelPin)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelPin.channelId))
    .innerJoin(sidebarParentChannel, eq(sidebarParentChannel.id, communityChannel.parentChannelId))
    .leftJoin(
      communityMessageTag,
      and(
        eq(communityMessageTag.messageId, communityChannel.parentMessageId),
        eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG),
      ),
    )
    .where(
      and(
        eq(communityChannelPin.userId, params.userId),
        eq(communityChannel.serverId, params.serverId),
        eq(communityChannel.type, "thread"),
        eq(communityChannel.archived, 0),
        isNotNull(communityChannel.parentChannelId),
        isNotNull(communityChannel.parentMessageId),
        or(eq(sidebarParentChannel.type, "forum"), eq(sidebarParentChannel.type, "text")),
        isNull(communityMessageTag.messageId),
      ),
    )
    .orderBy(desc(communityChannelPin.pinnedAt));

  const canonicalQueries = chunk(parentChannelIds, D1_MAX_IN_PARAMS).map((parentIds) => {
    const ranked = db
      .select({
        ...channelWithActivity,
        rank: sql<number>`row_number() over (partition by ${communityChannel.parentChannelId} order by ${activityAt} desc, ${communityChannel.id} desc)`.as("sidebar_rank"),
      })
      .from(communityChannel)
      .crossJoin(communityChannelMember)
      .leftJoin(
        communityMessageTag,
        and(
          eq(communityMessageTag.messageId, communityChannel.parentMessageId),
          eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG),
        ),
      )
      .where(
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, params.userId),
          eq(communityChannelMember.relation, "notify"),
          inArray(communityChannel.parentChannelId, parentIds),
          sql`${communityChannel.type} = 'thread'`,
          sql`${communityChannel.archived} = 0`,
          isNotNull(communityChannel.parentMessageId),
          gt(activityAt, params.activeAfter),
          isNull(communityMessageTag.messageId),
        ),
      )
      .as("ranked_sidebar_threads");

    return db
      .select({
        id: ranked.id,
        serverId: ranked.serverId,
        categoryId: ranked.categoryId,
        name: ranked.name,
        type: ranked.type,
        topic: ranked.topic,
        position: ranked.position,
        parentChannelId: ranked.parentChannelId,
        creatorId: ranked.creatorId,
        messageCount: ranked.messageCount,
        archived: ranked.archived,
        postingPolicy: ranked.postingPolicy,
        botDefaultPermission: ranked.botDefaultPermission,
        defaultNotificationLevel: ranked.defaultNotificationLevel,
        parentMessageId: ranked.parentMessageId,
        lastMessageAt: ranked.lastMessageAt,
        createdAt: ranked.createdAt,
        activityAt: ranked.activityAt,
      })
      .from(ranked)
      .where(lte(ranked.rank, params.limitPerParent))
      .orderBy(asc(ranked.parentChannelId), desc(ranked.activityAt), desc(ranked.id));
  });

  const retainedQuery = params.retainId
    ? db
        .select({
          ...channelWithActivity,
          archivedTagMessageId: sql<string | null>`${communityMessageTag.messageId}`.as("archived_tag_message_id"),
        })
        .from(communityChannel)
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, communityChannel.id),
            eq(communityChannelMember.userId, params.userId),
            eq(communityChannelMember.relation, "notify"),
          ),
        )
        .leftJoin(
          communityMessageTag,
          and(
            eq(communityMessageTag.messageId, communityChannel.parentMessageId),
            eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG),
          ),
        )
        .where(
          and(
            eq(communityChannel.id, params.retainId),
            inArray(communityChannel.parentChannelId, jsonTextSet(db, parentChannelIds)),
            sql`${communityChannel.type} = 'thread'`,
            sql`${communityChannel.archived} = 0`,
            isNotNull(communityChannel.parentMessageId),
          ),
        )
        .limit(1)
    : null;

  const statements: BatchItem<"sqlite">[] = [
    pinnedQuery,
    ...canonicalQueries,
    ...(retainedQuery ? [retainedQuery] : []),
  ];
  const results = await runBatchDynamic(db, statements);

  const readableSet = new Set(parentChannelIds);
  const rawPinned = results[0] as Array<CommunityChannelRow & { pinnedAt: string }>;
  const byParent = new Map<string, BatchedPinnedSidebarThreadRow[]>();
  for (const row of rawPinned) {
    if (!row.serverId || !row.parentChannelId || !row.parentMessageId) continue;
    if (!readableSet.has(row.parentChannelId)) continue;
    const list = byParent.get(row.parentChannelId) ?? [];
    list.push({
      ...row,
      activityAt: row.lastMessageAt ?? row.createdAt,
    });
    byParent.set(row.parentChannelId, list);
  }
  const pinnedRows = [...byParent.entries()]
    .sort(([a], [b]) => compareAsciiSqliteBinary(a, b))
    .flatMap(([, list]) =>
      list
        .sort(
          (a, b) =>
            compareAsciiSqliteBinary(b.pinnedAt, a.pinnedAt)
            || compareAsciiSqliteBinary(b.id, a.id),
        )
        .slice(0, THREAD_PIN_MAX_PER_PARENT),
    );

  const canonical = (
    results.slice(1, 1 + canonicalQueries.length) as BatchedSidebarThreadRow[][]
  )
    .flat()
    .sort(
      (a, b) =>
        compareAsciiSqliteBinary(a.parentChannelId ?? "", b.parentChannelId ?? "")
        || compareAsciiSqliteBinary(b.activityAt, a.activityAt)
        || compareAsciiSqliteBinary(b.id, a.id),
    );

  let retained: BatchedSidebarThreadRow | null = null;
  let retainedDisposition: ForumSidebarRetainedDisposition | null = params.retainId
    ? "genuine-negative"
    : null;
  if (retainedQuery) {
    const retainedRows = results[1 + canonicalQueries.length] as Array<
      BatchedSidebarThreadRow & { archivedTagMessageId: string | null }
    >;
    const candidate = retainedRows[0] ?? null;
    if (candidate?.parentMessageId) {
      if (candidate.archivedTagMessageId) {
        retainedDisposition = "opener-archived";
      } else {
        const { archivedTagMessageId: _archivedTagMessageId, ...cleanRetained } = candidate;
        retained = cleanRetained;
        retainedDisposition = "eligible";
      }
    }
  }

  return { pinnedRows, canonical, retained, retainedDisposition };
}

/**
 * Single D1 batch RPC for sidebar Wave 4: hydrates opener messages, opener
 * attachments + reactions, single-server summary (skipping 4 server-rail
 * queries), channel memberships (`access`/`notify`), viewer + opener-author
 * profiles (2 pure PK-seek statements), and passive unread probe for sidebar
 * threads filtered by `notify` membership in JS.
 */
export async function batchReadSidebarHydration(
  db: Database,
  input: {
    viewerId: string;
    serverId: string;
    allowedChannelIds: readonly string[];
    parentMessageIds: readonly string[];
    threadIds: readonly string[];
  },
): Promise<{
  messageRows: BatchedMessageRow[];
  serverRows: Awaited<ReturnType<typeof buildUserServerSummariesByIdsQuery>>;
  membershipRows: Array<{ channelId: string; userId: string; relation: string; source: string }>;
  initialProfiles: ReturnType<typeof parseResourceProfileRows>;
  contextAttachments: BatchedAttachmentRow[];
  contextReactionsByMessage: Record<string, SummarizedReaction[]>;
  unreadThreadIds: Set<string>;
}> {
  const uniqueAllowedIds = [...new Set(input.allowedChannelIds.filter((id) => id.length > 0))];
  const uniqueMessageIds = [...new Set(input.parentMessageIds.filter((id) => id.length > 0))];
  const uniqueThreadIds = [...new Set(input.threadIds.filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let msgIdx = -1;
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let authorProfileIdx = -1;
  let membershipIdx = -1;
  let unreadIdx = -1;
  let boundedSample = 10;

  if (uniqueMessageIds.length > 0 && uniqueAllowedIds.length > 0) {
    msgIdx = statements.length;
    statements.push(buildMessagesByIdsInChannelsQuery(db, uniqueMessageIds, uniqueAllowedIds));

    attIdx = statements.length;
    statements.push(buildMessageAttachmentsQuery(db, uniqueMessageIds));

    const rx = buildSummarizeReactionQueries(db, uniqueMessageIds, input.viewerId);
    boundedSample = rx.boundedSample;
    aggIdx = statements.length;
    statements.push(rx.aggQuery);
    sampleIdx = statements.length;
    statements.push(rx.sampleQuery);

    authorProfileIdx = statements.length;
    statements.push(
      db
        .selectDistinct({
          ...RESOURCE_PROFILE_COLUMNS,
          ownerHideMyBots: sidebarBotOwnerMember.hideMyBots,
        })
        .from(communityMessage)
        .innerJoin(user, eq(user.id, communityMessage.authorId))
        .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
        .leftJoin(
          sidebarBotOwnerMember,
          and(
            eq(sidebarBotOwnerMember.serverId, input.serverId),
            eq(sidebarBotOwnerMember.userId, user.ownerUserId),
          ),
        )
        .where(
          and(
            inArray(communityMessage.id, jsonTextSet(db, uniqueMessageIds)),
            inArray(sql`+${communityMessage.channelId}`, jsonTextSet(db, uniqueAllowedIds)),
          ),
        ),
    );
  }

  const serverIdx = statements.length;
  statements.push(buildUserServerSummariesByIdsQuery(db, input.viewerId, [input.serverId]));

  if (uniqueAllowedIds.length > 0) {
    membershipIdx = statements.length;
    statements.push(
      db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
          relation: communityChannelMember.relation,
          source: communityChannelMember.source,
        })
        .from(communityChannelMember)
        .where(
          and(
            eq(communityChannelMember.userId, input.viewerId),
            sql`${communityChannelMember.relation} IN ('access', 'notify')`,
            inArray(communityChannelMember.channelId, jsonTextSet(db, uniqueAllowedIds)),
          ),
        ),
    );
  }

  const viewerProfileIdx = statements.length;
  statements.push(buildResourceProfilesQuery(db, [input.viewerId], input.serverId));

  if (uniqueThreadIds.length > 0) {
    unreadIdx = statements.length;
    statements.push(buildProbePassiveServerUnreadChannelsQuery(db, input.viewerId, uniqueThreadIds));
  }

  const results = await runBatchDynamic(db, statements);

  const messageRows = msgIdx >= 0
    ? mapParsedMessages(results[msgIdx] as RawBatchedMessageRow[])
    : [];
  const contextAttachments = attIdx >= 0 ? (results[attIdx] as BatchedAttachmentRow[]) : [];
  const contextReactionsByMessage = aggIdx >= 0 && sampleIdx >= 0
    ? foldSummarizedReactions(
        results[aggIdx] as ReactionAggRow[],
        results[sampleIdx] as ReactionSampleRow[],
        input.viewerId,
        boundedSample,
      )
    : {};
  const serverRows = results[serverIdx] as Awaited<ReturnType<typeof buildUserServerSummariesByIdsQuery>>;
  const membershipRows = membershipIdx >= 0
    ? (results[membershipIdx] as Array<{ channelId: string; userId: string; relation: string; source: string }>)
    : [];

  const profileRowsById = new Map<string, JoinedResourceProfileRow>();
  for (const row of results[viewerProfileIdx] as JoinedResourceProfileRow[]) {
    profileRowsById.set(row.id, row);
  }
  if (authorProfileIdx >= 0) {
    for (const row of results[authorProfileIdx] as JoinedResourceProfileRow[]) {
      profileRowsById.set(row.id, row);
    }
  }
  const rawProfileRows = [...profileRowsById.values()];
  const initialProfiles = parseResourceProfileRows(
    rawProfileRows,
    hiddenBotIdsFromServerProfileRows(rawProfileRows),
  );

  const notifyChannelIds = new Set(
    membershipRows.filter((row) => row.relation === "notify").map((row) => row.channelId),
  );
  const unreadThreadIds = new Set<string>();
  if (unreadIdx >= 0) {
    const rawUnread = results[unreadIdx] as Awaited<
      ReturnType<typeof buildProbePassiveServerUnreadChannelsQuery>
    >;
    for (const row of mapPassiveServerUnreadRows(rawUnread)) {
      if (notifyChannelIds.has(row.channelId)) {
        unreadThreadIds.add(row.channelId);
      }
    }
  }

  return {
    messageRows,
    serverRows,
    membershipRows,
    initialProfiles,
    contextAttachments,
    contextReactionsByMessage,
    unreadThreadIds,
  };
}

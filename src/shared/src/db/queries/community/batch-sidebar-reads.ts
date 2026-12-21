import { aliasedTable, and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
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
import { createBatchPlan, dedupNonEmptyIds, runBatch } from "../../batch";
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
  addReactionSummarySlots,
  buildMessageAttachmentsQuery,
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  mergeChannelPermissionOverride,
  type BatchedAttachmentRow,
  type BatchedMessageRow,
} from "./batch-reads";
import {
  buildProbePassiveServerUnreadChannelsQuery,
  mapPassiveServerUnreadRows,
} from "./inbox-unread-helpers";
import type { SummarizedReaction } from "./reaction";
import { buildUserServerSummariesByIdsQuery } from "./server";
import {
  buildParticipatingSidebarThreadQueries,
  foldParticipatingSidebarThreadResults,
  type ForumSidebarRetainedDisposition,
} from "./thread";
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
      const merged = mergeChannelPermissionOverride(overrideByChannelId.get(row.channelId), row.relation);
      if (merged) overrideByChannelId.set(row.channelId, merged);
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

  const { canonicalQueries, retainedQuery } = buildParticipatingSidebarThreadQueries(db, {
    parentChannelIds,
    userId: params.userId,
    activeAfter: params.activeAfter,
    limitPerParent: params.limitPerParent,
    retainId: params.retainId,
    includePolicyColumns: true,
  });

  const plan = createBatchPlan();
  const pinnedSlot = plan.add(pinnedQuery);
  const canonicalSlots = canonicalQueries.map((query) => plan.add(query));
  const retainedSlot = plan.addIf(Boolean(retainedQuery), () => retainedQuery!);
  const res = await plan.execute(db);

  const readableSet = new Set(parentChannelIds);
  const byParent = new Map<string, BatchedPinnedSidebarThreadRow[]>();
  for (const row of res.get(pinnedSlot)) {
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

  const { canonical, retained, retainedDisposition } = foldParticipatingSidebarThreadResults(
    canonicalSlots.map((slot) => res.get(slot)) as BatchedSidebarThreadRow[][],
    (res.get(retainedSlot) ?? null) as Array<
      BatchedSidebarThreadRow & { archivedTagMessageId: string | null }
    > | null,
    Boolean(params.retainId),
  );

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
  const uniqueAllowedIds = dedupNonEmptyIds(input.allowedChannelIds);
  const uniqueMessageIds = dedupNonEmptyIds(input.parentMessageIds);
  const uniqueThreadIds = dedupNonEmptyIds(input.threadIds);

  const plan = createBatchPlan();
  const hasMessages = uniqueMessageIds.length > 0 && uniqueAllowedIds.length > 0;
  const msgSlot = plan.addIf(
    hasMessages,
    () => buildMessagesByIdsInChannelsQuery(db, uniqueMessageIds, uniqueAllowedIds),
    [],
  );
  const attSlot = plan.addIf(
    hasMessages,
    () => buildMessageAttachmentsQuery(db, uniqueMessageIds),
    [],
  );
  const reactionSlots = addReactionSummarySlots(
    plan,
    db,
    hasMessages ? uniqueMessageIds : [],
    input.viewerId,
  );
  const authorProfileSlot = plan.addIf(
    hasMessages,
    () =>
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
    [],
  );
  const serverSlot = plan.add(buildUserServerSummariesByIdsQuery(db, input.viewerId, [input.serverId]));
  const membershipSlot = plan.addIf(
    uniqueAllowedIds.length > 0,
    () =>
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
    [],
  );
  const viewerProfileSlot = plan.add(buildResourceProfilesQuery(db, [input.viewerId], input.serverId));
  const unreadSlot = plan.addIf(
    uniqueThreadIds.length > 0,
    () => buildProbePassiveServerUnreadChannelsQuery(db, input.viewerId, uniqueThreadIds),
    [],
  );

  const res = await plan.execute(db);
  const membershipRows = res.get(membershipSlot);
  const profileRowsById = new Map<string, JoinedResourceProfileRow>();
  for (const row of res.get(viewerProfileSlot)) {
    profileRowsById.set(row.id, row);
  }
  for (const row of res.get(authorProfileSlot)) {
    profileRowsById.set(row.id, row);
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
  for (const row of mapPassiveServerUnreadRows(res.get(unreadSlot))) {
    if (notifyChannelIds.has(row.channelId)) {
      unreadThreadIds.add(row.channelId);
    }
  }

  return {
    messageRows: mapParsedMessages(res.get(msgSlot)),
    serverRows: res.get(serverSlot),
    membershipRows,
    initialProfiles,
    contextAttachments: res.get(attSlot),
    contextReactionsByMessage: reactionSlots.read(res),
    unreadThreadIds,
  };
}

import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityAttachment,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityForumPostCount,
  communityMessage,
  communityMessageAttachment,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { CHANNEL_COLUMNS, type listChildChannelsByParentMessageIds } from "./channel";
import {
  buildSummarizeReactionQueries,
  foldSummarizedReactions,
  type ReactionAggRow,
  type ReactionSampleRow,
  type SummarizedReaction,
} from "./reaction";
import {
  buildResourceProfilesQuery,
  parseResourceProfileRows,
  type JoinedResourceProfileRow,
} from "./user-profile";
import { buildUserServerSummariesByIdsQuery } from "./server";
import {
  buildServerRailSnapshotStatements,
  projectServerRailSnapshot,
} from "./server-rail";
import { sortServerRailRows } from "../../../community/server-rail";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { createLogger } from "../../../logger";

const log = createLogger({ service: "community-batch-reads" });

function safeParseEmbeds(raw: string | null, messageId: string): unknown | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    log.warn("embeds_parse_failed", { messageId, err });
    return undefined;
  }
}

function buildMessageAttachmentsQuery(db: Database, uniqueMessageIds: readonly string[]) {
  return db
    .select({
      ...getTableColumns(communityAttachment),
      uploaderOwnerUserId: user.ownerUserId,
      messageId: communityMessageAttachment.messageId,
      position: communityMessageAttachment.position,
      targetId: communityMessage.channelId,
    })
    .from(communityMessageAttachment)
    .crossJoin(communityAttachment)
    .crossJoin(communityMessage)
    .leftJoin(user, and(eq(user.id, communityAttachment.uploaderId), isNull(user.deletedAt)))
    .where(
      and(
        inArray(communityMessageAttachment.messageId, jsonTextSet(db, uniqueMessageIds)),
        eq(communityAttachment.id, communityMessageAttachment.attachmentId),
        eq(communityMessage.id, communityMessageAttachment.messageId),
      ),
    )
    .orderBy(asc(communityMessageAttachment.position), asc(communityAttachment.createdAt));
}

function buildMessagesByIdsInChannelsQuery(
  db: Database,
  uniqueIds: readonly string[],
  uniqueChannelIds: readonly string[],
) {
  return db
    .select({
      id: communityMessage.id,
      authorId: communityMessage.authorId,
      content: communityMessage.content,
      type: communityMessage.type,
      mentionType: communityMessage.mentionType,
      replyToId: communityMessage.replyToId,
      embeds: communityMessage.embeds,
      createdAt: communityMessage.createdAt,
      deletedAt: communityMessage.deletedAt,
      channelId: communityMessage.channelId,
      authorName: user.name,
      authorImage: user.image,
      authorAvatarVersion: user.avatarVersion,
      authorOwnerUserId: user.ownerUserId,
      seq: communityMessage.seq,
      clientNonce: communityMessage.clientNonce,
      friendshipId: communityMessage.friendshipId,
      discriminator: user.discriminator,
      authorEmail: user.email,
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(
      and(
        inArray(communityMessage.id, jsonTextSet(db, uniqueIds)),
        inArray(sql`+${communityMessage.channelId}`, jsonTextSet(db, uniqueChannelIds)),
      ),
    );
}

type RawBatchedMessageRow = Awaited<ReturnType<typeof buildMessagesByIdsInChannelsQuery>>[number];
export type BatchedMessageRow = Omit<RawBatchedMessageRow, "embeds"> & { embeds: unknown };

function mapParsedMessages(rows: readonly RawBatchedMessageRow[]): BatchedMessageRow[] {
  return rows.map(({ embeds, ...rest }) => ({
    ...rest,
    embeds: safeParseEmbeds(embeds, rest.id),
  }));
}

export type BatchedAttachmentRow = Awaited<ReturnType<typeof buildMessageAttachmentsQuery>>[number];

/**
 * Single D1 batch RPC for `loadApiMessageContext` root wave: fetches
 * attachments, summarized reactions (agg + sample), and optional scope-checked
 * reply targets together so message-context loading never fans out 4+ parallel
 * connections.
 */
export async function batchLoadMessageContext(
  db: Database,
  input: {
    viewerId: string;
    messageIds: readonly string[];
    includeAttachments: boolean;
    includeReactions: boolean;
    replyMessageIds?: readonly string[];
    replyChannelIds?: readonly string[];
  },
): Promise<{
  attachments: BatchedAttachmentRow[];
  reactionsByMessage: Record<string, SummarizedReaction[]>;
  replyRows: BatchedMessageRow[];
}> {
  const uniqueMessageIds = [...new Set(input.messageIds.filter((id) => id.length > 0))];
  const uniqueReplyIds = [...new Set((input.replyMessageIds ?? []).filter((id) => id.length > 0))];
  const uniqueReplyChannelIds = [...new Set((input.replyChannelIds ?? []).filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let replyIdx = -1;
  let boundedSample = 10;

  if (input.includeAttachments && uniqueMessageIds.length > 0) {
    attIdx = statements.length;
    statements.push(buildMessageAttachmentsQuery(db, uniqueMessageIds));
  }
  if (input.includeReactions && uniqueMessageIds.length > 0) {
    const q = buildSummarizeReactionQueries(db, uniqueMessageIds, input.viewerId);
    boundedSample = q.boundedSample;
    aggIdx = statements.length;
    statements.push(q.aggQuery);
    sampleIdx = statements.length;
    statements.push(q.sampleQuery);
  }
  if (uniqueReplyIds.length > 0 && uniqueReplyChannelIds.length > 0) {
    replyIdx = statements.length;
    statements.push(buildMessagesByIdsInChannelsQuery(db, uniqueReplyIds, uniqueReplyChannelIds));
  }

  const results = await runBatchDynamic(db, statements);
  const attachments = attIdx >= 0 ? (results[attIdx] as BatchedAttachmentRow[]) : [];
  const reactionsByMessage = aggIdx >= 0 && sampleIdx >= 0
    ? foldSummarizedReactions(
        results[aggIdx] as ReactionAggRow[],
        results[sampleIdx] as ReactionSampleRow[],
        input.viewerId,
        boundedSample,
      )
    : {};
  const replyRows = replyIdx >= 0
    ? mapParsedMessages(results[replyIdx] as RawBatchedMessageRow[])
    : [];

  return { attachments, reactionsByMessage, replyRows };
}

/**
 * Single D1 batch RPC for `enrichMessages` (`GET /channels/[id]/messages`):
 * collapses attachments, reactions (agg + sample), scope-checked reply targets,
 * child thread channels, latest channel seq, and initial author profiles into
 * one batched round-trip.
 */
export async function batchEnrichChannelMessages(
  db: Database,
  input: {
    channelId: string;
    viewerId: string;
    messageIds: readonly string[];
    replyToIds: readonly string[];
    includeChildChannels: boolean;
    childChannelType: string | null;
    initialProfileIds: readonly string[];
  },
) {
  const uniqueMessageIds = [...new Set(input.messageIds.filter((id) => id.length > 0))];
  const uniqueReplyIds = [...new Set(input.replyToIds.filter((id) => id.length > 0))];
  const uniqueProfileIds = [...new Set(input.initialProfileIds.filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let replyIdx = -1;
  let childIdx = -1;
  let latestSeqIdx = -1;
  let profileIdx = -1;
  let boundedSample = 10;

  if (uniqueMessageIds.length > 0) {
    attIdx = statements.length;
    statements.push(buildMessageAttachmentsQuery(db, uniqueMessageIds));

    const rx = buildSummarizeReactionQueries(db, uniqueMessageIds, input.viewerId);
    boundedSample = rx.boundedSample;
    aggIdx = statements.length;
    statements.push(rx.aggQuery);
    sampleIdx = statements.length;
    statements.push(rx.sampleQuery);
  }
  if (uniqueReplyIds.length > 0) {
    replyIdx = statements.length;
    statements.push(buildMessagesByIdsInChannelsQuery(db, uniqueReplyIds, [input.channelId]));
  }
  if (input.includeChildChannels && uniqueMessageIds.length > 0) {
    childIdx = statements.length;
    statements.push(
      db
        .select(CHANNEL_COLUMNS)
        .from(communityChannel)
        .where(
          and(
            eq(communityChannel.parentChannelId, input.channelId),
            input.childChannelType === null ? undefined : eq(communityChannel.type, input.childChannelType),
            inArray(communityChannel.parentMessageId, jsonTextSet(db, uniqueMessageIds)),
          ),
        )
        .orderBy(...(input.childChannelType === null ? [desc(communityChannel.lastMessageAt)] : [])),
    );
  }

  latestSeqIdx = statements.length;
  statements.push(
    db
      .select({ maxSeq: sql<number | null>`MAX(${communityMessage.seq})`.as("max_seq") })
      .from(communityMessage)
      .where(eq(communityMessage.channelId, input.channelId)),
  );

  if (uniqueProfileIds.length > 0) {
    profileIdx = statements.length;
    statements.push(buildResourceProfilesQuery(db, uniqueProfileIds));
  }

  const results = await runBatchDynamic(db, statements);
  const attachments = attIdx >= 0 ? (results[attIdx] as BatchedAttachmentRow[]) : [];
  const reactionsByMessage = aggIdx >= 0 && sampleIdx >= 0
    ? foldSummarizedReactions(
        results[aggIdx] as ReactionAggRow[],
        results[sampleIdx] as ReactionSampleRow[],
        input.viewerId,
        boundedSample,
      )
    : {};
  const replyRows = replyIdx >= 0
    ? mapParsedMessages(results[replyIdx] as RawBatchedMessageRow[])
    : [];
  const childChannels = childIdx >= 0
    ? (results[childIdx] as Awaited<ReturnType<typeof listChildChannelsByParentMessageIds>>)
    : [];
  const latestSeqRows = results[latestSeqIdx] as Array<{ maxSeq: number | null }>;
  const latestSeq = latestSeqRows[0]?.maxSeq ?? 0;
  const initialProfiles = profileIdx >= 0
    ? parseResourceProfileRows(results[profileIdx] as JoinedResourceProfileRow[])
    : [];

  return {
    attachments,
    reactionsByMessage,
    replyRows,
    childChannels,
    latestSeq,
    initialProfiles,
  };
}

/**
 * Single D1 batch RPC for `readCommunityResourceBundle`: fetches messages
 * (when not prefetched), rail-ordered server summaries, channel memberships,
 * categories, DM peers, initial profiles, and (when messages are prefetched)
 * attachments, reactions, and reply targets in one batched round-trip.
 */
export async function batchReadResourceBundle(
  db: Database,
  input: {
    viewerId: string;
    allowedChannelIds: readonly string[];
    messageIdsToFetch: readonly string[];
    serverIds: readonly string[];
    categoryIds: readonly string[];
    dmIds: readonly string[];
    initialProfileIds: readonly string[];
    contextMessageIds?: readonly string[];
    contextReplyToIds?: readonly string[];
  },
) {
  const uniqueAllowedIds = [...new Set(input.allowedChannelIds.filter((id) => id.length > 0))];
  const uniqueMessageIdsToFetch = [...new Set(input.messageIdsToFetch.filter((id) => id.length > 0))];
  const uniqueServerIds = [...new Set(input.serverIds.filter((id) => id.length > 0))];
  const uniqueCategoryIds = [...new Set(input.categoryIds.filter((id) => id.length > 0))];
  const uniqueDmIds = [...new Set(input.dmIds.filter((id) => id.length > 0))];
  const uniqueProfileIds = [...new Set(input.initialProfileIds.filter((id) => id.length > 0))];
  const uniqueContextMessageIds = [...new Set((input.contextMessageIds ?? []).filter((id) => id.length > 0))];
  const uniqueContextReplyIds = [...new Set((input.contextReplyToIds ?? []).filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let msgIdx = -1;
  let serverIdx = -1;
  let railStartIdx = -1;
  let membershipIdx = -1;
  let categoryIdx = -1;
  let dmPeerIdx = -1;
  let profileIdx = -1;
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let replyIdx = -1;
  let boundedSample = 10;

  if (uniqueMessageIdsToFetch.length > 0 && uniqueAllowedIds.length > 0) {
    msgIdx = statements.length;
    statements.push(buildMessagesByIdsInChannelsQuery(db, uniqueMessageIdsToFetch, uniqueAllowedIds));
  }
  if (uniqueServerIds.length > 0) {
    serverIdx = statements.length;
    statements.push(buildUserServerSummariesByIdsQuery(db, input.viewerId, uniqueServerIds));
    const [memberships, folders, items, rail] = buildServerRailSnapshotStatements(db, input.viewerId);
    railStartIdx = statements.length;
    statements.push(memberships, folders, items, rail);
  }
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
  if (uniqueCategoryIds.length > 0) {
    categoryIdx = statements.length;
    statements.push(
      db
        .select()
        .from(communityCategory)
        .where(inArray(communityCategory.id, jsonTextSet(db, uniqueCategoryIds))),
    );
  }
  if (uniqueDmIds.length > 0) {
    dmPeerIdx = statements.length;
    statements.push(
      db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
        })
        .from(communityChannelMember)
        .where(
          and(
            inArray(communityChannelMember.channelId, jsonTextSet(db, uniqueDmIds)),
            eq(communityChannelMember.relation, "access"),
            ne(communityChannelMember.userId, input.viewerId),
          ),
        ),
    );
  }
  if (uniqueProfileIds.length > 0) {
    profileIdx = statements.length;
    statements.push(buildResourceProfilesQuery(db, uniqueProfileIds));
  }
  if (uniqueContextMessageIds.length > 0) {
    attIdx = statements.length;
    statements.push(buildMessageAttachmentsQuery(db, uniqueContextMessageIds));
    const rx = buildSummarizeReactionQueries(db, uniqueContextMessageIds, input.viewerId);
    boundedSample = rx.boundedSample;
    aggIdx = statements.length;
    statements.push(rx.aggQuery);
    sampleIdx = statements.length;
    statements.push(rx.sampleQuery);
    if (uniqueContextReplyIds.length > 0 && uniqueAllowedIds.length > 0) {
      replyIdx = statements.length;
      statements.push(buildMessagesByIdsInChannelsQuery(db, uniqueContextReplyIds, uniqueAllowedIds));
    }
  }

  const results = await runBatchDynamic(db, statements);

  const messageRows = msgIdx >= 0
    ? mapParsedMessages(results[msgIdx] as RawBatchedMessageRow[])
    : [];
  type ServerSummaryRow = Awaited<ReturnType<typeof buildUserServerSummariesByIdsQuery>>[number];
  const serverRows = serverIdx >= 0 && railStartIdx >= 0
    ? sortServerRailRows(
        projectServerRailSnapshot([
          results[railStartIdx] as Array<{ serverId: string }>,
          results[railStartIdx + 1] as Array<{ id: string; name: string }>,
          results[railStartIdx + 2] as Array<{ folderId: string; serverId: string }>,
          results[railStartIdx + 3] as Array<{ entries: NonNullable<import("../../../community/server-rail").ServerRailState["topOrder"]> }>,
        ]),
        results[serverIdx] as ServerSummaryRow[],
      )
    : [];
  const membershipRows = membershipIdx >= 0
    ? (results[membershipIdx] as Array<{ channelId: string; userId: string; relation: string; source: string }>)
    : [];
  const categories = categoryIdx >= 0
    ? (results[categoryIdx] as Array<typeof communityCategory.$inferSelect>)
    : [];
  const dmPeerRows = dmPeerIdx >= 0
    ? (results[dmPeerIdx] as Array<{ channelId: string; userId: string }>)
    : [];
  const initialProfiles = profileIdx >= 0
    ? parseResourceProfileRows(results[profileIdx] as JoinedResourceProfileRow[])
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
  const contextReplyRows = replyIdx >= 0
    ? mapParsedMessages(results[replyIdx] as RawBatchedMessageRow[])
    : [];

  return {
    messageRows,
    serverRows,
    membershipRows,
    categories,
    dmPeerRows,
    initialProfiles,
    contextAttachments,
    contextReactionsByMessage,
    contextReplyRows,
  };
}

/**
 * Single caller-first SQL query for `GET /api/community/servers/[id]/forum-counts`.
 * Drives from `community_server_member (server_id, user_id)` so non-members
 * return `null` (403) in O(1) with zero forum/channel scans, while members
 * receive exact visible forum unarchived post counts in 1 round-trip.
 */
export async function countVisibleUnarchivedForumPosts(
  db: Database,
  serverId: string,
  userId: string,
): Promise<Record<string, number> | null> {
  const accessMember = alias(communityChannelMember, "forum_count_access");
  const permMember = alias(communityChannelMember, "forum_count_perm");

  const rows = await db
    .select({
      memberRole: communityServerMember.role,
      viewerIsBot: user.isBot,
      channelId: communityChannel.id,
      categoryId: communityChannel.categoryId,
      categoryPrivate: communityCategory.private,
      creatorId: communityChannel.creatorId,
      postingPolicy: communityChannel.postingPolicy,
      botDefaultPermission: communityChannel.botDefaultPermission,
      accessMemberId: accessMember.id,
      permRelation: permMember.relation,
      unarchivedCount: communityForumPostCount.unarchivedCount,
    })
    .from(communityServerMember)
    .leftJoin(user, eq(user.id, communityServerMember.userId))
    .leftJoin(
      communityChannel,
      and(
        eq(communityChannel.serverId, communityServerMember.serverId),
        isNull(communityChannel.parentChannelId),
        eq(communityChannel.type, "forum"),
      ),
    )
    .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
    .leftJoin(
      accessMember,
      and(
        eq(accessMember.channelId, communityChannel.id),
        eq(accessMember.userId, communityServerMember.userId),
        eq(accessMember.relation, "access"),
      ),
    )
    .leftJoin(
      permMember,
      and(
        eq(permMember.channelId, communityChannel.id),
        eq(permMember.userId, communityServerMember.userId),
        inArray(permMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
      ),
    )
    .leftJoin(
      communityForumPostCount,
      and(
        eq(communityForumPostCount.serverId, communityServerMember.serverId),
        eq(communityForumPostCount.channelId, communityChannel.id),
      ),
    )
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, userId),
      ),
    );

  if (rows.length === 0) return null;

  const byChannel = new Map<
    string,
    {
      categoryId: string | null;
      categoryPrivate: number | null;
      creatorId: string | null;
      postingPolicy: string;
      botDefaultPermission: string | null;
      memberRole: string | null;
      viewerIsBot: boolean | null;
      hasAccess: boolean;
      override: ChannelPermissionOverrideRelation | null;
      unarchivedCount: number;
    }
  >();
  for (const row of rows) {
    if (!row.channelId) continue;
    const existing = byChannel.get(row.channelId);
    const nextOverride = isChannelPermissionOverrideRelation(row.permRelation)
      ? row.permRelation
      : null;
    if (!existing) {
      byChannel.set(row.channelId, {
        categoryId: row.categoryId,
        categoryPrivate: row.categoryPrivate,
        creatorId: row.creatorId,
        postingPolicy: row.postingPolicy ?? "everyone",
        botDefaultPermission: row.botDefaultPermission,
        memberRole: row.memberRole,
        viewerIsBot: row.viewerIsBot,
        hasAccess: row.accessMemberId !== null,
        override: nextOverride,
        unarchivedCount: row.unarchivedCount ?? 0,
      });
    } else {
      if (row.accessMemberId !== null) existing.hasAccess = true;
      // Strict precedence matching `channelReadableSql`: `perm_none` always wins
      // if multiple override rows exist for the same (channel_id, user_id).
      if (nextOverride === "perm_none") {
        existing.override = "perm_none";
      } else if (existing.override !== "perm_none" && nextOverride !== null) {
        existing.override = nextOverride;
      }
    }
  }

  const counts: Record<string, number> = {};
  for (const [channelId, ch] of byChannel) {
    const isPrivate = ch.categoryId !== null && ch.categoryPrivate === 1;
    if (isPrivate && ch.creatorId !== userId && !ch.hasAccess) continue;
    const permission = resolveChannelPermission(
      { postingPolicy: ch.postingPolicy, botDefaultPermission: ch.botDefaultPermission },
      { userId, role: ch.memberRole, isBot: Boolean(ch.viewerIsBot) },
      ch.override,
    );
    if (permission === "none") continue;
    counts[channelId] = ch.unarchivedCount;
  }
  return counts;
}

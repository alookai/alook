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
  communityMessageSeq,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { formatCanonicalRef } from "../../../community/cli-contract";
import { formatHandle } from "../../../lib/discriminator";
import type { StoredChannelType } from "../../../lib/community-roles";
import { CHANNEL_COLUMNS, type listChildChannelsByParentMessageIds } from "./channel";
import {
  buildSummarizeReactionQueries,
  foldSummarizedReactions,
  type ReactionAggRow,
  type ReactionSampleRow,
  type SummarizedReaction,
} from "./reaction";
import { scopeForChannel, type ActorVisibilityScope } from "../../../community/actor-egress";
import {
  buildResourceProfilesQuery,
  resolveAndParseResourceProfiles,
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

export function buildMessageAttachmentsQuery(db: Database, uniqueMessageIds: readonly string[]) {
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

export function buildMessagesByIdsInChannelsQuery(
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

export type RawBatchedMessageRow = Awaited<ReturnType<typeof buildMessagesByIdsInChannelsQuery>>[number];
export type BatchedMessageRow = Omit<RawBatchedMessageRow, "embeds"> & { embeds: unknown };

export function mapParsedMessages(rows: readonly RawBatchedMessageRow[]): BatchedMessageRow[] {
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
    authorProfileIds?: readonly string[];
    serverId?: string | null;
    channelType?: string | null;
    profileScope?: ActorVisibilityScope;
  },
): Promise<{
  attachments: BatchedAttachmentRow[];
  reactionsByMessage: Record<string, SummarizedReaction[]>;
  replyRows: BatchedMessageRow[];
  initialProfiles: Awaited<ReturnType<typeof resolveAndParseResourceProfiles>>;
}> {
  const uniqueMessageIds = [...new Set(input.messageIds.filter((id) => id.length > 0))];
  const uniqueReplyIds = [...new Set((input.replyMessageIds ?? []).filter((id) => id.length > 0))];
  const uniqueReplyChannelIds = [...new Set((input.replyChannelIds ?? []).filter((id) => id.length > 0))];
  const uniqueProfileIds = [...new Set((input.authorProfileIds ?? []).filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let replyIdx = -1;
  let profileIdx = -1;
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
  if (uniqueProfileIds.length > 0) {
    profileIdx = statements.length;
    statements.push(buildResourceProfilesQuery(db, uniqueProfileIds, input.serverId));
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
  const rawProfiles = profileIdx >= 0 ? (results[profileIdx] as JoinedResourceProfileRow[]) : [];
  const initialProfiles = await resolveAndParseResourceProfiles(
    db,
    rawProfiles,
    input.profileScope ?? scopeForChannel(input.viewerId, { serverId: input.serverId, type: input.channelType }),
  );

  return { attachments, reactionsByMessage, replyRows, initialProfiles };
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
    serverId?: string | null;
    channelType?: string | null;
    profileScope?: ActorVisibilityScope;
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
    statements.push(buildResourceProfilesQuery(db, uniqueProfileIds, input.serverId));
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
  const rawProfiles = profileIdx >= 0 ? (results[profileIdx] as JoinedResourceProfileRow[]) : [];
  const initialProfiles = await resolveAndParseResourceProfiles(
    db,
    rawProfiles,
    input.profileScope ?? scopeForChannel(input.viewerId, { serverId: input.serverId, type: input.channelType }),
  );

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
    profileServerId?: string | null;
    alwaysHideNonFriendBots?: boolean;
    profileScope?: ActorVisibilityScope;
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
    if (uniqueServerIds.length > 1) {
      const [memberships, folders, items, rail] = buildServerRailSnapshotStatements(db, input.viewerId);
      railStartIdx = statements.length;
      statements.push(memberships, folders, items, rail);
    }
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
    statements.push(buildResourceProfilesQuery(db, uniqueProfileIds, input.profileServerId));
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
  const serverRows = serverIdx >= 0
    ? railStartIdx >= 0
      ? sortServerRailRows(
          projectServerRailSnapshot([
            results[railStartIdx] as Array<{ serverId: string }>,
            results[railStartIdx + 1] as Array<{ id: string; name: string }>,
            results[railStartIdx + 2] as Array<{ folderId: string; serverId: string }>,
            results[railStartIdx + 3] as Array<{ entries: NonNullable<import("../../../community/server-rail").ServerRailState["topOrder"]> }>,
          ]),
          results[serverIdx] as ServerSummaryRow[],
        )
      : (results[serverIdx] as ServerSummaryRow[])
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
  const rawProfiles = profileIdx >= 0 ? (results[profileIdx] as JoinedResourceProfileRow[]) : [];
  const initialProfiles = await resolveAndParseResourceProfiles(
    db,
    rawProfiles,
    input.profileScope
      ?? (input.profileServerId
        ? { kind: "server", serverId: input.profileServerId, viewerId: input.viewerId }
        : { kind: "viewer", viewerId: input.viewerId, alwaysHideNonFriends: input.alwaysHideNonFriendBots }),
  );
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

/**
 * Single-query lookup for `POST /api/community/daemon/enroll-agent`:
 * loads the target bot user row and its binding in one `LEFT JOIN` instead of
 * two sequential D1 reads (`getUserInternal` + `getBotBinding`).
 */
export async function getEnrollableBotForMachine(
  db: Database,
  agentId: string,
): Promise<{
  id: string;
  isBot: boolean;
  ownerUserId: string | null;
  deletedAt: string | null;
  binding: { machineId: string; isActive: boolean } | null;
} | null> {
  const rows = await db
    .select({
      id: user.id,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
      bindingMachineId: communityBotBinding.machineId,
      bindingIsActive: communityBotBinding.isActive,
    })
    .from(user)
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(eq(user.id, agentId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    isBot: row.isBot,
    ownerUserId: row.ownerUserId,
    deletedAt: row.deletedAt,
    binding: row.bindingMachineId !== null
      ? { machineId: row.bindingMachineId, isActive: Boolean(row.bindingIsActive) }
      : null,
  };
}

export type BatchRefChannelInput = {
  id: string;
  name: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
};

/**
 * O(1)-wave batch canonical channel-ref resolver for callers holding a list of
 * already-loaded channels (e.g. `GET /api/community/schedule/events`).
 * Preserves the exact strict null-on-missing-field contract of `resolveChannelRef`.
 */
export async function resolveChannelRefsBatch(
  db: Database,
  viewerId: string,
  channels: readonly BatchRefChannelInput[],
): Promise<Map<string, string>> {
  const uniqueById = new Map<string, BatchRefChannelInput>();
  for (const ch of channels) uniqueById.set(ch.id, ch);
  const list = [...uniqueById.values()];
  const out = new Map<string, string>();
  if (list.length === 0) return out;

  const dmChannelIds: string[] = [];
  const parentChannelIds: string[] = [];
  const parentMessageIds: string[] = [];
  const serverIds = new Set<string>();

  for (const ch of list) {
    const storedType = (ch.type ?? "text") as StoredChannelType;
    if (storedType === "dm") {
      dmChannelIds.push(ch.id);
    } else if (storedType === "group_dm") {
      const ref = formatCanonicalRef({ type: "group_dm", groupId: ch.id });
      if (ref) out.set(ch.id, ref);
    } else if (storedType === "work_thread") {
      const ref = formatCanonicalRef({ type: "work_thread", workThreadId: ch.id });
      if (ref) out.set(ch.id, ref);
    } else if (ch.parentChannelId && ch.parentMessageId) {
      parentChannelIds.push(ch.parentChannelId);
      parentMessageIds.push(ch.parentMessageId);
      if (ch.serverId) serverIds.add(ch.serverId);
    } else if (ch.serverId) {
      serverIds.add(ch.serverId);
    }
  }

  const uniqueParentChannelIds = [...new Set(parentChannelIds)];
  const uniqueParentMessageIds = [...new Set(parentMessageIds)];
  const uniqueServerIds = [...serverIds];

  const statements: BatchItem<"sqlite">[] = [];
  let dmIdx = -1;
  let parentChIdx = -1;
  let parentMsgIdx = -1;
  let serverIdx = -1;

  if (dmChannelIds.length > 0) {
    dmIdx = statements.length;
    statements.push(
      db
        .select({
          channelId: communityChannelMember.channelId,
          name: user.name,
          discriminator: user.discriminator,
        })
        .from(communityChannelMember)
        .innerJoin(user, eq(user.id, communityChannelMember.userId))
        .where(
          and(
            inArray(communityChannelMember.channelId, jsonTextSet(db, dmChannelIds)),
            eq(communityChannelMember.relation, "access"),
            ne(communityChannelMember.userId, viewerId),
          ),
        ),
    );
  }
  if (uniqueParentChannelIds.length > 0) {
    parentChIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          name: communityChannel.name,
          serverId: communityChannel.serverId,
        })
        .from(communityChannel)
        .where(inArray(communityChannel.id, jsonTextSet(db, uniqueParentChannelIds))),
    );
  }
  if (uniqueParentMessageIds.length > 0) {
    parentMsgIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityMessage.id,
          seq: communityMessage.seq,
        })
        .from(communityMessage)
        .where(inArray(communityMessage.id, jsonTextSet(db, uniqueParentMessageIds))),
    );
  }
  if (uniqueServerIds.length > 0) {
    serverIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityServer.id,
          name: communityServer.name,
          discriminator: communityServer.discriminator,
        })
        .from(communityServer)
        .where(inArray(communityServer.id, jsonTextSet(db, uniqueServerIds))),
    );
  }

  const results = statements.length > 0 ? await runBatchDynamic(db, statements) : [];

  const dmPeerByChannel = new Map<string, string>();
  if (dmIdx >= 0) {
    for (const row of results[dmIdx] as Array<{ channelId: string; name: string; discriminator: string }>) {
      if (!dmPeerByChannel.has(row.channelId)) {
        dmPeerByChannel.set(row.channelId, formatHandle(row.name, row.discriminator));
      }
    }
  }

  const parentChannelById = new Map<string, { id: string; type: string | null; name: string | null; serverId: string | null }>();
  if (parentChIdx >= 0) {
    for (const row of results[parentChIdx] as Array<{ id: string; type: string | null; name: string | null; serverId: string | null }>) {
      parentChannelById.set(row.id, row);
    }
  }

  const parentSeqById = new Map<string, number>();
  if (parentMsgIdx >= 0) {
    for (const row of results[parentMsgIdx] as Array<{ id: string; seq: number }>) {
      parentSeqById.set(row.id, row.seq);
    }
  }

  const serverHandleById = new Map<string, string>();
  if (serverIdx >= 0) {
    for (const row of results[serverIdx] as Array<{ id: string; name: string; discriminator: string }>) {
      serverHandleById.set(row.id, formatHandle(row.name, row.discriminator));
    }
  }

  // Edge case: thread whose parent channel belongs to a serverId not on the child row.
  const extraServerIds = [
    ...new Set(
      [...parentChannelById.values()]
        .map((p) => p.serverId)
        .filter((sid): sid is string => sid !== null && sid.length > 0 && !serverHandleById.has(sid)),
    ),
  ];
  if (extraServerIds.length > 0) {
    const extraServers = await db
      .select({
        id: communityServer.id,
        name: communityServer.name,
        discriminator: communityServer.discriminator,
      })
      .from(communityServer)
      .where(inArray(communityServer.id, jsonTextSet(db, extraServerIds)));
    for (const row of extraServers) {
      serverHandleById.set(row.id, formatHandle(row.name, row.discriminator));
    }
  }

  for (const ch of list) {
    if (out.has(ch.id)) continue;
    const storedType = (ch.type ?? "text") as StoredChannelType;
    if (storedType === "dm") {
      const peerSegment = dmPeerByChannel.get(ch.id);
      if (!peerSegment) continue;
      const ref = formatCanonicalRef({ type: "dm", peerSegment });
      if (ref) out.set(ch.id, ref);
      continue;
    }
    if (ch.parentChannelId && ch.parentMessageId) {
      const parent = parentChannelById.get(ch.parentChannelId);
      const rootSeq = parentSeqById.get(ch.parentMessageId);
      if (!parent || rootSeq === undefined) continue;
      if (parent.type === "group_dm") {
        const ref = formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq });
        if (ref) out.set(ch.id, ref);
        continue;
      }
      if (!parent.serverId) continue;
      const serverHandle = serverHandleById.get(parent.serverId);
      if (!serverHandle) continue;
      const ref = formatCanonicalRef({ type: "thread", serverHandle, parentName: parent.name ?? undefined, rootSeq });
      if (ref) out.set(ch.id, ref);
      continue;
    }
    if (!ch.serverId) continue;
    const serverHandle = serverHandleById.get(ch.serverId);
    if (!serverHandle) continue;
    const ref = formatCanonicalRef({ type: storedType, serverHandle, name: ch.name ?? undefined });
    if (ref) out.set(ch.id, ref);
  }

  return out;
}

function buildNonceReplayQuery(db: Database, authorId: string, clientNonce: string) {
  return db
    .select({
      id: communityMessage.id, authorId: communityMessage.authorId, content: communityMessage.content,
      type: communityMessage.type, mentionType: communityMessage.mentionType, replyToId: communityMessage.replyToId,
      embeds: communityMessage.embeds, createdAt: communityMessage.createdAt, deletedAt: communityMessage.deletedAt,
      channelId: communityMessage.channelId, authorName: user.name, authorImage: user.image,
      authorAvatarVersion: user.avatarVersion, authorOwnerUserId: user.ownerUserId,
      seq: communityMessage.seq, clientNonce: communityMessage.clientNonce, authorEmail: user.email,
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(eq(communityMessage.authorId, authorId), eq(communityMessage.clientNonce, clientNonce)))
    .limit(1);
}

function buildReplyTargetBySeqQuery(db: Database, channelId: string, seq: number) {
  return db
    .select({
      id: communityMessage.id, authorId: communityMessage.authorId, content: communityMessage.content,
      createdAt: communityMessage.createdAt, channelId: communityMessage.channelId, seq: communityMessage.seq,
      replyToId: communityMessage.replyToId, type: communityMessage.type, embeds: communityMessage.embeds,
      deletedAt: communityMessage.deletedAt, authorName: user.name, authorDiscriminator: user.discriminator,
    })
    .from(communityMessage)
    .leftJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(eq(communityMessage.channelId, channelId), eq(communityMessage.seq, seq)))
    .limit(1);
}

export async function batchBotSendPreflight(
  db: Database,
  input: {
    authorId: string;
    channelId: string;
    clientNonce?: string;
    requireAlignment: boolean;
    replyToSeq?: number;
  },
) {
  const statements: BatchItem<"sqlite">[] = [];
  let replayIdx = -1;
  let seqIdx = -1;
  let readStateIdx = -1;
  let replyIdx = -1;

  if (input.clientNonce !== undefined) {
    replayIdx = statements.length;
    statements.push(buildNonceReplayQuery(db, input.authorId, input.clientNonce));
  }
  if (input.requireAlignment) {
    seqIdx = statements.length;
    statements.push(
      db.select({ nextSeq: communityMessageSeq.nextSeq }).from(communityMessageSeq).where(eq(communityMessageSeq.channelId, input.channelId)).limit(1),
    );
    readStateIdx = statements.length;
    statements.push(
      db.select({ lastReadSeq: communityReadState.lastReadSeq }).from(communityReadState)
        .where(and(eq(communityReadState.userId, input.authorId), eq(communityReadState.channelId, input.channelId)))
        .limit(1),
    );
  }
  if (input.replyToSeq !== undefined) {
    replyIdx = statements.length;
    statements.push(buildReplyTargetBySeqQuery(db, input.channelId, input.replyToSeq));
  }

  const results = await runBatchDynamic(db, statements);
  type RawReplay = Awaited<ReturnType<typeof buildNonceReplayQuery>>[number];
  type RawReply = Awaited<ReturnType<typeof buildReplyTargetBySeqQuery>>[number];
  const rawReplay = replayIdx >= 0 ? ((results[replayIdx] as RawReplay[])[0] ?? null) : null;
  const replayRow = rawReplay ? { ...rawReplay, embeds: safeParseEmbeds(rawReplay.embeds, rawReplay.id) } : null;
  const latestSeq = seqIdx >= 0 ? ((results[seqIdx] as Array<{ nextSeq: number }>)[0]?.nextSeq ?? 0) : undefined;
  const readState = readStateIdx >= 0 ? ((results[readStateIdx] as Array<{ lastReadSeq: number }>)[0] ?? null) : null;
  const replyTarget = replyIdx >= 0 ? ((results[replyIdx] as RawReply[])[0] ?? null) : undefined;
  return { replayRow, latestSeq, readState, replyTarget };
}

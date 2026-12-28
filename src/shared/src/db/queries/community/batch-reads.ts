import { and, desc, eq, getTableColumns, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  accountChannelCursor,
  communityAttachment,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityForumPostCount,
  communityMessage,
  communityMessageAttachment,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
  createBatchPlan,
  dedupNonEmptyIds,
  type BatchPlan,
  type BatchPlanResults,
} from "../../batch";
import { jsonTextSet } from "../json-set";
import { formatCanonicalRef } from "../../../community/cli-contract";
import { formatHandle } from "../../../lib/discriminator";
import type { StoredChannelType } from "../../../lib/community-roles";
import { CHANNEL_COLUMNS } from "./channel";
import {
  buildMessagesWithAuthorProfilesByIdsInChannelsQuery,
  extractAuthorProfileRows,
  listedMessageProjection,
  stripReplyAuthorProfileFields,
  type RawBatchedMessageWithProfileRow,
} from "./message";
import {
  buildSummarizeReactionsQuery,
  foldSummarizedReactions,
  type SummarizedReaction,
} from "./reaction";
export { batchResolveAudienceAndPush } from "./notification-eligibility";
import { scopeForChannel, type ActorVisibilityScope } from "../../../community/actor-egress";
import {
  buildGetProfileQuery,
  buildResourceProfilesQuery,
  resolveAndParseResourceProfiles,
  type JoinedResourceProfileRow,
} from "./user-profile";
import { buildGetUserSelfQuery, type PublicUser } from "../user";
import { buildGetPendingFirstHumanMessageQuery } from "../product-analytics";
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
import {
  addBundleExtraContextSlots,
  type BundleQuestionTarget,
} from "./batch-bundle-context";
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
    );
}

export function sortBatchedAttachments<T extends { position: number; createdAt: string }>(
  rows: readonly T[],
): T[] {
  return rows.length <= 1
    ? [...rows]
    : [...rows].sort((a, b) => a.position - b.position || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

export function buildMessagesByIdsInChannelsQuery(
  db: Database,
  uniqueIds: readonly string[],
  uniqueChannelIds: readonly string[],
) {
  return db
    .select({
      ...listedMessageProjection,
      discriminator: user.discriminator,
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

export function mapParsedMessages(
  rows: readonly (RawBatchedMessageRow | RawBatchedMessageWithProfileRow)[],
): BatchedMessageRow[] {
  return rows.map((row) => {
    const base = stripReplyAuthorProfileFields(row) as RawBatchedMessageRow;
    return { ...base, embeds: safeParseEmbeds(base.embeds, base.id) };
  });
}

export type BatchedAttachmentRow = Awaited<ReturnType<typeof buildMessageAttachmentsQuery>>[number];

export function mergeChannelPermissionOverride(
  prev: ChannelPermissionOverrideRelation | null | undefined,
  next: ChannelPermissionOverrideRelation | null | undefined,
): ChannelPermissionOverrideRelation | null {
  if (!next) return prev ?? null;
  if (next === "perm_none" || prev === "perm_none") return "perm_none";
  if (next === "perm_read" || prev === "perm_read") return "perm_read";
  return "poster";
}

export function addReactionSummarySlots(
  plan: BatchPlan,
  db: Database,
  uniqueMessageIds: readonly string[],
  viewerId: string,
) {
  if (uniqueMessageIds.length === 0) {
    return { read: (): Record<string, SummarizedReaction[]> => ({}) };
  }
  const rxSlot = plan.add(buildSummarizeReactionsQuery(db, uniqueMessageIds));
  return {
    read: (res: BatchPlanResults) => foldSummarizedReactions(res.get(rxSlot), viewerId),
  };
}

function addBaseMessageEnrichmentSlots(
  plan: BatchPlan,
  db: Database,
  input: {
    viewerId: string;
    uniqueMessageIds: readonly string[];
    uniqueReplyIds: readonly string[];
    replyChannelIds: readonly string[];
    includeAttachments?: boolean;
    includeReactions?: boolean;
    includeReplyAuthorProfiles?: boolean;
    includeReplyMedia?: boolean;
    serverId?: string | null;
  },
) {
  const mediaIdsFor = (includeRoot: boolean | undefined) =>
    includeRoot !== false
      ? (input.includeReplyMedia ? dedupNonEmptyIds([...input.uniqueMessageIds, ...input.uniqueReplyIds]) : input.uniqueMessageIds)
      : (input.includeReplyMedia ? input.uniqueReplyIds : []);
  const attachmentIds = mediaIdsFor(input.includeAttachments);
  const reactionIds = mediaIdsFor(input.includeReactions);
  const attSlot = plan.addIf(attachmentIds.length > 0, () => buildMessageAttachmentsQuery(db, attachmentIds), []);
  const reactionSlots = reactionIds.length > 0
    ? addReactionSummarySlots(plan, db, reactionIds, input.viewerId)
    : { read: (): Record<string, SummarizedReaction[]> => ({}) };
  const replySlot = plan.addIf(
    input.uniqueReplyIds.length > 0 && input.replyChannelIds.length > 0,
    () => input.includeReplyAuthorProfiles
      ? buildMessagesWithAuthorProfilesByIdsInChannelsQuery(db, input.uniqueReplyIds, input.replyChannelIds, input.serverId)
      : buildMessagesByIdsInChannelsQuery(db, input.uniqueReplyIds, input.replyChannelIds),
    [],
  );
  return {
    read: (res: BatchPlanResults) => {
      const rawReplyRows = res.get(replySlot);
      return {
        attachments: sortBatchedAttachments(res.get(attSlot)),
        reactionsByMessage: reactionSlots.read(res),
        replyRows: mapParsedMessages(rawReplyRows),
        replyAuthorProfileRows: input.includeReplyAuthorProfiles
          ? extractAuthorProfileRows(rawReplyRows as RawBatchedMessageWithProfileRow[], Boolean(input.serverId))
          : [],
      };
    },
  };
}

export function addChannelEnrichmentSlots(
  plan: BatchPlan,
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
    prefetchedLatestSeq?: number;
  },
) {
  const uniqueMessageIds = dedupNonEmptyIds(input.messageIds);
  const uniqueReplyIds = dedupNonEmptyIds(input.replyToIds);
  const uniqueProfileIds = dedupNonEmptyIds(input.initialProfileIds);

  const base = addBaseMessageEnrichmentSlots(plan, db, {
    viewerId: input.viewerId,
    uniqueMessageIds,
    uniqueReplyIds,
    replyChannelIds: [input.channelId],
    includeReplyAuthorProfiles: true,
    includeReplyMedia: true,
    serverId: input.serverId,
  });
  const childSlot = plan.addIf(
    input.includeChildChannels && uniqueMessageIds.length > 0,
    () =>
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
    [],
  );
  const latestSeqSlot = plan.addIf(input.prefetchedLatestSeq === undefined, () =>
    db.select({ maxSeq: sql<number | null>`MAX(${communityMessage.seq})`.as("max_seq") })
      .from(communityMessage).where(eq(communityMessage.channelId, input.channelId)),
  );
  const profileSlot = plan.addIf(
    uniqueProfileIds.length > 0,
    () => buildResourceProfilesQuery(db, uniqueProfileIds, input.serverId),
    [],
  );

  return {
    async read(res: BatchPlanResults, extraRawProfiles: readonly JoinedResourceProfileRow[] = []) {
      const baseData = base.read(res);
      const rawProfilesById = new Map<string, JoinedResourceProfileRow>();
      for (const row of [...res.get(profileSlot), ...baseData.replyAuthorProfileRows, ...extraRawProfiles]) {
        if (!rawProfilesById.has(row.id)) rawProfilesById.set(row.id, row);
      }
      const combinedProfiles = [...rawProfilesById.values()];
      const initialProfiles = combinedProfiles.length === 0
        ? []
        : await resolveAndParseResourceProfiles(
            db, combinedProfiles,
            input.profileScope ?? scopeForChannel(input.viewerId, { serverId: input.serverId, type: input.channelType }),
          );
      const queriedLatestSeq = res.get(latestSeqSlot)?.[0]?.maxSeq;
      return {
        attachments: baseData.attachments,
        reactionsByMessage: baseData.reactionsByMessage,
        replyRows: baseData.replyRows,
        childChannels: res.get(childSlot),
        latestSeq: queriedLatestSeq !== undefined ? (queriedLatestSeq ?? 0) : (input.prefetchedLatestSeq ?? 0),
        initialProfiles,
      };
    },
  };
}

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
    includeReplyMedia?: boolean;
    includeReplyAuthorProfiles?: boolean;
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
  const uniqueProfileIds = dedupNonEmptyIds(input.authorProfileIds);
  const plan = createBatchPlan();
  const base = addBaseMessageEnrichmentSlots(plan, db, {
    viewerId: input.viewerId,
    uniqueMessageIds: dedupNonEmptyIds(input.messageIds),
    includeAttachments: input.includeAttachments,
    includeReactions: input.includeReactions,
    uniqueReplyIds: dedupNonEmptyIds(input.replyMessageIds),
    replyChannelIds: dedupNonEmptyIds(input.replyChannelIds),
    includeReplyMedia: input.includeReplyMedia,
    includeReplyAuthorProfiles: input.includeReplyAuthorProfiles,
    serverId: input.serverId,
  });
  const profileSlot = plan.addIf(
    uniqueProfileIds.length > 0,
    () => buildResourceProfilesQuery(db, uniqueProfileIds, input.serverId),
    [],
  );

  const res = await plan.execute(db);
  const baseData = base.read(res);
  const rawProfilesById = new Map<string, JoinedResourceProfileRow>();
  for (const row of [...res.get(profileSlot), ...baseData.replyAuthorProfileRows]) {
    if (!rawProfilesById.has(row.id)) rawProfilesById.set(row.id, row);
  }
  const combinedProfiles = [...rawProfilesById.values()];
  const initialProfiles = combinedProfiles.length === 0
    ? []
    : await resolveAndParseResourceProfiles(
        db,
        combinedProfiles,
        input.profileScope ?? scopeForChannel(input.viewerId, { serverId: input.serverId, type: input.channelType }),
      );
  return { ...baseData, initialProfiles };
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
    prefetchedLatestSeq?: number;
  },
) {
  const plan = createBatchPlan();
  const slots = addChannelEnrichmentSlots(plan, db, input);
  return slots.read(await plan.execute(db));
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
    contextQuestionMessages?: readonly BundleQuestionTarget[];
    profileServerId?: string | null;
    alwaysHideNonFriendBots?: boolean;
    profileScope?: ActorVisibilityScope;
    skipMemberships?: boolean;
  },
) {
  const uniqueAllowedIds = dedupNonEmptyIds(input.allowedChannelIds);
  const uniqueMessageIdsToFetch = dedupNonEmptyIds(input.messageIdsToFetch);
  const uniqueServerIds = dedupNonEmptyIds(input.serverIds);
  const uniqueCategoryIds = dedupNonEmptyIds(input.categoryIds);
  const uniqueDmIds = dedupNonEmptyIds(input.dmIds);
  const uniqueProfileIds = dedupNonEmptyIds(input.initialProfileIds);
  const uniqueContextMessageIds = dedupNonEmptyIds(input.contextMessageIds);
  const uniqueContextReplyIds = dedupNonEmptyIds(input.contextReplyToIds);

  const plan = createBatchPlan();
  const msgSlot = plan.addIf(
    uniqueMessageIdsToFetch.length > 0 && uniqueAllowedIds.length > 0,
    () => buildMessagesByIdsInChannelsQuery(db, uniqueMessageIdsToFetch, uniqueAllowedIds),
    [],
  );
  const serverSlot = plan.addIf(
    uniqueServerIds.length > 0,
    () => buildUserServerSummariesByIdsQuery(db, input.viewerId, uniqueServerIds),
    [],
  );
  const railSlot = plan.addTupleIf(
    uniqueServerIds.length > 1,
    () => buildServerRailSnapshotStatements(db, input.viewerId),
  );
  const membershipSlot = plan.addIf(
    !input.skipMemberships && uniqueAllowedIds.length > 0,
    () =>
      db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
          relation: communityChannelMember.relation,
          source: communityChannelMember.source,
        })
        .from(communityChannelMember)
        .where(and(
          eq(communityChannelMember.userId, input.viewerId),
          sql`${communityChannelMember.relation} IN ('access', 'notify')`,
          inArray(communityChannelMember.channelId, jsonTextSet(db, uniqueAllowedIds)),
        )),
    [],
  );
  const categorySlot = plan.addIf(
    uniqueCategoryIds.length > 0,
    () => db.select().from(communityCategory).where(inArray(communityCategory.id, jsonTextSet(db, uniqueCategoryIds))),
    [],
  );
  const dmPeerSlot = plan.addIf(
    uniqueDmIds.length > 0,
    () =>
      db
        .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
        .from(communityChannelMember)
        .where(and(
          inArray(communityChannelMember.channelId, jsonTextSet(db, uniqueDmIds)),
          eq(communityChannelMember.relation, "access"),
          ne(communityChannelMember.userId, input.viewerId),
        )),
    [],
  );
  const profileSlot = plan.addIf(
    uniqueProfileIds.length > 0,
    () => buildResourceProfilesQuery(db, uniqueProfileIds, input.profileServerId),
    [],
  );
  const contextSlots = uniqueContextMessageIds.length > 0
    ? addBaseMessageEnrichmentSlots(plan, db, {
        viewerId: input.viewerId,
        uniqueMessageIds: uniqueContextMessageIds,
        uniqueReplyIds: uniqueContextReplyIds,
        replyChannelIds: uniqueAllowedIds,
      })
    : null;
  const extraContextSlots = addBundleExtraContextSlots(plan, db, {
    viewerId: input.viewerId,
    uniqueFetchIds: uniqueMessageIdsToFetch,
    uniqueAllowedIds,
    uniqueContextMessageIds,
    uniqueContextReplyIds,
    contextQuestionMessages: input.contextQuestionMessages,
  });

  const res = await plan.execute(db);
  const rawServers = res.get(serverSlot);
  const railSnapshot = res.get(railSlot);
  const serverRows = railSnapshot
    ? sortServerRailRows(projectServerRailSnapshot(railSnapshot), rawServers)
    : rawServers;
  const rawProfiles = res.get(profileSlot);
  const initialProfiles = rawProfiles.length === 0
    ? []
    : await resolveAndParseResourceProfiles(
        db,
        rawProfiles,
        input.profileScope
          ?? (input.profileServerId
            ? { kind: "server", serverId: input.profileServerId, viewerId: input.viewerId }
            : { kind: "viewer", viewerId: input.viewerId, alwaysHideNonFriends: input.alwaysHideNonFriendBots }),
      );
  const context = contextSlots?.read(res);
  const { inferred, questionHydration } = extraContextSlots.read(res);

  return {
    messageRows: mapParsedMessages(res.get(msgSlot)),
    serverRows,
    membershipRows: res.get(membershipSlot),
    categories: res.get(categorySlot),
    dmPeerRows: res.get(dmPeerSlot),
    initialProfiles,
    contextAttachments: inferred?.replyAttachments.length
      ? sortBatchedAttachments([...(context?.attachments ?? []), ...inferred.replyAttachments])
      : (context?.attachments ?? []),
    contextReactionsByMessage: inferred
      ? { ...(context?.reactionsByMessage ?? {}), ...inferred.replyReactionsByMessage }
      : (context?.reactionsByMessage ?? {}),
    contextReplyRows: inferred ? mapParsedMessages(inferred.rawReplyRows) : (context?.replyRows ?? []),
    contextIncludesReplyMedia: Boolean(inferred),
    ...(questionHydration ? {
      contextRespondedUserIdsByMessageId: questionHydration.respondedUserIdsByMessageId,
      contextDismissedQuestionMessageIds: questionHydration.dismissedQuestionMessageIds,
    } : {}),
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
      existing.override = mergeChannelPermissionOverride(existing.override, nextOverride);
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
    } else if (ch.parentChannelId && ch.parentMessageId) {
      parentChannelIds.push(ch.parentChannelId);
      parentMessageIds.push(ch.parentMessageId);
      if (!ch.serverId) dmChannelIds.push(ch.parentChannelId);
      if (ch.serverId) serverIds.add(ch.serverId);
    } else if (ch.serverId) {
      serverIds.add(ch.serverId);
    }
  }

  const uniqueParentChannelIds = [...new Set(parentChannelIds)];
  const uniqueParentMessageIds = [...new Set(parentMessageIds)];
  const uniqueServerIds = [...serverIds];

  const plan = createBatchPlan();
  const dmSlot = plan.addIf(
    dmChannelIds.length > 0,
    () =>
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
            inArray(communityChannelMember.channelId, jsonTextSet(db, [...new Set(dmChannelIds)])),
            eq(communityChannelMember.relation, "access"),
            ne(communityChannelMember.userId, viewerId),
          ),
        ),
    [],
  );
  const parentChSlot = plan.addIf(
    uniqueParentChannelIds.length > 0,
    () =>
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          name: communityChannel.name,
          serverId: communityChannel.serverId,
        })
        .from(communityChannel)
        .where(inArray(communityChannel.id, jsonTextSet(db, uniqueParentChannelIds))),
    [],
  );
  const parentMsgSlot = plan.addIf(
    uniqueParentMessageIds.length > 0,
    () =>
      db
        .select({
          id: communityMessage.id,
          seq: communityMessage.seq,
        })
        .from(communityMessage)
        .where(inArray(communityMessage.id, jsonTextSet(db, uniqueParentMessageIds))),
    [],
  );
  const serverSlot = plan.addIf(
    uniqueServerIds.length > 0,
    () =>
      db
        .select({
          id: communityServer.id,
          name: communityServer.name,
          discriminator: communityServer.discriminator,
        })
        .from(communityServer)
        .where(inArray(communityServer.id, jsonTextSet(db, uniqueServerIds))),
    [],
  );

  const res = await plan.execute(db);

  const dmPeerByChannel = new Map<string, string>();
  for (const row of res.get(dmSlot)) {
    if (!dmPeerByChannel.has(row.channelId)) {
      dmPeerByChannel.set(row.channelId, formatHandle(row.name, row.discriminator));
    }
  }

  const parentChannelById = new Map(res.get(parentChSlot).map((row) => [row.id, row]));
  const parentSeqById = new Map(res.get(parentMsgSlot).map((row) => [row.id, row.seq]));
  const serverHandleById = new Map(
    res.get(serverSlot).map((row) => [row.id, formatHandle(row.name, row.discriminator)]),
  );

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
      if (parent.type === "group_dm" || parent.type === "dm") {
        const ref = parent.type === "group_dm"
          ? formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq })
          : formatCanonicalRef({ type: "thread", peerSegment: dmPeerByChannel.get(parent.id), rootSeq });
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
      id: communityMessage.id, authorId: communityMessage.authorId, authorRole: communityMessage.authorRole, content: communityMessage.content,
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
  const plan = createBatchPlan();
  const replaySlot = plan.addIf(
    input.clientNonce !== undefined,
    () => buildNonceReplayQuery(db, input.authorId, input.clientNonce!),
  );
  const seqSlot = plan.addIf(
    input.requireAlignment,
    () =>
      db
        .select({ nextSeq: communityChannel.lastSeq })
        .from(communityChannel)
        .where(eq(communityChannel.id, input.channelId))
        .limit(1),
  );
  const readStateSlot = plan.addIf(
    input.requireAlignment,
    () =>
      db
        .select({
          lastReadSeq: sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`.as("last_read_seq"),
        })
        .from(accountChannelCursor)
        .where(and(eq(accountChannelCursor.accountId, input.authorId), eq(accountChannelCursor.channelId, input.channelId)))
        .limit(1),
  );
  const replySlot = plan.addIf(
    input.replyToSeq !== undefined,
    () => buildReplyTargetBySeqQuery(db, input.channelId, input.replyToSeq!),
  );

  const res = await plan.execute(db);
  const rawReplay = res.get(replaySlot)?.[0] ?? null;
  const replayRow = rawReplay ? { ...rawReplay, embeds: safeParseEmbeds(rawReplay.embeds, rawReplay.id) } : null;
  const seqRows = res.get(seqSlot);
  const latestSeq = seqRows !== undefined ? (seqRows[0]?.nextSeq ?? 0) : undefined;
  const readState = res.get(readStateSlot)?.[0] ?? null;
  const replyRows = res.get(replySlot);
  const replyTarget = replyRows !== undefined ? (replyRows[0] ?? null) : undefined;
  return { replayRow, latestSeq, readState, replyTarget };
}

export async function batchReadSelfProfile(
  db: Database,
  userId: string,
  options: { includePendingFirstHumanMessage: boolean },
) {
  const plan = createBatchPlan();
  const profileSlot = plan.add(buildGetProfileQuery(db, userId));
  const viewerSlot = plan.add(buildGetUserSelfQuery(db, userId));
  const pendingSlot = plan.addIf(
    options.includePendingFirstHumanMessage,
    () => buildGetPendingFirstHumanMessageQuery(db, userId),
  );
  const res = await plan.execute(db);
  return {
    profile: res.get(profileSlot)?.[0] ?? null,
    viewer: (res.get(viewerSlot)?.[0] as PublicUser | undefined) ?? null,
    pendingFirstHumanMessage: res.get(pendingSlot)?.[0] ?? null,
  };
}

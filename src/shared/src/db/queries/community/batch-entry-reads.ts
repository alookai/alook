import { and, asc, desc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  accountChannelCursor,
  communityChannelPin,
  communityMessage,
  communityMessageTag,
  communityPin,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, runBatch } from "../../batch";
import type { CommunityMessagePosition } from "../../../community/resources";
import type { listChildChannelsByParentMessageIds } from "./channel";
import { isNotSystemMessageSql } from "./system-message-sql";
import {
  addChannelEnrichmentSlots,
  addReactionSummarySlots,
  buildMessageAttachmentsQuery,
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  sortBatchedAttachments,
  type BatchedAttachmentRow,
  type BatchedMessageRow,
} from "./batch-reads";
import {
  buildMessagesWithAuthorProfilesByIdsInChannelsQuery,
  extractAuthorProfileRows,
  listedMessageProjection,
  messageCursorCondition,
  parseEmbeds,
  type ListedMessageRow,
  type RawBatchedMessageWithProfileRow,
} from "./message";
import type { SummarizedReaction } from "./reaction";
import {
  accountReadStateColumns,
  accountReadStateRevisionBuilder,
  channelReadStateBuilder,
  type AccountReadState,
} from "./read-state";
import { type ActorVisibilityScope } from "../../../community/actor-egress";
import {
  buildResourceProfilesQuery,
  parseResourceProfileRows,
  resolveAndParseResourceProfiles,
} from "./user-profile";

export type EntryCoreMode =
  | { kind: "tail"; limit: number; tag?: string }
  | { kind: "anchor_id"; anchorId: string; pageSize?: number; tag?: string }
  | { kind: "anchor_seq"; anchorSeq: number; pageSize?: number; tag?: string }
  | { kind: "read_pointer"; pageSize?: number; tag?: string };

export type EntryAnchorPointer = {
  id: string;
  createdAt: string;
};

export type EntryPrefetchedAround = {
  older: ListedMessageRow[];
  newer: ListedMessageRow[];
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
};

/**
 * Single D1 batch RPC for archived forum post verification (Wave 2b):
 * fetches the parent forum's opener message and its tags together once Wave 2's
 * verified `parentChannel` confirms the parent is an active top-level forum.
 */
export async function batchReadArchivedForumPostOpenerAndTags(
  db: Database,
  parentChannelId: string,
  parentMessageId: string,
): Promise<{
  opener: BatchedMessageRow | null;
  tags: string[];
}> {
  const [openerRows, tagRows] = await runBatch(db, [
    buildMessagesByIdsInChannelsQuery(db, [parentMessageId], [parentChannelId]),
    db
      .select({ tag: communityMessageTag.tag })
      .from(communityMessageTag)
      .where(eq(communityMessageTag.messageId, parentMessageId)),
  ]);
  const opener = mapParsedMessages(openerRows)[0] ?? null;
  return {
    opener,
    tags: tagRows.map((row) => row.tag),
  };
}

/**
 * Single D1 batch RPC for `GET /api/community/channels/:id/messages?entry=1`
 * Wave 3 (non-forum surfaces): collapses read-state revision, channel read
 * state, mode-gated initial message/anchor query (`tail`, `anchor_id`,
 * `anchor_seq`, or `read_pointer`), optional thread opener + opener
 * attachments/reactions, optional thread pin, and optional DM peer profile into
 * one batched round-trip.
 */
export async function batchReadEntryCore(
  db: Database,
  input: {
    viewerId: string;
    channelId: string;
    mode: EntryCoreMode;
    opener?: { parentChannelId: string; parentMessageId: string };
    archivedOpenerId?: string;
    includeThreadPin?: boolean;
    includePinnedMessageIds?: boolean;
    peerUserId?: string;
  },
): Promise<{
  revision: number;
  readState: AccountReadState | null;
  readPointerAnchor?: EntryAnchorPointer | null;
  readPointerAround?: EntryPrefetchedAround;
  anchorAround?: EntryPrefetchedAround;
  tailRows?: ListedMessageRow[];
  anchorRow?: EntryAnchorPointer | null;
  openerRow?: BatchedMessageRow | null;
  openerAttachments: BatchedAttachmentRow[];
  openerReactionsByMessage: Record<string, SummarizedReaction[]>;
  threadPinnedAt?: string | null;
  pinnedMessageIds?: string[];
  peerProfile?: ReturnType<typeof parseResourceProfileRows>[number] | null;
}> {
  const plan = createBatchPlan();
  const revSlot = plan.add(accountReadStateRevisionBuilder(db, input.viewerId));
  const isReadPointerMode = input.mode.kind === "read_pointer";
  const readStateSlot = plan.addIf(
    !isReadPointerMode,
    () => channelReadStateBuilder(db, input.viewerId, input.channelId),
  );
  const readPointerSlot = plan.addIf(isReadPointerMode, () =>
    db
      .select({
        ...accountReadStateColumns(),
        anchorId: sql<string | null>`${communityMessage.id}`.as("read_anchor_id"),
        anchorCreatedAt: sql<string | null>`${communityMessage.createdAt}`.as("read_anchor_created_at"),
        anchorAuthorId: sql<string | null>`${user.id}`.as("read_anchor_author_id"),
      })
      .from(accountChannelCursor)
      .leftJoin(
        communityMessage,
        and(
          eq(communityMessage.id, accountChannelCursor.readMessageId),
          eq(communityMessage.channelId, input.channelId),
        ),
      )
      .leftJoin(user, eq(user.id, communityMessage.authorId))
      .where(
        and(
          eq(accountChannelCursor.accountId, input.viewerId),
          eq(accountChannelCursor.channelId, input.channelId),
          isNotNull(accountChannelCursor.readMessageId),
        ),
      )
      .limit(1),
  );

  const aroundPageSize =
    input.mode.kind !== "tail" && typeof input.mode.pageSize === "number" && input.mode.pageSize > 0
      ? input.mode.pageSize
      : undefined;
  const aroundOlderHalf = aroundPageSize !== undefined ? Math.ceil(aroundPageSize / 2) : 0;
  const aroundNewerHalf = aroundPageSize !== undefined ? Math.floor(aroundPageSize / 2) : 0;
  const aroundTag = input.mode.kind !== "tail" ? input.mode.tag : undefined;
  const entryRpAnchor = db.$with("entry_rp_anchor").as(
    isReadPointerMode
      ? db
          .select({
            anchorId: sql<string>`${communityMessage.id}`.as("anchor_id"),
            anchorCreatedAt: sql<string>`${communityMessage.createdAt}`.as("anchor_created_at"),
          })
          .from(accountChannelCursor)
          .innerJoin(
            communityMessage,
            and(
              eq(communityMessage.id, accountChannelCursor.readMessageId),
              eq(communityMessage.channelId, input.channelId),
            ),
          )
          .innerJoin(user, eq(user.id, communityMessage.authorId))
          .where(
            and(
              eq(accountChannelCursor.accountId, input.viewerId),
              eq(accountChannelCursor.channelId, input.channelId),
              isNotNull(accountChannelCursor.readMessageId),
            ),
          )
          .limit(1)
      : db
          .select({
            anchorId: sql<string>`${communityMessage.id}`.as("anchor_id"),
            anchorCreatedAt: sql<string>`${communityMessage.createdAt}`.as("anchor_created_at"),
          })
          .from(communityMessage)
          .where(
            input.mode.kind === "anchor_id"
              ? and(eq(communityMessage.id, input.mode.anchorId), eq(communityMessage.channelId, input.channelId))
              : input.mode.kind === "anchor_seq"
                ? and(eq(communityMessage.channelId, input.channelId), eq(communityMessage.seq, input.mode.anchorSeq))
                : sql`0 = 1`,
          )
          .limit(1),
  );
  const rpAnchorCreatedAt = sql<string>`(SELECT anchor_created_at FROM entry_rp_anchor)`;
  const rpAnchorId = sql<string>`(SELECT anchor_id FROM entry_rp_anchor)`;
  const selectListedForEntry = (tag?: string, withRpCte = false) => {
    const base = (withRpCte ? db.with(entryRpAnchor) : db)
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id));
    return tag
      ? base.innerJoin(
          communityMessageTag,
          and(
            eq(communityMessageTag.messageId, communityMessage.id),
            eq(communityMessageTag.tag, tag),
          ),
        )
      : base;
  };
  const rpCursor = { createdAt: rpAnchorCreatedAt, id: rpAnchorId };
  const readPointerOlderSlot = plan.addIf(aroundPageSize !== undefined, () =>
    selectListedForEntry(aroundTag, true)
      .where(and(eq(communityMessage.channelId, input.channelId), messageCursorCondition(rpCursor, "lt")))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(aroundOlderHalf + 1),
  );
  const readPointerNewerSlot = plan.addIf(aroundPageSize !== undefined, () =>
    selectListedForEntry(aroundTag, true)
      .where(and(eq(communityMessage.channelId, input.channelId), messageCursorCondition(rpCursor, "gte")))
      .orderBy(asc(communityMessage.createdAt), asc(communityMessage.id))
      .limit(aroundNewerHalf + 2),
  );
  const readPointerTailFallbackSlot = plan.addIf(isReadPointerMode && aroundPageSize !== undefined, () =>
    selectListedForEntry(aroundTag, true)
      .where(
        eq(
          communityMessage.channelId,
          sql<string>`CASE WHEN NOT EXISTS (SELECT 1 FROM entry_rp_anchor) THEN ${input.channelId} ELSE NULL END`,
        ),
      )
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(aroundPageSize! + 1),
  );

  const tailSlot = plan.addIf(input.mode.kind === "tail", () => {
    const mode = input.mode as Extract<EntryCoreMode, { kind: "tail" }>;
    return selectListedForEntry(mode.tag)
      .where(eq(communityMessage.channelId, input.channelId))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(mode.limit);
  });

  const anchorSlot = plan.addIf(
    input.mode.kind === "anchor_id" || input.mode.kind === "anchor_seq",
    () =>
      db
        .select({
          id: communityMessage.id,
          createdAt: communityMessage.createdAt,
        })
        .from(communityMessage)
        .where(
          input.mode.kind === "anchor_id"
            ? and(
                eq(communityMessage.id, input.mode.anchorId),
                eq(communityMessage.channelId, input.channelId),
              )
            : and(
                eq(communityMessage.channelId, input.channelId),
                eq(communityMessage.seq, (input.mode as Extract<EntryCoreMode, { kind: "anchor_seq" }>).anchorSeq),
              ),
        )
        .limit(1),
  );

  const openerMediaId = input.opener?.parentMessageId ?? input.archivedOpenerId;
  const openerMsgSlot = plan.addIf(Boolean(input.opener), () =>
    buildMessagesByIdsInChannelsQuery(
      db,
      [input.opener!.parentMessageId],
      [input.opener!.parentChannelId],
    ),
  );
  const openerAttSlot = plan.addIf(
    Boolean(openerMediaId),
    () => buildMessageAttachmentsQuery(db, [openerMediaId!]),
    [],
  );
  const openerReactionSlots = addReactionSummarySlots(
    plan,
    db,
    openerMediaId ? [openerMediaId] : [],
    input.viewerId,
  );
  const pinSlot = plan.addIf(Boolean(input.includeThreadPin), () =>
    db
      .select({ pinnedAt: communityChannelPin.pinnedAt })
      .from(communityChannelPin)
      .where(
        and(
          eq(communityChannelPin.userId, input.viewerId),
          eq(communityChannelPin.channelId, input.channelId),
        ),
      )
      .limit(1),
  );
  const pinnedMessageIdsSlot = plan.addIf(Boolean(input.includePinnedMessageIds), () =>
    db
      .select({ messageId: communityPin.messageId })
      .from(communityPin)
      .where(eq(communityPin.channelId, input.channelId)),
  );
  const peerSlot = plan.addIf(Boolean(input.peerUserId), () =>
    buildResourceProfilesQuery(db, [input.peerUserId!]),
  );

  const res = await plan.execute(db);
  const rawTail = res.get(tailSlot);
  const rawAnchor = res.get(anchorSlot);
  const rawOpener = res.get(openerMsgSlot);
  const rawPin = res.get(pinSlot);
  const rawPinnedMessageIds = res.get(pinnedMessageIdsSlot);
  const rawPeer = res.get(peerSlot);

  const peerProfile = rawPeer !== undefined
    ? ((await resolveAndParseResourceProfiles(db, rawPeer, {
        kind: "dm",
        viewerId: input.viewerId,
      }))[0] ?? null)
    : undefined;

  const readPointerRow = res.get(readPointerSlot)?.[0] ?? null;
  const readState: AccountReadState | null = isReadPointerMode
    ? readPointerRow
      ? {
          channelId: readPointerRow.channelId,
          lastReadMessageId: readPointerRow.lastReadMessageId,
          lastReadAt: readPointerRow.lastReadAt,
          lastReadSeq: readPointerRow.lastReadSeq,
        }
      : null
    : (res.get(readStateSlot)?.[0] ?? null);
  const readPointerAnchor: EntryAnchorPointer | null | undefined =
    isReadPointerMode && readPointerRow?.lastReadMessageId
      ? readPointerRow.anchorId && readPointerRow.anchorCreatedAt && readPointerRow.anchorAuthorId
        ? { id: readPointerRow.anchorId, createdAt: readPointerRow.anchorCreatedAt }
        : null
      : undefined;
  const rawRpOlder = res.get(readPointerOlderSlot);
  const rawRpNewer = res.get(readPointerNewerSlot);
  const rawRpTailFallback = res.get(readPointerTailFallbackSlot);
  const hasAroundAnchor = isReadPointerMode ? Boolean(readPointerAnchor) : Boolean(rawAnchor?.[0]);
  const prefetchedAround: EntryPrefetchedAround | undefined =
    hasAroundAnchor && aroundPageSize !== undefined && rawRpOlder !== undefined && rawRpNewer !== undefined
      ? (() => {
          const hasMoreOlder = rawRpOlder.length > aroundOlderHalf;
          const older = (hasMoreOlder ? rawRpOlder.slice(0, aroundOlderHalf) : rawRpOlder).map(parseEmbeds);
          const newerBudget = aroundNewerHalf + 1;
          const hasMoreNewer = rawRpNewer.length > newerBudget;
          const newer = (hasMoreNewer ? rawRpNewer.slice(0, newerBudget) : rawRpNewer).map(parseEmbeds);
          return { older, newer, hasMoreOlder, hasMoreNewer };
        })()
      : undefined;
  const readPointerAround = isReadPointerMode ? prefetchedAround : undefined;
  const anchorAround = !isReadPointerMode ? prefetchedAround : undefined;
  const resolvedTailRows =
    rawTail !== undefined
      ? rawTail.map(parseEmbeds)
      : !readPointerAnchor && rawRpTailFallback !== undefined
        ? rawRpTailFallback.map(parseEmbeds)
        : undefined;

  return {
    revision: res.get(revSlot)[0]?.revision ?? 0,
    readState,
    ...(readPointerAnchor !== undefined ? { readPointerAnchor } : {}),
    ...(readPointerAround !== undefined ? { readPointerAround } : {}),
    ...(anchorAround !== undefined ? { anchorAround } : {}),
    ...(resolvedTailRows !== undefined ? { tailRows: resolvedTailRows } : {}),
    ...(rawAnchor !== undefined ? { anchorRow: rawAnchor[0] ?? null } : {}),
    ...(rawOpener !== undefined ? { openerRow: mapParsedMessages(rawOpener)[0] ?? null } : {}),
    openerAttachments: sortBatchedAttachments(res.get(openerAttSlot)),
    openerReactionsByMessage: openerReactionSlots.read(res),
    ...(rawPin !== undefined ? { threadPinnedAt: rawPin[0]?.pinnedAt ?? null } : {}),
    ...(rawPinnedMessageIds !== undefined
      ? { pinnedMessageIds: rawPinnedMessageIds.map((row) => row.messageId) }
      : {}),
    ...(peerProfile !== undefined ? { peerProfile } : {}),
  };
}

/**
 * Single D1 batch RPC for `GET /api/community/channels/:id/messages?entry=1`
 * Wave 4: extends `batchEnrichChannelMessages` with optional opener reply-row
 * resolution and atomic snapshot `newBoundary.target` lookup alongside
 * `MAX(seq)` so Wave 5 profiles and Wave 6 `newBoundary.target` are eliminated.
 */
export async function batchEnrichEntryMessages(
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
    openerReplyTo?: { parentChannelId: string; replyToId: string };
    newBoundary?: { afterSeq: number };
  },
): Promise<{
  attachments: BatchedAttachmentRow[];
  reactionsByMessage: Record<string, SummarizedReaction[]>;
  replyRows: BatchedMessageRow[];
  childChannels: Awaited<ReturnType<typeof listChildChannelsByParentMessageIds>>;
  latestSeq: number;
  initialProfiles: ReturnType<typeof parseResourceProfileRows>;
  openerReplyRows: BatchedMessageRow[];
  newBoundaryTarget: CommunityMessagePosition | null;
}> {
  const plan = createBatchPlan();
  const baseSlots = addChannelEnrichmentSlots(plan, db, input);
  const openerReplySlot = plan.addIf(
    Boolean(input.openerReplyTo),
    () =>
      buildMessagesWithAuthorProfilesByIdsInChannelsQuery(
        db,
        [input.openerReplyTo!.replyToId],
        [input.openerReplyTo!.parentChannelId],
        input.serverId,
      ),
    [],
  );
  const newTargetSlot = plan.addIf(Boolean(input.newBoundary), () => {
    const msgPosCols = {
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      authorId: communityMessage.authorId,
    };
    return db
      .select(msgPosCols)
      .from(communityMessage)
      .where(
        and(
          eq(communityMessage.channelId, input.channelId),
          isNull(communityMessage.deletedAt),
          isNotSystemMessageSql(communityMessage.type),
          ne(communityMessage.authorId, input.viewerId),
          gt(communityMessage.seq, input.newBoundary!.afterSeq),
        ),
      )
      .orderBy(asc(communityMessage.seq))
      .limit(1);
  });

  const res = await plan.execute(db);
  const rawOpenerReplyRows = res.get(openerReplySlot) as RawBatchedMessageWithProfileRow[];
  const base = await baseSlots.read(
    res,
    extractAuthorProfileRows(rawOpenerReplyRows, Boolean(input.serverId)),
  );
  return {
    ...base,
    openerReplyRows: mapParsedMessages(rawOpenerReplyRows),
    newBoundaryTarget: res.get(newTargetSlot)?.[0] ?? null,
  };
}

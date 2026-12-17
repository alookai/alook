import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityChannel,
  communityChannelPin,
  communityMessage,
  communityMessageAttachment,
  communityMessageTag,
  communityReadState,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch, runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import type { CommunityMessagePosition } from "../../../community/resources";
import { CHANNEL_COLUMNS, type listChildChannelsByParentMessageIds } from "./channel";
import {
  buildMessageAttachmentsQuery,
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  type BatchedAttachmentRow,
  type BatchedMessageRow,
  type RawBatchedMessageRow,
} from "./batch-reads";
import {
  listedMessageProjection,
  parseEmbeds,
  type ListedMessageRow,
} from "./message";
import {
  buildSummarizeReactionQueries,
  foldSummarizedReactions,
  type ReactionAggRow,
  type ReactionSampleRow,
  type SummarizedReaction,
} from "./reaction";
import { accountReadStateRevisionBuilder, type AccountReadState } from "./read-state";
import { scopeForChannel, type ActorVisibilityScope } from "../../../community/actor-egress";
import {
  buildResourceProfilesQuery,
  parseResourceProfileRows,
  resolveAndParseResourceProfiles,
  type JoinedResourceProfileRow,
} from "./user-profile";
import {
  isOwnerUnreadCandidateMessage,
  isVisibleWorkThreadMessage,
} from "./work-thread-attention";

export type EntryCoreMode =
  | { kind: "tail"; limit: number; tag?: string }
  | { kind: "anchor_id"; anchorId: string }
  | { kind: "anchor_seq"; anchorSeq: number }
  | { kind: "read_pointer" };

export type EntryAnchorPointer = {
  id: string;
  createdAt: string;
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
    peerUserId?: string;
  },
): Promise<{
  revision: number;
  readState: AccountReadState | null;
  tailRows?: ListedMessageRow[];
  anchorRow?: EntryAnchorPointer | null;
  openerRow?: BatchedMessageRow | null;
  openerAttachments: BatchedAttachmentRow[];
  openerReactionsByMessage: Record<string, SummarizedReaction[]>;
  threadPinnedAt?: string | null;
  peerProfile?: ReturnType<typeof parseResourceProfileRows>[number] | null;
}> {
  const statements: BatchItem<"sqlite">[] = [];

  const revIdx = statements.length;
  statements.push(accountReadStateRevisionBuilder(db, input.viewerId));

  const readStateIdx = statements.length;
  statements.push(
    db
      .select({
        channelId: communityReadState.channelId,
        lastReadMessageId: communityReadState.lastReadMessageId,
        lastReadAt: communityReadState.lastReadAt,
        lastReadSeq: communityReadState.lastReadSeq,
      })
      .from(communityReadState)
      .where(
        and(
          eq(communityReadState.userId, input.viewerId),
          eq(communityReadState.channelId, input.channelId),
        ),
      )
      .limit(1),
  );

  let tailIdx = -1;
  let anchorIdx = -1;
  if (input.mode.kind === "tail") {
    tailIdx = statements.length;
    const base = db
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id));
    statements.push(
      (input.mode.tag
        ? base.innerJoin(
            communityMessageTag,
            and(
              eq(communityMessageTag.messageId, communityMessage.id),
              eq(communityMessageTag.tag, input.mode.tag),
            ),
          )
        : base)
        .where(eq(communityMessage.channelId, input.channelId))
        .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
        .limit(input.mode.limit),
    );
  } else if (input.mode.kind === "anchor_id") {
    anchorIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityMessage.id,
          createdAt: communityMessage.createdAt,
        })
        .from(communityMessage)
        .where(
          and(
            eq(communityMessage.id, input.mode.anchorId),
            eq(communityMessage.channelId, input.channelId),
          ),
        )
        .limit(1),
    );
  } else if (input.mode.kind === "anchor_seq") {
    anchorIdx = statements.length;
    statements.push(
      db
        .select({
          id: communityMessage.id,
          createdAt: communityMessage.createdAt,
        })
        .from(communityMessage)
        .where(
          and(
            eq(communityMessage.channelId, input.channelId),
            eq(communityMessage.seq, input.mode.anchorSeq),
          ),
        )
        .limit(1),
    );
  }

  let openerMsgIdx = -1;
  let openerAttIdx = -1;
  let openerAggIdx = -1;
  let openerSampleIdx = -1;
  let openerBoundedSample = 10;
  const openerMediaId = input.opener?.parentMessageId ?? input.archivedOpenerId;

  if (input.opener) {
    openerMsgIdx = statements.length;
    statements.push(
      buildMessagesByIdsInChannelsQuery(
        db,
        [input.opener.parentMessageId],
        [input.opener.parentChannelId],
      ),
    );
  }
  if (openerMediaId) {
    openerAttIdx = statements.length;
    statements.push(buildMessageAttachmentsQuery(db, [openerMediaId]));
    const rx = buildSummarizeReactionQueries(db, [openerMediaId], input.viewerId);
    openerBoundedSample = rx.boundedSample;
    openerAggIdx = statements.length;
    statements.push(rx.aggQuery);
    openerSampleIdx = statements.length;
    statements.push(rx.sampleQuery);
  }

  let pinIdx = -1;
  if (input.includeThreadPin) {
    pinIdx = statements.length;
    statements.push(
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
  }

  let peerIdx = -1;
  if (input.peerUserId) {
    peerIdx = statements.length;
    statements.push(buildResourceProfilesQuery(db, [input.peerUserId]));
  }

  const results = await runBatchDynamic(db, statements);

  const revision = (results[revIdx] as Array<{ revision: number }>)[0]?.revision ?? 0;
  const readState = (results[readStateIdx] as AccountReadState[])[0] ?? null;

  type RawListedRow = Omit<ListedMessageRow, "embeds"> & { embeds: string | null };
  const tailRows = tailIdx >= 0
    ? (results[tailIdx] as RawListedRow[]).map(parseEmbeds)
    : undefined;
  const anchorRow = anchorIdx >= 0
    ? ((results[anchorIdx] as EntryAnchorPointer[])[0] ?? null)
    : undefined;
  const openerRow = openerMsgIdx >= 0
    ? (mapParsedMessages(results[openerMsgIdx] as RawBatchedMessageRow[])[0] ?? null)
    : undefined;
  const openerAttachments = openerAttIdx >= 0
    ? (results[openerAttIdx] as BatchedAttachmentRow[])
    : [];
  const openerReactionsByMessage = openerAggIdx >= 0 && openerSampleIdx >= 0
    ? foldSummarizedReactions(
        results[openerAggIdx] as ReactionAggRow[],
        results[openerSampleIdx] as ReactionSampleRow[],
        input.viewerId,
        openerBoundedSample,
      )
    : {};
  const threadPinnedAt = pinIdx >= 0
    ? ((results[pinIdx] as Array<{ pinnedAt: string }>)[0]?.pinnedAt ?? null)
    : undefined;
  const peerProfile = peerIdx >= 0
    ? ((await resolveAndParseResourceProfiles(db, results[peerIdx] as JoinedResourceProfileRow[], {
        kind: "dm",
        viewerId: input.viewerId,
      }))[0] ?? null)
    : undefined;

  return {
    revision,
    readState,
    ...(tailRows !== undefined ? { tailRows } : {}),
    ...(anchorRow !== undefined ? { anchorRow } : {}),
    ...(openerRow !== undefined ? { openerRow } : {}),
    openerAttachments,
    openerReactionsByMessage,
    ...(threadPinnedAt !== undefined ? { threadPinnedAt } : {}),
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
    openerReplyTo?: { parentChannelId: string; replyToId: string };
    newBoundary?: { afterSeq: number; isWorkThread: boolean };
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
  const uniqueMessageIds = [...new Set(input.messageIds.filter((id) => id.length > 0))];
  const uniqueReplyIds = [...new Set(input.replyToIds.filter((id) => id.length > 0))];
  const uniqueProfileIds = [...new Set(input.initialProfileIds.filter((id) => id.length > 0))];

  const statements: BatchItem<"sqlite">[] = [];
  let attIdx = -1;
  let aggIdx = -1;
  let sampleIdx = -1;
  let replyIdx = -1;
  let childIdx = -1;
  let profileIdx = -1;
  let openerReplyIdx = -1;
  let newTargetIdx = -1;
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

  const latestSeqIdx = statements.length;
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

  if (input.openerReplyTo) {
    openerReplyIdx = statements.length;
    statements.push(
      buildMessagesByIdsInChannelsQuery(
        db,
        [input.openerReplyTo.replyToId],
        [input.openerReplyTo.parentChannelId],
      ),
    );
  }

  if (input.newBoundary) {
    newTargetIdx = statements.length;
    if (input.newBoundary.isWorkThread) {
      statements.push(
        db
          .select({
            id: communityMessage.id,
            channelId: communityMessage.channelId,
            seq: communityMessage.seq,
            authorId: communityMessage.authorId,
          })
          .from(communityMessage)
          .leftJoin(
            communityMessageAttachment,
            and(
              eq(communityMessageAttachment.messageId, communityMessage.id),
              eq(communityMessageAttachment.position, 0),
            ),
          )
          .where(
            and(
              eq(communityMessage.channelId, input.channelId),
              gt(communityMessage.seq, input.newBoundary.afterSeq),
              isOwnerUnreadCandidateMessage(input.viewerId),
              isVisibleWorkThreadMessage(),
            ),
          )
          .orderBy(asc(communityMessage.seq))
          .limit(1),
      );
    } else {
      statements.push(
        db
          .select({
            id: communityMessage.id,
            channelId: communityMessage.channelId,
            seq: communityMessage.seq,
            authorId: communityMessage.authorId,
          })
          .from(communityMessage)
          .where(
            and(
              eq(communityMessage.channelId, input.channelId),
              isNull(communityMessage.deletedAt),
              sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
              ne(communityMessage.authorId, input.viewerId),
              gt(communityMessage.seq, input.newBoundary.afterSeq),
            ),
          )
          .orderBy(asc(communityMessage.seq))
          .limit(1),
      );
    }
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
  const rawProfileRows = profileIdx >= 0
    ? (results[profileIdx] as JoinedResourceProfileRow[])
    : [];
  const initialProfiles = rawProfileRows.length === 0
    ? []
    : await resolveAndParseResourceProfiles(
        db,
        rawProfileRows,
        input.profileScope ?? scopeForChannel(input.viewerId, { serverId: input.serverId, type: input.channelType }),
      );
  const openerReplyRows = openerReplyIdx >= 0
    ? mapParsedMessages(results[openerReplyIdx] as RawBatchedMessageRow[])
    : [];
  const newBoundaryTarget = newTargetIdx >= 0
    ? ((results[newTargetIdx] as CommunityMessagePosition[])[0] ?? null)
    : null;

  return {
    attachments,
    reactionsByMessage,
    replyRows,
    childChannels,
    latestSeq,
    initialProfiles,
    openerReplyRows,
    newBoundaryTarget,
  };
}

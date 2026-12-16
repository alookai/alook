import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityChannelMember,
  communityMessage,
  communityMessageTag,
  communityReadState,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import {
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  type BatchedMessageRow,
  type RawBatchedMessageRow,
} from "./batch-reads";
import { parseEmbeds } from "./message";
import { accountReadStateRevisionBuilder, type AccountReadState } from "./read-state";
import {
  listForumThreadsByCreatedAt,
  type ForumCreatedAtCursor,
} from "./thread";
import {
  buildPinnedThreadsInParentQuery,
  sortPinnedThreadsInParent,
  type PinnedThreadInParentRow,
} from "./thread-pin";

export type BatchedForumThreadRow = Awaited<
  ReturnType<typeof listForumThreadsByCreatedAt>
>[number];

export type BatchedForumFirstMessageRow = Omit<
  {
    id: string;
    authorId: string;
    content: string | null;
    type: string | null;
    mentionType: string | null;
    replyToId: string | null;
    embeds: string | null;
    createdAt: string;
    deletedAt: string | null;
    channelId: string;
    authorName: string;
    authorImage: string | null;
    authorAvatarVersion: number;
    authorOwnerUserId: string | null;
    seq: number;
    clientNonce: string | null;
  },
  "embeds"
> & { embeds: unknown };

export type BatchedForumParticipantRow = {
  channelId: string;
  userId: string;
  addedAt: string;
  userName: string;
  userImage: string | null;
  userAvatarVersion: number;
  discriminator: string;
  participantCount: number;
};

/**
 * Single D1 batch RPC for Forum Entry / created-at feed Wave 3:
 * collapses read-state snapshot (when requested), viewer pinned threads in the
 * parent forum (via LEFT/INNER JOIN with zero correlated EXISTS), and the
 * canonical `listForumThreadsByCreatedAt` query (preserving its partial-index
 * predicates verbatim) into one round-trip.
 */
export async function batchReadForumEntryCore(
  db: Database,
  input: {
    viewerId?: string;
    parentChannelId: string;
    tag?: string;
    cursor?: ForumCreatedAtCursor;
    limit: number;
    includeReadState: boolean;
  },
): Promise<{
  revision: number;
  readState: AccountReadState | null;
  pinnedRows: PinnedThreadInParentRow[];
  initialRows: BatchedForumThreadRow[];
}> {
  const statements: BatchItem<"sqlite">[] = [];
  let revIdx = -1;
  let readStateIdx = -1;
  let pinnedIdx = -1;

  if (input.includeReadState && input.viewerId) {
    revIdx = statements.length;
    statements.push(accountReadStateRevisionBuilder(db, input.viewerId));

    readStateIdx = statements.length;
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
            eq(communityReadState.channelId, input.parentChannelId),
          ),
        )
        .limit(1),
    );
  }

  const shouldReadPins = Boolean(input.viewerId && input.tag !== FORUM_ARCHIVE_TAG);
  if (shouldReadPins) {
    pinnedIdx = statements.length;
    statements.push(
      buildPinnedThreadsInParentQuery(db, input.viewerId!, input.parentChannelId, {
        tag: input.tag ?? null,
      }),
    );
  }

  const threadsIdx = statements.length;
  statements.push(
    listForumThreadsByCreatedAt(db, {
      parentChannelId: input.parentChannelId,
      ...(input.tag ? { tag: input.tag } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
    }),
  );

  const results = await runBatchDynamic(db, statements);
  const revision = revIdx >= 0
    ? ((results[revIdx] as Array<{ revision: number }>)[0]?.revision ?? 0)
    : 0;
  const readState = readStateIdx >= 0
    ? ((results[readStateIdx] as AccountReadState[])[0] ?? null)
    : null;
  const pinnedRows = pinnedIdx >= 0
    ? sortPinnedThreadsInParent([...(results[pinnedIdx] as PinnedThreadInParentRow[])])
    : [];
  const initialRows = results[threadsIdx] as BatchedForumThreadRow[];

  return { revision, readState, pinnedRows, initialRows };
}

/**
 * Single D1 batch RPC for Forum Entry / created-at feed Wave 4:
 * collapses `parentMessages`, `firstMessages`, `tags`, and ranked top-N
 * `participants` into one batched round-trip.
 */
export async function batchReadForumThreadIncludes(
  db: Database,
  input: {
    parentChannelId: string;
    parentMessageIds: readonly string[];
    threadIds: readonly string[];
    includeParentMessages: boolean;
    includeFirstMessages: boolean;
    includeTags: boolean;
    includeParticipants: boolean;
    participantsLimitPerChannel?: number;
  },
): Promise<{
  parentMessages: BatchedMessageRow[];
  firstMessages: BatchedForumFirstMessageRow[];
  tags: Array<{ messageId: string; tag: string }>;
  participants: BatchedForumParticipantRow[];
}> {
  const uniqueParentMessageIds = [...new Set(input.parentMessageIds.filter((id) => id.length > 0))];
  const uniqueThreadIds = [...new Set(input.threadIds.filter((id) => id.length > 0))];
  const limitPerChannel = input.participantsLimitPerChannel ?? 5;

  const statements: BatchItem<"sqlite">[] = [];
  let parentMsgIdx = -1;
  let firstMsgIdx = -1;
  let tagsIdx = -1;
  let participantStartIdx = -1;
  let participantChunkCount = 0;

  if (input.includeParentMessages && uniqueParentMessageIds.length > 0) {
    parentMsgIdx = statements.length;
    statements.push(
      buildMessagesByIdsInChannelsQuery(db, uniqueParentMessageIds, [input.parentChannelId]),
    );
  }

  if (input.includeFirstMessages && uniqueThreadIds.length > 0) {
    firstMsgIdx = statements.length;
    const encodedChannelIds = JSON.stringify(uniqueThreadIds);
    const targetChannelId = sql<string>`CAST(first_target.value AS TEXT)`;
    const first = db
      .select({
        channelId: targetChannelId.as("first_channel_id"),
        seq: sql<number | null>`(SELECT MIN(first_m.seq) FROM ${communityMessage} AS first_m WHERE first_m.channel_id = ${targetChannelId} AND first_m.deleted_at IS NULL)`.as(
          "first_seq",
        ),
      })
      .from(sql`json_each(${encodedChannelIds}) AS first_target`)
      .as("first_messages");
    statements.push(
      db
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
        })
        .from(first)
        .innerJoin(
          communityMessage,
          and(
            eq(communityMessage.channelId, first.channelId),
            eq(communityMessage.seq, first.seq),
          ),
        )
        .innerJoin(user, eq(user.id, communityMessage.authorId)),
    );
  }

  if (input.includeTags && uniqueParentMessageIds.length > 0) {
    tagsIdx = statements.length;
    statements.push(
      db
        .select({
          messageId: communityMessageTag.messageId,
          tag: communityMessageTag.tag,
        })
        .from(communityMessageTag)
        .where(inArray(communityMessageTag.messageId, jsonTextSet(db, uniqueParentMessageIds))),
    );
  }

  if (input.includeParticipants && uniqueThreadIds.length > 0) {
    const channelIdChunks = chunk(uniqueThreadIds, D1_MAX_IN_PARAMS);
    participantStartIdx = statements.length;
    participantChunkCount = channelIdChunks.length;
    for (const ids of channelIdChunks) {
      const ranked = db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
          addedAt: communityChannelMember.addedAt,
          userName: user.name,
          userImage: user.image,
          userAvatarVersion: user.avatarVersion,
          discriminator: user.discriminator,
          participantCount: sql<number>`count(*) over (partition by ${communityChannelMember.channelId})`.as(
            "participant_count",
          ),
          rank: sql<number>`row_number() over (partition by ${communityChannelMember.channelId} order by ${communityChannelMember.addedAt}, ${communityChannelMember.userId})`.as(
            "participant_rank",
          ),
        })
        .from(communityChannelMember)
        .innerJoin(user, eq(user.id, communityChannelMember.userId))
        .where(
          and(
            inArray(communityChannelMember.channelId, ids),
            eq(communityChannelMember.relation, "notify"),
          ),
        )
        .as("ranked_participants");
      statements.push(
        db
          .select({
            channelId: ranked.channelId,
            userId: ranked.userId,
            addedAt: ranked.addedAt,
            userName: ranked.userName,
            userImage: ranked.userImage,
            userAvatarVersion: ranked.userAvatarVersion,
            discriminator: ranked.discriminator,
            participantCount: ranked.participantCount,
          })
          .from(ranked)
          .where(lte(ranked.rank, limitPerChannel))
          .orderBy(asc(ranked.channelId), asc(ranked.addedAt), asc(ranked.userId)),
      );
    }
  }

  if (statements.length === 0) {
    return {
      parentMessages: [],
      firstMessages: [],
      tags: [],
      participants: [],
    };
  }

  const results = await runBatchDynamic(db, statements);

  type RawFirstMessageRow = Omit<BatchedForumFirstMessageRow, "embeds"> & { embeds: string | null };
  const parentMessages = parentMsgIdx >= 0
    ? mapParsedMessages(results[parentMsgIdx] as RawBatchedMessageRow[])
    : [];
  const firstMessages = firstMsgIdx >= 0
    ? (results[firstMsgIdx] as RawFirstMessageRow[]).map(parseEmbeds)
    : [];
  const tags = tagsIdx >= 0
    ? (results[tagsIdx] as Array<{ messageId: string; tag: string }>)
    : [];
  const participants = participantStartIdx >= 0
    ? (
        results.slice(
          participantStartIdx,
          participantStartIdx + participantChunkCount,
        ) as BatchedForumParticipantRow[][]
      )
        .flat()
        .sort(
          (a, b) =>
            compareAsciiSqliteBinary(a.channelId, b.channelId)
            || compareAsciiSqliteBinary(a.addedAt, b.addedAt)
            || compareAsciiSqliteBinary(a.userId, b.userId),
        )
    : [];

  return { parentMessages, firstMessages, tags, participants };
}

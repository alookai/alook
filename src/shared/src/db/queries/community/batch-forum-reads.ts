import { and, eq, inArray, sql } from "drizzle-orm";
import {
  communityMessage,
  communityMessageTag,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, dedupNonEmptyIds } from "../../batch";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import {
  buildMessagesByIdsInChannelsQuery,
  mapParsedMessages,
  type BatchedMessageRow,
} from "./batch-reads";
import { messageProjection, parseEmbeds } from "./message";
import { accountReadStateRevisionBuilder, channelReadStateBuilder, type AccountReadState } from "./read-state";
import {
  buildRankedThreadParticipantsQuery,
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
  const plan = createBatchPlan();
  const readStateRequested = Boolean(input.includeReadState && input.viewerId);
  const revSlot = plan.addIf(
    readStateRequested,
    () => accountReadStateRevisionBuilder(db, input.viewerId!),
    [],
  );
  const readStateSlot = plan.addIf(
    readStateRequested,
    () => channelReadStateBuilder(db, input.viewerId!, input.parentChannelId),
    [],
  );
  const pinnedSlot = plan.addIf(
    Boolean(input.viewerId && input.tag !== FORUM_ARCHIVE_TAG),
    () =>
      buildPinnedThreadsInParentQuery(db, input.viewerId!, input.parentChannelId, {
        tag: input.tag ?? null,
      }),
    [],
  );
  const threadsSlot = plan.add(
    listForumThreadsByCreatedAt(db, {
      parentChannelId: input.parentChannelId,
      ...(input.tag ? { tag: input.tag } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
    }),
  );

  const res = await plan.execute(db);
  return {
    revision: res.get(revSlot)[0]?.revision ?? 0,
    readState: res.get(readStateSlot)[0] ?? null,
    pinnedRows: sortPinnedThreadsInParent([...res.get(pinnedSlot)]),
    initialRows: res.get(threadsSlot),
  };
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
  const uniqueParentMessageIds = dedupNonEmptyIds(input.parentMessageIds);
  const uniqueThreadIds = dedupNonEmptyIds(input.threadIds);
  const limitPerChannel = input.participantsLimitPerChannel ?? 5;

  const plan = createBatchPlan();
  const parentMsgSlot = plan.addIf(
    input.includeParentMessages && uniqueParentMessageIds.length > 0,
    () => buildMessagesByIdsInChannelsQuery(db, uniqueParentMessageIds, [input.parentChannelId]),
    [],
  );
  const firstMsgSlot = plan.addIf(
    input.includeFirstMessages && uniqueThreadIds.length > 0,
    () => {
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
      return db
        .select({
          ...messageProjection,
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
        .innerJoin(user, eq(user.id, communityMessage.authorId));
    },
    [],
  );
  const tagsSlot = plan.addIf(
    input.includeTags && uniqueParentMessageIds.length > 0,
    () =>
      db
        .select({
          messageId: communityMessageTag.messageId,
          tag: communityMessageTag.tag,
        })
        .from(communityMessageTag)
        .where(inArray(communityMessageTag.messageId, jsonTextSet(db, uniqueParentMessageIds))),
    [],
  );
  const participantsSlot = plan.addChunks(
    input.includeParticipants && uniqueThreadIds.length > 0
      ? chunk(uniqueThreadIds, D1_MAX_IN_PARAMS).map((ids) =>
          buildRankedThreadParticipantsQuery(db, ids, limitPerChannel),
        )
      : [],
  );

  const res = await plan.execute(db);
  return {
    parentMessages: mapParsedMessages(res.get(parentMsgSlot)),
    firstMessages: res.get(firstMsgSlot).map(parseEmbeds),
    tags: res.get(tagsSlot),
    participants: res
      .get(participantsSlot)
      .sort(
        (a, b) =>
          compareAsciiSqliteBinary(a.channelId, b.channelId)
          || compareAsciiSqliteBinary(a.addedAt, b.addedAt)
          || compareAsciiSqliteBinary(a.userId, b.userId),
      ),
  };
}

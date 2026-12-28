import { and, eq, getTableColumns, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { Database } from "../..";
import type { BatchPlan, BatchPlanResults } from "../../batch";
import {
  communityAttachment,
  communityMessage,
  communityMessageAttachment,
  communityQuestionTodo,
  communityReaction,
} from "../../community-schema";
import { user } from "../../schema";
import { listedMessageProjection } from "./message";
import { foldSummarizedReactions, type SummarizedReaction } from "./reaction";

export type BundleQuestionTarget = { id: string; channelId: string };

export function selectBatchedAttachmentsWhere(db: Database, messageIdCond: SQL) {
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
    .where(and(
      messageIdCond,
      eq(communityAttachment.id, communityMessageAttachment.attachmentId),
      eq(communityMessage.id, communityMessageAttachment.messageId),
    ));
}

export function selectMessagesInChannelsWhere(db: Database, idCond: SQL, channelCond: SQL) {
  return db
    .select({ ...listedMessageProjection, discriminator: user.discriminator })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(idCond, channelCond));
}

function addInferredReplySlots(
  plan: BatchPlan,
  db: Database,
  viewerId: string,
  uniqueContextMessageIds: readonly string[],
  uniqueAllowedIds: readonly string[],
) {
  const contextJson = JSON.stringify(uniqueContextMessageIds);
  const allowedJson = JSON.stringify(uniqueAllowedIds);
  const replyIdSubquery = sql`SELECT DISTINCT reply_src.reply_to_id
    FROM ${communityMessage} AS reply_src
    WHERE reply_src.id IN (SELECT CAST(value AS TEXT) FROM json_each(${contextJson}))
      AND +reply_src.channel_id IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))
      AND reply_src.reply_to_id IS NOT NULL`;
  const replyMediaIdSubquery = sql`SELECT DISTINCT reply_tgt.id
    FROM ${communityMessage} AS reply_src
    INNER JOIN ${communityMessage} AS reply_tgt ON reply_tgt.id = reply_src.reply_to_id
    WHERE reply_src.id IN (SELECT CAST(value AS TEXT) FROM json_each(${contextJson}))
      AND +reply_src.channel_id IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))
      AND reply_src.reply_to_id IS NOT NULL
      AND +reply_tgt.channel_id IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))
      AND reply_tgt.deleted_at IS NULL
      AND reply_tgt.id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(${contextJson}))`;

  const replySlot = plan.add(
    selectMessagesInChannelsWhere(
      db,
      sql`${communityMessage.id} IN (${replyIdSubquery})`,
      sql`+${communityMessage.channelId} IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))`,
    ),
  );
  const replyAttSlot = plan.add(
    selectBatchedAttachmentsWhere(
      db,
      sql`${communityMessageAttachment.messageId} IN (${replyMediaIdSubquery})`,
    ),
  );
  const replyRxSlot = plan.add(
    db
      .select({
        messageId: communityReaction.messageId,
        emoji: communityReaction.emoji,
        userId: communityReaction.userId,
        createdAt: communityReaction.createdAt,
      })
      .from(communityReaction)
      .where(sql`${communityReaction.messageId} IN (${replyMediaIdSubquery})`),
  );

  return {
    read: (res: BatchPlanResults) => ({
      rawReplyRows: res.get(replySlot),
      replyAttachments: res.get(replyAttSlot),
      replyReactionsByMessage: foldSummarizedReactions(
        res.get(replyRxSlot),
        viewerId,
      ) as Record<string, SummarizedReaction[]>,
    }),
  };
}

function addQuestionHydrationSlots(
  plan: BatchPlan,
  db: Database,
  viewerId: string,
  uniqueAllowedIds: readonly string[],
  targets: readonly BundleQuestionTarget[],
) {
  const allowedSet = new Set(uniqueAllowedIds);
  const pairsByKey = new Map<string, [string, string]>();
  const uniqueIds = new Set<string>();
  for (const t of targets) {
    if (!t.id || !t.channelId || !allowedSet.has(t.channelId)) continue;
    pairsByKey.set(`${t.channelId}:${t.id}`, [t.channelId, t.id]);
    uniqueIds.add(t.id);
  }
  if (pairsByKey.size === 0) return null;

  const idsJson = JSON.stringify([...uniqueIds]);
  const pairsJson = JSON.stringify([...pairsByKey.values()]);
  const dismissedSlot = plan.add(
    db
      .select({ messageId: communityQuestionTodo.messageId })
      .from(communityQuestionTodo)
      .where(
        and(
          eq(communityQuestionTodo.userId, viewerId),
          sql`${communityQuestionTodo.messageId} IN (SELECT CAST(value AS TEXT) FROM json_each(${idsJson}))`,
          isNotNull(communityQuestionTodo.dismissedAt),
        ),
      ),
  );
  const repliersSlot = plan.add(
    db
      .select({ replyToId: communityMessage.replyToId, authorId: communityMessage.authorId })
      .from(sql`json_each(${pairsJson}) AS q_target`)
      .innerJoin(
        communityMessage,
        and(
          eq(communityMessage.channelId, sql`CAST(json_extract(q_target.value, '$[0]') AS TEXT)`),
          eq(communityMessage.replyToId, sql`CAST(json_extract(q_target.value, '$[1]') AS TEXT)`),
          isNotNull(communityMessage.replyToId),
          isNull(communityMessage.deletedAt),
        ),
      ),
  );

  return {
    read(res: BatchPlanResults) {
      const dismissedQuestionMessageIds = new Set(res.get(dismissedSlot).map((r) => r.messageId));
      const respondedUserIdsByMessageId = new Map<string, string[]>();
      for (const id of uniqueIds) respondedUserIdsByMessageId.set(id, []);
      for (const row of res.get(repliersSlot)) {
        if (!row.replyToId) continue;
        const list = respondedUserIdsByMessageId.get(row.replyToId);
        if (list && !list.includes(row.authorId)) list.push(row.authorId);
      }
      return { dismissedQuestionMessageIds, respondedUserIdsByMessageId };
    },
  };
}

export function addBundleExtraContextSlots(
  plan: BatchPlan,
  db: Database,
  input: {
    viewerId: string;
    uniqueFetchIds: readonly string[];
    uniqueAllowedIds: readonly string[];
    uniqueContextMessageIds: readonly string[];
    uniqueContextReplyIds: readonly string[];
    contextQuestionMessages?: readonly BundleQuestionTarget[];
  },
) {
  const inferReplies =
    input.uniqueFetchIds.length > 0
    && input.uniqueAllowedIds.length > 0
    && input.uniqueContextMessageIds.length > 0
    && input.uniqueContextReplyIds.length === 0;
  const inferred = inferReplies
    ? addInferredReplySlots(plan, db, input.viewerId, input.uniqueContextMessageIds, input.uniqueAllowedIds)
    : null;
  const questions =
    input.contextQuestionMessages?.length && input.uniqueAllowedIds.length > 0
      ? addQuestionHydrationSlots(plan, db, input.viewerId, input.uniqueAllowedIds, input.contextQuestionMessages)
      : null;
  return {
    read: (res: BatchPlanResults) => ({
      inferred: inferred?.read(res),
      questionHydration: questions?.read(res),
    }),
  };
}

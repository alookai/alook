import { and, eq, getTableColumns, isNotNull, isNull, sql } from "drizzle-orm";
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

function buildInferredReplyIdSql(uniqueFetchIds: readonly string[], uniqueAllowedIds: readonly string[]) {
  const fetchJson = JSON.stringify(uniqueFetchIds);
  const allowedJson = JSON.stringify(uniqueAllowedIds);
  return sql`SELECT DISTINCT reply_src.reply_to_id
    FROM ${communityMessage} AS reply_src
    WHERE reply_src.id IN (SELECT CAST(value AS TEXT) FROM json_each(${fetchJson}))
      AND +reply_src.channel_id IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))
      AND reply_src.reply_to_id IS NOT NULL`;
}

export function addBundleInferredReplySlots(
  plan: BatchPlan,
  db: Database,
  input: { viewerId: string; uniqueFetchIds: readonly string[]; uniqueAllowedIds: readonly string[] },
) {
  const replyIdSubquery = buildInferredReplyIdSql(input.uniqueFetchIds, input.uniqueAllowedIds);
  const allowedJson = JSON.stringify(input.uniqueAllowedIds);
  const replySlot = plan.add(
    db
      .select({ ...listedMessageProjection, discriminator: user.discriminator })
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(
        and(
          sql`${communityMessage.id} IN (${replyIdSubquery})`,
          sql`+${communityMessage.channelId} IN (SELECT CAST(value AS TEXT) FROM json_each(${allowedJson}))`,
        ),
      ),
  );
  const replyAttSlot = plan.add(
    db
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
          sql`${communityMessageAttachment.messageId} IN (${replyIdSubquery})`,
          eq(communityAttachment.id, communityMessageAttachment.attachmentId),
          eq(communityMessage.id, communityMessageAttachment.messageId),
        ),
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
      .where(sql`${communityReaction.messageId} IN (${replyIdSubquery})`),
  );

  return {
    read(res: BatchPlanResults) {
      return {
        rawReplyRows: res.get(replySlot),
        replyAttachments: res.get(replyAttSlot),
        replyReactionsByMessage: foldSummarizedReactions(
          res.get(replyRxSlot),
          input.viewerId,
        ) as Record<string, SummarizedReaction[]>,
      };
    },
  };
}

export function addBundleQuestionHydrationSlots(
  plan: BatchPlan,
  db: Database,
  viewerId: string,
  targets: readonly BundleQuestionTarget[],
) {
  const byChannel = new Map<string, string[]>();
  const allQuestionIds = new Set<string>();
  for (const t of targets) {
    if (!t.id || !t.channelId) continue;
    allQuestionIds.add(t.id);
    const list = byChannel.get(t.channelId) ?? [];
    if (!list.includes(t.id)) list.push(t.id);
    byChannel.set(t.channelId, list);
  }
  const uniqueIds = [...allQuestionIds];
  if (uniqueIds.length === 0) return null;

  const idsJson = JSON.stringify(uniqueIds);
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
  const replierSlots = [...byChannel.entries()].map(([channelId, ids]) => {
    const chIdsJson = JSON.stringify(ids);
    return plan.add(
      db
        .selectDistinct({ replyToId: communityMessage.replyToId, authorId: communityMessage.authorId })
        .from(communityMessage)
        .where(
          and(
            eq(communityMessage.channelId, channelId),
            sql`${communityMessage.replyToId} IN (SELECT CAST(value AS TEXT) FROM json_each(${chIdsJson}))`,
            isNotNull(communityMessage.replyToId),
            isNull(communityMessage.deletedAt),
          ),
        ),
    );
  });

  return {
    read(res: BatchPlanResults) {
      const dismissedQuestionMessageIds = new Set(res.get(dismissedSlot).map((r) => r.messageId));
      const respondedUserIdsByMessageId = new Map<string, string[]>();
      for (const id of uniqueIds) respondedUserIdsByMessageId.set(id, []);
      for (const slot of replierSlots) {
        for (const row of res.get(slot)) {
          if (!row.replyToId) continue;
          const list = respondedUserIdsByMessageId.get(row.replyToId);
          if (list && !list.includes(row.authorId)) list.push(row.authorId);
        }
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
  const inferredReplySlots = inferReplies
    ? addBundleInferredReplySlots(plan, db, {
        viewerId: input.viewerId,
        uniqueFetchIds: input.uniqueFetchIds,
        uniqueAllowedIds: input.uniqueAllowedIds,
      })
    : null;
  const questionSlots = input.contextQuestionMessages?.length
    ? addBundleQuestionHydrationSlots(plan, db, input.viewerId, input.contextQuestionMessages)
    : null;
  return {
    read(res: BatchPlanResults) {
      return {
        inferred: inferredReplySlots?.read(res),
        questionHydration: questionSlots?.read(res),
      };
    },
  };
}

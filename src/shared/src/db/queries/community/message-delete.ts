import { and, eq, inArray, isNull, notExists, notInArray, sql } from "drizzle-orm";
import {
  communityAttachment,
  communityChannel,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
  communityPin,
  communityQuestionTodo,
  communityReaction,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import type { AccountReadStateRevisionByUser } from "./read-state";
import { advanceReadStateRevisionsForUsersBuilder, humanUserExistsCondition } from "./read-state-revision";

export type SoftDeleteMessageInput = {
  messageId: string;
  channelId: string;
};

export type SoftDeleteMessageResult = {
  deleted: boolean;
  deletedAt: string | null;
  lastMessageAt: string | null;
  wasPinned: boolean;
  readStateRevisions: AccountReadStateRevisionByUser[];
  orphanedR2Keys: string[];
};

export async function softDeleteMessage(
  db: Database,
  input: SoftDeleteMessageInput,
): Promise<SoftDeleteMessageResult> {
  return softDeleteMessageAttempt(db, input, 0);
}

async function softDeleteMessageAttempt(
  db: Database,
  input: SoftDeleteMessageInput,
  attempt: number,
): Promise<SoftDeleteMessageResult> {
  const messageStillLive = sql<boolean>`EXISTS (
    SELECT 1 FROM community_message AS guarded_message
    WHERE guarded_message.id = ${input.messageId}
      AND guarded_message.channel_id = ${input.channelId}
      AND guarded_message.deleted_at IS NULL
  )`;

  const impactedHumanQueries = [
    db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        eq(communityMention.messageId, input.messageId),
        humanUserExistsCondition(db, communityMention.userId),
      )),
    db
      .selectDistinct({ userId: communityQuestionTodo.userId })
      .from(communityQuestionTodo)
      .where(and(
        eq(communityQuestionTodo.messageId, input.messageId),
        isNull(communityQuestionTodo.dismissedAt),
        humanUserExistsCondition(db, communityQuestionTodo.userId),
      )),
  ] as const;

  const [impactedMentions, impactedTodos, linkedAttachments, pinRows] = await Promise.all([
    impactedHumanQueries[0],
    impactedHumanQueries[1],
    db
      .select({
        id: communityAttachment.id,
        r2Key: communityAttachment.r2Key,
        thumbnailR2Key: communityAttachment.thumbnailR2Key,
      })
      .from(communityMessageAttachment)
      .innerJoin(
        communityAttachment,
        eq(communityAttachment.id, communityMessageAttachment.attachmentId),
      )
      .where(eq(communityMessageAttachment.messageId, input.messageId)),
    db
      .select({ id: communityPin.id })
      .from(communityPin)
      .where(and(
        eq(communityPin.channelId, input.channelId),
        eq(communityPin.messageId, input.messageId),
      ))
      .limit(1),
  ]);

  const currentImpactedUserIds = impactedHumanQueries[0]
    .union(impactedHumanQueries[1])
    .as("current_impacted_humans");
  const impactedUserIds = [...new Set([
    ...impactedMentions,
    ...impactedTodos,
  ].map((row) => row.userId))];

  const impactedHumansStable = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(currentImpactedUserIds)
      .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))),
  );

  const enumeratedUserHasEffect = sql<boolean>`EXISTS (
    SELECT 1 FROM ${user} AS enumerated_user
    WHERE enumerated_user.id = CAST(value AS TEXT)
      AND enumerated_user."isBot" = 0
      AND (
        EXISTS (
          SELECT 1 FROM ${communityMention} AS current_mention
          WHERE current_mention.message_id = ${input.messageId}
            AND current_mention.user_id = enumerated_user.id
        )
        OR EXISTS (
          SELECT 1 FROM ${communityQuestionTodo} AS current_todo
          WHERE current_todo.message_id = ${input.messageId}
            AND current_todo.user_id = enumerated_user.id
            AND current_todo.dismissed_at IS NULL
        )
      )
  )`;

  const now = new Date().toISOString();
  const guard = and(messageStillLive, impactedHumansStable)!;

  const deleteAttachments = db
    .delete(communityMessageAttachment)
    .where(and(eq(communityMessageAttachment.messageId, input.messageId), guard));

  const deletePins = db
    .delete(communityPin)
    .where(and(
      eq(communityPin.channelId, input.channelId),
      eq(communityPin.messageId, input.messageId),
      guard,
    ));

  const deleteReactions = db
    .delete(communityReaction)
    .where(and(eq(communityReaction.messageId, input.messageId), guard));

  const deleteMentions = db
    .delete(communityMention)
    .where(and(eq(communityMention.messageId, input.messageId), guard));

  const deleteQuestionTodos = db
    .delete(communityQuestionTodo)
    .where(and(eq(communityQuestionTodo.messageId, input.messageId), guard));

  const deleteMarks = db
    .delete(communityMessageMark)
    .where(and(eq(communityMessageMark.messageId, input.messageId), guard));

  const updateChannel = db
    .update(communityChannel)
    .set({
      messageCount: sql<number>`CASE
        WHEN COALESCE(${communityChannel.messageCount}, 0) > 0
          THEN ${communityChannel.messageCount} - 1
        ELSE 0
      END`,
      lastMessageAt: sql<string | null>`(
        SELECT surviving.created_at
        FROM community_message AS surviving
        WHERE surviving.channel_id = ${input.channelId}
          AND surviving.id != ${input.messageId}
          AND surviving.deleted_at IS NULL
        ORDER BY surviving.created_at DESC
        LIMIT 1
      )`,
    })
    .where(and(eq(communityChannel.id, input.channelId), guard))
    .returning({ lastMessageAt: communityChannel.lastMessageAt });

  const softDeleteRow = db
    .update(communityMessage)
    .set({
      content: "",
      embeds: null,
      mentionType: null,
      friendshipId: null,
      deletedAt: now,
    })
    .where(and(
      eq(communityMessage.id, input.messageId),
      eq(communityMessage.channelId, input.channelId),
      isNull(communityMessage.deletedAt),
      impactedHumansStable,
    ))
    .returning({
      id: communityMessage.id,
      deletedAt: communityMessage.deletedAt,
    });

  const hasImpacted = impactedUserIds.length > 0;
  const revisionIndex = 0;
  const channelUpdateIndex = hasImpacted ? 7 : 6;
  const softDeleteIndex = hasImpacted ? 8 : 7;

  const results = (await db.batch([
    ...(hasImpacted
      ? [advanceReadStateRevisionsForUsersBuilder(
          db,
          impactedUserIds,
          and(messageStillLive, impactedHumansStable, enumeratedUserHasEffect)!,
        )]
      : []),
    deleteAttachments,
    deletePins,
    deleteReactions,
    deleteMentions,
    deleteQuestionTodos,
    deleteMarks,
    updateChannel,
    softDeleteRow,
  ] as any)) as unknown[];

  const updatedRows = results[softDeleteIndex] as Array<{ id: string; deletedAt: string | null }>;
  const channelRows = results[channelUpdateIndex] as Array<{ lastMessageAt: string | null }>;
  const revisions = hasImpacted
    ? (results[revisionIndex] as Array<{ userId: string; revision: number }>)
    : [];

  const deletedRow = updatedRows[0];
  if (!deletedRow) {
    const stillLive = await db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(and(
        eq(communityMessage.id, input.messageId),
        eq(communityMessage.channelId, input.channelId),
        isNull(communityMessage.deletedAt),
      ))
      .limit(1);
    if (stillLive.length > 0) {
      if (attempt >= 4) throw new Error("message read-state audience did not stabilize");
      return softDeleteMessageAttempt(db, input, attempt + 1);
    }
    return {
      deleted: false,
      deletedAt: null,
      lastMessageAt: null,
      wasPinned: false,
      readStateRevisions: [],
      orphanedR2Keys: [],
    };
  }

  let orphanedR2Keys: string[] = [];
  if (linkedAttachments.length > 0) {
    const attachmentIds = linkedAttachments.map((row) => row.id);
    const surviving = await db
      .select({ id: communityAttachment.id })
      .from(communityAttachment)
      .where(inArray(communityAttachment.id, jsonTextSet(db, attachmentIds)));
    const survivingIds = new Set(surviving.map((row) => row.id));
    orphanedR2Keys = linkedAttachments
      .filter((row) => !survivingIds.has(row.id))
      .flatMap((row) => [row.r2Key, ...(row.thumbnailR2Key ? [row.thumbnailR2Key] : [])]);
  }

  return {
    deleted: true,
    deletedAt: deletedRow.deletedAt ?? now,
    lastMessageAt: channelRows[0]?.lastMessageAt ?? null,
    wasPinned: pinRows.length > 0,
    readStateRevisions: revisions,
    orphanedR2Keys,
  };
}

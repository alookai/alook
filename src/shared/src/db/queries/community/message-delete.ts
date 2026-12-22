import { and, eq, inArray, isNotNull, isNull, notExists, notInArray, sql } from "drizzle-orm";
import {
  communityAttachment,
  communityBotTaskEvent,
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
  communityMessageTag,
  communityPin,
  communityQuestionTodo,
  communityReaction,
  communityReadState,
} from "../../community-schema";
import { communityBotCreationRequest } from "../../bot-creation-schema";
import { communityBotTriggerRequest } from "../../bot-trigger-request-schema";
import { communityMessagePage } from "../../page-schema";
import { communityServerSetupRequest } from "../../server-setup-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import type { AccountReadStateRevisionByUser } from "./read-state";
import { advanceReadStateRevisionsForUsersBuilder, humanUserExistsCondition } from "./read-state-revision";
import { findReferencedAttachmentMediaKeys } from "./reliability";

export type SoftDeleteMessageInput = {
  messageId: string;
  channelId: string;
};

export type SoftDeleteMessageResult = {
  deleted: boolean;
  deletedAt: string | null;
  lastMessageAt: string | null;
  wasPinned: boolean;
  deletedThreadId: string | null;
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

  const rootMentionHumansQuery = db
    .selectDistinct({ userId: communityMention.userId })
    .from(communityMention)
    .where(and(
      eq(communityMention.messageId, input.messageId),
      humanUserExistsCondition(db, communityMention.userId),
    ));

  const rootTodoHumansQuery = db
    .selectDistinct({ userId: communityQuestionTodo.userId })
    .from(communityQuestionTodo)
    .where(and(
      eq(communityQuestionTodo.messageId, input.messageId),
      isNull(communityQuestionTodo.dismissedAt),
      humanUserExistsCondition(db, communityQuestionTodo.userId),
    ));

  const [impactedMentions, impactedTodos, rootAttachments, pinRows, childThreadRows] = await Promise.all([
    rootMentionHumansQuery,
    rootTodoHumansQuery,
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
    db
      .select({ id: communityChannel.id })
      .from(communityChannel)
      .where(and(
        eq(communityChannel.parentChannelId, input.channelId),
        eq(communityChannel.parentMessageId, input.messageId),
        isNotNull(communityChannel.parentChannelId),
        isNotNull(communityChannel.parentMessageId),
      ))
      .limit(1),
  ]);

  const childThreadId = childThreadRows[0]?.id ?? null;

  let linkedAttachments = rootAttachments;
  const threadImpactedUserIds: string[] = [];
  const childMessageIds = childThreadId
    ? db
        .select({ id: communityMessage.id })
        .from(communityMessage)
        .where(eq(communityMessage.channelId, childThreadId))
    : null;

  if (childThreadId && childMessageIds) {
    const threadReadStateHumansQuery = db
      .selectDistinct({ userId: communityReadState.userId })
      .from(communityReadState)
      .where(and(
        eq(communityReadState.channelId, childThreadId),
        humanUserExistsCondition(db, communityReadState.userId),
      ));

    const threadMentionHumansQuery = db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        inArray(communityMention.messageId, childMessageIds),
        humanUserExistsCondition(db, communityMention.userId),
      ));

    const threadTodoHumansQuery = db
      .selectDistinct({ userId: communityQuestionTodo.userId })
      .from(communityQuestionTodo)
      .where(and(
        eq(communityQuestionTodo.channelId, childThreadId),
        isNull(communityQuestionTodo.dismissedAt),
        humanUserExistsCondition(db, communityQuestionTodo.userId),
      ));

    const threadUnreadNotifyHumansQuery = db
      .selectDistinct({ userId: communityChannelMember.userId })
      .from(communityChannelMember)
      .where(and(
        eq(communityChannelMember.channelId, childThreadId),
        eq(communityChannelMember.relation, "notify"),
        eq(communityChannelMember.hasUnread, 1),
        humanUserExistsCondition(db, communityChannelMember.userId),
      ));

    const [
      threadReadStates,
      threadMentions,
      threadTodos,
      threadUnreadNotifies,
      threadAttachments,
    ] = await Promise.all([
      threadReadStateHumansQuery,
      threadMentionHumansQuery,
      threadTodoHumansQuery,
      threadUnreadNotifyHumansQuery,
      db
        .select({
          id: communityAttachment.id,
          r2Key: communityAttachment.r2Key,
          thumbnailR2Key: communityAttachment.thumbnailR2Key,
        })
        .from(communityMessage)
        .innerJoin(
          communityMessageAttachment,
          eq(communityMessageAttachment.messageId, communityMessage.id),
        )
        .innerJoin(
          communityAttachment,
          eq(communityAttachment.id, communityMessageAttachment.attachmentId),
        )
        .where(eq(communityMessage.channelId, childThreadId)),
    ]);

    for (const row of [
      ...threadReadStates,
      ...threadMentions,
      ...threadTodos,
      ...threadUnreadNotifies,
    ]) {
      threadImpactedUserIds.push(row.userId);
    }

    if (threadAttachments.length > 0) {
      const seenAttachmentIds = new Set(rootAttachments.map((row) => row.id));
      linkedAttachments = [
        ...rootAttachments,
        ...threadAttachments.filter((row) => {
          if (seenAttachmentIds.has(row.id)) return false;
          seenAttachmentIds.add(row.id);
          return true;
        }),
      ];
    }
  }

  const impactedUserIds = [...new Set([
    ...impactedMentions.map((row) => row.userId),
    ...impactedTodos.map((row) => row.userId),
    ...threadImpactedUserIds,
  ])];

  const knownImpactedSet = jsonTextSet(db, impactedUserIds);
  const impactedHumansStable = and(
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(communityMention)
        .where(and(
          eq(communityMention.messageId, input.messageId),
          humanUserExistsCondition(db, communityMention.userId),
          notInArray(communityMention.userId, knownImpactedSet),
        )),
    ),
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(communityQuestionTodo)
        .where(and(
          eq(communityQuestionTodo.messageId, input.messageId),
          isNull(communityQuestionTodo.dismissedAt),
          humanUserExistsCondition(db, communityQuestionTodo.userId),
          notInArray(communityQuestionTodo.userId, knownImpactedSet),
        )),
    ),
    ...(childThreadId && childMessageIds
      ? [
          notExists(
            db
              .select({ one: sql<number>`1` })
              .from(communityReadState)
              .where(and(
                eq(communityReadState.channelId, childThreadId),
                humanUserExistsCondition(db, communityReadState.userId),
                notInArray(communityReadState.userId, knownImpactedSet),
              )),
          ),
          notExists(
            db
              .select({ one: sql<number>`1` })
              .from(communityMention)
              .where(and(
                inArray(communityMention.messageId, childMessageIds),
                humanUserExistsCondition(db, communityMention.userId),
                notInArray(communityMention.userId, knownImpactedSet),
              )),
          ),
          notExists(
            db
              .select({ one: sql<number>`1` })
              .from(communityQuestionTodo)
              .where(and(
                eq(communityQuestionTodo.channelId, childThreadId),
                isNull(communityQuestionTodo.dismissedAt),
                humanUserExistsCondition(db, communityQuestionTodo.userId),
                notInArray(communityQuestionTodo.userId, knownImpactedSet),
              )),
          ),
          notExists(
            db
              .select({ one: sql<number>`1` })
              .from(communityChannelMember)
              .where(and(
                eq(communityChannelMember.channelId, childThreadId),
                eq(communityChannelMember.relation, "notify"),
                eq(communityChannelMember.hasUnread, 1),
                humanUserExistsCondition(db, communityChannelMember.userId),
                notInArray(communityChannelMember.userId, knownImpactedSet),
              )),
          ),
        ]
      : []),
  )!;

  const childThreadStable = childThreadId
    ? sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ${communityChannel} AS guarded_child
        WHERE guarded_child.parent_channel_id = ${input.channelId}
          AND guarded_child.parent_message_id = ${input.messageId}
          AND guarded_child.parent_channel_id IS NOT NULL
          AND guarded_child.parent_message_id IS NOT NULL
          AND guarded_child.id != ${childThreadId}
      )`
    : sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ${communityChannel} AS guarded_child
        WHERE guarded_child.parent_channel_id = ${input.channelId}
          AND guarded_child.parent_message_id = ${input.messageId}
          AND guarded_child.parent_channel_id IS NOT NULL
          AND guarded_child.parent_message_id IS NOT NULL
      )`;

  const threadEffectPredicate = childThreadId
    ? sql<boolean>`
        OR EXISTS (
          SELECT 1 FROM ${communityReadState} AS thread_state
          WHERE thread_state.user_id = enumerated_user.id
            AND thread_state.channel_id = ${childThreadId}
        )
        OR EXISTS (
          SELECT 1 FROM ${communityMention} AS thread_mention
          INNER JOIN ${communityMessage} AS thread_msg
            ON thread_msg.id = thread_mention.message_id
          WHERE thread_mention.user_id = enumerated_user.id
            AND thread_msg.channel_id = ${childThreadId}
        )
        OR EXISTS (
          SELECT 1 FROM ${communityQuestionTodo} AS thread_todo
          WHERE thread_todo.user_id = enumerated_user.id
            AND thread_todo.dismissed_at IS NULL
            AND +thread_todo.channel_id = ${childThreadId}
        )
        OR EXISTS (
          SELECT 1 FROM ${communityChannelMember} AS thread_notify
          WHERE thread_notify.channel_id = ${childThreadId}
            AND thread_notify.user_id = enumerated_user.id
            AND thread_notify.relation = 'notify'
            AND thread_notify.has_unread = 1
        )
      `
    : sql``;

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
        ${threadEffectPredicate}
      )
  )`;

  const now = new Date().toISOString();
  const guard = and(messageStillLive, impactedHumansStable, childThreadStable)!;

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

  const deleteChildThread = childThreadId
    ? db
        .delete(communityChannel)
        .where(and(
          eq(communityChannel.id, childThreadId),
          eq(communityChannel.parentChannelId, input.channelId),
          eq(communityChannel.parentMessageId, input.messageId),
          guard,
        ))
        .returning({ id: communityChannel.id })
    : null;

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
          AND COALESCE(surviving.type, 'default') != 'system'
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
      childThreadStable,
    ))
    .returning({
      id: communityMessage.id,
      deletedAt: communityMessage.deletedAt,
    });

  const messageDeletedGuard = sql<boolean>`EXISTS (
    SELECT 1 FROM community_message AS deleted_message
    WHERE deleted_message.id = ${input.messageId}
      AND deleted_message.channel_id = ${input.channelId}
      AND deleted_message.deleted_at IS NOT NULL
  )`;

  const deletePages = db
    .delete(communityMessagePage)
    .where(and(eq(communityMessagePage.messageId, input.messageId), messageDeletedGuard));

  const deleteTags = db
    .delete(communityMessageTag)
    .where(and(eq(communityMessageTag.messageId, input.messageId), messageDeletedGuard));

  const deleteBotCreationRequests = db
    .delete(communityBotCreationRequest)
    .where(and(eq(communityBotCreationRequest.messageId, input.messageId), messageDeletedGuard));

  const deleteBotTriggerRequests = db
    .delete(communityBotTriggerRequest)
    .where(and(eq(communityBotTriggerRequest.messageId, input.messageId), messageDeletedGuard));

  const deleteServerSetupRequests = db
    .delete(communityServerSetupRequest)
    .where(and(eq(communityServerSetupRequest.messageId, input.messageId), messageDeletedGuard));

  const deleteBotTaskEvents = db
    .delete(communityBotTaskEvent)
    .where(and(eq(communityBotTaskEvent.messageId, input.messageId), messageDeletedGuard));

  const preSoftDeleteCleanup = [
    deleteAttachments,
    deletePins,
    deleteReactions,
    deleteMentions,
    deleteQuestionTodos,
    deleteMarks,
  ];
  const postSoftDeleteCleanup = [
    deletePages,
    deleteTags,
    deleteBotCreationRequests,
    deleteBotTriggerRequests,
    deleteServerSetupRequests,
    deleteBotTaskEvents,
  ];
  const hasImpacted = impactedUserIds.length > 0;
  const revisionIndex = 0;
  const baseOffset = (hasImpacted ? 1 : 0) + preSoftDeleteCleanup.length;
  const deleteChildThreadIndex = deleteChildThread ? baseOffset : -1;
  const channelUpdateIndex = deleteChildThread ? baseOffset + 1 : baseOffset;
  const softDeleteIndex = channelUpdateIndex + 1;

  const results = (await db.batch([
    ...(hasImpacted
      ? [advanceReadStateRevisionsForUsersBuilder(
          db,
          impactedUserIds,
          and(messageStillLive, impactedHumansStable, childThreadStable, enumeratedUserHasEffect)!,
        )]
      : []),
    ...preSoftDeleteCleanup,
    ...(deleteChildThread ? [deleteChildThread] : []),
    updateChannel,
    softDeleteRow,
    ...postSoftDeleteCleanup,
  ] as any)) as unknown[];

  const updatedRows = results[softDeleteIndex] as Array<{ id: string; deletedAt: string | null }>;
  const channelRows = results[channelUpdateIndex] as Array<{ lastMessageAt: string | null }>;
  const deletedThreadRows = deleteChildThreadIndex >= 0
    ? (results[deleteChildThreadIndex] as Array<{ id: string }>)
    : [];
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
      deletedThreadId: null,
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
    const candidateKeys = [...new Set(
      linkedAttachments
        .filter((row) => !survivingIds.has(row.id))
        .flatMap((row) => [row.r2Key, ...(row.thumbnailR2Key ? [row.thumbnailR2Key] : [])])
        .filter((key) => key.length > 0),
    )];
    if (candidateKeys.length > 0) {
      const stillReferenced = await findReferencedAttachmentMediaKeys(db, candidateKeys);
      orphanedR2Keys = candidateKeys.filter((key) => !stillReferenced.has(key));
    }
  }

  return {
    deleted: true,
    deletedAt: deletedRow.deletedAt ?? now,
    lastMessageAt: channelRows[0]?.lastMessageAt ?? null,
    wasPinned: pinRows.length > 0,
    deletedThreadId: deletedThreadRows[0]?.id ?? null,
    readStateRevisions: revisions,
    orphanedR2Keys,
  };
}

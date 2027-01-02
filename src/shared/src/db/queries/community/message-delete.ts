import {
  aliasedTable,
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  notExists,
  notInArray,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import {
  accountChannelCursor,
  communityAttachment,
  communityBotChannelFollow,
  communityBotTaskEvent,
  communityChannel,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityMessageMark,
  communityMessageTag,
  communityPin,
  communityQuestionTodo,
  communityReaction,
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
import {
  buildDisableSchedulesForMessageOrChannelStatement,
  listCandidateBotIdsForChannelAnchor,
  listCandidateBotIdsForServer,
  type DisabledScheduleRef,
} from "./schedule-cleanup";
import { isNotSystemMessageSql } from "./system-message-sql";

export type SoftDeleteMessageInput = {
  messageId: string;
  channelId: string;
};

export type SoftDeleteMessageResult = {
  deleted: boolean;
  deletedAt: string | null;
  lastMessageAt: string | null;
  lastVisibleSeq?: number;
  messageCount?: number;
  wasPinned: boolean;
  deletedThreadId: string | null;
  readStateRevisions: AccountReadStateRevisionByUser[];
  orphanedR2Keys: string[];
  unfollowedBots?: Array<{ botId: string; ownerUserId: string }>;
  disabledSchedules?: DisabledScheduleRef[];
};

function buildPruneUnfollowedBotsStatement(
  db: Database,
  input: {
    channelId: string;
    followingBotIds: readonly string[];
    forumOpenerMessageId: string | null;
    messageDeletedGuard: SQLWrapper;
  },
) {
  const followingBotIdsJson = JSON.stringify(input.followingBotIds);
  return db
    .delete(communityBotChannelFollow)
    .where(and(
      eq(communityBotChannelFollow.channelId, input.channelId),
      sql`${communityBotChannelFollow.botId} IN (
        SELECT value FROM json_each(${followingBotIdsJson})
      )`,
      input.messageDeletedGuard,
      sql`${communityBotChannelFollow.botId} NOT IN (
        SELECT user_id FROM community_message_mark
        WHERE user_id IN (
          SELECT value FROM json_each(${followingBotIdsJson})
        )
          AND following = 1
          AND channel_id = ${input.channelId}
      )`,
      ...(input.forumOpenerMessageId
        ? [
            sql`${communityBotChannelFollow.botId} NOT IN (
              SELECT user_id FROM community_message_mark
              WHERE user_id IN (
                SELECT value FROM json_each(${followingBotIdsJson})
              )
                AND message_id = ${input.forumOpenerMessageId}
                AND following = 1
            )`,
          ]
        : []),
    ))
    .returning({ botId: communityBotChannelFollow.botId });
}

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

  const parentChannel = aliasedTable(communityChannel, "parent_channel");
  const [
    impactedMentions,
    impactedTodos,
    rootAttachments,
    pinRows,
    childThreadRows,
    targetMsgRows,
    followingMarkBotRows,
    channelMetaRows,
  ] = await Promise.all([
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
    db
      .select({ authorId: communityMessage.authorId, replyToId: communityMessage.replyToId })
      .from(communityMessage)
      .where(and(
        eq(communityMessage.id, input.messageId),
        eq(communityMessage.channelId, input.channelId),
      ))
      .limit(1),
    db
      .select({
        botId: communityMessageMark.userId,
        ownerUserId: user.ownerUserId,
      })
      .from(communityMessageMark)
      .crossJoin(user)
      .where(and(
        eq(communityMessageMark.messageId, input.messageId),
        eq(communityMessageMark.following, 1),
        eq(user.id, communityMessageMark.userId),
        eq(user.isBot, true),
      )),
    db
      .select({
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        parentMessageId: communityChannel.parentMessageId,
        parentType: parentChannel.type,
      })
      .from(communityChannel)
      .leftJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
      .where(eq(communityChannel.id, input.channelId))
      .limit(1),
  ]);
  const channelMeta = channelMetaRows[0];
  const candidateBotIds = channelMeta
    ? channelMeta.serverId !== null
      ? await listCandidateBotIdsForServer(db, channelMeta.serverId)
      : await listCandidateBotIdsForChannelAnchor(
          db,
          channelMeta.parentChannelId ?? input.channelId,
        )
    : [];
  const ownerByFollowingBotId = new Map<string, string>();
  for (const row of followingMarkBotRows) {
    if (row.ownerUserId) ownerByFollowingBotId.set(row.botId, row.ownerUserId);
  }
  const followingBotIds = [...new Set(followingMarkBotRows.map((row) => row.botId))];
  const channelParentMessageId = channelMetaRows[0]?.parentMessageId ?? null;
  const channelParentType = channelMetaRows[0]?.parentType ?? null;
  const forumOpenerMessageId =
    channelParentType === "forum" ? channelParentMessageId : null;
  const inheritedParentMessageId =
    channelParentType === "text" || channelParentType === "group_dm"
      ? channelParentMessageId
      : null;
  const deletedReplyTarget = targetMsgRows[0]?.replyToId
    ? { authorId: targetMsgRows[0].authorId, replyToId: targetMsgRows[0].replyToId }
    : null;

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
    const threadCursorHumansQuery = db
      .selectDistinct({ userId: accountChannelCursor.accountId })
      .from(accountChannelCursor)
      .where(and(
        eq(accountChannelCursor.channelId, childThreadId),
        humanUserExistsCondition(db, accountChannelCursor.accountId),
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

    const [
      threadCursors,
      threadMentions,
      threadTodos,
      threadAttachments,
    ] = await Promise.all([
      threadCursorHumansQuery,
      threadMentionHumansQuery,
      threadTodoHumansQuery,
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
      ...threadCursors,
      ...threadMentions,
      ...threadTodos,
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
  const notKnown = (col: SQLWrapper) => notInArray(col, knownImpactedSet);
  const impactedHumansStable = and(
    notExists(
      db.select({ one: sql<number>`1` }).from(communityMention).where(and(
        eq(communityMention.messageId, input.messageId),
        humanUserExistsCondition(db, communityMention.userId),
        notKnown(communityMention.userId),
      )),
    ),
    notExists(
      db.select({ one: sql<number>`1` }).from(communityQuestionTodo).where(and(
        eq(communityQuestionTodo.messageId, input.messageId),
        isNull(communityQuestionTodo.dismissedAt),
        humanUserExistsCondition(db, communityQuestionTodo.userId),
        notKnown(communityQuestionTodo.userId),
      )),
    ),
    ...(childThreadId && childMessageIds
      ? [
          notExists(
            db.select({ one: sql<number>`1` }).from(accountChannelCursor).where(and(
              eq(accountChannelCursor.channelId, childThreadId),
              humanUserExistsCondition(db, accountChannelCursor.accountId),
              notKnown(accountChannelCursor.accountId),
            )),
          ),
          notExists(
            db.select({ one: sql<number>`1` }).from(communityMention).where(and(
              inArray(communityMention.messageId, childMessageIds),
              humanUserExistsCondition(db, communityMention.userId),
              notKnown(communityMention.userId),
            )),
          ),
          notExists(
            db.select({ one: sql<number>`1` }).from(communityQuestionTodo).where(and(
              eq(communityQuestionTodo.channelId, childThreadId),
              isNull(communityQuestionTodo.dismissedAt),
              humanUserExistsCondition(db, communityQuestionTodo.userId),
              notKnown(communityQuestionTodo.userId),
            )),
          ),
        ]
      : []),
  )!;

  const childThreadStable = sql<boolean>`NOT EXISTS (
    SELECT 1 FROM ${communityChannel} AS guarded_child
    WHERE guarded_child.parent_channel_id = ${input.channelId}
      AND guarded_child.parent_message_id = ${input.messageId}
      AND guarded_child.parent_channel_id IS NOT NULL
      AND guarded_child.parent_message_id IS NOT NULL
      AND (${childThreadId ? sql`guarded_child.id != ${childThreadId}` : sql`1 = 1`})
  )`;

  const threadEffectPredicate = childThreadId
    ? sql<boolean>`
        OR EXISTS (
          SELECT 1 FROM ${accountChannelCursor} AS thread_state
          WHERE thread_state.account_id = enumerated_user.id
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

  const followingBotIdsJson = JSON.stringify(followingBotIds);
  const followingMarksStable = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMessageMark)
      .crossJoin(user)
      .where(and(
        eq(communityMessageMark.messageId, input.messageId),
        eq(communityMessageMark.following, 1),
        eq(user.id, communityMessageMark.userId),
        eq(user.isBot, true),
        ...(followingBotIds.length > 0
          ? [
              sql`${communityMessageMark.userId} NOT IN (
                SELECT value FROM json_each(${followingBotIdsJson})
              )`,
            ]
          : []),
      )),
  );

  const now = new Date().toISOString();
  const guard = and(
    messageStillLive,
    impactedHumansStable,
    childThreadStable,
    followingMarksStable,
  )!;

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

  const survivingSub = (col: "seq" | "created_at") => sql`(
    SELECT surviving.${sql.raw(col)}
    FROM community_message AS surviving
    WHERE surviving.channel_id = ${input.channelId}
      AND surviving.id != ${input.messageId}
      AND surviving.deleted_at IS NULL
      AND ${isNotSystemMessageSql(sql.raw("surviving.type"))}
    ORDER BY surviving.${sql.raw(col)} DESC
    LIMIT 1
  )`;
  const updateChannel = db
    .update(communityChannel)
    .set({
      messageCount: sql<number>`
        CASE
          WHEN COALESCE(${communityChannel.messageCount}, 0) > 0
            THEN ${communityChannel.messageCount} - 1
          ELSE 0
        END
      `,
      lastVisibleSeq: sql<number>`COALESCE(${survivingSub("seq")}, 0)`,
      lastMessageAt: sql<string | null>`${survivingSub("created_at")}`,
    })
    .where(and(eq(communityChannel.id, input.channelId), guard))
    .returning({
      lastMessageAt: communityChannel.lastMessageAt,
      lastVisibleSeq: communityChannel.lastVisibleSeq,
      messageCount: communityChannel.messageCount,
    });

  const softDeleteRow = db
    .update(communityMessage)
    .set({
      content: "",
      embeds: null,
      mentionType: null,
      mentionIdsJson: null,
      friendshipId: null,
      deletedAt: now,
    })
    .where(and(
      eq(communityMessage.id, input.messageId),
      eq(communityMessage.channelId, input.channelId),
      isNull(communityMessage.deletedAt),
      impactedHumansStable,
      childThreadStable,
      followingMarksStable,
    ))
    .returning({ id: communityMessage.id, deletedAt: communityMessage.deletedAt });

  const messageDeletedGuard = sql<boolean>`EXISTS (
    SELECT 1 FROM community_message AS deleted_message
    WHERE deleted_message.id = ${input.messageId}
      AND deleted_message.channel_id = ${input.channelId}
      AND deleted_message.deleted_at IS NOT NULL
  )`;

  const preSoftDeleteCleanup = [
    db.delete(communityMessageAttachment).where(and(
      eq(communityMessageAttachment.messageId, input.messageId),
      guard,
    )),
    db.delete(communityPin).where(and(
      eq(communityPin.channelId, input.channelId),
      eq(communityPin.messageId, input.messageId),
      guard,
    )),
    db.delete(communityReaction).where(and(
      eq(communityReaction.messageId, input.messageId),
      guard,
    )),
    db.delete(communityMention).where(and(
      eq(communityMention.messageId, input.messageId),
      guard,
    )),
    db.delete(communityQuestionTodo).where(and(
      eq(communityQuestionTodo.messageId, input.messageId),
      guard,
    )),
    db.delete(communityMessageMark).where(and(
      eq(communityMessageMark.messageId, input.messageId),
      guard,
    )),
  ];
  const clearKernelCursorUnread = db
    .update(accountChannelCursor)
    .set({ hasUnread: 0 })
    .where(and(
      eq(accountChannelCursor.channelId, input.channelId),
      eq(accountChannelCursor.participating, 1),
      eq(accountChannelCursor.hasUnread, 1),
      sql`
        MAX(${accountChannelCursor.readSeq}, ${accountChannelCursor.floorSeq}) >= COALESCE((
          SELECT MAX(m.seq)
          FROM community_message m
          WHERE m.channel_id = ${accountChannelCursor.channelId}
            AND m.id != ${input.messageId}
            AND m.deleted_at IS NULL
            AND ${isNotSystemMessageSql(sql.raw("m.type"))}
            AND m.author_id != ${accountChannelCursor.accountId}
        ), 0)
      `,
      messageDeletedGuard,
    ));

  const postSoftDeleteCleanup = [
    db.delete(communityMessagePage).where(and(
      eq(communityMessagePage.messageId, input.messageId),
      messageDeletedGuard,
    )),
    db.delete(communityMessageTag).where(and(
      eq(communityMessageTag.messageId, input.messageId),
      messageDeletedGuard,
    )),
    db.delete(communityBotCreationRequest).where(and(
      eq(communityBotCreationRequest.messageId, input.messageId),
      messageDeletedGuard,
    )),
    db.delete(communityBotTriggerRequest).where(and(
      eq(communityBotTriggerRequest.messageId, input.messageId),
      messageDeletedGuard,
    )),
    db.delete(communityServerSetupRequest).where(and(
      eq(communityServerSetupRequest.messageId, input.messageId),
      messageDeletedGuard,
    )),
    db.delete(communityBotTaskEvent).where(and(
      eq(communityBotTaskEvent.messageId, input.messageId),
      messageDeletedGuard,
    )),
    ...(followingBotIds.length > 0
      ? [
          buildPruneUnfollowedBotsStatement(db, {
            channelId: input.channelId,
            followingBotIds,
            forumOpenerMessageId,
            messageDeletedGuard,
          }),
        ]
      : []),
    ...(deletedReplyTarget
      ? [
          db
            .update(communityQuestionTodo)
            .set({ answeredAt: null })
            .where(and(
              eq(communityQuestionTodo.userId, deletedReplyTarget.authorId),
              eq(communityQuestionTodo.messageId, deletedReplyTarget.replyToId),
              eq(communityQuestionTodo.channelId, input.channelId),
              isNotNull(communityQuestionTodo.answeredAt),
              messageDeletedGuard,
              sql`NOT EXISTS (
                SELECT 1 FROM community_message AS other_reply
                WHERE other_reply.channel_id = ${input.channelId}
                  AND other_reply.reply_to_id = ${deletedReplyTarget.replyToId}
                  AND other_reply.author_id = ${deletedReplyTarget.authorId}
                  AND other_reply.id != ${input.messageId}
                  AND other_reply.deleted_at IS NULL
                  AND ${isNotSystemMessageSql(sql.raw("other_reply.type"))}
              )`,
            )),
        ]
      : []),
    clearKernelCursorUnread,
  ];
  const disableSchedulesStmt = candidateBotIds.length > 0
    ? buildDisableSchedulesForMessageOrChannelStatement(db, {
        botIds: candidateBotIds,
        messageId: input.messageId,
        channelId: childThreadId,
        guard: messageDeletedGuard,
      })
    : null;
  const hasImpacted = impactedUserIds.length > 0;
  const uniqueThreadImpacted = childThreadId ? [...new Set(threadImpactedUserIds)] : [];
  const revisionIndex = 0;
  const baseOffset = (hasImpacted ? 1 : 0) + preSoftDeleteCleanup.length;
  const deleteChildThreadIndex = deleteChildThread ? baseOffset : -1;
  const channelUpdateIndex = deleteChildThread ? baseOffset + 1 : baseOffset;
  const softDeleteIndex = channelUpdateIndex + 1;
  const pruneFollowIndex = followingBotIds.length > 0 ? softDeleteIndex + 7 : -1;
  const disableSchedulesIndex = disableSchedulesStmt
    ? softDeleteIndex + 1 + postSoftDeleteCleanup.length
    : -1;

  const results = (await db.batch([
    ...(hasImpacted
      ? [advanceReadStateRevisionsForUsersBuilder(
          db,
          impactedUserIds,
          and(
            messageStillLive,
            impactedHumansStable,
            childThreadStable,
            followingMarksStable,
            enumeratedUserHasEffect,
          )!,
          uniqueThreadImpacted.length > 0 ? { bumpFullSyncUserIds: uniqueThreadImpacted } : undefined,
        )]
      : []),
    ...preSoftDeleteCleanup,
    ...(deleteChildThread ? [deleteChildThread] : []),
    updateChannel,
    softDeleteRow,
    ...postSoftDeleteCleanup,
    ...(disableSchedulesStmt ? [disableSchedulesStmt] : []),
  ] as any)) as unknown[];

  const updatedRows = results[softDeleteIndex] as Array<{ id: string; deletedAt: string | null }>;
  const channelRows = results[channelUpdateIndex] as Array<{
    lastMessageAt: string | null;
    lastVisibleSeq: number;
    messageCount: number | null;
  }>;
  const deletedThreadRows = deleteChildThreadIndex >= 0
    ? (results[deleteChildThreadIndex] as Array<{ id: string }>)
    : [];
  const prunedFollowRows = pruneFollowIndex >= 0
    ? (results[pruneFollowIndex] as Array<{ botId: string }>)
    : [];
  const disabledSchedules = disableSchedulesIndex >= 0
    ? ((results[disableSchedulesIndex] as DisabledScheduleRef[] | undefined) ?? [])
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
      unfollowedBots: [],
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

  let stillInheritedBotIds = new Set<string>();
  if (prunedFollowRows.length > 0 && inheritedParentMessageId) {
    const prunedBotIds = prunedFollowRows.map((row) => row.botId);
    const inheritedRows = await db
      .select({ userId: communityMessageMark.userId })
      .from(communityMessageMark)
      .where(and(
        eq(communityMessageMark.messageId, inheritedParentMessageId),
        eq(communityMessageMark.following, 1),
        sql`${communityMessageMark.userId} IN (
          SELECT value FROM json_each(${JSON.stringify(prunedBotIds)})
        )`,
      ));
    stillInheritedBotIds = new Set(inheritedRows.map((row) => row.userId));
  }

  return {
    deleted: true,
    deletedAt: deletedRow.deletedAt ?? now,
    lastMessageAt: channelRows[0]?.lastMessageAt ?? null,
    lastVisibleSeq: channelRows[0]?.lastVisibleSeq ?? 0,
    messageCount: channelRows[0]?.messageCount ?? 0,
    wasPinned: pinRows.length > 0,
    deletedThreadId: deletedThreadRows[0]?.id ?? null,
    readStateRevisions: revisions,
    orphanedR2Keys,
    unfollowedBots: prunedFollowRows.flatMap(({ botId }) => {
      if (stillInheritedBotIds.has(botId)) return [];
      const ownerUserId = ownerByFollowingBotId.get(botId);
      return ownerUserId ? [{ botId, ownerUserId }] : [];
    }),
    ...(disabledSchedules.length > 0 ? { disabledSchedules } : {}),
  };
}

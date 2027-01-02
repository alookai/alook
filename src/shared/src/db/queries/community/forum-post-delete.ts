import { advanceReadStateRevisionsForUsersBuilder, humanUserExistsCondition } from "./read-state-revision";
import { isNotSystemMessageSql } from "./system-message-sql";
import { and, eq, inArray, or, notExists, notInArray, sql } from "drizzle-orm";
import {
  accountChannelCursor,
  communityChannel,
  communityMention,
  communityMessage,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import {
  type AccountReadStateRevisionByUser,
} from "./read-state";
import {
  buildDisableSchedulesForMessageOrChannelStatement,
  listCandidateBotIdsForServer,
  type DisabledScheduleRef,
} from "./schedule-cleanup";

export type DeleteForumPostInput = {
  openerId: string;
  openerSeq: number;
  forumChannelId: string;
  childChannelId: string;
  serverId?: string | null;
};

export type DeleteForumPostResult = {
  /** False only when a concurrently-resolved delete committed first. */
  deleted: boolean;
  readStateRevisions: AccountReadStateRevisionByUser[];
  disabledSchedules?: DisabledScheduleRef[];
};

// The route authorizes the opener/forum/child tuple. Every mutation is guarded
// by the opener: concurrent deletes must not decrement the parent twice.
// Read-state revisions precede destructive pointer and mention changes.
export async function deleteForumPost(
  db: Database,
  input: DeleteForumPostInput,
): Promise<DeleteForumPostResult> {
  return deleteForumPostAttempt(db, input, 0);
}

async function deleteForumPostAttempt(
  db: Database,
  input: DeleteForumPostInput,
  attempt: number,
): Promise<DeleteForumPostResult> {
  const openerStillExists = sql<boolean>`EXISTS (
    SELECT 1 FROM community_message AS guarded_opener
    WHERE guarded_opener.id = ${input.openerId}
      AND guarded_opener.channel_id = ${input.forumChannelId}
  )`;
  const priorMessageExists = sql<boolean>`EXISTS (
    SELECT 1 FROM community_message AS prior_message
    WHERE prior_message.channel_id = ${input.forumChannelId}
      AND prior_message.seq < ${input.openerSeq}
  )`;
  const priorCol = <T>(col: "id" | "seq" | "created_at") => sql<T>`(
    SELECT prior_message.${sql.raw(col)} FROM community_message AS prior_message
    WHERE prior_message.channel_id = ${input.forumChannelId}
      AND prior_message.seq < ${input.openerSeq}
    ORDER BY prior_message.seq DESC LIMIT 1
  )`;
  const priorId = priorCol<string>("id");
  const priorSeq = priorCol<number>("seq");
  const priorCreatedAt = priorCol<string>("created_at");

  const childMessageIds = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(eq(communityMessage.channelId, input.childChannelId));

  const impactedHumanQueries = [
    db
      .selectDistinct({ userId: accountChannelCursor.accountId })
      .from(accountChannelCursor)
      .where(and(
        humanUserExistsCondition(db, accountChannelCursor.accountId),
        or(
          and(
            eq(accountChannelCursor.channelId, input.forumChannelId),
            eq(accountChannelCursor.readMessageId, input.openerId),
          ),
          eq(accountChannelCursor.channelId, input.childChannelId),
        ),
      )),
    db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        humanUserExistsCondition(db, communityMention.userId),
        or(
          eq(communityMention.messageId, input.openerId),
          inArray(communityMention.messageId, childMessageIds),
        ),
      )),
  ] as const;
  const [impactedPointers, impactedMentions, resolvedServerRows] = await Promise.all([
    impactedHumanQueries[0],
    impactedHumanQueries[1],
    input.serverId !== undefined
      ? Promise.resolve([{ serverId: input.serverId }])
      : db
          .select({ serverId: communityChannel.serverId })
          .from(communityChannel)
          .where(eq(communityChannel.id, input.forumChannelId))
          .limit(1),
  ]);
  const forumServerId = resolvedServerRows[0]?.serverId ?? null;
  const candidateBotIds = forumServerId
    ? await listCandidateBotIdsForServer(db, forumServerId)
    : [];
  const currentImpactedUserIds = impactedHumanQueries[0].union(impactedHumanQueries[1]).as("current_impacted_humans");
  const impactedUserIds = [...new Set([
    ...impactedPointers,
    ...impactedMentions,
  ].map((row) => row.userId))];
  const impactedIdsJson = JSON.stringify(impactedUserIds);
  const impactedHumansStable = notExists(db.select({ one: sql<number>`1` })
    .from(currentImpactedUserIds)
    .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))));
  const enumeratedUserHasEffect = sql<boolean>`EXISTS (
    SELECT 1 FROM ${user} AS enumerated_user
    WHERE enumerated_user.id = CAST(value AS TEXT)
      AND enumerated_user."isBot" = 0
      AND (
        EXISTS (
          SELECT 1 FROM ${accountChannelCursor} AS current_state
          WHERE current_state.account_id = enumerated_user.id
            AND (
              (current_state.channel_id = ${input.forumChannelId}
                AND current_state.read_message_id = ${input.openerId})
              OR current_state.channel_id = ${input.childChannelId}
            )
        )
        OR EXISTS (
          SELECT 1 FROM ${communityMention} AS current_mention
          INNER JOIN ${communityMessage} AS mentioned_message
            ON mentioned_message.id = current_mention.message_id
          WHERE current_mention.user_id = enumerated_user.id
            AND (
              current_mention.message_id = ${input.openerId}
              OR mentioned_message.channel_id = ${input.childChannelId}
            )
        )
      )
  )`;
  const rowBelongsToKnownHumanOrBot = sql<boolean>`(
    ${accountChannelCursor.accountId} IN (
      SELECT CAST(value AS TEXT) FROM json_each(${impactedIdsJson})
    )
    OR EXISTS (
      SELECT 1 FROM ${user} AS state_user
      WHERE state_user.id = ${accountChannelCursor.accountId}
        AND state_user."isBot" = 1
    )
  )`;

  const repairOrClearReadStates = db
    .update(accountChannelCursor)
    .set({
      readMessageId: sql<string | null>`CASE WHEN ${priorMessageExists} THEN ${priorId} ELSE NULL END`,
      readSeq: sql<number>`CASE WHEN ${priorMessageExists} THEN ${priorSeq} ELSE 0 END`,
      readAt: sql<string | null>`CASE WHEN ${priorMessageExists} THEN ${priorCreatedAt} ELSE NULL END`,
      updatedRev: sql<number>`
        CASE
          WHEN ${priorMessageExists} THEN COALESCE(
            (SELECT r.revision FROM community_read_state_revision r WHERE r.user_id = ${accountChannelCursor.accountId}),
            0
          )
          ELSE ${accountChannelCursor.updatedRev}
        END
      `,
    })
    .where(and(
      eq(accountChannelCursor.channelId, input.forumChannelId),
      eq(accountChannelCursor.readMessageId, input.openerId),
      openerStillExists,
      impactedHumansStable,
      rowBelongsToKnownHumanOrBot,
    ));

  const updateForum = db
    .update(communityChannel)
    .set({
      messageCount: sql<number>`CASE
        WHEN COALESCE(${communityChannel.messageCount}, 0) > 0
          THEN ${communityChannel.messageCount} - 1
        ELSE 0
      END`,
      lastVisibleSeq: sql<number>`COALESCE((
        SELECT MAX(surviving_message.seq)
        FROM community_message AS surviving_message
        WHERE surviving_message.channel_id = ${input.forumChannelId}
          AND surviving_message.id != ${input.openerId}
          AND surviving_message.deleted_at IS NULL
          AND ${isNotSystemMessageSql(sql.raw("surviving_message.type"))}
      ), 0)`,
      lastMessageAt: sql<string | null>`(
        SELECT MAX(surviving_message.created_at)
        FROM community_message AS surviving_message
        WHERE surviving_message.channel_id = ${input.forumChannelId}
          AND surviving_message.id != ${input.openerId}
          AND surviving_message.deleted_at IS NULL
          AND ${isNotSystemMessageSql(sql.raw("surviving_message.type"))}
      )`,
    })
    .where(and(
      eq(communityChannel.id, input.forumChannelId),
      openerStillExists,
      impactedHumansStable,
    ));

  const deleteOpener = db
    .delete(communityMessage)
    .where(and(
      eq(communityMessage.id, input.openerId),
      eq(communityMessage.channelId, input.forumChannelId),
      impactedHumansStable,
    ))
    .returning({ id: communityMessage.id });

  const disableSchedulesStmt = candidateBotIds.length > 0
    ? buildDisableSchedulesForMessageOrChannelStatement(db, {
        botIds: candidateBotIds,
        messageId: input.openerId,
        channelId: input.childChannelId,
        guard: sql<boolean>`NOT ${openerStillExists}`,
      })
    : null;

  const revisionIndex = 0;
  const deleteIndex = impactedUserIds.length > 0 ? 3 : 2;
  const disableSchedulesIndex = disableSchedulesStmt ? deleteIndex + 1 : -1;
  const results = (await db.batch([
    ...(impactedUserIds.length > 0
      ? [
          advanceReadStateRevisionsForUsersBuilder(
            db,
            impactedUserIds,
            and(openerStillExists, impactedHumansStable, enumeratedUserHasEffect)!,
            { bumpFullSync: true },
          ),
        ]
      : []),
    repairOrClearReadStates,
    updateForum,
    deleteOpener,
    ...(disableSchedulesStmt ? [disableSchedulesStmt] : []),
  ] as any)) as unknown[];
  const deletedRows = results[deleteIndex] as Array<{ id: string }>;
  const revisions = impactedUserIds.length > 0
    ? results[revisionIndex] as Array<{ userId: string; revision: number }>
    : [];
  const disabledSchedules = disableSchedulesIndex >= 0
    ? ((results[disableSchedulesIndex] as DisabledScheduleRef[] | undefined) ?? [])
    : [];

  const deleted = deletedRows.length > 0;
  if (!deleted) {
    const roots = await db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(and(
        eq(communityMessage.id, input.openerId),
        eq(communityMessage.channelId, input.forumChannelId),
      ))
      .limit(1);
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("forum read-state audience did not stabilize");
      return deleteForumPostAttempt(db, input, attempt + 1);
    }
  }

  return {
    deleted,
    readStateRevisions: deleted ? revisions : [],
    ...(deleted && disabledSchedules.length > 0 ? { disabledSchedules } : {}),
  };
}

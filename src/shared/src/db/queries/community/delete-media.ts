import { advanceReadStateRevisionsForUsersBuilder } from "./read-state-revision";
import { and, eq, exists, inArray, isNull, or, notExists, notInArray, sql, type SQL } from "drizzle-orm"
import {
  accountChannelCursor,
  communityAttachment,
  communityChannel,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityServer,
  communityServerFolder,
  communityServerFolderItem,
  communityServerMember,
} from "../../community-schema"
import { user } from "../../schema"
import type { Database } from "../.."
import { jsonTextSet } from "../json-set"
import {
  type AccountReadStateRevisionByUser,
} from "./read-state"
import { findReferencedAttachmentMediaKeys } from "./reliability"
import {
  buildDisableSchedulesForChannelsStatement,
  listCandidateBotIdsForChannelAnchor,
  listCandidateBotIdsForServer,
  type DisabledScheduleRef,
} from "./schedule-cleanup"
import { buildPruneServerRailStatement } from "./server-rail"

export type DeleteCommunityMediaResult = {
  deleted: boolean
  readStateRevisions: AccountReadStateRevisionByUser[]
  cleanupKeys?: string[]
  disabledSchedules?: DisabledScheduleRef[]
}

export type DeleteServerWithMediaResult = DeleteCommunityMediaResult & {
  iconKey: string | null
}

async function prepareImpactedHumanGuards<TExtra>(
  db: Database,
  scopedChannelWhere: SQL,
  scopedChannelWhereSql: SQL,
  extraQuery: PromiseLike<TExtra>,
) {
  const scopedChannelIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(scopedChannelWhere)
  const scopedMessageIds = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(inArray(communityMessage.channelId, scopedChannelIds))
  const impactedReadStatesQuery = db
    .selectDistinct({ userId: accountChannelCursor.accountId })
    .from(accountChannelCursor)
    .crossJoin(user)
    .where(and(
      inArray(accountChannelCursor.channelId, scopedChannelIds),
      eq(user.id, accountChannelCursor.accountId),
      eq(user.isBot, false),
    ))
  const impactedMentionsQuery = db
    .selectDistinct({ userId: communityMention.userId })
    .from(communityMention)
    .crossJoin(user)
    .where(and(
      inArray(communityMention.messageId, scopedMessageIds),
      eq(user.id, communityMention.userId),
      eq(user.isBot, false),
    ))
  const [impactedPointers, impactedMentions, extra] = await Promise.all([
    impactedReadStatesQuery,
    impactedMentionsQuery,
    extraQuery,
  ])
  const currentImpactedUserIds = impactedReadStatesQuery.union(impactedMentionsQuery).as("current_impacted_humans")
  const impactedUserIds = [...new Set([...impactedPointers, ...impactedMentions].map((row) => row.userId))]
  const impactedHumansStable = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(currentImpactedUserIds)
      .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))),
  )
  const enumeratedUserHasEffect = sql<boolean>`(
    EXISTS (
      SELECT 1 FROM ${accountChannelCursor} AS current_state
      WHERE current_state.account_id = CAST(value AS TEXT)
        AND current_state.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE ${scopedChannelWhereSql}
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${communityMention} AS current_mention
      INNER JOIN ${communityMessage} AS mentioned_message
        ON mentioned_message.id = current_mention.message_id
      WHERE current_mention.user_id = CAST(value AS TEXT)
        AND mentioned_message.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE ${scopedChannelWhereSql}
        )
    )
  )`
  return { impactedUserIds, impactedHumansStable, enumeratedUserHasEffect, extra }
}

async function runGuardedDeleteBatch<TDeleted>(
  db: Database,
  impactedUserIds: string[],
  rootStillExists: SQL,
  impactedHumansStable: SQL,
  enumeratedUserHasEffect: SQL,
  deleteStatement: PromiseLike<TDeleted[]>,
  trailingStatements: unknown[] = [],
) {
  const deleteIndex = impactedUserIds.length > 0 ? 1 : 0
  const results = (await db.batch([
    ...(impactedUserIds.length > 0
      ? [
          advanceReadStateRevisionsForUsersBuilder(
            db,
            impactedUserIds,
            and(rootStillExists, impactedHumansStable, enumeratedUserHasEffect)!,
            { bumpFullSync: true },
          ),
        ]
      : []),
    deleteStatement,
    ...trailingStatements,
  ] as any)) as unknown[]
  const deletedRows = results[deleteIndex] as TDeleted[]
  const revisions = impactedUserIds.length > 0
    ? results[0] as Array<{ userId: string; revision: number }>
    : []
  return { deletedRows, revisions, trailingResults: results.slice(deleteIndex + 1) }
}

export async function deleteChannelWithMedia(
  db: Database,
  input: { channelId: string; serverId: string | null },
): Promise<DeleteCommunityMediaResult> {
  return deleteChannelWithMediaAttempt(db, input, 0)
}

async function deleteChannelWithMediaAttempt(
  db: Database,
  input: { channelId: string; serverId: string | null },
  attempt: number,
): Promise<DeleteCommunityMediaResult> {
  const rootScopePredicate = input.serverId === null
    ? and(
        isNull(communityChannel.serverId),
        or(eq(communityChannel.type, "group_dm"), eq(communityChannel.type, "thread")),
      )!
    : eq(communityChannel.serverId, input.serverId)
  const scopedServerPredicate = input.serverId === null
    ? isNull(communityChannel.serverId)
    : eq(communityChannel.serverId, input.serverId)
  const scopedServerSql = input.serverId === null
    ? sql`scoped_channel.server_id IS NULL`
    : sql`scoped_channel.server_id = ${input.serverId}`
  const scopedChannelWhere = and(
    scopedServerPredicate,
    or(eq(communityChannel.id, input.channelId), eq(communityChannel.parentChannelId, input.channelId)),
  )!
  const rootQuery = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(and(
      eq(communityChannel.id, input.channelId),
      rootScopePredicate,
    ))
    .limit(1)
  const scopedChannelIdsForAttachments = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(scopedChannelWhere)
  const {
    impactedUserIds,
    impactedHumansStable,
    enumeratedUserHasEffect,
    extra: [candidateAttachments, scopedChannelRows, serverBotIds],
  } =
    await prepareImpactedHumanGuards(
      db,
      scopedChannelWhere,
      sql`${scopedServerSql} AND (scoped_channel.id = ${input.channelId} OR scoped_channel.parent_channel_id = ${input.channelId})`,
      Promise.all([
        db
          .select({
            r2Key: communityAttachment.r2Key,
            thumbnailR2Key: communityAttachment.thumbnailR2Key,
          })
          .from(communityMessage)
          .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.messageId, communityMessage.id))
          .innerJoin(communityAttachment, eq(communityAttachment.id, communityMessageAttachment.attachmentId))
          .where(inArray(communityMessage.channelId, scopedChannelIdsForAttachments)),
        db
          .select({
            id: communityChannel.id,
            parentChannelId: communityChannel.parentChannelId,
          })
          .from(communityChannel)
          .where(scopedChannelWhere),
        input.serverId !== null
          ? listCandidateBotIdsForServer(db, input.serverId)
          : Promise.resolve<string[] | null>(null),
      ]),
    )

  const scopedChannelIds = scopedChannelRows.map((row) => row.id)
  const rootChannel = scopedChannelRows.find((row) => row.id === input.channelId)
  const candidateBotIds = serverBotIds !== null
    ? serverBotIds
    : rootChannel
      ? await listCandidateBotIdsForChannelAnchor(db, rootChannel.parentChannelId ?? input.channelId)
      : []

  const deleteRoot = db
    .delete(communityChannel)
    .where(and(
      eq(communityChannel.id, input.channelId),
      rootScopePredicate,
      impactedHumansStable,
    ))
    .returning({ id: communityChannel.id })

  const channelTrailingStatements = candidateBotIds.length > 0 && scopedChannelIds.length > 0
    ? [
        buildDisableSchedulesForChannelsStatement(db, {
          botIds: candidateBotIds,
          channelIds: scopedChannelIds,
          guard: notExists(rootQuery),
        }),
      ]
    : []

  const { deletedRows, revisions, trailingResults } = await runGuardedDeleteBatch(
    db,
    impactedUserIds,
    exists(rootQuery),
    impactedHumansStable,
    enumeratedUserHasEffect,
    deleteRoot,
    channelTrailingStatements,
  )

  if (deletedRows.length === 0) {
    const roots = await rootQuery
    /* istanbul ignore if -- real workerd stable-guard retry/exhaustion oracle */
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("channel read-state audience did not stabilize")
      return deleteChannelWithMediaAttempt(db, input, attempt + 1)
    }
    return { deleted: false, readStateRevisions: [], cleanupKeys: [] }
  }

  const disabledSchedules = channelTrailingStatements.length > 0
    ? ((trailingResults[0] as DisabledScheduleRef[] | undefined) ?? [])
    : []

  const candidateKeys = [
    ...new Set(candidateAttachments.flatMap((a) => [a.r2Key, a.thumbnailR2Key]).filter((k): k is string => Boolean(k))),
  ]
  const survivingKeys = candidateKeys.length > 0
    ? await findReferencedAttachmentMediaKeys(db, candidateKeys)
    : new Set<string>()

  return {
    deleted: true,
    readStateRevisions: revisions,
    cleanupKeys: candidateKeys.filter((key) => !survivingKeys.has(key)),
    ...(disabledSchedules.length > 0 ? { disabledSchedules } : {}),
  }
}

export async function deleteServerWithMedia(
  db: Database,
  input: { serverId: string; ownerId: string },
): Promise<DeleteServerWithMediaResult> {
  return deleteServerWithMediaAttempt(db, input, 0)
}

async function deleteServerWithMediaAttempt(
  db: Database,
  input: { serverId: string; ownerId: string },
  attempt: number,
): Promise<DeleteServerWithMediaResult> {
  const ownedServerQuery = db
    .select({ id: communityServer.id })
    .from(communityServer)
    .where(and(eq(communityServer.id, input.serverId), eq(communityServer.ownerId, input.ownerId)))
    .limit(1)
  const {
    impactedUserIds,
    impactedHumansStable,
    enumeratedUserHasEffect,
    extra: [serverMemberRows, scopedChannelRows],
  } =
    await prepareImpactedHumanGuards(
      db,
      eq(communityChannel.serverId, input.serverId),
      sql`scoped_channel.server_id = ${input.serverId}`,
      Promise.all([
        db
          .select({ userId: communityServerMember.userId, isBot: user.isBot })
          .from(communityServerMember)
          .crossJoin(user)
          .where(and(
            eq(communityServerMember.serverId, input.serverId),
            eq(user.id, communityServerMember.userId),
          )),
        db
          .select({ id: communityChannel.id })
          .from(communityChannel)
          .where(eq(communityChannel.serverId, input.serverId)),
      ]),
    )
  const serverMemberUserIds = [...new Set(serverMemberRows.map((row) => row.userId))]
  const candidateBotIds = [...new Set(serverMemberRows.filter((row) => row.isBot).map((row) => row.userId))]
  const scopedChannelIds = scopedChannelRows.map((row) => row.id)
  const serverGoneGuard = notExists(
    db.select({ id: communityServer.id }).from(communityServer).where(eq(communityServer.id, input.serverId)),
  )
  const deleteServer = db
    .delete(communityServer)
    .where(and(
      eq(communityServer.id, input.serverId),
      eq(communityServer.ownerId, input.ownerId),
      impactedHumansStable,
    ))
    .returning({ id: communityServer.id, icon: communityServer.icon })

  const hasScheduleCleanup = candidateBotIds.length > 0 && scopedChannelIds.length > 0
  const trailingStatements = [
    ...(serverMemberUserIds.length > 0
      ? [
          db
            .delete(communityServerFolder)
            .where(and(
              inArray(communityServerFolder.userId, jsonTextSet(db, serverMemberUserIds)),
              serverGoneGuard,
              sql`NOT EXISTS (
                SELECT 1
                FROM ${communityServerFolderItem}
                WHERE ${communityServerFolderItem.folderId} = ${communityServerFolder.id}
              )`,
            )),
          buildPruneServerRailStatement(db, serverMemberUserIds, input.serverId, serverGoneGuard),
        ]
      : []),
    ...(hasScheduleCleanup
      ? [
          buildDisableSchedulesForChannelsStatement(db, {
            botIds: candidateBotIds,
            channelIds: scopedChannelIds,
            guard: serverGoneGuard,
          }),
        ]
      : []),
  ]

  const { deletedRows, revisions, trailingResults } = await runGuardedDeleteBatch(
    db,
    impactedUserIds,
    exists(ownedServerQuery),
    impactedHumansStable,
    enumeratedUserHasEffect,
    deleteServer,
    trailingStatements,
  )
  const deleted = deletedRows.length > 0

  if (!deleted) {
    const roots = await ownedServerQuery
    /* istanbul ignore if -- real workerd stable-guard retry/exhaustion oracle */
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("server read-state audience did not stabilize")
      return deleteServerWithMediaAttempt(db, input, attempt + 1)
    }
  }

  const disabledSchedules = deleted && hasScheduleCleanup
    ? ((trailingResults[trailingResults.length - 1] as DisabledScheduleRef[] | undefined) ?? [])
    : []

  return {
    deleted,
    iconKey: deleted ? deletedRows[0]!.icon : null,
    readStateRevisions: deleted ? revisions : [],
    ...(disabledSchedules.length > 0 ? { disabledSchedules } : {}),
  }
}

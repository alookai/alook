import { advanceReadStateRevisionsForUsersBuilder, humanUserExistsCondition } from "./read-state-revision";
import { and, eq, exists, inArray, isNotNull, isNull, lte, or, notExists, notInArray, sql } from "drizzle-orm"
import {
  communityAttachment,
  communityChannel,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityReadState,
  communityServer,
  communityServerFolder,
  communityServerFolderItem,
  communityServerMember,
} from "../../community-schema"
import { workThreadMeta } from "../../work-threads-schema"
import type { Database } from "../.."
import { jsonTextSet } from "../json-set"
import {
  type AccountReadStateRevisionByUser,
} from "./read-state"
import { findReferencedAttachmentMediaKeys } from "./reliability"
import { buildPruneServerRailStatement } from "./server-rail"

export type DeleteCommunityMediaResult = {
  deleted: boolean
  readStateRevisions: AccountReadStateRevisionByUser[]
  cleanupKeys?: string[]
}

export type DeleteServerWithMediaResult = DeleteCommunityMediaResult & {
  iconKey: string | null
}

export async function deleteChannelWithMedia(
  db: Database,
  input: { channelId: string; serverId: string | null; requireWorkThreadArchivedBefore?: string },
): Promise<DeleteCommunityMediaResult> {
  return deleteChannelWithMediaAttempt(db, input, 0)
}

async function deleteChannelWithMediaAttempt(
  db: Database,
  input: { channelId: string; serverId: string | null; requireWorkThreadArchivedBefore?: string },
  attempt: number,
): Promise<DeleteCommunityMediaResult> {
  const rootScopePredicate = input.serverId === null
    ? and(isNull(communityChannel.serverId), or(eq(communityChannel.type, "group_dm"), eq(communityChannel.type, "work_thread")))!
    : eq(communityChannel.serverId, input.serverId)
  const workThreadArchivedGuard = input.requireWorkThreadArchivedBefore
    ? exists(
        db
          .select({ channelId: workThreadMeta.channelId })
          .from(workThreadMeta)
          .where(and(
            eq(workThreadMeta.channelId, input.channelId),
            isNotNull(workThreadMeta.archivedAt),
            lte(workThreadMeta.archivedAt, input.requireWorkThreadArchivedBefore),
          )),
      )
    : undefined
  const scopedServerPredicate = input.serverId === null
    ? isNull(communityChannel.serverId)
    : eq(communityChannel.serverId, input.serverId)
  const scopedServerSql = input.serverId === null
    ? sql`scoped_channel.server_id IS NULL`
    : sql`scoped_channel.server_id = ${input.serverId}`

  const rootQuery = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(and(
      eq(communityChannel.id, input.channelId),
      rootScopePredicate,
      ...(workThreadArchivedGuard ? [workThreadArchivedGuard] : []),
    ))
    .limit(1)
  const rootStillExists = exists(rootQuery)
  const scopedChannelIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(and(
      scopedServerPredicate,
      or(
        eq(communityChannel.id, input.channelId),
        eq(communityChannel.parentChannelId, input.channelId),
      ),
    ))
  const scopedMessageIds = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(inArray(communityMessage.channelId, scopedChannelIds))
  const impactedHumanQueries = [
    db
      .selectDistinct({ userId: communityReadState.userId })
      .from(communityReadState)
      .where(and(
        humanUserExistsCondition(db, communityReadState.userId),
        inArray(communityReadState.channelId, scopedChannelIds),
      )),
    db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        humanUserExistsCondition(db, communityMention.userId),
        inArray(communityMention.messageId, scopedMessageIds),
      )),
  ] as const
  const candidateAttachmentsPromise = db
    .select({
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    })
    .from(communityMessage)
    .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.messageId, communityMessage.id))
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityMessageAttachment.attachmentId))
    .where(inArray(communityMessage.channelId, scopedChannelIds))
  const [impactedPointers, impactedMentions, candidateAttachments] = await Promise.all([
    impactedHumanQueries[0],
    impactedHumanQueries[1],
    candidateAttachmentsPromise,
  ])
  const currentImpactedUserIds = impactedHumanQueries[0].union(impactedHumanQueries[1]).as("current_impacted_humans")
  const impactedUserIds = [...new Set([
    ...impactedPointers,
    ...impactedMentions,
  ].map((row) => row.userId))]
  const scopedHumanEffectSql = (userIdSql: ReturnType<typeof sql>) => sql<boolean>`(
    EXISTS (
      SELECT 1 FROM ${communityReadState} AS current_state
      WHERE current_state.user_id = ${userIdSql}
        AND current_state.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE ${scopedServerSql}
            AND (
              scoped_channel.id = ${input.channelId}
              OR scoped_channel.parent_channel_id = ${input.channelId}
            )
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${communityMention} AS current_mention
      INNER JOIN ${communityMessage} AS mentioned_message
        ON mentioned_message.id = current_mention.message_id
      WHERE current_mention.user_id = ${userIdSql}
        AND mentioned_message.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE ${scopedServerSql}
            AND (
              scoped_channel.id = ${input.channelId}
              OR scoped_channel.parent_channel_id = ${input.channelId}
            )
        )
    )
  )`
  const impactedHumansStable = notExists(db.select({ one: sql<number>`1` })
    .from(currentImpactedUserIds)
    .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))))
  const enumeratedUserHasEffect = scopedHumanEffectSql(sql`CAST(value AS TEXT)`)

  const deleteRoot = db
    .delete(communityChannel)
    .where(and(
      eq(communityChannel.id, input.channelId),
      rootScopePredicate,
      ...(workThreadArchivedGuard ? [workThreadArchivedGuard] : []),
      impactedHumansStable,
    ))
    .returning({ id: communityChannel.id })

  const revisionIndex = 0
  const deleteIndex = impactedUserIds.length > 0 ? 1 : 0
  const results = (await db.batch([
    ...(impactedUserIds.length > 0
      ? [advanceReadStateRevisionsForUsersBuilder(
          db,
          impactedUserIds,
          and(rootStillExists, impactedHumansStable, enumeratedUserHasEffect)!,
        )]
      : []),
    deleteRoot,
  ] as any)) as unknown[]
  const deletedRows = results[deleteIndex] as Array<{ id: string }>
  const deleted = deletedRows.length > 0
  const revisions = impactedUserIds.length > 0
    ? results[revisionIndex] as Array<{ userId: string; revision: number }>
    : []

  if (!deleted) {
    const roots = await rootQuery
    /* istanbul ignore if -- real workerd stable-guard retry/exhaustion oracle */
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("channel read-state audience did not stabilize")
      return deleteChannelWithMediaAttempt(db, input, attempt + 1)
    }
    return {
      deleted: false,
      readStateRevisions: [],
      cleanupKeys: [],
    }
  }

  const candidateKeys = [
    ...new Set(candidateAttachments.flatMap((a) => [a.r2Key, a.thumbnailR2Key]).filter((k): k is string => Boolean(k))),
  ]
  const survivingKeys = candidateKeys.length > 0
    ? await findReferencedAttachmentMediaKeys(db, candidateKeys)
    : new Set<string>()
  const cleanupKeys = candidateKeys.filter((key) => !survivingKeys.has(key))

  return {
    deleted: true,
    readStateRevisions: revisions,
    cleanupKeys,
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
    .where(and(
      eq(communityServer.id, input.serverId),
      eq(communityServer.ownerId, input.ownerId),
    ))
    .limit(1)
  const ownedServerStillExists = exists(ownedServerQuery)
  const scopedChannelIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.serverId, input.serverId))
  const scopedMessageIds = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(inArray(communityMessage.channelId, scopedChannelIds))
  const impactedHumanQueries = [
    db
      .selectDistinct({ userId: communityReadState.userId })
      .from(communityReadState)
      .where(and(
        humanUserExistsCondition(db, communityReadState.userId),
        inArray(communityReadState.channelId, scopedChannelIds),
      )),
    db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        humanUserExistsCondition(db, communityMention.userId),
        inArray(communityMention.messageId, scopedMessageIds),
      )),
  ] as const
  const [impactedPointers, impactedMentions, serverMemberRows] = await Promise.all([
    ...impactedHumanQueries,
    db
      .select({ userId: communityServerMember.userId })
      .from(communityServerMember)
      .where(eq(communityServerMember.serverId, input.serverId)),
  ])
  const serverMemberUserIds = [...new Set(serverMemberRows.map((row) => row.userId))]
  const serverGoneGuard = notExists(
    db
      .select({ id: communityServer.id })
      .from(communityServer)
      .where(eq(communityServer.id, input.serverId)),
  )
  const currentImpactedUserIds = impactedHumanQueries[0].union(impactedHumanQueries[1]).as("current_impacted_humans")
  const impactedUserIds = [...new Set([
    ...impactedPointers,
    ...impactedMentions,
  ].map((row) => row.userId))]
  const scopedHumanEffectSql = (userIdSql: ReturnType<typeof sql>) => sql<boolean>`(
    EXISTS (
      SELECT 1 FROM ${communityReadState} AS current_state
      WHERE current_state.user_id = ${userIdSql}
        AND current_state.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE scoped_channel.server_id = ${input.serverId}
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${communityMention} AS current_mention
      INNER JOIN ${communityMessage} AS mentioned_message
        ON mentioned_message.id = current_mention.message_id
      WHERE current_mention.user_id = ${userIdSql}
        AND mentioned_message.channel_id IN (
          SELECT scoped_channel.id FROM ${communityChannel} AS scoped_channel
          WHERE scoped_channel.server_id = ${input.serverId}
        )
    )
  )`
  const impactedHumansStable = notExists(db.select({ one: sql<number>`1` })
    .from(currentImpactedUserIds)
    .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))))
  const enumeratedUserHasEffect = scopedHumanEffectSql(sql`CAST(value AS TEXT)`)

  const deleteServer = db
    .delete(communityServer)
    .where(and(
      eq(communityServer.id, input.serverId),
      eq(communityServer.ownerId, input.ownerId),
      impactedHumansStable,
    ))
    .returning({ id: communityServer.id, icon: communityServer.icon })

  const cleanupEmptyFolders = serverMemberUserIds.length > 0
    ? db
        .delete(communityServerFolder)
        .where(and(
          inArray(communityServerFolder.userId, jsonTextSet(db, serverMemberUserIds)),
          serverGoneGuard,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${communityServerFolderItem}
            WHERE ${communityServerFolderItem.folderId} = ${communityServerFolder.id}
          )`,
        ))
    : null
  const pruneServerRails = serverMemberUserIds.length > 0
    ? buildPruneServerRailStatement(db, serverMemberUserIds, input.serverId, serverGoneGuard)
    : null

  const revisionIndex = 0
  const deleteIndex = impactedUserIds.length > 0 ? 1 : 0
  const results = (await db.batch([
    ...(impactedUserIds.length > 0
      ? [advanceReadStateRevisionsForUsersBuilder(
          db,
          impactedUserIds,
          and(ownedServerStillExists, impactedHumansStable, enumeratedUserHasEffect)!,
        )]
      : []),
    deleteServer,
    ...(cleanupEmptyFolders && pruneServerRails ? [cleanupEmptyFolders, pruneServerRails] : []),
  ] as any)) as unknown[]
  const deletedRows = results[deleteIndex] as Array<{ id: string; icon: string | null }>
  const deleted = deletedRows.length > 0
  const revisions = impactedUserIds.length > 0
    ? results[revisionIndex] as Array<{ userId: string; revision: number }>
    : []

  if (!deleted) {
    const roots = await ownedServerQuery
    /* istanbul ignore if -- real workerd stable-guard retry/exhaustion oracle */
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("server read-state audience did not stabilize")
      return deleteServerWithMediaAttempt(db, input, attempt + 1)
    }
  }

  return {
    deleted,
    iconKey: deleted ? deletedRows[0]!.icon : null,
    readStateRevisions: deleted ? revisions : [],
  }
}

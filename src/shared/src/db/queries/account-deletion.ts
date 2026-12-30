import { advanceReadStateRevisionsForUsersBuilder } from "./community/read-state-revision";
import { isNotSystemMessageSql } from "./community/system-message-sql";
import { and, eq, exists, inArray, isNull, isNotNull, or, sql, type SQLWrapper } from "drizzle-orm"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import {
  account,
  session,
  user,
  verification,
} from "../schema"
import {
  accountChannelCursor,
  communityAttachment,
  communityMessageAttachment,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityPushDevice,
  communityServer,
  communityServerMember,
  communityUserMeme,
} from "../community-schema"
import {
  communityBotBinding,
  communityDiagnosticReport,
  communityMachineCredential,
} from "../community-machine-schema"
import { communityPage } from "../page-schema"
import type { Database } from ".."

const deviceCode = sqliteTable("deviceCode", {
  id: text("id").primaryKey(),
  userId: text("userId"),
})

export type DeletionChallenge = typeof verification.$inferSelect

export async function upsertDeletionChallenge(
  db: Database,
  input: DeletionChallenge,
): Promise<DeletionChallenge> {
  const rows = await db
    .insert(verification)
    .values(input)
    .onConflictDoUpdate({
      target: verification.id,
      set: {
        identifier: input.identifier,
        value: input.value,
        expiresAt: input.expiresAt,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      },
    })
    .returning()
  const row = rows[0]
  if (!row) throw new Error("account deletion challenge was not persisted")
  return row
}

export async function takeDeletionChallenge(
  db: Database,
  input: { id: string; identifier: string },
): Promise<DeletionChallenge | null> {
  const rows = await db
    .delete(verification)
    .where(and(
      eq(verification.id, input.id),
      eq(verification.identifier, input.identifier),
    ))
    .returning()
  return rows[0] ?? null
}

export async function restoreDeletionChallenge(
  db: Database,
  challenge: DeletionChallenge,
): Promise<boolean> {
  const rows = await db
    .insert(verification)
    .values(challenge)
    .onConflictDoNothing({ target: verification.id })
    .returning({ id: verification.id })
  return rows.length > 0
}

export async function deleteDeletionChallengeIfMatches(
  db: Database,
  challenge: DeletionChallenge,
): Promise<boolean> {
  const rows = await db
    .delete(verification)
    .where(and(
      eq(verification.id, challenge.id),
      eq(verification.identifier, challenge.identifier),
      eq(verification.value, challenge.value),
      eq(verification.expiresAt, challenge.expiresAt),
    ))
    .returning({ id: verification.id })
  return rows.length > 0
}

export type AccountDeletionIdentity = {
  id: string
  email: string
  isBot: boolean
  avatarObjectKey: string | null
}

export type AccountDeletionSnapshot = {
  identity: AccountDeletionIdentity
  identities: AccountDeletionIdentity[]
  providers: Array<{
    accountId: string
    providerId: string
    accessToken: string | null
    refreshToken: string | null
  }>
  machineDoNames: string[]
  machineCredentials: Array<{ doName: string; machineId: string }>
  botBindings: Array<{ botId: string; machineId: string }>
  ownedServers: Array<{ id: string; icon: string | null; memberIds: string[] }>
  readStateUserIds: string[]
  media: {
    communityExactKeys: string[]
    communityPrefixes: string[]
    bugReportExactKeys: string[]
    bugReportPrefixes: string[]
  }
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))]
}

export async function getAccountDeletionSnapshot(
  db: Database,
  userId: string,
): Promise<AccountDeletionSnapshot | null> {
  const identitiesQuery = db
    .select({ id: user.id })
    .from(user)
    .where(or(
      eq(user.id, userId),
      and(eq(user.ownerUserId, userId), eq(user.isBot, true)),
    ))
  const ownedServerIdsQuery = db
    .select({ id: communityServer.id })
    .from(communityServer)
    .where(inArray(communityServer.ownerId, identitiesQuery))
  const authoredMessageIdsQuery = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(inArray(communityMessage.authorId, identitiesQuery))
  const authoredChannelIdsQuery = db
    .selectDistinct({ id: communityMessage.channelId })
    .from(communityMessage)
    .where(inArray(communityMessage.authorId, identitiesQuery))
  const doomedChannelIdsQuery = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(or(
      inArray(communityChannel.serverId, ownedServerIdsQuery),
      inArray(communityChannel.parentMessageId, authoredMessageIdsQuery),
    ))
  const doomedMessageIdsQuery = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(or(
      inArray(communityMessage.authorId, identitiesQuery),
      inArray(communityMessage.channelId, doomedChannelIdsQuery),
    ))
  const [
    identities,
    providers,
    machineCredentials,
    botBindings,
    serverRows,
    serverMemberRows,
    impactedReadStateRows,
    impactedMentionRows,
    diagnosticRows,
  ] = await Promise.all([
    db.select({
      id: user.id,
      email: user.email,
      isBot: user.isBot,
      avatarObjectKey: user.avatarObjectKey,
    }).from(user).where(or(
      eq(user.id, userId),
      and(eq(user.ownerUserId, userId), eq(user.isBot, true)),
    )),
    db.select({
      accountId: account.accountId,
      providerId: account.providerId,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
    }).from(account).where(inArray(account.userId, identitiesQuery)),
    db.select({ doName: communityMachineCredential.doName, machineId: communityMachineCredential.machineId })
      .from(communityMachineCredential)
      .where(inArray(communityMachineCredential.userId, identitiesQuery)),
    db.select({ botId: communityBotBinding.userId, machineId: communityBotBinding.machineId })
      .from(communityBotBinding)
      .where(inArray(communityBotBinding.userId, identitiesQuery)),
    db.select({ id: communityServer.id, icon: communityServer.icon })
      .from(communityServer)
      .where(inArray(communityServer.ownerId, identitiesQuery)),
    db.select({ serverId: communityServerMember.serverId, userId: communityServerMember.userId })
      .from(communityServerMember)
      .where(inArray(communityServerMember.serverId, ownedServerIdsQuery)),
    db.selectDistinct({ userId: accountChannelCursor.accountId })
      .from(accountChannelCursor)
      .where(and(
        exists(db.select({ id: user.id }).from(user).where(and(
          eq(user.id, accountChannelCursor.accountId), eq(user.isBot, false), isNull(user.deletedAt),
        ))),
        or(
          inArray(accountChannelCursor.channelId, doomedChannelIdsQuery),
          inArray(accountChannelCursor.channelId, authoredChannelIdsQuery),
          inArray(accountChannelCursor.readMessageId, doomedMessageIdsQuery),
        ),
      )),
    db.selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        exists(db.select({ id: user.id }).from(user).where(and(
          eq(user.id, communityMention.userId), eq(user.isBot, false), isNull(user.deletedAt),
        ))),
        inArray(communityMention.messageId, doomedMessageIdsQuery),
      )),
    db.select({ r2Key: communityDiagnosticReport.r2Key })
      .from(communityDiagnosticReport)
      .where(inArray(communityDiagnosticReport.ownerUserId, identitiesQuery)),
  ])

  const identity = identities.find((row) => row.id === userId)
  if (!identity || identity.isBot) return null
  const membersByServer = new Map<string, string[]>()
  for (const row of serverMemberRows) {
    const members = membersByServer.get(row.serverId) ?? []
    members.push(row.userId)
    membersByServer.set(row.serverId, members)
  }

  const uniqueMachineCredentials = [
    ...new Map(
      machineCredentials
        .filter((row) => Boolean(row.doName) && Boolean(row.machineId))
        .map((row) => [row.doName, { doName: row.doName, machineId: row.machineId }]),
    ).values(),
  ]

  return {
    identity,
    identities,
    providers,
    machineDoNames: unique(machineCredentials.map((row) => row.doName)),
    machineCredentials: uniqueMachineCredentials,
    botBindings,
    ownedServers: serverRows.map((row) => ({
      ...row,
      memberIds: unique(membersByServer.get(row.id) ?? []),
    })),
    readStateUserIds: unique([
      ...impactedReadStateRows.map((row) => row.userId),
      ...impactedMentionRows.map((row) => row.userId),
    ]).filter((id) => id !== userId),
    media: {
      communityExactKeys: unique([
        ...identities.map((row) => `${row.isBot ? "bot" : "user"}-avatar/${row.id}`),
        ...identities.map((row) => row.avatarObjectKey),
        ...serverRows.map((row) => row.icon),
      ]),
      communityPrefixes: unique([
        ...identities.map((row) => `${row.isBot ? "bot" : "user"}-avatar/${row.id}/`),
        ...serverRows.map((row) => `server-icon/${row.id}/`),
      ]),
      bugReportExactKeys: unique(diagnosticRows.map((row) => row.r2Key)),
      bugReportPrefixes: identities.map((row) => `bug-reports/${row.id}/`),
    },
  }
}

function deleteOwnedPagesBuilder(
  db: Database,
  identitiesQuery: SQLWrapper,
) {
  return db
    .delete(communityPage)
    .where(inArray(communityPage.ownerUserId, identitiesQuery))
}

function deleteOwnedMemesBuilder(
  db: Database,
  identitiesQuery: SQLWrapper,
) {
  return db
    .delete(communityUserMeme)
    .where(inArray(communityUserMeme.ownerUserId, identitiesQuery))
}

export async function deleteAccountRows(
  db: Database,
  snapshot: AccountDeletionSnapshot,
): Promise<{ deleted: boolean; readStateRevisions: Array<{ userId: string; revision: number }> }> {
  const userId = snapshot.identity.id
  const identitiesQuery = db
    .select({ id: user.id })
    .from(user)
    .where(or(
      eq(user.id, userId),
      and(eq(user.ownerUserId, userId), eq(user.isBot, true)),
    ))
  const ownedServerIdsQuery = db
    .select({ id: communityServer.id })
    .from(communityServer)
    .where(inArray(communityServer.ownerId, identitiesQuery))
  const authoredMessagesQuery = db
    .select({ id: communityMessage.id })
    .from(communityMessage)
    .where(inArray(communityMessage.authorId, identitiesQuery))
  const affectedChannelIdsQuery = db
    .select({ id: communityMessage.channelId })
    .from(communityMessage)
    .where(inArray(communityMessage.authorId, identitiesQuery))
  const unreferencedOwnedAttachmentIdsQuery = db
    .select({ id: communityAttachment.id })
    .from(communityAttachment)
    .leftJoin(
      communityMessageAttachment,
      eq(communityMessageAttachment.attachmentId, communityAttachment.id),
    )
    .leftJoin(
      communityPage,
      eq(communityPage.archiveAttachmentId, communityAttachment.id),
    )
    .leftJoin(
      communityUserMeme,
      eq(communityUserMeme.attachmentId, communityAttachment.id),
    )
    .where(and(
      inArray(communityAttachment.uploaderId, identitiesQuery),
      isNull(communityMessageAttachment.attachmentId),
      isNull(communityPage.archiveAttachmentId),
      isNull(communityUserMeme.attachmentId),
    ))
  const statements = [
    db.update(communityChannel).set({
      messageCount: sql<number>`(
        SELECT COUNT(*) FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${communityChannel.id}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
      )`,
      lastMessageAt: sql<string | null>`(
        SELECT MAX(remaining_message.created_at) FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${communityChannel.id}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
          AND remaining_message.deleted_at IS NULL
          AND ${isNotSystemMessageSql(sql.raw("remaining_message.type"))}
      )`,
      lastVisibleSeq: sql<number>`COALESCE((
        SELECT MAX(remaining_message.seq) FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${communityChannel.id}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
          AND remaining_message.deleted_at IS NULL
          AND ${isNotSystemMessageSql(sql.raw("remaining_message.type"))}
      ), 0)`,
    }).where(and(
      inArray(communityChannel.id, affectedChannelIdsQuery),
      or(isNull(communityChannel.serverId), sql`${communityChannel.serverId} NOT IN (${ownedServerIdsQuery})`),
    )),
    db.update(accountChannelCursor).set({
      readMessageId: sql<string | null>`(
        SELECT remaining_message.id FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${accountChannelCursor.channelId}
          AND remaining_message.seq <= ${accountChannelCursor.readSeq}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
        ORDER BY remaining_message.seq DESC LIMIT 1
      )`,
      readSeq: sql<number>`COALESCE((
        SELECT remaining_message.seq FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${accountChannelCursor.channelId}
          AND remaining_message.seq <= ${accountChannelCursor.readSeq}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
        ORDER BY remaining_message.seq DESC LIMIT 1
      ), 0)`,
      readAt: sql<string | null>`(
        SELECT remaining_message.created_at FROM ${communityMessage} AS remaining_message
        WHERE remaining_message.channel_id = ${accountChannelCursor.channelId}
          AND remaining_message.seq <= ${accountChannelCursor.readSeq}
          AND remaining_message.author_id NOT IN (${identitiesQuery})
        ORDER BY remaining_message.seq DESC LIMIT 1
      )`,
    }).where(inArray(accountChannelCursor.readMessageId, authoredMessagesQuery)),
    db.update(accountChannelCursor).set({ hasUnread: 0 }).where(and(
      inArray(accountChannelCursor.channelId, affectedChannelIdsQuery),
      eq(accountChannelCursor.participating, 1),
      eq(accountChannelCursor.hasUnread, 1),
      sql`
        MAX(${accountChannelCursor.readSeq}, ${accountChannelCursor.floorSeq}) >= COALESCE((
          SELECT MAX(m.seq)
          FROM community_message m
          WHERE m.channel_id = ${accountChannelCursor.channelId}
            AND m.author_id NOT IN (${identitiesQuery})
            AND m.deleted_at IS NULL
            AND ${isNotSystemMessageSql(sql.raw("m.type"))}
            AND m.author_id != ${accountChannelCursor.accountId}
        ), 0)
      `,
    )),
    ...(snapshot.readStateUserIds.length > 0
      ? [
          advanceReadStateRevisionsForUsersBuilder(
            db,
            snapshot.readStateUserIds,
            sql<boolean>`EXISTS (
              SELECT 1 FROM ${user} AS revision_user
              WHERE revision_user.id = CAST(value AS TEXT)
                AND revision_user.isBot = 0
                AND revision_user.deletedAt IS NULL
            )`,
            { bumpFullSync: true },
          ),
        ]
      : []),
    deleteOwnedPagesBuilder(db, identitiesQuery),
    deleteOwnedMemesBuilder(db, identitiesQuery),
    db.delete(communityServer).where(inArray(communityServer.ownerId, identitiesQuery)),
    db.delete(communityAttachment).where(inArray(communityAttachment.id, unreferencedOwnedAttachmentIdsQuery)),
    db.delete(communityDiagnosticReport).where(inArray(communityDiagnosticReport.ownerUserId, identitiesQuery)),
    db.delete(communityFriendship).where(inArray(communityFriendship.needsOwnerApproval, identitiesQuery)),
    db.delete(deviceCode).where(inArray(deviceCode.userId, identitiesQuery)),
    db.delete(verification).where(or(
      inArray(verification.identifier, db
        .select({ identifier: sql<string>`'sign-in-otp-' || lower(${user.email})` })
        .from(user)
        .where(inArray(user.id, identitiesQuery))),
      inArray(verification.identifier, db
        .select({ identifier: sql<string>`'email-verification-otp-' || lower(${user.email})` })
        .from(user)
        .where(inArray(user.id, identitiesQuery))),
      inArray(verification.identifier, db
        .select({ identifier: sql<string>`'forget-password-otp-' || lower(${user.email})` })
        .from(user)
        .where(inArray(user.id, identitiesQuery))),
      inArray(verification.identifier, db
        .select({ identifier: sql<string>`'change-email-otp-' || lower(${user.email})` })
        .from(user)
        .where(inArray(user.id, identitiesQuery))),
      inArray(verification.identifier, db
        .select({ identifier: sql<string>`'account-deletion-otp:' || ${user.id} || ':' || lower(${user.email})` })
        .from(user)
        .where(inArray(user.id, identitiesQuery))),
      and(
        sql<boolean>`${verification.identifier} LIKE 'one-time-token:%'`,
        inArray(verification.value, db
          .select({ token: session.token })
          .from(session)
          .where(inArray(session.userId, identitiesQuery))),
      ),
    )),
    db.delete(user).where(and(eq(user.ownerUserId, userId), eq(user.isBot, true))),
    db.delete(user).where(and(eq(user.id, userId), eq(user.isBot, false))).returning({ id: user.id }),
  ]

  const results = await db.batch(statements as any) as unknown[]
  const revisionIndex = 3
  const deleteIndex = statements.length - 1
  const deletedRows = results[deleteIndex] as Array<{ id: string }>
  return {
    deleted: deletedRows.length > 0,
    readStateRevisions: snapshot.readStateUserIds.length > 0
      ? results[revisionIndex] as Array<{ userId: string; revision: number }>
      : [],
  }
}

export async function beginAccountDeletion(db: Database, userId: string) {
  const now = new Date().toISOString()
  const identitiesQuery = db
    .select({ id: user.id })
    .from(user)
    .where(or(
      eq(user.id, userId),
      and(eq(user.ownerUserId, userId), eq(user.isBot, true)),
    ))
  await db.batch([
    db.update(user).set({ deletedAt: now })
      .where(and(isNull(user.deletedAt), or(eq(user.id, userId), and(eq(user.ownerUserId, userId), eq(user.isBot, true))))),
    db.delete(session).where(eq(session.userId, userId)),
    db.delete(communityServerMember).where(inArray(communityServerMember.userId, identitiesQuery)),
    db.update(communityPushDevice).set({
      disabledAt: now,
      liveActivityStartTokenEncrypted: null,
      liveActivityPushTokenEncrypted: null,
      liveActivityUpdatedAt: null,
      directReplyTokenHash: null,
      directReplyTokenIssuedAt: null,
      updatedAt: now,
    }).where(and(eq(communityPushDevice.userId, userId), isNull(communityPushDevice.disabledAt))),
    db.update(user).set({ updatedAt: now }).where(eq(user.id, userId)),
  ])
}

export async function listAccountOwnedBotIds(
  db: Database,
  ownerId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.ownerUserId, ownerId), eq(user.isBot, true)))
  return rows.map((row) => row.id)
}

export async function listAccountGroupDmChannelsByUser(
  db: Database,
  userId: string,
): Promise<Map<string, string[]>> {
  const rows = await db
    .select({
      userId: communityChannelMember.userId,
      channelId: communityChannelMember.channelId,
    })
    .from(user)
    .innerJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.userId, user.id),
        eq(communityChannelMember.relation, "access"),
      ),
    )
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "group_dm"),
      ),
    )
    .where(or(eq(user.id, userId), and(eq(user.ownerUserId, userId), eq(user.isBot, true))))
  const byUser = new Map<string, string[]>()
  for (const row of rows) {
    const list = byUser.get(row.userId)
    if (list) list.push(row.channelId)
    else byUser.set(row.userId, [row.channelId])
  }
  return byUser
}

export async function listPendingAccountDeletions(db: Database) {
  return db.select({ id: user.id }).from(user)
    .where(and(eq(user.isBot, false), isNotNull(user.deletedAt)))
    .orderBy(user.updatedAt, user.id).limit(25)
}

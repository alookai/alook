import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import {
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityNotificationSetting,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import { upsertParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { workThreadMeta } from "../../work-threads-schema";
import { runWorkThreadUpdateAndReload, type WorkThreadRecord } from "./work-thread-local-sync";
import { extractMentionedUserIds } from "../../../lib/community-mentions";
import { formatHandle } from "../../../lib/discriminator";
import { MENTION_KIND } from "../../../constants/community";

export const MAX_CONSECUTIVE_BOT_WORK_TURNS = 3;

export interface ActiveOwnerBotIdentity {
  id: string;
  userId: string;
  name: string;
  discriminator: string;
}

const activeBotBindingJoin = and(
  eq(communityBotBinding.userId, user.id),
  eq(communityBotBinding.isActive, true),
);

const isWorkTurnMessageSql = eq(communityMessage.authorRole, "work_agent");

/**
 * Resolves the work-thread `creator_id` that `userId` is permitted to read:
 * - Non-deleted human -> `userId` (only their own work threads).
 * - Active, non-deleted bot -> `ownerUserId` (only their owner's work threads).
 * - Revoked/inactive/deleted/unknown user -> `null`.
 */
export async function resolveWorkThreadAllowedCreatorId(
  db: Database,
  userId: string,
): Promise<string | null> {
  const rows = await db
    .select({
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
      isActive: communityBotBinding.isActive,
    })
    .from(user)
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(eq(user.id, userId))
    .limit(1);
  const viewer = rows[0];
  if (!viewer || viewer.deletedAt) return null;
  if (!viewer.isBot) return userId;
  return viewer.isActive && viewer.ownerUserId ? viewer.ownerUserId : null;
}

export async function listActiveOwnerBotsForWorkThread(
  db: Database,
  ownerUserId: string,
): Promise<ActiveOwnerBotIdentity[]> {
  const rows = await db
    .select({ id: user.id, name: user.name, discriminator: user.discriminator })
    .from(user)
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(eq(user.ownerUserId, ownerUserId), eq(user.isBot, true), isNull(user.deletedAt)));
  return rows.map((row) => ({ id: row.id, userId: row.id, name: row.name, discriminator: row.discriminator }));
}

async function listEnrolledOwnerBotsForWorkThread(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<ActiveOwnerBotIdentity[]> {
  const rows = await db
    .select({ id: user.id, name: user.name, discriminator: user.discriminator })
    .from(communityChannelMember)
    .innerJoin(
      user,
      and(
        eq(user.id, communityChannelMember.userId),
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
      ),
    )
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
    ));
  return rows.map((row) => ({ id: row.id, userId: row.id, name: row.name, discriminator: row.discriminator }));
}

export async function resolveActiveOwnerBotMentionsForWorkThread(
  db: Database,
  input: {
    ownerUserId: string;
    content: string;
    authorId?: string;
    ownerBots?: readonly ActiveOwnerBotIdentity[];
  },
): Promise<{
  mentionedBotUserIds: string[];
  ownerBots: ActiveOwnerBotIdentity[];
  ownerBotHandles: string[];
}> {
  const ownerBots = input.ownerBots
    ? [...input.ownerBots]
    : await listActiveOwnerBotsForWorkThread(db, input.ownerUserId);
  const ownerBotHandles = ownerBots.map((bot) => formatHandle(bot.name, bot.discriminator));
  if (ownerBots.length === 0 || !input.content.includes("@")) {
    return { mentionedBotUserIds: [], ownerBots, ownerBotHandles };
  }
  const mentionedBotUserIds = [...new Set(extractMentionedUserIds(input.content, ownerBots))]
    .filter((uid) => uid !== input.authorId);
  return { mentionedBotUserIds, ownerBots, ownerBotHandles };
}

function isoMinusOneMs(iso?: string): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return new Date((Number.isFinite(ms) ? ms : Date.now()) - 1).toISOString();
}

export function buildEnrollOwnerBotStatements(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    botUserIds: readonly string[];
    messageId?: string;
    messageSeq?: number;
    addedAt?: string;
  },
): BatchItem<"sqlite">[] {
  const addedAt = input.addedAt ?? isoMinusOneMs();
  const statements: BatchItem<"sqlite">[] = [];
  for (const botUserId of input.botUserIds) {
    statements.push(
      db.insert(communityChannelMember).values({
        id: nanoid(),
        channelId: input.channelId,
        userId: botUserId,
        relation: "access",
        source: "added",
        addedBy: input.ownerUserId,
        addedAt,
      }).onConflictDoNothing(),
      db.insert(communityNotificationSetting).values({
        id: nanoid(),
        userId: botUserId,
        serverId: null,
        channelId: input.channelId,
        level: "mentions",
      }).onConflictDoNothing(),
    );
    if (input.messageId) {
      statements.push(
        db.insert(communityMention).values({
          messageId: input.messageId,
          channelId: input.channelId,
          ...(input.messageSeq !== undefined ? { messageSeq: input.messageSeq } : {}),
          userId: botUserId,
          kind: MENTION_KIND.MENTION,
        }).onConflictDoNothing(),
      );
    }
  }
  if (input.botUserIds.length > 0) {
    statements.push(upsertParticipatingCursorsBuilder(db, input.channelId, input.botUserIds, { initialHasUnread: true }));
  }
  return statements;
}

export async function enrollAndExtractOwnerBotMentions(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    content: string;
    messageId?: string;
    messageSeq?: number;
    messageCreatedAt?: string;
    authorId?: string;
    ownerBots?: readonly ActiveOwnerBotIdentity[];
    allowEnroll?: boolean;
  },
): Promise<{
  mentionedBotUserIds: string[];
  ownerBots: ActiveOwnerBotIdentity[];
  ownerBotHandles: string[];
}> {
  const allowEnroll = input.allowEnroll !== false;
  let candidateBots = input.ownerBots;
  if (!allowEnroll) {
    const enrolled = await listEnrolledOwnerBotsForWorkThread(db, input.channelId, input.ownerUserId);
    if (input.ownerBots) {
      const enrolledIds = new Set(enrolled.map((bot) => bot.userId));
      candidateBots = input.ownerBots.filter((bot) => enrolledIds.has(bot.userId));
    } else {
      candidateBots = enrolled;
    }
  }
  const resolved = await resolveActiveOwnerBotMentionsForWorkThread(db, {
    ...input,
    ...(candidateBots ? { ownerBots: candidateBots } : {}),
  });
  if (resolved.mentionedBotUserIds.length > 0) {
    let referenceIso = input.messageCreatedAt;
    let messageSeq = input.messageSeq;
    const needsCreatedAt = allowEnroll && !referenceIso;
    if ((needsCreatedAt || messageSeq === undefined) && input.messageId) {
      const msgRows = await db
        .select({ createdAt: communityMessage.createdAt, seq: communityMessage.seq })
        .from(communityMessage)
        .where(eq(communityMessage.id, input.messageId))
        .limit(1);
      referenceIso = referenceIso ?? msgRows[0]?.createdAt;
      messageSeq = messageSeq ?? msgRows[0]?.seq;
    }
    const statements = allowEnroll
      ? buildEnrollOwnerBotStatements(db, {
          channelId: input.channelId,
          ownerUserId: input.ownerUserId,
          botUserIds: resolved.mentionedBotUserIds,
          messageId: input.messageId,
          messageSeq,
          addedAt: isoMinusOneMs(referenceIso),
        })
      : input.messageId
        ? resolved.mentionedBotUserIds.map((botUserId) =>
            db.insert(communityMention).values({
              messageId: input.messageId!,
              channelId: input.channelId,
              ...(messageSeq !== undefined ? { messageSeq } : {}),
              userId: botUserId,
              kind: MENTION_KIND.MENTION,
            }).onConflictDoNothing(),
          )
        : [];
    if (statements.length > 0) await runBatchDynamic(db, statements);
  }
  return resolved;
}

export async function listWorkThreadAllNotifyBotIds(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .innerJoin(
      communityNotificationSetting,
      and(
        eq(communityNotificationSetting.channelId, communityChannelMember.channelId),
        eq(communityNotificationSetting.userId, communityChannelMember.userId),
      ),
    )
    .innerJoin(
      user,
      and(
        eq(user.id, communityChannelMember.userId),
        eq(user.isBot, true),
        eq(user.ownerUserId, ownerUserId),
        isNull(user.deletedAt),
      ),
    )
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
      eq(communityNotificationSetting.level, "all"),
    ));
  return rows.map((r) => r.userId);
}

export async function listAccessibleWorkThreadsForUser(
  db: Database,
  userId: string,
): Promise<Array<{ channelId: string; title: string; updatedAt: string }>> {
  const allowedCreatorId = await resolveWorkThreadAllowedCreatorId(db, userId);
  if (!allowedCreatorId) return [];
  if (allowedCreatorId === userId) {
    return db
      .select({
        channelId: communityChannel.id,
        title: communityChannel.name,
        updatedAt: workThreadMeta.updatedAt,
      })
      .from(workThreadMeta)
      .innerJoin(
        communityChannel,
        and(
          eq(communityChannel.id, workThreadMeta.channelId),
          eq(communityChannel.type, "work_thread"),
          eq(communityChannel.creatorId, userId),
        ),
      )
      .where(and(
        eq(workThreadMeta.ownerUserId, userId),
        isNull(workThreadMeta.archivedAt),
      ))
      .orderBy(desc(workThreadMeta.updatedAt));
  }
  return db
    .select({
      channelId: communityChannel.id,
      title: communityChannel.name,
      updatedAt: workThreadMeta.updatedAt,
    })
    .from(communityChannelMember)
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "work_thread"),
        eq(communityChannel.creatorId, allowedCreatorId),
      ),
    )
    .innerJoin(workThreadMeta, eq(workThreadMeta.channelId, communityChannel.id))
    .where(and(
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "access"),
      isNull(workThreadMeta.archivedAt),
    ))
    .orderBy(desc(workThreadMeta.updatedAt));
}

export async function countConsecutiveBotWorkTurnsSinceLastHuman(
  db: Database,
  channelId: string,
  opts?: { excludeMessageId?: string },
): Promise<number> {
  const lastHumanRows = await db
    .select({ seq: communityMessage.seq })
    .from(communityMessage)
    .innerJoin(user, eq(user.id, communityMessage.authorId))
    .where(and(
      eq(communityMessage.channelId, channelId),
      isNull(communityMessage.deletedAt),
      eq(user.isBot, false),
      sql`NOT ${isWorkTurnMessageSql}`,
    ))
    .orderBy(desc(communityMessage.seq))
    .limit(1);
  const lastHumanSeq = lastHumanRows[0]?.seq ?? 0;

  const botStatsRows = await db
    .select({
      botMessages: sql<number>`COALESCE(SUM(CASE WHEN ${user.isBot} = 1 AND NOT ${isWorkTurnMessageSql} THEN 1 ELSE 0 END), 0)`,
      firstBotSeq: sql<number | null>`MIN(CASE WHEN ${user.isBot} = 1 AND NOT ${isWorkTurnMessageSql} THEN ${communityMessage.seq} END)`,
    })
    .from(communityMessage)
    .innerJoin(user, eq(user.id, communityMessage.authorId))
    .where(and(
      eq(communityMessage.channelId, channelId),
      gt(communityMessage.seq, lastHumanSeq),
      isNull(communityMessage.deletedAt),
      ...(opts?.excludeMessageId ? [ne(communityMessage.id, opts.excludeMessageId)] : []),
    ));
  const botMessages = Number(botStatsRows[0]?.botMessages ?? 0);
  const firstBotSeq = botStatsRows[0]?.firstBotSeq ?? null;
  if (firstBotSeq === null) return 0;
  if (botMessages >= MAX_CONSECUTIVE_BOT_WORK_TURNS) return botMessages;

  const turnRows = await db
    .select({
      botWorkTurns: sql<number>`COUNT(*)`,
    })
    .from(communityMessage)
    .where(and(
      eq(communityMessage.channelId, channelId),
      gt(communityMessage.seq, firstBotSeq),
      isNull(communityMessage.deletedAt),
      isWorkTurnMessageSql,
      ...(opts?.excludeMessageId ? [ne(communityMessage.id, opts.excludeMessageId)] : []),
    ));
  const botWorkTurns = Number(turnRows[0]?.botWorkTurns ?? 0);
  return Math.max(botMessages, botWorkTurns);
}

export async function listExistingWorkThreadChannelIds(
  db: Database,
  machineId: string,
  channelIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(channelIds.filter(Boolean))];
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({ channelId: workThreadMeta.channelId, machineId: workThreadMeta.machineId })
    .from(workThreadMeta)
    .where(inArray(workThreadMeta.channelId, jsonTextSet(db, unique)));
  return new Set(rows.filter((r) => r.machineId === machineId).map((r) => r.channelId));
}

export async function listExpiredArchivedWorkThreads(
  db: Database,
  cutoffIso: string,
  limit = 50,
): Promise<Array<{ channelId: string; ownerUserId: string; machineId: string | null }>> {
  return db
    .select({
      channelId: workThreadMeta.channelId,
      ownerUserId: workThreadMeta.ownerUserId,
      machineId: workThreadMeta.machineId,
    })
    .from(workThreadMeta)
    .where(and(isNotNull(workThreadMeta.archivedAt), lte(workThreadMeta.archivedAt, cutoffIso)))
    .orderBy(asc(workThreadMeta.archivedAt), asc(workThreadMeta.channelId))
    .limit(limit);
}

function autoArchiveEligibleWorkThreadPredicate(cutoffIso: string) {
  return and(
    isNull(workThreadMeta.archivedAt),
    isNull(workThreadMeta.pinnedAt),
    or(eq(workThreadMeta.status, "idle"), eq(workThreadMeta.status, "failed")),
    lte(workThreadMeta.updatedAt, cutoffIso),
  );
}

function inactiveChannelMessagePredicate(cutoffIso: string) {
  return or(isNull(communityChannel.lastMessageAt), lte(communityChannel.lastMessageAt, cutoffIso));
}

export async function listInactiveWorkThreadsForAutoArchive(
  db: Database,
  cutoffIso: string,
  limit = 50,
): Promise<Array<{ channelId: string; ownerUserId: string; machineId: string | null }>> {
  return db
    .select({
      channelId: workThreadMeta.channelId,
      ownerUserId: workThreadMeta.ownerUserId,
      machineId: workThreadMeta.machineId,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(and(autoArchiveEligibleWorkThreadPredicate(cutoffIso), inactiveChannelMessagePredicate(cutoffIso)))
    .orderBy(asc(workThreadMeta.updatedAt), asc(workThreadMeta.channelId))
    .limit(limit);
}

export async function autoArchiveInactiveWorkThread(
  db: Database,
  input: { channelId: string; ownerUserId: string; cutoffIso: string },
): Promise<WorkThreadRecord | null> {
  const now = new Date().toISOString();
  const updateStmt = db
    .update(workThreadMeta)
    .set({ archivedAt: now, queuedJson: null, updatedAt: now })
    .where(
      and(
        eq(workThreadMeta.channelId, input.channelId),
        eq(workThreadMeta.ownerUserId, input.ownerUserId),
        autoArchiveEligibleWorkThreadPredicate(input.cutoffIso),
        exists(
          db
            .select({ id: communityChannel.id })
            .from(communityChannel)
            .where(and(eq(communityChannel.id, input.channelId), inactiveChannelMessagePredicate(input.cutoffIso))),
        ),
      ),
    )
    .returning({ channelId: workThreadMeta.channelId });
  return runWorkThreadUpdateAndReload(
    db,
    [updateStmt],
    and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId))!,
    { requireFirstRow: true, dynamic: true },
  );
}

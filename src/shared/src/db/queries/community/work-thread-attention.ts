import { and, asc, desc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "../..";
import {
  accountChannelCursor,
  communityChannel,
  communityMessage,
  communityMessageAttachment,
} from "../../community-schema";
import { workProject, workThreadMeta } from "../../work-threads-schema";
import type { ActiveWorkThreadSnapshot } from "../../../community/ws-events";
import { WORK_THREAD_APPROVAL_CARD_TYPES, type WorkThreadStatus } from "../../../community/work-threads";
import type { CommunityMessagePosition } from "../../../community/resources";
import type { AttentionIncludedWorkThread } from "../../../community/attention";
import { CHANNEL_COLUMNS, type CommunityChannelRow } from "./channel";

export const MAX_ATTENTION_WORK_THREADS_LIMIT = 100;

const [BOT_CREATION_CARD_TYPE, SERVER_SETUP_CARD_TYPE, BOT_TRIGGER_CARD_TYPE] =
  WORK_THREAD_APPROVAL_CARD_TYPES;

function isApprovalCardType() {
  return or(
    eq(communityMessage.type, BOT_CREATION_CARD_TYPE),
    eq(communityMessage.type, SERVER_SETUP_CARD_TYPE),
    eq(communityMessage.type, BOT_TRIGGER_CARD_TYPE),
  );
}

export function isOwnerUnreadCandidateMessage(ownerUserId: string) {
  return and(
    isNull(communityMessage.deletedAt),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    or(
      ne(communityMessage.authorId, ownerUserId),
      eq(communityMessage.authorRole, "work_agent"),
      isApprovalCardType(),
    ),
  );
}

export function isVisibleWorkThreadMessage() {
  const trimmedContent = sql`trim(COALESCE(${communityMessage.content}, ''), ' ' || char(9, 10, 13))`;
  const isSilentWorkTurnSentinel = sql`(
    ${communityMessage.authorRole} = 'work_agent'
    AND ${trimmedContent} IN ('NO_REPLY', '\`NO_REPLY\`')
  )`;
  return or(
    isApprovalCardType(),
    eq(communityMessage.type, "question"),
    isNotNull(communityMessageAttachment.messageId),
    and(
      sql`NOT (${isSilentWorkTurnSentinel})`,
      or(
        sql`length(${trimmedContent}) > 0`,
        sql`(${communityMessage.embeds} IS NOT NULL AND ${communityMessage.embeds} != '[]')`,
      ),
    ),
  );
}

function sortAndFilterAttentionWorkThreadRows<
  T extends {
    id: string;
    status: string;
    lastMessageAt: string | null;
    updatedAt: string;
    unreadCount: number;
  },
>(rows: readonly T[], limit = MAX_ATTENTION_WORK_THREADS_LIMIT): T[] {
  const boundedLimit = Math.max(1, Math.min(limit, MAX_ATTENTION_WORK_THREADS_LIMIT));
  const filtered = rows.filter((row) => Number(row.unreadCount ?? 0) > 0 || row.status === "waiting_input");
  if (filtered.length > 1) {
    filtered.sort((a, b) => {
      const aTime = a.lastMessageAt ?? a.updatedAt;
      const bTime = b.lastMessageAt ?? b.updatedAt;
      return (bTime < aTime ? -1 : bTime > aTime ? 1 : 0) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
    });
  }
  return filtered.slice(0, boundedLimit);
}

/**
 * Isolated `work_thread` unread & `waiting_input` query for `GET /attention`.
 * Driven by `idx_work_thread_meta_owner_updated (owner_user_id)` and strictly
 * scoped to active non-archived owner work threads. Uses indexed scalar
 * aggregates over `idx_message_channel_seq` (`seq > COALESCE(read_seq, 0)`)
 * so SQLite needs neither `TEMP B-TREE FOR GROUP BY` nor `TEMP B-TREE FOR ORDER BY`.
 */
export function buildAttentionWorkThreadsQuery(
  db: Database,
  ownerUserId: string,
) {
  const unreadWhere = and(
    eq(communityMessage.channelId, workThreadMeta.channelId),
    gt(communityMessage.seq, sql<number>`COALESCE(${accountChannelCursor.readSeq}, 0)`),
    isOwnerUnreadCandidateMessage(ownerUserId),
    isVisibleWorkThreadMessage(),
  );
  const unreadCountSql = sql<number>`(
    SELECT COUNT(*)
    FROM ${communityMessage}
    LEFT JOIN ${communityMessageAttachment}
      ON ${communityMessageAttachment.messageId} = ${communityMessage.id}
      AND ${communityMessageAttachment.position} = 0
    WHERE ${unreadWhere}
  )`.mapWith(Number).as("unread_count");
  const lastUnreadSeqSql = sql<number>`(
    SELECT COALESCE(MAX(${communityMessage.seq}), 0)
    FROM ${communityMessage}
    LEFT JOIN ${communityMessageAttachment}
      ON ${communityMessageAttachment.messageId} = ${communityMessage.id}
      AND ${communityMessageAttachment.position} = 0
    WHERE ${unreadWhere}
  )`.mapWith(Number).as("last_unread_seq");

  return db
    .select({
      ...CHANNEL_COLUMNS,
      projectId: workThreadMeta.projectId,
      machineId: workThreadMeta.machineId,
      status: workThreadMeta.status,
      updatedAt: workThreadMeta.updatedAt,
      lastUnreadSeq: lastUnreadSeqSql,
      unreadCount: unreadCountSql,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, ownerUserId),
        eq(accountChannelCursor.channelId, workThreadMeta.channelId),
      ),
    )
    .where(
      and(
        eq(workThreadMeta.ownerUserId, ownerUserId),
        isNull(workThreadMeta.archivedAt),
        sql`${communityChannel.archived} = 0`,
        sql`${communityChannel.type} = 'work_thread'`,
        eq(communityChannel.creatorId, ownerUserId),
        or(
          sql`${workThreadMeta.status} = 'waiting_input'`,
          and(eq(communityChannel.lastSeq, 0), gt(communityChannel.messageCount, 0)),
          gt(communityChannel.lastSeq, sql<number>`COALESCE(${accountChannelCursor.readSeq}, 0)`),
        ),
      ),
    );
}

export type RawAttentionWorkThreadRow = Awaited<ReturnType<typeof buildAttentionWorkThreadsQuery>>[number];

export async function listAttentionWorkThreadsForOwner(
  db: Database,
  ownerUserId: string,
  limit = MAX_ATTENTION_WORK_THREADS_LIMIT,
): Promise<RawAttentionWorkThreadRow[]> {
  const rows = await buildAttentionWorkThreadsQuery(db, ownerUserId);
  return sortAndFilterAttentionWorkThreadRows(rows, limit);
}

export function mapAttentionWorkThreadRows(
  rows: readonly RawAttentionWorkThreadRow[],
  limit = MAX_ATTENTION_WORK_THREADS_LIMIT,
): {
  workThreads: AttentionIncludedWorkThread[];
  channels: CommunityChannelRow[];
} {
  const workThreads: AttentionIncludedWorkThread[] = [];
  const channels: CommunityChannelRow[] = [];
  for (const row of sortAndFilterAttentionWorkThreadRows(rows, limit)) {
    const unreadCount = Number(row.unreadCount ?? 0);
    const lastUnreadSeq = Number(row.lastUnreadSeq ?? 0);
    const status = row.status as WorkThreadStatus;
    workThreads.push({
      channelId: row.id,
      projectId: row.projectId ?? null,
      machineId: row.machineId ?? null,
      title: row.name ?? "",
      status,
      lastMessageAt: row.lastMessageAt ?? null,
      lastUnreadSeq,
      unreadCount,
      pendingInput: null,
    });
    channels.push({
      id: row.id,
      serverId: row.serverId,
      categoryId: row.categoryId,
      name: row.name,
      type: row.type,
      topic: row.topic,
      position: row.position,
      parentChannelId: row.parentChannelId,
      creatorId: row.creatorId,
      messageCount: row.messageCount,
      archived: row.archived,
      postingPolicy: row.postingPolicy,
      botDefaultPermission: row.botDefaultPermission,
      defaultNotificationLevel: row.defaultNotificationLevel,
      parentMessageId: row.parentMessageId,
      lastMessageAt: row.lastMessageAt,
      createdAt: row.createdAt,
    });
  }
  return { workThreads, channels };
}

export async function listActiveWorkThreadChannelIdsForOwner(
  db: Database,
  ownerUserId: string,
): Promise<string[]> {
  const rows = await db
    .select({ channelId: workThreadMeta.channelId })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, ownerUserId),
        eq(accountChannelCursor.channelId, workThreadMeta.channelId),
      ),
    )
    .where(
      and(
        eq(workThreadMeta.ownerUserId, ownerUserId),
        isNull(workThreadMeta.archivedAt),
        sql`${communityChannel.archived} = 0`,
        sql`${communityChannel.type} = 'work_thread'`,
        eq(communityChannel.creatorId, ownerUserId),
        or(
          and(eq(communityChannel.lastSeq, 0), gt(communityChannel.messageCount, 0)),
          gt(communityChannel.lastSeq, sql<number>`COALESCE(${accountChannelCursor.readSeq}, 0)`),
        ),
      ),
    );
  return rows.map((row) => row.channelId);
}

export async function getFirstWorkTurnMessageAfterSeq(
  db: Database,
  target: { channelId: string; ownerUserId: string; afterSeq: number; throughSeq: number },
): Promise<CommunityMessagePosition | null> {
  const rows = await db
    .select({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      authorId: communityMessage.authorId,
    })
    .from(communityMessage)
    .leftJoin(
      communityMessageAttachment,
      and(
        eq(communityMessageAttachment.messageId, communityMessage.id),
        eq(communityMessageAttachment.position, 0),
      ),
    )
    .where(
      and(
        eq(communityMessage.channelId, target.channelId),
        gt(communityMessage.seq, target.afterSeq),
        lte(communityMessage.seq, target.throughSeq),
        isOwnerUnreadCandidateMessage(target.ownerUserId),
        isVisibleWorkThreadMessage(),
      ),
    )
    .orderBy(asc(communityMessage.seq))
    .limit(1);
  return rows[0] ?? null;
}

export async function listRunningWorkThreadsForOwner(
  db: Database,
  ownerUserId: string,
  limit = 64,
): Promise<ActiveWorkThreadSnapshot[]> {
  const rows = await db
    .select({
      channelId: workThreadMeta.channelId,
      title: communityChannel.name,
      projectId: workThreadMeta.projectId,
      projectName: workProject.name,
      updatedAt: workThreadMeta.updatedAt,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(workProject, eq(workProject.id, workThreadMeta.projectId))
    .where(
      and(
        eq(workThreadMeta.ownerUserId, ownerUserId),
        eq(workThreadMeta.status, "running"),
        isNull(workThreadMeta.archivedAt),
      ),
    )
    .orderBy(desc(workThreadMeta.updatedAt))
    .limit(limit);
  return rows.map((row) => ({
    channelId: row.channelId,
    title: row.title ?? "",
    projectId: row.projectId ?? null,
    projectName: row.projectName ?? null,
    updatedAt: row.updatedAt,
    lastMessageAt: row.lastMessageAt ?? null,
  }));
}

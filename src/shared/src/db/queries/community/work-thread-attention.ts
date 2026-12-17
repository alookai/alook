import { and, asc, desc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "../..";
import {
  communityChannel,
  communityMessage,
  communityMessageAttachment,
  communityMessageSeq,
  communityReadState,
} from "../../community-schema";
import { workProject, workThreadMeta } from "../../work-threads-schema";
import type { ActiveWorkThreadSnapshot } from "../../../community/ws-events";
import { WORK_TURN_NONCE_PREFIX, type WorkThreadStatus } from "../../../community/work-threads";
import type { CommunityMessagePosition } from "../../../community/resources";
import type { AttentionIncludedWorkThread } from "../../../community/attention";
import { CHANNEL_COLUMNS, type CommunityChannelRow } from "./channel";

const WORK_TURN_NONCE_GLOB_PATTERN = `${WORK_TURN_NONCE_PREFIX}*`;
export const MAX_ATTENTION_WORK_THREADS_LIMIT = 100;

function isApprovalCardType() {
  return or(
    eq(communityMessage.type, "bot_creation_request"),
    eq(communityMessage.type, "server_setup_request"),
    eq(communityMessage.type, "bot_trigger_request"),
  );
}

export function isOwnerUnreadCandidateMessage(ownerUserId: string) {
  return and(
    isNull(communityMessage.deletedAt),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    or(
      ne(communityMessage.authorId, ownerUserId),
      sql`${communityMessage.clientNonce} GLOB ${WORK_TURN_NONCE_GLOB_PATTERN}`,
      isApprovalCardType(),
    ),
  );
}

export function isVisibleWorkThreadMessage() {
  const trimmedContent = sql`trim(COALESCE(${communityMessage.content}, ''), ' ' || char(9, 10, 13))`;
  const isSilentWorkTurnSentinel = sql`(COALESCE(${communityMessage.clientNonce}, '') GLOB ${WORK_TURN_NONCE_GLOB_PATTERN} AND ${trimmedContent} IN ('NO_REPLY', '\`NO_REPLY\`'))`;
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

/**
 * Isolated `work_thread` unread & `waiting_input` query for `GET /attention`.
 * Driven by `idx_work_thread_meta_owner_updated (owner_user_id)` and strictly
 * scoped to active non-archived owner work threads. Assistant replies
 * (`client_nonce GLOB 'srv:work-turn:*'`), invited bot messages
 * (`author_id != owner_user_id`), and work-agent approval cards are matched as
 * residual filters after the indexed `(channel_id, seq > last_read_seq)` range
 * scan on `idx_message_channel_seq`, using the unique `(message_id, position=0)`
 * attachment join to detect attachment-only messages without correlated EXISTS.
 */
export function buildAttentionWorkThreadsQuery(
  db: Database,
  ownerUserId: string,
  limit = MAX_ATTENTION_WORK_THREADS_LIMIT,
) {
  const boundedLimit = Math.max(1, Math.min(limit, MAX_ATTENTION_WORK_THREADS_LIMIT));
  const visibleUnread = and(isNotNull(communityMessage.id), isVisibleWorkThreadMessage());
  return db
    .select({
      ...CHANNEL_COLUMNS,
      projectId: workThreadMeta.projectId,
      machineId: workThreadMeta.machineId,
      status: workThreadMeta.status,
      updatedAt: workThreadMeta.updatedAt,
      lastUnreadSeq: sql<number>`COALESCE(MAX(CASE WHEN ${visibleUnread} THEN ${communityMessage.seq} END), 0)`.mapWith(Number).as("last_unread_seq"),
      unreadCount: sql<number>`COUNT(CASE WHEN ${visibleUnread} THEN ${communityMessage.id} END)`.mapWith(Number).as("unread_count"),
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.userId, ownerUserId),
        eq(communityReadState.channelId, workThreadMeta.channelId),
      ),
    )
    .leftJoin(communityMessageSeq, eq(communityMessageSeq.channelId, workThreadMeta.channelId))
    .leftJoin(
      communityMessage,
      and(
        eq(communityMessage.channelId, workThreadMeta.channelId),
        gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        isOwnerUnreadCandidateMessage(ownerUserId),
      ),
    )
    .leftJoin(
      communityMessageAttachment,
      and(
        eq(communityMessageAttachment.messageId, communityMessage.id),
        eq(communityMessageAttachment.position, 0),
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
          and(isNull(communityMessageSeq.nextSeq), gt(communityChannel.messageCount, 0)),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ),
      ),
    )
    .groupBy(workThreadMeta.channelId)
    .having(
      or(
        sql`COUNT(CASE WHEN ${visibleUnread} THEN ${communityMessage.id} END) > 0`,
        sql`${workThreadMeta.status} = 'waiting_input'`,
      ),
    )
    .orderBy(
      desc(sql`COALESCE(${communityChannel.lastMessageAt}, ${workThreadMeta.updatedAt})`),
      desc(workThreadMeta.channelId),
    )
    .limit(boundedLimit);
}

export type RawAttentionWorkThreadRow = Awaited<ReturnType<typeof buildAttentionWorkThreadsQuery>>[number];

export async function listAttentionWorkThreadsForOwner(
  db: Database,
  ownerUserId: string,
  limit = MAX_ATTENTION_WORK_THREADS_LIMIT,
): Promise<RawAttentionWorkThreadRow[]> {
  return buildAttentionWorkThreadsQuery(db, ownerUserId, limit);
}

export function mapAttentionWorkThreadRows(rows: readonly RawAttentionWorkThreadRow[]): {
  workThreads: AttentionIncludedWorkThread[];
  channels: CommunityChannelRow[];
} {
  const workThreads: AttentionIncludedWorkThread[] = [];
  const channels: CommunityChannelRow[] = [];
  for (const row of rows) {
    const unreadCount = Number(row.unreadCount ?? 0);
    const lastUnreadSeq = Number(row.lastUnreadSeq ?? 0);
    const status = row.status as WorkThreadStatus;
    if (unreadCount <= 0 && status !== "waiting_input") continue;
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
      communityReadState,
      and(
        eq(communityReadState.userId, ownerUserId),
        eq(communityReadState.channelId, workThreadMeta.channelId),
      ),
    )
    .leftJoin(communityMessageSeq, eq(communityMessageSeq.channelId, workThreadMeta.channelId))
    .where(
      and(
        eq(workThreadMeta.ownerUserId, ownerUserId),
        isNull(workThreadMeta.archivedAt),
        sql`${communityChannel.archived} = 0`,
        sql`${communityChannel.type} = 'work_thread'`,
        eq(communityChannel.creatorId, ownerUserId),
        or(
          and(isNull(communityMessageSeq.nextSeq), gt(communityChannel.messageCount, 0)),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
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

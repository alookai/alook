import { and, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageSeq,
  communityReadState,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch, runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { formatCanonicalMessageRef, type ChannelListLastMessage } from "../../../community/cli-contract";
import { parseRawEmbedsArray } from "../../../community/decision-card";
import { WORK_TURN_NONCE_PREFIX } from "../../../community/work-threads";
import { formatAgentSender } from "./agent-notice-ref";

export const CHANNEL_LIST_SNIPPET_MAX_CHARS = 160;
const WORK_TURN_NONCE_GLOB = `${WORK_TURN_NONCE_PREFIX}*`;

export interface ChannelListEnrichTarget {
  id: string;
  ref: string;
  type: string;
  serverId?: string | null;
}

export interface ChannelListEnrichment {
  unread: number;
  last?: ChannelListLastMessage;
  unrepliedMention?: true;
  unrepliedMentionRef?: string;
}

export interface ParticipatingActiveThreadRow {
  id: string;
  name: string | null;
  type: string;
  serverId: string | null;
  parentChannelId: string;
  parentMessageId: string | null;
  lastMessageAt: string | null;
  createdAt: string;
}

const ACTIVE_THREAD_SELECT = {
  id: communityChannel.id,
  name: communityChannel.name,
  type: communityChannel.type,
  serverId: communityChannel.serverId,
  parentChannelId: communityChannel.parentChannelId,
  parentMessageId: communityChannel.parentMessageId,
  lastMessageAt: communityChannel.lastMessageAt,
  createdAt: communityChannel.createdAt,
};

const activeThreadJoinCond = (idCol: unknown) =>
  and(
    eq(communityChannel.id, idCol as typeof communityChannel.id),
    sql`${communityChannel.type} = 'thread'`,
    sql`${communityChannel.archived} = 0`,
    isNotNull(communityChannel.parentChannelId),
  );

export function formatChannelListSnippet(content: string, type?: string | null, embeds?: string | null): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (!normalized) return type === "question" ? "[question]" : embeds && embeds !== "[]" ? "[embed]" : "";
  const chars = Array.from(normalized);
  return chars.length <= CHANNEL_LIST_SNIPPET_MAX_CHARS
    ? normalized
    : `${chars.slice(0, CHANNEL_LIST_SNIPPET_MAX_CHARS - 1).join("")}…`;
}

function isOwnReplyMessage(
  msg: { authorId: string; clientNonce: string | null },
  userId: string,
  channelType: string,
  channelCreatorId: string | null,
): boolean {
  if (msg.authorId !== userId) return false;
  return !(
    channelType === "work_thread"
    && channelCreatorId === userId
    && typeof msg.clientNonce === "string"
    && msg.clientNonce.startsWith(WORK_TURN_NONCE_PREFIX)
  );
}

/**
 * Batch-enriches a bounded list of authorized channels with `last`, `unread`, and
 * `unrepliedMention` / `unrepliedMentionRef` using `json_each` + indexed seeks only.
 */
export async function enrichChannelListMetadata(
  db: Database,
  userId: string,
  targets: readonly ChannelListEnrichTarget[],
): Promise<Map<string, ChannelListEnrichment>> {
  const targetById = new Map<string, ChannelListEnrichTarget>();
  for (const t of targets) if (!targetById.has(t.id)) targetById.set(t.id, t);
  const channelIds = [...targetById.keys()];
  const out = new Map<string, ChannelListEnrichment>();
  if (channelIds.length === 0) return out;

  const latestIds = jsonTextSet(db, channelIds).as("cl_latest_ids");
  const latestSeqSub = db
    .select({
      channelId: sql<string>`${latestIds.value}`.as("latest_channel_id"),
      latestSeq: sql<number | null>`(
        SELECT lm.seq FROM community_message AS lm
        WHERE lm.channel_id = ${latestIds.value} AND lm.deleted_at IS NULL AND COALESCE(lm.type, 'default') != 'system'
        ORDER BY lm.seq DESC LIMIT 1
      )`.as("latest_seq"),
    })
    .from(latestIds)
    .as("cl_latest_seqs");

  const latestMessagesQuery = db
    .select({
      channelId: communityMessage.channelId, seq: communityMessage.seq, createdAt: communityMessage.createdAt,
      content: communityMessage.content, type: communityMessage.type, embeds: communityMessage.embeds,
      clientNonce: communityMessage.clientNonce, authorId: communityMessage.authorId,
      authorName: user.name, authorDiscriminator: user.discriminator,
    })
    .from(latestSeqSub)
    .innerJoin(communityMessage, and(eq(communityMessage.channelId, latestSeqSub.channelId), eq(communityMessage.seq, latestSeqSub.latestSeq)))
    .leftJoin(user, eq(user.id, communityMessage.authorId));

  const mentionIds = jsonTextSet(db, channelIds).as("cl_mention_ids");
  const latestMentionsQuery = db
    .select({
      channelId: sql<string>`${mentionIds.value}`.as("channel_id"),
      latestMentionSeq: sql<number | null>`(
        SELECT cm.message_seq FROM community_mention AS cm
        INNER JOIN community_message AS mm ON mm.id = cm.message_id
        WHERE cm.user_id = ${userId} AND cm.channel_id = ${mentionIds.value} AND cm.message_seq IS NOT NULL
          AND mm.deleted_at IS NULL AND COALESCE(mm.type, 'default') != 'system' AND mm.author_id != ${userId}
        ORDER BY cm.message_seq DESC LIMIT 1
      )`.as("latest_mention_seq"),
    })
    .from(mentionIds);

  const cursorIds = jsonTextSet(db, channelIds).as("cl_cursor_ids");
  const cursorsQuery = db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      channelType: communityChannel.type, creatorId: communityChannel.creatorId, serverId: communityChannel.serverId,
      readStateId: sql<string | null>`${communityReadState.id}`.as("read_state_id"),
      lastReadSeq: communityReadState.lastReadSeq, nextSeq: communityMessageSeq.nextSeq, joinedAt: communityServerMember.joinedAt,
    })
    .from(cursorIds)
    .innerJoin(communityChannel, eq(communityChannel.id, cursorIds.value))
    .leftJoin(communityReadState, and(eq(communityReadState.userId, userId), eq(communityReadState.channelId, communityChannel.id)))
    .leftJoin(communityMessageSeq, eq(communityMessageSeq.channelId, communityChannel.id))
    .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)));

  const [latestRows, mentionRows, cursorRows] = await runBatch(db, [latestMessagesQuery, latestMentionsQuery, cursorsQuery]);
  const latestByChannel = new Map(latestRows.map((r) => [r.channelId, r]));
  const cursorByChannel = new Map(cursorRows.map((r) => [r.channelId, r]));
  const latestMentionSeqByChannel = new Map<string, number>();
  for (const r of mentionRows) if (r.latestMentionSeq != null) latestMentionSeqByChannel.set(r.channelId, Number(r.latestMentionSeq));

  const unreadCursorIds: string[] = [];
  const unreadServerNoCursorIds: string[] = [];
  const mentionReplyCheckIds: string[] = [];
  const confirmedUnreplied = new Map<string, number>();

  for (const channelId of channelIds) {
    const latest = latestByChannel.get(channelId);
    if (!latest) continue;
    const cursor = cursorByChannel.get(channelId);
    const lastReadSeq = cursor?.lastReadSeq ?? 0;

    if (cursor?.readStateId) {
      if (latest.seq > lastReadSeq && (cursor.nextSeq == null || cursor.nextSeq > lastReadSeq)) unreadCursorIds.push(channelId);
    } else if (cursor?.serverId) {
      if (!cursor.joinedAt || latest.createdAt > cursor.joinedAt) unreadServerNoCursorIds.push(channelId);
    } else if (latest.seq > 0) {
      unreadCursorIds.push(channelId);
    }

    const mentionSeq = latestMentionSeqByChannel.get(channelId);
    if (mentionSeq !== undefined) {
      const own = isOwnReplyMessage(latest, userId, cursor?.channelType ?? targetById.get(channelId)!.type, cursor?.creatorId ?? null);
      if (!own && latest.seq === mentionSeq) confirmedUnreplied.set(channelId, mentionSeq);
      else if (!own && latest.seq > mentionSeq) mentionReplyCheckIds.push(channelId);
    }
  }

  const wave2: BatchItem<"sqlite">[] = [];
  const unreadResultIndices: number[] = [];
  let mentionReplyIdx = -1;
  const liveMsgCond = and(isNull(communityMessage.deletedAt), sql`COALESCE(${communityMessage.type}, 'default') != 'system'`);
  const unreadSenderCond = or(
    ne(communityMessage.authorId, userId),
    and(eq(communityChannel.type, "work_thread"), eq(communityChannel.creatorId, userId), sql`${communityMessage.clientNonce} GLOB ${WORK_TURN_NONCE_GLOB}`),
  );

  if (unreadCursorIds.length > 0) {
    unreadResultIndices.push(wave2.length);
    const idSet = jsonTextSet(db, unreadCursorIds).as("cl_unread_cursor_ids");
    wave2.push(
      db.select({ channelId: communityChannel.id, unreadCount: sql<number>`COUNT(*)`.mapWith(Number).as("unread_count") })
        .from(idSet)
        .innerJoin(communityChannel, eq(communityChannel.id, idSet.value))
        .leftJoin(communityReadState, and(eq(communityReadState.userId, userId), eq(communityReadState.channelId, communityChannel.id)))
        .innerJoin(communityMessage, and(
          eq(communityMessage.channelId, communityChannel.id),
          gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
          liveMsgCond, unreadSenderCond,
        ))
        .groupBy(communityChannel.id),
    );
  }

  if (unreadServerNoCursorIds.length > 0) {
    unreadResultIndices.push(wave2.length);
    const idSet = jsonTextSet(db, unreadServerNoCursorIds).as("cl_unread_server_ids");
    wave2.push(
      db.select({ channelId: communityChannel.id, unreadCount: sql<number>`COUNT(*)`.mapWith(Number).as("unread_count") })
        .from(idSet)
        .innerJoin(communityChannel, eq(communityChannel.id, idSet.value))
        .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
        .innerJoin(communityMessage, and(
          eq(communityMessage.channelId, communityChannel.id),
          gt(communityMessage.createdAt, communityServerMember.joinedAt),
          liveMsgCond, ne(communityMessage.authorId, userId),
        ))
        .groupBy(communityChannel.id),
    );
  }

  if (mentionReplyCheckIds.length > 0) {
    mentionReplyIdx = wave2.length;
    const idSet = jsonTextSet(db, mentionReplyCheckIds).as("cl_mention_reply_ids");
    wave2.push(
      db.select({
        channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
        replySeq: sql<number | null>`(
          SELECT rm.seq FROM community_message AS rm
          WHERE rm.channel_id = ${communityChannel.id} AND rm.deleted_at IS NULL
            AND COALESCE(rm.type, 'default') != 'system' AND rm.author_id = ${userId}
            AND NOT (${communityChannel.type} = 'work_thread' AND ${communityChannel.creatorId} = ${userId} AND rm.client_nonce GLOB ${WORK_TURN_NONCE_GLOB})
          ORDER BY rm.seq DESC LIMIT 1
        )`.as("reply_seq"),
      })
        .from(idSet)
        .innerJoin(communityChannel, eq(communityChannel.id, idSet.value)),
    );
  }

  const unreadByChannel = new Map<string, number>();
  if (wave2.length > 0) {
    const wave2Results = await runBatchDynamic(db, wave2);
    for (const idx of unreadResultIndices) {
      for (const row of wave2Results[idx] as Array<{ channelId: string; unreadCount: number }>) {
        unreadByChannel.set(row.channelId, Number(row.unreadCount ?? 0));
      }
    }
    if (mentionReplyIdx >= 0) {
      for (const row of wave2Results[mentionReplyIdx] as Array<{ channelId: string; replySeq: number | null }>) {
        const mentionSeq = latestMentionSeqByChannel.get(row.channelId);
        if (mentionSeq !== undefined && Number(row.replySeq ?? 0) <= mentionSeq) confirmedUnreplied.set(row.channelId, mentionSeq);
      }
    }
  }

  for (const channelId of channelIds) {
    const target = targetById.get(channelId)!;
    const latest = latestByChannel.get(channelId);
    const unrepliedSeq = confirmedUnreplied.get(channelId);
    const last: ChannelListLastMessage | undefined = latest
      ? {
          at: latest.createdAt,
          from: formatAgentSender(
            latest.authorName !== null && latest.authorDiscriminator !== null
              ? { name: latest.authorName, discriminator: latest.authorDiscriminator }
              : undefined,
            parseRawEmbedsArray(latest.embeds),
          ),
          text: formatChannelListSnippet(latest.content, latest.type, latest.embeds),
        }
      : undefined;
    const unrepliedMentionRef = unrepliedSeq !== undefined ? formatCanonicalMessageRef(target.ref, unrepliedSeq) : undefined;
    out.set(channelId, {
      unread: unreadByChannel.get(channelId) ?? 0,
      ...(last ? { last } : {}),
      ...(unrepliedMentionRef ? { unrepliedMention: true as const, unrepliedMentionRef } : {}),
    });
  }
  return out;
}

export async function listParticipatingActiveThreadsForUser(db: Database, userId: string): Promise<ParticipatingActiveThreadRow[]> {
  const rows = await db
    .select(ACTIVE_THREAD_SELECT)
    .from(communityChannelMember)
    .innerJoin(communityChannel, activeThreadJoinCond(communityChannelMember.channelId))
    .where(and(eq(communityChannelMember.userId, userId), sql`${communityChannelMember.relation} = 'notify'`));
  return rows.filter((r): r is ParticipatingActiveThreadRow => r.parentChannelId !== null);
}

export async function listMessageSeqsByIds(db: Database, messageIds: readonly string[]): Promise<Map<string, number>> {
  const uniqueIds = [...new Set(messageIds.filter(Boolean))];
  const out = new Map<string, number>();
  if (uniqueIds.length === 0) return out;
  const idSet = jsonTextSet(db, uniqueIds).as("cl_opener_msg_ids");
  const rows = await db
    .select({ id: communityMessage.id, seq: communityMessage.seq })
    .from(idSet)
    .innerJoin(communityMessage, eq(communityMessage.id, idSet.value));
  for (const row of rows) if (row.seq > 0) out.set(row.id, row.seq);
  return out;
}

export async function listActiveThreadsByIds(db: Database, channelIds: readonly string[]): Promise<ParticipatingActiveThreadRow[]> {
  const uniqueIds = [...new Set(channelIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const idSet = jsonTextSet(db, uniqueIds).as("cl_active_thread_ids");
  const rows = await db
    .select(ACTIVE_THREAD_SELECT)
    .from(idSet)
    .innerJoin(communityChannel, activeThreadJoinCond(idSet.value));
  return rows.filter((r): r is ParticipatingActiveThreadRow => r.parentChannelId !== null);
}
